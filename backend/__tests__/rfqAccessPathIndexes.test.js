const fs = require('fs');
const path = require('path');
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

const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const readMigration = (fileName) => fs.readFileSync(path.join(MIGRATIONS_DIR, fileName), 'utf8');
const V0_TRACKING_SQL = readMigration('0042_v0_vendor_quote_tracking_and_dispatch.d1.sql');
const ACCESS_PATHS_SQL = readMigration('0049_rfq_open_and_buyer_access_paths.d1.sql');

// The buyer-scoped list as it was written before migration 0049, kept here to prove the new
// statement returns the same rows in the same order.
const LEGACY_BUYER_RFQS_SQL = `SELECT raw FROM rfqs
  WHERE (json_extract(raw, '$.buyerAccountId') = ? OR json_extract(raw, '$.buyerId') = ?
    OR EXISTS (SELECT 1 FROM json_each(raw, '$.sharedBuyerAccountIds') WHERE json_each.value = ?))
  ORDER BY created_at DESC LIMIT ?`;

const NOW = '2026-12-04T10:00:00.000Z';
const CLOSE_CUTOFF = '2026-12-02T10:00:00.000Z';

function setupRfqDb({ withAccessPaths }) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE rfqs (
      id TEXT PRIMARY KEY,
      rfq_number TEXT UNIQUE,
      category TEXT,
      status TEXT,
      sourcing_mode TEXT,
      budget REAL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      raw TEXT NOT NULL
    );
    CREATE INDEX idx_rfqs_category ON rfqs (category);
    CREATE INDEX idx_rfqs_status ON rfqs (status);
    CREATE INDEX idx_rfqs_status_created ON rfqs (status, created_at DESC);
    CREATE INDEX idx_rfqs_sourcing_mode ON rfqs (sourcing_mode);
    CREATE INDEX idx_rfqs_created_at ON rfqs (created_at DESC);
    CREATE INDEX idx_rfqs_rfq_number ON rfqs (rfq_number);
    CREATE TABLE IF NOT EXISTS rfq_vendor_invites_placeholder (id TEXT);
  `);
  db.exec(V0_TRACKING_SQL);
  if (withAccessPaths) db.exec(ACCESS_PATHS_SQL);

  const insert = db.prepare(`INSERT INTO rfqs
    (id, rfq_number, status, sourcing_mode, created_at, raw, quotes_dispatch_due_at, buyer_quotes_sent_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  let sequence = 0;
  const add = (id, raw, columns = {}) => {
    sequence += 1;
    const createdAt = new Date(Date.UTC(2026, 9, 1) + sequence * 3600 * 1000).toISOString();
    insert.run(
      id,
      `RFQ-${id}`,
      columns.status === undefined ? (raw.status || null) : columns.status,
      columns.sourcingMode === undefined ? (raw.sourcingMode || null) : columns.sourcingMode,
      createdAt,
      JSON.stringify({ id, rfqNumber: `RFQ-${id}`, ...raw }),
      columns.dueAt || null,
      columns.sentAt || null
    );
  };

  // A large closed history: what every cron run used to scan.
  for (let i = 0; i < 400; i += 1) {
    add(`closed-${i}`, { status: i % 3 === 0 ? 'PO Generated' : 'Closed', buyerAccountId: `b-${i % 20}`, createdAt: '2026-10-01 09:00 UTC' });
  }
  // Open RFQs for the close job.
  add('open-deadline-passed', { status: 'Quotes Pending', closingDeadline: '2026-12-04T09:00:00.000Z' });
  add('open-deadline-ahead', { status: 'Quotes Pending', closingDeadline: '2026-12-05T09:00:00.000Z' });
  add('open-legacy-old', { status: 'Open', createdAt: '2026-12-01 08:00 UTC' });
  add('open-legacy-recent', { status: 'Open', createdAt: '2026-12-03 08:00 UTC' });
  add('open-po-finalised', { status: 'Open', poFinalised: true, closingDeadline: '2026-12-01T00:00:00.000Z' });
  add('open-raw-closed-column-open', { status: 'Closed', closingDeadline: '2026-12-01T00:00:00.000Z' }, { status: 'Open' });
  add('open-column-closed-raw-open', { status: 'Open', closingDeadline: '2026-12-01T00:00:00.000Z' }, { status: 'Closed' });
  // V0 RFQs for the quote-dispatch job.
  add('v0-due', { status: 'Quotes Pending', sourcingMode: 'mode_0' }, { dueAt: '2026-12-04T08:00:00.000Z' });
  add('v0-due-raw-only', { status: 'Quotes Pending', sourcingMode: 'V0', quotesDispatchDueAt: '2026-12-04T07:00:00.000Z' }, { sourcingMode: null });
  add('v0-not-due', { status: 'Quotes Pending', sourcingMode: 'mode_0' }, { dueAt: '2026-12-06T08:00:00.000Z' });
  add('v0-already-sent', { status: 'Quotes Pending', sourcingMode: 'mode_0' }, { dueAt: '2026-12-04T08:00:00.000Z', sentAt: '2026-12-04T08:05:00.000Z' });
  add('v0-closed', { status: 'Closed', sourcingMode: 'mode_0' }, { dueAt: '2026-12-04T08:00:00.000Z' });
  add('v1-due', { status: 'Quotes Pending', sourcingMode: 'mode_1' }, { dueAt: '2026-12-04T08:00:00.000Z' });
  // Buyer-scoped RFQs, including every shape sharedBuyerAccountIds takes in stored records.
  add('buyer-own', { status: 'Closed', buyerAccountId: 'b-target' });
  add('buyer-legacy-id', { status: 'Closed', buyerId: 'b-target' });
  add('buyer-shared', { status: 'Closed', buyerAccountId: 'b-other', sharedBuyerAccountIds: ['b-x', 'b-target'] });
  add('buyer-shared-scalar', { status: 'Closed', buyerAccountId: 'b-other', sharedBuyerAccountIds: 'b-target' });
  add('buyer-shared-object', { status: 'Closed', buyerAccountId: 'b-other', sharedBuyerAccountIds: { first: 'b-target' } });
  add('buyer-shared-empty', { status: 'Closed', buyerAccountId: 'b-other', sharedBuyerAccountIds: [] });
  add('buyer-shared-null', { status: 'Closed', buyerAccountId: 'b-other', sharedBuyerAccountIds: null });
  return db;
}

