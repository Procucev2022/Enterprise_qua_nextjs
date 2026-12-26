const pool = require('../src/db/pool');
const { createD1SqliteDatabase } = require('./fixtures/d1SqliteDatabase');
const directoryKPIQueries = require('../src/db/directoryKPIQueries');

describe('Unified Buyers Directory KPI & modal SQL (real SQLite)', () => {
  let sqliteDb;

  beforeEach(() => {
    sqliteDb = createD1SqliteDatabase();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockImplementation(async (pgSql, params = [], opts = {}) => {
      const rawSql = opts?.d1Text || pgSql;
      const sql = rawSql.replace(/\$(\d+)/g, '?$1');
      const rows = sqliteDb.prepare(sql).all(...params);
      return { rows, rowCount: rows.length };
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    sqliteDb.close();
  });

  test('counts > 500 buyers and > 100 RFQs consistently with strict ID isolation', async () => {
    const insertRole = sqliteDb.prepare('INSERT INTO role (uuid, role_name) VALUES (?, ?)');
    const insertUser = sqliteDb.prepare('INSERT INTO "user" (uuid, username, email, password, org_uuid, role_uuid, is_active) VALUES (?, ?, ?, ?, ?, ?, 1)');
    const insertBuyer = sqliteDb.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?)');
    const insertRfq = sqliteDb.prepare('INSERT INTO rfqs (id, rfq_number, status, sourcing_mode, created_at, raw) VALUES (?, ?, ?, ?, ?, ?)');

    insertRole.run('role-buyer', 'client');

    // Seed 505 free buyers (so paid buyers sit past row 500)
    for (let i = 1; i <= 505; i++) {
      const uid = `u-free-${i}`;
      insertUser.run(uid, `free${i}@example.com`, `free${i}@example.com`, 'x', `org-free-${i}`, 'role-buyer');
      insertBuyer.run(uid, `free${i}@example.com`, 'ACTIVE_VERIFIED', 1, '2026-11-01 00:00:00', JSON.stringify({
        id: uid,
        organizationId: `org-free-${i}`,
        organizationName: `Free Org ${i}`,
        subscriptionPlan: 'free_trial',
        sourcingMode: 'mode_0',
      }));
    }

    // Seed 4 paid buyers covering version_1, version_2, version_3, unlimited
    // Notice buyer_accounts.id differs from user.uuid for several rows (prod bug repro!)
    const paidSpecs = [
      { id: 'ba-v1', userId: 'u-v1', orgId: 'org-v1', org: 'Manav Buyer Enterprise', email: 'shared@example.com', plan: 'version_1', mode: 'mode_1' },
      { id: 'ba-v2', userId: 'u-v2', orgId: 'org-v2', org: 'SUPPLY ZONE', email: 'supply@example.com', plan: 'version_2', mode: 'mode_2' },
      { id: 'ba-v3', userId: 'u-v3', orgId: 'org-v3', org: 'Veera solutions pvt ltd', email: 'shared@example.com', plan: 'version_3', mode: 'mode_3' },
      { id: 'ba-unl', userId: 'u-unl', orgId: 'org-unl', org: 'Procucev', email: 'sudheer@example.com', plan: 'unlimited', mode: 'mode_3' },
    ];
    for (const p of paidSpecs) {
      insertUser.run(p.userId, p.email, p.email, 'x', p.orgId, 'role-buyer');
      insertBuyer.run(p.id, p.email, 'ACTIVE_VERIFIED', 1, '2026-12-20 00:00:00', JSON.stringify({
        id: p.id,
        organizationId: p.orgId,
        organizationName: p.org,
        subscriptionPlan: p.plan,
        sourcingMode: p.mode,
      }));
    }

    // Unsubscribed sibling org sharing BOTH email (shared@example.com) and similar name (PROCUCEV ENTERPRISE SOLUTIONS)
    insertUser.run('u-sim', 'shared@example.com', 'shared@example.com', 'x', 'org-sim', 'role-buyer');
    insertBuyer.run('ba-sim', 'shared@example.com', 'ACTIVE_VERIFIED', 1, '2026-12-21 00:00:00', JSON.stringify({
      id: 'ba-sim',
      organizationId: 'org-sim',
      organizationName: 'PROCUCEV ENTERPRISE SOLUTIONS',
      subscriptionPlan: 'free_trial',
      sourcingMode: 'mode_0',
    }));

    // Seed 110 RFQs for free orgs (past the 100-RFQ hydration cap)
    for (let i = 1; i <= 110; i++) {
      insertRfq.run(`rfq-free-${i}`, `RFQ-F-${i}`, 'OPEN', 'mode_0', '2026-11-10 00:00:00', JSON.stringify({
        id: `rfq-free-${i}`,
        rfqNumber: `RFQ-F-${i}`,
        buyerAccountId: 'u-free-1',
        organizationId: 'org-free-1',
        buyerAccountName: 'Free Org 1',
        sourcingMode: 'mode_0',
      }));
    }

    // Paid buyer RFQs across Mode 0, 1, 2, 3 — ALL must count as Paid RFQs
    insertRfq.run('rfq-p-v1', 'RFQ-P-1', 'OPEN', 'mode_0', '2026-12-18 00:00:00', JSON.stringify({
      id: 'rfq-p-v1', rfqNumber: 'RFQ-P-1', buyerAccountId: 'ba-v1', organizationId: 'org-v1', buyerAccountName: 'Manav Buyer Enterprise', sourcingMode: 'mode_0',
    }));
    insertRfq.run('rfq-p-v2', 'RFQ-P-2', 'OPEN', 'mode_2', '2026-12-19 00:00:00', JSON.stringify({
      id: 'rfq-p-v2', rfqNumber: 'RFQ-P-2', buyerAccountId: 'ba-v2', organizationId: 'org-v2', buyerAccountName: 'SUPPLY ZONE', sourcingMode: 'mode_2',
    }));
    insertRfq.run('rfq-p-v3', 'RFQ-P-3', 'OPEN', 'mode_1', '2026-12-20 00:00:00', JSON.stringify({
      id: 'rfq-p-v3', rfqNumber: 'RFQ-P-3', buyerAccountId: 'ba-v3', organizationId: 'org-v3', buyerAccountName: 'Veera solutions pvt ltd', sourcingMode: 'mode_1',
    }));
    insertRfq.run('rfq-p-unl', 'RFQ-P-4', 'OPEN', 'mode_3', '2026-12-21 00:00:00', JSON.stringify({
      id: 'rfq-p-unl', rfqNumber: 'RFQ-P-4', buyerAccountId: 'ba-unl', organizationId: 'org-unl', buyerAccountName: 'Procucev', sourcingMode: 'mode_3',
    }));

    // Unsubscribed org sharing email + similar org name MUST remain in Free RFQs
    insertRfq.run('rfq-sim-free', 'RFQ-SIM-1', 'OPEN', 'mode_0', '2026-12-21 01:00:00', JSON.stringify({
      id: 'rfq-sim-free',
      rfqNumber: 'RFQ-SIM-1',
      buyerAccountId: 'ba-sim',
      organizationId: 'org-sim',
      raisedByEmail: 'shared@example.com',
      buyerAccountName: 'PROCUCEV ENTERPRISE SOLUTIONS',
      sourcingMode: 'mode_0',
    }));

    const kpi = await directoryKPIQueries.getBuyerDirectoryKPIStatsFromDB();
    const subModal = await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ limit: 100, offset: 0 });
    const paidRfqsModal = await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'paid', limit: 100, offset: 0 });
    const freeRfqsModal = await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'free', limit: 100, offset: 0 });
    const allRfqsModal = await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'all', limit: 100, offset: 0 });

    // Buyer invariants
    expect(kpi.totalBuyers).toBe(510);
    expect(kpi.subscriptionBuyers).toBe(4);
    expect(subModal.totalCount).toBe(kpi.subscriptionBuyers);
    expect(subModal.rows.map((r) => r.id).sort()).toEqual(['ba-unl', 'ba-v1', 'ba-v2', 'ba-v3']);

    // RFQ invariants (110 + 4 + 1 = 115)
    expect(kpi.totalRfqs).toBe(115);
    expect(kpi.paidRfqs).toBe(4);
    expect(kpi.freeRfqs).toBe(111);
    expect(paidRfqsModal.totalCount).toBe(kpi.paidRfqs);
    expect(freeRfqsModal.totalCount).toBe(kpi.freeRfqs);
    expect(allRfqsModal.totalCount).toBe(kpi.totalRfqs);
    expect(paidRfqsModal.totalCount + freeRfqsModal.totalCount).toBe(allRfqsModal.totalCount);

    // Similar name / shared email org stays in Free RFQs, NOT Paid RFQs
    expect(paidRfqsModal.rows.map((r) => r.id).sort()).toEqual(['rfq-p-unl', 'rfq-p-v1', 'rfq-p-v2', 'rfq-p-v3']);
    expect(freeRfqsModal.rows.some((r) => r.id === 'rfq-sim-free')).toBe(true);

    // Search + offset > 0 fallback count paths
    const searchedBuyers = await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ search: 'supply', limit: 10, offset: 0 });
    expect(searchedBuyers.totalCount).toBe(1);
    const pastEndBuyers = await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ limit: 10, offset: 50 });
    expect(pastEndBuyers.totalCount).toBe(4);
    const searchedRfqs = await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'paid', search: 'RFQ-P-3', limit: 10, offset: 0 });
    expect(searchedRfqs.totalCount).toBe(1);
    const pastEndRfqs = await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'paid', limit: 10, offset: 50 });
    expect(pastEndRfqs.totalCount).toBe(4);

    // Effective mode normalization in SQL + paged mapper:
    // Insert legacy free_trial with stored mode_2, expired version_1, and active Mode 2 trial
    const domainQueries = require('../src/db/domainQueries');
    const futureTrialEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const pastTrialEnd = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();

    const insertExtraBuyer = sqliteDb.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, raw) VALUES (?, ?, ?, 1, ?, ?)');

    insertUser.run('u-leg-free', 'legfree@example.com', 'legfree@example.com', 'x', 'org-leg-free', 'role-buyer');
    insertExtraBuyer.run('u-leg-free', 'legfree@example.com', 'ACTIVE_VERIFIED', '2026-12-22 00:00:00', JSON.stringify({
      id: 'u-leg-free', corporateEmail: 'legfree@example.com', organizationName: 'Legacy Free Mode2', subscriptionPlan: 'free_trial', sourcingMode: 'mode_2',
    }));

    insertUser.run('u-exp-v1', 'expv1@example.com', 'expv1@example.com', 'x', 'org-exp-v1', 'role-buyer');
    insertExtraBuyer.run('u-exp-v1', 'expv1@example.com', 'ACTIVE_VERIFIED', '2026-12-22 00:00:00', JSON.stringify({
      id: 'u-exp-v1', corporateEmail: 'expv1@example.com', organizationName: 'Expired Paid V1', subscriptionPlan: 'version_1', subscriptionStatus: 'expired', sourcingMode: 'mode_1',
    }));

    insertUser.run('u-act-trial', 'acttrial@example.com', 'acttrial@example.com', 'x', 'org-act-trial', 'role-buyer');
    insertExtraBuyer.run('u-act-trial', 'acttrial@example.com', 'ACTIVE_VERIFIED', '2026-12-22 00:00:00', JSON.stringify({
      id: 'u-act-trial', corporateEmail: 'acttrial@example.com', organizationName: 'Active Trial Mode2', subscriptionPlan: 'free_trial', sourcingMode: 'mode_0', trialActive: 1, trialMode: 'mode_2', trialEndDate: futureTrialEnd,
    }));

    insertUser.run('u-exp-trial', 'exptrial@example.com', 'exptrial@example.com', 'x', 'org-exp-trial', 'role-buyer');
    insertExtraBuyer.run('u-exp-trial', 'exptrial@example.com', 'ACTIVE_VERIFIED', '2026-12-22 00:00:00', JSON.stringify({
      id: 'u-exp-trial', corporateEmail: 'exptrial@example.com', organizationName: 'Expired Trial Mode2', subscriptionPlan: 'free_trial', sourcingMode: 'mode_2', trialActive: 1, trialMode: 'mode_2', trialEndDate: pastTrialEnd,
    }));

    await directoryKPIQueries.invalidateDirectoryKpiCache();
    const kpiAfter = await directoryKPIQueries.getBuyerDirectoryKPIStatsFromDB();
    // Active trial is NOT counted as a paid subscription buyer
    expect(kpiAfter.subscriptionBuyers).toBe(4);
    expect(kpiAfter.modeCounts.Mode_2).toBe(1); // u-act-trial (NOT u-leg-free or u-exp-trial)

    const mode2Page = await domainQueries.getBuyerAccountsPageFromDB({ mode: 'mode_2', limit: 50, offset: 0 });
    expect(mode2Page.accounts.map((a) => a.id)).toContain('u-act-trial');
    expect(mode2Page.accounts.map((a) => a.id)).not.toContain('u-leg-free');
    expect(mode2Page.accounts.map((a) => a.id)).not.toContain('u-exp-trial');

    const mode0Page = await domainQueries.getBuyerAccountsPageFromDB({ mode: 'mode_0', search: 'Legacy Free Mode2', limit: 10, offset: 0 });
    expect(mode0Page.accounts).toHaveLength(1);
    expect(mode0Page.accounts[0].sourcingMode).toBe('mode_0');

    const { buildEffectiveBuyerModeSql } = require('../src/db/vendorKpiSql');
    expect(buildEffectiveBuyerModeSql('d1')).toContain("json_extract(b.raw, '$.subscriptionPlan')");
  });

  test('counts & pages subscription vendors using PAID_VENDOR_SQL_D1 partial index', async () => {
    const insertVendor = sqliteDb.prepare('INSERT INTO vendors (id, email, status, major_category, created_at, raw) VALUES (?, ?, ?, ?, ?, ?)');
    insertVendor.run('v-free-1', 'free@vendor.test', 'ACTIVE_VERIFIED', 'Electrical', '2026-11-01 00:00:00', JSON.stringify({ id: 'v-free-1', name: 'Free Vendor', subscriptionPlan: 'free_tier' }));
    insertVendor.run('v-prem-1', 'prem@vendor.test', 'ACTIVE_VERIFIED', 'Electrical', '2026-11-02 00:00:00', JSON.stringify({ id: 'v-prem-1', name: 'Premium Free', subscriptionPlan: 'premium' }));
    insertVendor.run('v-conn-1', 'conn@vendor.test', 'ACTIVE_VERIFIED', 'Mechanical', '2026-12-01 00:00:00', JSON.stringify({ id: 'v-conn-1', name: 'Connect Vendor', subscriptionPlan: 'connect' }));
    insertVendor.run('v-sel-1', 'sel@vendor.test', 'ACTIVE_VERIFIED', 'Packaging', '2026-12-02 00:00:00', JSON.stringify({ id: 'v-sel-1', name: 'Select Vendor', subscriptionPlan: 'select' }));

    const page = await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ limit: 10, offset: 0 });
    expect(page.totalCount).toBe(2);
    expect(page.rows.map((r) => r.id).sort()).toEqual(['v-conn-1', 'v-sel-1']);

    const searched = await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ search: 'select', limit: 10, offset: 0 });
    expect(searched.totalCount).toBe(1);
    expect(searched.rows[0].id).toBe('v-sel-1');

    const pastEnd = await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ limit: 10, offset: 50 });
    expect(pastEnd.totalCount).toBe(2);
  });

  test('covers in-memory fallback, R2/cache invalidation, helper predicates, and error branches', async () => {
    // Helper predicates
    expect(directoryKPIQueries.isPaidBuyerRecord(null)).toBe(false);
    expect(directoryKPIQueries.isPaidBuyerRecord({ subscriptionPlan: 'version_3' })).toBe(true);
    expect(directoryKPIQueries.isPaidBuyerRecord({ subscriptionTier: 'Enterprise' })).toBe(true);
    expect(directoryKPIQueries.isPaidBuyerRecord({ isSubscribed: true })).toBe(true);
    expect(directoryKPIQueries.isPaidBuyerRecord({ raw: { isSubscribed: 1 } })).toBe(true);
    expect(directoryKPIQueries.isPaidBuyerRecord({ subscriptionPlan: 'free_trial' })).toBe(false);

    expect(directoryKPIQueries.isPaidVendorRecord(null)).toBe(false);
    expect(directoryKPIQueries.isPaidVendorRecord({ subscriptionPlan: 'select' })).toBe(true);
    expect(directoryKPIQueries.isPaidVendorRecord({ subscribedPlan: 'connect' })).toBe(true);
    expect(directoryKPIQueries.isPaidVendorRecord({ raw: { isSubscribed: 1 } })).toBe(true);
    expect(directoryKPIQueries.isPaidVendorRecord({ subscriptionPlan: 'premium' })).toBe(false);

    // Compute helpers
    expect(directoryKPIQueries.computeBuyerKPIStatsFromAccounts([
      { status: 'ACTIVE_VERIFIED', subscriptionPlan: 'version_2', sourcingMode: 'Mode_2' },
      { status: 'PENDING', subscriptionPlan: 'free_trial', sourcingMode: 'unknown_mode' },
    ])).toMatchObject({ totalBuyers: 2, verifiedBuyers: 1, subscriptionBuyers: 1 });

    expect(directoryKPIQueries.computeSellerKPIStatsFromVendors([
      { status: 'ACTIVE_VERIFIED', subscriptionPlan: 'connect', source: 'buyer_uploaded', userId: 'u1' },
      { status: 'INACTIVE', subscriptionPlan: 'premium' },
    ])).toMatchObject({ totalSuppliers: 2, subscriptionVendors: 1, buyerUploaded: 1, networkSuppliers: 1 });

    // Missing storage fallbacks for all 3 modal paging helpers
    pool.hasStorage.mockReturnValue(false);
    const storeService = require('../src/services/storeService');
    jest.spyOn(storeService, 'getBuyerAccounts').mockReturnValue([{ id: 'm1', subscriptionPlan: 'version_1' }]);
    jest.spyOn(storeService, 'getVendors').mockReturnValue([{ id: 'mv1', subscriptionPlan: 'select' }]);
    jest.spyOn(storeService, 'getRFQs').mockReturnValue([{ id: 'mr1' }]);
    expect((await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ limit: 10, offset: 0 })).totalCount).toBe(1);
    expect((await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ limit: 10, offset: 0 })).totalCount).toBe(1);
    expect((await directoryKPIQueries.getDirectoryRfqsPageFromDB({ limit: 10, offset: 0 })).totalCount).toBe(1);
    expect((await directoryKPIQueries.getRfqKPIStatsFromDB())).toBeNull();
    expect((await directoryKPIQueries.getBuyerDirectoryKPIStatsFromDB()).totalBuyers).toBe(1);
    expect((await directoryKPIQueries.getSellerDirectoryKPIStatsFromDB()).totalSuppliers).toBe(1);

    // Object raw + missing total_count + catch branches
    pool.hasStorage.mockReturnValue(true);
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'b-obj', corporate_email: 'a@b.c', status: 'ACTIVE', raw: { id: 'b-obj', subscriptionPlan: 'version_2' } }] });
    expect((await directoryKPIQueries.getSubscriptionBuyersPageFromDB()).totalCount).toBe(0);

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'v-obj', email: 'v@b.c', status: 'ACTIVE', major_category: 'IT', created_at: '2026-01-01', raw: { id: 'v-obj', subscriptionPlan: 'select' } }] });
    expect((await directoryKPIQueries.getSubscriptionVendorsPageFromDB()).totalCount).toBe(0);

    pool.query.mockResolvedValueOnce({ rows: [{ id: 'r-obj', rfq_number: 'RFQ-1', status: 'OPEN', created_at: '2026-01-01', raw: { id: 'r-obj' } }] });
    expect((await directoryKPIQueries.getDirectoryRfqsPageFromDB()).totalCount).toBe(0);

    pool.query.mockResolvedValueOnce({ rows: [{}] });
    expect(await directoryKPIQueries.getRfqKPIStatsFromDB()).toBeNull();
    pool.query.mockRejectedValueOnce(new Error('db boom'));
    expect(await directoryKPIQueries.getRfqKPIStatsFromDB()).toBeNull();

    // Controller endpoints (403, 200, 500)
    const buyerAccountController = require('../src/controllers/buyerAccountController');
    const vendorDossierExtensions = require('../src/controllers/vendorDossierExtensions');
    const makeRes = () => {
      const res = { statusCode: 200, body: null };
      res.status = jest.fn((c) => { res.statusCode = c; return res; });
      res.json = jest.fn((b) => { res.body = b; return res; });
      return res;
    };
    const next = jest.fn();

    // 403 for non-CM/admin
    const res403 = makeRes();
    await buyerAccountController.getSubscriptionBuyersModal({ user: { role: 'buyer' }, query: {} }, res403, next);
    expect(res403.statusCode).toBe(403);
    const res403b = makeRes();
    await buyerAccountController.getDirectoryRfqsModal({ user: { role: 'buyer' }, query: {} }, res403b, next);
    expect(res403b.statusCode).toBe(403);
    const res403c = makeRes();
    await vendorDossierExtensions.getSubscriptionVendorsModal({ user: { role: 'vendor' }, query: {} }, res403c, next);
    expect(res403c.statusCode).toBe(403);

    // 200 success
    jest.spyOn(directoryKPIQueries, 'getSubscriptionBuyersPageFromDB').mockResolvedValueOnce({ rows: [{ id: 'b1' }], totalCount: 1 });
    const resOk1 = makeRes();
    await buyerAccountController.getSubscriptionBuyersModal({ user: { role: 'admin' }, query: { search: 'b', limit: '5', offset: '0' } }, resOk1, next);
    expect(resOk1.body).toEqual({ success: true, data: [{ id: 'b1' }], totalCount: 1 });

    jest.spyOn(directoryKPIQueries, 'getDirectoryRfqsPageFromDB').mockResolvedValueOnce({ rows: [{ id: 'r1' }], totalCount: 1 });
    const resOk2 = makeRes();
    await buyerAccountController.getDirectoryRfqsModal({ user: { role: 'category_manager' }, query: { bucket: 'paid', limit: '5', offset: '0' } }, resOk2, next);
    expect(resOk2.body).toEqual({ success: true, data: [{ id: 'r1' }], totalCount: 1 });

    jest.spyOn(directoryKPIQueries, 'getSubscriptionVendorsPageFromDB').mockResolvedValueOnce({ rows: [{ id: 'v1' }], totalCount: 1 });
    const resOk3 = makeRes();
    await vendorDossierExtensions.getSubscriptionVendorsModal({ user: { role: 'admin' }, query: { search: 'v', limit: '5', offset: '0' } }, resOk3, next);
    expect(resOk3.body).toEqual({ success: true, data: [{ id: 'v1' }], totalCount: 1 });

    // 500 error forwarding
    jest.spyOn(directoryKPIQueries, 'getSubscriptionBuyersPageFromDB').mockRejectedValueOnce(new Error('sub fail'));
    await buyerAccountController.getSubscriptionBuyersModal({ user: { role: 'admin' }, query: {} }, makeRes(), next);
    jest.spyOn(directoryKPIQueries, 'getDirectoryRfqsPageFromDB').mockRejectedValueOnce(new Error('rfq fail'));
    await buyerAccountController.getDirectoryRfqsModal({ user: { role: 'admin' }, query: {} }, makeRes(), next);
    jest.spyOn(directoryKPIQueries, 'getSubscriptionVendorsPageFromDB').mockRejectedValueOnce(new Error('ven fail'));
    await vendorDossierExtensions.getSubscriptionVendorsModal({ user: { role: 'admin' }, query: {} }, makeRes(), next);
    expect(next).toHaveBeenCalledTimes(3);

    // R2 invalidation branch
    const r2Client = require('../src/services/r2Client');
    const del = jest.fn().mockRejectedValueOnce(new Error('r2 err')).mockResolvedValueOnce(undefined);
    jest.spyOn(r2Client, 'getBinding').mockReturnValue({ delete: del });
    await directoryKPIQueries.invalidateDirectoryKpiCache();
    expect(del).toHaveBeenCalledTimes(2);

    // Exhaustive fallback branches in all 3 modal paging helpers (empty raw, missing fields, null result, non-array store)
    pool.hasStorage.mockReturnValue(true);
    pool.query.mockResolvedValueOnce(null);
    expect(await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ search: null, limit: 0, offset: -1 })).toEqual({ rows: [], totalCount: 0 });
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'b-min', corporate_email: null, status: null, raw: null, total_count: 1 }] });
    expect((await directoryKPIQueries.getSubscriptionBuyersPageFromDB()).rows[0]).toMatchObject({ id: 'b-min', corporateEmail: '', status: '' });
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    expect((await directoryKPIQueries.getSubscriptionBuyersPageFromDB({ offset: 5 })).totalCount).toBe(0);

    pool.query.mockResolvedValueOnce(null);
    expect(await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: null, search: null, limit: 0, offset: -1 })).toEqual({ rows: [], totalCount: 0 });
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'r-min', rfq_number: null, status: null, created_at: '2026-01-01', raw: null, total_count: 1 }] });
    expect((await directoryKPIQueries.getDirectoryRfqsPageFromDB()).rows[0]).toMatchObject({ id: 'r-min', rfqNumber: 'r-min', status: 'OPEN' });
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    expect((await directoryKPIQueries.getDirectoryRfqsPageFromDB({ bucket: 'free', offset: 5 })).totalCount).toBe(0);

    pool.query.mockResolvedValueOnce(null);
    expect(await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ search: null, limit: 0, offset: -1 })).toEqual({ rows: [], totalCount: 0 });
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'v-min', email: null, status: null, major_category: null, created_at: '2026-01-01', raw: null, total_count: 1 }] });
    expect((await directoryKPIQueries.getSubscriptionVendorsPageFromDB()).rows[0]).toMatchObject({ id: 'v-min', email: '', status: '', majorCategory: '' });
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    expect((await directoryKPIQueries.getSubscriptionVendorsPageFromDB({ offset: 5 })).totalCount).toBe(0);

    pool.hasStorage.mockReturnValue(false);
    jest.spyOn(storeService, 'getBuyerAccounts').mockReturnValue(null);
    jest.spyOn(storeService, 'getVendors').mockReturnValue(null);
    expect(await directoryKPIQueries.getSubscriptionBuyersPageFromDB()).toEqual({ rows: [], totalCount: 0 });
    expect(await directoryKPIQueries.getSubscriptionVendorsPageFromDB()).toEqual({ rows: [], totalCount: 0 });
    expect(directoryKPIQueries.buildPaidRfqPredicateSql('pg', 'rf')).toContain('buyer_accounts');
  });
});
