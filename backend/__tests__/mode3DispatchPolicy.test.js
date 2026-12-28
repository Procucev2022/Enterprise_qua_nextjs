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
      expect(dbSpy).toHaveBeenCalledWith('net-db-1', 1);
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
      expect(submitSpy).not.toHaveBeenCalled();
    });
  });
});
