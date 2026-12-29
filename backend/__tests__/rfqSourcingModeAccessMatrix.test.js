const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const storeService = require('../src/services/storeService');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const buyerRfqCreationQueries = require('../src/db/buyerRfqCreationQueries');
const {
  SUBSCRIPTION_MODE_ENTITLEMENTS,
  getEntitledRfqCreationModes,
  resolveBuyerSourcingMode,
  getActiveTrialModes,
  isTrialActive,
  resolveActivePaidBuyerPlan,
  hasExplicitUnlimitedRfqAccess,
} = require('../src/config/constants');
const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');

let hasNodeSqlite = true;
try {
  require('node:sqlite');
} catch {
  hasNodeSqlite = false;
}

const A_FUTURE_DATE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
const COMPLETE_LINE_ITEM = {
  itemName: 'Centrifugal pump bearing',
  technicalSpecs: 'Deep groove ball bearing, 6205 2RS',
  quantity: 2,
  unit: 'Nos',
  majorCategory: 'Engineering Spares - Mechanical',
  minorCategory: 'Bearings & Accessories',
};

function authHeaderFor(email, extra = {}) {
  const token = authService.generateSessionToken({
    id: `usr-${email}`,
    sub: `usr-${email}`,
    email,
    role: 'buyer',
    name: 'Buyer User',
    orgName: 'Buyer Org',
    ...extra,
  });
  return { Authorization: `Bearer ${token}` };
}

function rfqPayload(overrides = {}) {
  return {
    title: 'Matrix Entitlement RFQ',
    category: 'Engineering Spares - Mechanical',
    budget: 25000,
    targetDeliveryDate: A_FUTURE_DATE,
    deliveryLocation: 'Hyderabad, Telangana',
    deliveryPincode: '500051',
    sourcingMode: 'mode_0',
    extractedEntities: [{ ...COMPLETE_LINE_ITEM }],
    ...overrides,
  };
}

