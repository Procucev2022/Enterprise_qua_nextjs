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
const { exclusiveNocasePrefixUpperBound } = require('../src/config/constants');
const { queryCache } = require('../src/db/queryCache');

const MIGRATIONS_DIR = path.resolve(__dirname, '../src/db/migrations');
const D1_MIGRATION_SQL = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '0039_vendor_email_search_indexes.d1.sql'),
  'utf8'
);
const D1_RAW_EMAIL_MIGRATION_SQL = fs.readFileSync(
  path.join(MIGRATIONS_DIR, '0058_vendor_raw_email_nocase_index.d1.sql'),
  'utf8'
);

function setupSqliteVendorDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE vendors (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      major_category TEXT,
      status TEXT,
      source TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      raw TEXT NOT NULL
    );
    CREATE INDEX idx_vendors_created_at ON vendors (created_at DESC);
    ${D1_MIGRATION_SQL}
    ${D1_RAW_EMAIL_MIGRATION_SQL}
  `);

  const insert = db.prepare(
    'INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  );
  insert.run(
    'v-veera',
    'Veerababu.V@procucev.com',
    'Engineering Spares - Electrical',
    'verified',
    'self',
    '2026-11-16T08:00:00Z',
    '2026-11-16T08:00:00Z',
    JSON.stringify({
      id: 'v-veera',
      name: 'Veera Solutions Pvt Ltd',
      email: 'Veerababu.V@procucev.com',
      corporateEmail: 'Veerababu.V@procucev.com',
      majorCategory: 'Engineering Spares - Electrical',
    })
  );
  insert.run(
    'v-corp-only',
    null,
    'IT & Electronics',
    'verified',
    'self',
    '2026-11-16T07:00:00Z',
    '2026-11-16T07:00:00Z',
    JSON.stringify({
      id: 'v-corp-only',
      name: 'Corporate Only Vendor',
      corporateEmail: 'anshul.goel@procucev.com',
      majorCategory: 'IT & Electronics',
    })
  );
  insert.run(
    'v-underscore',
    'veerababu_other@procucev.com',
    'Engineering Spares - Electrical',
    'verified',
    'self',
    '2026-11-16T06:00:00Z',
    '2026-11-16T06:00:00Z',
    JSON.stringify({
      id: 'v-underscore',
      name: 'Underscore Neighbor',
      email: 'veerababu_other@procucev.com',
      majorCategory: 'Engineering Spares - Electrical',
    })
  );
  insert.run(
    'v-raw-email-only',
    null,
    'Professional Services',
    'verified',
    'self_registration',
    '2026-11-16T05:00:00Z',
    '2026-11-16T05:00:00Z',
    JSON.stringify({
      id: 'v-raw-email-only',
      name: 'Raw Email Only Vendor',
      email: 'Raw.Only@procucev.com',
      majorCategory: 'Professional Services',
    })
  );
  for (let i = 0; i < 400; i += 1) {
    const email = `noise${i}@supplier-${i}.example.net`;
    insert.run(
      `v-noise-${i}`,
      email,
      i % 2 === 0 ? 'Engineering Spares - Electrical' : 'Logistics & Packaging',
      'verified',
      'self',
      `2026-10-${String((i % 28) + 1).padStart(2, '0')}T00:00:00Z`,
      '2026-10-01T00:00:00Z',
      JSON.stringify({ id: `v-noise-${i}`, name: `Noise ${i}`, email, corporateEmail: email })
    );
  }
  db.exec('ANALYZE');
  return db;
}

describeWithSqlite('D1 indexed vendor email search in getVendorsPageFromDB', () => {
  const prevPool = pool.pool;
  const prevCfEnv = globalThis.__CF_ENV__;

  afterEach(() => {
    pool.pool = prevPool;
    globalThis.__CF_ENV__ = prevCfEnv;
    jest.restoreAllMocks();
    queryCache.clear();
  });

  test('exclusiveNocasePrefixUpperBound handles empty, ASCII, @ boundary, and max BMP fallback', () => {
    expect(exclusiveNocasePrefixUpperBound('')).toBe('');
    expect(exclusiveNocasePrefixUpperBound('veerababu.v@')).toBe('veerababu.v[');
    expect(exclusiveNocasePrefixUpperBound('Veerababu.V@procucev.com')).toBe('veerababu.v@procucev.con');
    expect(exclusiveNocasePrefixUpperBound('\uFFFF')).toBe('\uFFFF\uFFFF');
  });

  test('executes exact, prefix, corporateEmail, multi-email, and domain searches end-to-end through d1Bridge without table scans on @ prefixes', async () => {
    const db = setupSqliteVendorDb();
    const plans = [];

    const mockD1 = {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async all() {
                const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args);
                plans.push({ sql, plan });
                const results = db.prepare(sql).all(...args);
                return { results, success: true, meta: {} };
              },
            };
          },
        };
      },
    };
    pool.pool = null;
    globalThis.__CF_ENV__ = { DB: mockD1 };

    try {
      const exactPage = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'veerababu.v@procucev.com',
      });
      expect(exactPage.total).toBe(1);
      expect(exactPage.rows.map((r) => r.id)).toEqual(['v-veera']);

      // Both COUNT(*) and DATA queries must use NOCASE indexes rather than scanning vendors
      const exactPlans = plans.splice(0, plans.length);
      expect(exactPlans).toHaveLength(2);
      for (const entry of exactPlans) {
        const details = entry.plan.map((p) => p.detail);
        expect(details.some((d) => d.includes('idx_vendors_email_nocase'))).toBe(true);
        expect(details.some((d) => d.includes('idx_vendors_raw_email_nocase'))).toBe(true);
        expect(details.some((d) => d.includes('idx_vendors_corp_email_nocase'))).toBe(true);
        expect(details.some((d) => d === 'SCAN vendors')).toBe(false);
      }

      // Vendor whose top-level email column is NULL but raw.email is set must be found by exact and prefix email search
      const rawEmailExact = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'raw.only@procucev.com',
      });
      expect(rawEmailExact.total).toBe(1);
      expect(rawEmailExact.rows.map((r) => r.id)).toEqual(['v-raw-email-only']);

      const rawEmailPrefix = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'raw.only@pro',
      });
      expect(rawEmailPrefix.total).toBe(1);
      expect(rawEmailPrefix.rows.map((r) => r.id)).toEqual(['v-raw-email-only']);

      // Partial @ prefix must match 'veerababu.v@...' and NOT leak into 'veerababu_other@...'
      const atBoundary = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'veerababu@',
      });
      expect(atBoundary.total).toBe(0);
      expect(atBoundary.rows).toHaveLength(0);

      const prefixMatch = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'veerababu.v@procu',
      });
      expect(prefixMatch.total).toBe(1);
      expect(prefixMatch.rows.map((r) => r.id)).toEqual(['v-veera']);

      // corporateEmail-only vendor lookup with additional category filter
      const corpAndCategory = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'anshul.goel@procucev.com',
        category: 'IT & Electronics',
      });
      expect(corpAndCategory.total).toBe(1);
      expect(corpAndCategory.rows.map((r) => r.id)).toEqual(['v-corp-only']);

      // Explicit email filter uses indexed range scan
      const emailFilterPage = await domainQueries.getVendorsPageFromDB({
        limit: 10,
        offset: 0,
        email: 'Veerababu.V@procucev.com',
      });
      expect(emailFilterPage.total).toBe(1);
      expect(emailFilterPage.rows.map((r) => r.id)).toEqual(['v-veera']);

      // Multi-email comma-separated search returns both exact and corporateEmail matches without full scan
      const multiEmail = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: 'anshul.goel@procucev.com, veerababu.v@procucev.com',
      });
      expect(multiEmail.total).toBe(2);
      expect(multiEmail.rows.map((r) => r.id)).toEqual(['v-veera', 'v-corp-only']);

      // Domain-only leading '@' search matches email, raw.email, and corporateEmail
      const domainOnly = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: '@procucev.com',
      });
      expect(domainOnly.total).toBe(4);
      expect(domainOnly.rows.map((r) => r.id)).toEqual(['v-veera', 'v-corp-only', 'v-underscore', 'v-raw-email-only']);
    } finally {
      db.close();
    }
  });

  test('chunks 25+ emails and 12+ company names on D1 to stay within D1 100-parameter cap without losing rows or pagination', async () => {
    const db = setupSqliteVendorDb();
    const insert = db.prepare(
      'INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
    );
    const batchEmails = [];
    const batchNames = [];
    for (let i = 1; i <= 26; i += 1) {
      const padded = String(i).padStart(2, '0');
      const email = `bulk.cable.${padded}@supplier-domain-${padded}.example.com`;
      const name = `Bulk Cable Supplier ${padded}`;
      batchEmails.push(email);
      batchNames.push(name);
      insert.run(
        `v-bulk-${i}`,
        email,
        'Engineering Spares - Electrical',
        'verified',
        'self',
        `2026-12-01T00:${padded}:00Z`,
        '2026-12-01T00:00:00Z',
        JSON.stringify({
          id: `v-bulk-${i}`,
          name,
          email,
          corporateEmail: email,
          majorCategory: 'Engineering Spares - Electrical',
          minorCategories: i % 2 === 0 ? ['Copper Cable'] : ['Armoured Cable'],
        })
      );
    }

    const boundCounts = [];
    const mockD1StrictParamCap = {
      prepare(sql) {
        return {
          bind(...args) {
            return {
              async all() {
                if (args.length > 99) {
                  throw new Error(`D1_ERROR: too many SQL variables (${args.length} > 99)`);
                }
                boundCounts.push(args.length);
                const results = db.prepare(sql).all(...args);
                return { results, success: true, meta: {} };
              },
            };
          },
        };
      },
    };
    pool.pool = null;
    globalThis.__CF_ENV__ = { DB: mockD1StrictParamCap };

    try {
      // 26 emails (26 * 4 + 2 = 106 > 100 if unchunked) must succeed cleanly
      const emailPage = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: batchEmails.join(', '),
      });
      expect(emailPage.total).toBe(26);
      expect(emailPage.rows).toHaveLength(26);
      expect(boundCounts.every((c) => c <= 85)).toBe(true);

      // Verify pagination slicing & minorTerms ranking on chunked D1 query (13 of 26 rows have 'Copper Cable', offset 5 -> 8 left)
      const pagedMinor = await domainQueries.getVendorsPageFromDB({
        limit: 10,
        offset: 5,
        search: batchEmails.join(' '),
        minorTerms: ['copper cable'],
      });
      expect(pagedMinor.rows).toHaveLength(8);
      expect(pagedMinor.total).toBe(13);

      // Verify pagination slicing when more rows remain (triggers truncated floor total)
      const pagedFirstPage = await domainQueries.getVendorsPageFromDB({
        limit: 5,
        offset: 0,
        search: batchEmails.join(', '),
      });
      expect(pagedFirstPage.rows).toHaveLength(5);
      expect(pagedFirstPage.total).toBeGreaterThanOrEqual(6);

      // 12 non-email company names (12 * 12 = 144 > 100 if unchunked) must succeed cleanly
      boundCounts.length = 0;
      const namePage = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: batchNames.slice(0, 12).join(', '),
      });
      expect(namePage.total).toBe(12);
      expect(namePage.rows).toHaveLength(12);
      expect(boundCounts.every((c) => c <= 85)).toBe(true);

      // Equal timestamps & mixed minorTerms (0 vs 1 rank) across chunked D1 query
      insert.run(
        'v-tie-1',
        'tie1@example.com',
        'Engineering Spares - Electrical',
        'verified',
        'self',
        '2026-12-01T00:00:00Z',
        '2026-12-01T00:00:00Z',
        JSON.stringify({ id: 'v-tie-1', name: 'Tie One', email: 'tie1@example.com', minorCategories: ['Armoured Cable'] })
      );
      insert.run(
        'v-tie-2',
        'tie2@example.com',
        'Engineering Spares - Electrical',
        'verified',
        'self',
        '2026-12-01T00:00:00Z',
        '2026-12-01T00:00:00Z',
        JSON.stringify({ id: 'v-tie-2', name: 'Tie Two', email: 'tie2@example.com', minorCategories: ['Copper Cable'] })
      );
      const tieAndMinorPage = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: [...batchEmails.slice(0, 22), 'tie1@example.com', 'tie2@example.com'].join(', '),
        minorTerms: ['copper cable', 'armoured cable'],
      });
      expect(tieAndMinorPage.rows.length).toBeGreaterThanOrEqual(2);

      // Chunked D1 query falls back to stale cache on retryable D1 error
      const staleSpy = jest.spyOn(queryCache, 'getStale').mockReturnValueOnce({
        rows: [{ id: 'v-stale', name: 'Stale Vendor' }],
        total: 1,
      });
      const poolQuerySpy = jest.spyOn(pool, 'query').mockRejectedValueOnce(
        new Error('D1 storage temporarily unavailable')
      );
      const staleChunked = await domainQueries.getVendorsPageFromDB({
        limit: 50,
        offset: 0,
        search: [...batchEmails, 'extra.stale@example.com'].join(', '),
      });
      expect(staleChunked).toEqual({ rows: [{ id: 'v-stale', name: 'Stale Vendor' }], total: 1 });
      poolQuerySpy.mockRestore();
      staleSpy.mockRestore();
    } finally {
      db.close();
    }
  });
});
