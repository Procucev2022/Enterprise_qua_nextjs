// Migration 0051 and the statements that rely on it. Each test runs the real D1 schema (schema.d1.sql
// plus every migration) in node:sqlite with no ANALYZE statistics, as on D1, and checks the plan.
const fs = require('fs');
const path = require('path');
const { DatabaseSync, createD1SqliteDatabase, installD1Binding, indexNames } = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');
const domainQueries = require('../src/db/domainQueries');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;
const BACKEND_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS = path.join(BACKEND_ROOT, 'src/db/migrations');

// getAssociatedBuyersForVendorFromDB's D1 statement before migration 0051.
const LEGACY_LINKED_VENDOR_SQL = `SELECT raw FROM vendors
  WHERE (lower(email) = lower(?) OR (raw->>'phone' = ? AND ? != ''))
    AND (raw->>'buyerId' IS NOT NULL OR raw->>'buyerAccountId' IS NOT NULL OR raw->>'buyerEmail' IS NOT NULL OR raw->>'addedByBuyerCompany' IS NOT NULL)
  LIMIT 25`;
// The buyer-scoped directory filter before the unary + on its public branch.
const LEGACY_SCOPED_PAGE_SQL = `SELECT id FROM vendors WHERE (
    (lower(json_extract(raw,'$.buyerId')) IS NULL AND lower(json_extract(raw,'$.buyerAccountId')) IS NULL)
    OR lower(json_extract(raw,'$.buyerId')) = lower(?)
    OR lower(json_extract(raw,'$.buyerAccountId')) = lower(?)
    OR lower(json_extract(raw,'$.buyerEmail')) = lower(?)
  ) ORDER BY created_at DESC LIMIT ? OFFSET ?`;

let sequence = 0;
function insertVendor(db, { email, phone, raw = {}, category = 'IT', createdAt }) {
  sequence += 1;
  const id = `v-${sequence}`;
  const created = createdAt || new Date(Date.UTC(2026, 10, 1) + sequence * 60 * 1000).toISOString();
  db.prepare(`INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
    VALUES (?, ?, ?, 'ACTIVE', NULL, ?, ?, ?)`).run(
    id, email || `${id}@vendors.test`, category, created, created, JSON.stringify({ id, ...(phone ? { phone } : {}), ...raw })
  );
  return id;
}