describe('RFQ Sourcing Mode Access & UPGRADE Gating Matrix (Backend)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.__CF_ENV__;
  });

  describe('Shared helper separation: display vs creation access', () => {
    test('SUBSCRIPTION_MODE_ENTITLEMENTS.free_trial remains ["mode_0"] and resolveBuyerSourcingMode keeps plain free_trial on mode_0', () => {
      expect(SUBSCRIPTION_MODE_ENTITLEMENTS.free_trial).toEqual(['mode_0']);
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 })).toBe('mode_0');
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5, sourcingMode: 'mode_2' })).toBe('mode_0');
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_1', subscriptionStatus: 'expired', remainingFreeRFQs: 5 })).toBe('mode_0');
    });

    test('getEntitledRfqCreationModes enforces the full matrix across free credits, trials, paid plans, and expired plans', () => {
      const future = new Date(Date.now() + 5 * 86_400_000).toISOString();
      const past = new Date(Date.now() - 86_400_000).toISOString();

      // 1. free_trial + remainingFreeRFQs > 0
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 })).toEqual([
        'mode_0', 'mode_1', 'mode_2', 'mode_3',
      ]);
      // 2. free_trial + remainingFreeRFQs = 0
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 })).toEqual([
        'mode_0',
      ]);
      // 3. free_trial + 0 credits + active Mode 2 trial
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 0,
        trialActive: true,
        trialMode: 'mode_2',
        trialEndDate: future,
      })).toEqual(['mode_0', 'mode_2']);
      // 4. Paid version_1 with leftover remainingFreeRFQs = 5 (no trial) -> strictly mode_0, mode_1
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
      })).toEqual(['mode_0', 'mode_1']);
      // 5. Paid version_1 + active Mode 2 trial -> mode_0, mode_1, mode_2
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 0,
        trialActive: 1,
        trialMode: 'mode_2',
        trialEndDate: future,
      })).toEqual(['mode_0', 'mode_1', 'mode_2']);
      // 6. Paid version_1 + expired or revoked Mode 2 trial -> reverts to mode_0, mode_1
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
        trialActive: 1,
        trialMode: 'mode_2',
        trialEndDate: past,
      })).toEqual(['mode_0', 'mode_1']);
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
        trialActive: 0,
        trialMode: 'mode_2',
        trialEndDate: future,
      })).toEqual(['mode_0', 'mode_1']);
      // 7. Expired paid plan behaves as unpaid/free_trial for creation credits
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
        remainingFreeRFQs: 5,
      })).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
      expect(getEntitledRfqCreationModes({
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
        remainingFreeRFQs: 0,
      })).toEqual(['mode_0']);
      expect(getEntitledRfqCreationModes(null)).toEqual(['mode_0']);
      expect(getEntitledRfqCreationModes({ unlimitedRfqAccess: true })).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'unlimited', subscriptionStatus: 'active' })).toEqual(['mode_0', 'mode_1', 'mode_2', 'mode_3']);
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'free_trial', remainingFreeRFQs: null })).toEqual(['mode_0']);
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 'invalid' })).toEqual(['mode_0']);
      expect(getEntitledRfqCreationModes({ subscriptionPlan: 'version_1', subscriptionExpiry: past })).toEqual(['mode_0']);
      expect(hasExplicitUnlimitedRfqAccess({ unlimitedRfqAccess: true })).toBe(true);
      expect(hasExplicitUnlimitedRfqAccess({ subscriptionPlan: 'unlimited', subscriptionStatus: 'active' })).toBe(true);
      expect(resolveActivePaidBuyerPlan({
        subscriptions: [
          null,
          { plan: 'version_3', status: 'expired' },
          { plan: 'version_2', expiresAt: past },
          { plan: 'version_2', status: 'active' },
          { plan: 'version_1', status: 'active' },
          { plan: 'version_3', status: 'active', expiresAt: future },
          { plan: 'unlimited', status: 'active' },
        ],
      })).toBe('unlimited');
      expect(resolveActivePaidBuyerPlan({ subscriptions: [{ plan: 'version_3', status: 'active' }] })).toBe('version_3');
      expect(resolveActivePaidBuyerPlan({ subscriptions: [{ plan: 'version_2', status: 'active' }] })).toBe('version_2');
      expect(resolveActivePaidBuyerPlan({ subscriptions: [{ plan: 'version_1', status: 'active' }] })).toBe('version_1');
      expect(resolveActivePaidBuyerPlan({ subscriptions: [{ plan: 'free_trial', status: 'active' }] })).toBeNull();
      expect(getActiveTrialModes({ trialActive: 'true', trialModes: ['mode_1', 'mode_3'], trialEndDate: future })).toEqual(['mode_1', 'mode_3']);
      expect(isTrialActive({ trialActive: '1', trialMode: 'mode_2', trialEndDate: future }, 'mode_2')).toBe(true);
    });
  });

  describe('POST /api/rfqs HTTP enforcement across matrix cases 1-7', () => {
    async function seedBuyer(email, overrides = {}) {
      const created = await request(app)
        .post('/api/buyer-accounts')
        .set(authHeaderFor(email))
        .send({
          organizationName: `Org ${email}`,
          corporateEmail: email,
        });
      expect(created.statusCode).toBe(201);
      if (Object.keys(overrides).length > 0) {
        storeService.updateBuyerAccount(created.body.data.id, overrides);
      }
      return storeService.getBuyerAccountByEmail(email);
    }

    test('Matrix 1: free_trial with 5 credits allows Mode 0..3, Mode 2 deducts 1 credit (5->4) and keeps subscriptionPlan=free_trial', async () => {
      const email = 'matrix-case-1@example.com';
      await seedBuyer(email, { subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 });

      const m0 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_0' }));
      expect(m0.statusCode).toBe(201);
      expect(m0.body.remainingFreeRFQs).toBe(5);

      const m2 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_2' }));
      expect(m2.statusCode).toBe(201);
      expect(m2.body.remainingFreeRFQs).toBe(4);
      expect(m2.body.consumedFreeTrial).toBe(true);

      const updated = await storeService.getBuyerAccountByEmail(email);
      expect(updated.subscriptionPlan).toBe('free_trial');
      expect(updated.remainingFreeRFQs).toBe(4);
      expect(resolveBuyerSourcingMode(updated, updated.sourcingMode)).toBe('mode_0');
    });

    test('Matrix 2: free_trial with 0 credits allows Mode 0 and rejects Mode 1, 2, 3 with HTTP 403', async () => {
      const email = 'matrix-case-2@example.com';
      await seedBuyer(email, { subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 });

      const m0 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_0' }));
      expect(m0.statusCode).toBe(201);

      for (const mode of ['mode_1', 'mode_2', 'mode_3']) {
        const res = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: mode }));
        expect(res.statusCode).toBe(403);
        expect(res.body.success).toBe(false);
      }
    });

    test('Matrix 3: free_trial with 5 credits + active Mode 2 trial deducts 0 for Mode 2 and 1 for Mode 1 (5->4)', async () => {
      const email = 'matrix-case-3@example.com';
      const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
      await seedBuyer(email, {
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        trialActive: true,
        trialMode: 'mode_2',
        trialEndDate: future,
      });

      const m2 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_2' }));
      expect(m2.statusCode).toBe(201);
      expect(m2.body.remainingFreeRFQs).toBe(5);
      expect(m2.body.consumedFreeTrial).toBe(false);

      const m1 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_1' }));
      expect(m1.statusCode).toBe(201);
      expect(m1.body.remainingFreeRFQs).toBe(4);
      expect(m1.body.consumedFreeTrial).toBe(true);
    });

    test('Matrix 4: free_trial with 0 credits + active Mode 2 trial allows Mode 0 & Mode 2 (0 deducted) and rejects Mode 1 & Mode 3 with 403', async () => {
      const email = 'matrix-case-4@example.com';
      const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
      await seedBuyer(email, {
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 0,
        trialActive: true,
        trialMode: 'mode_2',
        trialEndDate: future,
      });

      const m0 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_0' }));
      expect(m0.statusCode).toBe(201);
      expect(m0.body.remainingFreeRFQs).toBe(0);

      const m2 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_2' }));
      expect(m2.statusCode).toBe(201);
      expect(m2.body.remainingFreeRFQs).toBe(0);

      for (const blocked of ['mode_1', 'mode_3']) {
        const res = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: blocked }));
        expect(res.statusCode).toBe(403);
      }
    });

    test('Matrix 5: paid version_1 with leftover remainingFreeRFQs = 5 allows Mode 0 & 1 (0 deducted) and rejects Mode 2 & 3 with 403', async () => {
      const email = 'matrix-case-5@example.com';
      await seedBuyer(email, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        remainingFreeRFQs: 5,
      });

      const m0 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_0' }));
      expect(m0.statusCode).toBe(201);
      expect(m0.body.remainingFreeRFQs).toBe(5);

      const m1 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_1' }));
      expect(m1.statusCode).toBe(201);
      expect(m1.body.remainingFreeRFQs).toBe(5);

      for (const blocked of ['mode_2', 'mode_3']) {
        const res = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: blocked }));
        expect(res.statusCode).toBe(403);
        expect(res.body.error).toContain('does not include');
      }
    });

    test('Matrix 6: paid version_1 + active Mode 2 trial allows Mode 0, 1, 2 (0 deducted), rejects Mode 3, and reverts Mode 2 to 403 after expiry or revocation', async () => {
      const email = 'matrix-case-6@example.com';
      const future = new Date(Date.now() + 7 * 86_400_000).toISOString();
      const buyer = await seedBuyer(email, {
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        remainingFreeRFQs: 5,
        trialActive: true,
        trialMode: 'mode_2',
        trialEndDate: future,
      });

      for (const allowed of ['mode_0', 'mode_1', 'mode_2']) {
        const res = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: allowed }));
        expect(res.statusCode).toBe(201);
        expect(res.body.remainingFreeRFQs).toBe(5);
      }

      const m3 = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_3' }));
      expect(m3.statusCode).toBe(403);

      // Expire trialEndDate -> Mode 2 reverts to 403
      storeService.updateBuyerAccount(buyer.id, { trialEndDate: new Date(Date.now() - 60_000).toISOString() });
      const m2Expired = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_2' }));
      expect(m2Expired.statusCode).toBe(403);

      // Restore future trialEndDate but revoke via trialActive = 0 -> Mode 2 still 403
      storeService.updateBuyerAccount(buyer.id, { trialEndDate: future, trialActive: 0 });
      const m2Revoked = await request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ sourcingMode: 'mode_2' }));
      expect(m2Revoked.statusCode).toBe(403);
    });

    test('Matrix 7: concurrency with remainingFreeRFQs = 1 allows one Mode 2 RFQ and rejects the second without going negative', async () => {
      const email = 'matrix-case-7@example.com';
      await seedBuyer(email, { subscriptionPlan: 'free_trial', remainingFreeRFQs: 1 });

      const [r1, r2] = await Promise.all([
        request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ title: 'Concurrent 1', sourcingMode: 'mode_2' })),
        request(app).post('/api/rfqs').set(authHeaderFor(email)).send(rfqPayload({ title: 'Concurrent 2', sourcingMode: 'mode_2' })),
      ]);

      const statuses = [r1.statusCode, r2.statusCode].sort((a, b) => a - b);
      expect(statuses).toEqual([201, 403]);
      const finalBuyer = await storeService.getBuyerAccountByEmail(email);
      expect(finalBuyer.remainingFreeRFQs).toBe(0);
    });
  });

  (hasNodeSqlite ? describe : describe.skip)('D1 SQLite atomic credit & entitlement parity (real SQLite schema)', () => {
    let db;
    let originalPool;

    beforeEach(() => {
      originalPool = pool.pool;
      pool.pool = {};
      db = createD1SqliteDatabase();
      installD1Binding(db);
      jest.spyOn(d1Bridge, 'getD1Binding').mockImplementation(() => globalThis.__CF_ENV__.DB);
      jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    });

    afterEach(() => {
      pool.pool = originalPool;
      db.close();
    });

    function insertBuyerRow(account) {
      db.prepare(
        `INSERT INTO buyer_accounts (id, corporate_email, status, is_active, raw)
         VALUES (?, ?, 'ACTIVE', 1, ?)`
      ).run(account.id, account.corporateEmail || `${account.id}@example.com`, JSON.stringify(account));
    }

    function readBuyerRow(id) {
      const row = db.prepare('SELECT raw FROM buyer_accounts WHERE id = ?').get(id);
      return JSON.parse(row.raw);
    }

    test('D1 batch enforces scoped trialMode (0 charge for mode_2, 1 charge for mode_1), paid-plan mode bounds, and atomic concurrency guard', async () => {
      const futureDateOnly = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);

      // Case 3 in D1: free_trial + remainingFreeRFQs = 5 + active Mode 2 trial
      insertBuyerRow({
        id: 'd1-buyer-trial-m2',
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        trialActive: 1,
        trialMode: 'mode_2',
        trialEndDate: futureDateOnly,
      });

      const resM2 = await buyerRfqCreationQueries.createRFQWithCreditInDB({
        buyerId: 'd1-buyer-trial-m2',
        rfq: { id: 'rfq-d1-m2', rfqNumber: 'RFQ-D1-1', category: 'Steel', status: 'Quotes Pending', sourcingMode: 'mode_2', budget: 1000 },
      });
      expect(resM2.success).toBe(true);
      expect(resM2.credit.consumed).toBe(false);
      expect(readBuyerRow('d1-buyer-trial-m2').remainingFreeRFQs).toBe(5);

      const resM1 = await buyerRfqCreationQueries.createRFQWithCreditInDB({
        buyerId: 'd1-buyer-trial-m2',
        rfq: { id: 'rfq-d1-m1', rfqNumber: 'RFQ-D1-2', category: 'Steel', status: 'Quotes Pending', sourcingMode: 'mode_1', budget: 1000 },
      });
      expect(resM1.success).toBe(true);
      expect(resM1.credit.consumed).toBe(true);
      expect(readBuyerRow('d1-buyer-trial-m2').remainingFreeRFQs).toBe(4);

      // Case 5 & 6 in D1: version_1 + leftover credits + active Mode 2 trial -> Mode 3 rejected with 403
      insertBuyerRow({
        id: 'd1-buyer-v1-trial',
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        remainingFreeRFQs: 5,
        trialActive: true,
        trialMode: 'mode_2',
        trialEndDate: futureDateOnly,
      });

      await expect(buyerRfqCreationQueries.createRFQWithCreditInDB({
        buyerId: 'd1-buyer-v1-trial',
        rfq: { id: 'rfq-d1-v1-m3', rfqNumber: 'RFQ-D1-3', category: 'Steel', status: 'Quotes Pending', sourcingMode: 'mode_3', budget: 1000 },
      })).rejects.toMatchObject({ statusCode: 403, code: 'SUBSCRIPTION_MODE_NOT_ENTITLED' });
      expect(readBuyerRow('d1-buyer-v1-trial').remainingFreeRFQs).toBe(5);

      // Case 7 in D1: concurrency with remainingFreeRFQs = 1 -> second request returns creditsExhausted and balance stays 0
      insertBuyerRow({
        id: 'd1-buyer-last-credit',
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 1,
      });

      const first = await buyerRfqCreationQueries.createRFQWithCreditInDB({
        buyerId: 'd1-buyer-last-credit',
        rfq: { id: 'rfq-d1-conc-1', rfqNumber: 'RFQ-D1-4', category: 'Steel', status: 'Quotes Pending', sourcingMode: 'mode_3', budget: 1000 },
      });
      expect(first.success).toBe(true);
      expect(readBuyerRow('d1-buyer-last-credit').remainingFreeRFQs).toBe(0);

      const second = await buyerRfqCreationQueries.createRFQWithCreditInDB({
        buyerId: 'd1-buyer-last-credit',
        rfq: { id: 'rfq-d1-conc-2', rfqNumber: 'RFQ-D1-5', category: 'Steel', status: 'Quotes Pending', sourcingMode: 'mode_3', budget: 1000 },
      });
      expect(second.success).toBe(false);
      expect(second.creditsExhausted).toBe(true);
      expect(readBuyerRow('d1-buyer-last-credit').remainingFreeRFQs).toBe(0);
    });
  });

  describe('storeService.createRFQDurably in-memory entitlement guard', () => {
    test('rejects unentitled paid-tier sourcing mode in storeService.createRFQDurably when no storage is configured', async () => {
      const buyer = storeService.addBuyerAccount({
        organizationName: 'Direct Store Paid V1 Org',
        corporateEmail: 'direct-store-v1@example.com',
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        remainingFreeRFQs: 5,
      });

      await expect(
        storeService.createRFQDurably(
          {
            title: 'Direct Store Blocked Mode 3',
            category: 'Engineering Spares - Mechanical',
            budget: 15000,
            sourcingMode: 'mode_3',
            extractedEntities: [{ ...COMPLETE_LINE_ITEM }],
          },
          buyer
        )
      ).rejects.toMatchObject({ statusCode: 403, code: 'SUBSCRIPTION_MODE_NOT_ENTITLED' });
    });
  });
});
