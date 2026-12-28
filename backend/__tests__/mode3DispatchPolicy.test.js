const {
  MODE3_DISPATCH_POLICY,
  MODE3_MIN_EVAL_SCORE,
  MODE3_BLOCK_REASONS,
  normalizeMode3DispatchPolicy,
  normalizeMode3EvaluationScore,
  evaluateMode3ProcucevVendorPolicy,
} = require('../src/config/constants');
const { validatePayload, VALIDATION_SCHEMAS } = require('../src/config/validationSchemas');
const pool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const storeService = require('../src/services/storeService');
const rfqController = require('../src/controllers/rfqController');
const emailGatewayService = require('../src/services/emailGatewayService');
const geminiService = require('../src/services/geminiService');
const mailerService = require('../src/services/mailerService');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const { INGESTION_OUTCOME } = require('../src/db/emailGatewayQueries');

describe('Mode 3 Procucev Network dispatch/evaluation policy', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('constants & evaluateMode3ProcucevVendorPolicy predicate', () => {
    test('normalizes dispatch policy defaulting to direct_send_and_evaluate', () => {
      expect(MODE3_MIN_EVAL_SCORE).toBe(80);
      expect(normalizeMode3DispatchPolicy('evaluate_and_send')).toBe(MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND);
      expect(normalizeMode3DispatchPolicy('  EVALUATE_AND_SEND ')).toBe(MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND);
      expect(normalizeMode3DispatchPolicy('direct_send_and_evaluate')).toBe(MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE);
      expect(normalizeMode3DispatchPolicy(undefined)).toBe(MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE);
      expect(normalizeMode3DispatchPolicy('unknown')).toBe(MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE);
    });

    test('preserves numeric 0 and treats null/undefined/blank/boolean/pending as not evaluated', () => {
      expect(normalizeMode3EvaluationScore(0)).toBe(0);
      expect(normalizeMode3EvaluationScore('0', 'Disqualified')).toBe(0);
      expect(normalizeMode3EvaluationScore(80)).toBe(80);
      expect(normalizeMode3EvaluationScore(80.6)).toBe(81);
      expect(normalizeMode3EvaluationScore(null)).toBeNull();
      expect(normalizeMode3EvaluationScore(undefined)).toBeNull();
      expect(normalizeMode3EvaluationScore('')).toBeNull();
      expect(normalizeMode3EvaluationScore('   ')).toBeNull();
      expect(normalizeMode3EvaluationScore(true)).toBeNull();
      expect(normalizeMode3EvaluationScore(-5)).toBeNull();
      expect(normalizeMode3EvaluationScore(NaN)).toBeNull();
      expect(normalizeMode3EvaluationScore(0, 'Pending')).toBeNull();
      expect(normalizeMode3EvaluationScore(95, 'in_progress')).toBeNull();
      expect(normalizeMode3EvaluationScore(85, 'not evaluated')).toBeNull();
    });

    test('enforces exact 6-cell truth table with strict score > 80 threshold', () => {
      const directRfq = { sourcingMode: 'mode_3', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE };
      const evalFirstRfq = { sourcingMode: 'mode_3', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND };

      // direct_send_and_evaluate: not evaluated
      expect(evaluateMode3ProcucevVendorPolicy({ rfq: directRfq, evaluationScore: null, isProcucevNetwork: true })).toMatchObject({
        scoped: true,
        isEvaluated: false,
        score: null,
        passedThreshold: false,
        canViewRfq: true,
        shouldDispatchInvite: true,
        canSubmitQuote: false,
        blockReason: MODE3_BLOCK_REASONS.EVALUATION_REQUIRED,
      });

      // direct_send_and_evaluate: score 0, 79, 80 all fail (strict > 80)
      for (const score of [0, 79, 80]) {
        expect(evaluateMode3ProcucevVendorPolicy({ rfq: directRfq, evaluationScore: score, isProcucevNetwork: true })).toMatchObject({
          scoped: true,
          isEvaluated: true,
          score,
          passedThreshold: false,
          canViewRfq: false,
          shouldDispatchInvite: false,
          canSubmitQuote: false,
          blockReason: MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD,
        });
      }

      // direct_send_and_evaluate: score 81 passes
      expect(evaluateMode3ProcucevVendorPolicy({ rfq: directRfq, evaluationScore: 81, isProcucevNetwork: true })).toMatchObject({
        scoped: true,
        isEvaluated: true,
        score: 81,
        passedThreshold: true,
        canViewRfq: true,
        shouldDispatchInvite: true,
        canSubmitQuote: true,
        blockReason: null,
      });

      // evaluate_and_send: not evaluated
      expect(evaluateMode3ProcucevVendorPolicy({ rfq: evalFirstRfq, evaluationScore: undefined, isProcucevNetwork: true })).toMatchObject({
        scoped: true,
        isEvaluated: false,
        score: null,
        passedThreshold: false,
        canViewRfq: false,
        shouldDispatchInvite: false,
        canSubmitQuote: false,
        blockReason: MODE3_BLOCK_REASONS.EVALUATION_REQUIRED,
      });

      // evaluate_and_send: score 0, 80 fail
      for (const score of [0, 80]) {
        expect(evaluateMode3ProcucevVendorPolicy({ rfq: evalFirstRfq, evaluationScore: score, isProcucevNetwork: true })).toMatchObject({
          scoped: true,
          isEvaluated: true,
          score,
          passedThreshold: false,
          canViewRfq: false,
          shouldDispatchInvite: false,
          canSubmitQuote: false,
          blockReason: MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD,
        });
      }

      // evaluate_and_send: score 81 passes
      expect(evaluateMode3ProcucevVendorPolicy({ rfq: evalFirstRfq, evaluationScore: 81, isProcucevNetwork: true })).toMatchObject({
        scoped: true,
        isEvaluated: true,
        score: 81,
        passedThreshold: true,
        canViewRfq: true,
        shouldDispatchInvite: true,
        canSubmitQuote: true,
        blockReason: null,
      });
    });

    test('leaves Modes 0/1/2, buyer-own private vendors, and legacy mode_3 RFQs without field unrestricted', () => {
      for (const mode of ['mode_0', 'mode_1', 'mode_2']) {
        const res = evaluateMode3ProcucevVendorPolicy({
          rfq: { sourcingMode: mode, mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND },
          evaluationScore: null,
          isProcucevNetwork: true,
        });
        expect(res).toMatchObject({ scoped: false, canViewRfq: true, shouldDispatchInvite: true, canSubmitQuote: true, blockReason: null });
      }

      const privRes = evaluateMode3ProcucevVendorPolicy({
        rfq: { sourcingMode: 'mode_3', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND },
        evaluationScore: 0,
        isProcucevNetwork: false,
      });
      expect(privRes).toMatchObject({ scoped: false, canViewRfq: true, shouldDispatchInvite: true, canSubmitQuote: true, blockReason: null });

      const legacyRes = evaluateMode3ProcucevVendorPolicy({
        rfq: { sourcingMode: 'mode_3' },
        evaluationScore: null,
        isProcucevNetwork: true,
      });
      expect(legacyRes).toMatchObject({ scoped: false, policy: null, canViewRfq: true, shouldDispatchInvite: true, canSubmitQuote: true, blockReason: null });

      // Reads evaluationScore/status from vendor object when explicit params are omitted
      expect(
        evaluateMode3ProcucevVendorPolicy({
          rfq: { sourcingMode: 'mode_3', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND },
          vendor: { evaluationScore: 85, evaluationStatus: 'Approved' },
          isProcucevNetwork: true,
        }).passedThreshold
      ).toBe(true);
    });

    test('validationSchemas accepts valid mode3ProcucevDispatchPolicy enum and rejects invalid values', () => {
      const base = {
        title: 'Mode 3 Policy Validation Test',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_3',
        targetDeliveryDate: '2027-06-01',
        deliveryLocation: 'Pune',
        deliveryPincode: '411001',
      };
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, mode3ProcucevDispatchPolicy: 'direct_send_and_evaluate' }).isValid).toBe(true);
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, mode3ProcucevDispatchPolicy: 'evaluate_and_send' }).isValid).toBe(true);
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, mode3ProcucevDispatchPolicy: 'invalid_policy' }).isValid).toBe(false);
    });
  });

  describe('storeService persistence, invite gating, and async evaluation lookup', () => {
    test('persists default mode3ProcucevDispatchPolicy on new mode_3 RFQs and omits on modes 0/1/2', () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const rfqM3 = storeService.createRFQ({
        title: 'M3 Default Policy',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_3',
      }, { deferPersistence: true, deferVendorPlan: true });
      expect(rfqM3.mode3ProcucevDispatchPolicy).toBe(MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE);

      const rfqM3Eval = storeService.createRFQ({
        title: 'M3 Eval First Policy',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
      }, { deferPersistence: true, deferVendorPlan: true });
      expect(rfqM3Eval.mode3ProcucevDispatchPolicy).toBe(MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND);

      const rfqM1 = storeService.createRFQ({
        title: 'M1 No Policy',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_1',
      }, { deferPersistence: true, deferVendorPlan: true });
      expect(rfqM1.mode3ProcucevDispatchPolicy).toBeUndefined();
    });

    test('_buildRFQVendorInviteTargets and emailRFQToMatchedVendors gate Procucev invites by policy', () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const evalFirstRfq = {
        id: 'rfq-m3-policy-inv',
        rfqNumber: 'RFQ-M3-INV',
        title: 'Policy Invite Gate',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        assignedVendors: [],
      };
      const unevalNet = { id: 'net-uneval', name: 'Uneval Net', email: 'uneval@net.test', source: 'procucev_network', status: 'ACTIVE' };
      const lowNet = { id: 'net-low', name: 'Low Net', email: 'low@net.test', source: 'procucev_network', status: 'ACTIVE', evaluationScore: 80 };
      const passNet = { id: 'net-pass', name: 'Pass Net', email: 'pass@net.test', source: 'procucev_network', status: 'ACTIVE', evaluationScore: 85 };
      const ownPriv = { id: 'own-priv', name: 'Own Priv', email: 'own@priv.test', source: 'buyer_uploaded', isBuyerUploaded: true, status: 'ACTIVE' };

      const targets = storeService._buildRFQVendorInviteTargets(evalFirstRfq, [unevalNet, lowNet, passNet, ownPriv]);
      expect(targets.map((t) => t.vendorId)).toEqual(['net-pass', 'own-priv']);

      const mailSpy = jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: true });
      jest.spyOn(storeService, 'selectVendorsForRFQEmail').mockReturnValue([unevalNet, lowNet, passNet]);
      const sentCount = storeService.emailRFQToMatchedVendors({ ...evalFirstRfq, assignedVendors: [unevalNet, ownPriv] });
      expect(sentCount).toBe(2);
      expect(mailSpy.mock.calls.map((c) => c[0]).sort()).toEqual(['own@priv.test', 'pass@net.test']);
    });

    test('evaluateMode3VendorAccessAsync reads D1 evaluations and falls back on lookup error', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const dbSpy = jest.spyOn(domainQueries, 'getEvaluationsForVendorFromDB').mockResolvedValueOnce([
        { vendorId: 'net-db-1', overallScore: 88, status: 'Approved' },
      ]);
      const rfq = {
        id: 'rfq-m3-db',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
      };
      const vendor = { id: 'net-db-1', name: 'DB Net Vendor', source: 'procucev_network' };
      const okAccess = await storeService.evaluateMode3VendorAccessAsync(rfq, vendor);
      expect(dbSpy).toHaveBeenCalledWith('net-db-1', 20);
      expect(okAccess.canSubmitQuote).toBe(true);
      expect(okAccess.score).toBe(88);

      dbSpy.mockRejectedValueOnce(new Error('D1 transient'));
      const fallbackAccess = await storeService.evaluateMode3VendorAccessAsync(rfq, { ...vendor, evaluationScore: 70 });
      expect(fallbackAccess.canSubmitQuote).toBe(false);
      expect(fallbackAccess.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD);

      // Private vendor skips DB lookup
      dbSpy.mockClear();
      const privAccess = await storeService.evaluateMode3VendorAccessAsync(rfq, { id: 'priv-1', source: 'buyer_uploaded', isBuyerUploaded: true });
      expect(dbSpy).not.toHaveBeenCalled();
      expect(privAccess.canSubmitQuote).toBe(true);
    });
  });

  describe('rfqController visibility & quote submission gates', () => {
    test('canVendorViewRfq enforces direct_send_and_evaluate vs evaluate_and_send strictly for Procucev vendors', () => {
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);
      const directRfq = {
        id: 'rfq-v3-d',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        quotes: [],
      };
      const evalFirstRfq = {
        id: 'rfq-v3-e',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        quotes: [],
      };
      const unevalNet = { id: 'v-net-0', source: 'procucev_network', email: 'u@net.test' };
      const score80Net = { id: 'v-net-80', source: 'procucev_network', email: 's80@net.test', evaluationScore: 80 };
      const score81Net = { id: 'v-net-81', source: 'procucev_network', email: 's81@net.test', evaluationScore: 81 };
      const ownPriv = { id: 'v-own', source: 'buyer_uploaded', isBuyerUploaded: true, email: 'o@priv.test' };

      expect(rfqController.canVendorViewRfq(unevalNet, directRfq)).toBe(true);
      expect(rfqController.canVendorViewRfq(score80Net, directRfq)).toBe(false);
      expect(rfqController.canVendorViewRfq(score81Net, directRfq)).toBe(true);
      expect(rfqController.canVendorViewRfq(ownPriv, directRfq)).toBe(true);

      expect(rfqController.canVendorViewRfq(unevalNet, evalFirstRfq)).toBe(false);
      expect(rfqController.canVendorViewRfq(score80Net, evalFirstRfq)).toBe(false);
      expect(rfqController.canVendorViewRfq(score81Net, evalFirstRfq)).toBe(true);
      expect(rfqController.canVendorViewRfq(ownPriv, evalFirstRfq)).toBe(true);
    });

    test('addQuote blocks unevaluated and score<=80 Procucev vendors with 403 and double-blind message', async () => {
      const targetRfq = {
        id: 'rfq-m3-q',
        rfqNumber: 'RFQ-M3-Q',
        buyerCompany: 'Secret Buyer Corp',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        status: 'Quotes Pending',
        quotes: [],
        assignedVendors: [],
      };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(targetRfq);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);
      jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValue({
        id: 'v-net-uneval',
        name: 'Uneval Network Co',
        email: 'uneval@net.test',
        source: 'procucev_network',
      });
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

      const makeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (payload) => { res.body = payload; return res; };
        return res;
      };

      const res1 = makeRes();
      await rfqController.addQuote(
        { params: { id: 'rfq-m3-q' }, user: { role: 'vendor', email: 'uneval@net.test' }, body: { unitPrice: 100 } },
        res1,
        jest.fn()
      );
      expect(res1.statusCode).toBe(403);
      expect(res1.body.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_REQUIRED);
      expect(res1.body.error).not.toContain('Secret Buyer Corp');

      // score <= 80 cannot view the RFQ either -> 404 (matches canVendorViewRfq double-blind rule)
      storeService.ensureVendorProfileForUser.mockResolvedValue({
        id: 'v-net-80',
        name: 'Score 80 Network Co',
        email: 's80@net.test',
        source: 'procucev_network',
        evaluationScore: 80,
      });
      const res2 = makeRes();
      await rfqController.addQuote(
        { params: { id: 'rfq-m3-q' }, user: { role: 'vendor', email: 's80@net.test' }, body: { unitPrice: 100 } },
        res2,
        jest.fn()
      );
      expect(res2.statusCode).toBe(404);
      expect(res2.body.error).not.toContain('Secret Buyer Corp');

      // When a vendor already submitted a quote (so canViewRfq allows viewing), addQuote returns 403 on score <= 80
      const quotedRfq = {
        ...targetRfq,
        quotes: [{ vendorId: 'v-net-80', vendorEmail: 's80@net.test', unitPrice: 90 }],
      };
      storeService.getRFQByIdAsync.mockResolvedValueOnce(quotedRfq);
      const res3 = makeRes();
      await rfqController.addQuote(
        { params: { id: 'rfq-m3-q' }, user: { role: 'vendor', email: 's80@net.test' }, body: { unitPrice: 100 } },
        res3,
        jest.fn()
      );
      expect(res3.statusCode).toBe(403);
      expect(res3.body.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD);
      expect(res3.body.evaluationScore).toBe(80);
      expect(res3.body.error).not.toContain('Secret Buyer Corp');
    });
  });

  describe('emailGatewayService quote ingestion gate', () => {
    test('blocks emailed quote from unevaluated and score<=80 Procucev vendors on mode_3 without leaking buyer identity', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 500,
        totalPrice: 1000,
        leadTimeDays: 5,
      });
      const submitSpy = jest.spyOn(storeService, 'submitVendorQuoteDurably');
      const rfq = {
        id: 'rfq-m3-email-gate',
        rfqNumber: 'RFQ-M3-EMAIL',
        title: 'Email Policy Test',
        buyerCompany: 'Hidden Buyer Ltd',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        extractedEntities: [{ itemName: 'Pump', quantity: 2, unit: 'Nos' }],
        quotes: [],
      };
      const message = {
        fromAddress: 'net@vendor.test',
        subject: 'Quotation for RFQ-M3-EMAIL',
        bodyText: 'Rate: 500',
        messageId: '<m3-gate@vendor.test>',
      };

      const unevalOut = await emailGatewayService.processVendorQuoteMessage(message, rfq, {
        id: 'vd-net-uneval',
        name: 'Net Uneval',
        email: 'net@vendor.test',
        source: 'procucev_network',
        freeQuotationCredits: 5,
        quotedRfqIds: [],
      });
      expect(unevalOut.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
      expect(unevalOut.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_REQUIRED);
      expect(unevalOut.detail).not.toContain('Hidden Buyer Ltd');
      expect(submitSpy).not.toHaveBeenCalled();

      const lowOut = await emailGatewayService.processVendorQuoteMessage(message, rfq, {
        id: 'vd-net-80',
        name: 'Net Low',
        email: 'net@vendor.test',
        source: 'procucev_network',
        evaluationScore: 80,
        freeQuotationCredits: 5,
        quotedRfqIds: [],
      });
      expect(lowOut.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
      expect(lowOut.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD);
      expect(lowOut.detail).not.toContain('Hidden Buyer Ltd');
      expect(lowOut.detail).not.toContain('80');
      expect(submitSpy).not.toHaveBeenCalled();
    });
  });

  describe('1A-10A spec gap closure tests', () => {
    test('1A & 2A: incomplete/pending eval with score>80 stays blocked; latest completed overrides earlier score', () => {
      const evalFirstRfq = {
        id: 'rfq-1a2a',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
      };
      // Incomplete evaluation even with score 95 stays blocked
      expect(
        evaluateMode3ProcucevVendorPolicy({
          rfq: evalFirstRfq,
          evaluationScore: 95,
          evaluationCompleted: false,
          isProcucevNetwork: true,
        })
      ).toMatchObject({ passedThreshold: false, canViewRfq: false, canDownloadRfq: false, followUpPaused: true });

      // Pending review (< 95% match awaiting Admin/CM) stays blocked
      expect(
        evaluateMode3ProcucevVendorPolicy({
          rfq: evalFirstRfq,
          evaluationScore: 92,
          manualReviewRequired: true,
          isProcucevNetwork: true,
        })
      ).toMatchObject({ passedThreshold: false, pendingReview: true, canViewRfq: false, followUpPaused: true });

      // Latest completed 75 overrides earlier 90 -> blocked
      const vendor = { id: 'vd-latest-1', source: 'procucev_network' };
      const res90to75 = storeService.evaluateMode3VendorAccess(evalFirstRfq, vendor, {
        evalRows: [
          { id: 'ev-1', vendorId: 'vd-latest-1', overallScore: 90, status: 'Approved', updatedAt: '2026-12-01T10:00:00Z' },
          { id: 'ev-2', vendorId: 'vd-latest-1', overallScore: 75, status: 'Disqualified', updatedAt: '2026-12-10T10:00:00Z' },
        ],
      });
      expect(res90to75.passedThreshold).toBe(false);
      expect(res90to75.score).toBe(75);

      // Latest completed 85 overrides earlier 70 -> unlocked
      const res70to85 = storeService.evaluateMode3VendorAccess(evalFirstRfq, vendor, {
        evalRows: [
          { id: 'ev-1', vendorId: 'vd-latest-1', overallScore: 70, status: 'Disqualified', updatedAt: '2026-12-01T10:00:00Z' },
          { id: 'ev-2', vendorId: 'vd-latest-1', overallScore: 85, status: 'Approved', updatedAt: '2026-12-10T10:00:00Z' },
        ],
      });
      expect(res70to85.passedThreshold).toBe(true);
      expect(res70to85.score).toBe(85);
    });

    test('3A & 9A: deferred release sends invite ONCE (85->90 no duplicate) and skips past-deadline RFQs', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const inviteSpy = jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: true });
      const chaserSpy = jest.spyOn(rfqChaserScheduler, 'scheduleRFQChasers').mockImplementation(() => {});
      const vendor = { id: 'vd-rel-1', name: 'Rel Vendor', email: 'rel@net.test', source: 'procucev_network', status: 'ACTIVE', evaluationScore: 85 };
      const openRfq = {
        id: 'rfq-rel-open',
        rfqNumber: 'RFQ-REL-OPEN',
        title: 'Open Eval First',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        status: 'Quotes Pending',
        targetDeliveryDate: '2099-06-01',
        assignedVendors: [{ id: 'vd-rel-1', email: 'rel@net.test' }],
      };
      const expiredRfq = {
        ...openRfq,
        id: 'rfq-rel-exp',
        rfqNumber: 'RFQ-REL-EXP',
        targetDeliveryDate: '2020-01-01',
        assignedVendors: [{ id: 'vd-rel-1', email: 'rel@net.test' }],
      };
      const origVendors = storeService.vendors;
      const origRfqs = storeService.rfqs;
      try {
        storeService.vendors = [vendor, ...origVendors];
        storeService.rfqs = [openRfq, expiredRfq, ...origRfqs];

        const first = await storeService.releaseMode3VendorInvitesIfEligible('vd-rel-1', { trigger: 'admin_cm_override' });
        expect(first.releasedCount).toBe(1);
        expect(inviteSpy).toHaveBeenCalledTimes(1);
        expect(inviteSpy.mock.calls[0][1].rfq.id).toBe('rfq-rel-open');
        expect(chaserSpy).toHaveBeenCalledTimes(1);

        // Subsequent score edit 85 -> 90 sends 0 duplicate invites
        vendor.evaluationScore = 90;
        const second = await storeService.releaseMode3VendorInvitesIfEligible('vd-rel-1', { trigger: 'admin_cm_override' });
        expect(second.releasedCount).toBe(0);
        expect(inviteSpy).toHaveBeenCalledTimes(1);
      } finally {
        storeService.vendors = origVendors;
        storeService.rfqs = origRfqs;
      }
    });

    test('4A & 5A: double-blind eval-request, teaser email (no BOQ), and generic rejection reply (no 80/buyer)', () => {
      const evalEmail = mailerService.buildMode3EvalRequestEmail({
        to: 'net@vendor.test',
        recipientName: 'Net Partner',
      });
      expect(evalEmail.html).toContain('/vendor/qualification-form');
      expect(evalEmail.html).not.toContain('RFQ-');
      expect(evalEmail.html).not.toContain('Secret Buyer');

      const teaserEmail = mailerService.buildMode3TeaserInviteEmail('net@vendor.test', {
        rfq: { rfqNumber: 'RFQ-TEASE-1', buyerCompany: 'Secret Buyer', extractedEntities: [{ itemName: 'Secret Pump', quantity: 5 }] },
        vendor: { id: 'vd-t', source: 'procucev_network' },
      });
      expect(teaserEmail.html).toContain('No BOQ attachment');
      expect(teaserEmail.html).not.toContain('Secret Pump');
      expect(teaserEmail.html).not.toContain('Secret Buyer');

      const rejEmail = mailerService.buildMode3GenericRejectionEmail({
        to: 'net@vendor.test',
        rfqNumber: 'RFQ-REJ-1',
      });
      expect(rejEmail.html).not.toContain('80');
      expect(rejEmail.html).not.toContain('Secret Buyer');
    });

    test('4A, 5A & 7A: emailRFQToMatchedVendors sends eval-request (eval_first) & teaser (direct); unlockRFQForVendor returns 403 w/ 0 credits', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const evalReqSpy = jest.spyOn(mailerService, 'sendMode3EvalRequestEmail').mockResolvedValue({ sent: true });
      const inviteSpy = jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: true });
      const unevalNet = { id: 'vd-e-0', name: 'Uneval', email: 'e0@net.test', source: 'procucev_network', status: 'ACTIVE', freeQuotationCredits: 5 };
      jest.spyOn(storeService, 'selectVendorsForRFQEmail').mockReturnValue([unevalNet]);

      const evalFirstRfq = {
        id: 'rfq-ef-4a',
        rfqNumber: 'RFQ-EF-4A',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        assignedVendors: [],
      };
      storeService.emailRFQToMatchedVendors(evalFirstRfq);
      expect(evalReqSpy).toHaveBeenCalledTimes(1);
      expect(inviteSpy).not.toHaveBeenCalled();

      // Re-running does not send duplicate eval-request email
      storeService.emailRFQToMatchedVendors(evalFirstRfq);
      expect(evalReqSpy).toHaveBeenCalledTimes(1);

      // Direct Send & Evaluate sets mode3TeaserOnly: true
      const directRfq = {
        id: 'rfq-ds-5a',
        rfqNumber: 'RFQ-DS-5A',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        assignedVendors: [],
      };
      storeService.emailRFQToMatchedVendors(directRfq);
      expect(inviteSpy).toHaveBeenCalledTimes(1);
      expect(inviteSpy.mock.calls[0][1].mode3TeaserOnly).toBe(true);

      // 7A: unlockRFQForVendor returns 403 with creditCharged: 0 before score > 80
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(unevalNet);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(directRfq);
      const unlockRes = await storeService.unlockRFQForVendor('vd-e-0', 'rfq-ds-5a');
      expect(unlockRes.success).toBe(false);
      expect(unlockRes.statusCode).toBe(403);
      expect(unlockRes.creditCharged).toBe(0);
      expect(unlockRes.blockReason).toBe(MODE3_BLOCK_REASONS.EVALUATION_REQUIRED);
    });

    test('8A: emailGatewayService sends generic X-Procucev-System rejection email without leaking 80 or buyer name', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const rejMailSpy = jest.spyOn(mailerService, 'sendMode3GenericRejectionEmail').mockResolvedValue({ sent: true });
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 100, totalPrice: 100 });
      const rfq = {
        id: 'rfq-8a-mail',
        rfqNumber: 'RFQ-8A',
        buyerCompany: 'Hidden Corp 8A',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        extractedEntities: [{ itemName: 'Valve', quantity: 1, unit: 'Nos' }],
        quotes: [],
      };
      const out = await emailGatewayService.processVendorQuoteMessage(
        { fromAddress: 'fail@net.test', subject: 'Quote RFQ-8A', bodyText: '100', messageId: '<8a@net.test>' },
        rfq,
        { id: 'vd-8a', name: 'Fail Net', email: 'fail@net.test', source: 'procucev_network', evaluationScore: 72, freeQuotationCredits: 5, quotedRfqIds: [] }
      );
      expect(out.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
      expect(out.detail).not.toContain('80');
      expect(out.detail).not.toContain('Hidden Corp 8A');
      expect(rejMailSpy).toHaveBeenCalledTimes(1);
    });

    test('10A: follow-up scheduler skips unevaluated/<=80 Procucev vendors in both modes', () => {
      const rfq = {
        id: 'rfq-10a',
        rfqNumber: 'RFQ-10A',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
      };
      const unevalNet = { id: 'vd-10a-u', name: 'Uneval', email: 'u@net.test', phone: '9876543210', source: 'procucev_network' };
      const lowNet = { id: 'vd-10a-l', name: 'Low', email: 'l@net.test', phone: '9876543211', source: 'procucev_network', evaluationScore: 80 };
      const evalAccessU = storeService.evaluateMode3VendorAccess(rfq, unevalNet);
      const evalAccessL = storeService.evaluateMode3VendorAccess(rfq, lowNet);
      expect(evalAccessU.followUpPaused).toBe(true);
      expect(evalAccessL.followUpPaused).toBe(true);
      expect(() => rfqChaserScheduler.scheduleVendorChaser(rfq, unevalNet)).not.toThrow();
      expect(() => rfqChaserScheduler.scheduleRFQChasers(rfq, [unevalNet, lowNet])).not.toThrow();

      // Buyer-facing followUpData shows Awaiting Evaluation in evaluate_and_send
      const efRfq = {
        id: 'rfq-10a-ef',
        rfqNumber: 'RFQ-10A-EF',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        createdAt: '2026-12-27T10:00:00Z',
        followUpData: {
          rfqNumber: 'RFQ-10A-EF',
          vendors: [{ vendorId: 'vd-10a-u', vendorName: 'Uneval', source: 'procucev_network' }],
        },
        quotes: [],
      };
      const dbMap = new Map([['vd-10a-u', unevalNet]]);
      const redacted = rfqController.applyBuyerVendorContactVisibility(efRfq, { role: 'buyer', email: 'b@corp.test' }, dbMap);
      expect(redacted.followUpData.vendors[0].evaluationGateStatus).toBe('Awaiting Evaluation');

      // Legacy mode_3 RFQ without mode3ProcucevDispatchPolicy bypasses ALL new gates
      const legacyRfq = { ...efRfq, id: 'rfq-legacy', rfqNumber: 'RFQ-LEGACY', mode3ProcucevDispatchPolicy: undefined };
      expect(storeService.evaluateMode3VendorAccess(legacyRfq, unevalNet)).toMatchObject({
        scoped: false,
        canDownloadRfq: true,
        followUpPaused: false,
        awaitingEvaluationLabel: null,
      });
      const legacyRedacted = rfqController.applyBuyerVendorContactVisibility(legacyRfq, { role: 'buyer', email: 'b@corp.test' }, dbMap);
      expect(legacyRedacted.followUpData.vendors[0].evaluationGateStatus).toBeUndefined();
    });

    test('2A, 3A & 9A: IST end-of-day deadline, direct_send_and_evaluate deferred chaser resumption, and DB-backed atomic claim', async () => {
      // IST end-of-day boundary for 2026-12-28 is 2026-12-28T18:29:59.999Z
      expect(storeService.isRfqDeadlinePassedOrClosed({ status: 'Quotes Pending', targetDeliveryDate: '2026-12-28' }, Date.parse('2026-12-28T18:00:00.000Z'))).toBe(false);
      expect(storeService.isRfqDeadlinePassedOrClosed({ status: 'Quotes Pending', targetDeliveryDate: '2026-12-28' }, Date.parse('2026-12-28T19:00:00.000Z'))).toBe(true);
      expect(storeService.isRfqDeadlinePassedOrClosed({ status: 'Cancelled', targetDeliveryDate: '2099-01-01' })).toBe(true);
      expect(storeService.isRfqDeadlinePassedOrClosed({ status: 'Awarded', targetDeliveryDate: '2099-01-01' })).toBe(true);

      // Direct Send & Evaluate resumes paused chasers and sends full invite once vendor reaches > 80
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const vendor = { id: 'vd-ds-res', name: 'DS Res', email: 'dsres@net.test', source: 'procucev_network', status: 'ACTIVE', evaluationScore: 86 };
      const dsRfq = {
        id: 'rfq-ds-res',
        rfqNumber: 'RFQ-DS-RES',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        status: 'Quotes Pending',
        targetDeliveryDate: '2099-06-01',
        assignedVendors: [{ id: 'vd-ds-res', email: 'dsres@net.test' }],
      };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
      const dbRfqsSpy = jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue([dsRfq]);
      jest.spyOn(domainQueries, 'getEvaluationsForVendorFromDB').mockResolvedValue([
        { id: 'ev-ds-1', vendorId: 'vd-ds-res', overallScore: 86, status: 'Approved', updatedAt: '2026-12-28T10:00:00Z' },
      ]);
      const claimSpy = jest.spyOn(storeService, 'updateRFQDurably').mockImplementation(async (_id, updater) => {
        const patch = updater(dsRfq);
        if (patch) Object.assign(dsRfq, patch);
        return dsRfq;
      });
      const inviteSpy = jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: true });
      const chaserSpy = jest.spyOn(rfqChaserScheduler, 'scheduleRFQChasers').mockImplementation(() => {});

      const first = await storeService.releaseMode3VendorInvitesIfEligible('vd-ds-res', { trigger: 'admin_cm_override' });
      expect(dbRfqsSpy).toHaveBeenCalledWith(null, 500);
      expect(claimSpy).toHaveBeenCalledTimes(1);
      expect(first.releasedCount).toBe(1);
      expect(inviteSpy).toHaveBeenCalledTimes(1);
      expect(inviteSpy.mock.calls[0][1].mode3TeaserOnly).toBeUndefined();
      expect(chaserSpy).toHaveBeenCalledTimes(1);

      // Re-run (e.g., 86 -> 92 or concurrent race) sends 0 duplicate invites/chasers
      const second = await storeService.releaseMode3VendorInvitesIfEligible('vd-ds-res', { trigger: 'admin_cm_override' });
      expect(second.releasedCount).toBe(0);
      expect(inviteSpy).toHaveBeenCalledTimes(1);
      expect(chaserSpy).toHaveBeenCalledTimes(1);
    });

    test('coverage: exercises remaining branches across mailerService, rfqController, storeService, and rfqChaserScheduler', async () => {
      // mailerService Mode 3 builder fallbacks & teaser send path
      const evalEmpty = mailerService.buildMode3EvalRequestEmail();
      expect(evalEmpty.html).toContain('Hello,');
      const evalNoRecip = mailerService.buildMode3EvalRequestEmail({ to: 'a@net.test', vendorName: 'VendorX' });
      expect(evalNoRecip.html).toContain('VendorX');
      const rejWithRecip = mailerService.buildMode3GenericRejectionEmail({ to: 'a@net.test', recipientName: 'Alice' });
      expect(rejWithRecip.html).toContain('Alice');
      expect(rejWithRecip.html).not.toContain('regarding enquiry');
      const teaserEmpty = mailerService.buildMode3TeaserInviteEmail('a@net.test');
      expect(teaserEmpty.text).toContain('Dear Partner');
      const teaserRecip = mailerService.buildMode3TeaserInviteEmail('a@net.test', { recipientName: 'Bob', rfq: { rfqNumber: 'RFQ-T2' } });
      expect(teaserRecip.text).toContain('Dear Bob');
      const origEnv = process.env.NODE_ENV;
      try {
        process.env.NODE_ENV = 'test';
        const teaserSend = await mailerService.sendRfqInviteEmail('a@net.test', { mode3TeaserOnly: true, rfq: { rfqNumber: 'RFQ-T3' } });
        expect(teaserSend.sent).toBe(false);
      } finally {
        process.env.NODE_ENV = origEnv;
      }

      // rfqController downloadRFQ & generateEmailPreview Mode 3 403 branches + respondToVendorUnlockFailure + applyVendorBuyerPrivacy
      const makeRes = () => {
        const res = { statusCode: 200, body: null };
        res.status = (code) => { res.statusCode = code; return res; };
        res.json = (payload) => { res.body = payload; return res; };
        return res;
      };
      const m3Rfq = {
        id: 'rfq-m3-cov',
        rfqNumber: 'RFQ-M3-COV',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
        status: 'Quotes Pending',
        quotes: [],
        assignedVendors: [],
      };
      const unevalNet = { id: 'vd-cov-u', name: 'Cov U', email: 'covu@net.test', source: 'procucev_network' };
      const lowNet = { id: 'vd-cov-l', name: 'Cov L', email: 'covl@net.test', source: 'procucev_network', evaluationScore: 70 };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce(null);
      const dl404 = makeRes();
      await rfqController.downloadRFQ({ params: { id: 'missing' }, user: { role: 'vendor', email: 'covu@net.test' } }, dl404, jest.fn());
      expect(dl404.statusCode).toBe(404);

      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(m3Rfq);
      jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValue(unevalNet);
      const dl403 = makeRes();
      await rfqController.downloadRFQ({ params: { id: 'rfq-m3-cov' }, user: { role: 'vendor', email: 'covu@net.test' } }, dl403, jest.fn());
      expect(dl403.statusCode).toBe(403);
      expect(dl403.body.evaluationRequired).toBe(true);
      expect(dl403.body.creditCharged).toBe(0);

      jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValue(lowNet);
      const dl403Low = makeRes();
      await rfqController.downloadRFQ({ params: { id: 'rfq-m3-cov' }, user: { role: 'vendor', email: 'covl@net.test' } }, dl403Low, jest.fn());
      expect(dl403Low.statusCode).toBe(403);
      expect(dl403Low.body.evaluationScoreBelowThreshold).toBe(true);

      const prev403 = makeRes();
      await rfqController.generateEmailPreview({ params: { id: 'rfq-m3-cov' }, query: {}, user: { role: 'vendor', email: 'covl@net.test' } }, prev403, jest.fn());
      expect(prev403.statusCode).toBe(403);

      jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValue(unevalNet);
      const prev403Eval = makeRes();
      await rfqController.generateEmailPreview({ params: { id: 'rfq-m3-cov' }, query: {}, user: { role: 'vendor', email: 'covu@net.test' } }, prev403Eval, jest.fn());
      expect(prev403Eval.statusCode).toBe(403);
      expect(prev403Eval.body.evaluationRequired).toBe(true);

      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce(null);
      const prev404 = makeRes();
      await rfqController.generateEmailPreview({ params: { id: 'missing' }, query: {}, user: { role: 'vendor', email: 'covu@net.test' } }, prev404, jest.fn());
      expect(prev404.statusCode).toBe(404);

      const sanitized = rfqController.applyVendorBuyerPrivacy(m3Rfq, unevalNet);
      expect(sanitized.mode3EvaluationRequired).toBe(true);
      expect(sanitized.canDownloadRfq).toBe(false);

      // storeService releaseMode3VendorInvitesIfEligible edge branches (missing vendor, private, DB error fallback, non-matching policy, already-claimed)
      expect((await storeService.releaseMode3VendorInvitesIfEligible(null)).releasedCount).toBe(0);
      expect((await storeService.releaseMode3VendorInvitesIfEligible('missing-v')).releasedCount).toBe(0);
      expect(storeService.isRfqDeadlinePassedOrClosed(null)).toBe(true);
      expect(storeService.isRfqDeadlinePassedOrClosed({ status: 'Quotes Pending', targetDeliveryDate: 'invalid-date' })).toBe(false);
      expect(storeService.resolveMode3VendorEvaluation(null).score).toBeNull();

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ ...lowNet, id: 'vd-cov-db' });
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockRejectedValueOnce(new Error('DB transient'));
      const origRfqs = storeService.rfqs;
      try {
        storeService.rfqs = [
          { ...m3Rfq, id: 'rfq-m3-skip-1', mode3ProcucevDispatchPolicy: 'invalid' },
          { ...m3Rfq, id: 'rfq-m3-skip-2', assignedVendors: [{ id: 'other' }] },
          { ...m3Rfq, id: 'rfq-m3-skip-3', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND, assignedVendors: [{ id: 'vd-cov-db' }] },
          { ...m3Rfq, id: 'rfq-m3-skip-4', mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND, mode3InviteDispatchedVendorIds: ['vd-cov-db'], assignedVendors: [{ id: 'vd-cov-db' }] },
        ];
        jest.spyOn(domainQueries, 'getEvaluationsForVendorFromDB').mockResolvedValue([
          { id: 'ev-low', vendorId: 'vd-cov-db', overallScore: 70, status: 'Disqualified', updatedAt: '2026-12-28T10:00:00Z' },
        ]);
        const skipRes = await storeService.releaseMode3VendorInvitesIfEligible('vd-cov-db');
        expect(skipRes.releasedCount).toBe(0);
        expect(skipRes.skippedCount).toBeGreaterThanOrEqual(2);
      } finally {
        storeService.rfqs = origRfqs;
      }

      // storeService unlockRFQForVendor low score branch
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(lowNet);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(m3Rfq);
      const lowUnlock = await storeService.unlockRFQForVendor('vd-cov-l', 'rfq-m3-cov');
      expect(lowUnlock.statusCode).toBe(403);
      expect(lowUnlock.evaluationScoreBelowThreshold).toBe(true);

      // storeService emailRFQToMatchedVendors eval-request path for assignedVendors + mailer failure
      jest.spyOn(mailerService, 'sendMode3EvalRequestEmail').mockResolvedValue({ sent: true });
      jest.spyOn(storeService, 'selectVendorsForRFQEmail').mockReturnValue([]);
      const efAssignedRfq = {
        id: 'rfq-ef-asg',
        rfqNumber: 'RFQ-EF-ASG',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        assignedVendors: [{ ...unevalNet, id: 'vd-ef-asg', email: 'efasg@net.test' }],
      };
      expect(storeService.emailRFQToMatchedVendors(efAssignedRfq)).toBe(0);

      // rfqChaserScheduler Mode 3 paused branches under non-test NODE_ENV
      const savedNodeEnv = process.env.NODE_ENV;
      const savedSms = process.env.CHASER_SMS_ENABLED;
      const savedWa = process.env.CHASER_WHATSAPP_ENABLED;
      try {
        process.env.NODE_ENV = 'production';
        process.env.CHASER_SMS_ENABLED = 'true';
        process.env.CHASER_WHATSAPP_ENABLED = 'true';
        const efRfq = { ...m3Rfq, mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND, quotes: [] };
        const netVendor = { ...unevalNet, phone: '9876543210' };
        const waRes = await rfqChaserScheduler._dispatchWhatsApp(efRfq, netVendor);
        expect(waRes.reason).toBe('mode3_evaluation_pending');
        const smsRes = await rfqChaserScheduler._dispatchSms(efRfq, netVendor);
        expect(smsRes.reason).toBe('mode3_evaluation_pending');
        const mailRes = await rfqChaserScheduler._dispatchReminderEmail(efRfq, netVendor);
        expect(mailRes.reason).toBe('mode3_evaluation_pending');
        const obdVoiceService = require('../src/services/obdVoiceService');
        const obdCallRules = require('../src/services/obdCallRules');
        jest.spyOn(obdVoiceService, 'isConfigured').mockReturnValue(true);
        const origAutoCallsEnv = process.env.OBD_AUTO_REMINDER_CALLS;
        process.env.OBD_AUTO_REMINDER_CALLS = 'true';
        jest.spyOn(obdCallRules, 'getRules').mockReturnValue({ rules: [], error: null });
        jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({ window: {}, error: null });
        try {
          const callRes = await rfqChaserScheduler._prepareCall(efRfq, netVendor);
          expect(callRes.result.reason).toBe('mode3_evaluation_pending');
        } finally {
          if (origAutoCallsEnv === undefined) delete process.env.OBD_AUTO_REMINDER_CALLS; else process.env.OBD_AUTO_REMINDER_CALLS = origAutoCallsEnv;
        }
        // Cover _isMode3FollowUpPaused / _isMode3FollowUpPausedSync error catch paths
        jest.spyOn(storeService, 'evaluateMode3VendorAccessAsync').mockRejectedValueOnce(new Error('boom'));
        const errWaRes = await rfqChaserScheduler._dispatchWhatsApp(efRfq, { ...netVendor, phone: null });
        expect(errWaRes.skipped).toBe(true);
        jest.spyOn(storeService, 'evaluateMode3VendorAccess').mockImplementationOnce(() => { throw new Error('sync boom'); });
        expect(() => rfqChaserScheduler.scheduleVendorChaser(efRfq, netVendor)).not.toThrow();

        // Cover _isMode3FollowUpPaused / _isMode3FollowUpPausedSync passing (>80) + missing helper fallback + null rfq
        const passVendor = { ...netVendor, id: 'vd-pass-ch', evaluationScore: 90 };
        const passWa = await rfqChaserScheduler._dispatchWhatsApp(efRfq, { ...passVendor, phone: null });
        expect(passWa.skipped).toBe(true);
        const origAsyncFn = storeService.evaluateMode3VendorAccessAsync;
        const origSyncFn = storeService.evaluateMode3VendorAccess;
        try {
          storeService.evaluateMode3VendorAccessAsync = undefined;
          const fallbackWa = await rfqChaserScheduler._dispatchWhatsApp(efRfq, { ...netVendor, phone: null });
          expect(fallbackWa.reason).toBe('mode3_evaluation_pending');
          storeService.evaluateMode3VendorAccess = undefined;
          const noFnWa = await rfqChaserScheduler._dispatchWhatsApp(efRfq, { ...netVendor, phone: null });
          expect(noFnWa.skipped).toBe(true);
          expect(() => rfqChaserScheduler.scheduleVendorChaser(efRfq, netVendor)).not.toThrow();
        } finally {
          storeService.evaluateMode3VendorAccessAsync = origAsyncFn;
          storeService.evaluateMode3VendorAccess = origSyncFn;
        }
        // Cover non-Mode-3 & missing-policy branches in scheduler
        expect(() => rfqChaserScheduler.scheduleRFQChasers({ id: 'r1', sourcingMode: 'mode_3' }, [netVendor])).not.toThrow();
        expect(() => rfqChaserScheduler.scheduleRFQChasers(efRfq, [netVendor])).not.toThrow();
      } finally {
        process.env.NODE_ENV = savedNodeEnv;
        if (savedSms === undefined) delete process.env.CHASER_SMS_ENABLED; else process.env.CHASER_SMS_ENABLED = savedSms;
        if (savedWa === undefined) delete process.env.CHASER_WHATSAPP_ENABLED; else process.env.CHASER_WHATSAPP_ENABLED = savedWa;
      }

      // Extra storeService branches: resolveMode3VendorEvaluation tie-break & PENDING_REVIEW breakdown, updateRFQDurably null-updater, mailer rejections
      const tieRes = storeService.resolveMode3VendorEvaluation({ id: 'vd-tie' }, [
        { id: 'ev-a', vendorId: 'vd-tie', overallScore: 88, status: 'Approved', updated_at: '2026-12-01T00:00:00Z', questionBreakdown: [{ remark_status: 'PENDING_REVIEW' }] },
        { id: 'ev-b', vendorId: 'vd-tie', overallScore: 91, status: 'Approved', updated_at: '2026-12-01T00:00:00Z' },
      ]);
      expect(tieRes.score).toBe(91);
      const pendingBreak = storeService.resolveMode3VendorEvaluation({ id: 'vd-pr' }, [
        { id: 'ev-p', vendorId: 'vd-pr', overallScore: 92, status: 'Approved', questionBreakdown: [{ remark_status: 'PENDING_REVIEW' }] },
      ]);
      expect(pendingBreak.pendingReview).toBe(true);
      expect(storeService.resolveMode3VendorEvaluation({ id: '', evaluationScore: 77 }).score).toBe(77);

      // In-memory updateRFQDurably null updater returns previous unchanged
      const origRfqsMem = storeService.rfqs;
      try {
        storeService.rfqs = [{ id: 'rfq-null-upd', rfqNumber: 'RFQ-NULL-UPD', quotes: [] }];
        const unchanged = await storeService.updateRFQDurably('rfq-null-upd', () => null);
        expect(unchanged.id).toBe('rfq-null-upd');
      } finally {
        storeService.rfqs = origRfqsMem;
      }

      // releaseMode3VendorInvitesIfEligible handles updateRFQDurably returning claim=false + mailer failures + email match
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const emailVendor = { id: 'vd-em-1', name: 'EM1', email: 'em1@net.test', source: 'procucev_network', status: 'ACTIVE', evaluationScore: 90 };
      const emRfq = {
        id: 'rfq-em-1',
        rfqNumber: 'RFQ-EM-1',
        sourcingMode: 'mode_3',
        mode3ProcucevDispatchPolicy: MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
        status: 'Quotes Pending',
        targetDeliveryDate: '2099-06-01',
        assignedVendors: [{ email: 'em1@net.test' }],
      };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(emailVendor);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue([emRfq]);
      jest.spyOn(domainQueries, 'getEvaluationsForVendorFromDB').mockResolvedValue([
        { id: 'ev-em-1', vendorId: 'vd-em-1', overallScore: 90, status: 'Approved', updatedAt: '2026-12-28T10:00:00Z' },
      ]);
      jest.spyOn(storeService, 'updateRFQDurably').mockImplementation(async (_id, updater) => {
        updater({ ...emRfq, mode3InviteDispatchedVendorIds: ['vd-em-1'] });
        return emRfq;
      });
      const alreadyClaimed = await storeService.releaseMode3VendorInvitesIfEligible('vd-em-1');
      expect(alreadyClaimed.releasedCount).toBe(0);
      expect(alreadyClaimed.skippedCount).toBe(1);

      storeService.updateRFQDurably.mockImplementation(async (_id, updater) => {
        const patch = updater(emRfq);
        return { ...emRfq, ...(patch || {}) };
      });
      jest.spyOn(mailerService, 'sendRfqInviteEmail').mockRejectedValueOnce(new Error('mail down'));
      jest.spyOn(rfqChaserScheduler, 'scheduleRFQChasers').mockImplementation(() => {});
      const relFailMail = await storeService.releaseMode3VendorInvitesIfEligible('vd-em-1');
      expect(relFailMail.releasedCount).toBe(1);

      storeService.updateRFQDurably.mockRejectedValueOnce(new Error('claim fail'));
      const claimErr = await storeService.releaseMode3VendorInvitesIfEligible('vd-em-1');
      expect(claimErr.releasedCount).toBe(0);
    });
  });
});