describeWithSqlite('vendor and chaser access paths (migration 0051)', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;
  let statements;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    statements = installD1Binding(db);
    queryCache.clear();
  });

  afterEach(() => {
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    db.close();
  });

  const planOf = (sql, ...args) => db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args).map((row) => row.detail).join(' | ');
  const fullScan = (plan) => /(^| \| )SCAN vendors( \||$)/.test(plan);

  test('the dossier buyer lookup searches the email and phone indexes and finds the same vendors', async () => {
    for (let i = 0; i < 200; i += 1) insertVendor(db, { phone: `98${String(i).padStart(8, '0')}` });
    insertVendor(db, { email: 'shared@vendor.test', raw: { buyerId: 'b-1', buyerEmail: 'buyer1@corp.test' } });
    insertVendor(db, { email: 'other@vendor.test', phone: '9800000007', raw: { buyerAccountId: 'acct-2' } });
    insertVendor(db, { phone: '9800000007', raw: { addedByBuyerCompany: 'Corp Three' } });
    insertVendor(db, { email: 'SHARED@vendor.test.alias', phone: '9811111111' });

    const cases = [
      { email: 'shared@vendor.test', phone: '9800000007' },
      { email: 'shared@vendor.test', phone: '' },
      { email: '', phone: '9800000007' },
    ];
    for (const vendor of cases) {
      statements.length = 0;
      queryCache.clear();
      await domainQueries.getAssociatedBuyersForVendorFromDB({ id: 'v-target', ...vendor }, 100);
      const lookup = statements.find((s) => s.sql.startsWith('SELECT raw FROM vendors WHERE rowid IN'));
      const plan = lookup.plan.join(' | ');
      if (vendor.email) expect(plan).toContain('idx_vendors_email_nocase (email=?)');
      if (vendor.phone) expect(plan).toContain('idx_vendors_buyer_linked_phone (<expr>=?)');
      expect(fullScan(plan)).toBe(false);

      const rowsNow = db.prepare(lookup.sql).all(...[vendor.email, vendor.phone].filter(Boolean));
      const rowsBefore = db.prepare(LEGACY_LINKED_VENDOR_SQL).all(vendor.email, vendor.phone, vendor.phone);
      const ids = (rows) => rows.map((row) => JSON.parse(row.raw).id).sort();
      expect(ids(rowsNow)).toEqual(ids(rowsBefore));
      expect(rowsNow.length).toBeGreaterThan(0);
    }
    // The legacy statement read every vendor.
    expect(fullScan(planOf(LEGACY_LINKED_VENDOR_SQL, 'a', 'b', 'b'))).toBe(true);
  });

  test('a buyer-scoped directory page walks the newest-first index instead of gathering every public vendor', async () => {
    for (let i = 0; i < 300; i += 1) {
      insertVendor(db, { raw: i % 25 === 0 ? { buyerId: i % 50 === 0 ? 'b-1' : 'b-2' } : {}, category: i % 2 ? 'IT' : 'Civil' });
    }
    insertVendor(db, { raw: { buyerEmail: 'b-1' } });

    for (const category of ['', 'IT']) {
      statements.length = 0;
      queryCache.clear();
      const page = await domainQueries.getVendorsPageFromDB({ limit: 20, offset: 0, scopedBuyerId: 'b-1', category, skipCount: true });
      const dataStatement = statements.find((s) => s.sql.startsWith('SELECT id, created_at, updated_at, raw FROM vendors'));
      const plan = dataStatement.plan.join(' | ');
      expect(plan).not.toContain('MULTI-INDEX OR');
      expect(plan).not.toContain('TEMP B-TREE');
      expect(plan).toContain(category ? 'idx_vendors_major_category_created_at' : 'idx_vendors_created_at');
      expect(page.rows).toHaveLength(20);
    }

    // Same rows, in the same order, as the statement before the change.
    queryCache.clear();
    const all = await domainQueries.getVendorsPageFromDB({ limit: 400, offset: 0, scopedBuyerId: 'b-1', skipCount: true });
    const before = db.prepare(LEGACY_SCOPED_PAGE_SQL).all('b-1', 'b-1', 'b-1', 400, 0).map((row) => row.id);
    expect(all.rows.map((v) => v.id)).toEqual(before);
    expect(before).toHaveLength(301 - 6);
    // Without statistics, the legacy filter gathered every match through the indexes and sorted them.
    expect(planOf(LEGACY_SCOPED_PAGE_SQL, 'b-1', 'b-1', 'b-1', 20, 0)).toContain('MULTI-INDEX OR');
  });

  test('the call log reads chaser_queue through idx_chaser_queue_channel_created_at in date order', () => {
    const plan = planOf(
      "SELECT id, rfq_number, vendor_name, vendor_phone, status, fire_at, fired_at, created_at, error FROM chaser_queue WHERE channel = 'call' AND created_at >= ? ORDER BY created_at",
      '2026-11-01'
    );
    expect(plan).toContain('SEARCH chaser_queue USING INDEX idx_chaser_queue_channel_created_at (channel=? AND created_at>?)');
    expect(plan).not.toContain('TEMP B-TREE');
  });

  test('the dropped indexes are gone and their queries use the index that covers them', () => {
    const vendorIndexes = indexNames(db, 'vendors');
    const rfqIndexes = indexNames(db, 'rfqs');
    for (const dropped of ['idx_vendors_email', 'idx_vendors_source', 'idx_vendors_major_category_nocase']) {
      expect(vendorIndexes).not.toContain(dropped);
    }
    expect(rfqIndexes).not.toContain('idx_rfqs_status');
    expect(rfqIndexes).not.toContain('idx_rfqs_rfq_number');

    expect(planOf('SELECT raw FROM vendors WHERE email = ? LIMIT 1', 'a@b.c')).toContain('sqlite_autoindex_vendors_2 (email=?)');
    expect(planOf('SELECT raw FROM rfqs WHERE rfq_number = ? LIMIT 1', 'RFQ-1')).toContain('sqlite_autoindex_rfqs_2 (rfq_number=?)');
    expect(planOf('SELECT raw FROM vendors WHERE major_category COLLATE NOCASE IN (?) ORDER BY created_at DESC LIMIT 10', 'IT'))
      .toContain('idx_vendors_major_category_created_at (major_category=?)');
    expect(planOf("SELECT COUNT(*) FROM vendors WHERE source = 'buyer_uploaded'")).toContain('idx_vendors_source_created (source=?)');
    expect(planOf('SELECT raw FROM rfqs WHERE status = ? ORDER BY created_at DESC LIMIT 10', 'Open')).toContain('idx_rfqs_status_created (status=?)');
  });

  test('both dialects ship the migrations and the local mock setup applies them', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(BACKEND_ROOT, 'package.json'), 'utf8'));
    for (const [version, script] of [
      ['0051_vendor_and_chaser_access_paths', 'db:migrate:d1:local:vendor-and-chaser-access-paths'],
      ['0052_vendor_stat_snapshots', 'db:migrate:d1:local:vendor-stat-snapshots'],
    ]) {
      expect(fs.existsSync(path.join(MIGRATIONS, `${version}.d1.sql`))).toBe(true);
      expect(fs.existsSync(path.join(MIGRATIONS, `${version}.pg.sql`))).toBe(true);
      expect(pkg.scripts[script]).toContain(`${version}.d1.sql`);
      expect(pkg.scripts['db:setup:mock:local']).toContain(script);
    }
    // The partial index repeats the dossier lookup's buyer-linked filter term for term.
    const d1Migration = fs.readFileSync(path.join(MIGRATIONS, '0051_vendor_and_chaser_access_paths.d1.sql'), 'utf8').replace(/\s+/g, ' ');
    expect(d1Migration).toContain("WHERE json_extract(raw, '$.buyerId') IS NOT NULL OR json_extract(raw, '$.buyerAccountId') IS NOT NULL OR json_extract(raw, '$.buyerEmail') IS NOT NULL OR json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL;");
  });
});
