const request = require('supertest');
const express = require('express');

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, _res, next) => {
    req.user = {
      id: req.headers['x-test-user-id'] || 'buyer-1',
      sub: req.headers['x-test-user-id'] || 'buyer-1',
      email: req.headers['x-test-email'] || 'buyer@example.com',
      role: req.headers['x-test-role'] || 'buyer',
    };
    next();
  },
  requireRole: () => (_req, _res, next) => next(),
}));

const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');
const rfqRoutes = require('../src/routes/rfqs');
const { getBuyerDashboardOverview } = require('../src/controllers/rfqController');

describe('GET /api/rfqs/buyer-dashboard-overview', () => {
  let app;

  beforeEach(() => {
    jest.restoreAllMocks();
    app = express();
    app.use(express.json());
    app.use('/api/rfqs', rfqRoutes);
  });

  it('rejects non-buyer/non-admin roles with 403', async () => {
    const res = await request(app)
      .get('/api/rfqs/buyer-dashboard-overview')
      .set('x-test-role', 'vendor');

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
  });

  it('returns persisted overview snapshot and categoryOptions when DB storage is active', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const scopeSpy = jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockResolvedValue({
      isGlobal: false,
      ownerIds: ['ba-1'],
      rfqBuyerIds: ['ba-1'],
      orgIds: ['org-1'],
      orgNames: ['acme'],
      scopeKey: 'ba-1',
    });
    const overviewSpy = jest.spyOn(buyerDashboardQueries, 'getBuyerDashboardOverviewFromDB').mockResolvedValue({
      snapshot: { activeRfqs: 81, needsActionCount: 78 },
      categoryOptions: ['Laptops', 'Packaging'],
    });

    const res = await request(app).get('/api/rfqs/buyer-dashboard-overview?dateRange=30d&category=Laptops');

    expect(res.status).toBe(200);
    expect(scopeSpy).toHaveBeenCalled();
    expect(overviewSpy).toHaveBeenCalledWith(expect.any(Object), { dateRange: '30d', category: 'Laptops' });
    expect(res.body).toEqual({
      success: true,
      source: 'persisted',
      snapshot: { activeRfqs: 81, needsActionCount: 78 },
      categoryOptions: ['Laptops', 'Packaging'],
    });
  });

  it('computes overview snapshot and categoryOptions in memory when DB storage is disabled', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'ba-1' });
    jest.spyOn(storeService, 'getRFQs').mockReturnValue([
      {
        id: 'r1',
        rfqNumber: 'RFQ-1',
        title: 'Laptops Batch',
        category: 'Laptops',
        status: 'ACTIVE',
        buyerAccountId: 'ba-1',
        sourcingMode: 'mode_2',
        createdAt: new Date().toISOString(),
        quotes: [],
      },
      {
        id: 'r2',
        rfqNumber: 'RFQ-2',
        title: 'Packaging Batch',
        category: 'Packaging',
        status: 'ACTIVE',
        buyerAccountId: 'other-buyer',
        sourcingMode: 'mode_2',
        createdAt: new Date().toISOString(),
        quotes: [],
      },
    ]);

    const res = await request(app).get('/api/rfqs/buyer-dashboard-overview');

    expect(res.status).toBe(200);
    expect(res.body.source).toBe('in_memory');
    expect(res.body.snapshot.activeRfqs).toBe(1);
    expect(res.body.categoryOptions).toEqual(['Laptops']);

    const catFilteredRes = await request(app)
      .get('/api/rfqs/buyer-dashboard-overview?category=Packaging')
      .set('x-test-role', 'admin');
    expect(catFilteredRes.status).toBe(200);
    expect(catFilteredRes.body.snapshot.activeRfqs).toBe(1);
  });

  it('forwards unexpected errors to Express next(err)', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockRejectedValue(new Error('D1 overloaded'));
    const next = jest.fn();

    await getBuyerDashboardOverview(
      { user: { role: 'buyer', email: 'buyer@example.com' }, query: {} },
      { setHeader: jest.fn(), json: jest.fn(), status: jest.fn().mockReturnThis() },
      next
    );

    expect(next).toHaveBeenCalledWith(expect.objectContaining({ message: 'D1 overloaded' }));
  });
});
