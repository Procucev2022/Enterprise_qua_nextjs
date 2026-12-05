// GET /api/vendors/:id/credit-history seeds an opening ledger row for a vendor that has none. The
// seeded ids kept only the first 8 characters of the vendor id, which vendors created close
// together share, so the second such vendor's history failed with a 500 (production logs,
// 2026-12-02: "UNIQUE constraint failed: vendor_credit_transactions.id"). Run against the real D1
// schema in node:sqlite.
const { DatabaseSync, createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');
const storeService = require('../src/services/storeService');
const vendorDossierExtensions = require('../src/controllers/vendorDossierExtensions');

const describeWithSqlite = DatabaseSync ? describe : describe.skip;

const CATEGORY_MANAGER = { id: 'cm-1', role: 'category_manager', email: 'cm@procucev.com', name: 'Category Manager' };
// Created a few milliseconds apart: the first 8 characters ("v-179620") are the same.
const VENDORS = [
  { id: 'v-1796202594825-pz25', name: 'First Supplier', email: 'first@suppliers.test' },
  { id: 'v-1796202594861-k3m9', name: 'Second Supplier', email: 'second@suppliers.test' },
];

function mockResponse() {
  return {
    statusCode: 200,
    body: undefined,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(data) {
      this.body = data;
      return this;
    },
  };
}

describeWithSqlite('vendor credit history ledger seeding on the D1 schema', () => {
  const previousEnv = globalThis.__CF_ENV__;
  let db;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    installD1Binding(db);
    queryCache.clear();
    jest.spyOn(storeService, 'getVendorById').mockImplementation((id) => VENDORS.find((vendor) => vendor.id === id) || null);
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
      freeCreditsAllocated: 5,
      unlockedRfqIds: ['rfq-1796202000001', 'rfq-1796202000002'],
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__CF_ENV__ = previousEnv;
    queryCache.clear();
    db.close();
  });

  test('vendors whose ids share a prefix each get their own opening ledger rows', async () => {
    for (const vendor of VENDORS) {
      const res = mockResponse();
      const next = jest.fn();
      await vendorDossierExtensions.getCreditHistory({ params: { id: vendor.id }, query: {}, user: CATEGORY_MANAGER }, res, next);
      expect({ vendor: vendor.id, status: res.statusCode, next: next.mock.calls.length }).toEqual({ vendor: vendor.id, status: 200, next: 0 });
      expect(res.body.success).toBe(true);
    }

    const rows = db.prepare('SELECT id, vendor_id, transaction_type FROM vendor_credit_transactions ORDER BY vendor_id, transaction_type').all();
    for (const vendor of VENDORS) {
      const own = rows.filter((row) => row.vendor_id === vendor.id);
      expect(own.map((row) => row.transaction_type)).toEqual(['INITIAL_ALLOCATION', 'RFQ_UNLOCK', 'RFQ_UNLOCK']);
    }
    // Every seeded id is distinct and fits the 64-character Postgres column.
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    expect(rows.every((row) => row.id.length <= 64)).toBe(true);
  });

  test('reading the history again does not seed a second set of rows', async () => {
    const read = async () => {
      const res = mockResponse();
      await vendorDossierExtensions.getCreditHistory({ params: { id: VENDORS[0].id }, query: {}, user: CATEGORY_MANAGER }, res, jest.fn());
      return res;
    };
    await read();
    queryCache.clear();
    const second = await read();

    expect(second.statusCode).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_transactions').get().n).toBe(3);
  });

  test('resolves RFQ numbers in one batch query across both id and rfq_number without N+1 fallbacks', async () => {
    db.prepare(`INSERT INTO rfqs (id, rfq_number, category, status, created_at, updated_at, raw)
      VALUES ('rfq-1796202000001', 'RFQ260400001', 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}'),
             ('rfq-other-id', 'RFQ260400002', 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}'),
             ('rfq-no-num', NULL, 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}')`).run();
    jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
      freeCreditsAllocated: 5,
      unlockedRfqIds: ['rfq-1796202000001', 'RFQ260400002', 'rfq-no-num'],
    });
    const fallbackSpy = jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);

    const res = mockResponse();
    await vendorDossierExtensions.getCreditHistory({ params: { id: VENDORS[0].id }, query: {}, user: CATEGORY_MANAGER }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    // Only the row lacking an rfq_number triggers the fallback; id and rfq_number matches resolve in 1 batch.
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledWith('rfq-no-num');
  });
});
