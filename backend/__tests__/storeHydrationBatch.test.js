let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+
}
const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const pool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const { queryCache } = require('../src/db/queryCache');
const { STORE_HYDRATION_READ_LIMITS } = require('../src/config/constants');

function setupStoreDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE vendors (id TEXT PRIMARY KEY, email TEXT, major_category TEXT, status TEXT, source TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, raw TEXT NOT NULL);
    CREATE TABLE rfqs (id TEXT PRIMARY KEY, rfq_number TEXT, status TEXT, sourcing_mode TEXT,
      created_at TEXT NOT NULL, raw TEXT NOT NULL);
    CREATE TABLE evaluations (id TEXT PRIMARY KEY, vendor_id TEXT, status TEXT, created_at TEXT NOT NULL, updated_at TEXT, raw TEXT NOT NULL);
    CREATE TABLE vendor_catalogue (id TEXT PRIMARY KEY, vendor_id TEXT, created_at TEXT NOT NULL, raw TEXT NOT NULL);
    CREATE TABLE buyer_accounts (id TEXT PRIMARY KEY, corporate_email TEXT, is_active INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, raw TEXT NOT NULL);
    CREATE TABLE role (uuid TEXT PRIMARY KEY, role_name TEXT NOT NULL);
    CREATE TABLE "user" (uuid TEXT PRIMARY KEY, role_uuid TEXT NOT NULL, is_active INTEGER NOT NULL DEFAULT 1);
    CREATE TABLE ai_feed (id TEXT PRIMARY KEY, raw TEXT NOT NULL);
    CREATE TABLE notifications (id TEXT PRIMARY KEY, recipient_type TEXT, recipient_id TEXT, is_read INTEGER NOT NULL DEFAULT 0, raw TEXT NOT NULL);
    CREATE TABLE payment_links (id TEXT PRIMARY KEY, status TEXT, created_at TEXT NOT NULL, raw TEXT NOT NULL);
  `);
  const at = (minute) => `2026-12-01T10:${String(minute).padStart(2, '0')}:00Z`;
  const vendor = db.prepare('INSERT INTO vendors VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  vendor.run('v-public', 'public@example.com', 'Cables', 'verified', 'self', at(1), at(1), JSON.stringify({ id: 'v-public', name: 'Public' }));
  vendor.run('v-inactive', 'off@example.com', 'Cables', 'INACTIVE', 'self', at(2), at(2), JSON.stringify({ id: 'v-inactive', status: 'INACTIVE' }));
  vendor.run('v-owned', 'owned@example.com', 'Cables', 'verified', 'buyer_uploaded', at(3), at(3), JSON.stringify({ id: 'v-owned', buyerId: 'b-1' }));
  db.prepare('INSERT INTO rfqs VALUES (?, ?, ?, ?, ?, ?)').run('rfq-1', 'RFQ-1', 'Open', 'mode_1', at(4), JSON.stringify({ id: 'rfq-1' }));
  db.prepare('INSERT INTO evaluations VALUES (?, ?, ?, ?, ?, ?)').run('ev-1', 'v-public', 'done', at(5), at(5), JSON.stringify({ id: 'ev-1' }));
  db.prepare('INSERT INTO vendor_catalogue VALUES (?, ?, ?, ?)').run('cat-1', 'v-public', at(6), JSON.stringify({ id: 'cat-1' }));
  const account = db.prepare('INSERT INTO buyer_accounts VALUES (?, ?, ?, ?, ?)');
  account.run('b-1', 'one@example.com', 0, at(7), JSON.stringify({ id: 'b-1' }));
  account.run('b-2', 'two@example.com', 1, at(8), JSON.stringify({ id: 'b-2' }));
  account.run('b-vendor-converted', 'converted@example.com', 0, at(9), JSON.stringify({ id: 'b-vendor-converted' }));
  db.prepare('INSERT INTO role VALUES (?, ?)').run('role-vendor', 'Vendor');
  db.prepare('INSERT INTO "user" VALUES (?, ?, ?)').run('b-vendor-converted', 'role-vendor', 1);
  db.prepare('INSERT INTO ai_feed VALUES (?, ?)').run('feed-1', JSON.stringify({ id: 'feed-1' }));
  db.prepare('INSERT INTO notifications VALUES (?, ?, ?, ?, ?)').run('n-1', 'vendor', 'v-public', 1, JSON.stringify({ id: 'n-1', read: false }));
  db.prepare('INSERT INTO payment_links VALUES (?, ?, ?, ?)').run('pl-1', 'paid', at(9), JSON.stringify({ id: 'pl-1' }));
  return db;
}

/** A Workers D1 binding double backed by node:sqlite. Records single statements and batches separately. */
function createBinding(db) {
  const calls = { single: [], batches: [] };
  const run = (sql, args) => db.prepare(sql).all(...args);
  return {
    calls,
    prepare(sql) {
      return {
        sql,
        args: [],
        bind(...args) {
          return { sql, args, all: async () => { calls.single.push(sql); return { results: run(sql, args), success: true, meta: {} }; } };
        },
        all: async () => { calls.single.push(sql); return { results: run(sql, []), success: true, meta: {} }; },
      };
    },
    async batch(prepared) {
      calls.batches.push(prepared.map((statement) => statement.sql));
      return prepared.map((statement) => ({
        results: run(statement.sql, statement.args),
        success: true,
        meta: { rows_read: 1, rows_written: 0 },
      }));
    },
  };
}

describeWithSqlite('store hydration in one D1 batch', () => {
  const previousPool = pool.pool;
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let binding;

  beforeEach(() => {
    db = setupStoreDb();
    binding = createBinding(db);
    pool.pool = null;
    globalThis.__CF_ENV__ = { DB: binding };
    queryCache.clear();
  });

  afterEach(() => {
    pool.pool = previousPool;
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    db.close();
  });

  test('sends all eight hydration reads in one batch and maps every collection', async () => {
    const snapshot = await domainQueries.getHydrationSnapshotFromDB(STORE_HYDRATION_READ_LIMITS);

    expect(binding.calls.batches).toHaveLength(1);
    expect(binding.calls.batches[0]).toHaveLength(8);
    expect(binding.calls.single).toHaveLength(0);
    // The public page keeps the same filters as getVendorsPageFromDB: buyer-owned and inactive vendors are excluded.
    expect(snapshot.vendorPage.rows.map((vendor) => vendor.id)).toEqual(['v-public']);
    expect(snapshot.vendorPage.rows[0].createdAt).toBe('2026-12-01T10:01:00Z');
    expect(snapshot.rfqs.map((rfq) => rfq.id)).toEqual(['rfq-1']);
    expect(snapshot.evaluations.map((evaluation) => evaluation.id)).toEqual(['ev-1']);
    expect(snapshot.vendorCatalogue.map((product) => product.id)).toEqual(['cat-1']);
    expect(snapshot.buyerAccounts).toEqual({ accounts: [{ id: 'b-2' }, { id: 'b-1' }], activeId: 'b-2' });
    expect(snapshot.aiFeed.map((item) => item.id)).toEqual(['feed-1']);
    expect(snapshot.notifications).toEqual([{ id: 'n-1', read: true }]);
    expect(snapshot.paymentLinks.map((link) => link.id)).toEqual(['pl-1']);
  });

  test('primes the same cache entries the single reads use, except the uncached RFQ list', async () => {
    await domainQueries.getHydrationSnapshotFromDB(STORE_HYDRATION_READ_LIMITS);

    await domainQueries.getVendorsPageFromDB({ limit: STORE_HYDRATION_READ_LIMITS.VENDORS, offset: 0, skipCount: true, publicOnly: true });
    await domainQueries.getEvaluationsFromDB(STORE_HYDRATION_READ_LIMITS.EVALUATIONS);
    await domainQueries.getVendorCatalogueFromDB(STORE_HYDRATION_READ_LIMITS.CATALOGUE);
    await domainQueries.getBuyerAccountsFromDB(STORE_HYDRATION_READ_LIMITS.BUYER_ACCOUNTS);
    await domainQueries.getAIFeedFromDB(STORE_HYDRATION_READ_LIMITS.AI_FEED);
    await domainQueries.getNotificationsFromDB(null, STORE_HYDRATION_READ_LIMITS.NOTIFICATIONS);
    await domainQueries.getPaymentLinksFromDB(STORE_HYDRATION_READ_LIMITS.PAYMENT_LINKS);
    expect(binding.calls.single).toHaveLength(0);

    await domainQueries.getRFQsFromDB(null, STORE_HYDRATION_READ_LIMITS.RFQS);
    expect(binding.calls.single).toHaveLength(1);
  });

  test('returns null without a Workers D1 binding so the caller runs the single reads', async () => {
    globalThis.__CF_ENV__ = {};
    await expect(domainQueries.getHydrationSnapshotFromDB()).resolves.toBeNull();
  });
});

describe('StoreService.hydrateFromDB read path', () => {
  function domainQueriesDouble(overrides = {}) {
    return {
      getVendorsPageFromDB: jest.fn().mockResolvedValue({ rows: [{ id: 'v-seq' }], total: 0 }),
      getRFQsFromDB: jest.fn().mockResolvedValue([{ id: 'rfq-seq' }]),
      getEvaluationsFromDB: jest.fn().mockResolvedValue([]),
      getVendorCatalogueFromDB: jest.fn().mockResolvedValue([]),
      getBuyerAccountsFromDB: jest.fn().mockResolvedValue({ accounts: [], activeId: null }),
      getAIFeedFromDB: jest.fn().mockResolvedValue([]),
      getAuditLogsFromDB: jest.fn().mockResolvedValue([]),
      getNotificationsFromDB: jest.fn().mockResolvedValue([]),
      getPaymentLinksFromDB: jest.fn().mockResolvedValue([]),
      ...overrides,
    };
  }

  function loadStore(domainQueriesMock) {
    let store;
    jest.isolateModules(() => {
      jest.doMock('../src/db/pool', () => ({ pool: {}, hasStorage: () => true }));
      jest.doMock('../src/db/domainQueries', () => domainQueriesMock);
      store = require('../src/services/storeService');
    });
    return store;
  }

  test('uses the one-batch snapshot when it is available', async () => {
    const snapshot = {
      vendorPage: { rows: [{ id: 'v-batch' }], total: 0 },
      rfqs: [{ id: 'rfq-batch' }],
      evaluations: [{ id: 'ev-batch' }],
      vendorCatalogue: [{ id: 'cat-batch' }],
      buyerAccounts: { accounts: [{ id: 'b-batch' }], activeId: 'b-batch' },
      aiFeed: [{ id: 'feed-batch' }],
      notifications: [{ id: 'n-batch' }],
      paymentLinks: [{ id: 'pl-batch' }],
    };
    const queries = domainQueriesDouble({ getHydrationSnapshotFromDB: jest.fn().mockResolvedValue(snapshot) });
    const store = loadStore(queries);

    const result = await store.hydrateFromDB();

    expect(result).toEqual({ hydrated: true, source: 'postgres' });
    expect(queries.getHydrationSnapshotFromDB).toHaveBeenCalledWith(STORE_HYDRATION_READ_LIMITS);
    expect(queries.getVendorsPageFromDB).not.toHaveBeenCalled();
    expect(queries.getRFQsFromDB).not.toHaveBeenCalled();
    expect(store.vendors).toEqual([{ id: 'v-batch' }]);
    expect(store.vendorsTotal).toBe(1);
    expect(store.getActiveBuyerAccount()).toEqual({ id: 'b-batch' });
    expect(store.paymentLinks).toEqual([{ id: 'pl-batch' }]);
  });

  test('falls back to the single reads, in turn, when no batch snapshot is available', async () => {
    const queries = domainQueriesDouble({ getHydrationSnapshotFromDB: jest.fn().mockResolvedValue(null) });
    const store = loadStore(queries);

    const result = await store.hydrateFromDB();

    expect(result).toEqual({ hydrated: true, source: 'postgres' });
    expect(queries.getVendorsPageFromDB).toHaveBeenCalledWith({
      limit: STORE_HYDRATION_READ_LIMITS.VENDORS,
      offset: 0,
      skipCount: true,
      publicOnly: true,
    });
    expect(queries.getRFQsFromDB).toHaveBeenCalledWith(null, STORE_HYDRATION_READ_LIMITS.RFQS);
    expect(queries.getNotificationsFromDB).toHaveBeenCalledWith(null, STORE_HYDRATION_READ_LIMITS.NOTIFICATIONS);
    expect(store.vendors).toEqual([{ id: 'v-seq' }]);
  });

  test('a failed batch is reported as an unavailable load', async () => {
    const queries = domainQueriesDouble({
      getHydrationSnapshotFromDB: jest.fn().mockRejectedValue(new Error('D1_ERROR: batch failed')),
    });
    const store = loadStore(queries);

    const result = await store.hydrateFromDB();

    expect(result).toMatchObject({ hydrated: false, source: 'unavailable', error: 'D1_ERROR: batch failed' });
    expect(queries.getVendorsPageFromDB).not.toHaveBeenCalled();
  });
});