describeWithSqlite('rfqs access paths for the per-minute cron and buyer lists (migration 0049)', () => {
  const previousPool = pool.pool;
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  function useDatabase(options) {
    db = setupRfqDb(options);
    statements = [];
    pool.pool = null;
    globalThis.__CF_ENV__ = {
      DB: {
        prepare(sql) {
          const run = (args) => {
            statements.push({ sql, plan: db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail) });
            return { results: db.prepare(sql).all(...args), success: true, meta: {} };
          };
          return { bind: (...args) => ({ all: async () => run(args) }), all: async () => run([]) };
        },
      },
    };
  }

  afterEach(() => {
    pool.pool = previousPool;
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    if (db) db.close();
    db = null;
  });

  const lastPlan = () => statements[statements.length - 1].plan;
  const fullTableScan = (plan) => plan.some((step) => /^SCAN rfqs$/.test(step));

  test('without the indexes the close job scans the whole table', async () => {
    useDatabase({ withAccessPaths: false });

    await domainQueries.closeExpiredRFQsInDB(CLOSE_CUTOFF, NOW, 'deadline', 0);

    expect(fullTableScan(lastPlan())).toBe(true);
  });

  test('the close job reads only open RFQs through idx_rfqs_open_for_close and closes the same rows', async () => {
    useDatabase({ withAccessPaths: true });

    const closed = await domainQueries.closeExpiredRFQsInDB(CLOSE_CUTOFF, NOW, 'deadline', 0);

    expect(closed.map((rfq) => rfq.id).sort()).toEqual(
      ['open-column-closed-raw-open', 'open-deadline-passed', 'open-legacy-old'].sort()
    );
    expect(closed.every((rfq) => rfq.status === 'Closed' && rfq.closedAt === NOW)).toBe(true);
    expect(lastPlan().some((step) => /USING INDEX idx_rfqs_open_for_close\b/.test(step))).toBe(true);
    expect(fullTableScan(lastPlan())).toBe(false);

    // Closed rows leave the partial index, so the next run reads only what is still open:
    // 11 of the 421 RFQs were open before this run and it closed 3 of them.
    const indexedRows = db.prepare(
      "SELECT COUNT(*) AS n FROM rfqs INDEXED BY idx_rfqs_open_for_close WHERE COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'PO Generated', 'Expired')"
    ).get().n;
    expect(indexedRows).toBe(8);
  });

  test('the V0 dispatch job reads only open, undispatched V0 RFQs and keeps its oldest-first order', async () => {
    useDatabase({ withAccessPaths: true });

    const due = await domainQueries.listDueV0RfqsForQuotesDispatchFromDB(NOW, 25);

    expect(due.map((rfq) => rfq.id)).toEqual(['v0-due', 'v0-due-raw-only']);
    expect(lastPlan().some((step) => /USING INDEX idx_rfqs_v0_quotes_dispatch_pending\b/.test(step))).toBe(true);
    expect(lastPlan().some((step) => step.includes('TEMP B-TREE'))).toBe(false);
    expect(fullTableScan(lastPlan())).toBe(false);
  });

  test('a buyer RFQ list uses a multi-index OR lookup and matches the legacy statement exactly', async () => {
    useDatabase({ withAccessPaths: true });

    for (const [buyer, limit] of [['b-target', 100], ['b-target', 2], ['b-3', 7], ['b-none', 10]]) {
      statements.length = 0;
      const rows = await domainQueries.getRFQsFromDB(buyer, limit);
      const legacy = db.prepare(LEGACY_BUYER_RFQS_SQL).all(buyer, buyer, buyer, limit).map((row) => JSON.parse(row.raw).id);

      expect(rows.map((rfq) => rfq.id)).toEqual(legacy);
      const plan = lastPlan();
      expect(plan).toContain('MULTI-INDEX OR');
      for (const index of ['idx_rfqs_raw_buyer_account_id', 'idx_rfqs_raw_buyer_id', 'idx_rfqs_raw_shared_buyers']) {
        expect(plan.some((step) => step.includes(`USING INDEX ${index}`))).toBe(true);
      }
      expect(fullTableScan(plan)).toBe(false);
    }

    const shared = await domainQueries.getRFQsFromDB('b-target', 100);
    expect(shared.map((rfq) => rfq.id).sort()).toEqual(
      ['buyer-legacy-id', 'buyer-own', 'buyer-shared', 'buyer-shared-object', 'buyer-shared-scalar'].sort()
    );
  });

  test('the unscoped newest-first RFQ read still walks the created_at index', async () => {
    useDatabase({ withAccessPaths: true });

    const latest = await domainQueries.getRFQsFromDB(null, 3);

    expect(latest).toHaveLength(3);
    expect(lastPlan().some((step) => step.includes('idx_rfqs_created_at'))).toBe(true);
  });
});
