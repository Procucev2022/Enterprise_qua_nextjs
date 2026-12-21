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
});
