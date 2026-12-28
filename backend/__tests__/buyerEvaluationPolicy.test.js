jest.mock('../src/services/mailerService', () => ({
  sendVendorEvaluationRequestEmail: jest.fn(async () => ({ sent: true, status: 'sent' })),
  sendVendorRatingRevisionEmail: jest.fn(async () => ({ sent: true, status: 'sent' })),
}));

const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const vendorController = require('../src/controllers/vendorController');
const evaluationController = require('../src/controllers/evaluationController');
const buyerEvaluationPolicy = require('../src/services/buyerEvaluationPolicy');

function createMockRes() {
  const headers = {};
  const res = {
    statusCode: 200,
    body: null,
    setHeader(k, v) {
      headers[k] = v;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
  return res;
}

function makeBuyerUser(overrides = {}) {
  return {
    sub: 'user-buyer-1',
    id: 'user-buyer-1',
    role: 'buyer',
    email: 'buyer@acme.com',
    orgId: 'org-acme-1',
    organizationId: 'org-acme-1',
    orgName: 'Acme Corp',
    name: 'Alice Buyer',
    ...overrides,
  };
}

function makeBuyerAccount(overrides = {}) {
  return {
    id: 'org-acme-1',
    organizationId: 'org-acme-1',
    organizationName: 'Acme Corp',
    corporateEmail: 'buyer@acme.com',
    contactPerson: 'Alice Buyer',
    subscriptionPlan: 'version_1',
    subscriptionStatus: 'active',
    ...overrides,
  };
}

function makeOwnVendor(idx, overrides = {}) {
  return {
    id: `v-buyer-own-${idx}`,
    name: `Own Vendor ${idx}`,
    email: `own${idx}@vendor.test`,
    contactPerson: 'Vendor Rep',
    majorCategory: 'Mechanical',
    minorCategories: ['Valves'],
    source: 'buyer_uploaded',
    isUploaded: true,
    buyerId: 'org-acme-1',
    buyerAccountId: 'org-acme-1',
    organizationId: 'org-acme-1',
    status: 'ACTIVE',
    isActive: true,
    ...overrides,
  };
}

function makeNetworkVendor(idx = 1, overrides = {}) {
  return {
    id: `v-net-${idx}`,
    name: `Network Vendor ${idx}`,
    email: `net${idx}@procucev.test`,
    contactPerson: 'Net Rep',
    majorCategory: 'Mechanical',
    minorCategories: ['Valves'],
    source: 'procucev_network',
    isProcucevNetwork: true,
    isBuyerUploaded: false,
    hasSubmittedQuote: true,
    status: 'ACTIVE',
    isActive: true,
    ...overrides,
  };
}

describe('Buyer Vendor Evaluation Policy & Quota Enforcement', () => {
  let getBuyerSpy;
  let getVendorByIdSpy;
  let getVendorFallbackSpy;
  let getEvalsSpy;
  let reqEvalSpy;
  let reviseSpy;

  beforeEach(() => {
    jest.clearAllMocks();
    buyerEvaluationPolicy.resetInMemoryEvaluationUsage();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);

    getBuyerSpy = jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(makeBuyerAccount());
    getVendorByIdSpy = jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
    getVendorFallbackSpy = jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
    getEvalsSpy = jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValue([]);
    reqEvalSpy = jest.spyOn(storeService, 'requestVendorEvaluationDurably').mockImplementation(async (vendorId) => ({
      vendorId,
      evaluationRequested: true,
      evaluationRequestedAt: new Date().toISOString(),
      evaluationRequestedBy: 'Acme Corp',
      status: 'PENDING EVALUATION',
    }));
    reviseSpy = jest.spyOn(storeService, 'reviseVendorRatingDurably').mockImplementation(async (vendorId) => ({
      revisionRecord: { id: `rev-${vendorId}`, newRating: 4.5 },
      updatedVendor: { id: vendorId, rating: 4.5 },
    }));
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('1. Subscription-gated access (Mode 0 / Free Trial / Expired / Canceled / Stale overrides)', () => {
    const blockedAccounts = [
      ['mode_0 free_trial', makeBuyerAccount({ subscriptionPlan: 'free_trial', isFreeTrial: true })],
      ['expired version_2', makeBuyerAccount({ subscriptionPlan: 'version_2', subscriptionStatus: 'expired' })],
      ['canceled version_1', makeBuyerAccount({ subscriptionPlan: 'version_1', subscriptionStatus: 'canceled' })],
      ['unpaid status', makeBuyerAccount({ subscriptionPlan: 'version_3', subscriptionStatus: 'unpaid' })],
      ['past expiry date', makeBuyerAccount({ subscriptionPlan: 'version_2', subscriptionExpiry: '2020-01-01T00:00:00Z' })],
      ['stale mode_2 override on free_trial', makeBuyerAccount({ subscriptionPlan: 'free_trial', mode: 'Mode 2', subscriptionMode: 'mode_2', sourcingMode: 'mode_2' })],
    ];

    test.each(blockedAccounts)('blocks %s with 403 SUBSCRIPTION_REQUIRED across request, GET, and revise-rating', async (_label, account) => {
      getBuyerSpy.mockResolvedValue(account);
      const ownVendor = makeOwnVendor(1);
      getVendorByIdSpy.mockReturnValue(ownVendor);
      getVendorFallbackSpy.mockResolvedValue(ownVendor);

      // 1) POST /request-evaluation
      const req1 = { params: { id: ownVendor.id }, user: makeBuyerUser(), body: {} };
      const res1 = createMockRes();
      await vendorController.requestEvaluation(req1, res1, jest.fn());
      expect(res1.statusCode).toBe(403);
      expect(res1.body.code).toBe('SUBSCRIPTION_REQUIRED');
      expect(reqEvalSpy).not.toHaveBeenCalled();

      // 2) GET /api/evaluations
      const req2 = { query: { vendorId: ownVendor.id }, user: makeBuyerUser() };
      const res2 = createMockRes();
      await evaluationController.getEvaluations(req2, res2, jest.fn());
      expect(res2.statusCode).toBe(403);
      expect(res2.body.code).toBe('SUBSCRIPTION_REQUIRED');

      // 3) POST /rating-revision
      const req3 = {
        params: { id: ownVendor.id },
        user: makeBuyerUser(),
        body: { qualityScore: 80, costScore: 80, deliveryScore: 80, remarks: 'Good' },
      };
      const res3 = createMockRes();
      await vendorController.reviseRating(req3, res3, jest.fn());
      expect(res3.statusCode).toBe(403);
      expect(res3.body.code).toBe('SUBSCRIPTION_REQUIRED');
      expect(reviseSpy).not.toHaveBeenCalled();
    });
  });

  describe('2. Own-vendor-only enforcement across Mode 1, Mode 2 (even with quote/roster), and Mode 3', () => {
    test.each(['version_1', 'version_2', 'version_3'])('blocks procucev_network vendor for %s with 403 VENDOR_NOT_OWNED and 0 quota consumed', async (plan) => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: plan }));
      const netVendor = makeNetworkVendor(1, { hasSubmittedQuote: true });
      getVendorByIdSpy.mockReturnValue(netVendor);
      getVendorFallbackSpy.mockResolvedValue(netVendor);

      // request-evaluation
      const res1 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: netVendor.id }, user: makeBuyerUser(), body: {} }, res1, jest.fn());
      expect(res1.statusCode).toBe(403);
      expect(res1.body.code).toBe('VENDOR_NOT_OWNED');
      expect(reqEvalSpy).not.toHaveBeenCalled();

      // GET /api/evaluations
      const res2 = createMockRes();
      await evaluationController.getEvaluations({ query: { vendorId: netVendor.id }, user: makeBuyerUser() }, res2, jest.fn());
      expect(res2.statusCode).toBe(403);
      expect(res2.body.code).toBe('VENDOR_NOT_OWNED');

      // POST /rating-revision
      const res3 = createMockRes();
      await vendorController.reviseRating(
        { params: { id: netVendor.id }, user: makeBuyerUser(), body: { qualityScore: 90, costScore: 90, deliveryScore: 90, remarks: 'Attempt' } },
        res3,
        jest.fn()
      );
      expect(res3.statusCode).toBe(403);
      expect(res3.body.code).toBe('VENDOR_NOT_OWNED');
      expect(reviseSpy).not.toHaveBeenCalled();

      const ent = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: makeBuyerAccount({ subscriptionPlan: plan }), resolvedOrgId: 'org-acme-1' });
      expect(ent.used).toBe(0);
    });
  });

  describe('3. Monthly unique-vendor limits (Mode 1: 10, Mode 2: 25, Mode 3: 50)', () => {
    test.each([
      ['version_1', 10],
      ['version_2', 25],
      ['version_3', 50],
    ])('enforces %s limit of %i unique vendors/month and rejects next with 429 EVALUATION_QUOTA_EXCEEDED', async (plan, limit) => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: plan }));
      getVendorByIdSpy.mockImplementation((id) => makeOwnVendor(id.replace('v-buyer-own-', '')));
      getVendorFallbackSpy.mockImplementation(async (id) => makeOwnVendor(id.replace('v-buyer-own-', '')));

      for (let i = 1; i <= limit; i += 1) {
        const res = createMockRes();
        await vendorController.requestEvaluation({ params: { id: `v-buyer-own-${i}` }, user: makeBuyerUser(), body: {} }, res, jest.fn());
        expect(res.statusCode).toBe(200);
        expect(res.body.quota.used).toBe(i);
        expect(res.body.quota.monthlyLimit).toBe(limit);
      }

      const overRes = createMockRes();
      await vendorController.requestEvaluation({ params: { id: `v-buyer-own-${limit + 1}` }, user: makeBuyerUser(), body: {} }, overRes, jest.fn());
      expect(overRes.statusCode).toBe(429);
      expect(overRes.body.code).toBe('EVALUATION_QUOTA_EXCEEDED');
      expect(overRes.body.quota.used).toBe(limit);
      expect(overRes.body.quota.remaining).toBe(0);
    });
  });

  describe('4. Deduplication, failed request release, concurrency, downgrade, period reset, and admin bypass', () => {
    test('duplicate request or saved evaluationExists does not consume a second slot', async () => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: 'version_1' }));
      const ownVendor = makeOwnVendor(1);
      getVendorByIdSpy.mockReturnValue(ownVendor);
      getVendorFallbackSpy.mockResolvedValue(ownVendor);

      const res1 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: ownVendor.id }, user: makeBuyerUser(), body: {} }, res1, jest.fn());
      expect(res1.statusCode).toBe(200);
      expect(res1.body.quota.used).toBe(1);

      const res2 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: ownVendor.id }, user: makeBuyerUser(), body: {} }, res2, jest.fn());
      expect(res2.statusCode).toBe(200);
      expect(res2.body.quota.used).toBe(1);

      getEvalsSpy.mockResolvedValueOnce([{ id: 'eval-1', vendorId: ownVendor.id, overallScore: 88 }]);
      const res3 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: ownVendor.id }, user: makeBuyerUser(), body: {} }, res3, jest.fn());
      expect(res3.statusCode).toBe(200);
      expect(res3.body.evaluationExists).toBe(true);
      expect(res3.body.quota.used).toBe(1);
    });

    test('failed/blocked requests (inactive, missing category, missing email, email failure) do not consume quota', async () => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: 'version_1' }));

      // Inactive
      const inactiveVendor = makeOwnVendor(1, { isActive: false, status: 'INACTIVE' });
      getVendorFallbackSpy.mockResolvedValueOnce(inactiveVendor);
      const r1 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: inactiveVendor.id }, user: makeBuyerUser(), body: {} }, r1, jest.fn());
      expect(r1.statusCode).toBe(400);
      expect(r1.body.code).toBe('VENDOR_INACTIVE');

      // Missing email
      const noEmailVendor = makeOwnVendor(2, { email: '' });
      getVendorFallbackSpy.mockResolvedValueOnce(noEmailVendor);
      const r2 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: noEmailVendor.id }, user: makeBuyerUser(), body: {} }, r2, jest.fn());
      expect(r2.statusCode).toBe(400);

      // Email send failure releases reserved slot
      const okVendor = makeOwnVendor(3);
      getVendorFallbackSpy.mockResolvedValueOnce(okVendor);
      reqEvalSpy.mockResolvedValueOnce({ vendorId: okVendor.id, evaluationRequested: false, emailFailed: true });
      const r3 = createMockRes();
      await vendorController.requestEvaluation({ params: { id: okVendor.id }, user: makeBuyerUser(), body: {} }, r3, jest.fn());
      expect(r3.statusCode).toBe(502);
      expect(r3.body.code).toBe('EVALUATION_EMAIL_FAILED');

      const ent = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: makeBuyerAccount({ subscriptionPlan: 'version_1' }), resolvedOrgId: 'org-acme-1' });
      expect(ent.used).toBe(0);
    });

    test('mid-month downgrade preserves usage rows and blocks new requests with 429', async () => {
      const scopeId = 'org-downgrade-1';
      const accountV2 = makeBuyerAccount({ id: scopeId, organizationId: scopeId, subscriptionPlan: 'version_2' });
      const entV2 = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: accountV2, resolvedOrgId: scopeId });

      for (let i = 1; i <= 18; i += 1) {
        const res = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({
          buyerScopeId: scopeId,
          vendorId: `v-${i}`,
          entitlement: entV2,
        });
        expect(res.reserved).toBe(true);
      }

      const accountV1 = makeBuyerAccount({ id: scopeId, organizationId: scopeId, subscriptionPlan: 'version_1' });
      const entV1 = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: accountV1, resolvedOrgId: scopeId });
      expect(entV1.used).toBe(18);
      expect(entV1.monthlyLimit).toBe(10);
      expect(entV1.remaining).toBe(0);

      const blocked = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({
        buyerScopeId: scopeId,
        vendorId: 'v-19',
        entitlement: entV1,
      });
      expect(blocked.reserved).toBe(false);
      expect(blocked.errorPayload.status).toBe(429);
      expect(blocked.errorPayload.code).toBe('EVALUATION_QUOTA_EXCEEDED');
    });

    test('period reset in next month resets quota cleanly', async () => {
      const account = makeBuyerAccount({ id: 'org-reset-1', organizationId: 'org-reset-1', subscriptionPlan: 'version_1' });
      const jan = new Date('2026-01-15T10:00:00Z');
      const feb = new Date('2026-02-02T10:00:00Z');

      const entJan = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: account, resolvedOrgId: 'org-reset-1' }, jan);
      expect(entJan.periodKey).toBe('2026-01');
      await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-reset-1', vendorId: 'v-1', entitlement: entJan });

      const entFeb = await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement({ buyerAccount: account, resolvedOrgId: 'org-reset-1' }, feb);
      expect(entFeb.periodKey).toBe('2026-02');
      expect(entFeb.used).toBe(0);
      expect(entFeb.remaining).toBe(10);
    });

    test('D1 atomic conditional insert path & PG advisory-lock transaction path enforce concurrency', async () => {
      // D1 mock path
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const d1Rows = new Map();
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ name: 'mock-d1' });
      jest.spyOn(pool, 'query').mockImplementation(async (sqlObj, params) => {
        const sql = typeof sqlObj === 'string' ? sqlObj : (sqlObj.d1Text || sqlObj.text);
        if (sql.startsWith('SELECT id FROM buyer_vendor_evaluation_usage')) {
          const key = `${params[0]}:${params[1]}:${params[2]}`;
          return { rows: d1Rows.has(key) ? [{ id: d1Rows.get(key) }] : [] };
        }
        if (sql.startsWith('SELECT COUNT(*)')) {
          const prefix = `${params[0]}:`;
          let cnt = 0;
          for (const k of d1Rows.keys()) {
            if (k.startsWith(prefix) && k.endsWith(`:${params[1]}`)) cnt += 1;
          }
          return { rows: [{ cnt }] };
        }
        if (sql.startsWith('INSERT OR IGNORE INTO buyer_vendor_evaluation_usage')) {
          const [id, scopeId, vendorId, periodKey, , , , , limit] = params;
          let cnt = 0;
          for (const k of d1Rows.keys()) {
            if (k.startsWith(`${scopeId}:`) && k.endsWith(`:${periodKey}`)) cnt += 1;
          }
          const key = `${scopeId}:${vendorId}:${periodKey}`;
          if (cnt < limit && !d1Rows.has(key)) {
            d1Rows.set(key, id);
            return { rowCount: 1, rows: [] };
          }
          return { rowCount: 0, rows: [] };
        }
        return { rows: [] };
      });

      const ent = {
        buyerScopeId: 'org-d1',
        effectiveMode: 'mode_1',
        subscriptionActive: true,
        monthlyLimit: 10,
        periodKey: '2026-12',
        periodStart: '2026-12-01',
        periodEnd: '2027-01-01',
        resetsAt: '2027-01-01',
      };
      for (let i = 1; i <= 9; i += 1) {
        const ok = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-d1', vendorId: `v-${i}`, entitlement: ent });
        expect(ok.reserved).toBe(true);
      }
      const [r10, r11] = await Promise.all([
        buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-d1', vendorId: 'v-10', entitlement: ent }),
        buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-d1', vendorId: 'v-11', entitlement: ent }),
      ]);
      expect([r10.reserved, r11.reserved].filter(Boolean)).toHaveLength(1);
      expect(d1Rows.size).toBe(10);

      // PG transaction path
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
      jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
      const pgClient = {
        query: jest.fn(async (sql) => {
          if (sql.includes('SELECT id FROM')) return { rows: [] };
          if (sql.includes('SELECT COUNT(*)')) return { rows: [{ cnt: 10 }] };
          return { rows: [] };
        }),
        release: jest.fn(),
      };
      pool.connect = jest.fn(async () => pgClient);
      const pgBlocked = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-11', entitlement: ent });
      expect(pgBlocked.reserved).toBe(false);
      expect(pgBlocked.errorPayload.code).toBe('EVALUATION_QUOTA_EXCEEDED');
      expect(pgClient.query).toHaveBeenCalledWith('BEGIN');
      expect(pgClient.query).toHaveBeenCalledWith('ROLLBACK');
      expect(pgClient.release).toHaveBeenCalled();
    });

    test('admin and category_manager bypass buyer subscription, ownership, and quota checks', async () => {
      const netVendor = makeNetworkVendor(1);
      getVendorFallbackSpy.mockResolvedValue(netVendor);

      for (const role of ['admin', 'category_manager']) {
        const res = createMockRes();
        await vendorController.requestEvaluation(
          { params: { id: netVendor.id }, user: { sub: `${role}-1`, role, email: `${role}@procucev.com` }, body: {} },
          res,
          jest.fn()
        );
        expect(res.statusCode).toBe(200);
      }

      const quotaRes = createMockRes();
      await evaluationController.getBuyerEvaluationQuota({ user: { role: 'admin', email: 'admin@procucev.com' } }, quotaRes, jest.fn());
      expect(quotaRes.statusCode).toBe(200);
      expect(quotaRes.body.data.bypass).toBe(true);
    });
  });

  describe('5. Additional policy, DB branch, and controller coverage', () => {
    test('resolves subscriptions array, unlimitedRfqAccess, unknown plan, and billing cycle window', () => {
      const now = new Date('2026-12-15T10:00:00Z');
      // subscriptions array picks highest active non-expired tier (V3 > V1)
      const subArrRes = buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement({
        subscriptions: [
          null,
          { plan: 'version_2', status: 'expired' },
          { plan: 'version_3', status: 'active', expiresAt: '2020-01-01T00:00:00Z' },
          { plan: 'version_1', status: 'active', expiresAt: '2027-02-01T00:00:00Z' },
          { plan: 'unlimited', status: 'active', expiresAt: '2027-02-01T00:00:00Z' },
        ],
      }, now);
      expect(subArrRes.effectiveMode).toBe('mode_3');
      expect(subArrRes.monthlyLimit).toBe(50);

      // unlimitedRfqAccess flag
      const unlimRes = buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement({ unlimitedRfqAccess: true }, now);
      expect(unlimRes.effectiveMode).toBe('mode_3');
      expect(unlimRes.subscriptionActive).toBe(true);

      // unknown plan string
      const unknownRes = buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement({ subscriptionPlan: 'mystery_plan' }, now);
      expect(unknownRes.subscriptionActive).toBe(false);
      expect(unknownRes.effectiveMode).toBe('mode_0');

      // canonical Mode 2 label
      const mode2LabelRes = buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement({ subscriptionPlan: 'Mode 2' }, now);
      expect(mode2LabelRes.effectiveMode).toBe('mode_2');

      // billing cycle window
      const period = buyerEvaluationPolicy.resolveEvaluationPeriod(
        { currentPeriodStart: '2026-12-05T00:00:00Z', currentPeriodEnd: '2027-01-05T00:00:00Z' },
        null,
        now
      );
      expect(period.periodKey).toBe('2026-12-05_2027-01-05');
      expect(period.resetsAt).toBe('2027-01-05T00:00:00.000Z');
    });

    test('assertBuyerOwnsVendor covers null vendor, email/company fallback, mismatch, and buyer prefix', () => {
      const ctx = {
        buyerId: 'org-1',
        uEmail: 'buyer@acme.com',
        orgName: 'acme corp',
        scopeSet: new Set(['org-1']),
      };
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, null).ok).toBe(false);
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, { id: 'v-a', buyerEmail: 'buyer@acme.com' }).ok).toBe(true);
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, { id: 'v-b', addedByBuyerCompany: 'Acme Corp' }).ok).toBe(true);
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, { id: 'v-c', buyerEmail: 'other@other.com' }).ok).toBe(false);
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, { id: 'v-hist-123', source: 'buyer_uploaded' }).ok).toBe(true);
      expect(buyerEvaluationPolicy.assertBuyerOwnsVendor(ctx, { id: 'v-unknown' }).ok).toBe(false);
    });

    test('D1 already-counted, race-insert, PG existing/commit/error, PG no-connect fallback, and DB release', async () => {
      const ent = {
        buyerScopeId: 'org-db',
        effectiveMode: 'mode_1',
        subscriptionActive: true,
        monthlyLimit: 10,
        periodKey: '2026-12',
        periodStart: '2026-12-01',
        periodEnd: '2027-01-01',
        resetsAt: '2027-01-01',
      };

      // Subscription inactive short-circuit
      const inactiveRes = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({
        buyerScopeId: 'org-db',
        vendorId: 'v-1',
        entitlement: { ...ent, subscriptionActive: false, monthlyLimit: 0 },
      });
      expect(inactiveRes.subscriptionRequired).toBe(true);

      // D1 alreadyCounted + race-condition existsAfter + release
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ name: 'mock-d1' });
      const querySpy = jest.spyOn(pool, 'query')
        // 1) alreadyExists -> true, count -> 1
        .mockResolvedValueOnce({ rows: [{ id: 'row-1' }] })
        .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
        // 2) alreadyExists -> false, insert -> 0 changes, count -> 2, existsAfter -> true (race)
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rows: [{ cnt: 2 }] })
        .mockResolvedValueOnce({ rows: [{ id: 'row-2' }] })
        // 3) releaseBuyerEvaluationSlot DELETE
        .mockResolvedValueOnce({ rowCount: 1, rows: [] });

      const d1Dup = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-db', vendorId: 'v-1', entitlement: ent });
      expect(d1Dup.alreadyCounted).toBe(true);
      const d1Race = await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-db', vendorId: 'v-2', entitlement: ent });
      expect(d1Race.alreadyCounted).toBe(true);
      expect(await buyerEvaluationPolicy.releaseBuyerEvaluationSlot({ buyerScopeId: 'org-db', vendorId: 'v-2', periodKey: '2026-12', reservedByThisCall: true })).toBe(true);
      expect(await buyerEvaluationPolicy.releaseBuyerEvaluationSlot({ buyerScopeId: 'org-db', vendorId: 'v-2', periodKey: '2026-12', reservedByThisCall: false })).toBe(false);

      // PG no-connect fallback
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
      jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
      pool.connect = null;
      querySpy
        .mockResolvedValueOnce({ rows: [{ id: 'pg-1' }] })
        .mockResolvedValueOnce({ rows: [{ cnt: 1 }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 1, rows: [] })
        .mockResolvedValueOnce({ rows: [{ cnt: 2 }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rowCount: 0, rows: [] })
        .mockResolvedValueOnce({ rows: [{ cnt: 10 }] });

      expect((await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-1', entitlement: ent })).alreadyCounted).toBe(true);
      expect((await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-2', entitlement: ent })).reservedByThisCall).toBe(true);
      expect((await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-3', entitlement: ent })).quotaExceeded).toBe(true);

      // PG transactional client: existing, commit, and error rollback
      const pgExisting = {
        query: jest.fn(async (sql) => {
          if (sql.includes('SELECT id FROM')) return { rows: [{ id: 'e-1' }] };
          if (sql.includes('SELECT COUNT(*)')) return { rows: [{ cnt: 3 }] };
          return { rows: [] };
        }),
        release: jest.fn(),
      };
      pool.connect = jest.fn(async () => pgExisting);
      expect((await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-1', entitlement: ent })).alreadyCounted).toBe(true);

      const pgCommit = {
        query: jest.fn(async (sql) => {
          if (sql.includes('SELECT id FROM')) return { rows: [] };
          if (sql.includes('SELECT COUNT(*)')) return { rows: [{ cnt: 3 }] };
          return { rows: [] };
        }),
        release: jest.fn(),
      };
      pool.connect = jest.fn(async () => pgCommit);
      expect((await buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-4', entitlement: ent })).reservedByThisCall).toBe(true);

      const pgErr = {
        query: jest.fn(async (sql) => {
          if (sql === 'BEGIN') return;
          if (sql === 'ROLLBACK') return;
          throw new Error('pg failure');
        }),
        release: jest.fn(),
      };
      pool.connect = jest.fn(async () => pgErr);
      await expect(buyerEvaluationPolicy.reserveBuyerEvaluationSlot({ buyerScopeId: 'org-pg', vendorId: 'v-5', entitlement: ent })).rejects.toThrow('pg failure');
      expect(pgErr.release).toHaveBeenCalled();
    });

    test('evaluationController GET /api/evaluations (list) and GET /api/evaluations/quota branches', async () => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: 'version_1' }));
      const ownVendor = makeOwnVendor(1);
      const netVendor = makeNetworkVendor(2);
      getVendorByIdSpy.mockImplementation((id) => (id === ownVendor.id ? ownVendor : id === netVendor.id ? netVendor : null));
      jest.spyOn(storeService, 'getEvaluations').mockReturnValue([
        { id: 'ev-own', vendorId: ownVendor.id, overallScore: 88 },
        { id: 'ev-net', vendorId: netVendor.id, overallScore: 70 },
        { id: 'ev-orph-own', vendorId: 'v-orph-1', buyerId: 'org-acme-1', source: 'buyer_uploaded', overallScore: 81 },
        null,
      ]);

      const listRes = createMockRes();
      await evaluationController.getEvaluations({ query: {}, user: makeBuyerUser() }, listRes, jest.fn());
      expect(listRes.statusCode).toBe(200);
      expect(listRes.body.data.map((e) => e.id)).toEqual(['ev-own', 'ev-orph-own']);

      const q401 = createMockRes();
      await evaluationController.getBuyerEvaluationQuota({ user: null }, q401, jest.fn());
      expect(q401.statusCode).toBe(401);

      const qBuyer = createMockRes();
      await evaluationController.getBuyerEvaluationQuota({ user: makeBuyerUser() }, qBuyer, jest.fn());
      expect(qBuyer.statusCode).toBe(200);
      expect(qBuyer.body.data.effectiveMode).toBe('mode_1');

      // Fallback vendor lookup via getVendorByIdWithDBFallback when getVendorById returns null
      const qVendorDb = createMockRes();
      getVendorByIdSpy.mockReturnValue(null);
      getVendorFallbackSpy.mockResolvedValueOnce(netVendor);
      await evaluationController.getEvaluations({ query: { vendorId: netVendor.id }, user: makeBuyerUser() }, qVendorDb, jest.fn());
      expect(qVendorDb.statusCode).toBe(403);
      expect(qVendorDb.body.code).toBe('VENDOR_NOT_OWNED');

      // Buyer evaluation list when getBuyerAccountByEmail returns null (mode_0 -> 403)
      getBuyerSpy.mockResolvedValueOnce(null);
      const qNoAcc = createMockRes();
      await evaluationController.getEvaluations({ query: {}, user: { email: 'noacc@test.com', role: 'buyer' } }, qNoAcc, jest.fn());
      expect(qNoAcc.statusCode).toBe(403);

      // ev with buyerCompanyName fallback
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: 'version_1' }));
      jest.spyOn(storeService, 'getEvaluations').mockReturnValueOnce([
        { id: 'ev-comp', vendorId: 'v-comp-1', buyerCompanyName: 'Acme Corp', overallScore: 85 },
      ]);
      const qCompRes = createMockRes();
      await evaluationController.getEvaluations({ query: {}, user: makeBuyerUser() }, qCompRes, jest.fn());
      expect(qCompRes.statusCode).toBe(200);
      expect(qCompRes.body.data.map((e) => e.id)).toEqual(['ev-comp']);

      const nextErr = jest.fn();
      getBuyerSpy.mockRejectedValueOnce(new Error('quota err'));
      await evaluationController.getBuyerEvaluationQuota({ user: makeBuyerUser() }, createMockRes(), nextErr);
      expect(nextErr).toHaveBeenCalled();
    });

    test('vendorController releaseBuyerEvaluationSlotSafely error catch & getBuyerDashboardVendorSummary quota catch', async () => {
      // releaseBuyerEvaluationSlotSafely catches release errors gracefully
      jest.spyOn(buyerEvaluationPolicy, 'releaseBuyerEvaluationSlot').mockRejectedValueOnce(new Error('release failed'));
      const v77 = makeOwnVendor(77, { buyerId: 'org-rel-err', buyerAccountId: 'org-rel-err', organizationId: 'org-rel-err' });
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ id: 'org-rel-err', organizationId: 'org-rel-err', subscriptionPlan: 'version_1' }));
      getVendorByIdSpy.mockReturnValue(v77);
      getVendorFallbackSpy.mockResolvedValueOnce(v77);
      reqEvalSpy.mockResolvedValueOnce({ vendorId: 'v-buyer-own-77', evaluationRequested: false, emailFailed: true });
      const relRes = createMockRes();
      await vendorController.requestEvaluation(
        { params: { id: 'v-buyer-own-77' }, user: makeBuyerUser({ orgId: 'org-rel-err', organizationId: 'org-rel-err' }), body: {} },
        relRes,
        jest.fn()
      );
      expect(relRes.statusCode).toBe(502);

      // getBuyerDashboardVendorSummary catches quota error gracefully
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      getBuyerSpy.mockRejectedValueOnce(new Error('quota lookup fail'));
      const dashRes = createMockRes();
      await vendorController.getBuyerDashboardVendorSummary({ query: {}, user: makeBuyerUser() }, dashRes, jest.fn());
      expect(dashRes.statusCode).toBe(200);
    });

    test('vendorController reviseRating 429 quota exceeded and error release branches', async () => {
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ subscriptionPlan: 'version_1' }));
      getVendorByIdSpy.mockImplementation((id) => makeOwnVendor(id.replace('v-buyer-own-', '')));
      for (let i = 1; i <= 10; i += 1) {
        const okRes = createMockRes();
        await vendorController.reviseRating(
          { params: { id: `v-buyer-own-${i}` }, user: makeBuyerUser(), body: { qualityScore: 80, costScore: 80, deliveryScore: 80, remarks: 'Ok' } },
          okRes,
          jest.fn()
        );
        expect(okRes.statusCode).toBe(200);
      }
      const blockedRes = createMockRes();
      await vendorController.reviseRating(
        { params: { id: 'v-buyer-own-11' }, user: makeBuyerUser(), body: { qualityScore: 80, costScore: 80, deliveryScore: 80, remarks: 'Over' } },
        blockedRes,
        jest.fn()
      );
      expect(blockedRes.statusCode).toBe(429);
      expect(blockedRes.body.code).toBe('EVALUATION_QUOTA_EXCEEDED');

      // Error in reviseVendorRatingDurably releases slot on a fresh account
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ id: 'org-err-rel', organizationId: 'org-err-rel', subscriptionPlan: 'version_1' }));
      getVendorByIdSpy.mockReturnValue(makeOwnVendor(99, { buyerId: 'org-err-rel', buyerAccountId: 'org-err-rel', organizationId: 'org-err-rel' }));
      reviseSpy.mockRejectedValueOnce(new Error('revise crash'));
      const nextErr = jest.fn();
      await expect(
        vendorController.reviseRating(
          { params: { id: 'v-buyer-own-99' }, user: makeBuyerUser({ orgId: 'org-err-rel', organizationId: 'org-err-rel' }), body: { qualityScore: 80, costScore: 80, deliveryScore: 80, remarks: 'Crash' } },
          createMockRes(),
          nextErr
        )
      ).resolves.toBeUndefined();
      expect(nextErr).toHaveBeenCalled();
    });

    test('edge-case branch coverage for entitlement, period rollover, scope resolution, and empty args', async () => {
      // Null/empty inputs
      expect(buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement(null).effectiveMode).toBe('mode_0');
      expect(buyerEvaluationPolicy.resolveBuyerScopeId(null)).toBe('');
      expect(buyerEvaluationPolicy.resolveBuyerScopeId('  ORG-STR  ')).toBe('org-str');
      expect(buyerEvaluationPolicy.resolveBuyerScopeId({ email: 'a@b.com' })).toBe('a@b.com');
      expect(await buyerEvaluationPolicy.countUsageInPeriod('', '')).toBe(0);
      expect(await buyerEvaluationPolicy.isVendorCountedInPeriod('', '', '')).toBe(false);
      expect(await buyerEvaluationPolicy.releaseBuyerEvaluationSlot({ buyerScopeId: '', vendorId: '', periodKey: '', reservedByThisCall: true })).toBe(false);
      expect((await buyerEvaluationPolicy.resolveBuyerEvaluationEntitlement(null)).canEvaluate).toBe(false);

      // December IST rollover (monthIndex === 11 -> nextYear = year + 1)
      const decPeriod = buyerEvaluationPolicy.resolveEvaluationPeriod(null, null, new Date('2026-12-20T20:00:00Z'));
      expect(decPeriod.periodKey).toBe('2026-12');
      expect(decPeriod.resetsAt).toContain('2026-12-31T18:30:00');

      // subscriptions array with lower-ranked sub after higher-ranked sub + null/inactive items
      const subRank = buyerEvaluationPolicy.resolveBuyerSubscriptionEntitlement({
        subscriptions: [
          { plan: 'version_2', status: 'active' },
          { plan: 'version_1', status: 'active' },
          { plan: 'version_0', status: 'active' },
          { plan: 'version_3', active: false },
        ],
      });
      expect(subRank.effectiveMode).toBe('mode_2');
      expect(subRank.monthlyLimit).toBe(25);

      // assertBuyerOwnsVendor with buyerScope array & buyerAccount fields
      expect(
        buyerEvaluationPolicy.assertBuyerOwnsVendor(
          { buyerScope: ['scope-1'], buyerAccount: { id: 'acc-1', organizationId: 'org-2', corporateEmail: 'corp@x.com', organizationName: 'Corp X' } },
          { id: 'v-1', ownerBuyerId: 'scope-1' }
        ).ok
      ).toBe(true);
      expect(
        buyerEvaluationPolicy.assertBuyerOwnsVendor(null, { id: 'v-1', buyerId: 'other' }).ok
      ).toBe(false);
      expect(
        buyerEvaluationPolicy.assertBuyerOwnsVendor({ buyerId: 'org-1' }, { id: 'v-net', source: 'procucev_network', buyerId: 'org-2' }).ok
      ).toBe(false);
      expect(
        buyerEvaluationPolicy.assertBuyerOwnsVendor({ buyerId: 'org-1' }, { id: 'v-net-unowned', source: 'procucev_network' }).ok
      ).toBe(false);
    });

    test('evaluationController.getBuyerEvaluationQuota & getEvaluations vendorId ownership checks', async () => {
      const evaluationController = require('../src/controllers/evaluationController');

      // 401 when unauthenticated
      const res401 = createMockRes();
      await evaluationController.getBuyerEvaluationQuota({ user: null }, res401, jest.fn());
      expect(res401.statusCode).toBe(401);

      // Admin bypass quota
      const resAdmin = createMockRes();
      await evaluationController.getBuyerEvaluationQuota({ user: { role: 'admin', email: 'admin@x.com' } }, resAdmin, jest.fn());
      expect(resAdmin.statusCode).toBe(200);
      expect(resAdmin.body.data.bypass).toBe(true);

      // Buyer quota
      getBuyerSpy.mockResolvedValue(makeBuyerAccount({ id: 'org-q-1', organizationId: 'org-q-1', subscriptionPlan: 'version_1' }));
      const resBuyer = createMockRes();
      await evaluationController.getBuyerEvaluationQuota(
        { user: makeBuyerUser({ orgId: 'org-q-1', organizationId: 'org-q-1' }) },
        resBuyer,
        jest.fn()
      );
      expect(resBuyer.statusCode).toBe(200);
      expect(resBuyer.body.data.effectiveMode).toBe('mode_1');

      // Buyer getEvaluations with unowned vendorId -> 403 VENDOR_NOT_OWNED
      getVendorByIdSpy.mockReturnValue(makeOwnVendor(77, { buyerId: 'other-org', buyerAccountId: 'other-org', organizationId: 'other-org' }));
      const resUnowned = createMockRes();
      await evaluationController.getEvaluations(
        { user: makeBuyerUser({ orgId: 'org-q-1', organizationId: 'org-q-1' }), query: { vendorId: 'v-buyer-own-77' } },
        resUnowned,
        jest.fn()
      );
      expect(resUnowned.statusCode).toBe(403);
      expect(resUnowned.body.code).toBe('VENDOR_NOT_OWNED');

      // downloadEvaluationDocument unauthorized role -> 403 & unauthenticated quota error -> next(err)
      const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');
      jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValue({
        id: 'doc-1',
        evaluation_id: 'eval-1',
        vendor_id: 'v-1',
        storage_key: 'k-1',
      });
      const resGuestDoc = createMockRes();
      await evaluationController.downloadEvaluationDocument(
        { params: { id: 'eval-1', docId: 'doc-1' }, query: {}, user: { role: 'guest', email: 'g@x.com' } },
        resGuestDoc,
        jest.fn()
      );
      expect(resGuestDoc.statusCode).toBe(403);

      // downloadEvaluationDocument: vendor mismatch -> 403, missing storage_key -> 404, quota error -> next(err)
      const storeService = require('../src/services/storeService');
      jest.spyOn(storeService, 'getVendors').mockReturnValue([{ id: 'v-other', email: 'v@x.com' }]);
      const resVendorMismatch = createMockRes();
      await evaluationController.downloadEvaluationDocument(
        { params: { id: 'eval-1', docId: 'doc-1' }, query: {}, user: { role: 'vendor', email: 'v@x.com' } },
        resVendorMismatch,
        jest.fn()
      );
      expect(resVendorMismatch.statusCode).toBe(403);

      jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentById').mockResolvedValueOnce({
        id: 'doc-2',
        evaluation_id: 'eval-1',
        vendor_id: 'v-1',
        storage_key: '',
        storage_provider: 'unavailable',
      });
      const resNoFile = createMockRes();
      await evaluationController.downloadEvaluationDocument(
        { params: { id: 'eval-1', docId: 'doc-2' }, query: {}, user: { role: 'admin', email: 'a@x.com' } },
        resNoFile,
        jest.fn()
      );
      expect(resNoFile.statusCode).toBe(404);

      // Buyer without evaluation entitlement -> 403 SUBSCRIPTION_REQUIRED
      getBuyerSpy.mockResolvedValueOnce(makeBuyerAccount({ id: 'org-free-doc', organizationId: 'org-free-doc', subscriptionPlan: 'free_trial' }));
      const resFreeBuyerDoc = createMockRes();
      await evaluationController.downloadEvaluationDocument(
        { params: { id: 'eval-1', docId: 'doc-1' }, query: {}, user: makeBuyerUser({ orgId: 'org-free-doc', organizationId: 'org-free-doc' }) },
        resFreeBuyerDoc,
        jest.fn()
      );
      expect(resFreeBuyerDoc.statusCode).toBe(403);
      expect(resFreeBuyerDoc.body.code).toBe('SUBSCRIPTION_REQUIRED');

      const quotaErrNext = jest.fn();
      jest.spyOn(buyerEvaluationPolicy, 'resolveBuyerEvaluationEntitlement').mockRejectedValueOnce(new Error('quota boom'));
      await evaluationController.getBuyerEvaluationQuota(
        { user: makeBuyerUser({ orgId: 'org-q-1', organizationId: 'org-q-1' }) },
        createMockRes(),
        quotaErrNext
      );
      expect(quotaErrNext).toHaveBeenCalled();

      // reviewCriterionRemark: UPDATE_SCORE without new_raw_score & out-of-range score -> 400
      const resNoScore = createMockRes();
      await evaluationController.reviewCriterionRemark(
        { params: { id: 'eval-1', refId: 'Q1' }, body: { action: 'UPDATE_SCORE' }, user: { role: 'admin', email: 'a@x.com' } },
        resNoScore,
        jest.fn()
      );
      expect(resNoScore.statusCode).toBe(400);

      const resBadScore = createMockRes();
      await evaluationController.reviewCriterionRemark(
        { params: { id: 'eval-1', refId: 'Q1' }, body: { action: 'UPDATE_SCORE', new_raw_score: 99 }, user: { role: 'admin', email: 'a@x.com' } },
        resBadScore,
        jest.fn()
      );
      expect(resBadScore.statusCode).toBe(400);

      // reviewCriterionRemark: syncs vendor via domainQueries.getVendorByEmailFromDB when getVendorById returns null (line 1998)
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(evaluationEvidenceQueries, 'getEvaluationById').mockResolvedValueOnce({
        id: 'eval-sync-1',
        vendorId: 'v-sync-1',
        email: 'sync@v.com',
        overallScore: 50,
        status: 'Shortlisted',
        moduleScores: { commercial: { score: 2, maxScore: 5, weight: 25, weightedScore: 10 } },
        questionBreakdown: [{ refId: 'M1-Q1', pillarId: 'M1', score: 2, weightedScore: 10 }],
      });
      jest.spyOn(evaluationEvidenceQueries, 'getLatestRunForEvaluation').mockResolvedValueOnce(null);
      jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsForEvaluation').mockResolvedValueOnce({});
      jest.spyOn(evaluationEvidenceQueries, 'upsertCriterionReviewAndAudit').mockResolvedValueOnce({
        evaluation_id: 'eval-sync-1',
        ref_id: 'M1-Q1',
        remark_status: 'APPROVED',
      });
      jest.spyOn(domainQueries, 'upsertEvaluationInDB').mockResolvedValueOnce({
        id: 'eval-sync-1',
        vendorId: 'v-sync-1',
        email: 'sync@v.com',
        overallScore: 50,
        status: 'Shortlisted',
      });
      jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValueOnce({
        id: 'v-sync-1',
        email: 'sync@v.com',
      });
      jest.spyOn(domainQueries, 'upsertVendorInDB').mockResolvedValueOnce({ id: 'v-sync-1' });
      const resSyncReview = createMockRes();
      await evaluationController.reviewCriterionRemark(
        { params: { id: 'eval-sync-1', refId: 'M1-Q1' }, body: { action: 'APPROVE', reviewer_note: 'Ok' }, user: { role: 'admin', email: 'a@x.com' } },
        resSyncReview,
        jest.fn()
      );
      expect(resSyncReview.statusCode).toBe(200);

      // reviewCriterionRemark: REJECT with whitespace-only reviewer_note -> 400 (line 1762)
      const resBlankReject = createMockRes();
      await evaluationController.reviewCriterionRemark(
        { params: { id: 'eval-1', refId: 'Q1' }, body: { action: 'REJECT', reviewer_note: '   ' }, user: { role: 'admin', email: 'a@x.com' } },
        resBlankReject,
        jest.fn()
      );
      expect(resBlankReject.statusCode).toBe(400);
    });
  });
});
