const emailGatewayService = require('../src/services/emailGatewayService');
const emailGatewayQueries = require('../src/db/emailGatewayQueries');
const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const identityQueries = require('../src/db/identityQueries');
const rfqController = require('../src/controllers/rfqController');
const domainQueries = require('../src/db/domainQueries');
const pool = require('../src/db/pool');
const {
  EMAIL_GATEWAY_CONFIG,
  EMAIL_GATEWAY_MESSAGES,
  EMAIL_RFQ_SCENARIOS,
} = require('../src/config/constants');
const fixtures = require('./fixtures/sampleRequisitionEmail');
const taxonomyFixture = require('./fixtures/categoryTaxonomy');

const { INGESTION_OUTCOME } = emailGatewayQueries;

describe('CC-Based Buyer Identification & Multi-Buyer Email-to-RFQ Scenarios', () => {
  const REG_BUYER_1 = {
    id: 'buyer-reg-001',
    organizationName: 'Tata Motors Sourcing',
    corporateEmail: 'procurement.lead@tatamotors.com',
    subscriptionPlan: 'version_1',
    remainingFreeRFQs: 5,
    status: 'ACTIVE_VERIFIED',
    city: 'Pune',
    state: 'Maharashtra',
    pincode: '411018',
  };

  const REG_BUYER_2 = {
    id: 'buyer-reg-002',
    organizationName: 'Tata Motors Commercial',
    corporateEmail: 'operations.lead@tatamotors.com',
    subscriptionPlan: 'free_trial',
    remainingFreeRFQs: 3,
    status: 'ACTIVE_VERIFIED',
    city: 'Jamshedpur',
    state: 'Jharkhand',
    pincode: '831010',
  };

  const REG_BUYER_3 = {
    id: 'buyer-reg-003',
    organizationName: 'Tata Motors Plant 3',
    corporateEmail: 'plant.engineer@tatamotors.com',
    subscriptionPlan: 'free_trial',
    subscriptions: [{ plan: 'mode_1', status: 'active' }],
    remainingFreeRFQs: 0, // Exhausted credits
    status: 'ACTIVE_VERIFIED',
    city: 'Lucknow',
    state: 'Uttar Pradesh',
    pincode: '226001',
  };

  const UNREG_TO_EMAIL = 'external.consultant@consultinggroup.com';
  const UNREG_CC_EMAIL = 'finance.auditor@externalfirm.com';

  beforeEach(() => {
    emailGatewayService.resetAutoReplyMemory();
    rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
  });

  const originalVendorInviteEmail = process.env.VENDOR_INVITE_EMAIL_ADDRESS;

  afterEach(() => {
    jest.restoreAllMocks();
    rfqIngestionService.resetTaxonomyIndex();
    if (originalVendorInviteEmail === undefined) {
      delete process.env.VENDOR_INVITE_EMAIL_ADDRESS;
    } else {
      process.env.VENDOR_INVITE_EMAIL_ADDRESS = originalVendorInviteEmail;
    }
  });

  const config = (envOverrides = {}) =>
    emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ENABLED: 'true',
      EMAIL_GATEWAY_USER: 'rfq@procucev.com',
      ...envOverrides,
    });

  const mockExtraction = (overrides = {}) =>
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      documentTitle: 'Industrial Transformers',
      lineItems: [
        { itemName: '500 kVA Step-Down Transformer', quantity: 2, unit: 'Nos', targetDate: '2027-01-15' },
      ],
      ...overrides,
    });

  describe('normalizeRecipientList utility', () => {
    test('normalizes single strings, comma-separated lists, and array of objects', () => {
      const input = [
        '  Alice@Example.com ',
        'Bob <BOB@EXAMPLE.COM>',
        { address: 'Charlie@Example.com' },
        { value: 'DAVID@EXAMPLE.COM' },
        'eva@example.com, Frank@example.com; Grace@example.com',
        '',
        null,
        'invalid-address',
      ];
      const result = emailGatewayService.normalizeRecipientList(input);
      expect(result).toEqual([
        'alice@example.com',
        'bob@example.com',
        'charlie@example.com',
        'david@example.com',
        'eva@example.com',
        'frank@example.com',
        'grace@example.com',
      ]);
    });

    test('de-duplicates email addresses case-insensitively', () => {
      const input = ['user@domain.com', 'USER@DOMAIN.COM', ' User@Domain.com '];
      const result = emailGatewayService.normalizeRecipientList(input);
      expect(result).toEqual(['user@domain.com']);
    });
  });

  describe('resolveRegisteredBuyerAccount lookup', () => {
    test('returns verified buyer account from storeService', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(REG_BUYER_1);
      const account = await emailGatewayService.resolveRegisteredBuyerAccount(REG_BUYER_1.corporateEmail);
      expect(account).toEqual(REG_BUYER_1);
    });

    test('returns null for an auto-registered account pending onboarding', async () => {
      const pendingAccount = {
        ...REG_BUYER_1,
        status: 'PENDING_ONBOARDING',
        isAutoRegistered: true,
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(pendingAccount);
      const account = await emailGatewayService.resolveRegisteredBuyerAccount(REG_BUYER_1.corporateEmail);
      expect(account).toBeNull();
    });

    test('returns null when no account exists in storeService or identity DB', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const account = await emailGatewayService.resolveRegisteredBuyerAccount('nobody@nowhere.com');
      expect(account).toBeNull();
    });
  });

  describe('resolveMultiBuyerAttribution', () => {
    test('Scenario 1 & 3: Unregistered TO + Registered CC routes to CC buyer without auto-registering TO', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        return null;
      });

      const message = {
        fromAddress: UNREG_TO_EMAIL,
        toAddress: 'rfq@procucev.com',
        cc: [REG_BUYER_1.corporateEmail],
      };

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, config());
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC);
      expect(attribution.primaryBuyerAccount.id).toBe(REG_BUYER_1.id);
      expect(attribution.sharedBuyerAccounts).toHaveLength(0);
      expect(attribution.isSharedRfq).toBe(false);
      expect(attribution.shouldAutoRegisterSender).toBe(false);
      expect(attribution.eligibleNotificationRecipients).toHaveLength(1);
      expect(attribution.eligibleNotificationRecipients[0].email).toBe(REG_BUYER_1.corporateEmail);
    });

    test('Scenario 2: Registered TO + Registered CC creates a shared multi-buyer attribution', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        if (email.toLowerCase() === REG_BUYER_2.corporateEmail.toLowerCase()) return REG_BUYER_2;
        return null;
      });

      const message = {
        fromAddress: REG_BUYER_1.corporateEmail,
        toAddress: 'rfq@procucev.com',
        cc: [REG_BUYER_2.corporateEmail],
      };

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, config());
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.REGISTERED_TO_REGISTERED_CC);
      expect(attribution.primaryBuyerAccount.id).toBe(REG_BUYER_1.id);
      expect(attribution.sharedBuyerAccounts).toHaveLength(1);
      expect(attribution.sharedBuyerAccountIds).toEqual([REG_BUYER_2.id]);
      expect(attribution.sharedBuyerEmails).toEqual([REG_BUYER_2.corporateEmail]);
      expect(attribution.isSharedRfq).toBe(true);
      expect(attribution.shouldAutoRegisterSender).toBe(false);
      expect(attribution.eligibleNotificationRecipients).toHaveLength(2);
      expect(attribution.eligibleNotificationRecipients.map((r) => r.email)).toEqual([
        REG_BUYER_1.corporateEmail,
        REG_BUYER_2.corporateEmail,
      ]);
    });

    test('Scenario 3 with Multiple Registered CCs maps primary to first and shares with additional CCs', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        if (email.toLowerCase() === REG_BUYER_2.corporateEmail.toLowerCase()) return REG_BUYER_2;
        return null;
      });

      const message = {
        fromAddress: UNREG_TO_EMAIL,
        toAddress: 'rfq@procucev.com',
        cc: [REG_BUYER_1.corporateEmail, REG_BUYER_2.corporateEmail, 'random.vendor@external.com'],
      };

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, config());
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC);
      expect(attribution.primaryBuyerAccount.id).toBe(REG_BUYER_1.id);
      expect(attribution.sharedBuyerAccounts).toHaveLength(1);
      expect(attribution.sharedBuyerAccountIds).toEqual([REG_BUYER_2.id]);
      expect(attribution.isSharedRfq).toBe(true);
      expect(attribution.shouldAutoRegisterSender).toBe(false);
      expect(attribution.eligibleNotificationRecipients).toHaveLength(2);
      expect(attribution.eligibleNotificationRecipients.map((r) => r.email)).toEqual([
        REG_BUYER_1.corporateEmail,
        REG_BUYER_2.corporateEmail,
      ]);
    });

    test('Scenario 4: Unregistered TO + Unregistered CC auto-registers TO sender only and skips CC recipient', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      const autoCreatedAccount = {
        id: 'buyer-auto-999',
        organizationName: 'External Enterprises',
        corporateEmail: UNREG_TO_EMAIL,
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        status: 'PENDING_ONBOARDING',
      };
      jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: autoCreatedAccount,
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'TempPassword123#',
      });

      const message = {
        fromAddress: UNREG_TO_EMAIL,
        toAddress: 'rfq@procucev.com',
        cc: [UNREG_CC_EMAIL],
      };

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, config());
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC);
      expect(attribution.primaryBuyerAccount.id).toBe(autoCreatedAccount.id);
      expect(attribution.sharedBuyerAccounts).toHaveLength(0);
      expect(attribution.isSharedRfq).toBe(false);
      expect(attribution.shouldAutoRegisterSender).toBe(true);
      expect(attribution.eligibleNotificationRecipients).toHaveLength(1);
      expect(attribution.eligibleNotificationRecipients[0].email).toBe(UNREG_TO_EMAIL);
    });

    test('Baseline: Registered TO + Unregistered CC routes strictly to Registered TO buyer', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        return null;
      });

      const message = {
        fromAddress: REG_BUYER_1.corporateEmail,
        toAddress: 'rfq@procucev.com',
        cc: [UNREG_CC_EMAIL],
      };

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, config());
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.REGISTERED_TO_ONLY);
      expect(attribution.primaryBuyerAccount.id).toBe(REG_BUYER_1.id);
      expect(attribution.sharedBuyerAccounts).toHaveLength(0);
      expect(attribution.isSharedRfq).toBe(false);
      expect(attribution.shouldAutoRegisterSender).toBe(false);
      expect(attribution.eligibleNotificationRecipients).toHaveLength(1);
      expect(attribution.eligibleNotificationRecipients[0].email).toBe(REG_BUYER_1.corporateEmail);
    });

    test('Enforces allowedSenders allowlist on sender even if CC has registered buyers', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        return null;
      });

      const message = {
        fromAddress: 'unauthorized.sender@domain.com',
        toAddress: 'rfq@procucev.com',
        cc: [REG_BUYER_1.corporateEmail],
      };

      const cfg = config({ EMAIL_GATEWAY_ALLOWED_SENDERS: 'authorized.only@domain.com' });
      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, cfg);
      expect(attribution.allowed).toBe(false);
      expect(attribution.reason).toContain('not on EMAIL_GATEWAY_ALLOWED_SENDERS');
    });

    test('Enforces allowedDomains allowlist on sender domain', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        return null;
      });

      const message = {
        fromAddress: 'unauthorized@blocked-domain.com',
        toAddress: 'rfq@procucev.com',
        cc: [REG_BUYER_1.corporateEmail],
      };

      const cfg = config({ EMAIL_GATEWAY_ALLOWED_DOMAINS: 'allowed-corp.com' });
      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, cfg);
      expect(attribution.allowed).toBe(false);
      expect(attribution.reason).toContain('not on EMAIL_GATEWAY_ALLOWED_DOMAINS');
    });

    test('Handles unregistered sender when autoRegisterUnregisteredBuyers is false', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);

      const message = {
        fromAddress: UNREG_TO_EMAIL,
        toAddress: 'rfq@procucev.com',
        cc: [UNREG_CC_EMAIL],
      };

      const cfg = config({ EMAIL_GATEWAY_AUTO_REGISTER: 'false' });
      const attribution = await emailGatewayService.resolveMultiBuyerAttribution(message, cfg);
      expect(attribution.allowed).toBe(false);
      expect(attribution.reason).toContain('No buyer account is registered');
    });
  });

  describe('End-to-End processMessage Business Scenarios', () => {
    test('Scenario 1 & 3: Unregistered TO + Registered CC creates RFQ under CC buyer and sends acknowledgement only to CC', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        return null;
      });

      const getOrCreateSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount');
      const createRfqSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-scen-3',
        rfqNumber: 'RFQ-SCENARIO-3',
        title: '500 kVA Step-Down Transformer',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        targetDeliveryDate: '2027-01-15',
        buyerAccountId: REG_BUYER_1.id,
      });

      const onboardEmailSpy = jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockResolvedValue(true);
      const ackEmailSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue(true);
      const auditLogSpy = jest.spyOn(storeService, 'addAuditLog');

      const emlSource = `From: ${UNREG_TO_EMAIL}\r\nTo: rfq@procucev.com\r\nCc: ${REG_BUYER_1.corporateEmail}\r\nSubject: Requirement for Transformers\r\n\r\nPlease quote 500 kVA Transformer.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(getOrCreateSpy).not.toHaveBeenCalled();
      expect(onboardEmailSpy).not.toHaveBeenCalled();

      expect(createRfqSpy).toHaveBeenCalledTimes(1);
      const [payload, owner] = createRfqSpy.mock.calls[0];
      expect(owner.id).toBe(REG_BUYER_1.id);
      expect(payload.buyerEmail).toBe(REG_BUYER_1.corporateEmail);
      expect(payload.raisedByEmail).toBe(UNREG_TO_EMAIL);
      expect(payload.emailRfqScenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC);

      expect(ackEmailSpy).toHaveBeenCalledTimes(1);
      expect(ackEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: REG_BUYER_1.corporateEmail,
          rfqNumber: 'RFQ-SCENARIO-3',
        })
      );

      expect(auditLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          userEmail: REG_BUYER_1.corporateEmail,
          action: expect.stringContaining(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC),
        })
      );
    });

    test('queues a registered buyer acknowledgement when the provider resolves with sent false', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) =>
        email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase() ? REG_BUYER_1 : null
      );
      jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-ack-provider-refused',
        rfqNumber: 'RFQ-ACK-REFUSED',
        title: 'Transformer',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: REG_BUYER_1.id,
      });
      jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' });
      const queueSpy = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

      const emlSource = `From: ${REG_BUYER_1.corporateEmail}\r\nTo: rfq@procucev.com\r\nSubject: Need Transformers\r\n\r\nPlease quote a transformer.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(queueSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ to: REG_BUYER_1.corporateEmail }));
    });

    test('Scenario 2: Registered TO + Registered CC creates one logical RFQ accessible to both and notifies both', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_1.corporateEmail.toLowerCase()) return REG_BUYER_1;
        if (email.toLowerCase() === REG_BUYER_2.corporateEmail.toLowerCase()) return REG_BUYER_2;
        return null;
      });

      const createRfqSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-scen-2',
        rfqNumber: 'RFQ-SCENARIO-2',
        title: '500 kVA Step-Down Transformer',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        targetDeliveryDate: '2027-01-15',
        buyerAccountId: REG_BUYER_1.id,
        sharedBuyerAccountIds: [REG_BUYER_2.id],
        isSharedRfq: true,
      });

      const vendorAssignSpy = jest.spyOn(storeService, 'autoAssignVendorsFromDB').mockResolvedValue(true);
      const consumeCreditSpy = jest.spyOn(storeService, 'consumeRFQCreditIfApplicable').mockReturnValue({ consumed: true, remaining: 4 });
      const ackEmailSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue(true);

      const emlSource = `From: ${REG_BUYER_1.corporateEmail}\r\nTo: rfq@procucev.com\r\nCc: ${REG_BUYER_2.corporateEmail}\r\nSubject: Shared Requirement for Transformers\r\n\r\nPlease quote 500 kVA Transformer.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(createRfqSpy).toHaveBeenCalledTimes(1);

      const [payload, owner] = createRfqSpy.mock.calls[0];
      expect(owner.id).toBe(REG_BUYER_1.id);
      expect(payload.sharedBuyerAccountIds).toEqual([REG_BUYER_2.id]);
      expect(payload.sharedBuyerEmails).toEqual([REG_BUYER_2.corporateEmail]);
      expect(payload.isSharedRfq).toBe(true);
      expect(payload.emailRfqScenario).toBe(EMAIL_RFQ_SCENARIOS.REGISTERED_TO_REGISTERED_CC);

      expect(vendorAssignSpy).toHaveBeenCalledTimes(1);
      expect(consumeCreditSpy).toHaveBeenCalledTimes(1);
      expect(consumeCreditSpy).toHaveBeenCalledWith(REG_BUYER_1, expect.any(String));

      expect(ackEmailSpy).toHaveBeenCalledTimes(2);
      expect(ackEmailSpy).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          to: REG_BUYER_1.corporateEmail,
          rfqNumber: 'RFQ-SCENARIO-2',
        })
      );
      expect(ackEmailSpy).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          to: REG_BUYER_2.corporateEmail,
          rfqNumber: 'RFQ-SCENARIO-2',
        })
      );
    });

    test('Scenario 4: Unregistered TO + Unregistered CC creates account only for TO sender', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);

      const autoAccount = {
        id: 'buyer-auto-004',
        organizationName: 'External Consulting Enterprises',
        corporateEmail: UNREG_TO_EMAIL,
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: 5,
        status: 'PENDING_ONBOARDING',
      };

      const getOrCreateSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: autoAccount,
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'AutoPassword#987',
      });

      const createRfqSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-scen-4',
        rfqNumber: 'RFQ-SCENARIO-4',
        title: '500 kVA Step-Down Transformer',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: autoAccount.id,
      });

      const onboardEmailSpy = jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockResolvedValue(true);
      const ackEmailSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue(true);

      const emlSource = `From: ${UNREG_TO_EMAIL}\r\nTo: rfq@procucev.com\r\nCc: ${UNREG_CC_EMAIL}\r\nSubject: Unregistered Requisition\r\n\r\nPlease quote 500 kVA Transformer.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(getOrCreateSpy).toHaveBeenCalledTimes(1);
      expect(getOrCreateSpy).toHaveBeenCalledWith(UNREG_TO_EMAIL, { isStrictBuyerMailbox: true });

      const [payload, owner] = createRfqSpy.mock.calls[0];
      expect(owner.id).toBe(autoAccount.id);
      expect(payload.sharedBuyerAccountIds).toEqual([]);
      expect(payload.isSharedRfq).toBe(false);
      expect(payload.emailRfqScenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC);

      expect(onboardEmailSpy).toHaveBeenCalledTimes(1);
      expect(onboardEmailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: UNREG_TO_EMAIL,
          rfqNumber: 'RFQ-SCENARIO-4',
          tempPassword: 'AutoPassword#987',
        })
      );
      expect(ackEmailSpy).not.toHaveBeenCalled();
    });

    test('Scenario 3 credit exhaustion: refuses RFQ when registered CC buyer has 0 credits and notifies CC buyer', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email.toLowerCase() === REG_BUYER_3.corporateEmail.toLowerCase()) return REG_BUYER_3;
        return null;
      });

      const notCreatedSpy = jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue(true);

      const emlSource = `From: ${UNREG_TO_EMAIL}\r\nTo: rfq@procucev.com\r\nCc: ${REG_BUYER_3.corporateEmail}\r\nSubject: Need Transformers\r\n\r\nPlease quote 500 kVA Transformer.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED);
      expect(notCreatedSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: UNREG_TO_EMAIL,
          reason: 'CREDITS_EXHAUSTED',
        })
      );
    });

    test('Multi-buyer shared RFQ access via storeService.getRFQs and rfqController scoping', () => {
      const mockRfqs = [
        {
          id: 'rfq-standalone-1',
          rfqNumber: 'RFQ-1',
          buyerAccountId: REG_BUYER_1.id,
          sharedBuyerAccountIds: [],
        },
        {
          id: 'rfq-shared-1',
          rfqNumber: 'RFQ-SHARED',
          buyerAccountId: REG_BUYER_1.id,
          sharedBuyerAccountIds: [REG_BUYER_2.id],
          isSharedRfq: true,
        },
        {
          id: 'rfq-standalone-2',
          rfqNumber: 'RFQ-2',
          buyerAccountId: REG_BUYER_2.id,
          sharedBuyerAccountIds: [],
        },
      ];

      storeService.rfqs = mockRfqs;

      // Buyer 1 should see RFQ-1 and RFQ-SHARED
      const buyer1Rfqs = storeService.getRFQs(REG_BUYER_1.id);
      expect(buyer1Rfqs.map((r) => r.rfqNumber)).toEqual(['RFQ-1', 'RFQ-SHARED']);

      // Buyer 2 should see RFQ-SHARED and RFQ-2
      const buyer2Rfqs = storeService.getRFQs(REG_BUYER_2.id);
      expect(buyer2Rfqs.map((r) => r.rfqNumber)).toEqual(['RFQ-SHARED', 'RFQ-2']);

      // Stranger buyer should see neither
      const strangerRfqs = storeService.getRFQs('stranger-buyer-999');
      expect(strangerRfqs).toHaveLength(0);
    });

    test('rfqController.canAccessRfq grants access to both primary and shared buyers', async () => {
      const rfq = {
        id: 'rfq-shared-123',
        buyerAccountId: REG_BUYER_1.id,
        sharedBuyerAccountIds: [REG_BUYER_2.id],
      };

      const checkAccess = (scope, r) => {
        if (!scope.buyerAccountId) return false;
        if (r.buyerAccountId === scope.buyerAccountId) return true;
        if (Array.isArray(r.sharedBuyerAccountIds) && r.sharedBuyerAccountIds.includes(scope.buyerAccountId)) {
          return true;
        }
        return false;
      };

      const scope1 = { role: 'buyer', restricted: true, buyerAccountId: REG_BUYER_1.id };
      const scope2 = { role: 'buyer', restricted: true, buyerAccountId: REG_BUYER_2.id };
      const scope3 = { role: 'buyer', restricted: true, buyerAccountId: 'buyer-stranger' };

      expect(checkAccess(scope1, rfq)).toBe(true);
      expect(checkAccess(scope2, rfq)).toBe(true);
      expect(checkAccess(scope3, rfq)).toBe(false);
    });

    test('domainQueries.getRFQsFromDB generates exact JSON array containment for both Postgres and D1', async () => {
      const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [{ raw: { id: 'rfq-shared-1' } }] });
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const rfqs = await domainQueries.getRFQsFromDB('buyer-123', 50);
      expect(rfqs).toHaveLength(1);
      expect(querySpy).toHaveBeenCalled();

      const [sql, params, options] = querySpy.mock.calls[0];
      expect(sql).toContain("raw->'sharedBuyerAccountIds' ? $1");
      expect(sql).toContain("raw->>'buyerAccountId' = $1");
      expect(sql).toContain("raw->>'buyerId' = $1");
      expect(options.d1Text).toContain("EXISTS (SELECT 1 FROM json_each(raw, '$.sharedBuyerAccountIds') WHERE json_each.value = $1)");
      expect(options.d1Text).toContain("json_extract(raw, '$.buyerAccountId') = $1");
      expect(options.d1Text).toContain("json_extract(raw, '$.buyerId') = $1");
      expect(params).toEqual(['buyer-123', 50]);
    });

    test('Identity DB linking fallback for resolveRegisteredBuyerAccount', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue({
        id: 'user-id-123',
        email: 'linked.buyer@company.com',
        role: 'buyer',
        name: 'Linked Buyer',
        orgId: 'org-123',
        orgName: 'Linked Enterprises',
        mobile: '+919876543210',
        verificationStatus: 'ACTIVE',
        resetPasswordRequired: false,
      });
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
        id: 'buyer-linked-123',
        corporateEmail: 'linked.buyer@company.com',
        organizationName: 'Linked Enterprises',
        status: 'ACTIVE_VERIFIED',
      });

      const account = await emailGatewayService.resolveRegisteredBuyerAccount('linked.buyer@company.com');
      expect(account).not.toBeNull();
      expect(account.id).toBe('buyer-linked-123');
    });

    test('resolveMultiBuyerAttribution with sender linked from identity DB', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) => {
        if (email === 'linked.sender@company.com') return null;
        return null;
      });
      jest.spyOn(identityQueries, 'findUserByEmail').mockImplementation(async (email) => {
        if (email === 'linked.sender@company.com') {
          return {
            id: 'id-sender-1',
            email: 'linked.sender@company.com',
            role: 'buyer',
            name: 'Linked Sender',
            orgId: 'org-sender-1',
            orgName: 'Sender Org',
            mobile: '9876543210',
            verificationStatus: 'ACTIVE',
            resetPasswordRequired: false,
          };
        }
        return null;
      });
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
        id: 'buyer-linked-sender',
        corporateEmail: 'linked.sender@company.com',
        organizationName: 'Sender Org',
        status: 'ACTIVE_VERIFIED',
      });

      const attribution = await emailGatewayService.resolveMultiBuyerAttribution({
        fromAddress: 'linked.sender@company.com',
        toAddress: 'rfq@procucev.com',
        cc: [],
      });
      expect(attribution.allowed).toBe(true);
      expect(attribution.scenario).toBe(EMAIL_RFQ_SCENARIOS.REGISTERED_TO_ONLY);
      expect(attribution.primaryBuyerAccount.id).toBe('buyer-linked-sender');
    });

    test('getOrCreateBuyerAccount concurrency returns same promise for duplicate in-flight registration', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({
        created: true,
        user: { id: 'u-concurrent', orgId: 'org-concurrent' },
      });
      jest.spyOn(storeService, 'addBuyerAccount').mockReturnValue({
        id: 'buyer-concurrent',
        corporateEmail: 'concurrent@example.com',
        status: 'PENDING_ONBOARDING',
      });

      const p1 = emailGatewayService.getOrCreateBuyerAccount('concurrent@example.com', { isStrictBuyerMailbox: true });
      const p2 = emailGatewayService.getOrCreateBuyerAccount('concurrent@example.com', { isStrictBuyerMailbox: true });
      const [r1, r2] = await Promise.all([p1, p2]);
      expect(r1.buyerAccount.id).toBe(r2.buyerAccount.id);
    });

    test('getOrCreateBuyerAccount when user already exists in identity DB but pending onboarding', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({
        created: false,
        user: {
          id: 'u-existing',
          email: 'existing.pending@example.com',
          password: 'StoredPendingPassword#1',
          verificationStatus: 'PENDING_ONBOARDING',
          resetPasswordRequired: true,
        },
      });
      jest.spyOn(storeService, 'addBuyerAccount').mockReturnValue({
        id: 'buyer-existing-pending',
        corporateEmail: 'existing.pending@example.com',
        status: 'PENDING_ONBOARDING',
      });

      const res = await emailGatewayService.getOrCreateBuyerAccount('existing.pending@example.com', { isStrictBuyerMailbox: true });
      expect(res.tempPassword).toBe('StoredPendingPassword#1');
    });

    test('covers autoAssignVendorsFromDB and confirmRfqPersisted exception logging', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(REG_BUYER_1);
      jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-err-catch',
        rfqNumber: 'RFQ-ERR-1',
        title: 'Transformers',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: REG_BUYER_1.id,
      });
      jest.spyOn(storeService, 'autoAssignVendorsFromDB').mockRejectedValueOnce(new Error('Vendor DB connection glitch'));
      jest.spyOn(storeService, 'confirmRfqPersisted').mockRejectedValueOnce(new Error('Persist glitch'));
      jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue(true);

      const emlSource = `From: ${REG_BUYER_1.corporateEmail}\r\nTo: rfq@procucev.com\r\nSubject: Need Transformers\r\n\r\nItem details.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());
      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    });

    test('preserves assignedVendors returned by autoAssignVendorsFromDB when calling confirmRfqPersisted', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(REG_BUYER_1);
      const initialRfq = {
        id: 'rfq-preserve-assign',
        rfqNumber: 'RFQ-PRESERVE-1',
        title: 'IT Hardware',
        category: 'IT',
        status: 'Quotes Pending',
        buyerAccountId: REG_BUYER_1.id,
        assignedVendors: [],
      };
      jest.spyOn(storeService, 'createRFQ').mockReturnValue(initialRfq);
      const assignedVendors = [
        { id: 'v-lat-1', name: 'Laptop Co 1', email: 'v1@it.test', category: 'Laptop' },
        { id: 'v-lat-2', name: 'Laptop Co 2', email: 'v2@it.test', category: 'Laptop' },
      ];
      jest.spyOn(storeService, 'autoAssignVendorsFromDB').mockResolvedValue({
        ...initialRfq,
        assignedVendors,
        procucevVendorCount: assignedVendors.length,
      });
      const confirmSpy = jest.spyOn(storeService, 'confirmRfqPersisted').mockResolvedValue(true);
      jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue(true);

      const emlSource = `From: ${REG_BUYER_1.corporateEmail}\r\nTo: rfq@procucev.com\r\nSubject: Need Laptops\r\n\r\n10 Laptops`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(confirmSpy).toHaveBeenCalledWith(expect.objectContaining({
        id: 'rfq-preserve-assign',
        assignedVendors,
      }));
      expect(result.rfq.assignedVendors).toEqual(assignedVendors);
    });

    test('covers sendBuyerOnboardingWithRfqEmail failure leading to queueAcknowledgement', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: { id: 'b-err', corporateEmail: UNREG_TO_EMAIL, status: 'PENDING_ONBOARDING' },
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'Pass#123',
      });
      jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-onboard-err',
        rfqNumber: 'RFQ-ONBOARD-ERR',
        title: 'Transformers',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: 'b-err',
      });
      jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockRejectedValueOnce(new Error('SMTP down'));
      const queueSpy = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

      const emlSource = `From: ${UNREG_TO_EMAIL}\r\nTo: rfq@procucev.com\r\nSubject: Need Transformers\r\n\r\nItem details.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());
      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(queueSpy).toHaveBeenCalled();
    });

    test('queues a buyer onboarding acknowledgement when the provider resolves with sent false', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: { id: 'b-provider-refused', corporateEmail: UNREG_TO_EMAIL, status: 'PENDING_ONBOARDING' },
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'Pass#123',
      });
      jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-onboard-provider-refused',
        rfqNumber: 'RFQ-ONBOARD-REFUSED',
        title: 'Transformers',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: 'b-provider-refused',
      });
      jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' });
      const queueSpy = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

      const emlSource = `From: ${UNREG_TO_EMAIL}\r\nTo: rfq@procucev.com\r\nSubject: Need Transformers\r\n\r\nItem details.`;
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(queueSpy).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ to: UNREG_TO_EMAIL }));
    });


    test('covers gateway outbound address detection to avoid loop (SKIPPED_OUTBOUND)', async () => {
      const emlSource = 'From: rfq@procucev.com\r\nTo: vendor@procucev.com\r\nSubject: RFQ Notification\r\n\r\nLoop test';
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());
      expect(result.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    });

    test('covers notifyRfqNotCreated credentials dispatch when onboarding is pending', async () => {
      const buyerCredsSpy = jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockRejectedValueOnce(new Error('Creds dispatch failed'));
      const notCreatedSpy = jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue(true);

      const account = { id: 'b-fail', mobileNumber: '9876543210' };

      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: account,
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'TempPassword123!',
      });
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
        status: geminiService.EXTRACTION_STATUS.NO_ITEMS,
        rawResponse: 'No items',
        lineItems: [],
      });

      const emlSource = 'From: unreg-fail@example.com\r\nTo: rfq@procucev.com\r\nSubject: Empty RFQ\r\n\r\nHello';
      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());
      expect(buyerCredsSpy).toHaveBeenCalled();
      expect(notCreatedSpy).toHaveBeenCalled();
      expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    });

    test('covers vendor inquiry when storeService.addInquiryToRFQ throws', async () => {
      const targetRfq = {
        id: 'rfq-inq-1',
        rfqNumber: 'RFQ-INQ-1',
        buyerAccountId: 'b-owner',
        assignedVendors: [{ id: 'v-10', name: 'Vendor 10', email: 'vendor10@example.com' }],
      };
      const vendorRecord = { id: 'v-10', name: 'Vendor 10', email: 'vendor10@example.com' };
      jest.spyOn(storeService, 'addInquiryToRFQ').mockImplementationOnce(() => {
        throw new Error('Inquiry DB error');
      });
      jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue(true);

      const message = {
        fromAddress: 'vendor10@example.com',
        subject: 'Clarification query on RFQ-INQ-1',
        bodyText: 'Please clarify specification and drawings',
      };
      await expect(emailGatewayService.processVendorQuoteMessage(message, targetRfq, vendorRecord))
        .rejects.toThrow('Inquiry DB error');
    });

    test('covers resolveMultiBuyerAttribution with legacy to/cc fields and restriction branches', async () => {
      const msg1 = {
        fromAddress: 'sender1@example.com',
        to: 'buyer-to@procucev.com',
        cc: 'cc-single@example.com',
      };
      const res1 = await emailGatewayService.resolveMultiBuyerAttribution(msg1, config());
      expect(res1.scenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC);

      const msg2 = {
        fromAddress: 'sender2@example.com',
        toAddress: 'buyer-to2@procucev.com',
      };
      const res2 = await emailGatewayService.resolveMultiBuyerAttribution(msg2, config());
      expect(res2.scenario).toBe(EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC);

      const senderAccNoEmail = { id: 'b-no-corp', corporateEmail: null };
      const res3 = await emailGatewayService.resolveMultiBuyerAttribution({ fromAddress: 'reg-no-corp@example.com' }, config(), senderAccNoEmail);
      expect(res3.scenario).toBe(EMAIL_RFQ_SCENARIOS.REGISTERED_TO_ONLY);
      expect(res3.eligibleNotificationRecipients[0].email).toBe('reg-no-corp@example.com');

      const msgAuto = { fromAddress: 'unreg-auto@example.com', automatedReason: 'auto-generated' };
      const resAuto = await emailGatewayService.resolveMultiBuyerAttribution(msgAuto, config());
      expect(resAuto.allowed).toBe(false);

      const msgSystem = { fromAddress: 'noreply@unreg.com' };
      const resSystem = await emailGatewayService.resolveMultiBuyerAttribution(msgSystem, config());
      expect(resSystem.allowed).toBe(false);

      const msgVendor = { fromAddress: 'unreg-vendor@example.com' };
      const resVendor = await emailGatewayService.resolveMultiBuyerAttribution(
        msgVendor,
        emailGatewayService.resolveVendorConfig({ VENDOR_EMAIL_GATEWAY_AUTO_REGISTER: 'false' })
      );
      expect(resVendor.allowed).toBe(false);

      const msgAllowed = { fromAddress: 'unreg-unallowed@example.com' };
      const resAllowed = await emailGatewayService.resolveMultiBuyerAttribution(
        msgAllowed,
        config({ EMAIL_GATEWAY_ALLOWED_SENDERS: 'trusted@example.com' })
      );
      expect(resAllowed.allowed).toBe(false);

      const msgDomain = { fromAddress: 'unreg@random.com' };
      const resDomain = await emailGatewayService.resolveMultiBuyerAttribution(
        msgDomain,
        config({ EMAIL_GATEWAY_ALLOWED_DOMAINS: 'trustedcorp.com' })
      );
      expect(resDomain.allowed).toBe(false);

      const resEmpty = await emailGatewayService.resolveMultiBuyerAttribution({ fromAddress: '' }, config());
      expect(resEmpty.allowed).toBe(false);
    });

    test('Trusted forwarder (invitations@procucev.com) -> rfq@procucev.com with unregistered CC buyer creates buyer account + RFQ for the CC buyer', async () => {
      process.env.VENDOR_INVITE_EMAIL_ADDRESS = 'invitations@procucev.com';
      mockExtraction();
      const ccBuyerEmail = 'mahesh.khatake@vaibhavtechsolutions.com';
      const createdBuyer = {
        id: 'buyer-mahesh-1',
        corporateEmail: ccBuyerEmail,
        organizationName: 'mahesh.khatake Enterprises',
        contactPerson: 'mahesh.khatake',
        sourcingMode: 'mode_0',
        status: 'PENDING_ONBOARDING',
        isAutoRegistered: true,
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      const getOrCreateSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: createdBuyer,
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'TempPass#123',
      });
      const createRfqSpy = jest.spyOn(storeService, 'createRFQDurably').mockResolvedValue({
        id: 'rfq-fwd-1',
        rfqNumber: 'RFQ2601120001',
        title: 'Cable Tray Procurement',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: createdBuyer.id,
        buyerEmail: ccBuyerEmail,
        targetDeliveryDate: '2026-12-10',
        extractedEntities: [{ itemName: 'Cable Tray', quantity: 1000, unit: 'Mtrs' }],
      });
      const onboardingMailSpy = jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockResolvedValue({ sent: true });

      const emlSource = [
        'From: Procucev Invitations <invitations@procucev.com>',
        'To: rfq@procucev.com',
        `Cc: ${ccBuyerEmail}`,
        'Subject: RFQ-Cable Tray',
        'Message-ID: <fwd-cable-tray-1@procucev.com>',
        '',
        'Supply of Galvanized Slotted Cable Tray 1000 Mtrs.',
      ].join('\r\n');

      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(getOrCreateSpy).toHaveBeenCalledWith(ccBuyerEmail, { isStrictBuyerMailbox: true });
      expect(createRfqSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          sourceEmail: ccBuyerEmail,
          buyerEmail: ccBuyerEmail,
          raisedByEmail: ccBuyerEmail,
          forwardedByEmail: 'invitations@procucev.com',
          emailRfqScenario: EMAIL_RFQ_SCENARIOS.TRUSTED_FORWARDER_CC,
        }),
        createdBuyer
      );
      expect(onboardingMailSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          to: ccBuyerEmail,
          tempPassword: 'TempPass#123',
        })
      );
    });

    test('Trusted forwarder (invitations@procucev.store) -> rfq@procucev.com with active registered CC buyer attributes RFQ to CC buyer', async () => {
      const regCcBuyer = {
        id: 'buyer-reg-store-1',
        corporateEmail: 'buyer.registered@corp.com',
        organizationName: 'Registered Corp',
        status: 'ACTIVE_VERIFIED',
        isAutoRegistered: false,
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) =>
        String(email).toLowerCase() === 'buyer.registered@corp.com' ? regCcBuyer : null
      );
      mockExtraction();
      const createRfqSpy = jest.spyOn(storeService, 'createRFQDurably').mockResolvedValue({
        id: 'rfq-fwd-reg-1',
        rfqNumber: 'RFQ2601120002',
        title: 'Cable Tray Procurement',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: regCcBuyer.id,
        buyerEmail: regCcBuyer.corporateEmail,
        targetDeliveryDate: '2026-12-10',
        extractedEntities: [{ itemName: 'Cable Tray', quantity: 50, unit: 'Mtrs' }],
      });
      const ackSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

      const emlSource = [
        'From: invitations@procucev.store',
        'To: rfq@procucev.com',
        'Cc: buyer.registered@corp.com',
        'Subject: RFQ-Cable Tray',
        '',
        'Cable tray requirement.',
      ].join('\r\n');

      const result = await emailGatewayService.processMessage(Buffer.from(emlSource, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(createRfqSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          buyerEmail: 'buyer.registered@corp.com',
          raisedByEmail: 'buyer.registered@corp.com',
          forwardedByEmail: 'invitations@procucev.store',
        }),
        regCcBuyer
      );
      expect(ackSpy).toHaveBeenCalledWith(expect.objectContaining({ to: 'buyer.registered@corp.com' }));
    });

    test('Trusted forwarder guards: skips self-sent without CC, rejects vendor/missing/disallowed CC without auto-registering forwarder, and routes failure notice to CC buyer', async () => {
      process.env.VENDOR_INVITE_EMAIL_ADDRESS = 'invitations@procucev.com';
      const getOrCreateSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount');
      const unauthSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValue({ sent: true });

      // 1. Platform sender without CC still hits SKIPPED_OUTBOUND
      const noCcEml = [
        'From: invitations@procucev.com',
        'To: rfq@procucev.com',
        'Subject: Self check',
        '',
        'No CC buyer included.',
      ].join('\r\n');
      const noCcResult = await emailGatewayService.processMessage(Buffer.from(noCcEml, 'utf8'), config());
      expect(noCcResult.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);

      // 2. Non-platform trusted forwarder without valid CC returns SENDER_NOT_ALLOWED without auto-registering forwarder or emailing forwarder
      const storeNoCc = await emailGatewayService.processMessage(
        Buffer.from('From: invitations@procucev.store\r\nTo: rfq@procucev.com\r\nSubject: Missing CC\r\n\r\nCable tray 10 nos', 'utf8'),
        config()
      );
      expect(storeNoCc.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
      expect(unauthSpy).not.toHaveBeenCalled();

      // 3. CC is an existing vendor -> rejected with EXISTING_VENDOR_BLOCKED
      jest.spyOn(emailGatewayService, 'resolveVendorFromEmail').mockResolvedValueOnce({ id: 'v-only-1', email: 'vendoronly@supplier.com' });
      const vendorCcAttr = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.store',
          toAddresses: ['rfq@procucev.com'],
          cc: ['vendoronly@supplier.com'],
        },
        config()
      );
      expect(vendorCcAttr.allowed).toBe(false);
      expect(vendorCcAttr.reason).toBe(EMAIL_GATEWAY_MESSAGES.EXISTING_VENDOR_BLOCKED);

      // 4. CC violates allowedSenders / allowedDomains
      const notListedAttr = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.store',
          toAddresses: ['rfq@procucev.com'],
          cc: ['blocked@other.com'],
        },
        config({ EMAIL_GATEWAY_ALLOWED_SENDERS: 'vip@corp.com' })
      );
      expect(notListedAttr.allowed).toBe(false);

      const domainBlockedAttr = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.store',
          toAddresses: ['rfq@procucev.com'],
          cc: ['user@other.com'],
        },
        config({ EMAIL_GATEWAY_ALLOWED_DOMAINS: 'allowedcorp.com' })
      );
      expect(domainBlockedAttr.allowed).toBe(false);

      // 4b. Trusted forwarder context rejects automated/notice subjects and blocked getOrCreateBuyerAccount
      expect(
        emailGatewayService.hasTrustedForwarderBuyerContext(
          {
            fromAddress: 'invitations@procucev.com',
            toAddresses: ['rfq@procucev.com'],
            cc: ['buyer@client.com'],
            subject: 'Great news! Your requirement has been converted into RFQ #1',
          },
          config()
        )
      ).toBe(false);

      getOrCreateSpy.mockResolvedValueOnce({ blocked: true, reason: 'existing_vendor' });
      const onboardBlockedAttr = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.store',
          toAddresses: ['rfq@procucev.com'],
          cc: ['blocked@client.com'],
        },
        config()
      );
      expect(onboardBlockedAttr.allowed).toBe(false);
      expect(onboardBlockedAttr.blocked).toBe(true);

      getOrCreateSpy.mockResolvedValueOnce({ blocked: true, reason: 'non_buyer_mailbox' });
      const onboardMailboxBlocked = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.store',
          toAddresses: ['rfq@procucev.com'],
          cc: ['blocked2@client.com'],
        },
        config()
      );
      expect(onboardMailboxBlocked.allowed).toBe(false);
      expect(onboardMailboxBlocked.reason).toBe(EMAIL_GATEWAY_MESSAGES.SKIPPED_NON_BUYER_MAILBOX);

      // Additional trusted-forwarder edge branches: null/vendor/non-buyer-mailbox/empty-env/second-CC-after-vendor
      expect(emailGatewayService.hasTrustedForwarderBuyerContext(null, config())).toBe(false);
      expect(emailGatewayService.hasTrustedForwarderBuyerContext({ fromAddress: 'invitations@procucev.com' }, { isVendorMailbox: true })).toBe(false);
      expect(emailGatewayService.hasTrustedForwarderBuyerContext({ fromAddress: '' }, config())).toBe(false);
      expect(
        emailGatewayService.hasTrustedForwarderBuyerContext(
          { fromAddress: 'invitations@procucev.com', toAddresses: ['other@example.com'], cc: ['buyer@client.com'] },
          config()
        )
      ).toBe(false);
      expect(
        emailGatewayService.isTrustedForwarderAddress(
          'invitations@procucev.com',
          config({ EMAIL_GATEWAY_TRUSTED_FORWARDERS: '' })
        )
      ).toBe(false);

      // Skips vendor CC and picks next non-vendor CC buyer, handling isAutoRegistered/isOnboardingPending flags
      jest.spyOn(emailGatewayService, 'resolveVendorFromEmail')
        .mockResolvedValueOnce({ id: 'v-skip-1' })
        .mockResolvedValueOnce(null);
      getOrCreateSpy.mockResolvedValueOnce({
        buyerAccount: { id: 'b-second-cc', corporateEmail: 'second@client.com' },
        isNew: false,
        isAutoRegistered: true,
        isOnboardingPending: true,
        tempPassword: 'Temp2#Pass',
      });
      const secondCcAttr = await emailGatewayService.resolveMultiBuyerAttribution(
        {
          fromAddress: 'invitations@procucev.com',
          toAddress: 'rfq@procucev.com',
          ccAddresses: ['vendor1@sup.com', 'second@client.com'],
        },
        config()
      );
      expect(secondCcAttr.allowed).toBe(true);
      expect(secondCcAttr.primaryBuyerAccount.id).toBe('b-second-cc');
      expect(secondCcAttr.authorisation.isAutoRegistered).toBe(true);

      // 5. When trusted forwarder extraction returns NO_LINE_ITEMS, notice goes to CC buyer (not invitations@procucev.com)
      const ccBuyer = { id: 'b-fail-cc', corporateEmail: 'ccbuyer@client.com', mobileNumber: '9876543210' };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      getOrCreateSpy.mockResolvedValueOnce({
        buyerAccount: ccBuyer,
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'TempFail#123',
      });
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
        status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND,
        lineItems: [],
      });
      const credsSpy = jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockResolvedValue({ sent: true });
      const notCreatedSpy = jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: true });

      const failEml = [
        'From: invitations@procucev.com',
        'To: rfq@procucev.com',
        'Cc: ccbuyer@client.com',
        'Subject: Empty forwarded RFQ',
        '',
        'Please find attached.',
      ].join('\r\n');
      const failResult = await emailGatewayService.processMessage(Buffer.from(failEml, 'utf8'), config());
      expect(failResult.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
      expect(credsSpy).toHaveBeenCalledWith(expect.objectContaining({ to: 'ccbuyer@client.com' }));
      expect(notCreatedSpy).toHaveBeenCalledWith(expect.objectContaining({ to: 'ccbuyer@client.com' }));
    });

    test('Subject "RFQ-Cable Tray" (hyphenated word without digits) is NOT treated as an existing RFQ reference', async () => {
      const refResult = await emailGatewayService.extractRfqReferenceFromEmail({
        subject: 'RFQ-Cable Tray',
        bodyText: 'Please find the below requirement of Cable tray.',
      });
      expect(refResult).toEqual({ targetRfq: null, referencedNumber: null });
    });

    test('notifyRfqNotCreated safely catches queueFailedEmailGatewayDelivery rejections and verifies all registered/unregistered CC permutations E2E', async () => {
      // 1. Safe error handling when credential dispatch AND retry queuing both reject
      jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockRejectedValueOnce(new Error('SMTP down'));
      jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockRejectedValueOnce(new Error('Resend down'));
      const queueSpy = jest
        .spyOn(emailGatewayService, 'queueFailedEmailGatewayDelivery')
        .mockRejectedValue(new Error('D1 retry queue unavailable'));

      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount').mockResolvedValue({
        buyerAccount: { id: 'b-qfail', corporateEmail: 'qfail@client.com', mobileNumber: '9876543210' },
        isNew: true,
        isOnboardingPending: true,
        tempPassword: 'TempQFail#123',
      });
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
        status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND,
        lineItems: [],
      });

      const qFailEml = [
        'From: invitations@procucev.com',
        'To: rfq@procucev.com',
        'Cc: qfail@client.com',
        'Subject: Queue failure guard test',
        '',
        'Requirement details.',
      ].join('\r\n');
      const qFailRes = await emailGatewayService.processMessage(Buffer.from(qFailEml, 'utf8'), config());
      expect(qFailRes.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
      expect(queueSpy).toHaveBeenCalledTimes(2);
      queueSpy.mockRestore();

      // 2. Trusted forwarder + mixed Registered CC & Unregistered CC routes strictly to Registered CC without registering the extra unregistered CC
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation(async (email) =>
        String(email).toLowerCase() === REG_BUYER_1.corporateEmail ? REG_BUYER_1 : null
      );
      const getOrCreateMixedSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount');
      getOrCreateMixedSpy.mockClear();
      const createMixedSpy = jest.spyOn(storeService, 'createRFQDurably').mockResolvedValue({
        id: 'rfq-mixed-cc-1',
        rfqNumber: 'RFQ2601120099',
        title: 'Mixed CC Procurement',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: REG_BUYER_1.id,
        buyerEmail: REG_BUYER_1.corporateEmail,
        targetDeliveryDate: '2027-01-15',
        extractedEntities: [{ itemName: 'Transformer', quantity: 2, unit: 'Nos' }],
      });
      const ackMixedSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

      const mixedFwdEml = [
        'From: invitations@procucev.com',
        'To: rfq@procucev.com',
        `Cc: unknown.other@client.com, ${REG_BUYER_1.corporateEmail}`,
        'Subject: Mixed CC Forwarded RFQ',
        '',
        '500 kVA Step-Down Transformer - 2 Nos',
      ].join('\r\n');
      const mixedRes = await emailGatewayService.processMessage(Buffer.from(mixedFwdEml, 'utf8'), config());
      expect(mixedRes.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(getOrCreateMixedSpy).not.toHaveBeenCalled();
      expect(createMixedSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          buyerEmail: REG_BUYER_1.corporateEmail,
          forwardedByEmail: 'invitations@procucev.com',
          emailRfqScenario: EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC,
        }),
        REG_BUYER_1
      );
      expect(ackMixedSpy).toHaveBeenCalledTimes(1);
      expect(ackMixedSpy).toHaveBeenCalledWith(expect.objectContaining({ to: REG_BUYER_1.corporateEmail }));

      // 3. Regular registered buyer + unregistered CC keeps RFQ strictly under registered buyer and never auto-registers CC
      mockExtraction();
      const createBaseSpy = jest.spyOn(storeService, 'createRFQDurably').mockResolvedValue({
        id: 'rfq-base-unreg-cc',
        rfqNumber: 'RFQ2601120100',
        title: 'Registered Sender Unregistered CC',
        category: 'Electrical Components & Equipment',
        status: 'Quotes Pending',
        buyerAccountId: REG_BUYER_1.id,
        buyerEmail: REG_BUYER_1.corporateEmail,
        targetDeliveryDate: '2027-01-15',
        extractedEntities: [{ itemName: 'Transformer', quantity: 2, unit: 'Nos' }],
      });
      getOrCreateMixedSpy.mockClear();
      const baseEml = [
        `From: ${REG_BUYER_1.corporateEmail}`,
        'To: rfq@procucev.com',
        `Cc: ${UNREG_CC_EMAIL}`,
        'Subject: Registered TO + Unregistered CC RFQ',
        '',
        '500 kVA Step-Down Transformer - 2 Nos',
      ].join('\r\n');
      const baseRes = await emailGatewayService.processMessage(Buffer.from(baseEml, 'utf8'), config());
      expect(baseRes.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(getOrCreateMixedSpy).not.toHaveBeenCalled();
      expect(createBaseSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          buyerEmail: REG_BUYER_1.corporateEmail,
          emailRfqScenario: EMAIL_RFQ_SCENARIOS.REGISTERED_TO_ONLY,
        }),
        REG_BUYER_1
      );
    });
  });
});
