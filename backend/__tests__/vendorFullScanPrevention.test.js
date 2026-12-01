const fs = require('fs');
const path = require('path');

const BACKEND_ROOT = path.resolve(__dirname, '..');
const MIGRATIONS = path.join(BACKEND_ROOT, 'src/db/migrations');
const PUBLIC_INDEX_MIGRATION = '0032_public_vendor_listing_index_v2.d1.sql';
const SUBSCRIBED_INDEX_MIGRATION = '0041_vendor_subscribed_partial_index.d1.sql';

const normalizeSql = (sql) => String(sql || '').replace(/\s+/g, ' ').trim();

function extractIndexWhere(migrationFile, indexName) {
  const sql = normalizeSql(fs.readFileSync(path.join(MIGRATIONS, migrationFile), 'utf8'));
  const re = new RegExp(`CREATE INDEX IF NOT EXISTS ${indexName} ON vendors \\([^)]+\\) WHERE (.+?);?$`);
  const match = sql.match(re);
  if (!match) throw new Error(`No partial index ${indexName} found in ${migrationFile}`);
  return match[1].replace(/;$/, '').trim();
}

function captureQueries() {
  let isolated;
  jest.isolateModules(() => {
    isolated = {
      pool: require('../src/db/pool'),
      domainQueries: require('../src/db/domainQueries'),
      directoryKPIQueries: require('../src/db/directoryKPIQueries'),
      queryCache: require('../src/db/queryCache').queryCache,
    };
  });
  isolated.queryCache.clear();
  const calls = [];
  jest.spyOn(isolated.pool, 'hasStorage').mockReturnValue(true);
  jest.spyOn(isolated.pool, 'query').mockImplementation(async (text, params, options) => {
    calls.push({ text, params, options });
    return { rows: [{ total: 100 }], rowCount: 1 };
  });
  return { ...isolated, calls };
}

describe('Vendor D1 full-table scan prevention', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('getVendorsPageFromDB(scopedBuyerId) uses MAX(rowid) count and indexed two-branch UNION on D1', async () => {
    const { domainQueries, calls } = captureQueries();
    await domainQueries.getVendorsPageFromDB({
      limit: 50,
      offset: 0,
      scopedBuyerId: 'buyer-123',
    });

    expect(calls).toHaveLength(2);
    const countD1 = normalizeSql(calls[0].options.d1Text);
    const dataD1 = normalizeSql(calls[1].options.d1Text);

    expect(countD1).toBe('SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS total FROM vendors');
    expect(dataD1).toContain('UNION');
    expect(dataD1).toContain(extractIndexWhere(PUBLIC_INDEX_MIGRATION, 'idx_vendors_public_created_at'));
    expect(dataD1).toContain("lower(json_extract(raw,'$.buyerId')) = lower($1)");
    expect(dataD1).not.toContain("lower(json_extract(raw,'$.buyerId')) IS NULL");
    expect(dataD1).not.toContain("lower(json_extract(raw,'$.buyerAccountId')) IS NULL");
  });

  test('getVendorsPageFromDB(publicOnly) without skipCount uses MAX(rowid) instead of full COUNT(*)', async () => {
    const { domainQueries, calls } = captureQueries();
    await domainQueries.getVendorsPageFromDB({
      limit: 1,
      offset: 0,
      publicOnly: true,
    });

    expect(calls).toHaveLength(2);
    expect(normalizeSql(calls[0].options.d1Text)).toBe(
      'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS total FROM vendors'
    );
    expect(normalizeSql(calls[1].options.d1Text)).toContain(
      extractIndexWhere(PUBLIC_INDEX_MIGRATION, 'idx_vendors_public_created_at')
    );
  });

  test('getPublicVendorsPageFromDB uses 0032 partial index, MAX(rowid) when unfiltered, and indexed category filter on D1', async () => {
    const { domainQueries, calls } = captureQueries();

    await domainQueries.getPublicVendorsPageFromDB({ limit: 24, offset: 0 });
    expect(calls).toHaveLength(2);
    expect(normalizeSql(calls[0].options.d1Text)).toBe(
      'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS total FROM vendors'
    );
    const unfilteredDataD1 = normalizeSql(calls[1].options.d1Text);
    expect(unfilteredDataD1).toContain(extractIndexWhere(PUBLIC_INDEX_MIGRATION, 'idx_vendors_public_created_at'));
    expect(unfilteredDataD1).not.toContain("lower(json_extract(raw,'$.buyerId')) IS NULL");

    calls.length = 0;
    await domainQueries.getPublicVendorsPageFromDB({ limit: 24, offset: 0, category: 'Electrical' });
    expect(calls).toHaveLength(2);
    const categoryDataD1 = normalizeSql(calls[1].options.d1Text);
    expect(categoryDataD1).toContain('major_category = $1 COLLATE NOCASE');
    expect(categoryDataD1).not.toContain('raw->>');
  });

  test('getPublicVendorFiltersFromDB uses recursive CTE index skip-scan instead of TRIM() full scan on D1', async () => {
    const { domainQueries, calls } = captureQueries();
    await domainQueries.getPublicVendorFiltersFromDB();

    expect(calls).toHaveLength(1);
    const filterD1 = normalizeSql(calls[0].options.d1Text);
    expect(filterD1).toContain('WITH RECURSIVE distinct_categories');
    expect(filterD1).toContain('SELECT MIN(major_category) FROM vendors');
    expect(filterD1).not.toContain('TRIM(major_category)');
  });

  test('getSellerDirectoryKPIStatsFromDB avoids full-table COUNT(CASE) on D1 and matches 0041 partial index', async () => {
    const { directoryKPIQueries, calls } = captureQueries();
    await directoryKPIQueries.getSellerDirectoryKPIStatsFromDB();

    // First query is vendor KPIs, second is communication outreach analytics
    expect(calls.length).toBeGreaterThanOrEqual(1);
    const kpiD1 = normalizeSql(calls[0].options.d1Text);
    expect(kpiD1).toContain('SELECT MAX(rowid) FROM vendors');
    expect(kpiD1).not.toContain('COUNT(CASE');
    expect(kpiD1).toContain(extractIndexWhere(SUBSCRIBED_INDEX_MIGRATION, 'idx_vendors_subscribed'));
    expect(calls[0].options.ttlMs).toBeGreaterThanOrEqual(300000);
  });
});
