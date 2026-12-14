const request = require('supertest');
const express = require('express');

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.user = req.headers['x-test-role']
      ? {
          id: 'user-1',
          sub: 'user-1',
          email: req.headers['x-test-email'] || 'buyer@example.com',
          role: req.headers['x-test-role'],
        }
      : { id: 'buyer-1', sub: 'buyer-1', email: 'buyer@example.com', role: 'buyer' };
    next();
  },
  requireRole: () => (_req, _res, next) => next(),
  requireVendorDirectorySession: (_req, _res, next) => next(),
}));

const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const vendorStatSnapshotQueries = require('../src/db/vendorStatSnapshotQueries');
const vendorRoutes = require('../src/routes/vendors');
const { getBuyerDashboardVendorSummary } = require('../src/controllers/vendorController');

describe('GET /api/vendors/buyer-dashboard-summary', () => {
  let app;

  beforeEach(() => {
    jest.restoreAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/vendors', vendorRoutes);
  });

  it('returns snapshot-backed network counts and buyer-scoped uploaded count when DB storage is active', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'ba-123' });
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
      totalVendors: 2043,
      publicActive: 2032,
      networkSuppliers: 2032,
      buyerUploaded: 99,
      cutoffDate: '2026-12-13T00:00:00.000Z',
    });
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
      'engineering spares - mechanical': 840,
      'it & hardware': 512,
    });
    const ownPageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
      items: [],
      total: 11,
    });

    const res = await request(app).get('/api/vendors/buyer-dashboard-summary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      yourVendorsCount: 11,
      procucevNetworkVendorsCount: 2032,
      networkCategoryCounts: {
        'engineering spares - mechanical': 840,
        'it & hardware': 512,
      },
      snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
    });
    expect(ownPageSpy).toHaveBeenCalledWith({
      limit: 1,
      offset: 0,
      scopedBuyerId: 'ba-123',
      buyerUploadedOnly: true,
      activeOnly: true,
    });
  });

  it('uses totals.buyerUploaded for admin without buyerId and respects query buyerId when provided', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
      networkSuppliers: 1500,
      buyerUploaded: 42,
      cutoffDate: '2026-12-13T00:00:00.000Z',
    });
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
      'civil works': 300,
    });
    const ownPageSpy = jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
      items: [],
      total: 7,
    });

    const adminRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary')
      .set('x-test-role', 'admin');

    expect(adminRes.status).toBe(200);
    expect(adminRes.body.yourVendorsCount).toBe(42);
    expect(adminRes.body.procucevNetworkVendorsCount).toBe(1500);

    const scopedRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary?buyerId=ba-999')
      .set('x-test-role', 'category_manager');

    expect(scopedRes.status).toBe(200);
    expect(scopedRes.body.yourVendorsCount).toBe(7);
    expect(ownPageSpy).toHaveBeenCalledWith(expect.objectContaining({ scopedBuyerId: 'ba-999' }));
  });

  it('falls back to getVendorsPageFromDB and storeService when snapshots are unavailable', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue(null);
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue(null);
    jest.spyOn(domainQueries, 'getVendorsPageFromDB')
      .mockResolvedValueOnce({ items: [], total: 3 })
      .mockResolvedValueOnce({ items: [], total: 2 });
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([
      { id: 'v1', majorCategory: 'IT & Hardware', status: 'ACTIVE' },
      { id: 'v2', category: 'Civil Works', status: 'ACTIVE' },
      { id: 'v3', majorCategory: 'Civil Works', status: 'INACTIVE' },
      { id: 'v4', majorCategory: 'Packaging', buyerId: 'user-1', status: 'ACTIVE' },
    ]);

    const res = await request(app).get('/api/vendors/buyer-dashboard-summary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      yourVendorsCount: 3,
      procucevNetworkVendorsCount: 2,
      networkCategoryCounts: {
        'it & hardware': 1,
        'civil works': 1,
      },
      snapshotCutoffDate: null,
    });
  });

  it('computes counts in memory when DB storage is disabled', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'ba-1' });
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([
      { id: 'v1', buyerId: 'ba-1', majorCategory: 'IT & Hardware', status: 'ACTIVE' },
      { id: 'v2', buyerAccountId: 'other-ba', majorCategory: 'IT & Hardware', status: 'ACTIVE' },
      { id: 'v3', majorCategory: 'Engineering Spares - Mechanical', status: 'ACTIVE' },
      { id: 'v4', majorCategory: 'Civil Works', status: 'INACTIVE' },
    ]);

    const res = await request(app).get('/api/vendors/buyer-dashboard-summary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      yourVendorsCount: 1,
      procucevNetworkVendorsCount: 1,
      networkCategoryCounts: {
        'engineering spares - mechanical': 1,
      },
      snapshotCutoffDate: null,
    });

    // Also test in-memory admin with buyerId=all, buyer with null sub, and large-DB snapshot-null skip
    const adminMemRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary?buyerId=all')
      .set('x-test-role', 'admin');
    expect(adminMemRes.status).toBe(200);
    expect(adminMemRes.body.yourVendorsCount).toBe(2);

    const adminFilteredMemRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary?buyerId=other-ba')
      .set('x-test-role', 'admin');
    expect(adminFilteredMemRes.body.yourVendorsCount).toBe(1);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
      publicActive: 10000,
      buyerUploaded: 5,
    });
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue(null);
    const largeRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary')
      .set('x-test-role', 'admin');
    expect(largeRes.body.networkCategoryCounts).toEqual({});
    expect(largeRes.body.snapshotCutoffDate).toBeNull();

    // Cover empty totals fields, null ownPage/publicPage, missing sub/email, null vendor entry, and empty category
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(domainQueries, 'getVendorsPageFromDB')
      .mockResolvedValue(null);
    jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValueOnce({}).mockResolvedValueOnce(null);
    jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue(null);
    jest.spyOn(storeService, 'getVendors')
      .mockResolvedValueOnce([null, { id: 'v-nocat', status: 'ACTIVE' }])
      .mockResolvedValueOnce(undefined);

    const resZeroTotals = await request(app)
      .get('/api/vendors/buyer-dashboard-summary')
      .set('x-test-role', 'admin');
    expect(resZeroTotals.body).toEqual({
      yourVendorsCount: 0,
      procucevNetworkVendorsCount: 0,
      networkCategoryCounts: {},
      snapshotCutoffDate: null,
    });

    await getBuyerDashboardVendorSummary(
      { user: { role: 'buyer' }, query: {} },
      { json: jest.fn((b) => b) },
      jest.fn()
    );
    await getBuyerDashboardVendorSummary(
      { user: { role: 'buyer', email: 'onlyemail@example.com' }, query: {} },
      { json: jest.fn((b) => b) },
      jest.fn()
    );
    await getBuyerDashboardVendorSummary(
      { query: {} },
      { json: jest.fn((b) => b) },
      jest.fn()
    );
  });

  it('forwards unexpected errors to Express next(err)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockRejectedValue(new Error('DB offline'));
    const next = jest.fn();

    await getBuyerDashboardVendorSummary(
      { user: { id: 'u1', role: 'buyer' }, query: {} },
      { json: jest.fn() },
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'DB offline' }));
  });
});
