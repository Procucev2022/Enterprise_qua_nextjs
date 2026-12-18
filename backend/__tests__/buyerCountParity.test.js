const express = require('express');
const request = require('supertest');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const vendorStatSnapshotQueries = require('../src/db/vendorStatSnapshotQueries');
const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');
const rfqController = require('../src/controllers/rfqController');
const vendorController = require('../src/controllers/vendorController');
const bootstrapController = require('../src/controllers/bootstrapController');
const buyerAccountController = require('../src/controllers/buyerAccountController');
const storeService = require('../src/services/storeService');
const {
  DatabaseSync,
  createD1SqliteDatabase,
  installD1Binding,
} = require('./fixtures/d1SqliteDatabase');
const { queryCache } = require('../src/db/queryCache');

const describeIfSqlite = DatabaseSync ? describe : describe.skip;

describe('verifyBuyerCountParity invariant assertions', () => {
  const baseOverview = {
    snapshot: {
      activeRfqs: 6,
      awaitingCount: 2,
      quotedCount: 2,
      readyCount: 2,
      totalQuotations: 9,
      vendorComparison: {
        quotesReceivedOwn: 6,
        quotesReceivedNetwork: 3,
      },
      funnelStages: [
        { id: 'created', count: 6 },
        { id: 'first_quote', count: 4 },
        { id: 'three_plus', count: 3 },
      ],
    },
  };
  const baseVendorSummary = {
    yourVendorsCount: 42,
    yourVendorsActiveCount: 39,
    yourVendorsInactiveCount: 3,
    procucevNetworkVendorsCount: 633801,
  };
  const baseSuppliers = {
    ...baseVendorSummary,
    suppliersRfqMetrics: {
      activeRfqsCount: 6,
      yourQuotesReceived: 6,
      procucevQuotesSourced: 3,
      yourVendorsInvited: 10,
      procucevVendorsInvited: 15,
      rfqInvitedBreakdown: [
        { rfqId: 'r1', yourVendorsInvited: 6, procucevVendorsInvited: 10 },
        { rfqId: 'r2', yourVendorsInvited: 4, procucevVendorsInvited: 5 },
      ],
    },
  };
  const baseRfqSummary = {
    totalRFQs: 6,
    totalQuotesReceived: 9,
    awaitingQuotes: 2,
    followUps: { vendorsInvited: 25 },
  };

  test('passes when Overview, Suppliers, RFQ Summary, and Vendor Directory counts match identically', () => {
    expect(
      buyerDashboardQueries.verifyBuyerCountParity({
        overview: baseOverview,
        suppliers: baseSuppliers,
        rfqSummary: baseRfqSummary,
        vendorSummary: baseVendorSummary,
      })
    ).toBe(true);
  });

  test('throws immediately when any summary count diverges from underlying aggregates', () => {
    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        overview: baseOverview,
        rfqSummary: { ...baseRfqSummary, totalQuotesReceived: 8 },
      })
    ).toThrow(/RFQ Summary totalQuotesReceived === Overview totalQuotations/);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        suppliers: baseSuppliers,
        vendorSummary: { ...baseVendorSummary, yourVendorsCount: 40 },
      })
    ).toThrow(/Suppliers yourVendorsCount === Vendor Directory yourVendorsCount/);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        vendorSummary: { ...baseVendorSummary, yourVendorsInactiveCount: 1 },
        suppliers: baseSuppliers,
      })
    ).toThrow(/Vendor Directory active\+inactive === total/);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        overview: {
          snapshot: {
            ...baseOverview.snapshot,
            readyCount: 0,
            funnelStages: [
              { id: 'first_quote', count: 2 },
              { id: 'three_plus', count: 4 },
            ],
          },
        },
      })
    ).toThrow(/Funnel multiple_quotes/);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        overview: {
          snapshot: {
            ...baseOverview.snapshot,
            readyCount: 5,
            funnelStages: [
              { id: 'first_quote', count: 5 },
              { id: 'three_plus', count: 4 },
            ],
          },
        },
      })
    ).toThrow(/Funnel multiple_quotes/);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        overview: {
          snapshot: {
            ...baseOverview.snapshot,
            totalQuotations: 99,
          },
        },
        suppliers: baseSuppliers,
      })
    ).toThrow(/Overview totalQuotations/);

    // Verify computeRfqQuoteStats handles storedCount remainder for Mode 1 vs Network + empty summary
    const m1Stats = buyerDashboardQueries.computeRfqQuoteStats({
      sourcing_mode: 'mode_1',
      quotes_count: 3,
      quotes_json: 'invalid-json',
    });
    expect(m1Stats.ownQuotes).toBe(3);
    expect(m1Stats.networkQuotes).toBe(0);

    const netStats = buyerDashboardQueries.computeRfqQuoteStats({
      sourcing_mode: 'mode_2',
      quotes_count: 2,
      quotes_json: [],
    });
    expect(netStats.networkQuotes).toBe(2);

    const emptyPortfolio = buyerDashboardQueries.buildPortfolioSummaryFromRows([]);
    expect(emptyPortfolio.totalRFQs).toBe(0);
    expect(emptyPortfolio.averageQuotesPerRFQ).toBe(0);

    const singlePortfolio = buyerDashboardQueries.buildPortfolioSummaryFromRows([
      {
        id: 'sp-1',
        rfq_number: 'RFQ-SP1',
        division: 'Electrical',
        status: 'ACTIVE',
        sourcing_mode: 'mode_2',
        source: 'manual_entry',
        chasing_active: true,
        line_items_count: 5,
        budget: 120000,
        quotes_count: 1,
        quotes_json: [{ vendorId: 'v-sp1', source: 'procucev_network', totalPrice: 100000 }],
      },
    ]);
    expect(singlePortfolio.totalLineItems).toBe(5);
    expect(singlePortfolio.activeRFQs).toBe(1);
    expect(singlePortfolio.followUps.vendorsInvited).toBe(1);

    expect(() =>
      buyerDashboardQueries.verifyBuyerCountParity({
        suppliers: {
          ...baseSuppliers,
          suppliersRfqMetrics: {
            ...baseSuppliers.suppliersRfqMetrics,
            rfqInvitedBreakdown: [{ rfqId: 'r1', yourVendorsInvited: 1, procucevVendorsInvited: 1 }],
          },
        },
      })
    ).toThrow(/Suppliers popup/);

    // Exercise in-memory sourcingMode + startDate/endDate filtering
    const scopedSample = [
      { id: '1', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_0', status: 'ACTIVE', createdAt: '2026-12-10T00:00:00.000Z' },
      { id: '2', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_1', status: 'ACTIVE', createdAt: '2026-12-12T00:00:00.000Z' },
      { id: '2b', buyerAccountId: 'b1', category: 'Civil', sourcingMode: 'mode_1', status: 'ACTIVE', createdAt: '2026-12-12T00:00:00.000Z' },
      { id: '3', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_1', status: 'CANCELLED', createdAt: '2026-12-12T00:00:00.000Z' },
      { id: '4', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_1', status: 'ACTIVE', createdAt: '' },
      { id: '5', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_1', status: 'ACTIVE', createdAt: '2026-12-01T00:00:00.000Z' },
      { id: '6', buyerAccountId: 'b1', category: 'IT', sourcingMode: 'mode_1', status: 'ACTIVE', createdAt: '2026-12-20T00:00:00.000Z' },
    ];
    const inMem = buyerDashboardQueries.filterInMemoryRfqsForScope(
      scopedSample,
      { isGlobal: false, rfqBuyerIds: ['b1'], ownerIds: ['b1'] },
      { excludeCancelled: true, category: 'IT', sourcingMode: 'mode_1', startDate: '2026-12-11', endDate: '2026-12-15' }
    );
    expect(inMem.map((r) => r.id)).toEqual(['2']);

    // Unallowlisted sourcingMode values are safely ignored identically in SQL and memory
    const inMemUnsafeMode = buyerDashboardQueries.filterInMemoryRfqsForScope(
      scopedSample,
      { isGlobal: false, rfqBuyerIds: ['b1'], ownerIds: ['b1'] },
      { excludeCancelled: true, sourcingMode: 'mode_0; DROP TABLE rfqs' }
    );
    expect(inMemUnsafeMode.length).toBe(6);
  });
});

describeIfSqlite('Single Source of Truth count parity across real D1 SQLite schema', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    queryCache.invalidate();
    delete globalThis.__CF_ENV__;
    d1Bridge.getD1Binding();
  });

  test('Overview, Suppliers, RFQ Summary, and Vendor Directory maintain 100% count parity across Mode 0/1/2 and filters', async () => {
    const db = createD1SqliteDatabase();
    const statements = installD1Binding(db);

    try {
      const insertVendor = db.prepare(
        `INSERT INTO vendors (id, major_category, status, source, email, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (let i = 1; i <= 10; i += 1) {
        const status = i > 8 ? 'INACTIVE' : 'ACTIVE';
        insertVendor.run(
          `own-${i}`,
          'Engineering Spares - Mechanical',
          status,
          'buyer_uploaded',
          `own${i}@buyer.com`,
          '2026-12-01T00:00:00.000Z',
          JSON.stringify({
            id: `own-${i}`,
            name: `Own Vendor ${i}`,
            status,
            buyerAccountId: 'buyer-parity-1',
            source: 'buyer_uploaded',
          })
        );
      }

      db.prepare(
        `INSERT INTO vendor_ingestion_sessions (id, organization_id, status, vendor_master_row_count)
         VALUES (?, ?, ?, ?)`
      ).run('sess-p1', 'org-p1', 'CONFIRMED', 2);
      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, company_name, email, raw)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('vmr-p1', 'sess-p1', 'org-p1', 'Master Active Vendor', 'master1@buyer.com', JSON.stringify({ status: 'ACTIVE' }));
      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, company_name, email, raw)
         VALUES (?, ?, ?, ?, ?, ?)`
      ).run('vmr-p2', 'sess-p1', 'org-p1', 'Master Inactive Vendor', 'master2@buyer.com', JSON.stringify({ isActive: false }));

      const insertRfq = db.prepare(
        `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );

      // RFQ 1: Mode 0 with 3 quotes (within 48h window) -> must still count all 3 quotes!
      insertRfq.run(
        'rfq-p1',
        'RFQ-P1',
        'Engineering Spares - Mechanical',
        'CLOSED',
        'mode_0',
        250000,
        '2026-12-10T00:00:00.000Z',
        JSON.stringify({
          id: 'rfq-p1',
          rfqNumber: 'RFQ-P1',
          title: 'Mode 0 Valve Assembly',
          category: 'Engineering Spares - Mechanical',
          status: 'CLOSED',
          sourcingMode: 'mode_0',
          buyerAccountId: 'buyer-parity-1',
          budget: 250000,
          createdAt: '2026-12-10T00:00:00.000Z',
          closingDeadline: '2099-01-01T00:00:00.000Z',
          assignedVendors: [
            { id: 'own-1', buyerId: 'buyer-parity-1', vendorCategory: 'Client List' },
            { id: 'own-2', buyerId: 'buyer-parity-1', vendorCategory: 'Client List' },
          ],
          quotes: [
            { vendorId: 'own-1', buyerId: 'buyer-parity-1', totalPrice: 120000, createdAt: '2026-12-10T03:00:00.000Z' },
            { vendorId: 'own-2', buyerId: 'buyer-parity-1', totalPrice: 115000, createdAt: '2026-12-10T05:00:00.000Z' },
            { vendorId: 'net-1', source: 'procucev_network', totalPrice: 110000, createdAt: '2026-12-10T07:00:00.000Z' },
          ],
        })
      );

      // RFQ 2: Mode 1 with 2 quotes (counts in first_quote AND multiple_quotes >= 2!)
      insertRfq.run(
        'rfq-p2',
        'RFQ-P2',
        'IT & Hardware',
        'QUOTES RECEIVED',
        'mode_1',
        180000,
        '2026-12-11T00:00:00.000Z',
        JSON.stringify({
          id: 'rfq-p2',
          rfqNumber: 'RFQ-P2',
          title: 'Workstation Laptops',
          category: 'IT & Hardware',
          status: 'QUOTES RECEIVED',
          sourcingMode: 'mode_1',
          buyerAccountId: 'buyer-parity-1',
          budget: 180000,
          createdAt: '2026-12-11T00:00:00.000Z',
          assignedVendors: [
            { id: 'own-3', buyerId: 'buyer-parity-1', vendorCategory: 'Client List' },
            { id: 'net-2', vendorCategory: 'Procucev Network' },
          ],
          quotes: [
            { vendorId: 'own-3', buyerId: 'buyer-parity-1', totalPrice: 92000, createdAt: '2026-12-11T04:00:00.000Z' },
            { vendorId: 'net-2', source: 'procucev_network', totalPrice: 89000, createdAt: '2026-12-11T06:00:00.000Z' },
          ],
        })
      );

      // RFQ 3: Mode 2 awaiting quotes with invited vendors
      insertRfq.run(
        'rfq-p3',
        'RFQ-P3',
        'IT & Hardware',
        'QUOTES PENDING',
        'mode_2',
        90000,
        '2026-12-12T00:00:00.000Z',
        JSON.stringify({
          id: 'rfq-p3',
          rfqNumber: 'RFQ-P3',
          title: 'Network Switches',
          category: 'IT & Hardware',
          status: 'QUOTES PENDING',
          sourcingMode: 'mode_2',
          buyerAccountId: 'buyer-parity-1',
          budget: 90000,
          createdAt: '2026-12-12T00:00:00.000Z',
          assignedVendors: [
            { id: 'net-3', vendorCategory: 'Procucev Network' },
          ],
          quotes: [],
        })
      );

      // RFQ 4: CANCELLED -> must be excluded consistently everywhere
      insertRfq.run(
        'rfq-p4-cancelled',
        'RFQ-P4',
        'IT & Hardware',
        'CANCELLED',
        'mode_1',
        50000,
        '2026-12-13T00:00:00.000Z',
        JSON.stringify({
          id: 'rfq-p4-cancelled',
          rfqNumber: 'RFQ-P4',
          category: 'IT & Hardware',
          status: 'CANCELLED',
          sourcingMode: 'mode_1',
          buyerAccountId: 'buyer-parity-1',
          quotes: [{ vendorId: 'own-4', totalPrice: 40000 }],
        })
      );

      jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
        publicActive: 633801,
        buyerUploaded: 12,
        cutoffDate: '2026-12-15',
      });
      jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
        'engineering spares - mechanical': 400000,
        'it & hardware': 233801,
      });

      const scope = {
        isGlobal: false,
        ownerIds: ['buyer-parity-1', 'org-p1'],
        rfqBuyerIds: ['buyer-parity-1'],
        orgIds: ['org-p1'],
        orgNames: [],
        scopeKey: 'buyer-parity-1|org-p1',
      };

      const [vendorMetrics, suppliersRfq, overview, rfqSummary] = await Promise.all([
        buyerDashboardQueries.getBuyerVendorSummaryMetricsFromDB(scope),
        buyerDashboardQueries.getSuppliersRfqMetricsFromDB(scope, { dateRange: '7d', category: 'All categories' }),
        buyerDashboardQueries.getBuyerDashboardOverviewFromDB(scope, { dateRange: '7d', category: 'All categories' }),
        buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(scope, { dateRange: 'all', category: 'All categories' }),
      ]);

      // Exact vendor parity: 10 in vendors + 2 unpromoted master = 12 (9 active, 3 inactive)
      expect(vendorMetrics.yourVendorsCount).toBe(12);
      expect(vendorMetrics.yourVendorsActiveCount).toBe(9);
      expect(vendorMetrics.yourVendorsInactiveCount).toBe(3);

      // Exact RFQ & quote parity across Overview, Suppliers, and RFQ Summary
      expect(overview.snapshot.activeRfqs).toBe(3);
      expect(overview.snapshot.totalQuotations).toBe(5);
      expect(overview.snapshot.awaitingCount).toBe(1);
      expect(overview.snapshot.quotedCount).toBe(1);
      expect(overview.snapshot.readyCount).toBe(1);
      const multipleStage = overview.snapshot.funnelStages.find((s) => s.id === 'three_plus');
      expect(multipleStage.count).toBe(2); // RFQ-P1 (3 quotes) + RFQ-P2 (2 quotes)

      expect(() =>
        buyerDashboardQueries.verifyBuyerCountParity({
          overview,
          suppliers: { ...vendorMetrics, suppliersRfqMetrics: suppliersRfq },
          rfqSummary,
          vendorSummary: vendorMetrics,
        })
      ).not.toThrow();

      // Category-filtered parity check
      const [catOverview, catSuppliers, catSummary] = await Promise.all([
        buyerDashboardQueries.getBuyerDashboardOverviewFromDB(scope, { dateRange: '7d', category: 'IT & Hardware' }),
        buyerDashboardQueries.getSuppliersRfqMetricsFromDB(scope, { dateRange: '7d', category: 'IT & Hardware' }),
        buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(scope, { dateRange: 'all', category: 'IT & Hardware' }),
      ]);
      expect(catOverview.snapshot.activeRfqs).toBe(2);
      expect(catOverview.snapshot.totalQuotations).toBe(2);
      expect(() =>
        buyerDashboardQueries.verifyBuyerCountParity({
          overview: catOverview,
          suppliers: { ...vendorMetrics, suppliersRfqMetrics: catSuppliers },
          rfqSummary: catSummary,
          vendorSummary: vendorMetrics,
        })
      ).not.toThrow();

      // Mode + date-range filtered parity check
      const [modeOverview, modeSuppliers, modeSummary] = await Promise.all([
        buyerDashboardQueries.getBuyerDashboardOverviewFromDB(scope, {
          sourcingMode: 'mode_0',
          startDate: '2026-12-09',
          endDate: '2026-12-11',
        }),
        buyerDashboardQueries.getSuppliersRfqMetricsFromDB(scope, {
          sourcingMode: 'mode_0',
          startDate: '2026-12-09',
          endDate: '2026-12-11',
        }),
        buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(scope, {
          sourcingMode: 'mode_0',
          startDate: '2026-12-09',
          endDate: '2026-12-11',
        }),
      ]);
      expect(modeOverview.snapshot.activeRfqs).toBe(1);
      expect(modeOverview.snapshot.totalQuotations).toBe(3);
      expect(() =>
        buyerDashboardQueries.verifyBuyerCountParity({
          overview: modeOverview,
          suppliers: { ...vendorMetrics, suppliersRfqMetrics: modeSuppliers },
          rfqSummary: modeSummary,
          vendorSummary: vendorMetrics,
        })
      ).not.toThrow();

      // Verify emptyScope + cache hit on getBuyerPortfolioSummaryFromDB
      const emptyScope = { isGlobal: false, ownerIds: [], rfqBuyerIds: [], orgIds: [], orgNames: [], scopeKey: 'empty' };
      const emptySummary = await buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(emptyScope);
      expect(emptySummary.totalRFQs).toBe(0);
      const cachedSummary = await buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(scope, {
        dateRange: 'all',
        category: 'All categories',
      });
      expect(cachedSummary.totalRFQs).toBe(rfqSummary.totalRFQs);

      // Verify zero full scans in SQLite query plans
      for (const stmt of statements) {
        const joined = stmt.plan.join(' | ');
        expect(joined).not.toMatch(/\bSCAN vendors\b/i);
        expect(joined).not.toMatch(/\bSCAN rfqs\b/i);
      }
    } finally {
      db.close();
    }
  });
});

describe('GET /api/rfqs/summary DB-backed parity controller path', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('uses shared getBuyerPortfolioSummaryFromDB when pool storage is active', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'ba-ctrl-1' });
    const summarySpy = jest.spyOn(buyerDashboardQueries, 'getBuyerPortfolioSummaryFromDB').mockResolvedValue({
      totalRFQs: 16,
      activeRFQs: 16,
      awaitingQuotes: 10,
      quotedCount: 4,
      readyCount: 2,
      firstQuoteCount: 6,
      multipleQuotesCount: 4,
      totalQuotesReceived: 11,
      totalBudget: 950000,
      totalLineItems: 42,
      averageQuotesPerRFQ: 0.69,
      byStatus: { CLOSED: 14, 'QUOTES PENDING': 2 },
      bySourcingMode: { mode_0: 7, mode_1: 8, mode_2: 1 },
      bySource: { manual_entry: 7, document_upload: 9 },
      followUps: { vendorsInvited: 2001, ownVendorsInvited: 22, networkVendorsInvited: 1979 },
    });

    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 'u-1', role: 'buyer', email: 'buyer@example.com' };
      next();
    });
    app.get('/api/rfqs/summary', rfqController.getRFQSummary);

    const res = await request(app).get('/api/rfqs/summary?sourcingMode=mode_1&category=IT&startDate=2026-12-01&endDate=2026-12-15');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.source).toBe('persisted');
    expect(res.body.data.totalRFQs).toBe(16);
    expect(res.body.data.totalQuotesReceived).toBe(11);
    expect(summarySpy).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        category: 'IT',
        sourcingMode: 'mode_1',
        startDate: '2026-12-01',
        endDate: '2026-12-15',
      })
    );
  });
});

describeIfSqlite('End-to-end 28-vendor canonical HTTP parity & regression guard', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    queryCache.invalidate();
    delete globalThis.__CF_ENV__;
    d1Bridge.getD1Binding();
  });

  test('Vendor Directory, Suppliers Summary, Bootstrap, and Buyer Uploaded Vendors return identical 28-vendor count & filtered totals with zero full table scans', async () => {
    const db = createD1SqliteDatabase();
    const statements = installD1Binding(db);

    try {
      db.prepare(
        `INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'ba-28',
        'buyer28@acme.test',
        'ACTIVE',
        1,
        JSON.stringify({
          id: 'ba-28',
          organizationId: 'org-28',
          organizationName: 'Acme Procurement Ltd',
          corporateEmail: 'buyer28@acme.test',
          status: 'ACTIVE',
        })
      );

      const insertVendor = db.prepare(
        `INSERT INTO vendors (id, major_category, status, source, email, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      // 20 buyer vendors in `vendors` (18 active, 2 inactive; mixed Mechanical & IT categories)
      for (let i = 1; i <= 20; i += 1) {
        const status = i > 18 ? 'INACTIVE' : 'ACTIVE';
        const category = i <= 12 ? 'Mechanical' : 'IT';
        insertVendor.run(
          `v-28-${i}`,
          category,
          status,
          'buyer_uploaded',
          `v28-${i}@supplier.test`,
          `2026-12-${String(i).padStart(2, '0')}T00:00:00.000Z`,
          JSON.stringify({
            id: `v-28-${i}`,
            name: `Buyer Supplier ${i}`,
            email: `v28-${i}@supplier.test`,
            majorCategory: category,
            status,
            isActive: status === 'ACTIVE',
            buyerId: 'ba-28',
            buyerAccountId: 'ba-28',
            source: 'buyer_uploaded',
          })
        );
      }

      // Noise rows that previously caused 71 / 9 mismatches:
      // 3 rows owned by buyerAccountId but explicitly flagged as Procucev Network -> MUST NOT count
      for (let i = 1; i <= 3; i += 1) {
        insertVendor.run(
          `v-net-flag-${i}`,
          'IT',
          'ACTIVE',
          'procucev_network',
          `netflag${i}@supplier.test`,
          '2026-12-01T00:00:00.000Z',
          JSON.stringify({
            id: `v-net-flag-${i}`,
            name: `Network Flagged ${i}`,
            email: `netflag${i}@supplier.test`,
            majorCategory: 'IT',
            status: 'ACTIVE',
            buyerAccountId: 'ba-28',
            isProcucevNetwork: true,
            isBuyerUploaded: false,
            vendorCategory: 'Procucev Network',
          })
        );
      }
      // 2 public network vendors -> MUST NOT count in buyer's 28
      for (let i = 1; i <= 2; i += 1) {
        insertVendor.run(
          `v-pub-${i}`,
          'Mechanical',
          'ACTIVE',
          'procucev_network',
          `pub${i}@network.test`,
          '2026-12-01T00:00:00.000Z',
          JSON.stringify({
            id: `v-pub-${i}`,
            name: `Public Vendor ${i}`,
            email: `pub${i}@network.test`,
            majorCategory: 'Mechanical',
            status: 'ACTIVE',
            source: 'procucev_network',
          })
        );
      }

      // Ingestion sessions: 1 CONFIRMED (8 unpromoted vendors -> 20 + 8 = 28) + 1 DRAFT (4 unpromoted -> MUST EXCLUDE)
      db.prepare(
        `INSERT INTO vendor_ingestion_sessions (id, organization_id, status, vendor_master_row_count)
         VALUES (?, ?, ?, ?)`
      ).run('sess-confirmed-28', 'org-28', 'CONFIRMED', 8);
      db.prepare(
        `INSERT INTO vendor_ingestion_sessions (id, organization_id, status, vendor_master_row_count)
         VALUES (?, ?, ?, ?)`
      ).run('sess-draft-noise', 'org-28', 'DRAFT', 4);

      const insertMaster = db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, company_name, email, raw)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (let i = 1; i <= 8; i += 1) {
        const category = i <= 5 ? 'IT' : 'Civil';
        insertMaster.run(
          `vmr-28-${i}`,
          'sess-confirmed-28',
          'org-28',
          `Master Supplier ${i}`,
          `master28-${i}@supplier.test`,
          JSON.stringify({ majorCategory: category, status: 'ACTIVE', isActive: true })
        );
      }
      for (let i = 1; i <= 4; i += 1) {
        insertMaster.run(
          `vmr-draft-${i}`,
          'sess-draft-noise',
          'org-28',
          `Draft Supplier ${i}`,
          `draft${i}@supplier.test`,
          JSON.stringify({ majorCategory: 'IT', status: 'ACTIVE' })
        );
      }

      // Historical upload batch -> MUST NEVER inflate 28 into 71
      db.prepare(
        `INSERT INTO vendor_upload_history (id, owner_key, buyer_id, buyer_email, role, file_name, status, imported_count, total_count, records_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'up-hist-28',
        'org-28',
        'ba-28',
        'buyer28@acme.test',
        'buyer',
        'old_upload.xlsx',
        'COMPLETED',
        43,
        43,
        JSON.stringify(
          Array.from({ length: 43 }, (_, idx) => ({
            id: `v-old-${idx}`,
            name: `Old History Vendor ${idx}`,
            email: `oldhist${idx}@supplier.test`,
          }))
        )
      );

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
        all: 30,
        buyerUploaded: 28,
        procucevNetwork: 2,
        cutoffDate: '2026-12-17T00:00:00.000Z',
      });
      jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
        counts: { mechanical: 2 },
        cutoffDate: '2026-12-17T00:00:00.000Z',
      });

      const app = express();
      app.use((req, _res, next) => {
        req.user = {
          id: 'u-buyer-28',
          sub: 'u-buyer-28',
          role: 'buyer',
          email: 'buyer28@acme.test',
          orgId: 'org-28',
          organizationId: 'org-28',
          orgName: 'Acme Procurement Ltd',
        };
        next();
      });
      app.get('/api/vendors/buyer-dashboard-summary', vendorController.getBuyerDashboardVendorSummary);
      app.get('/api/vendors', vendorController.getVendors);
      app.get('/api/bootstrap', bootstrapController.getBootstrap);
      app.get('/api/buyer-accounts/:id/uploaded-vendors', buyerAccountController.getBuyerUploadedVendors);

      const [summaryRes, dirRes, bootstrapRes, uploadedRes] = await Promise.all([
        request(app).get('/api/vendors/buyer-dashboard-summary?dateRange=all'),
        request(app).get('/api/vendors?buyerUploadedOnly=true&page=1&pageSize=200'),
        request(app).get('/api/bootstrap'),
        request(app).get('/api/buyer-accounts/ba-28/uploaded-vendors'),
      ]);

      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.yourVendorsCount).toBe(28);
      expect(summaryRes.body.yourVendorsActiveCount).toBe(26);
      expect(summaryRes.body.yourVendorsInactiveCount).toBe(2);

      expect(dirRes.status).toBe(200);
      expect(dirRes.body.pagination.total).toBe(28);
      expect(dirRes.body.data).toHaveLength(28);
      expect(dirRes.body.counts).toEqual({
        total: 28,
        activeCount: 26,
        inactiveCount: 2,
      });

      expect(uploadedRes.status).toBe(200);
      expect(uploadedRes.body.count).toBe(28);
      expect(uploadedRes.body.data).toHaveLength(28);

      expect(bootstrapRes.status).toBe(200);
      const bootstrapBuyerVendors = (bootstrapRes.body.data.vendors || []).filter(
        (v) => v && !v.isProcucevNetwork && v.isBuyerUploaded !== false &&
          String(v.vendorCategory || '').toLowerCase() !== 'procucev network'
      );
      expect(bootstrapBuyerVendors).toHaveLength(28);

      // Filtered parity across summary and directory endpoints (category, status, search)
      const [itSummary, itDir] = await Promise.all([
        request(app).get('/api/vendors/buyer-dashboard-summary?dateRange=all&category=IT'),
        request(app).get('/api/vendors?buyerUploadedOnly=true&category=IT&page=1&pageSize=200'),
      ]);
      // 8 in vendors (13..20) + 5 in confirmed master (1..5) = 13 IT vendors
      expect(itSummary.body.yourVendorsCount).toBe(13);
      expect(itDir.body.pagination.total).toBe(13);
      expect(itDir.body.data).toHaveLength(13);

      const [inactiveSummary, inactiveDir] = await Promise.all([
        request(app).get('/api/vendors/buyer-dashboard-summary?dateRange=all&status=INACTIVE'),
        request(app).get('/api/vendors?buyerUploadedOnly=true&status=INACTIVE&page=1&pageSize=200'),
      ]);
      expect(inactiveSummary.body.yourVendorsCount).toBe(2);
      expect(inactiveDir.body.pagination.total).toBe(2);
      expect(inactiveDir.body.data).toHaveLength(2);

      const [searchSummary, searchDir] = await Promise.all([
        request(app).get('/api/vendors/buyer-dashboard-summary?dateRange=all&search=Master'),
        request(app).get('/api/vendors?buyerUploadedOnly=true&search=Master&page=1&pageSize=200'),
      ]);
      expect(searchSummary.body.yourVendorsCount).toBe(8);
      expect(searchDir.body.pagination.total).toBe(8);
      expect(searchDir.body.data).toHaveLength(8);

      // Ensure query plans never fall back to full table scans on large tables (USING INDEX / USING COVERING INDEX allowed for LIMIT walks)
      for (const stmt of statements) {
        const sqlLower = String(stmt.sql || '').toLowerCase();
        if (sqlLower.includes('vendor_ingestion_sessions') || sqlLower.includes('buyer_accounts')) continue;
        const joined = stmt.plan.join(' | ');
        expect(joined).not.toMatch(/\bSCAN (vendors|rfqs|vendor_master_records)\b(?!\s+USING\s+(?:COVERING\s+)?INDEX)/i);
      }
    } finally {
      db.close();
    }
  });

  test('Internal Vendor details unblock cleanly with tenant isolation and overlapping upload history never truncates canonical bootstrap rows', async () => {
    const db = createD1SqliteDatabase();
    installD1Binding(db);

    try {
      db.prepare(
        `INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'ba-veera-shop',
        'veera@veerasolutions.in',
        'ACTIVE',
        1,
        JSON.stringify({
          id: 'ba-veera-shop',
          corporateEmail: 'veera@veerasolutions.in',
          organizationName: 'Veera solutions pvt ltd',
          organizationId: 'org-veera-shop',
        })
      );
      db.prepare(
        `INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
         VALUES (?, ?, ?, ?, ?)`
      ).run(
        'ba-sudheer',
        'sudheer@externalclient.in',
        'ACTIVE',
        1,
        JSON.stringify({
          id: 'ba-sudheer',
          corporateEmail: 'sudheer@externalclient.in',
          organizationName: 'Sudheer Procurement',
          organizationId: 'org-sudheer',
        })
      );

      const insertVendor = db.prepare(
        `INSERT INTO vendors (id, major_category, status, source, email, created_at, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      // 2 Buyer Manual rows + 8 Internal Vendor rows (including @procucev.com emails) for Veera
      for (let i = 1; i <= 2; i += 1) {
        insertVendor.run(
          `v-manual-${i}`,
          'IT',
          'ACTIVE',
          'buyer_manual',
          `manual${i}@supplier.in`,
          `2026-12-17T0${i}:00:00.000Z`,
          JSON.stringify({
            id: `v-manual-${i}`,
            name: `Manual Supplier ${i}`,
            email: `manual${i}@supplier.in`,
            phone: `980000000${i}`,
            contactPerson: `Manual Contact ${i}`,
            source: 'buyer_manual',
            buyerId: 'ba-veera-shop',
            buyerAccountId: 'ba-veera-shop',
            addedByBuyerCompany: 'Veera Solutions Pvt Ltd',
          })
        );
      }
      for (let i = 1; i <= 8; i += 1) {
        insertVendor.run(
          `v-int-${i}`,
          'Customised Parts',
          'ACTIVE',
          'vendor_master_ingestion',
          `internal${i}@procucev.com`,
          `2026-12-16T0${i}:00:00.000Z`,
          JSON.stringify({
            id: `v-int-${i}`,
            name: `Internal Supplier ${i}`,
            email: `internal${i}@procucev.com`,
            phone: `996676690${i}`,
            contactPerson: `Internal Contact ${i}`,
            gstin: `29AABCI100${i}F1Z5`,
            source: 'vendor_master_ingestion',
            buyerId: 'ba-veera-shop',
            buyerAccountId: 'ba-veera-shop',
            addedByBuyerCompany: 'Legacy Company Label',
          })
        );
      }
      // 1 unpromoted master Internal Vendor in vendor_master_records (total = 11)
      db.prepare(
        `INSERT INTO vendor_ingestion_sessions (id, organization_id, status, vendor_master_row_count)
         VALUES (?, ?, ?, ?)`
      ).run('sess-veera-11', 'org-veera-shop', 'CONFIRMED', 1);
      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, vendor_code, company_name, contact_person, email, phone, address, gstin, rating, raw)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'vmr-int-11',
        'sess-veera-11',
        'org-veera-shop',
        'VC-INT-11',
        'Unpromoted Internal Master',
        'Govardhan',
        'govardhan.kilari@procucev.com',
        '9966766905',
        'Bengaluru',
        '29AAMCP4349L1Z0',
        4.2,
        JSON.stringify({ status: 'ACTIVE', majorCategory: 'Customised Parts', minorCategories: ['Brackets'] })
      );

      // Simulate another buyer (Sudheer) having 3 vendors AND a vendor_upload_history batch referencing Veera's internal emails
      for (let i = 1; i <= 3; i += 1) {
        insertVendor.run(
          `v-sudheer-${i}`,
          'Corrugated Boxes',
          'ACTIVE',
          'buyer_manual',
          `sudheer${i}@box.in`,
          `2026-12-17T1${i}:00:00.000Z`,
          JSON.stringify({
            id: `v-sudheer-${i}`,
            name: `Sudheer Vendor ${i}`,
            email: `sudheer${i}@box.in`,
            source: 'buyer_manual',
            buyerId: 'ba-sudheer',
            buyerAccountId: 'ba-sudheer',
          })
        );
      }
      db.prepare(
        `INSERT INTO vendor_upload_history (id, owner_key, buyer_id, buyer_email, role, file_name, status, imported_count, total_count, records_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'up-cross-tenant',
        'org-sudheer',
        'ba-sudheer',
        'sudheer@externalclient.in',
        'buyer',
        'shared_emails.xlsx',
        'COMPLETED',
        8,
        8,
        JSON.stringify(
          Array.from({ length: 8 }, (_, idx) => ({
            id: `v-ref-${idx + 1}`,
            name: `Internal Supplier ${idx + 1}`,
            email: `internal${idx + 1}@procucev.com`,
          }))
        )
      );
      // Unowned public network vendor (must remain masked for external buyer)
      insertVendor.run(
        'v-public-masked',
        'IT',
        'ACTIVE',
        'procucev_network',
        'public@network.in',
        '2026-12-15T00:00:00.000Z',
        JSON.stringify({
          id: 'v-public-masked',
          name: 'Public Network Supplier',
          email: 'public@network.in',
          phone: '9876543210',
          source: 'procucev_network',
          isProcucevNetwork: true,
        })
      );

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(vendorStatSnapshotQueries, 'getVendorTotals').mockResolvedValue({
        all: 15,
        buyerUploaded: 14,
        procucevNetwork: 1,
        cutoffDate: '2026-12-17T00:00:00.000Z',
      });
      jest.spyOn(vendorStatSnapshotQueries, 'getPublicVendorCategoryCounts').mockResolvedValue({
        counts: { it: 1 },
        cutoffDate: '2026-12-17T00:00:00.000Z',
      });

      const makeApp = (sessionUser) => {
        const app = express();
        app.use((req, _res, next) => {
          req.user = sessionUser;
          next();
        });
        app.get('/api/vendors/buyer-dashboard-summary', vendorController.getBuyerDashboardVendorSummary);
        app.get('/api/vendors/:id', vendorController.getVendorById);
        app.put('/api/vendors/:id', express.json(), vendorController.updateVendor);
        app.get('/api/bootstrap', bootstrapController.getBootstrap);
        return app;
      };

      const veeraApp = makeApp({
        id: 'u-veera-shop',
        sub: 'u-veera-shop',
        role: 'buyer',
        email: 'veera@veerasolutions.in',
        orgId: 'org-veera-shop',
        organizationId: 'org-veera-shop',
        orgName: 'Veera solutions pvt ltd',
      });
      const sudheerApp = makeApp({
        id: 'u-sudheer',
        sub: 'u-sudheer',
        role: 'buyer',
        email: 'sudheer@externalclient.in',
        orgId: 'org-sudheer',
        organizationId: 'org-sudheer',
        orgName: 'Sudheer Procurement',
      });

      const [veeraSummary, veeraBootstrap, sudheerSummary, sudheerBootstrap] = await Promise.all([
        request(veeraApp).get('/api/vendors/buyer-dashboard-summary?dateRange=all'),
        request(veeraApp).get('/api/bootstrap'),
        request(sudheerApp).get('/api/vendors/buyer-dashboard-summary?dateRange=all'),
        request(sudheerApp).get('/api/bootstrap'),
      ]);

      expect(veeraSummary.body.yourVendorsCount).toBe(11);
      expect(veeraBootstrap.body.data.vendors.filter((v) => !v.isProcucevNetwork && v.isBuyerUploaded !== false)).toHaveLength(11);
      expect(sudheerSummary.body.yourVendorsCount).toBe(3);
      expect(sudheerBootstrap.body.data.vendors.filter((v) => !v.isProcucevNetwork && v.isBuyerUploaded !== false)).toHaveLength(3);
      expect(veeraSummary.headers['cache-control']).toContain('no-store');

      // Owning external buyer can inspect Internal Vendor details cleanly (both persisted & synthetic v-master-*)
      const [intRes, masterRes, publicRes, crossRes] = await Promise.all([
        request(veeraApp).get('/api/vendors/v-int-1'),
        request(veeraApp).get('/api/vendors/v-master-vmr-int-11'),
        request(veeraApp).get('/api/vendors/v-public-masked'),
        request(sudheerApp).get('/api/vendors/v-int-1'),
      ]);

      expect(intRes.status).toBe(200);
      expect(intRes.body.data.email).toBe('internal1@procucev.com');
      expect(intRes.body.data.phone).toBe('9966766901');
      expect(intRes.body.data.contactPerson).toBe('Internal Contact 1');

      expect(masterRes.status).toBe(200);
      expect(masterRes.body.data).toMatchObject({
        id: 'v-master-vmr-int-11',
        name: 'Unpromoted Internal Master',
        email: 'govardhan.kilari@procucev.com',
        phone: '9966766905',
        gstin: '29AAMCP4349L1Z0',
      });

      // Intentional masking preserved for unowned Procucev network vendor
      expect(publicRes.status).toBe(200);
      expect(publicRes.body.data.email).not.toBe('public@network.in');
      expect(publicRes.body.data.phone).not.toBe('9876543210');

      // Cross-tenant isolation: Sudheer cannot read Veera's Internal Vendor
      expect(crossRes.status).toBe(404);

      // Additional role, promoted v-master fallback, blank master suffix, and orgId mutation checks
      db.prepare(
        `INSERT INTO vendor_master_records (id, session_id, organization_id, company_name, email, phone, contact_person, raw, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'vmr-promoted-int-1',
        'vis-veera-shop',
        'org-veera-shop',
        'Internal Vendor 1',
        'internal1@procucev.com',
        '9966766901',
        'Internal Contact 1',
        JSON.stringify({ status: 'ACTIVE' }),
        '2026-12-01T12:00:00.000Z',
        '2026-12-01T12:00:00.000Z'
      );
      const cmApp = makeApp({ id: 'u-cm', sub: 'u-cm', role: 'category_manager', email: 'cm@procucev.com' });
      const wrongVendorApp = makeApp({ id: 'u-v-wrong', sub: 'u-v-wrong', role: 'vendor', email: 'other@vendor.in' });
      const ownVendorApp = makeApp({ id: 'u-v-own', sub: 'u-v-own', role: 'vendor', email: 'internal1@procucev.com' });
      const [promotedRes, blankMasterRes, missingMasterRes, cmMasterRes, wrongVendorRes, ownVendorRes] = await Promise.all([
        request(veeraApp).get('/api/vendors/v-master-vmr-promoted-int-1'),
        request(veeraApp).get('/api/vendors/v-master-%20%20'),
        request(veeraApp).get('/api/vendors/v-master-nonexistent'),
        request(cmApp).get('/api/vendors/v-master-vmr-int-11'),
        request(wrongVendorApp).get('/api/vendors/v-int-1'),
        request(ownVendorApp).get('/api/vendors/v-int-1'),
      ]);
      expect(promotedRes.status).toBe(200);
      expect(promotedRes.body.data.id).toBe('v-int-1');
      expect(blankMasterRes.status).toBe(404);
      expect(missingMasterRes.status).toBe(404);
      expect(cmMasterRes.status).toBe(200);
      expect(wrongVendorRes.status).toBe(404);
      expect(ownVendorRes.status).toBe(200);

      const masterCatUpdate = await request(veeraApp)
        .put('/api/vendors/v-master-vmr-int-11')
        .send({ majorCategory: 'IT', minorCategories: ['Laptops'] });
      expect(masterCatUpdate.status).toBe(200);
      expect(masterCatUpdate.body.success).toBe(true);

      const masterInvalidEmail = await request(veeraApp)
        .put('/api/vendors/v-master-vmr-int-11')
        .send({ majorCategory: 'IT', minorCategories: ['Laptops'], email: 'not-an-email' });
      expect(masterInvalidEmail.status).toBe(400);
    } finally {
      db.close();
    }
  });
});
