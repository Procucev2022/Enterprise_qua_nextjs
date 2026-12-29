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

  test('GET credit history is strictly read-only for vendors whose ids share a prefix', async () => {
    for (const vendor of VENDORS) {
      const res = mockResponse();
      const next = jest.fn();
      await vendorDossierExtensions.getCreditHistory({ params: { id: vendor.id }, query: {}, user: CATEGORY_MANAGER }, res, next);
      expect({ vendor: vendor.id, status: res.statusCode, next: next.mock.calls.length }).toEqual({ vendor: vendor.id, status: 200, next: 0 });
      expect(res.body.success).toBe(true);
      expect(res.body.summary).toMatchObject({
        totalCreditsAllocated: 5,
        totalCreditsConsumed: 0,
        availableCredits: 5,
        currentCreditBalance: 5,
      });
      expect(res.body.transactions).toEqual([]);
    }

    const rows = db.prepare('SELECT id, vendor_id, transaction_type FROM vendor_credit_transactions').all();
    expect(rows).toEqual([]);
  });

  test('reading the history repeatedly performs zero DB writes', async () => {
    const read = async () => {
      const res = mockResponse();
      await vendorDossierExtensions.getCreditHistory({ params: { id: VENDORS[0].id }, query: {}, user: CATEGORY_MANAGER }, res, jest.fn());
      return res;
    };
    await read();
    queryCache.clear();
    const second = await read();

    expect(second.statusCode).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM vendor_credit_transactions').get().n).toBe(0);
  });

  test('resolves RFQ numbers in one batch query across both id and rfq_number without N+1 fallbacks', async () => {
    db.prepare(`INSERT INTO rfqs (id, rfq_number, category, status, created_at, updated_at, raw)
      VALUES ('rfq-1796202000001', 'RFQ260400001', 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}'),
             ('rfq-other-id', 'RFQ260400002', 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}'),
             ('rfq-no-num', NULL, 'IT', 'Active', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z', '{}')`).run();
    db.prepare(`INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
      VALUES ('tx-init-1', ?, NULL, 'INITIAL_ALLOCATION', 5, 5, 'init-test-1', '2026-12-01T00:00:00Z'),
             ('tx-u-1', ?, 'rfq-1796202000001', 'RFQ_UNLOCK', -1, 4, 'u-test-1', '2026-12-01T00:01:00Z'),
             ('tx-u-2', ?, 'RFQ260400002', 'RFQ_UNLOCK', -1, 3, 'u-test-2', '2026-12-01T00:02:00Z'),
             ('tx-u-3', ?, 'rfq-no-num', 'RFQ_UNLOCK', -1, 2, 'u-test-3', '2026-12-01T00:03:00Z')`).run(
      VENDORS[0].id,
      VENDORS[0].id,
      VENDORS[0].id,
      VENDORS[0].id
    );
    const fallbackSpy = jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);

    const res = mockResponse();
    await vendorDossierExtensions.getCreditHistory({ params: { id: VENDORS[0].id }, query: {}, user: CATEGORY_MANAGER }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    // Invariant: allocated - consumed === available === latest row balance_after
    expect(res.body.summary.totalCreditsAllocated - res.body.summary.totalCreditsConsumed).toBe(res.body.summary.availableCredits);
    expect(res.body.transactions[0].updatedBalance).toBe(res.body.summary.availableCredits);
    // Only the row lacking an rfq_number triggers the fallback; id and rfq_number matches resolve in 1 batch.
    expect(fallbackSpy).toHaveBeenCalledTimes(1);
    expect(fallbackSpy).toHaveBeenCalledWith('rfq-no-num');
  });
});
