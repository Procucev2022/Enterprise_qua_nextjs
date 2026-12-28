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
const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');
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

  it('returns snapshot-backed network counts, full buyer vendor count, and suppliersRfqMetrics when DB storage is active', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const scopeSpy = jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockResolvedValue({
      isGlobal: false,
      buyerAccount: { id: 'ba-123' },
      ownerIds: ['ba-123'],
      rfqBuyerIds: ['ba-123'],
      orgIds: ['org-1'],
      orgNames: ['procucev'],
      scopeKey: 'ba-123',
    });
    jest.spyOn(buyerDashboardQueries, 'getBuyerVendorSummaryMetricsFromDB').mockResolvedValue({
      yourVendorsCount: 71,
      yourVendorsActiveCount: 69,
      yourVendorsInactiveCount: 2,
      procucevNetworkVendorsCount: 633801,
      networkCategoryCounts: {
        'engineering spares - mechanical': 840,
        'it & hardware': 512,
      },
      snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
    });
    const rfqMetricsSpy = jest.spyOn(buyerDashboardQueries, 'getSuppliersRfqMetricsFromDB').mockResolvedValue({
      activeRfqsCount: 81,
      yourQuotesReceived: 8,
      procucevQuotesSourced: 15,
      yourVendorsInvited: 18,
      procucevVendorsInvited: 24,
      rfqInvitedBreakdown: [],
      rfqCategoryCounts: { Laptops: 12 },
      invitedCategoryCounts: { Laptops: 30 },
    });

    const res = await request(app).get('/api/vendors/buyer-dashboard-summary?dateRange=30d&category=Laptops');

    expect(res.status).toBe(200);
    expect(scopeSpy).toHaveBeenCalled();
    expect(rfqMetricsSpy).toHaveBeenCalledWith(expect.any(Object), { dateRange: '30d', category: 'Laptops' });
    expect(res.body).toEqual({
      yourVendorsCount: 71,
      yourVendorsActiveCount: 69,
      yourVendorsInactiveCount: 2,
      procucevNetworkVendorsCount: 633801,
      networkCategoryCounts: {
        'engineering spares - mechanical': 840,
        'it & hardware': 512,
      },
      snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
      suppliersRfqMetrics: {
        activeRfqsCount: 81,
        yourQuotesReceived: 8,
        procucevQuotesSourced: 15,
        yourVendorsInvited: 18,
        procucevVendorsInvited: 24,
        rfqInvitedBreakdown: [],
        rfqCategoryCounts: { Laptops: 12 },
        invitedCategoryCounts: { Laptops: 30 },
      },
    });
  });

  it('supports admin global and buyerId-filtered DB lookups cleanly', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const scopeSpy = jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope')
      .mockResolvedValue({ isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global' })
      .mockResolvedValueOnce({ isGlobal: true, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'global' })
      .mockResolvedValueOnce({ isGlobal: false, ownerIds: ['ba-999'], rfqBuyerIds: ['ba-999'], orgIds: [], orgNames: [], scopeKey: 'ba-999' });

    jest.spyOn(buyerDashboardQueries, 'getBuyerVendorSummaryMetricsFromDB')
      .mockResolvedValueOnce({
        yourVendorsCount: 42,
        procucevNetworkVendorsCount: 1500,
        networkCategoryCounts: { 'civil works': 300 },
        snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
      })
      .mockResolvedValueOnce({
        yourVendorsCount: 7,
        procucevNetworkVendorsCount: 1500,
        networkCategoryCounts: { 'civil works': 300 },
        snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
      })
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({});
    jest.spyOn(buyerDashboardQueries, 'getSuppliersRfqMetricsFromDB').mockResolvedValue(null);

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
    expect(scopeSpy).toHaveBeenNthCalledWith(2, expect.any(Object), 'ba-999', expect.any(Object));

    const nullDbRes = await request(app).get('/api/vendors/buyer-dashboard-summary');
    expect(nullDbRes.status).toBe(200);
    expect(nullDbRes.body.yourVendorsCount).toBe(0);
    expect(nullDbRes.body.procucevNetworkVendorsCount).toBe(0);
    expect(nullDbRes.body.networkCategoryCounts).toEqual({});

    const emptyDbRes = await request(app).get('/api/vendors/buyer-dashboard-summary');
    expect(emptyDbRes.status).toBe(200);
    expect(emptyDbRes.body.yourVendorsCount).toBe(0);
    expect(emptyDbRes.body.snapshotCutoffDate).toBeNull();
  });

  it('computes vendor and RFQ counts in memory (including inactive buyer vendors & addedByBuyerCompany) when DB storage is disabled', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
      id: 'ba-1',
      organizationName: 'Acme Corp',
    });
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([
      null,
      { id: 'v1', buyerId: 'ba-1', majorCategory: 'IT & Hardware', status: 'ACTIVE' },
      { id: 'v1b', addedByBuyerCompany: 'Acme Corp', category: 'IT & Hardware', status: 'INACTIVE' },
      { id: 'v2', buyerAccountId: 'other-ba', majorCategory: 'IT & Hardware', status: 'ACTIVE' },
      { id: 'v3', majorCategory: 'Engineering Spares - Mechanical', status: 'ACTIVE' },
      { id: 'v3b', category: 'Civil Works', status: 'ACTIVE' },
      { id: 'v3c', status: 'ACTIVE' },
      { id: 'v4', majorCategory: 'Civil Works', status: 'INACTIVE' },
    ]);
    jest.spyOn(storeService, 'getRFQs').mockReturnValue([
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-101',
        buyerAccountId: 'ba-1',
        status: 'ACTIVE',
        sourcingMode: 'mode_2',
        category: 'IT & Hardware',
        assignedVendors: [
          { id: 'v1', buyerId: 'ba-1', vendorCategory: 'Client List' },
          { id: 'v3', vendorCategory: 'Procucev Network' },
        ],
        quotes: [],
      },
      {
        id: 'rfq-2',
        buyerAccountId: 'other-ba',
        status: 'ACTIVE',
        category: 'Civil Works',
      },
    ]);

    const res = await request(app).get('/api/vendors/buyer-dashboard-summary');

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      yourVendorsCount: 2,
      yourVendorsActiveCount: 1,
      yourVendorsInactiveCount: 1,
      procucevNetworkVendorsCount: 3,
      networkCategoryCounts: {
        'engineering spares - mechanical': 1,
        'civil works': 1,
      },
      snapshotCutoffDate: null,
      suppliersRfqMetrics: expect.objectContaining({
        activeRfqsCount: 1,
        yourVendorsInvited: 1,
        procucevVendorsInvited: 1,
      }),
      evaluationQuota: expect.objectContaining({
        effectiveMode: 'mode_0',
        canEvaluate: false,
      }),
    });

    const originalGetRFQs = storeService.getRFQs;
    storeService.getRFQs = undefined;
    try {
      const noGetRfqsRes = await request(app).get('/api/vendors/buyer-dashboard-summary');
      expect(noGetRfqsRes.status).toBe(200);
      expect(noGetRfqsRes.body.suppliersRfqMetrics.activeRfqsCount).toBe(0);
    } finally {
      storeService.getRFQs = originalGetRFQs;
    }

    const adminMemRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary?buyerId=all')
      .set('x-test-role', 'admin');
    expect(adminMemRes.status).toBe(200);
    expect(adminMemRes.body.yourVendorsCount).toBe(3);

    const adminFilteredMemRes = await request(app)
      .get('/api/vendors/buyer-dashboard-summary?buyerId=other-ba')
      .set('x-test-role', 'admin');
    expect(adminFilteredMemRes.body.yourVendorsCount).toBe(1);
    expect(adminFilteredMemRes.body.suppliersRfqMetrics.activeRfqsCount).toBe(1);

    await getBuyerDashboardVendorSummary(
      { user: { role: 'buyer' }, query: {} },
      { setHeader: jest.fn(), json: jest.fn((b) => b) },
      jest.fn()
    );
    await getBuyerDashboardVendorSummary(
      { query: {} },
      { setHeader: jest.fn(), json: jest.fn((b) => b) },
      jest.fn()
    );
  });

  it('forwards unexpected errors to Express next(err)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockRejectedValue(new Error('DB offline'));
    const next = jest.fn();

    await getBuyerDashboardVendorSummary(
      { user: { id: 'u1', role: 'buyer' }, query: {} },
      { setHeader: jest.fn(), json: jest.fn() },
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'DB offline' }));
  });
});
