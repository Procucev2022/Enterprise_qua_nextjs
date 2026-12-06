// vendor_search_text (migration 0055): the trigger-maintained search text, its cron backfill, and the
// D1 vendor directory search that reads it. Runs on the real D1 schema (schema.d1.sql plus every
// migration) in node:sqlite, which, like D1, has no ANALYZE statistics.
const fs = require('fs');
const path = require('path');
const { DatabaseSync, createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');
const d1Bridge = require('../src/db/d1Bridge');
const domainQueries = require('../src/db/domainQueries');
const vendorSearchText = require('../src/db/vendorSearchTextQueries');
const { logger } = require('../src/services/loggerService');
const { VENDOR_SEARCH_TEXT_CONFIG } = require('../src/config/constants');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const MIGRATION_SQL = fs.readFileSync(path.resolve(__dirname, '../src/db/migrations/0055_vendor_search_text.d1.sql'), 'utf8');
const withoutWhitespace = (sql) => sql.replace(/\s+/g, '');
const fullScanOf = (table, plan) => new RegExp(`(^| \\| )SCAN ${table}( \\||$)`).test(plan);

let seq = 0;
function insertVendor(db, { id, email, category = 'Industrial Machinery', status = 'ACTIVE', source = null, createdAt, raw = {} } = {}) {
  seq += 1;
  const vendorId = id || `v-search-${seq}`;
  const ts = createdAt || new Date(Date.UTC(2026, 10, 1) + seq * 60_000).toISOString();
  db.prepare(`INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    vendorId,
    email === undefined ? `${vendorId}@vendors.test` : email,
    category,
    status,
    source,
    ts,
    ts,
    JSON.stringify({ id: vendorId, name: `Vendor ${seq}`, ...raw })
  );
  return vendorId;
}

/** The search text the backfill computes for a vendor, straight from its row. */
function expectedText(db, vendorId) {
  return db.prepare(`SELECT ${vendorSearchText.vendorSearchTextSql()} AS t FROM vendors WHERE id = ?`).get(vendorId).t;
}

function searchRows(db) {
  return db.prepare('SELECT created_at, vendor_id, search_text FROM vendor_search_text ORDER BY vendor_id').all()
    .map((row) => ({ ...row }));
}

const totalChanges = (db) => db.prepare('SELECT total_changes() AS c').get().c;

describeWithSqlite('vendor_search_text (migration 0055)', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = installD1Binding(db);
    queryCache.clear();
    vendorSearchText.__resetForTests();
    d1Bridge.resetD1OverloadState();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    vendorSearchText.__resetForTests();
    d1Bridge.resetD1OverloadState();
    db.close();
  });

  describe('the migration', () => {
    test('uses the same search text expression as the backfill, for NEW and OLD rows', () => {
      const migration = withoutWhitespace(MIGRATION_SQL);
      expect(migration).toContain(withoutWhitespace(vendorSearchText.vendorSearchTextSql('NEW.')));
      expect(migration).toContain(withoutWhitespace(vendorSearchText.vendorSearchTextSql('OLD.')));
      expect(withoutWhitespace(vendorSearchText.BACKFILL_BATCH_SQL)).toContain(withoutWhitespace(vendorSearchText.vendorSearchTextSql()));
    });

    test('reads no vendor rows: it only creates tables, an index on the new table, triggers and the state row', () => {
      const { splitStatements } = require('../scripts/migrate-d1');
      const migrationStatements = splitStatements(MIGRATION_SQL);
      const kinds = migrationStatements.map((statement) => statement.split(/\s+/).slice(0, 2).join(' ').toUpperCase());
      expect(kinds).toEqual([
        'CREATE TABLE', 'CREATE INDEX', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TRIGGER', 'CREATE TABLE', 'INSERT OR',
      ]);
      // splitStatements drops the comments, which mention the virtual table this replaces.
      expect(migrationStatements.join(';\n')).not.toMatch(/\bUPDATE\s+vendors\b|\bFROM\s+vendors\b|VIRTUAL\s+TABLE/i);
      // The index is on the new, empty table, not on vendors (migrate-d1 treats those specially).
      expect(MIGRATION_SQL).toMatch(/CREATE INDEX IF NOT EXISTS idx_vendor_search_text_vendor ON vendor_search_text \(vendor_id\);/);
      // The triggers come before the state table, so wherever the backfill can run they exist.
      expect(MIGRATION_SQL.indexOf('CREATE TRIGGER')).toBeLessThan(MIGRATION_SQL.indexOf('CREATE TABLE IF NOT EXISTS vendor_search_text_backfill'));
    });

    test('applies twice without error, as a rerun after a partly applied deploy would', () => {
      const { splitStatements } = require('../scripts/migrate-d1');
      for (const statement of splitStatements(MIGRATION_SQL)) db.exec(`${statement};`);
      expect(db.prepare('SELECT * FROM vendor_search_text_backfill').all().map((row) => ({ ...row })))
        .toEqual([expect.objectContaining({ id: 1, last_vendor_rowid: 0, completed_at: null })]);
    });
  });

  describe('query plans', () => {
    const planOf = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail).join(' | ');

    test('every statement the triggers, the backfill and the readiness check run is index driven', () => {
      // The trigger bodies delete by vendor_id through idx_vendor_search_text_vendor.
      expect(planOf('DELETE FROM vendor_search_text WHERE vendor_id = ?', 'v-1')).toContain('SEARCH vendor_search_text USING INDEX idx_vendor_search_text_vendor (vendor_id=?)');
      expect(planOf('DELETE FROM vendor_search_text WHERE vendor_id IN (?, ?)', 'v-1', 'v-2')).toContain('SEARCH vendor_search_text USING INDEX idx_vendor_search_text_vendor (vendor_id=?)');
      // A backfill batch reads one rowid range of vendors.
      const batchSql = vendorSearchText.BACKFILL_BATCH_SQL.replace(/\$\d+/g, '?');
      expect(planOf(batchSql, 0, 1000)).toBe('SEARCH vendors USING INTEGER PRIMARY KEY (rowid>? AND rowid<?)');
      expect(planOf('SELECT last_vendor_rowid, completed_at FROM vendor_search_text_backfill WHERE id = 1')).toBe('SEARCH vendor_search_text_backfill USING INTEGER PRIMARY KEY (rowid=?)');
      expect(fullScanOf('vendors', planOf('SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS max_rowid FROM vendors'))).toBe(false);
    });
  });

  describe('the triggers on vendors', () => {
    test('write the search text of a new vendor, and skip a vendor without an id', () => {
      const id = insertVendor(db, {
        category: 'IT',
        raw: { name: 'Alpha Tech', majorCategory: 'Information Technology', minorCategories: ['Laptops'], contactPerson: 'Ravi', contact: 9876543210, city: 'Pune', location: 'Hinjewadi', deliveryLocation: 'Pan India' },
      });
      db.prepare("INSERT INTO vendors (id, email, major_category, created_at, updated_at, raw) VALUES (NULL, 'noid@vendors.test', 'IT', '2026-11-01', '2026-11-01', '{}')").run();

      expect(searchRows(db)).toEqual([{ created_at: expect.any(String), vendor_id: id, search_text: expectedText(db, id) }]);
      expect(searchRows(db)[0].search_text.split('\u001f')).toEqual([
        'it', 'information technology', `${id}@vendors.test`, 'alpha tech', '["laptops"]', 'ravi', '9876543210', 'hinjewadi', 'pune', 'pan india',
      ]);
    });

    test('rewrite the row when a searched field, the id or created_at changes, and write nothing for other changes', () => {
      const id = insertVendor(db, { raw: { name: 'Beta Pumps' } });

      let before = totalChanges(db);
      db.prepare("UPDATE vendors SET raw = json_set(raw, '$.freeQuotationCredits', 3), status = 'INACTIVE' WHERE id = ?").run(id);
      expect(totalChanges(db) - before).toBe(1);

      before = totalChanges(db);
      db.prepare("UPDATE vendors SET raw = json_set(raw, '$.name', 'Beta Hydraulics') WHERE id = ?").run(id);
      expect(totalChanges(db) - before).toBe(3);
      expect(searchRows(db)[0].search_text).toContain('beta hydraulics');

      db.prepare("UPDATE vendors SET created_at = '2027-02-01T00:00:00.000Z' WHERE id = ?").run(id);
      expect(searchRows(db)).toEqual([{ created_at: '2027-02-01T00:00:00.000Z', vendor_id: id, search_text: expectedText(db, id) }]);

      db.prepare("UPDATE vendors SET id = 'v-renamed' WHERE id = ?").run(id);
      expect(searchRows(db).map((row) => row.vendor_id)).toEqual(['v-renamed']);
    });

    test('follow the upsert the app writes vendors with, and remove the row of a deleted vendor', () => {
      const upsert = (raw, category) => db.prepare(`INSERT INTO vendors (id, email, major_category, status, source, raw, updated_at)
        VALUES ('v-up', 'up@vendors.test', ?, 'ACTIVE', NULL, ?, CURRENT_TIMESTAMP)
        ON CONFLICT (id) DO UPDATE SET email = EXCLUDED.email, major_category = EXCLUDED.major_category,
          raw = EXCLUDED.raw, updated_at = CURRENT_TIMESTAMP`).run(category, JSON.stringify(raw));
      upsert({ id: 'v-up', name: 'Gamma Valves' }, 'Valves');
      upsert({ id: 'v-up', name: 'Gamma Flow Controls' }, 'Instrumentation');

      expect(searchRows(db)).toHaveLength(1);
      expect(searchRows(db)[0].search_text).toBe(expectedText(db, 'v-up'));
      expect(searchRows(db)[0].search_text).toContain('gamma flow controls');

      db.prepare("DELETE FROM vendors WHERE id = 'v-up'").run();
      expect(searchRows(db)).toEqual([]);
    });
  });

  describe('backfillVendorSearchText', () => {
    const noSleep = () => Promise.resolve();

    /** Vendors that existed before the migration: their rows are not in vendor_search_text yet. */
    function seedPreMigrationVendors(count) {
      const ids = Array.from({ length: count }, (_, index) => insertVendor(db, { raw: { name: `Legacy Supplier ${index}` } }));
      db.prepare('DELETE FROM vendor_search_text').run();
      return ids;
    }

    function withConfig(overrides, run) {
      let result;
      jest.isolateModules(() => {
        jest.doMock('../src/config/constants', () => {
          const actual = jest.requireActual('../src/config/constants');
          return { ...actual, VENDOR_SEARCH_TEXT_CONFIG: { ...actual.VENDOR_SEARCH_TEXT_CONFIG, ...overrides } };
        });
        result = run(
          require('../src/db/vendorSearchTextQueries'),
          require('../src/db/d1Bridge'),
          require('../src/services/loggerService').logger
        );
      });
      return result;
    }

    test('copies every vendor in rowid batches across cron runs, then marks the copy complete', async () => {
      const ids = seedPreMigrationVendors(7);
      let infoSpy;

      const [first, second, third] = await withConfig({ BACKFILL_BATCH_ROWS: 2, BACKFILL_MAX_BATCHES_PER_RUN: 2 }, async (module, bridge, isolatedLogger) => {
        infoSpy = jest.spyOn(isolatedLogger, 'info');
        return [
          await module.backfillVendorSearchText({ sleep: noSleep }),
          await module.backfillVendorSearchText({ sleep: noSleep }),
          await module.backfillVendorSearchText({ sleep: noSleep }),
        ];
      });

      expect(first).toEqual({ completed: false, batches: 2, cursor: 4, maxRowid: 7, stoppedBy: 'batch-limit' });
      expect(second).toEqual({ completed: true, batches: 2, cursor: 7, maxRowid: 7, stoppedBy: null });
      expect(third).toEqual({ completed: true, batches: 0, cursor: 7 });
      expect(searchRows(db).map((row) => row.vendor_id).sort()).toEqual([...ids].sort());
      for (const row of searchRows(db)) expect(row.search_text).toBe(expectedText(db, row.vendor_id));
      const state = db.prepare('SELECT last_vendor_rowid, completed_at FROM vendor_search_text_backfill').get();
      expect(state.last_vendor_rowid).toBe(7);
      expect(state.completed_at).toEqual(expect.any(String));
      expect(infoSpy).toHaveBeenCalledWith('Vendor search text copy complete', expect.objectContaining({ batches: 2, cursor: 7 }), 'DATABASE_QUERY');
    });

    test('keeps the rows the triggers wrote for vendors changed during the copy', async () => {
      const [changed] = seedPreMigrationVendors(3);
      db.prepare("UPDATE vendors SET raw = json_set(raw, '$.name', 'Renamed During Copy') WHERE id = ?").run(changed);

      const result = await vendorSearchText.backfillVendorSearchText({ sleep: noSleep });

      expect(result.completed).toBe(true);
      expect(searchRows(db)).toHaveLength(3);
      expect(searchRows(db).find((row) => row.vendor_id === changed).search_text).toContain('renamed during copy');
    });

    test('pauses between batches and stops a run at its time budget', async () => {
      seedPreMigrationVendors(5);
      const sleep = jest.fn(() => Promise.resolve());
      let clock = 0;
      const now = () => clock;

      const result = await withConfig({ BACKFILL_BATCH_ROWS: 1, BACKFILL_RUN_BUDGET_MS: 100 }, (module) => {
        sleep.mockImplementation(() => { clock += 60; return Promise.resolve(); });
        return module.backfillVendorSearchText({ now, sleep });
      });

      expect(result).toEqual(expect.objectContaining({ completed: false, batches: 2, cursor: 2, stoppedBy: 'time-budget' }));
      expect(sleep).toHaveBeenCalledWith(VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_PAUSE_MS);
    });

    test('stops without a batch while D1 is overloaded, and stops when D1 rejects a batch as overloaded or over its CPU limit', async () => {
      seedPreMigrationVendors(3);
      let warnSpy;

      const results = await withConfig({}, async (module, bridge, isolatedLogger) => {
        warnSpy = jest.spyOn(isolatedLogger, 'warn');
        const out = [];
        jest.spyOn(bridge, 'isD1Overloaded').mockReturnValueOnce(true);
        out.push(await module.backfillVendorSearchText({ sleep: noSleep }));
        jest.spyOn(bridge, 'batchD1').mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded. Too many requests queued.'));
        out.push(await module.backfillVendorSearchText({ sleep: noSleep }));
        bridge.batchD1.mockRejectedValueOnce(new Error('D1_ERROR: exceeded its CPU time limit'));
        out.push(await module.backfillVendorSearchText({ sleep: noSleep }));
        bridge.batchD1.mockRejectedValueOnce(new Error('UNIQUE constraint failed: something else'));
        await expect(module.backfillVendorSearchText({ sleep: noSleep })).rejects.toThrow('UNIQUE constraint failed');
        return out;
      });

      expect(results.map((result) => result.stoppedBy)).toEqual(['d1-overloaded', 'd1-overloaded', 'd1-cpu-limit']);
      expect(results.every((result) => result.batches === 0 && result.completed === false)).toBe(true);
      expect(warnSpy).toHaveBeenCalledWith(
        'Vendor search text copy paused: D1 rejected a batch; the next cron run continues',
        expect.objectContaining({ cursor: 0, maxRowid: 3, batches: 0 }),
        'DATABASE_QUERY'
      );
      expect(db.prepare('SELECT last_vendor_rowid FROM vendor_search_text_backfill').get().last_vendor_rowid).toBe(0);
      expect(searchRows(db)).toEqual([]);
    });

    test('waits between batches on a real timer by default', async () => {
      seedPreMigrationVendors(2);
      const setTimeoutSpy = jest.spyOn(global, 'setTimeout');

      const result = await withConfig({ BACKFILL_BATCH_ROWS: 1, BACKFILL_PAUSE_MS: 1 }, (module) => module.backfillVendorSearchText());

      expect(result).toEqual(expect.objectContaining({ completed: true, batches: 2 }));
      expect(setTimeoutSpy).toHaveBeenCalledWith(expect.any(Function), 1);
    });

    test('completes at once on an empty vendors table', async () => {
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep }))
        .resolves.toEqual({ completed: true, batches: 0, cursor: 0, maxRowid: 0, stoppedBy: null });
      await expect(vendorSearchText.isVendorSearchTextReady()).resolves.toBe(true);
    });

    test('does nothing before migration 0055, without a state row, or off D1', async () => {
      const infoSpy = jest.spyOn(logger, 'info');
      db.exec('DROP TABLE vendor_search_text_backfill');
      await expect(vendorSearchText.backfillVendorSearchText()).resolves.toEqual({ completed: false, batches: 0, stoppedBy: 'not-migrated' });
      expect(infoSpy).toHaveBeenCalledWith('vendor_search_text does not exist yet (migration 0055); nothing to copy', {}, 'DATABASE_QUERY');

      db.exec('CREATE TABLE vendor_search_text_backfill (id INTEGER PRIMARY KEY, last_vendor_rowid INTEGER, completed_at TEXT, updated_at TEXT)');
      await expect(vendorSearchText.backfillVendorSearchText()).resolves.toEqual({ completed: false, batches: 0, stoppedBy: 'not-migrated' });
      // Stage runs this every 10 minutes until someone applies the migration: one line per isolate.
      expect(infoSpy.mock.calls.filter(([message]) => message.startsWith('vendor_search_text does not exist yet'))).toHaveLength(1);

      globalThis.__CF_ENV__ = {};
      await expect(vendorSearchText.backfillVendorSearchText()).resolves.toEqual({ completed: false, batches: 0, stoppedBy: 'no-d1' });
    });

    test('rethrows a state read error that is not a missing table and pauses cleanly on D1 overload or CPU limit during setup/completion', async () => {
      const pool = require('../src/db/pool');
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const realQuery = pool.query.bind(pool);

      // Upfront overload avoids even reading vendor_search_text_backfill.
      jest.spyOn(d1Bridge, 'isD1Overloaded').mockReturnValueOnce(true);
      const querySpy = jest.spyOn(pool, 'query');
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep }))
        .resolves.toEqual({ completed: false, batches: 0, stoppedBy: 'd1-overloaded' });
      expect(querySpy).not.toHaveBeenCalled();

      // State read: non-pausable rethrows; pausable pauses cleanly.
      querySpy.mockRejectedValueOnce(new Error('disk I/O error'));
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep })).rejects.toThrow('disk I/O error');
      querySpy.mockRejectedValueOnce(new Error('D1_ERROR: D1 DB is overloaded'));
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep }))
        .resolves.toEqual({ completed: false, batches: 0, stoppedBy: 'd1-overloaded' });

      // MAX(rowid) read: pausable pauses cleanly; non-pausable rethrows.
      querySpy.mockImplementation(async (sql, params, options) => {
        if (sql.includes('MAX(rowid)')) throw new Error('D1_ERROR: exceeded its CPU time limit');
        return realQuery(sql, params, options);
      });
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep }))
        .resolves.toEqual({ completed: false, batches: 0, cursor: 0, stoppedBy: 'd1-cpu-limit' });
      querySpy.mockImplementation(async (sql, params, options) => {
        if (sql.includes('MAX(rowid)')) throw new Error('max rowid fatal');
        return realQuery(sql, params, options);
      });
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep })).rejects.toThrow('max rowid fatal');

      // Completion update: pausable pauses cleanly; non-pausable rethrows.
      querySpy.mockImplementation(async (sql, params, options) => {
        if (sql.includes('SET completed_at')) throw new Error('D1_ERROR: D1 DB is overloaded');
        return realQuery(sql, params, options);
      });
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep }))
        .resolves.toEqual({ completed: false, batches: 0, cursor: 0, maxRowid: 0, stoppedBy: 'd1-overloaded' });
      querySpy.mockImplementation(async (sql, params, options) => {
        if (sql.includes('SET completed_at')) throw new Error('complete update fatal');
        return realQuery(sql, params, options);
      });
      await expect(vendorSearchText.backfillVendorSearchText({ sleep: noSleep })).rejects.toThrow('complete update fatal');
      expect(warnSpy).toHaveBeenCalled();
    });
  });

  describe('isVendorSearchTextReady', () => {
    const complete = () => db.prepare("UPDATE vendor_search_text_backfill SET completed_at = '2026-12-05T10:00:00.000Z' WHERE id = 1").run();
    const stateReads = () => statements.filter((s) => s.sql.includes('FROM vendor_search_text_backfill')).length;

    test('is false until the copy completes, rereads the state only after READY_RECHECK_MS, then stays true', async () => {
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 1_000 })).toBe(false);
      complete();
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 2_000 })).toBe(false);
      expect(stateReads()).toBe(1);

      expect(await vendorSearchText.isVendorSearchTextReady({ now: 1_000 + VENDOR_SEARCH_TEXT_CONFIG.READY_RECHECK_MS })).toBe(true);
      db.prepare('UPDATE vendor_search_text_backfill SET completed_at = NULL').run();
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 9_999_999_999 })).toBe(true);
      expect(stateReads()).toBe(2);
    });

    test('shares one state read between concurrent callers', async () => {
      complete();
      const answers = await Promise.all([1, 2, 3].map(() => vendorSearchText.isVendorSearchTextReady({ now: 5_000 })));
      expect(answers).toEqual([true, true, true]);
      expect(stateReads()).toBe(1);
    });

    test('is false off D1, before migration 0055, and when the state cannot be read', async () => {
      const warnSpy = jest.spyOn(logger, 'warn');
      db.exec('DROP TABLE vendor_search_text_backfill');
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 1 })).toBe(false);

      vendorSearchText.__resetForTests();
      jest.spyOn(require('../src/db/pool'), 'query').mockRejectedValueOnce(new Error('network connection lost'));
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 1 })).toBe(false);
      expect(warnSpy).toHaveBeenCalledWith(
        'Could not read the vendor search text state; the directory search reads vendor JSON',
        expect.objectContaining({ operation: 'vendor-search-text-ready' }),
        'DATABASE_QUERY'
      );

      vendorSearchText.__resetForTests();
      globalThis.__CF_ENV__ = {};
      expect(await vendorSearchText.isVendorSearchTextReady({ now: 1 })).toBe(false);
    });
  });

  describe('the D1 vendor directory search', () => {
    // Fields the search compares, with short tokens on word boundaries, plus near misses.
    const FIXTURES = [
      { category: 'IT', raw: { name: 'Nimbus IT Services', city: 'Pune', minorCategories: ['Laptops', 'Networking'] } },
      { category: 'Industrial Machinery', raw: { name: 'Switches & Gears Co', contactPerson: 'Anita Rao', location: 'Bhosari MIDC' } },
      { category: 'Electrical & Electronics', raw: { name: 'Volt Line Traders', contact: '9876501234', deliveryLocation: 'Pan India' } },
      { category: null, raw: { majorCategory: 'Civil Works', name: 'Sai Constructions', city: 'Nashik', state: 'Maharashtra', pincode: '422001' } },
      { category: 'Chemicals', raw: { category: 'Chemicals', name: 'Hydra Chem', minorCategories: ['IT Consumables'], city: 'Surat', state: 'Gujarat', pincode: '395003' } },
      { category: 'Safety & PPE', status: 'INACTIVE', raw: { name: 'Rare Zyxwq Safety', city: 'Pune' } },
      { category: 'Office Supplies', raw: { name: 'Zyxwq Paper Mart', buyerId: 'buyer-77', city: 'Mumbai' } },
      { category: 'Office Supplies', source: 'buyer_uploaded', raw: { name: 'Owned By Other Buyer Zyxwq', buyerId: 'buyer-99' } },
      { category: 'Industrial Machinery', raw: { name: 'Pump House', majorCategory: 'Pumps', contact: 9123456789, city: 'Pune', pincode: '411019' } },
      { category: 'IT', raw: { name: 'Hp Solutions', contactPerson: 'it desk', location: 'Pune IT Park' } },
      { category: 'Industrial Machinery', raw: { name: 'Unicode Ünïcode Works', city: 'Köln' } },
    ];
    let ids;

    beforeEach(() => {
      ids = FIXTURES.map((fixture) => insertVendor(db, fixture));
      for (let index = 0; index < 30; index += 1) insertVendor(db, { raw: { name: `Filler Supplier ${index}`, city: 'Chennai' } });
    });

    async function search(options) {
      queryCache.clear();
      statements.length = 0;
      const page = await domainQueries.getVendorsPageFromDB({ limit: 5, offset: 0, ...options });
      const dataStmt = statements.find((s) => /^SELECT (vendors\.)?id/.test(s.sql));
      return { ids: page.rows.map((vendor) => vendor.id), total: page.total, sql: dataStmt.sql, plan: dataStmt.plan.join(' | ') };
    }

    async function bothWays(options) {
      vendorSearchText.__resetForTests();
      const legacy = await search(options);
      db.prepare("UPDATE vendor_search_text_backfill SET completed_at = '2026-12-05T10:00:00.000Z' WHERE id = 1").run();
      vendorSearchText.__resetForTests();
      const viaTable = await search(options);
      db.prepare('UPDATE vendor_search_text_backfill SET completed_at = NULL WHERE id = 1').run();
      return { legacy, viaTable };
    }

    test.each([
      ['a rare term', { search: 'zyxwq' }],
      ['a term that matches nothing', { search: 'nothing-matches-this' }],
      ['a common term, newest first with paging', { search: 'supplier', offset: 5 }],
      ['a short token on word boundaries', { search: 'it' }],
      ['a short token that is also a contact person', { search: 'hp' }],
      ['a phone number', { search: '98765' }],
      ['a minor category', { search: 'networking' }],
      ['raw majorCategory when the column is empty', { search: 'civil works' }],
      ['a delivery location', { search: 'pan india' }],
      ['several comma-separated tokens', { search: 'zyxwq, pump, volt' }],
      ['non-ASCII letters, which LIKE and lower() leave in their case', { search: 'Ünïcode' }],
      ['a non-ASCII city', { search: 'köln' }],
      ['a public listing', { search: 'zyxwq', publicOnly: true }],
      ['a buyer-scoped listing', { search: 'zyxwq', scopedBuyerId: 'buyer-77' }],
      ['active vendors only', { search: 'zyxwq', activeOnly: true }],
      ['a state', { search: 'chem', state: 'gujarat' }],
      ['a city with an alias', { search: 'sai', city: 'Nashik (Nasik)' }],
      ['a pincode prefix, which also counts', { search: 'pump', pincode: '411' }],
    ])('returns the same vendors in the same order as the raw JSON search: %s', async (_, options) => {
      const { legacy, viaTable } = await bothWays(options);

      expect(viaTable.ids).toEqual(legacy.ids);
      expect(viaTable.total).toBe(legacy.total);
      expect(legacy.sql).not.toContain('vendor_search_text');
      expect(viaTable.sql).toContain('FROM vendor_search_text AS s CROSS JOIN vendors');
      // The search rows drive the query; a vendor row is read by id, never scanned.
      expect(viaTable.plan).toMatch(/^SCAN s( |$)/);
      expect(viaTable.plan).toContain('SEARCH vendors USING INDEX sqlite_autoindex_vendors_1 (id=?)');
      expect(fullScanOf('vendors', viaTable.plan)).toBe(false);
      expect(viaTable.plan).not.toContain('TEMP B-TREE');
    });

    test('finds the rare-term vendors the fixtures name', async () => {
      const { viaTable } = await bothWays({ search: 'zyxwq', limit: 10 });
      expect(viaTable.ids).toEqual([ids[7], ids[6], ids[5]]);
    });

    test('tests each search row against every token before it reads a vendor', async () => {
      const { viaTable } = await bothWays({ search: 'zyxwq, pump' });
      expect(viaTable.sql).toMatch(/WHERE \(s\.search_text LIKE \?(\d)? OR s\.search_text LIKE \?/);
    });

    test.each([
      ['a category', { search: 'zyxwq', category: 'Office Supplies' }],
      ['an email token', { search: 'v-search-1@vendors.test' }],
      ['an email filter', { search: 'zyxwq', email: 'vendors.test' }],
      ['paid plans only', { search: 'zyxwq', subscriptionOnly: true }],
      ['buyer uploads only', { search: 'zyxwq', buyerUploadedOnly: true }],
      ['minor categories', { search: 'zyxwq', category: 'IT', minorTerms: ['laptops'] }],
    ])('keeps the vendors indexes for a search with %s', async (_, options) => {
      const { legacy, viaTable } = await bothWays(options);
      expect(viaTable.sql).not.toContain('vendor_search_text');
      expect(viaTable.ids).toEqual(legacy.ids);
    });

    test('searches raw JSON until the copy is complete, and splits a long token list the same way', async () => {
      const tokens = Array.from({ length: 30 }, (_, index) => `missing${index}`).concat(['zyxwq']).join(', ');
      const { legacy, viaTable } = await bothWays({ search: tokens, limit: 10 });

      expect(legacy.ids).toEqual([ids[7], ids[6], ids[5]]);
      expect(viaTable.ids).toEqual(legacy.ids);
      const tableStatements = statements.filter((s) => s.sql.includes('FROM vendor_search_text AS s'));
      expect(tableStatements.length).toBeGreaterThan(1);
    });
  });
});
