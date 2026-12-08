// The daily vendor stat snapshot (migration 0052, db/vendorStatSnapshotQueries.js) must give the
// same numbers as the full live counts it replaces, read only the vendors created since its
// cutoff on the request path, and step aside (null) whenever it cannot be trusted.
const { DatabaseSync, createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const { queryCache } = require('../src/db/queryCache');
const vendorStatSnapshots = require('../src/db/vendorStatSnapshotQueries');
const domainQueries = require('../src/db/domainQueries');
const directoryKPIQueries = require('../src/db/directoryKPIQueries');
const dashboardController = require('../src/controllers/categoryManagerDashboardController');
const { SELLER_KPI_COLUMNS_D1 } = require('../src/db/vendorKpiSql');
const { VENDOR_STAT_SNAPSHOT_CONFIG } = require('../src/config/constants');
const { logger } = require('../src/services/loggerService');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;

const NOW = Date.UTC(2026, 11, 5, 12, 0, 0);
const CUTOFF = '2026-12-05';
const DAY_MS = 24 * 60 * 60 * 1000;
const CATEGORIES = ['IT', 'it', 'Civil Works', 'Electrical', null];
const BUYERS = ['b-alpha', 'b-beta'];

let sequence = 0;
function insertVendor(db, { createdAt, category = 'IT', status = 'ACTIVE', source = null, raw = {} }) {
  sequence += 1;
  const id = `v-${sequence}`;
  db.prepare(`INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    id, `${id}@vendors.test`, category, status, source, createdAt, createdAt,
    JSON.stringify({ id, name: `Vendor ${sequence}`, phone: `9${String(sequence).padStart(9, '0')}`, ...raw })
  );
  return id;
}

/** A spread of vendors over owner, plan, status, source, category and created_at format. */
function seedVendors(db, { days, perDay, format = 'space' }) {
  for (const day of days) {
    for (let i = 0; i < perDay; i += 1) {
      const date = new Date(day.getTime() + i * 60 * 1000);
      const createdAt = format === 'iso' || i % 3 === 0
        ? date.toISOString()
        : date.toISOString().replace('T', ' ').slice(0, 19);
      const owner = i % 7 === 0
        ? { buyerId: BUYERS[i % 2] }
        : i % 11 === 0 ? { buyerAccountId: BUYERS[(i + 1) % 2].toUpperCase() } : i % 13 === 0 ? { buyerEmail: BUYERS[0] } : {};
      const plan = i % 5 === 0 ? { subscriptionPlan: 'connect' } : i % 9 === 0 ? { isSubscribed: true } : {};
      insertVendor(db, {
        createdAt,
        category: CATEGORIES[i % CATEGORIES.length],
        status: i % 4 === 0 ? 'INACTIVE' : i % 6 === 0 ? null : 'ACTIVE_VERIFIED',
        source: i % 8 === 0 ? 'buyer_uploaded' : null,
        raw: { ...owner, ...plan, ...(i % 10 === 0 ? { source: 'procucev_network' } : {}) },
      });
    }
  }
}

describeWithSqlite('vendor stat snapshots (migration 0052)', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = installD1Binding(db);
    queryCache.clear();
    vendorStatSnapshots.__resetForTests();
    d1Bridge.resetD1OverloadState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    vendorStatSnapshots.__resetForTests();
    d1Bridge.resetD1OverloadState();
    db.close();
  });

  const beforeCutoff = [-150, -90, -40, -10, -1].map((offset) => new Date(NOW + offset * DAY_MS));
  const liveKpi = () => db.prepare(`SELECT ${SELLER_KPI_COLUMNS_D1} FROM vendors`).get();
  const liveMonth = (ym) => {
    const [year, month] = ym.split('-').map(Number);
    const next = new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
    return db.prepare('SELECT COUNT(*) AS n FROM vendors WHERE created_at >= ? AND created_at < ?').get(`${ym}-01`, next).n;
  };
  const planOf = (fragment) => statements.filter((s) => s.sql.includes(fragment)).map((s) => s.plan.join(' | '));
  const expireSnapshots = () => {
    db.prepare("UPDATE vendor_stat_snapshots SET cutoff_date = '2000-01-01'").run();
    queryCache.clear();
  };

  test('snapshot plus recent vendors equals the live supplier counts and monthly totals', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 60 });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual(
      expect.objectContaining({ cutoffDate: CUTOFF })
    );
    // Vendors created after the cutoff, in both stored created_at formats.
    seedVendors(db, { days: [new Date(NOW - 4 * 60 * 60 * 1000), new Date(NOW + 60 * 60 * 1000)], perDay: 25 });

    const totals = await vendorStatSnapshots.getVendorTotals({ now: NOW });
    const live = liveKpi();
    expect(totals).toEqual(expect.objectContaining({
      totalVendors: live.total_suppliers,
      subscriptionVendors: live.subscription_vendors,
      networkSuppliers: live.network_suppliers,
      buyerUploaded: live.buyer_uploaded,
      verifiedActive: live.verified_active,
      cutoffDate: CUTOFF,
    }));
    for (const ym of ['2026-07', '2026-09', '2026-10', '2026-11', '2026-12']) {
      expect(totals.monthly[ym] || 0).toBe(liveMonth(ym));
    }
    // The request path reads only the vendors created since the cutoff, through the created_at index.
    const recentPlan = planOf('(SELECT json_group_object(ym, cnt)').pop();
    expect(recentPlan).toContain('USING COVERING INDEX idx_vendors_created_at');
    expect(recentPlan).toMatch(/SEARCH vendors USING (COVERING )?INDEX idx_vendors_created_at \(created_at>\?\)/);
    expect(recentPlan).not.toMatch(/SCAN vendors(?! USING)/);
  });

  test('the snapshot refresh statements read vendors in rowid chunks via INTEGER PRIMARY KEY without scalar subqueries', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 5 });
    await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW });
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW });
    const [totalsPlan] = planOf('+created_at < ?');
    expect(totalsPlan).toContain('SEARCH vendors USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)');
    expect(totalsPlan).not.toContain('MULTI-INDEX OR');
    expect(totalsPlan).not.toContain('SCALAR SUBQUERY');
    expect(totalsPlan).not.toMatch(/SCAN vendors(?! USING)/);
    const [categoryPlan] = planOf('AS category_key');
    expect(categoryPlan).toContain('SEARCH vendors USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)');
    expect(categoryPlan).not.toContain('MULTI-INDEX OR');
    expect(categoryPlan).not.toMatch(/SCAN vendors(?! USING)/);
  });

  test('chunked refresh checkpoints progress across cron runs and matches live totals and categories', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 12 });
    // Include mixed-case and whitespace-only category display names across chunks.
    insertVendor(db, { createdAt: '2026-10-15 00:00:00', category: '  it  ', status: 'ACTIVE', raw: { name: 'Spaced Category Vendor' } });
    insertVendor(db, { createdAt: '2026-11-01 00:00:00', category: '   ', status: 'ACTIVE' });
    insertVendor(db, { createdAt: '2026-11-02 00:00:00', category: 'IT', status: 'ACTIVE' });

    const sleeps = [];
    const sleep = jest.fn(async (ms) => { sleeps.push(ms); });
    const progressTotalsKey = `${VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY}${VENDOR_STAT_SNAPSHOT_CONFIG.PROGRESS_KEY_SUFFIX}`;

    const run1 = await vendorStatSnapshots.refreshVendorTotalsSnapshot({
      now: () => NOW,
      chunkRows: 15,
      maxChunks: 2,
      checkpointEvery: 1,
      pauseMs: 25,
      sleep,
    });
    expect(run1).toEqual(expect.objectContaining({ completed: false, cutoffDate: CUTOFF, chunks: 2, stoppedBy: 'chunk-limit' }));
    expect(sleeps).toEqual([25]);
    expect(db.prepare('SELECT snapshot_key FROM vendor_stat_snapshots WHERE snapshot_key = ?').get(progressTotalsKey)).toBeTruthy();

    const run2 = await vendorStatSnapshots.refreshVendorTotalsSnapshot({
      now: NOW,
      chunkRows: 15,
      maxChunks: 10,
      checkpointEvery: 2,
      pauseMs: 25,
      sleep,
    });
    expect(run2).toEqual({ cutoffDate: CUTOFF, totalVendors: liveKpi().total_suppliers });
    // Progress row is cleaned up once the final snapshot commits.
    expect(db.prepare('SELECT snapshot_key FROM vendor_stat_snapshots WHERE snapshot_key = ?').get(progressTotalsKey)).toBeUndefined();

    const totals = await vendorStatSnapshots.getVendorTotals({ now: NOW });
    expect(totals.totalVendors).toBe(liveKpi().total_suppliers);
    expect(totals.subscriptionVendors).toBe(liveKpi().subscription_vendors);
    expect(totals.verifiedActive).toBe(liveKpi().verified_active);

    // Category snapshot across multiple chunks merges counts and picks binary-minimum display_name.
    const catRun1 = await vendorStatSnapshots.refreshVendorCategorySnapshot({
      now: NOW,
      chunkRows: 15,
      maxChunks: 2,
      checkpointEvery: 5,
      pauseMs: 1,
      // Uses real defaultSleep timer for coverage of defaultSleep.
    });
    expect(catRun1).toEqual(expect.objectContaining({ completed: false, stoppedBy: 'chunk-limit' }));
    const catRun2 = await vendorStatSnapshots.refreshVendorCategorySnapshot({
      now: NOW,
      chunkRows: 15,
      maxChunks: 10,
      checkpointEvery: 5,
      pauseMs: 0,
      sleep,
    });
    expect(catRun2).toEqual({ cutoffDate: CUTOFF, categories: 5 });
    const storedCategories = JSON.parse(
      db.prepare('SELECT payload FROM vendor_stat_snapshots WHERE snapshot_key = ?').get(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY).payload
    );
    expect(storedCategories.it[2]).toBe('IT');
    expect(storedCategories['   ']).toEqual([1, 1]);
  });

  test('chunked refresh ignores corrupt/invalid/stale progress rows and stops cleanly on time budget or D1 overload', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 8 });
    const progressKey = `${VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY}${VENDOR_STAT_SNAPSHOT_CONFIG.PROGRESS_KEY_SUFFIX}`;
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});

    // Corrupt JSON progress is ignored.
    db.prepare('INSERT INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload) VALUES (?, ?, ?, ?)')
      .run(progressKey, CUTOFF, new Date(NOW).toISOString(), '{not-json');
    let clockMs = 0;
    const clock = () => clockMs;
    const advancingSleep = jest.fn(async () => { clockMs += 100; });
    const budgetRun = await vendorStatSnapshots.refreshVendorTotalsSnapshot({
      now: NOW,
      clock,
      sleep: advancingSleep,
      chunkRows: 10,
      maxChunks: 10,
      runBudgetMs: 50,
      checkpointEvery: 5,
      pauseMs: 10,
    });
    expect(budgetRun).toEqual(expect.objectContaining({ completed: false, chunks: 1, stoppedBy: 'time-budget' }));

    // Invalid shape progress (non-positive lastRowid / non-object acc) is ignored.
    db.prepare('UPDATE vendor_stat_snapshots SET payload = ? WHERE snapshot_key = ?')
      .run(JSON.stringify({ lastRowid: 0, acc: [] }), progressKey);
    // Upfront D1 overload defers without scanning.
    jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValueOnce(true);
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual(
      expect.objectContaining({ completed: false, chunks: 0, stoppedBy: 'd1-overloaded' })
    );

    // Mid-loop overload check stops before next chunk.
    jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValueOnce(false).mockReturnValueOnce(true);
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW, chunkRows: 10 })).resolves.toEqual(
      expect.objectContaining({ completed: false, chunks: 0, stoppedBy: 'd1-overloaded' })
    );

    // Setup query overload pauses cleanly; non-pausable setup error rethrows.
    const realQuery = pool.query.bind(pool);
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded'));
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual(
      expect.objectContaining({ completed: false, chunks: 0, stoppedBy: 'd1-overloaded' })
    );
    pool.query.mockRejectedValueOnce(new Error('disk I/O error'));
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).rejects.toThrow('disk I/O error');

    // Chunk query CPU limit pauses cleanly; non-pausable chunk error rethrows.
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.includes('rowid > $1')) throw new Error('D1_ERROR: exceeded its CPU time limit');
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW, chunkRows: 10 })).resolves.toEqual(
      expect.objectContaining({ completed: false, chunks: 0, stoppedBy: 'd1-cpu-limit' })
    );
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.includes('rowid > $1')) throw new Error('syntax error near x');
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW, chunkRows: 10 })).rejects.toThrow('syntax error');

    // Checkpoint write overload pauses cleanly; non-pausable checkpoint error rethrows.
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('INSERT INTO vendor_stat_snapshots') && params?.[0] === progressKey) {
        throw new Error('D1_ERROR: D1 DB is overloaded');
      }
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({
      now: NOW, chunkRows: 10, checkpointEvery: 1, maxChunks: 3, sleep: async () => {},
    })).resolves.toEqual(expect.objectContaining({ completed: false, chunks: 1, stoppedBy: 'd1-overloaded' }));
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('INSERT INTO vendor_stat_snapshots') && params?.[0] === progressKey) {
        throw new Error('readonly database');
      }
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({
      now: NOW, chunkRows: 10, checkpointEvery: 1, maxChunks: 3, sleep: async () => {},
    })).rejects.toThrow('readonly database');

    // Final snapshot write overload pauses cleanly; non-pausable write error rethrows.
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('INSERT INTO vendor_stat_snapshots') && params?.[0] === VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY) {
        throw new Error('D1_ERROR: D1 DB is overloaded');
      }
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual(
      expect.objectContaining({ completed: false, stoppedBy: 'd1-overloaded' })
    );

    // Progress delete error: pausable is ignored; non-pausable rethrows.
    db.prepare('UPDATE vendor_stat_snapshots SET payload = ? WHERE snapshot_key = ?')
      .run(JSON.stringify({ lastRowid: 1, maxRowid: 10, acc: { totalVendors: 0, subscriptionVendors: 0, networkSuppliers: 0, buyerUploaded: 0, verifiedActive: 0, publicActive: 0, monthly: {} } }), progressKey);
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('DELETE FROM vendor_stat_snapshots')) throw new Error('D1_ERROR: D1 DB is overloaded');
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual(
      expect.objectContaining({ cutoffDate: CUTOFF })
    );
    db.prepare('INSERT OR REPLACE INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload) VALUES (?, ?, ?, ?)')
      .run(progressKey, CUTOFF, new Date(NOW).toISOString(), JSON.stringify({ lastRowid: 1, maxRowid: 10, acc: { totalVendors: 0, subscriptionVendors: 0, networkSuppliers: 0, buyerUploaded: 0, verifiedActive: 0, publicActive: 0, monthly: {} } }));
    pool.query.mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('DELETE FROM vendor_stat_snapshots')) throw new Error('delete failed');
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).rejects.toThrow('delete failed');
    expect(warn).toHaveBeenCalled();
  });

  test('a buyer category total from the snapshot matches the live directory count, with and without activeOnly', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 60 });
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW });
    seedVendors(db, { days: [new Date(NOW - 2 * 60 * 60 * 1000)], perDay: 30 });
    // A vendor only a buyer email links to is public and owned at once; it must be counted once.
    insertVendor(db, { createdAt: '2026-12-05 09:00:00', category: 'IT', raw: { buyerEmail: 'b-alpha' } });

    for (const category of ['IT', 'it', 'Civil Works', 'Unknown']) {
      for (const buyerId of [...BUYERS, 'B-ALPHA']) {
        for (const activeOnly of [false, true]) {
          const fromSnapshot = await vendorStatSnapshots.countScopedVendorsInCategory({ category, buyerId, activeOnly, now: NOW });
          const live = db.prepare(`SELECT COUNT(*) AS n FROM vendors
            WHERE major_category = ? COLLATE NOCASE
              AND ((lower(json_extract(raw,'$.buyerId')) IS NULL AND lower(json_extract(raw,'$.buyerAccountId')) IS NULL)
                OR lower(json_extract(raw,'$.buyerId')) = lower(?)
                OR lower(json_extract(raw,'$.buyerAccountId')) = lower(?)
                OR lower(json_extract(raw,'$.buyerEmail')) = lower(?))
              ${activeOnly ? "AND (status IS NULL OR upper(status) != 'INACTIVE')" : ''}`).get(category, buyerId, buyerId, buyerId).n;
          expect({ category, buyerId, activeOnly, count: fromSnapshot }).toEqual({ category, buyerId, activeOnly, count: live });
        }
      }
    }
    const recentPlan = planOf('AS recent_public').pop();
    expect(recentPlan).toContain('idx_vendors_major_category_created_at (major_category=? AND created_at>?)');
    expect(recentPlan).toContain('idx_vendors_buyer_id_lower');
    expect(recentPlan).toContain('idx_vendors_buyer_account_id_lower');
    expect(recentPlan).toContain('idx_vendors_buyer_email_lower');
    expect(recentPlan).not.toMatch(/SCAN vendors(?! USING)/);
  });

  test('the vendor directory takes a buyer category total from the snapshot and keeps the live count otherwise', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 40 });
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: Date.now() });
    const request = { limit: 10, offset: 0, category: 'IT', scopedBuyerId: 'b-alpha', activeOnly: true };
    const liveCountSql = 'SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors';

    statements.length = 0;
    const fromSnapshot = await domainQueries.getVendorsPageFromDB(request);
    expect(statements.some((s) => s.sql.includes(liveCountSql))).toBe(false);
    expect(statements.some((s) => s.sql.includes('AS recent_public'))).toBe(true);

    expireSnapshots();
    statements.length = 0;
    const live = await domainQueries.getVendorsPageFromDB(request);
    expect(statements.some((s) => s.sql.includes(liveCountSql))).toBe(true);
    expect(fromSnapshot.total).toBe(live.total);
    expect(fromSnapshot.rows.map((v) => v.id)).toEqual(live.rows.map((v) => v.id));

    // Any other filter keeps the live count, even with a usable snapshot.
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: Date.now() });
    for (const extra of [
      { search: 'vendor' }, { email: 'v-1@' }, { state: 'Karnataka' }, { city: 'Pune' }, { pincode: '560001' },
      { minorTerms: ['laptop'] }, { subscriptionOnly: true }, { buyerUploadedOnly: true },
      { publicOnly: true, scopedBuyerId: '' }, { category: '' },
    ]) {
      queryCache.clear();
      statements.length = 0;
      await domainQueries.getVendorsPageFromDB({ ...request, ...extra });
      expect({ extra, snapshot: statements.some((s) => s.sql.includes('AS recent_public')) }).toEqual({ extra, snapshot: false });
    }
  });

  test('a snapshot total never reports fewer vendors than the page shows', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 30 });
    await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: Date.now() });
    const counted = await vendorStatSnapshots.countScopedVendorsInCategory({ category: 'Electrical', buyerId: 'b-alpha' });
    // Three older public vendors moved into the category after the cutoff: the snapshot does not see them yet.
    const moved = db.prepare(`UPDATE vendors SET major_category = 'Electrical' WHERE id IN (
      SELECT id FROM vendors WHERE major_category = 'Civil Works'
        AND json_extract(raw, '$.buyerId') IS NULL AND json_extract(raw, '$.buyerAccountId') IS NULL LIMIT 3)`).run().changes;
    expect(moved).toBe(3);

    queryCache.clear();
    const everything = await domainQueries.getVendorsPageFromDB({ limit: 1000, offset: 0, category: 'Electrical', scopedBuyerId: 'b-alpha' });
    expect(everything.rows).toHaveLength(counted + 3);
    expect(everything.total).toBe(counted + 3);

    // A full page that reaches the snapshot total keeps one more page available.
    queryCache.clear();
    const lastPage = await domainQueries.getVendorsPageFromDB({ limit: 5, offset: counted - 5, category: 'Electrical', scopedBuyerId: 'b-alpha' });
    expect(lastPage.rows).toHaveLength(5);
    expect(lastPage.total).toBe(counted + 1);
  });

  test('a failed snapshot count falls back to the live count and logs a warning', async () => {
    seedVendors(db, { days: beforeCutoff, perDay: 10 });
    jest.spyOn(vendorStatSnapshots, 'countScopedVendorsInCategory').mockRejectedValueOnce(new Error('D1 DB is overloaded'));
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const page = await domainQueries.getVendorsPageFromDB({ limit: 10, offset: 0, category: 'IT', scopedBuyerId: 'b-alpha' });
    expect(page.total).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith(
      'Vendor directory snapshot count failed; counting live instead',
      expect.objectContaining({ operation: 'vendor-directory-snapshot-count' }),
      'DATABASE_QUERY'
    );
  });

  test('supplier KPI cards and the dashboard growth chart use the snapshot and match the live figures', async () => {
    const now = Date.now();
    seedVendors(db, { days: [-120, -60, -30, -2].map((offset) => new Date(now + offset * DAY_MS)), perDay: 30 });
    await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now });
    insertVendor(db, { createdAt: new Date().toISOString(), raw: { subscriptionPlan: 'select' } });

    statements.length = 0;
    const kpiFromSnapshot = await directoryKPIQueries.getSellerDirectoryKPIStatsFromDB();
    expect(statements.some((s) => s.sql.includes('FROM vendors\n'))).toBe(false);
    const dashboardFromSnapshot = await dashboardController.loadDashboardMetricsFromDB({});

    expireSnapshots();
    const kpiLive = await directoryKPIQueries.getSellerDirectoryKPIStatsFromDB();
    const dashboardLive = await dashboardController.loadDashboardMetricsFromDB({});

    for (const key of ['totalSuppliers', 'subscriptionVendors', 'networkSuppliers', 'buyerUploaded', 'verifiedActive']) {
      expect({ key, value: kpiFromSnapshot[key] }).toEqual({ key, value: kpiLive[key] });
    }
    expect(dashboardFromSnapshot.kpi.totalVendors).toBe(dashboardLive.kpi.totalVendors);
    expect(dashboardFromSnapshot.charts.newRegistrations).toEqual(dashboardLive.charts.newRegistrations);
    expect(dashboardLive.kpi.totalVendors).toBe(121);
  });

  test('without a usable snapshot every reader returns null so the caller counts live', async () => {
    const args = { category: 'IT', buyerId: 'b-alpha', now: NOW };
    // No snapshot written yet.
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    await expect(vendorStatSnapshots.countScopedVendorsInCategory(args)).resolves.toBeNull();

    // A snapshot older than MAX_AGE_DAYS.
    await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW - (VENDOR_STAT_SNAPSHOT_CONFIG.MAX_AGE_DAYS + 1) * DAY_MS });
    queryCache.clear();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    // Yesterday's snapshot is still used.
    await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW - DAY_MS });
    queryCache.clear();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toEqual(expect.objectContaining({ cutoffDate: '2026-12-04' }));

    // A payload that is not JSON, or not an object.
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    db.prepare("UPDATE vendor_stat_snapshots SET payload = 'not json'").run();
    queryCache.clear();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('not valid JSON'), expect.any(Object), 'DATABASE_QUERY');
    db.prepare("UPDATE vendor_stat_snapshots SET payload = '7'").run();
    queryCache.clear();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();

    // Missing category or buyer.
    await expect(vendorStatSnapshots.countScopedVendorsInCategory({ buyerId: 'b-alpha' })).resolves.toBeNull();
    await expect(vendorStatSnapshots.countScopedVendorsInCategory({ category: 'IT' })).resolves.toBeNull();
    await expect(vendorStatSnapshots.countScopedVendorsInCategory()).resolves.toBeNull();

    // Before migration 0052 the table is missing: still null, not an error, and the isolate stops
    // asking for it for a while instead of failing one query per request.
    db.exec('DROP TABLE vendor_stat_snapshots');
    queryCache.clear();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not exist yet'), expect.any(Object), 'DATABASE_QUERY');
    statements.length = 0;
    await expect(vendorStatSnapshots.countScopedVendorsInCategory(args)).resolves.toBeNull();
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    expect(statements).toHaveLength(0);
    // The daily refresh is not held back by a reader's backoff; it reports the missing table itself.
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).rejects.toThrow(/no such table: vendor_stat_snapshots/);
  });

  test('off D1 the snapshot functions do nothing, and other read failures are reported to the caller', async () => {
    globalThis.__CF_ENV__ = undefined;
    await expect(vendorStatSnapshots.getVendorTotals()).resolves.toBeNull();
    await expect(vendorStatSnapshots.countScopedVendorsInCategory({ category: 'IT', buyerId: 'b-alpha' })).resolves.toBeNull();
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot()).resolves.toBeNull();
    await expect(vendorStatSnapshots.refreshVendorCategorySnapshot()).resolves.toBeNull();

    installD1Binding(db, statements);
    jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('D1 DB is overloaded'));
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).rejects.toThrow('D1 DB is overloaded');
  });

  test('unexpected stored and returned values are read as zero', async () => {
    const realQuery = pool.query.bind(pool);
    jest.spyOn(pool, 'query').mockImplementation(async (sql, params, options) => {
      if (sql.startsWith('SELECT cutoff_date, payload')) {
        return { rows: [{ cutoff_date: CUTOFF, payload: JSON.stringify({ totalVendors: 'x', monthly: { '2026-11': 4 }, it: 'not counts' }) }] };
      }
      if (sql.includes('AS monthly_json')) {
        return { rows: [{ total_suppliers: 2, subscription_vendors: null, monthly_json: '[1, 2]' }] };
      }
      if (sql.includes('AS recent_public')) return { rows: [] };
      return realQuery(sql, params, options);
    });
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toEqual(expect.objectContaining({
      totalVendors: 2,
      subscriptionVendors: 0,
      monthly: { '2026-11': 4 },
    }));
    await expect(vendorStatSnapshots.countScopedVendorsInCategory({ category: 'IT', buyerId: 'b-alpha', now: NOW })).resolves.toBe(0);

    pool.query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT cutoff_date, payload')) return { rows: [{ cutoff_date: null, payload: '{}' }] };
      return { rows: [{ monthly_json: 'not json' }] };
    });
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();

    pool.query.mockImplementation(async (sql) => {
      if (sql.startsWith('SELECT cutoff_date, payload')) return { rows: [{ cutoff_date: CUTOFF, payload: '{}' }] };
      if (sql.startsWith('INSERT')) return { rows: [] };
      return { rows: [{ monthly_json: 'not json' }, { category_key: null, public_all: 1 }] };
    });
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toEqual(expect.objectContaining({ totalVendors: 0, monthly: {} }));
    await expect(vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW })).resolves.toEqual({ cutoffDate: CUTOFF, categories: 0 });
    pool.query.mockResolvedValue({});
    await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();
    await expect(vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW })).resolves.toEqual({ cutoffDate: CUTOFF, totalVendors: 0 });
    await expect(vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW })).resolves.toEqual({ cutoffDate: CUTOFF, categories: 0 });
  });

  test('the category snapshot keys categories as lower() does and skips vendors without one', async () => {
    seedVendors(db, { days: [new Date(NOW - DAY_MS)], perDay: 20 });
    const result = await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW });
    expect(result).toEqual({ cutoffDate: CUTOFF, categories: 3 });
    const stored = JSON.parse(db.prepare('SELECT payload FROM vendor_stat_snapshots WHERE snapshot_key = ?').get(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY).payload);
    expect(Object.keys(stored).sort()).toEqual(['civil works', 'electrical', 'it']);
    expect(stored.it[0]).toBeGreaterThanOrEqual(stored.it[1]);
    expect(stored.it[2]).toBe('IT');

    // Public category counts and filter list reuse the same snapshot.
    const pubAll = await vendorStatSnapshots.countPublicVendorsInCategory({ category: 'IT', activeOnly: false, now: NOW });
    const pubActive = await vendorStatSnapshots.countPublicVendorsInCategory({ category: 'IT', activeOnly: true, now: NOW });
    expect(pubAll).toBeGreaterThanOrEqual(pubActive);
    expect(await vendorStatSnapshots.countPublicVendorsInCategory()).toBeNull();
    expect(await vendorStatSnapshots.getPublicVendorCategories({ now: NOW })).toEqual(['Civil Works', 'Electrical', 'IT']);

    // Legacy snapshot payloads without display names return null so callers fall back to live DISTINCT.
    db.prepare('UPDATE vendor_stat_snapshots SET payload = ? WHERE snapshot_key = ?').run(
      JSON.stringify({ it: [3, 2] }),
      VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY
    );
    queryCache.clear();
    expect(await vendorStatSnapshots.getPublicVendorCategories({ now: NOW })).toBeNull();
    expect(await vendorStatSnapshots.countPublicVendorsInCategory({ category: 'Unknown', activeOnly: true, now: NOW })).toBe(0);

    // Off D1 or without a usable snapshot, both readers return null.
    expireSnapshots();
    expect(await vendorStatSnapshots.countPublicVendorsInCategory({ category: 'IT', now: NOW })).toBeNull();
    expect(await vendorStatSnapshots.getPublicVendorCategories({ now: NOW })).toBeNull();
    globalThis.__CF_ENV__ = undefined;
    expect(await vendorStatSnapshots.countPublicVendorsInCategory({ category: 'IT', now: NOW })).toBeNull();
    expect(await vendorStatSnapshots.getPublicVendorCategories({ now: NOW })).toBeNull();
  });

  describe('refreshMissingVendorStatSnapshots (10-minute cron)', () => {
    const fullScans = () => statements.filter((s) => s.sql.includes('+created_at < ?'));
    const noSleep = () => Promise.resolve();
    const storedKeys = () => db.prepare('SELECT snapshot_key FROM vendor_stat_snapshots ORDER BY snapshot_key')
      .all().map((row) => row.snapshot_key);

    test('writes both snapshots when none exist, after which KPI reads use them', async () => {
      seedVendors(db, { days: beforeCutoff, perDay: 10 });
      const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
      await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toBeNull();

      const result = await vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep });

      expect(result).toEqual({ refreshed: [VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY] });
      expect(storedKeys()).toEqual([VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY].sort());
      expect(info).toHaveBeenCalledWith('Wrote missing vendor stat snapshots', { refreshed: result.refreshed }, 'DATABASE_QUERY');
      await expect(vendorStatSnapshots.getVendorTotals({ now: NOW })).resolves.toEqual(
        expect.objectContaining({ cutoffDate: CUTOFF, totalVendors: liveKpi().total_suppliers })
      );
    });

    test('a usable snapshot costs one primary-key read each and is not recomputed', async () => {
      seedVendors(db, { days: beforeCutoff, perDay: 5 });
      await vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep });
      statements.length = 0;
      const info = jest.spyOn(logger, 'info').mockImplementation(() => {});

      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW + 60 * 60 * 1000, sleep: noSleep })).resolves.toEqual({ refreshed: [] });

      expect(statements.map((s) => s.sql)).toEqual([
        'SELECT cutoff_date, payload FROM vendor_stat_snapshots WHERE snapshot_key = ?',
        'SELECT cutoff_date, payload FROM vendor_stat_snapshots WHERE snapshot_key = ?',
      ]);
      expect(statements[0].plan.join(' | ')).toContain('USING INDEX sqlite_autoindex_vendor_stat_snapshots_1 (snapshot_key=?)');
      expect(fullScans()).toHaveLength(0);
      expect(info).not.toHaveBeenCalledWith('Wrote missing vendor stat snapshots', expect.anything(), 'DATABASE_QUERY');
    });

    test('rewrites only the snapshot that is missing or older than MAX_AGE_DAYS', async () => {
      seedVendors(db, { days: beforeCutoff, perDay: 5 });
      await vendorStatSnapshots.refreshVendorTotalsSnapshot({ now: NOW - (VENDOR_STAT_SNAPSHOT_CONFIG.MAX_AGE_DAYS + 1) * DAY_MS });
      await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW });

      const result = await vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW });

      expect(result).toEqual({ refreshed: [VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY] });
      const cutoffs = db.prepare('SELECT snapshot_key, cutoff_date FROM vendor_stat_snapshots').all();
      expect(cutoffs.every((row) => row.cutoff_date === CUTOFF)).toBe(true);
    });

    test('reads past the cache, so a snapshot written by another isolate is not computed again', async () => {
      // This isolate cached "no snapshot" for both keys.
      await vendorStatSnapshots.getVendorTotals({ now: NOW });
      await vendorStatSnapshots.countScopedVendorsInCategory({ category: 'IT', buyerId: 'b-alpha', now: NOW });
      // Another isolate wrote both rows meanwhile (straight into the table, so this cache still holds the miss).
      const insert = db.prepare('INSERT INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload) VALUES (?, ?, ?, ?)');
      insert.run(VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, CUTOFF, new Date(NOW).toISOString(), '{"totalVendors":0}');
      insert.run(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, CUTOFF, new Date(NOW).toISOString(), '{}');
      statements.length = 0;

      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW })).resolves.toEqual({ refreshed: [] });
      expect(fullScans()).toHaveLength(0);
    });

    test('does nothing off D1 or before migration 0052, and never scans vendors for a table it cannot write', async () => {
      globalThis.__CF_ENV__ = undefined;
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots()).resolves.toEqual({ refreshed: [] });

      installD1Binding(db, statements);
      seedVendors(db, { days: beforeCutoff, perDay: 5 });
      db.exec('DROP TABLE vendor_stat_snapshots');
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const query = jest.spyOn(pool, 'query');
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW })).resolves.toEqual({ refreshed: [] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('does not exist yet'), expect.any(Object), 'DATABASE_QUERY');
      // One failed snapshot read, and no vendor scan for a snapshot that could not be stored.
      expect(query).toHaveBeenCalledTimes(1);
      expect(fullScans()).toHaveLength(0);

      // Within the missing-table backoff the next run sends nothing at all.
      query.mockClear();
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW })).resolves.toEqual({ refreshed: [] });
      expect(query).not.toHaveBeenCalled();
    });

    test('a non-retryable refresh failure is reported to the cron, while D1 overload or chunk pauses stop cleanly and resume next run', async () => {
      seedVendors(db, { days: beforeCutoff, perDay: 10 });
      const realQuery = pool.query.bind(pool);
      const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      // Non-retryable error during chunk refresh rejects to the cron.
      jest.spyOn(pool, 'query').mockImplementation(async (sql, params, options) => {
        if (sql.includes('+created_at < $3')) throw new Error('disk I/O error');
        return realQuery(sql, params, options);
      });
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep })).rejects.toThrow('disk I/O error');
      expect(storedKeys()).toEqual([]);

      // Non-retryable error on snapshot lookup rejects; overload on lookup pauses cleanly.
      pool.query.mockRejectedValueOnce(new Error('corrupt index'));
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep })).rejects.toThrow('corrupt index');
      pool.query.mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded'));
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep })).resolves.toEqual({ refreshed: [] });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('D1 rejected snapshot lookup'), expect.any(Object), 'DATABASE_QUERY');

      // Already-overloaded isolate exits immediately without querying.
      jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValueOnce(true);
      await expect(vendorStatSnapshots.refreshMissingVendorStatSnapshots({ now: NOW, sleep: noSleep })).resolves.toEqual({ refreshed: [] });

      // Chunk-limited run pauses after totals progress and completes on subsequent runs.
      pool.query.mockRestore();
      const firstPass = await vendorStatSnapshots.refreshMissingVendorStatSnapshots({
        now: NOW, chunkRows: 15, maxChunks: 2, sleep: noSleep,
      });
      expect(firstPass).toEqual({ refreshed: [] });
      const secondPass = await vendorStatSnapshots.refreshMissingVendorStatSnapshots({
        now: NOW, chunkRows: 15, maxChunks: 10, sleep: noSleep,
      });
      expect(secondPass).toEqual({ refreshed: [VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY] });
    });

    test('getPublicVendorCategoryCounts combines snapshot category counts with recent vendors', async () => {
      seedVendors(db, {
        days: [new Date(NOW - 2 * DAY_MS), new Date(NOW + 1000)],
        perDay: 4,
      });
      await vendorStatSnapshots.refreshVendorCategorySnapshot({ now: NOW, sleep: noSleep });
      const counts = await vendorStatSnapshots.getPublicVendorCategoryCounts({ activeOnly: true, now: NOW });
      expect(counts).toBeTruthy();
      expect(counts['civil works']).toBeGreaterThan(0);

      const allCounts = await vendorStatSnapshots.getPublicVendorCategoryCounts({ activeOnly: false, now: NOW });
      expect(allCounts).toBeTruthy();
      expect(allCounts['civil works']).toBeGreaterThanOrEqual(counts['civil works']);

      jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
      const nullCounts = await vendorStatSnapshots.getPublicVendorCategoryCounts({ now: NOW });
      expect(nullCounts).toBeNull();
    });
  });
});
