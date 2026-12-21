const crypto = require('crypto');
const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const storeService = require('../src/services/storeService');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const approvalQueries = require('../src/db/approvalQueries');
const authSessionQueries = require('../src/db/authSessionQueries');
const pool = require('../src/db/pool');
const { queryCache } = require('../src/db/queryCache');
const {
  IDENTITY_MASTER_DATA,
  buildApprovalOtpKey,
  resolveCanonicalSubscriptionMode,
  parseCanonicalSubscriptionMode,
} = require('../src/config/constants');
const {
  DatabaseSync,
  createD1SqliteDatabase,
  installD1Binding,
} = require('./fixtures/d1SqliteDatabase');

const maybeDescribe = DatabaseSync ? describe : describe.skip;

function seedIdentityAndAccounts(db, config) {
  const roleBuyer = 'role-buyer-e2e';
  const roleVendor = 'role-vendor-e2e';
  const roleCm = 'role-cm-e2e';
  const orgType = 'orgtype-client-e2e';
  const statusActive = 'status-active-e2e';

  db.prepare(`INSERT OR IGNORE INTO role (uuid, role_name) VALUES (?, ?)`).run(roleBuyer, IDENTITY_MASTER_DATA.BUYER_ROLE_NAME);
  db.prepare(`INSERT OR IGNORE INTO role (uuid, role_name) VALUES (?, ?)`).run(roleVendor, IDENTITY_MASTER_DATA.VENDOR_ROLE_NAME);
  db.prepare(`INSERT OR IGNORE INTO role (uuid, role_name) VALUES (?, ?)`).run(roleCm, 'CategoryManager');
  db.prepare(`INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)`).run(orgType, IDENTITY_MASTER_DATA.BUYER_ORG_TYPE);
  db.prepare(`INSERT OR IGNORE INTO master_status (uuid, status) VALUES (?, ?)`).run(statusActive, IDENTITY_MASTER_DATA.BUYER_STATUS);

  const cmUserId = 'cm-user-e2e-1';
  db.prepare(
    `INSERT OR REPLACE INTO organization (uuid, organization_name, org_type_uuid, client_status_uuid, email, contact_person, mode, subscription_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(config.orgId, config.orgName, orgType, statusActive, config.primaryEmail, config.contactName, config.initialMode || null, config.initialSubscriptionMode || null);

  db.prepare(
    `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password, mode, subscription_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)`
  ).run(
    cmUserId,
    'cm@procucev.com',
    'cm@procucev.com',
    'hashed-pass',
    'Category Manager',
    '+919800000001',
    config.orgId,
    roleCm,
    statusActive,
    null,
    null
  );

  const primaryRoleUuid = config.primaryRole === 'vendor' ? roleVendor : roleBuyer;
  db.prepare(
    `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password, mode, subscription_mode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)`
  ).run(
    config.primaryUserId,
    config.primaryEmail,
    config.primaryEmail,
    'hashed-pass',
    config.contactName,
    config.phone || '+919876543210',
    config.orgId,
    primaryRoleUuid,
    statusActive,
    config.initialMode || null,
    config.initialSubscriptionMode || null
  );

  if (config.subAccount) {
    db.prepare(
      `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password, mode, subscription_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)`
    ).run(
      config.subAccount.userId,
      config.subAccount.email,
      config.subAccount.email,
      'hashed-pass',
      config.subAccount.name,
      config.subAccount.phone || '+919876543219',
      config.orgId,
      roleBuyer,
      statusActive,
      config.initialMode || null,
      config.initialSubscriptionMode || null
    );
  }

  if (config.buyerAccountId) {
    const buyerRaw = {
      id: config.buyerAccountId,
      userId: config.primaryUserId,
      organizationId: config.orgId,
      organizationName: config.orgName,
      corporateEmail: config.primaryEmail,
      contactPerson: config.contactName,
      mobileNumber: config.phone || '+919876543210',
      sourcingMode: config.initialSourcingMode || 'mode_1',
      subscriptionPlan: config.initialBuyerPlan || 'version_1',
      mode: config.initialMode || 'Mode 1',
      subscriptionMode: config.initialSubscriptionMode || 'mode_1',
      creditBalance: 5,
      available_credits: 5,
      remainingFreeRFQs: 5,
      totalRFQsCreated: 0,
      totalSpend: 0,
    };
    db.prepare(
      `INSERT OR REPLACE INTO buyer_accounts (id, corporate_email, status, is_active, mode, subscription_mode, raw)
       VALUES (?, ?, 'ACTIVE', 1, ?, ?, ?)`
    ).run(
      config.buyerAccountId,
      config.primaryEmail,
      config.initialMode || 'Mode 1',
      config.initialSubscriptionMode || 'mode_1',
      JSON.stringify(buyerRaw)
    );
  }

  if (config.vendorId) {
    const vendorRaw = {
      id: config.vendorId,
      userId: config.primaryUserId,
      organizationId: config.orgId,
      name: config.orgName,
      email: config.primaryEmail,
      corporateEmail: config.primaryEmail,
      subscriptionPlan: config.initialSellerPlan || 'connect',
      mode: config.initialMode || 'Connect Model',
      subscriptionMode: config.initialSubscriptionMode || 'connect',
      rfqDownloadsUsed: 2,
      bonusRfqCredits: 0,
      freeQuotationCredits: 10,
      freeRfqDownloadCredits: 10,
      credits: 10,
      status: 'APPROVED',
      source: 'PROCUCEV_NETWORK',
    };
    db.prepare(
      `INSERT OR REPLACE INTO vendors (id, email, major_category, status, source, mode, subscription_mode, raw)
       VALUES (?, ?, 'Industrial Valves', 'APPROVED', 'PROCUCEV_NETWORK', ?, ?, ?)`
    ).run(
      config.vendorId,
      config.primaryEmail,
      config.initialMode || 'Connect Model',
      config.initialSubscriptionMode || 'connect',
      JSON.stringify(vendorRaw)
    );
  }

  return { cmUserId };
}

maybeDescribe('End-to-End Offline Payment Mode Activation & Sub-Account Propagation (D1 SQLite 0001..0060)', () => {
  let db;
  let statements;
  let originalEnv;

  beforeEach(() => {
    originalEnv = globalThis.__CF_ENV__;
    db = createD1SqliteDatabase();
    statements = installD1Binding(db, []);
    queryCache.clear();
    storeService.buyerAccounts = [];
    storeService.vendors = [];
  });

  afterEach(() => {
    globalThis.__CF_ENV__ = originalEnv;
    queryCache.clear();
    jest.restoreAllMocks();
    if (db) {
      db.close();
      db = null;
    }
  });

  describe('Upload validation contract (rejects missing/invalid target mode)', () => {
    test('rejects Offline Payments upload for both Buyer and Seller when target mode is missing or invalid', async () => {
      const { cmUserId } = seedIdentityAndAccounts(db, {
        orgId: 'org-val-1',
        orgName: 'Validation Buyer Corp',
        primaryUserId: 'user-val-1',
        primaryEmail: 'valbuyer@example.com',
        contactName: 'Val Buyer',
        primaryRole: 'buyer',
        buyerAccountId: 'buyer-val-1',
        vendorId: 'vendor-val-1',
      });
      const cmToken = authService.generateSessionToken({
        id: cmUserId,
        sub: cmUserId,
        email: 'cm@procucev.com',
        role: 'category_manager',
        name: 'Category Manager',
        orgId: 'org-val-1',
        orgName: 'Validation Buyer Corp',
      });

      const missingBuyerRes = await request(app)
        .post('/api/buyer-accounts/buyer-val-1/request-credit-approval')
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          requestType: 'Offline Payments',
          amount: 49999.99,
          paymentAmount: 49999.99,
          paymentType: 'NEFT / RTGS',
          transactionId: 'TXN-MISS-1',
          approverName: 'Sudheer Sir',
          initiatorName: 'Category Manager',
        });
      expect(missingBuyerRes.status).toBe(400);
      expect(missingBuyerRes.body.success).toBe(false);

      const invalidBuyerRes = await request(app)
        .post('/api/buyer-accounts/buyer-val-1/request-credit-approval')
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          requestType: 'Offline Payments',
          amount: 49999.99,
          paymentAmount: 49999.99,
          paymentType: 'NEFT / RTGS',
          transactionId: 'TXN-BAD-1',
          targetMode: 'Mode 99',
          buyerSourceMode: 'Mode 99',
          approverName: 'Sudheer Sir',
          initiatorName: 'Category Manager',
        });
      expect(invalidBuyerRes.status).toBe(400);

      const missingSellerRes = await request(app)
        .post('/api/vendors/vendor-val-1/request-credit-approval')
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          requestType: 'Offline Payments',
          amount: 855.55,
          paymentAmount: 855.55,
          paymentType: 'UPI',
          transactionId: 'UPI-MISS-1',
          approverName: 'Sudheer Sir',
          initiatorName: 'Category Manager',
        });
      expect(missingSellerRes.status).toBe(400);

      const taskCount = db.prepare('SELECT COUNT(*) AS cnt FROM internal_tasks').get();
      expect(taskCount.cnt).toBe(0);
    });
  });

  const ACCOUNT_SCENARIOS = [
    {
      label: 'Buyer single account (Mode 1 -> Mode 2 -> Mode 3, ₹49,999.99)',
      accountSetup: {
        orgId: 'org-buyer-1',
        orgName: 'Veera solutions pvt ltd',
        primaryUserId: 'user-buyer-1',
        primaryEmail: 'veera@example.com',
        contactName: 'Veera',
        primaryRole: 'buyer',
        buyerAccountId: 'buyer-1',
        initialMode: 'Mode 1',
        initialSubscriptionMode: 'mode_1',
        initialSourcingMode: 'mode_1',
        initialBuyerPlan: 'version_1',
      },
      steps: [
        {
          endpoint: '/api/buyer-accounts/buyer-1/request-credit-approval',
          paymentHistoryEndpoint: '/api/buyer-accounts/buyer-1/payment-history',
          targetMode: 'Mode 2',
          subscriptionMode: 'mode_2',
          amount: 8848.82,
          txnId: 'TXN-STEP-1',
          expectedMode: 'Mode 2',
          expectedSubMode: 'mode_2',
          expectedBuyerPlan: 'version_2',
        },
        {
          endpoint: '/api/buyer-accounts/buyer-1/request-credit-approval',
          paymentHistoryEndpoint: '/api/buyer-accounts/buyer-1/payment-history',
          targetMode: 'Mode 3',
          subscriptionMode: 'mode_3',
          amount: 49999.99,
          txnId: '9381877013',
          expectedMode: 'Mode 3',
          expectedSubMode: 'mode_3',
          expectedBuyerPlan: 'version_3',
        },
      ],
    },
    {
      label: 'Seller / Vendor account (Connect Model -> Select Model, ₹855.55)',
      accountSetup: {
        orgId: 'org-seller-1',
        orgName: 'Apex Valves Pvt Ltd',
        primaryUserId: 'vendor-1',
        primaryEmail: 'apexvalves@example.com',
        contactName: 'Ramesh',
        primaryRole: 'vendor',
        vendorId: 'vendor-1',
        initialMode: 'Connect Model',
        initialSubscriptionMode: 'connect',
        initialSellerPlan: 'connect',
      },
      steps: [
        {
          endpoint: '/api/vendors/vendor-1/request-credit-approval',
          paymentHistoryEndpoint: '/api/vendors/vendor-1/payment-history',
          targetMode: 'Select Model',
          subscriptionMode: 'select',
          amount: 855.55,
          txnId: 'UPI-85555',
          expectedMode: 'Select Model',
          expectedSubMode: 'select',
          expectedSellerPlan: 'select',
        },
      ],
    },
    {
      label: 'Dual / Hybrid account (Buyer + Vendor sharing email/org upgrades to Mode 3)',
      accountSetup: {
        orgId: 'org-dual-1',
        orgName: 'Hybrid Sourcing Corp',
        primaryUserId: 'user-dual-1',
        primaryEmail: 'hybrid@example.com',
        contactName: 'Hybrid Owner',
        primaryRole: 'buyer',
        buyerAccountId: 'buyer-dual-1',
        vendorId: 'vendor-dual-1',
        initialMode: 'Mode 1',
        initialSubscriptionMode: 'mode_1',
        initialSourcingMode: 'mode_1',
        initialBuyerPlan: 'version_1',
        initialSellerPlan: 'connect',
      },
      steps: [
        {
          endpoint: '/api/buyer-accounts/buyer-dual-1/request-credit-approval',
          paymentHistoryEndpoint: '/api/buyer-accounts/buyer-dual-1/payment-history',
          targetMode: 'Mode 3',
          subscriptionMode: 'mode_3',
          amount: 49999.99,
          txnId: 'NEFT-HYBRID-3',
          expectedMode: 'Mode 3',
          expectedSubMode: 'mode_3',
          expectedBuyerPlan: 'version_3',
          expectedSellerPlan: 'select',
        },
      ],
    },
    {
      label: 'Organization parent + child Sub-account propagation (Mode 1 -> Mode 3)',
      accountSetup: {
        orgId: 'org-parent-1',
        orgName: 'Enterprise Group Ltd',
        primaryUserId: 'user-parent-1',
        primaryEmail: 'parent@enterprise.com',
        contactName: 'Parent Admin',
        primaryRole: 'buyer',
        buyerAccountId: 'buyer-parent-1',
        initialMode: 'Mode 1',
        initialSubscriptionMode: 'mode_1',
        initialSourcingMode: 'mode_1',
        initialBuyerPlan: 'version_1',
        subAccount: {
          userId: 'user-sub-1',
          email: 'subbuyer@enterprise.com',
          name: 'Sub Buyer',
        },
      },
      steps: [
        {
          endpoint: '/api/buyer-accounts/buyer-parent-1/request-credit-approval',
          paymentHistoryEndpoint: '/api/buyer-accounts/buyer-parent-1/payment-history',
          targetMode: 'Mode 3',
          subscriptionMode: 'mode_3',
          amount: 49999.99,
          txnId: 'NEFT-ORG-SUB-3',
          expectedMode: 'Mode 3',
          expectedSubMode: 'mode_3',
          expectedBuyerPlan: 'version_3',
        },
      ],
    },
  ];

  test.each(ACCOUNT_SCENARIOS)('%s', async ({ accountSetup, steps }) => {
    const { cmUserId } = seedIdentityAndAccounts(db, accountSetup);
    const cmToken = authService.generateSessionToken({
      id: cmUserId,
      sub: cmUserId,
      email: 'cm@procucev.com',
      role: 'category_manager',
      name: 'Category Manager',
      orgId: accountSetup.orgId,
      orgName: accountSetup.orgName,
    });
    const primaryToken = authService.generateSessionToken({
      id: accountSetup.primaryUserId,
      sub: accountSetup.primaryUserId,
      email: accountSetup.primaryEmail,
      role: accountSetup.primaryRole,
      name: accountSetup.contactName,
      orgId: accountSetup.orgId,
      orgName: accountSetup.orgName,
    });
    const subToken = accountSetup.subAccount
      ? authService.generateSessionToken({
          id: accountSetup.subAccount.userId,
          sub: accountSetup.subAccount.userId,
          email: accountSetup.subAccount.email,
          role: 'buyer',
          name: accountSetup.subAccount.name,
          orgId: accountSetup.orgId,
          orgName: accountSetup.orgName,
        })
      : null;

    for (const step of steps) {
      // 1) Upload / submit offline payment with structured targetMode + subscriptionMode
      const submitRes = await request(app)
        .post(step.endpoint)
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          requestType: 'Offline Payments',
          amount: step.amount,
          paymentAmount: step.amount,
          paymentDate: '2026-12-16',
          paymentType: 'NEFT / RTGS',
          transactionId: step.txnId,
          targetMode: step.targetMode,
          subscriptionMode: step.subscriptionMode,
          ...(accountSetup.primaryRole === 'vendor'
            ? { sellerSourceMode: step.targetMode }
            : { buyerSourceMode: step.targetMode }),
          selectedMode: step.targetMode,
          approverName: 'Sudheer Sir',
          initiatorName: 'Category Manager',
          reason: `Upgrade to ${step.targetMode}`,
        });
      expect(submitRes.status).toBe(201);
      expect(submitRes.body.success).toBe(true);
      const createdTask = submitRes.body.task;
      expect(createdTask).toBeDefined();

      // Verify task row in D1 has flattened structured fields (never nested raw.raw)
      const persistedTaskRow = db.prepare('SELECT * FROM internal_tasks WHERE id = ?').get(createdTask.id);
      const persistedRaw = JSON.parse(persistedTaskRow.raw);
      expect(persistedRaw.raw).toBeUndefined();
      expect(persistedRaw.target_mode).toBe(step.targetMode);
      expect(persistedRaw.subscription_mode).toBe(step.subscriptionMode);
      expect(persistedRaw.require_mode_activation).toBe(true);

      // 2) Approve via HTTP POST /api/approvals/:id/action using valid approval OTP
      const approvalRow = db.prepare('SELECT id FROM approvals ORDER BY created_at DESC LIMIT 1').get();
      expect(approvalRow).toBeDefined();
      await authSessionQueries.saveOtp(
        buildApprovalOtpKey('sudheer_sir'),
        '654321',
        Date.now() + 5 * 60 * 1000
      );

      const approveRes = await request(app)
        .post(`/api/approvals/${approvalRow.id}/action`)
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          action: 'APPROVE',
          approverName: 'Sudheer Sir',
          password: '654321',
          otp: '654321',
          remarks: `Verified ₹${step.amount}`,
        });
      expect(approveRes.status).toBe(200);
      expect(approveRes.body.data.status).toBe('Approved');

      // 3a) Assert Payment / Billing History shows PAID with 2-decimal amount and resolved mode
      const historyRes = await request(app)
        .get(step.paymentHistoryEndpoint)
        .set('Authorization', `Bearer ${cmToken}`);
      expect(historyRes.status).toBe(200);
      const matchingPayment = (historyRes.body.payments || historyRes.body.data || []).find(
        (p) => p.gatewayRef === step.txnId || p.invoiceNo === step.txnId
      );
      expect(matchingPayment).toBeDefined();
      expect(matchingPayment.status).toBe('PAID');
      expect(matchingPayment.amount).toBe(step.amount);
      expect(matchingPayment.description).toContain(step.expectedMode);

      // 3b) Assert BOTH `mode` and `subscription_mode` updated across ALL relevant DB tables
      const orgDbRow = db.prepare('SELECT mode, subscription_mode FROM organization WHERE uuid = ?').get(accountSetup.orgId);
      expect(orgDbRow.mode).toBe(step.expectedMode);
      expect(orgDbRow.subscription_mode).toBe(step.expectedSubMode);

      const userDbRow = db.prepare('SELECT mode, subscription_mode FROM "user" WHERE uuid = ?').get(accountSetup.primaryUserId);
      expect(userDbRow.mode).toBe(step.expectedMode);
      expect(userDbRow.subscription_mode).toBe(step.expectedSubMode);

      if (accountSetup.buyerAccountId) {
        const buyerDbRow = db.prepare('SELECT mode, subscription_mode, raw FROM buyer_accounts WHERE id = ?').get(accountSetup.buyerAccountId);
        expect(buyerDbRow.mode).toBe(step.expectedMode);
        expect(buyerDbRow.subscription_mode).toBe(step.expectedSubMode);
        expect(JSON.parse(buyerDbRow.raw)).toMatchObject({
          mode: step.expectedMode,
          subscriptionMode: step.expectedSubMode,
          subscriptionPlan: step.expectedBuyerPlan,
          offlinePaymentStatus: 'VERIFIED',
          lastPaymentStatus: 'VERIFIED',
        });
      }

      if (accountSetup.vendorId && accountSetup.vendorId === accountSetup.primaryUserId) {
        const vendorDbRow = db.prepare('SELECT mode, subscription_mode, raw FROM vendors WHERE id = ?').get(accountSetup.vendorId);
        expect(vendorDbRow.mode).toBe(step.expectedMode);
        expect(vendorDbRow.subscription_mode).toBe(step.expectedSubMode);
        expect(JSON.parse(vendorDbRow.raw)).toMatchObject({
          mode: step.expectedMode,
          subscriptionMode: step.expectedSubMode,
          subscriptionPlan: step.expectedSellerPlan,
          offlinePaymentStatus: 'VERIFIED',
          lastPaymentStatus: 'VERIFIED',
        });
      } else if (accountSetup.vendorId) {
        // Unlinked vendor sharing only corporate email MUST remain isolated (no email-based overwrite)
        const vendorDbRow = db.prepare('SELECT mode, subscription_mode FROM vendors WHERE id = ?').get(accountSetup.vendorId);
        expect(vendorDbRow.mode).toBe(accountSetup.initialMode);
        expect(vendorDbRow.subscription_mode).toBe(accountSetup.initialSubscriptionMode);
      }

      if (accountSetup.subAccount) {
        const subDbRow = db.prepare('SELECT mode, subscription_mode FROM "user" WHERE uuid = ?').get(accountSetup.subAccount.userId);
        expect(subDbRow.mode).toBe(step.expectedMode);
        expect(subDbRow.subscription_mode).toBe(step.expectedSubMode);
      }

      // 3c) Assert /api/auth/me, profile, and dashboard APIs return updated live mode for primary & sub-account
      const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${primaryToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.mode).toBe(step.expectedMode);
      expect(meRes.body.user.subscriptionMode).toBe(step.expectedSubMode);

      if (accountSetup.primaryRole === 'buyer') {
        const activeBuyerRes = await request(app).get('/api/buyer-accounts/active').set('Authorization', `Bearer ${primaryToken}`);
        expect(activeBuyerRes.status).toBe(200);
        expect(activeBuyerRes.body.data.mode).toBe(step.expectedMode);
        expect(activeBuyerRes.body.data.subscriptionMode).toBe(step.expectedSubMode);
        expect(activeBuyerRes.body.data.subscriptionPlan).toBe(step.expectedBuyerPlan);

        const profileRes = await request(app).get('/api/buyer-profile/me').set('Authorization', `Bearer ${primaryToken}`);
        expect(profileRes.status).toBe(200);
        expect(profileRes.body.data.mode).toBe(step.expectedMode);
        expect(profileRes.body.data.subscriptionMode).toBe(step.expectedSubMode);
      } else {
        const creditsRes = await request(app).get('/api/vendors/rfq-credits').set('Authorization', `Bearer ${primaryToken}`);
        expect(creditsRes.status).toBe(200);
        expect(creditsRes.body.data.mode).toBe(step.expectedMode);
        expect(creditsRes.body.data.subscriptionMode).toBe(step.expectedSubMode);
        expect(creditsRes.body.data.subscriptionPlan).toBe(step.expectedSellerPlan);
      }

      if (subToken) {
        const subMeRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${subToken}`);
        expect(subMeRes.status).toBe(200);
        expect(subMeRes.body.user.mode).toBe(step.expectedMode);
        expect(subMeRes.body.user.subscriptionMode).toBe(step.expectedSubMode);

        const subActiveRes = await request(app).get('/api/buyer-accounts/active').set('Authorization', `Bearer ${subToken}`);
        expect(subActiveRes.status).toBe(200);
        expect(subActiveRes.body.data.mode).toBe(step.expectedMode);
        expect(subActiveRes.body.data.subscriptionMode).toBe(step.expectedSubMode);
        expect(subActiveRes.body.data.subscriptionPlan).toBe(step.expectedBuyerPlan);

        const subProfileRes = await request(app).get('/api/buyer-profile/me').set('Authorization', `Bearer ${subToken}`);
        expect(subProfileRes.status).toBe(200);
        expect(subProfileRes.body.data.mode).toBe(step.expectedMode);
        expect(subProfileRes.body.data.subscriptionMode).toBe(step.expectedSubMode);
      }
    }

    // Verify D1 query plans never perform full-table SCAN on 630k-row vendors table
    // and never emit nested SCANs inside batchD1 UPDATE propagation statements
    const vendorScanStatements = statements.filter((s) =>
      s.plan.some((line) => /\bSCAN\b.*\bvendors\b/i.test(line))
    );
    expect(vendorScanStatements).toEqual([]);
    const propagationUpdates = statements.filter((s) =>
      /^UPDATE\s+(organization|"user"|buyer_accounts|vendors)\s+SET\s+mode\s*=/i.test(s.sql.trim())
    );
    expect(propagationUpdates.length).toBeGreaterThan(0);
    for (const stmt of propagationUpdates) {
      expect(stmt.plan.some((line) => /\bSCAN\b/i.test(line))).toBe(false);
    }
  });

  test('unwraps legacy nested raw.raw offline payment task + justification [Mode 3 • ...] on approval and fails closed on invalid mode-bearing tasks', async () => {
    const { cmUserId } = seedIdentityAndAccounts(db, {
      orgId: 'org-legacy-1',
      orgName: 'Legacy Recovery Ltd',
      primaryUserId: 'user-legacy-1',
      primaryEmail: 'legacy@example.com',
      contactName: 'Legacy User',
      primaryRole: 'buyer',
      buyerAccountId: 'buyer-legacy-1',
      initialMode: 'Mode 1',
      initialSubscriptionMode: 'mode_1',
      initialSourcingMode: 'mode_1',
      initialBuyerPlan: 'version_1',
    });

    // Legacy double-nested raw.raw payload + [Mode 3 • NEFT / RTGS ...] justification
    const legacyTaskId = 'tsk-legacy-rawraw';
    const legacyRaw = {
      taskCategory: 'PAYMENT',
      taskType: 'Offline Payments',
      raw: {
        request_type: 'Offline Payments',
        buyer_source_mode: 'Mode 3',
        payment_amount: 49999.99,
        payment_type: 'NEFT / RTGS',
        transaction_id: '9381877013',
      },
    };
    db.prepare(
      `INSERT INTO internal_tasks (id, task_number, task_category, task_type, title, description, priority, status, approval_status, credit_account_type, credit_account_id, credit_account_name, credit_quantity, related_entity_type, related_entity_id, raw)
       VALUES (?, 'TSK-LEGACY-1', 'PAYMENT', 'Offline Payments', 'Offline Payment Verification: ₹49,999.99', '[Mode 3 • NEFT / RTGS • Txn ID: 9381877013]', 'High', 'Pending Approval', 'PENDING', 'BUYER', 'buyer-legacy-1', 'Legacy Recovery Ltd', 49999.99, 'BUYER', 'buyer-legacy-1', ?)`
    ).run(legacyTaskId, JSON.stringify(legacyRaw));

    await internalTaskQueries.approveCreditTask(legacyTaskId, { id: cmUserId, name: 'Sudheer Sir' }, 'Verified legacy nested task');

    const buyerRow = db.prepare('SELECT mode, subscription_mode, raw FROM buyer_accounts WHERE id = ?').get('buyer-legacy-1');
    expect(buyerRow.mode).toBe('Mode 3');
    expect(buyerRow.subscription_mode).toBe('mode_3');
    expect(JSON.parse(buyerRow.raw).subscriptionPlan).toBe('version_3');

    // Fail-closed test: mode-bearing offline payment with unresolvable target mode must abort WITHOUT inserting PAID ledger row or marking Approved
    const badTaskId = 'tsk-bad-mode-1';
    const badApprId = 'appr-bad-mode-1';
    db.prepare(
      `INSERT INTO internal_tasks (id, task_number, task_category, task_type, title, description, priority, status, approval_status, credit_account_type, credit_account_id, credit_account_name, credit_quantity, related_entity_type, related_entity_id, raw)
       VALUES (?, 'TSK-BAD-1', 'PAYMENT', 'Offline Payments', 'Offline Payment Verification', '[InvalidMode99 • NEFT]', 'High', 'Pending Approval', 'PENDING', 'BUYER', 'buyer-legacy-1', 'Legacy Recovery Ltd', 999.99, 'BUYER', 'buyer-legacy-1', ?)`
    ).run(badTaskId, JSON.stringify({ request_type: 'Offline Payments', target_mode: 'InvalidMode99', require_mode_activation: true }));
    db.prepare(
      `INSERT INTO approvals (id, request_number, module, project, applicant_name, status, details, raw)
       VALUES (?, 'REQ-BAD-1', 'Offline Payments', 'Legacy Recovery Ltd', 'Legacy Recovery Ltd', 'Pending', '[InvalidMode99 • NEFT]', ?)`
    ).run(badApprId, JSON.stringify({ internal_task_id: badTaskId, request_type: 'Offline Payments' }));

    await authSessionQueries.saveOtp(
      buildApprovalOtpKey('sudheer_sir'),
      '112233',
      Date.now() + 5 * 60 * 1000
    );
    await expect(
      approvalQueries.processApprovalAction(
        badApprId,
        { action: 'APPROVE', approverName: 'Sudheer Sir', password: '112233', otp: '112233', remarks: 'Try bad mode' },
        { id: cmUserId, email: 'cm@procucev.com', name: 'Category Manager', role: 'category_manager' }
      )
    ).rejects.toThrow(/could not be resolved/i);

    const badApprRow = db.prepare('SELECT status FROM approvals WHERE id = ?').get(badApprId);
    expect(badApprRow.status).toBe('Pending');
    const badLedgerRow = db
      .prepare('SELECT * FROM buyer_credit_transactions WHERE idempotency_key = ?')
      .get(`task-approval-${badTaskId}`);
    expect(badLedgerRow).toBeUndefined();
  });

  test('resolveCanonicalSubscriptionMode prefers structured fields over justification text', () => {
    const fromStructured = resolveCanonicalSubscriptionMode({
      details: '[Mode 1 • NEFT]',
      raw: { target_mode: 'Mode 3', subscription_mode: 'mode_3' },
    });
    expect(fromStructured).toMatchObject({
      mode: 'Mode 3',
      subscriptionMode: 'mode_3',
      buyerPlan: 'version_3',
      source: 'structured',
    });

    const fromJustification = resolveCanonicalSubscriptionMode({
      details: 'Manual upgrade [Mode 2 • UPI • Txn ID: 123]',
      raw: { request_type: 'Offline Payments' },
    });
    expect(fromJustification).toMatchObject({
      mode: 'Mode 2',
      subscriptionMode: 'mode_2',
      buyerPlan: 'version_2',
      source: 'justification',
    });

    expect(parseCanonicalSubscriptionMode('')).toBeNull();
    expect(crypto.createHash('sha256').update('Mode 3').digest('hex')).toBeTruthy();
  });

  test('applySubscriptionModeToAllAccounts & buildD1SubscriptionPropagationStatements validate inputs and propagate via PostgreSQL tx client', async () => {
    expect(internalTaskQueries.buildD1SubscriptionPropagationStatements({ canonicalModeInfo: null })).toEqual([]);
    await expect(internalTaskQueries.resolveD1SubscriptionPropagationTargets(null, { accountId: 'b-1' })).resolves.toEqual({
      orgIds: ['b-1'],
      userIds: ['b-1'],
      buyerIds: [],
      vendorIds: [],
    });
    await expect(internalTaskQueries.resolveD1SubscriptionPropagationTargets({}, { accountId: '' })).resolves.toEqual({
      orgIds: [],
      userIds: [],
      buyerIds: [],
      vendorIds: [],
    });
    const d1Binding = globalThis.__CF_ENV__.DB;
    // Exercise email -> newly discovered org -> sibling sub-account resolution path
    seedIdentityAndAccounts(db, {
      orgId: 'org-hop-1',
      orgName: 'Hop Org',
      primaryUserId: 'user-hop-parent',
      primaryEmail: 'hop@example.com',
      contactName: 'Hop Parent',
      primaryRole: 'buyer',
      buyerAccountId: 'buyer-hop-1',
      subAccount: { userId: 'user-hop-sub', email: 'hopsub@example.com', name: 'Hop Sub' },
    });
    // Bare email without orgId/userId MUST NOT propagate across independent orgs sharing an email
    const emailOnlyDiscovered = await internalTaskQueries.resolveD1SubscriptionPropagationTargets(d1Binding, {
      accountType: 'BUYER',
      accountId: 'buyer-only-email',
      primaryRaw: { corporateEmail: 'hop@example.com' },
    });
    expect(emailOnlyDiscovered.orgIds).not.toContain('org-hop-1');
    expect(emailOnlyDiscovered.userIds).not.toContain('user-hop-parent');
    expect(emailOnlyDiscovered.buyerIds).not.toContain('buyer-hop-1');

    // Explicit orgId discovers the org, parent user, sibling sub-account, and linked buyer_account
    const discovered = await internalTaskQueries.resolveD1SubscriptionPropagationTargets(d1Binding, {
      accountType: 'BUYER',
      accountId: 'buyer-only-email',
      primaryRaw: { organizationId: 'org-hop-1', corporateEmail: 'hop@example.com' },
    });
    expect(discovered.orgIds).toEqual(expect.arrayContaining(['org-hop-1']));
    expect(discovered.userIds).toEqual(expect.arrayContaining(['user-hop-parent', 'user-hop-sub']));
    expect(discovered.buyerIds).toEqual(expect.arrayContaining(['buyer-hop-1']));
    const explicitStmts = internalTaskQueries.buildD1SubscriptionPropagationStatements({
      canonicalModeInfo: parseCanonicalSubscriptionMode('Mode 2'),
      accountType: 'BUYER',
      accountId: 'b-1',
      idempotencyKey: 'idem-1',
      ledgerTable: 'buyer_credit_transactions',
      orgIds: ['org-1'],
      userIds: ['usr-1'],
      buyerIds: ['b-1', 'b-2'],
      vendorIds: ['v-1'],
    });
    expect(explicitStmts).toHaveLength(4);
    expect(explicitStmts[2].params).not.toContain('b-1');
    expect(explicitStmts[2].params).toContain('b-2');
    await expect(
      internalTaskQueries.applySubscriptionModeToAllAccounts({ client: null, canonicalModeInfo: null })
    ).rejects.toThrow(/without resolved canonical mode/i);
    await expect(
      internalTaskQueries.applySubscriptionModeToAllAccounts({ client: null, canonicalModeInfo: { mode: 'Mode 3' } })
    ).rejects.toThrow(/transaction client/i);
    await expect(
      internalTaskQueries.applySubscriptionModeToAllAccounts({ client: {}, canonicalModeInfo: { mode: 'Mode 3' } })
    ).rejects.toThrow(/transaction client/i);

    const executed = [];
    const pgClient = {
      query: jest.fn(async (sql, params) => {
        executed.push({ sql, params });
        if (sql.includes('FROM buyer_accounts')) {
          return { rows: [{ id: 'buy-pg-1', corporate_email: 'pgbuyer@corp.com', org_id: 'org-pg-1', user_id: 'usr-pg-1' }] };
        }
        if (sql.includes('FROM vendors')) {
          return { rows: [{ id: 'ven-pg-1', email: 'pgvendor@corp.com', org_id: 'org-pg-2', user_id: 'usr-pg-2' }] };
        }
        if (sql.includes('FROM "user"')) {
          return {
            rows: [
              { uuid: 'usr-pg-1', org_uuid: 'org-pg-1', username: 'pgbuyer@corp.com', email: 'pgbuyer@corp.com' },
              { uuid: 'usr-pg-sub', org_uuid: 'org-pg-1', username: 'sub@corp.com', email: 'sub@corp.com' },
            ],
          };
        }
        return { rowCount: 1, rows: [] };
      }),
    };

    const canonical = parseCanonicalSubscriptionMode('Mode 3');
    const propResult = await internalTaskQueries.applySubscriptionModeToAllAccounts({
      client: pgClient,
      canonicalModeInfo: canonical,
      accountType: 'SELLER',
      accountId: 'ven-pg-1',
      extraAccountIds: ['buy-pg-1'],
      primaryRaw: {
        orgId: 'org-pg-extra',
        org_uuid: 'org-pg-1',
        user_id: 'usr-pg-extra',
        buyerEmail: 'extra@corp.com',
      },
    });
    expect(propResult).toMatchObject({
      mode: 'Mode 3',
      subscriptionMode: 'mode_3',
      buyerPlan: 'version_3',
      sellerPlan: 'select',
    });
    expect(executed.some((q) => q.sql.includes('UPDATE organization'))).toBe(true);
    expect(executed.some((q) => q.sql.includes('UPDATE "user"'))).toBe(true);
    expect(executed.some((q) => q.sql.includes('UPDATE buyer_accounts'))).toBe(true);
    expect(executed.some((q) => q.sql.includes('UPDATE vendors'))).toBe(true);

    // Also test PostgreSQL fail-closed path on approveCreditTask when PG pool is active without D1
    globalThis.__CF_ENV__ = undefined;
    const origHasStorage = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const badPgTask = {
      id: 'tsk-pg-bad-mode',
      task_number: 'TSK-PG-BAD',
      task_type: 'Offline Payments',
      credit_account_type: 'BUYER',
      credit_account_id: 'buy-pg-1',
      status: 'Pending Approval',
      approval_status: 'PENDING',
      details: '[UnknownMode77 • NEFT]',
      raw: JSON.stringify({ request_type: 'Offline Payments', target_mode: 'UnknownMode77' }),
    };
    jest.spyOn(pool, 'query').mockResolvedValue({ rows: [badPgTask] });
    await expect(
      internalTaskQueries.approveCreditTask('tsk-pg-bad-mode', { id: 'adm-1', name: 'Sudheer Sir' })
    ).rejects.toThrow(/could not be resolved/i);
    origHasStorage.mockRestore();
  });

  test('reverts offline payment approval without internal_task_id when syncLinkedTasksForApproval fails, and falls back in GET /api/auth/me', async () => {
    const { cmUserId } = seedIdentityAndAccounts(db, {
      orgId: 'org-sync-1',
      orgName: 'Sync Fallback Corp',
      primaryUserId: 'user-sync-1',
      primaryEmail: 'syncbuyer@example.com',
      contactName: 'Sync Buyer',
      primaryRole: 'buyer',
      buyerAccountId: 'buyer-sync-1',
      initialMode: 'Mode 2',
      initialSubscriptionMode: 'mode_2',
      initialSourcingMode: 'mode_2',
      initialBuyerPlan: 'version_2',
    });
    // Clear user & org mode columns to exercise GET /api/auth/me live buyer_accounts fallback
    db.prepare('UPDATE "user" SET mode = NULL, subscription_mode = NULL WHERE uuid = ?').run('user-sync-1');
    db.prepare('UPDATE organization SET mode = NULL, subscription_mode = NULL WHERE uuid = ?').run('org-sync-1');

    const buyerToken = authService.generateSessionToken({
      id: 'user-sync-1',
      sub: 'user-sync-1',
      email: 'syncbuyer@example.com',
      role: 'buyer',
      name: 'Sync Buyer',
      orgId: 'org-sync-1',
      orgName: 'Sync Fallback Corp',
    });
    const meRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${buyerToken}`);
    expect(meRes.status).toBe(200);
    expect(meRes.body.user.mode).toBe('Mode 2');
    expect(meRes.body.user.subscriptionMode).toBe('mode_2');

    // Offline approval without internal_task_id triggers syncLinkedTasksForApproval fail-closed revert
    const orphanApprId = 'appr-orphan-off-1';
    db.prepare(
      `INSERT INTO approvals (id, request_number, module, project, applicant_name, status, details, raw)
       VALUES (?, 'REQ-ORPHAN-1', 'Offline Payments', 'Sync Fallback Corp', 'Sync Fallback Corp', 'Pending', '[Mode 3 • NEFT]', ?)`
    ).run(orphanApprId, JSON.stringify({ request_type: 'Offline Payments' }));
    jest.spyOn(internalTaskQueries, 'syncLinkedTasksForApproval').mockRejectedValueOnce(new Error('Forced sync failure'));
    await authSessionQueries.saveOtp(
      buildApprovalOtpKey('sudheer_sir'),
      '778899',
      Date.now() + 5 * 60 * 1000
    );
    await expect(
      approvalQueries.processApprovalAction(
        orphanApprId,
        { action: 'APPROVE', approverName: 'Sudheer Sir', password: '778899', otp: '778899', remarks: 'Test orphan revert' },
        { id: cmUserId, email: 'cm@procucev.com', name: 'Category Manager', role: 'category_manager' }
      )
    ).rejects.toThrow(/Forced sync failure|temporarily unavailable/i);
    const orphanRow = db.prepare('SELECT status FROM approvals WHERE id = ?').get(orphanApprId);
    expect(orphanRow.status).toBe('Pending');
  });

  test('covers Mode 3 seller activation, Cash offline payments, no-vendor credits fallback, authController live fallbacks, and completed task branches', async () => {
    const { cmUserId } = seedIdentityAndAccounts(db, {
      orgId: 'org-cov-1',
      orgName: 'Coverage Seller Corp',
      primaryUserId: 'user-cov-seller-1',
      primaryEmail: 'covseller@example.com',
      contactName: 'Cov Seller',
      primaryRole: 'vendor',
      vendorId: 'vnd-cov-1',
      initialMode: 'Mode 1',
      initialSubscriptionMode: 'mode_1',
      initialSellerPlan: 'connect',
    });

    const primaryToken = authService.generateSessionToken({
      id: 'user-cov-seller-1',
      sub: 'user-cov-seller-1',
      email: 'covseller@example.com',
      role: 'vendor',
      name: 'Cov Seller',
      orgId: 'org-cov-1',
    });
    const cmToken = authService.generateSessionToken({
      id: cmUserId,
      sub: cmUserId,
      email: 'cm@procucev.com',
      role: 'category_manager',
      name: 'Category Manager',
    });

    // 1. Submit Seller Cash Offline Payment with Mode 3 (exercises Cash ref branch + Mode 3 seller branch in D1)
    const uploadRes = await request(app)
      .post('/api/vendors/vnd-cov-1/request-credit-approval')
      .set('Authorization', `Bearer ${cmToken}`)
      .send({
        requestType: 'Offline Payments',
        paymentDate: '2026-12-17',
        paymentType: 'Cash',
        paymentAmount: 49999.99,
        sellerSourceMode: 'Mode 3',
        initiatedBy: 'Other',
        approverId: 'sudheer_sir',
        approverName: 'Sudheer Sir',
        initiatedByOtherName: 'Category Manager',
      });
    expect(uploadRes.status).toBe(201);
    const taskId = uploadRes.body.task?.id;
    const approvalRow = db.prepare('SELECT id FROM approvals ORDER BY created_at DESC LIMIT 1').get();
    expect(approvalRow).toBeDefined();

    await authSessionQueries.saveOtp(
      buildApprovalOtpKey('sudheer_sir'),
      '334455',
      Date.now() + 5 * 60 * 1000
    );
    const apprRes = await request(app)
      .post(`/api/approvals/${approvalRow.id}/action`)
      .set('Authorization', `Bearer ${cmToken}`)
      .send({
        action: 'APPROVE',
        approverName: 'Sudheer Sir',
        password: '334455',
        otp: '334455',
        remarks: 'Mode 3 Cash verified',
      });
    expect(apprRes.status).toBe(200);
    const vRow = db.prepare('SELECT mode, subscription_mode, raw FROM vendors WHERE id = ?').get('vnd-cov-1');
    expect(vRow.mode).toBe('Mode 3');
    expect(vRow.subscription_mode).toBe('mode_3');
    expect(JSON.parse(vRow.raw).subscriptionPlan).toBe('select');
    expect(taskId).toBeTruthy();

    // 2. Direct vendorDossierExtensions controller call bypassing schema check to cover defense-in-depth 400
    const validationSchemas = require('../src/config/validationSchemas');
    const valSpy = jest.spyOn(validationSchemas, 'validatePayload').mockReturnValueOnce({
      isValid: true,
      sanitizedData: { requestType: 'Offline Payments', paymentAmount: 100 },
    });
    const vendorDossierExtensions = require('../src/controllers/vendorDossierExtensions');
    const mockReq = {
      params: { id: 'vnd-cov-1' },
      user: { id: cmUserId, uuid: cmUserId, email: 'cm@procucev.com', name: 'Category Manager', role: 'category_manager' },
      body: { requestType: 'Offline Payments' },
    };
    const mockRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await vendorDossierExtensions.requestCreditApproval(mockReq, mockRes, jest.fn());
    expect(mockRes.status).toHaveBeenCalledWith(400);
    valSpy.mockRestore();

    // 3. vendorController.getVendorRfqCredits when !vendor & liveIdentityMode present (and non-existent vendor id lookup)
    db.prepare(
      `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password, mode, subscription_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)`
    ).run('user-novendor-1', 'novendor@example.com', 'novendor@example.com', 'h', 'No Vendor', '+919800000099', 'org-cov-1', 'role-vendor-e2e', 'status-active-e2e', 'Mode 2', 'mode_2');
    const noVendorToken = authService.generateSessionToken({
      id: 'user-novendor-1',
      sub: 'user-novendor-1',
      email: 'novendor@example.com',
      role: 'vendor',
      name: 'No Vendor',
    });
    const ensureSpy = jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValueOnce(null);
    const noVRes = await request(app).get('/api/vendors/me/rfq-credits').set('Authorization', `Bearer ${noVendorToken}`);
    expect(noVRes.status).toBe(200);
    expect(noVRes.body.data.mode).toBe('Mode 2');
    expect(noVRes.body.data.subscriptionMode).toBe('mode_2');
    expect(noVRes.body.data.isSubscribed).toBe(true);
    ensureSpy.mockRestore();

    // Non-existent vendor id fallback to storeService.getVendorById
    const fallbackStoreSpy = jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
    const byIdRes = await request(app).get('/api/vendors/vnd-cov-1/rfq-credits').set('Authorization', `Bearer ${primaryToken}`);
    expect(byIdRes.status).toBe(200);
    fallbackStoreSpy.mockRestore();

    // 4. authController GET /api/auth/me fallbacks (buyer sourcingMode & vendor subscriptionPlan)
    const fallbackBuyerRes = jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
      id: 'buy-fb-1',
      mode: null,
      subscriptionMode: null,
      sourcingMode: 'mode_2',
      subscriptionPlan: null,
    });
    db.prepare(
      `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password, mode, subscription_mode)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, NULL, NULL)`
    ).run('user-me-buyer-fb', 'mefb@example.com', 'mefb@example.com', 'h', 'Me FB', '+919800000098', 'org-cov-no-mode', 'role-buyer-e2e', 'status-active-e2e');
    const meBuyerToken = authService.generateSessionToken({
      id: 'user-me-buyer-fb',
      sub: 'user-me-buyer-fb',
      email: 'mefb@example.com',
      role: 'buyer',
      name: 'Me FB',
    });
    const meBuyerRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${meBuyerToken}`);
    expect(meBuyerRes.status).toBe(200);
    expect(meBuyerRes.body.user.subscriptionMode).toBe('mode_2');
    fallbackBuyerRes.mockRestore();

    const fallbackVendorRes = jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
      id: 'vnd-cov-1',
      mode: null,
      subscriptionMode: null,
      subscriptionPlan: 'select',
    });
    const meVendorRes = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${primaryToken}`);
    expect(meVendorRes.status).toBe(200);
    expect(meVendorRes.body.user.subscriptionMode).toBe('mode_3');
    fallbackVendorRes.mockRestore();

    // 5. Completed internal task creation branches & PG applySubscriptionModeToAllAccounts coverage
    const completedTask = await internalTaskQueries.createInternalTask(
      {
        taskCategory: 'PAYMENT',
        taskType: 'Offline Payments',
        priority: 'Medium',
        title: 'Already completed offline task',
        status: 'Completed',
        approvalStatus: 'APPROVED',
        raw: { target_mode: 'Mode 2' },
      },
      { id: cmUserId, name: 'Category Manager' }
    );
    expect(completedTask.status).toBe('Completed');

    // Mode-less Offline Payment in D1 hits fallback no-plan branch safely
    const noModeTask = await internalTaskQueries.createInternalTask(
      {
        taskCategory: 'PAYMENT',
        taskType: 'Offline Payments',
        priority: 'Medium',
        title: 'Legacy offline payment without mode',
        creditAccountType: 'SELLER',
        creditAccountId: 'vnd-cov-1',
        creditQuantity: 500,
        status: 'Pending Approval',
        approvalStatus: 'PENDING',
        raw: { request_type: 'Offline Payments', payment_amount: 500 },
      },
      { id: cmUserId, name: 'Category Manager' }
    );
    const approvedNoMode = await internalTaskQueries.approveCreditTask(noModeTask.id, { id: cmUserId, name: 'Sudheer Sir' }, 'Legacy');
    expect(approvedNoMode.approval_status).toBe('APPROVED');

    // Completed internal task creation with explicit completion metadata & idempotent approvalData
    const completedWithMeta = await internalTaskQueries.createInternalTask(
      {
        taskCategory: 'PAYMENT',
        taskType: 'Offline Payments',
        priority: 'Low',
        title: 'Pre-completed task with explicit completion metadata',
        status: 'Closed',
        completedAt: '2026-12-17T01:00:00Z',
        completedByUserId: cmUserId,
        completedByName: 'CM Meta',
        completionRemarks: 'Done already',
        creditQuantity: 0,
        notes: 'Note',
      },
      { id: cmUserId, name: 'CM Meta' }
    );
    expect(completedWithMeta.status).toBe('Closed');
    expect(completedWithMeta.completed_by_name).toBe('CM Meta');

    // Exercises SELLER primary self-exclusion on resolveD1SubscriptionPropagationTargets & buildD1SubscriptionPropagationStatements
    const sellerTargets = await internalTaskQueries.resolveD1SubscriptionPropagationTargets(globalThis.__CF_ENV__.DB, {
      accountType: 'SELLER',
      accountId: 'vnd-cov-1',
      primaryRaw: { org_uuid: 'org-cov-1', user_id: 'user-cov-seller-1', buyerEmail: 'covseller@example.com' },
    });
    expect(sellerTargets.vendorIds).not.toContain('vnd-cov-1');
    const sellerStmts = internalTaskQueries.buildD1SubscriptionPropagationStatements({
      canonicalModeInfo: parseCanonicalSubscriptionMode('Mode 3'),
      accountType: 'SELLER',
      accountId: 'vnd-cov-1',
      idempotencyKey: 'idem-seller-1',
      ledgerTable: 'vendor_credit_transactions',
      orgIds: ['org-cov-1'],
      userIds: ['user-cov-seller-1'],
      buyerIds: ['b-link-1'],
      vendorIds: ['vnd-cov-1', 'vnd-link-2'],
    });
    expect(sellerStmts).toHaveLength(4);
    expect(sellerStmts[3].params).not.toContain('vnd-cov-1');
    expect(sellerStmts[3].params).toContain('vnd-link-2');

    // Verify D1 pre-resolution rejection fails closed before ledger commit and logs structured error
    const failTask = await internalTaskQueries.createInternalTask(
      {
        taskCategory: 'PAYMENT',
        taskType: 'Offline Payments',
        priority: 'High',
        title: 'Fail pre-resolution task',
        status: 'Pending Approval',
        approvalStatus: 'PENDING',
        creditAccountType: 'BUYER',
        creditAccountId: 'buyer-cov-missing',
        raw: { request_type: 'Offline Payments', target_mode: 'Mode 3' },
      },
      { id: cmUserId, name: 'Category Manager' }
    );
    const prevEnvBinding = globalThis.__CF_ENV__;
    const failingPrepDb = {
      prepare: jest.fn((sql) => {
        if (String(sql).includes('FROM buyer_accounts WHERE id =')) {
          throw new Error('D1 read pre-resolution failed');
        }
        return prevEnvBinding.DB.prepare(sql);
      }),
      batch: jest.fn(),
    };
    globalThis.__CF_ENV__ = { DB: failingPrepDb };
    await expect(
      internalTaskQueries.approveCreditTask(failTask.id, { id: cmUserId, name: 'Sudheer Sir' }, 'Should fail cleanly')
    ).rejects.toThrow(/D1 read pre-resolution failed/);
    expect(failingPrepDb.batch).not.toHaveBeenCalled();
    globalThis.__CF_ENV__ = prevEnvBinding;

    // Cover seedQueries null/empty branches & #683 approval_previous_balance / approval_updated_balance branches
    db.prepare(`INSERT OR REPLACE INTO vendors (id, email, status, raw) VALUES ('vnd-empty-seed', '   ', 'PENDING', '{}')`).run();
    const emptySeedTargets = await internalTaskQueries.resolveD1SubscriptionPropagationTargets(globalThis.__CF_ENV__.DB, {
      accountType: 'SELLER',
      accountId: 'vnd-empty-seed',
      primaryRaw: { corporateEmail: '   ', orgId: 'org-cov-1' },
    });
    expect(emptySeedTargets.orgIds).toEqual(expect.arrayContaining(['vnd-empty-seed', 'org-cov-1']));

    const taskWithBalMeta = await internalTaskQueries.createInternalTask(
      {
        taskCategory: 'PAYMENT',
        taskType: 'Offline Payments',
        priority: 'Medium',
        title: 'Task carrying approval balance snapshot',
        creditAccountType: 'BUYER',
        creditAccountId: 'buyer-cov-missing',
        raw: { approval_previous_balance: 12, approval_updated_balance: 18 },
      },
      { id: cmUserId, name: 'Category Manager' }
    );
    expect(taskWithBalMeta.approval_previous_balance).toBe(12);
    expect(taskWithBalMeta.approval_updated_balance).toBe(18);
    const hydratedBalMeta = await internalTaskQueries.getInternalTaskById(taskWithBalMeta.id);
    expect(hydratedBalMeta.approval_previous_balance).toBe(12);
    expect(hydratedBalMeta.approval_updated_balance).toBe(18);

    // Non-string & empty search filters hit defensive branches cleanly
    const sumRes = await internalTaskQueries.getInternalTaskSummary();
    expect(sumRes.total).toBeGreaterThanOrEqual(1);
    const sumAllRes = await internalTaskQueries.getInternalTaskSummary({ assignedTo: 'all', taskCategory: 'all' });
    expect(sumAllRes.total).toBeGreaterThanOrEqual(1);
    const listRes = await internalTaskQueries.getInternalTasks({
      taskCategory: 'all',
      status: 'all',
      priority: 'all',
      assignedTo: 'all',
      createdBy: 'all',
      dueFrom: '2026-01-01',
      dueTo: '2026-12-31',
    });
    expect(Array.isArray(listRes.rows)).toBe(true);

    // Direct PG applySubscriptionModeToAllAccounts call with primaryRaw orgId/org_uuid/user_id/email variants
    const mockPgClient = {
      query: jest.fn(async (sql) => {
        if (sql.includes('FROM buyer_accounts')) return { rows: [{ id: 'b-pg-1', corporate_email: 'bpg@example.com', org_id: 'org-pg-1', user_id: 'u-pg-1' }] };
        if (sql.includes('FROM vendors')) return { rows: [{ id: 'v-pg-1', email: 'vpg@example.com', org_id: 'org-pg-1', user_id: 'u-pg-2' }] };
        if (sql.includes('FROM "user"')) return { rows: [{ uuid: 'u-pg-child', org_uuid: 'org-pg-1', username: 'childpg@example.com', email: 'childpg@example.com' }] };
        return { rows: [] };
      }),
    };
    const pgProp = await internalTaskQueries.applySubscriptionModeToAllAccounts({
      client: mockPgClient,
      accountType: 'SELLER',
      accountId: 'v-pg-1',
      canonicalModeInfo: parseCanonicalSubscriptionMode('Mode 2'),
      primaryRaw: { orgId: 'org-pg-1', org_uuid: 'org-pg-1', user_id: 'u-pg-1', email: 'primarypg@example.com' },
    });
    expect(pgProp.subscriptionMode).toBe('mode_2');
    expect(pgProp.propagatedUserCount).toBeGreaterThanOrEqual(2);

    // Bounded D1 UNION statement parameter split: >80 targets split into multiple <=80-param D1 queries
    const bulkOrgId = 'org-bulk-union-1';
    db.prepare(
      `INSERT OR REPLACE INTO organization (uuid, organization_name, org_type_uuid, client_status_uuid, email, contact_person)
       VALUES (?, 'Bulk Union Org', 'orgtype-client-e2e', 'status-active-e2e', 'bulkorg@corp.test', 'Bulk Lead')`
    ).run(bulkOrgId);
    for (let i = 0; i < 45; i += 1) {
      db.prepare(
        `INSERT OR REPLACE INTO "user" (uuid, username, email, password, full_name, phone, org_uuid, role_uuid, client_status_uuid, is_active, is_approved, reset_password)
         VALUES (?, ?, ?, 'hashed-pass', ?, ?, ?, 'role-buyer-e2e', 'status-active-e2e', 1, 1, 0)`
      ).run(`usr-bulk-${i}`, `bulk${i}@corp.test`, `bulk${i}@corp.test`, `Bulk User ${i}`, `+91980000${String(i).padStart(4, '0')}`, bulkOrgId);
    }
    const recordedParamsCounts = [];
    const origPrepare = globalThis.__CF_ENV__.DB.prepare.bind(globalThis.__CF_ENV__.DB);
    const instrumentedDb = {
      prepare: (sql) => {
        const stmt = origPrepare(sql);
        return {
          bind: (...args) => {
            recordedParamsCounts.push(args.length);
            return stmt.bind(...args);
          },
          all: () => stmt.all(),
          run: () => stmt.run(),
          first: (col) => stmt.first(col),
        };
      },
      batch: (stmts) => globalThis.__CF_ENV__.DB.batch(stmts),
    };
    const bulkTargets = await internalTaskQueries.resolveD1SubscriptionPropagationTargets(instrumentedDb, {
      accountType: 'BUYER',
      accountId: 'buyer-bulk-1',
      primaryRaw: { organizationId: bulkOrgId },
    });
    expect(bulkTargets.userIds.length).toBeGreaterThanOrEqual(45);
    expect(Math.max(...recordedParamsCounts)).toBeLessThanOrEqual(80);
  });
});
