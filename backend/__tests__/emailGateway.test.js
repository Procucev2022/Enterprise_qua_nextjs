const request = require('supertest');
const app = require('../src/app');
const emailGatewayService = require('../src/services/emailGatewayService');
const emailGatewayQueries = require('../src/db/emailGatewayQueries');
const emailIngestionService = require('../src/services/emailIngestionService');
const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const dbPool = require('../src/db/pool');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const { logger } = require('../src/services/loggerService');
const {
  EMAIL_GATEWAY_CONFIG,
  VENDOR_EMAIL_GATEWAY_CONFIG,
  EMAIL_GATEWAY_MESSAGES,
  EMAIL_GATEWAY_DELIVERY_KIND,
  EMAIL_INGESTION_STATUS,
  resolveBuyerSourcingMode,
  BUYER_SUBSCRIPTION_TO_SOURCING_MODE,
} = require('../src/config/constants');
const { authHeader } = require('./testHelpers');
const fixtures = require('./fixtures/sampleRequisitionEmail');
const taxonomyFixture = require('./fixtures/categoryTaxonomy');

// ==============================================================================
// AUTONOMOUS EMAIL INGESTION GATEWAY
// ==============================================================================
// The gateway reuses the parser and extractor wholesale, so this suite is about
// the three things only it decides: who is allowed to raise a requisition by
// email, that a message is never ingested twice, and that an ingested RFQ is
// stored durably before its per-message idempotency record and buyer notice.
// ==============================================================================

const { INGESTION_OUTCOME } = emailGatewayQueries;

// Only resolveConfig()-level fields remain meaningful here — "configured"
// in the Gmail-API sense is a separate check against mailerService, mocked
// per test (see resolveConfig describe block below and GMAIL_API_ENV further
// down for tests that poll through the real Gmail API path).
const FULL_ENV = {
  EMAIL_GATEWAY_ENABLED: 'true',
  EMAIL_GATEWAY_USER: 'intake@procucev.com',
};

const SENDER = 'project.procurement@lt-heavy.com';

// The auto-reply cooldown reads the ledger; by default no earlier notice exists.
// Tests about the cooldown itself override this.
beforeEach(() => {
  emailGatewayService.resetAutoReplyMemory();
  jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
});

function buyerAccount(overrides = {}) {
  return {
    id: 'buyer-acc-101',
    organizationName: 'L&T Heavy Engineering',
    corporateEmail: SENDER,
    subscriptionPlan: 'version_2',
    remainingFreeRFQs: 5,
    city: 'Bangalore',
    state: 'Karnataka',
    pincode: '560001',
    ...overrides,
  };
}

describe('emailGatewayService.resolveConfig', () => {
  test('defaults to disabled with a two-minute interval', () => {
    const config = emailGatewayService.resolveConfig({});
    expect(config.enabled).toBe(false);
    expect(config.mailbox).toBe('INBOX');
    expect(config.pollIntervalMs).toBe(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS);
    expect(config.maxPerPoll).toBe(EMAIL_GATEWAY_CONFIG.DEFAULT_MAX_PER_POLL);
  });

  // Each poll opens a connection and may call Gemini per message, so a
  // misconfigured interval must not be honoured.
  test('clamps the interval to the floor', () => {
    const config = emailGatewayService.resolveConfig({ EMAIL_GATEWAY_POLL_MS: '1000' });
    expect(config.pollIntervalMs).toBe(EMAIL_GATEWAY_CONFIG.MIN_POLL_MS);
  });

  test('honours an interval above the floor', () => {
    expect(emailGatewayService.resolveConfig({ EMAIL_GATEWAY_POLL_MS: '600000' }).pollIntervalMs).toBe(600000);
  });

  test('never drops below one message per poll', () => {
    expect(emailGatewayService.resolveConfig({ EMAIL_GATEWAY_MAX_PER_POLL: '0' }).maxPerPoll).toBe(1);
  });

  test('parses the allow-lists into lowercase entries', () => {
    const config = emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ALLOWED_SENDERS: ' A@B.com , c@d.com ,, ',
      EMAIL_GATEWAY_ALLOWED_DOMAINS: 'LT-Heavy.com',
    });
    expect(config.allowedSenders).toEqual(['a@b.com', 'c@d.com']);
    expect(config.allowedDomains).toEqual(['lt-heavy.com']);
  });

  // isConfigured() now delegates entirely to the Gmail API identity checks
  // in mailerService (IMAP support was removed — Cloudflare Workers cannot
  // hold an IMAP socket open), so it is independent of the env object
  // passed into resolveConfig.
  afterEach(() => jest.restoreAllMocks());

  test('isConfigured is false when the Gmail API is not configured', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(false);
    expect(emailGatewayService.isConfigured(emailGatewayService.resolveConfig({}))).toBe(false);
  });

  test('isConfigured is true once the Gmail API is configured', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    expect(emailGatewayService.isConfigured(emailGatewayService.resolveConfig({}))).toBe(true);
  });

  test('isConfigured checks the vendor Gmail API identity for the vendor mailbox', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(false);
    jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(true);
    expect(emailGatewayService.isConfigured(emailGatewayService.resolveVendorConfig({}))).toBe(true);
  });
});

// ── The security control ──────────────────────────────────────────────────────
// Without this, anyone who learns the intake address could inject RFQs and reach
// the vendor panel. It is also a functional bar: an RFQ with no buyerAccountId
// would appear on nobody's dashboard.
describe('emailGatewayService.resolveSenderAuthorisation', () => {
  afterEach(() => jest.restoreAllMocks());

  const config = (env = {}) => emailGatewayService.resolveConfig({ ...FULL_ENV, ...env });

  test('refuses a message with no sender address', async () => {
    const result = await emailGatewayService.resolveSenderAuthorisation('', config());
    expect(result.allowed).toBe(false);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.SENDER_MISSING);
  });

  test('allows a sender registered as a buyer account', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    const result = await emailGatewayService.resolveSenderAuthorisation(SENDER, config());
    expect(result.allowed).toBe(true);
    expect(result.buyerAccount.id).toBe('buyer-acc-101');
  });

  test('refuses a sender with no buyer account', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
    const result = await emailGatewayService.resolveSenderAuthorisation('stranger@example.com', config());
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('No buyer account is registered');
  });

  test('matches the address case-insensitively', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    expect((await emailGatewayService.resolveSenderAuthorisation(SENDER.toUpperCase(), config())).allowed).toBe(true);
  });

  test('an explicit sender list excludes everyone else', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    const cfg = config({ EMAIL_GATEWAY_ALLOWED_SENDERS: 'someone.else@corp.com' });
    const result = await emailGatewayService.resolveSenderAuthorisation(SENDER, cfg);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('not on EMAIL_GATEWAY_ALLOWED_SENDERS');
  });

  test('an explicit sender list still requires an owning account', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
    const cfg = config({ EMAIL_GATEWAY_ALLOWED_SENDERS: SENDER });
    const result = await emailGatewayService.resolveSenderAuthorisation(SENDER, cfg);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('No buyer account is registered');
  });

  test('a listed sender with an account is allowed', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    const cfg = config({ EMAIL_GATEWAY_ALLOWED_SENDERS: SENDER });
    expect((await emailGatewayService.resolveSenderAuthorisation(SENDER, cfg)).allowed).toBe(true);
  });

  test('a domain list narrows the baseline rule', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    const cfg = config({ EMAIL_GATEWAY_ALLOWED_DOMAINS: 'other.com' });
    const result = await emailGatewayService.resolveSenderAuthorisation(SENDER, cfg);
    expect(result.allowed).toBe(false);
    expect(result.reason).toContain('not on EMAIL_GATEWAY_ALLOWED_DOMAINS');
  });

  test('a sender on a listed domain with an account is allowed', async () => {
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    const cfg = config({ EMAIL_GATEWAY_ALLOWED_DOMAINS: 'lt-heavy.com' });
    expect((await emailGatewayService.resolveSenderAuthorisation(SENDER, cfg)).allowed).toBe(true);
  });
});

describe('emailGatewayService.processMessage', () => {
  beforeEach(() => {
    rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rfqIngestionService.resetTaxonomyIndex();
  });

  const raw = () => Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8');
  const config = () => emailGatewayService.resolveConfig(FULL_ENV);

  const mockExtraction = (overrides = {}) =>
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      documentTitle: 'Centrifugal Pumps',
      lineItems: [{ itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' }],
      ...overrides,
    });

  // A gateway RFQ follows the buyer's active sourcing mode and quote status.
  test('raises the RFQ in Quotes Pending status awaiting quotes', async () => {
    mockExtraction();
    const created = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-1', rfqNumber: 'RFQ-2026-0001', status: 'Quotes Pending' });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    const [payload, account] = created.mock.calls[0];
    expect(payload.status).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_STATUS);
    expect(payload.status).toBe('Quotes Pending');
    // The sourcing mode is resolved from the buyer plan, with the gateway
    // default used only for accounts without an active mode.
    expect(payload.sourcingMode).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_SOURCING_MODE);
    expect(payload.source).toBe('email_gateway');
    expect(payload.id).toMatch(/^rfq-email-[a-f0-9]{32}$/);
    expect(payload.sourceEmail).toBe(SENDER);
    expect(account.id).toBe('buyer-acc-101');
    expect(result.rfq.rfqNumber).toBe('RFQ-2026-0001');
  }, 30000);

  test('does not record or charge an email RFQ when its durable create fails', async () => {
    mockExtraction();
    const persistenceError = Object.assign(new Error('database unavailable'), {
      statusCode: 503,
      code: 'PERSISTENCE_UNAVAILABLE',
    });
    const createDurably = jest.spyOn(storeService, 'createRFQDurably').mockRejectedValue(persistenceError);
    const recordProcessed = jest.spyOn(emailGatewayQueries, 'recordProcessed');
    const consumeCredit = jest.spyOn(storeService, 'consumeRFQCreditIfApplicable');

    await expect(emailGatewayService.processMessage(raw(), config())).rejects.toBe(persistenceError);

    expect(createDurably).toHaveBeenCalledWith(expect.objectContaining({
      id: expect.stringMatching(/^rfq-email-[a-f0-9]{32}$/),
      source: 'email_gateway',
    }), expect.objectContaining({ id: 'buyer-acc-101' }));
    expect(recordProcessed).not.toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.RFQ_GROUP_CREATED,
    }));
    expect(consumeCredit).not.toHaveBeenCalled();
  });

  // Email-ingested RFQs must consume a sourcing credit exactly like a
  // portal/AI-created RFQ — previously they bypassed the credit rule entirely.
  test('consumes a sourcing credit for the ingested RFQ via the shared store rule', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-credit', rfqNumber: 'RFQ-CREDIT-1' });
    const consumeSpy = jest
      .spyOn(storeService, 'consumeRFQCreditIfApplicable')
      .mockReturnValue({ consumed: true, remaining: 4 });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(consumeSpy).toHaveBeenCalledTimes(1);
    const [account, mode] = consumeSpy.mock.calls[0];
    expect(account.id).toBe('buyer-acc-101');
    // The mode passed to the credit rule is the one resolved from the buyer's plan.
    expect(mode).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_SOURCING_MODE);
  });

  // Confirmed live: an outbound notification (RFQ ack, quote ack/failure)
  // replying to a sender who happens to equal the gateway's own watched
  // address lands right back in that same mailbox — without this guard the
  // gateway treats its own notification as a fresh inbound message, fails it,
  // sends another notification, and loops forever (one real incident sent a
  // new failure email every poll cycle indefinitely).
  test('ignores a message from the gateway\'s own configured address, without replying — breaks the self-mail notification loop', async () => {
    const selfMailEml = [
      'Return-Path: <intake@procucev.com>',
      'Message-ID: <loop-1@procucev.com>',
      'Date: Mon, 07 Sep 2026 09:14:22 +0530',
      'From: Procucev Intake <intake@procucev.com>',
      'To: intake@procucev.com',
      'Subject: Action Required – Quotation Could Not Be Processed for RFQ RFQ-2026-0001',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Your quotation could not be processed.',
      '',
    ].join('\r\n');

    const sendFailureSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail');
    const sendAckSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail');
    const createSpy = jest.spyOn(storeService, 'createRFQ');

    const result = await emailGatewayService.processMessage(Buffer.from(selfMailEml, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    // No reply of any kind — sending one is exactly what would re-arm the loop.
    expect(sendFailureSpy).not.toHaveBeenCalled();
    expect(sendAckSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  test.each([
    'SMTP_FROM',
    'VENDOR_SMTP_FROM',
    'VENDOR_DIRECT_RFQ_EMAIL_ADDRESS',
    'QUOTE_ALERT_GMAIL_SENDER_EMAIL',
  ])('ignores a message from the platform sender configured by %s', async (senderEnv) => {
    const senderAddress = 'platform-mailer@example.com';
    const previousValue = process.env[senderEnv];
    process.env[senderEnv] = `Procucev Notifications <${senderAddress}>`;
    const selfMailEml = [
      'Message-ID: <configured-loop@example.com>',
      'From: Procucev Notifications <platform-mailer@example.com>',
      'To: intake@procucev.com',
      'Subject: Inquiry Logged for RFQ RFQ-2026-0001',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Please clarify the delivery location.',
    ].join('\r\n');

    try {
      const sendAckSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail');
      const sendFailureSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail');
      const result = await emailGatewayService.processMessage(Buffer.from(selfMailEml, 'utf8'), config());

      expect(result.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
      expect(sendAckSpy).not.toHaveBeenCalled();
      expect(sendFailureSpy).not.toHaveBeenCalled();
    } finally {
      if (previousValue === undefined) {
        delete process.env[senderEnv];
      } else {
        process.env[senderEnv] = previousValue;
      }
    }
  });

  // Real incident: a bounce ("Undeliverable: ...") for a notification the
  // gateway itself sent was treated as a genuine unauthorized sender, so the
  // gateway replied with ANOTHER "unauthorized buyer" notification straight
  // back to the bounce address — which bounced again, generating another
  // copy of the same message, reprocessed (and re-notified) on every single
  // poll cycle forever, since an unauthorized sender is deliberately never
  // marked read. That eventually rate-limited the Gmail API account this ran
  // under, blocking every other outbound send and poll.
  test('skips a mail-system bounce/auto-reply without notifying it, breaking the bounce notification loop', async () => {
    const bounceEml = [
      'Return-Path: <>',
      'Message-ID: <bounce-1@mrd-tw.us-east-1.eo.internal>',
      'Date: Wed, 30 Sep 2026 17:50:25 +0000',
      'From: Mail Delivery Subsystem <postmaster@hiredify-com-bounceio-net.bounceio.net>',
      'To: srinu20252026@gmail.com',
      'Subject: Undeliverable: Enterprise QUA - Buyer Registration Required',
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      'Your message could not be delivered.',
      '',
    ].join('\r\n');

    const sendAckSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail');
    const createSpy = jest.spyOn(storeService, 'createRFQ');

    const result = await emailGatewayService.processMessage(Buffer.from(bounceEml, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    // No reply of any kind — sending one is exactly what re-arms the loop.
    expect(sendAckSpy).not.toHaveBeenCalled();
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('refuses a message the parser cannot read', async () => {
    const result = await emailGatewayService.processMessage(Buffer.from(''), config());
    expect(result.status).toBe(INGESTION_OUTCOME.UNREADABLE);
    expect(result.detail).toContain('could not be read');
  });

  test('refuses an unauthorised sender before calling the extractor', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(null);
    const extract = mockExtraction();

    const result = await emailGatewayService.processMessage(raw(), emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_AUTO_REGISTER: 'false' }));

    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    // Quota is not spent on a message that was never going to be accepted.
    expect(extract).not.toHaveBeenCalled();
  });

  test('records an extraction that found nothing', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
  });

  test('throws a retryable error when extraction could not run (unconfigured)', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NOT_CONFIGURED, lineItems: [] });
    await expect(emailGatewayService.processMessage(raw(), config())).rejects.toMatchObject({
      name: 'RetryableIngestionError',
    });
  });

  test('records a message whose rows were all discarded', async () => {
    // Rows with no description are dropped by the shared normaliser.
    mockExtraction({ lineItems: [{ quantity: 4, unit: 'Nos' }] });
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    expect(result.detail).toBe(EMAIL_GATEWAY_MESSAGES.NO_ITEMS_ACCEPTED);
  });

  test('accepts a base64 string as well as a buffer', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-2', rfqNumber: 'RFQ-2026-0002' });

    const result = await emailGatewayService.processMessage(
      Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8').toString('base64'),
      config()
    );

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
  });

  test('dispatches RFQ acknowledgement email to buyer upon successful RFQ creation', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack', rfqNumber: 'RFQ-ACK-001', title: 'Ack Test RFQ' });
    const sendAckSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(sendAckSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        to: SENDER,
        rfqNumber: 'RFQ-ACK-001',
      })
    );
  });

  test('catches errors gracefully if RFQ acknowledgement email fails to send', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-err', rfqNumber: 'RFQ-ERR-001', title: 'Err RFQ' });
    jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockRejectedValueOnce(new Error('SMTP connection timed out'));

    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
  });

  test('catches errors gracefully if unauthorized buyer notification email fails to send', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(null);
    jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockRejectedValueOnce(new Error('SMTP down'));
    const result = await emailGatewayService.processMessage(raw(), emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_AUTO_REGISTER: 'false' }));
    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
  });

  test('handles buyerName variations and empty accepted line items', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-var', rfqNumber: 'RFQ-VAR' });
    const sendAckSpy = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });

    // 1. With contactPerson
    storeService.getBuyerAccountByEmail.mockReturnValueOnce(buyerAccount({ contactPerson: 'Jane Doe' }));
    await emailGatewayService.processMessage(raw(), config());
    expect(sendAckSpy).toHaveBeenCalledWith(expect.objectContaining({ buyerName: 'Jane Doe' }));

    // 2. Without contactPerson, but with organizationName
    const secondMessage = Buffer.from(
      fixtures.PLAIN_REQUISITION_EML.replace(/Message-ID:.*\r?\n/i, 'Message-ID: <rfq-var-second@procucev.test>\r\n'),
      'utf8'
    );
    storeService.getBuyerAccountByEmail.mockReturnValueOnce({
      id: 'b2',
      organizationName: 'Acme Industries',
      corporateEmail: SENDER,
    });
    await emailGatewayService.processMessage(secondMessage, config());
    expect(sendAckSpy).toHaveBeenCalledWith(expect.objectContaining({ buyerName: 'Acme Industries' }));

    // 3. When classification accepted is 0 for groups
    jest.spyOn(rfqIngestionService, 'buildRFQDraft').mockResolvedValueOnce({
      draft: {},
      classification: { accepted: 0, needsReview: 0 },
    });
    const res = await emailGatewayService.processMessage(raw(), config());
    expect(res.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);

    // 4. When processLineItemsAndGroups returns empty groups
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValueOnce([]);
    const resEmpty = await emailGatewayService.processMessage(raw(), config());
    expect(resEmpty.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    expect(resEmpty.detail).toBe(EMAIL_GATEWAY_MESSAGES.NO_ITEMS_ACCEPTED);
  });
});


// Rebuilt from scratch (2026-09-29): inbound RFQ email ingestion via the
// Gmail REST API instead of IMAP, which cannot hold a reliable socket open
// from Cloudflare Workers at all (confirmed live all session: every
// scheduled IMAP poll failed with "Unexpected close"/"NoConnection"). Same
// processMessage()/emailGatewayQueries ledger as the IMAP describe block
// above — only the transport differs.
describe('emailGatewayService.pollViaGmailApi', () => {
  const googleapis = require('googleapis');

  beforeEach(() => {
    rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-1', rfqNumber: 'RFQ-2026-0001' });
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
    jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      lineItems: [{ itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' }],
    });
  });

  afterEach(() => {
    emailGatewayService.runtime.isPolling = false;
    jest.restoreAllMocks();
    rfqIngestionService.resetTaxonomyIndex();
  });

  function gmailApi({ messages = [{ id: 'm1' }], raw = fixtures.PLAIN_REQUISITION_EML, resultSizeEstimate } = {}) {
    const list = jest.fn().mockResolvedValue({ data: { messages, resultSizeEstimate } });
    const get = jest.fn().mockResolvedValue({
      data: raw ? { raw: Buffer.from(raw, 'utf8').toString('base64url') } : {},
    });
    const modify = jest.fn().mockResolvedValue({});
    return { users: { messages: { list, get, modify } } };
  }

  test('skipped when the Gmail API buyer identity is not configured', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue(null);
    const result = await emailGatewayService.pollViaGmailApi();
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);
  });

  test('refuses to overlap with a run already in progress', async () => {
    emailGatewayService.runtime.isPolling = true;
    emailGatewayService.runtime.pollStartedAt = Date.now();
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const result = await emailGatewayService.pollViaGmailApi();
    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.POLL_ALREADY_RUNNING);
  });

  test('a stale in-flight flag from a hung run does not block later polls', async () => {
    emailGatewayService.runtime.isPolling = true;
    emailGatewayService.runtime.pollStartedAt = Date.now() - 7 * 60 * 1000;
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(gmailApi());

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.reason).not.toBe(EMAIL_GATEWAY_MESSAGES.POLL_ALREADY_RUNNING);
    expect(result.ingested).toBe(1);
  });

  test('a Gmail call that never answers is abandoned after the timeout and releases the poll flag', async () => {
    jest.useFakeTimers();
    try {
      jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
      const api = gmailApi();
      api.users.messages.list.mockReturnValue(new Promise(() => {}));
      jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

      const poll = emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));
      await jest.advanceTimersByTimeAsync(60_000);
      const result = await poll;

      expect(result.error).toMatch(/Gmail inbox list timed out/);
      expect(emailGatewayService.runtime.isPolling).toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  test('ingests an unread message and clears the UNREAD label afterwards', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.ingested).toBe(1);
    expect(result.considered).toBe(1);
    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ status: INGESTION_OUTCOME.INGESTED, rfqNumber: 'RFQ-2026-0001' })
    );
    // Flagged only after the ledger write, same ordering the IMAP path uses.
    expect(api.users.messages.modify).toHaveBeenCalledWith({
      userId: 'me',
      id: 'm1',
      requestBody: { removeLabelIds: ['UNREAD'] },
    });
  });

  // Regression coverage for a real production bug: the query used to bound
  // itself with `after:<runtime.watchingSince>`, an in-memory value that
  // resets to "now" on every fresh Workers isolate. Confirmed live: a test
  // email sent minutes earlier was never found because the isolate serving
  // the poll request had `watchingSince` set later than the email's own
  // timestamp. The query must never depend on that ephemeral value.
  test('lists unread mail without an after: date bound, since runtime.watchingSince cannot be relied on across Workers isolates', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);
    emailGatewayService.runtime.watchingSince = new Date(Date.now() + 60_000).toISOString(); // even a "future" isolate reset must not exclude mail

    await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(api.users.messages.list).toHaveBeenCalledWith(
      expect.objectContaining({ q: 'is:unread' })
    );
  });

  test('skips a message already in the ledger without re-ingesting it', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(true);
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.ingested).toBe(0);
    expect(storeService.createRFQ).not.toHaveBeenCalled();
    expect(api.users.messages.modify).toHaveBeenCalledWith({
      userId: 'me',
      id: 'm1',
      requestBody: { removeLabelIds: ['UNREAD'] },
    });
  });

  test('tolerates a failing mark-read when skipping an already-processed message', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(true);
    const api = gmailApi();
    api.users.messages.modify.mockRejectedValue(new Error('label update failed'));
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    // The rejected mark-read is swallowed; the message is still reported as already processed.
    expect(result.ingested).toBe(0);
    expect(result.outcomes[0].status).toBe(EMAIL_GATEWAY_MESSAGES.ALREADY_PROCESSED);
  });

  test('records a message whose raw body could not be fetched', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const api = gmailApi({ raw: null });
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.outcomes[0].status).toBe(INGESTION_OUTCOME.UNREADABLE);
    expect(result.ingested).toBe(0);
  });

  test('tolerates a mailbox with nothing unread', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const api = gmailApi({ messages: [] });
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.considered).toBe(0);
    expect(result.ingested).toBe(0);
  });

  test('reports a list/auth failure through the result rather than throwing (e.g. an insufficiently-scoped token)', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue({
      users: { messages: { list: jest.fn().mockRejectedValue(new Error('Insufficient Permission')) } },
    });

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.error).toBe('Insufficient Permission');
    expect(emailGatewayService.runtime.lastError).toBe('Insufficient Permission');
  });

  test('one unusable message does not abort the batch', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const list = jest.fn().mockResolvedValue({ data: { messages: [{ id: 'bad' }, { id: 'good' }] } });
    const get = jest.fn(async ({ id }) => {
      if (id === 'bad') throw new Error('fetch exploded');
      return { data: { raw: Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8').toString('base64url') } };
    });
    const modify = jest.fn().mockResolvedValue({});
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue({ users: { messages: { list, get, modify } } });

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));

    expect(result.considered).toBe(2);
    expect(result.ingested).toBe(1);
    expect(result.outcomes.some((o) => o.status === INGESTION_OUTCOME.FAILED)).toBe(true);
  });

  test('records multiple comma-separated rfqNumbers when processMessage returns multiple RFQs', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayService, 'processMessage').mockResolvedValueOnce({
      status: INGESTION_OUTCOME.INGESTED,
      rfqs: [{ id: 'rfq-1', rfqNumber: 'RFQ-1' }, { id: 'rfq-2', rfqNumber: 'RFQ-2' }],
      rfq: { id: 'rfq-1', rfqNumber: 'RFQ-1' },
      message: { messageId: '<multi-rfq@corp.com>', fromAddress: 'buyer@corp.com' },
    });
    const api = gmailApi({ messages: [{ id: 'm-multi' }] });
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));
    expect(result.ingested).toBe(1);
    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ rfqNumber: 'RFQ-1, RFQ-2' })
    );
  });

  test('pollOnce delegates to pollViaGmailApi when the Gmail API buyer identity is configured', async () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    const delegateSpy = jest
      .spyOn(emailGatewayService, 'pollViaGmailApi')
      .mockResolvedValue({ skipped: false, ingested: 3 });

    const result = await emailGatewayService.pollOnce(emailGatewayService.resolveConfig(FULL_ENV));

    expect(delegateSpy).toHaveBeenCalled();
    expect(result.ingested).toBe(3);
  });

  test('pollVendorViaGmailApi reads the vendor inbox via the vendor OAuth client and ingests through the same path', async () => {
    jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const result = await emailGatewayService.pollVendorViaGmailApi(emailGatewayService.resolveVendorConfig(FULL_ENV));

    expect(result.skipped).not.toBe(true);
    expect(api.users.messages.list).toHaveBeenCalled();
  });

  test('pollVendorViaGmailApi is skipped when the vendor Gmail identity is not configured', async () => {
    jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue(null);
    const result = await emailGatewayService.pollVendorViaGmailApi();
    expect(result.skipped).toBe(true);
  });

  // Per-deployment kill switch for the CRON poll path (dev/prod isolation).
  test('buyer cron poll is skipped with reason DISABLED when the gateway is disabled, without touching the mailbox', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const gmailSpy = jest.spyOn(googleapis.google, 'gmail');

    const result = await emailGatewayService.pollViaGmailApi(
      emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_ENABLED: 'false' })
    );

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.DISABLED);
    // A disabled deployment never lists/fetches/modifies the mailbox.
    expect(gmailSpy).not.toHaveBeenCalled();
  });

  test('vendor cron poll is skipped with reason DISABLED when the vendor gateway is disabled, without touching the mailbox', async () => {
    jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
    const gmailSpy = jest.spyOn(googleapis.google, 'gmail');

    const result = await emailGatewayService.pollVendorViaGmailApi(
      emailGatewayService.resolveVendorConfig({ ...FULL_ENV, VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'false' })
    );

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.DISABLED);
    expect(gmailSpy).not.toHaveBeenCalled();
  });

  // Guard ordering: NOT_CONFIGURED must win over DISABLED so an unconfigured
  // deployment still reports NOT_CONFIGURED even when the flag is off.
  test('an unconfigured deployment reports NOT_CONFIGURED even when the gateway is disabled', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue(null);

    const result = await emailGatewayService.pollViaGmailApi(
      emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_ENABLED: 'false' })
    );

    expect(result.skipped).toBe(true);
    expect(result.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);
  });

  test('isConfigured/describeConfigurationFault treat the buyer Gmail API and IMAP-based vendor gateway independently', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(false);

    const buyerConfig = emailGatewayService.resolveConfig({});
    const vendorConfig = emailGatewayService.resolveVendorConfig({});

    expect(emailGatewayService.isConfigured(buyerConfig)).toBe(true);
    expect(emailGatewayService.describeConfigurationFault(buyerConfig)).toBeNull();
    // The vendor mailbox's own Gmail API identity is unconfigured, and it
    // must not be reported as configured just because the buyer's is.
    expect(emailGatewayService.isConfigured(vendorConfig)).toBe(false);
  });

  test('pollViaGmailApi records AUTH_REVOKED cooldown on invalid_grant and skips subsequent polls until rotated', async () => {
    const mailTransport = require('../src/services/mailTransport');
    mailTransport.resetCooldowns();
    jest.spyOn(mailTransport, 'loadPersistedCooldowns').mockResolvedValue(true);
    jest.spyOn(mailTransport, 'flushPendingCooldownWrites').mockResolvedValue();
    if (typeof mailerService.getGmailOAuthClient !== 'function') mailerService.getGmailOAuthClient = () => ({});
    if (typeof mailerService.getGmailProviderKey !== 'function') mailerService.getGmailProviderKey = () => '';
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(mailerService, 'getGmailProviderKey').mockReturnValue('gmail:buyer:testfp');

    const invalidGrantErr = new Error('invalid_grant');
    const api = {
      users: {
        labels: {
          list: jest.fn().mockRejectedValue(invalidGrantErr),
          create: jest.fn(),
        },
        messages: {
          list: jest.fn(),
        },
      },
    };
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);

    const first = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));
    expect(first.error).toBe('invalid_grant');
    // Rethrows AUTH_REVOKED from label lookup immediately rather than issuing additional messages.list calls
    expect(api.users.messages.list).not.toHaveBeenCalled();
    expect(mailTransport.getCooldown('gmail:buyer:testfp')).toBeTruthy();

    api.users.labels.list.mockClear();
    const second = await emailGatewayService.pollViaGmailApi(emailGatewayService.resolveConfig(FULL_ENV));
    expect(second).toMatchObject({ skipped: true, status: 'cooling_down' });
    expect(api.users.labels.list).not.toHaveBeenCalled();
    expect(api.users.messages.list).not.toHaveBeenCalled();
    mailTransport.resetCooldowns();
  });

  test('pollViaGmailApi warns once per cooldown instead of on every skipped poll', async () => {
    const mailTransport = require('../src/services/mailTransport');
    emailGatewayService.resetPollCooldownWarnings();
    jest.spyOn(mailTransport, 'loadPersistedCooldowns').mockResolvedValue(true);
    if (typeof mailerService.getGmailOAuthClient !== 'function') mailerService.getGmailOAuthClient = () => ({});
    if (typeof mailerService.getGmailProviderKey !== 'function') mailerService.getGmailProviderKey = () => '';
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(mailerService, 'getGmailProviderKey').mockReturnValue('gmail:buyer:warnonce');
    const until = Date.now() + 60 * 60 * 1000;
    const getCooldown = jest.spyOn(mailTransport, 'getCooldown')
      .mockReturnValue({ until, reason: 'credentials rejected: invalid_grant' });
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    const skipWarnings = () => warn.mock.calls.filter(([message]) => message === 'Email gateway poll skipped: Gmail credentials are cooling down');
    const config = emailGatewayService.resolveConfig(FULL_ENV);

    for (let minute = 0; minute < 3; minute += 1) {
      await expect(emailGatewayService.pollViaGmailApi(config)).resolves.toEqual({
        skipped: true,
        status: 'cooling_down',
        reason: 'credentials rejected: invalid_grant',
        until: new Date(until).toISOString(),
      });
    }
    expect(skipWarnings()).toHaveLength(1);
    expect(skipWarnings()[0][1]).toEqual(expect.objectContaining({ providerKey: 'gmail:buyer:warnonce', until: new Date(until).toISOString() }));

    // A new cooldown (the replaced token failed again) is reported.
    getCooldown.mockReturnValue({ until: until + 1000, reason: 'credentials rejected: invalid_grant' });
    await emailGatewayService.pollViaGmailApi(config);
    expect(skipWarnings()).toHaveLength(2);

    // Once the cooldown ends, the next one is reported even if it ends at the same time.
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue({
      users: { labels: { list: jest.fn().mockRejectedValue(new Error('network down')), create: jest.fn() }, messages: { list: jest.fn() } },
    });
    getCooldown.mockReturnValue(null);
    await emailGatewayService.pollViaGmailApi(config);
    getCooldown.mockReturnValue({ until: until + 1000, reason: 'credentials rejected: invalid_grant' });
    await emailGatewayService.pollViaGmailApi(config);
    expect(skipWarnings()).toHaveLength(3);

    // An already-persisted cooldown loaded by a fresh cold-started isolate logs once at INFO
    // instead of repeating WARN alerts across every isolate recycle.
    emailGatewayService.resetPollCooldownWarnings();
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const isPersistedSpy = jest.spyOn(mailTransport, 'isPersistedCooldown').mockReturnValue(true);
    await emailGatewayService.pollViaGmailApi(config);
    await emailGatewayService.pollViaGmailApi(config);
    expect(skipWarnings()).toHaveLength(3);
    const persistedInfos = info.mock.calls.filter(([message]) => message === 'Email gateway poll skipped: Gmail credentials are cooling down');
    expect(persistedInfos).toHaveLength(1);
    expect(persistedInfos[0][1]).toEqual(expect.objectContaining({
      providerKey: 'gmail:buyer:warnonce',
      persisted: true,
    }));
    isPersistedSpy.mockRestore();
    emailGatewayService.resetPollCooldownWarnings();
  });

  test('pollBothInboxesOnce names the skipped mailboxes in its summary', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValueOnce({ skipped: true, status: 'cooling_down', reason: 'revoked' });
    jest.spyOn(emailGatewayService, 'pollVendorViaGmailApi').mockResolvedValueOnce({ skipped: true, reason: 'disabled' });

    await emailGatewayService.pollBothInboxesOnce();

    expect(info).toHaveBeenCalledWith(
      'Dual-inbox poll completed: 0 ingested of 0 considered across mailboxes; 2 skipped (buyer:cooling_down, vendor:skipped)',
      expect.objectContaining({ skippedMailboxes: ['buyer:cooling_down', 'vendor:skipped'] }),
      'EMAIL_GATEWAY'
    );

    info.mockClear();
    jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValueOnce({ skipped: false, considered: 1, ingested: 1 });
    jest.spyOn(emailGatewayService, 'pollVendorViaGmailApi').mockResolvedValueOnce({ skipped: false, considered: 0, ingested: 0 });
    await emailGatewayService.pollBothInboxesOnce();
    const [message, meta] = info.mock.calls.find(([text]) => text.startsWith('Dual-inbox poll completed'));
    expect(message).toBe('Dual-inbox poll completed: 1 ingested of 1 considered across mailboxes');
    expect(meta).not.toHaveProperty('skippedMailboxes');
  });
});

describe('emailGatewayService start and stop', () => {
  afterEach(() => {
    emailGatewayService.stopPolling();
    jest.restoreAllMocks();
  });

  test('does not start when switched off', () => {
    const result = emailGatewayService.startPolling(
      emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_ENABLED: 'false' })
    );
    expect(result).toEqual({ started: false, reason: EMAIL_GATEWAY_MESSAGES.DISABLED });
  });

  test('does not start when unconfigured', () => {
    const result = emailGatewayService.startPolling(
      emailGatewayService.resolveConfig({ EMAIL_GATEWAY_ENABLED: 'true' })
    );
    expect(result).toEqual({ started: false, status: 'not_configured', reason: EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED });
  });

  test('starts once and refuses to start twice', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    const config = emailGatewayService.resolveConfig(FULL_ENV);
    expect(emailGatewayService.startPolling(config).started).toBe(true);
    expect(emailGatewayService.startPolling(config)).toEqual({
      started: false,
      reason: EMAIL_GATEWAY_MESSAGES.ALREADY_STARTED,
    });
    expect(emailGatewayService.stopPolling()).toBe(true);
    // Safe to call again when nothing is running.
    expect(emailGatewayService.stopPolling()).toBe(false);
  });
});

describe('emailGatewayService.getStatus', () => {
  let origEnv;
  beforeEach(() => {
    origEnv = { ...process.env };
    delete process.env.EMAIL_GATEWAY_HOST;
    delete process.env.EMAIL_GATEWAY_USER;
    delete process.env.EMAIL_GATEWAY_PASSWORD;
    delete process.env.EMAIL_GATEWAY_ENABLED;
  });
  afterEach(() => {
    process.env = origEnv;
    jest.restoreAllMocks();
  });

  test('reports an unconfigured gateway without touching the ledger', async () => {
    const counts = jest.spyOn(emailGatewayQueries, 'countsByStatus');
    const status = await emailGatewayService.getStatus();

    expect(status.configured).toBe(false);
    expect(status.recent).toEqual([]);
    expect(counts).not.toHaveBeenCalled();
    expect(status.ingestedStatus).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_STATUS);
  });

  // Credentials must never leave the server.
  test('never includes the mailbox password', async () => {
    const saved = { ...process.env };
    Object.assign(process.env, FULL_ENV);
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    jest.spyOn(emailGatewayQueries, 'countsByStatus').mockResolvedValue({ INGESTED: 2 });
    jest.spyOn(emailGatewayQueries, 'listRecent').mockResolvedValue([]);
    try {
      const status = await emailGatewayService.getStatus();
      expect(status.mailboxUser).toBe('intake@procucev.com');
      expect(JSON.stringify(status)).not.toContain('app-password');
      expect(status.counts).toEqual({ INGESTED: 2 });
    } finally {
      process.env = saved;
    }
  });
});

describe('emailGatewayQueries', () => {
  let originalPool;

  beforeEach(() => {
    originalPool = dbPool.pool;
    dbPool.pool = { query: jest.fn() };
  });

  afterEach(() => {
    dbPool.pool = originalPool;
    jest.restoreAllMocks();
  });

  test('treats a message with no id as unprocessed', async () => {
    await expect(emailGatewayQueries.hasProcessed('')).resolves.toBe(false);
  });

  test('reports a known message as processed', async () => {
    jest.spyOn(dbPool, 'rows').mockResolvedValue([{ '1': 1 }]);
    await expect(emailGatewayQueries.hasProcessed('<a@b.com>')).resolves.toBe(true);
  });

  test('reports an unknown message as unprocessed', async () => {
    jest.spyOn(dbPool, 'rows').mockResolvedValue([]);
    await expect(emailGatewayQueries.hasProcessed('<a@b.com>')).resolves.toBe(false);
  });

  // Fails closed: skipping a requisition is recoverable, a duplicate RFQ reaching
  // vendors is not.
  test('treats an unreadable ledger as already processed', async () => {
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('db down'));
    await expect(emailGatewayQueries.hasProcessed('<a@b.com>')).resolves.toBe(true);
  });

  test('records an outcome and truncates oversized fields', async () => {
    const query = jest.spyOn(dbPool, 'query').mockResolvedValue({ rowCount: 1 });
    await expect(
      emailGatewayQueries.recordProcessed({
        messageId: '<a@b.com>',
        status: INGESTION_OUTCOME.INGESTED,
        detail: 'd'.repeat(3000),
        subject: 's'.repeat(3000),
        fromAddress: 'f'.repeat(400),
      })
    ).resolves.toBe(true);

    const params = query.mock.calls[0][1];
    expect(params[3].length).toBe(320);
    expect(params[4].length).toBe(2000);
    expect(params[6].length).toBe(2000);
  });

  test('skips a record with no message id', async () => {
    await expect(emailGatewayQueries.recordProcessed({ messageId: '' })).resolves.toBe(false);
  });

  test('reports a failed ledger write rather than throwing', async () => {
    jest.spyOn(dbPool, 'query').mockRejectedValue(new Error('db down'));
    await expect(
      emailGatewayQueries.recordProcessed({ messageId: '<a@b.com>', status: 'FAILED' })
    ).resolves.toBe(false);
  });

  test('does not mark a message processed in memory when its durable ledger write fails', async () => {
    const originalNodeEnv = process.env.NODE_ENV;
    const messageId = '<ledger-write-failure-retry-check@example.com>';
    process.env.NODE_ENV = 'production';
    jest.spyOn(dbPool, 'query').mockRejectedValue(new Error('db down'));
    jest.spyOn(dbPool, 'rows').mockResolvedValue([]);

    try {
      await expect(emailGatewayQueries.recordProcessed({ messageId, status: 'INGESTED' })).resolves.toBe(false);
      await expect(emailGatewayQueries.hasProcessed(messageId)).resolves.toBe(false);
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  test('lists recent entries with a bounded limit', async () => {
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValue([{ message_id: '<a@b.com>' }]);
    await emailGatewayQueries.listRecent(1000);
    expect(rows.mock.calls[0][1]).toEqual([100]);
    await emailGatewayQueries.listRecent(0);
    expect(rows.mock.calls[1][1]).toEqual([15]);
  });

  test('redacts plaintext and encrypted onboarding credentials from recent entries', async () => {
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValue([
      {
        message_id: 'legacy-ack',
        detail: JSON.stringify({ buyerName: 'Buyer', tempPassword: 'legacy-secret' }),
      },
      {
        message_id: 'encrypted-ack',
        detail: JSON.stringify({ buyerName: 'Buyer', encryptedTempPassword: 'enc:v1:secret' }),
      },
    ]);

    const recent = await emailGatewayQueries.listRecent();

    expect(rows).toHaveBeenCalled();
    expect(JSON.parse(recent[0].detail)).toEqual({ buyerName: 'Buyer', credentialFieldsRedacted: true });
    expect(JSON.parse(recent[1].detail)).toEqual({ buyerName: 'Buyer', credentialFieldsRedacted: true });
    expect(JSON.stringify(recent)).not.toContain('legacy-secret');
    expect(JSON.stringify(recent)).not.toContain('enc:v1:secret');
  });

  test('returns an empty list when the ledger cannot be read', async () => {
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('db down'));
    await expect(emailGatewayQueries.listRecent()).resolves.toEqual([]);
  });

  test('tallies outcomes by status', async () => {
    jest.spyOn(dbPool, 'rows').mockResolvedValue([
      { status: 'INGESTED', total: 3 },
      { status: 'FAILED', total: 1 },
    ]);
    await expect(emailGatewayQueries.countsByStatus()).resolves.toEqual({ INGESTED: 3, FAILED: 1 });
  });

  test('returns no counts when the ledger cannot be read', async () => {
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('db down'));
    await expect(emailGatewayQueries.countsByStatus()).resolves.toEqual({});
  });
});

describe('gateway endpoints', () => {
  let origEnv;
  beforeEach(() => {
    origEnv = { ...process.env };
    delete process.env.EMAIL_GATEWAY_HOST;
    delete process.env.EMAIL_GATEWAY_USER;
    delete process.env.EMAIL_GATEWAY_PASSWORD;
    delete process.env.EMAIL_GATEWAY_ENABLED;
  });
  afterEach(() => {
    process.env = origEnv;
    jest.restoreAllMocks();
  });

  test('status requires a session', async () => {
    const res = await request(app).get('/api/rfqs/email-gateway/status');
    expect(res.status).toBe(401);
  });

  test('status reports the gateway state', async () => {
    const res = await request(app).get('/api/rfqs/email-gateway/status').set(authHeader('buyer'));
    expect(res.status).toBe(200);
    expect(res.body.data).toHaveProperty('configured');
    expect(res.body.data).toHaveProperty('ingestedStatus');
  });

  test('status surfaces an unexpected fault', async () => {
    jest.spyOn(emailGatewayService, 'getStatus').mockRejectedValue(new Error('boom'));
    const res = await request(app).get('/api/rfqs/email-gateway/status').set(authHeader('buyer'));
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  test('poll requires a session', async () => {
    const res = await request(app).post('/api/rfqs/email-gateway/poll');
    expect(res.status).toBe(401);
  });

  // Switched off is an expected state, not a failure.
  test('poll reports a skipped run as a conflict', async () => {
    const res = await request(app).post('/api/rfqs/email-gateway/poll').set(authHeader('buyer'));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);
  });

  test('poll reports a mailbox failure as a bad gateway', async () => {
    jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValue({ error: 'authentication failed' });
    const res = await request(app).post('/api/rfqs/email-gateway/poll').set(authHeader('buyer'));
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('authentication failed');
  });

  test('poll returns the run summary', async () => {
    jest
      .spyOn(emailGatewayService, 'pollOnce')
      .mockResolvedValue({ skipped: false, considered: 3, ingested: 2, pending: 1, outcomes: [] });
    const res = await request(app).post('/api/rfqs/email-gateway/poll').set(authHeader('buyer'));
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ considered: 3, ingested: 2, pending: 1 });
  });

  test('poll surfaces an unexpected fault', async () => {
    jest.spyOn(emailGatewayService, 'pollOnce').mockRejectedValue(new Error('boom'));
    const res = await request(app).post('/api/rfqs/email-gateway/poll').set(authHeader('buyer'));
    expect(res.status).toBeGreaterThanOrEqual(500);
  });
});

// ==============================================================================
// REMAINING BRANCHES
// ==============================================================================
// The interval callback, and the paths taken when a message or its ledger write is
// incomplete. These are the cases that only occur in production — a timer firing,
// a message with no parseable sender, a fetch that fails before an id is known.
// ==============================================================================

describe('emailGatewayService interval callback', () => {
  afterEach(() => {
    emailGatewayService.stopPolling();
    jest.restoreAllMocks();
    jest.useRealTimers();
  });

  test('the timer invokes a poll on each tick', () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    jest.useFakeTimers();
    const poll = jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValue({ skipped: true });

    emailGatewayService.startPolling(emailGatewayService.resolveConfig(FULL_ENV));
    // The default interval, not the floor: FULL_ENV sets no override.
    jest.advanceTimersByTime(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS + 1);

    expect(poll).toHaveBeenCalled();
  });

  // A rejected poll inside the timer has no caller to surface it, so it must be
  // logged rather than becoming an unhandled rejection that kills the process.
  test('a poll that rejects inside the timer is swallowed and logged', async () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    jest.useFakeTimers();
    jest.spyOn(emailGatewayService, 'pollOnce').mockRejectedValue(new Error('poll exploded'));

    emailGatewayService.startPolling(emailGatewayService.resolveConfig(FULL_ENV));
    jest.advanceTimersByTime(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS + 1);

    // Flush the rejection handler without advancing wall-clock time.
    await Promise.resolve();
    await Promise.resolve();
    expect(emailGatewayService.runtime.pollTimer).not.toBeNull();
  });
});

// IMAP-specific edge-case tests (fetch-before-id failures, search/logout
// faults, SMTP host/port misconfiguration diagnostics) were removed along
// with IMAP support — Cloudflare Workers cannot hold an IMAP socket open,
// so the Gmail REST API (pollViaGmailApi, above) is the only inbound
// transport now, and its own describe block already covers the equivalent
// failure paths (fetch failure, auth failure, empty mailbox, etc).
describe('emailGatewayService configuration helpers', () => {
  afterEach(() => jest.restoreAllMocks());

  test('normalizes an undefined recipient list to an empty list', () => {
    expect(emailGatewayService.normalizeRecipientList(undefined)).toEqual([]);
  });

  test('describeConfigurationFault has nothing to report — isConfigured() already covers missing Gmail credentials', () => {
    expect(emailGatewayService.describeConfigurationFault()).toBeNull();
    expect(emailGatewayService.describeConfigurationFault(emailGatewayService.resolveConfig(FULL_ENV))).toBeNull();
  });

  test('resolveConnectionState determines correct UI connection states', () => {
    const unconfigured = emailGatewayService.resolveConfig({});
    expect(emailGatewayService.resolveConnectionState(unconfigured)).toBe('NOT_CONFIGURED');

    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
    const disabledConfig = { ...emailGatewayService.resolveConfig(FULL_ENV), enabled: false };
    expect(emailGatewayService.resolveConnectionState(disabledConfig)).toBe('SWITCHED_OFF');

    const errorConfig = emailGatewayService.resolveConfig(FULL_ENV);
    expect(
      emailGatewayService.resolveConnectionState(errorConfig, { lastError: 'Some error' })
    ).toBe('CONNECTION_ERROR');

    expect(
      emailGatewayService.resolveConnectionState(errorConfig, { watching: true })
    ).toBe('ACTIVE_LISTENING');

    expect(
      emailGatewayService.resolveConnectionState(errorConfig, { watching: false })
    ).toBe('SWITCHED_OFF');
  });

  test('pollOnce refuses execution when the Gmail API identity is not configured', async () => {
    jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(false);
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue(undefined);
    const res = await emailGatewayService.pollOnce(emailGatewayService.resolveConfig({}));
    expect(res.skipped).toBe(true);
    expect(res.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);
  });

  test('handles default arguments and edge cases in helpers', async () => {
    expect(typeof emailGatewayService.isConfigured()).toBe('boolean');
    expect(emailGatewayService.describeConfigurationFault()).toBeNull();
    expect(typeof (await emailGatewayService.resolveSenderAuthorisation('test@corp.com')).allowed).toBe('boolean');
    expect(
      (await emailGatewayService.resolveSenderAuthorisation('noatsign', { allowedDomains: ['corp.com'], allowedSenders: [] }))
        .allowed
    ).toBe(false);
  });
});

describe('emailGatewayService.resolveBuyerRegisteredLocation', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('resolves location directly from buyer account fields when present', async () => {
    const loc = await emailGatewayService.resolveBuyerRegisteredLocation({
      city: 'Bangalore',
      state: 'Karnataka',
      pincode: '560001',
    });
    expect(loc).toEqual({ city: 'Bangalore', state: 'Karnataka', pincode: '560001' });
  });

  test('resolves location using deliveryCity/deliveryState/deliveryPincode aliases', async () => {
    const loc = await emailGatewayService.resolveBuyerRegisteredLocation({
      deliveryCity: 'Chennai',
      deliveryState: 'Tamil Nadu',
      deliveryPincode: '600001',
    });
    expect(loc).toEqual({ city: 'Chennai', state: 'Tamil Nadu', pincode: '600001' });
  });

  test('queries Neon PostgreSQL buyer profile when account fields are empty', async () => {
    const origPool = dbPool.pool;
    dbPool.pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest.spyOn(dbPool, 'rows').mockResolvedValue([
      {
        user_uuid: 'u-1',
        username: 'buyer@corp.com',
        user_email: 'buyer@corp.com',
        city: 'Mysore',
        state: 'Karnataka',
        zip_code: '570001',
      },
    ]);

    try {
      const loc = await emailGatewayService.resolveBuyerRegisteredLocation({
        corporateEmail: 'buyer@corp.com',
      });
      expect(loc).toEqual({ city: 'Mysore', state: 'Karnataka', pincode: '570001' });
    } finally {
      dbPool.pool = origPool;
    }
  });

  test('handles database errors gracefully and returns empty fields', async () => {
    const origPool = dbPool.pool;
    dbPool.pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('DB connection failed'));

    try {
      const loc = await emailGatewayService.resolveBuyerRegisteredLocation({
        corporateEmail: 'buyer@corp.com',
      });
      expect(loc).toEqual({ city: '', state: '', pincode: '' });
    } finally {
      dbPool.pool = origPool;
    }
  });

  test('returns empty strings when buyer account is null', async () => {
    const loc = await emailGatewayService.resolveBuyerRegisteredLocation(null);
    expect(loc).toEqual({ city: '', state: '', pincode: '' });
  });

  test('handles db profile with empty fields or unmapped profile', async () => {
    const origPool = dbPool.pool;
    dbPool.pool = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    jest.spyOn(dbPool, 'rows').mockResolvedValue([{}]);
    jest.spyOn(buyerProfileQueries, 'mapRowToProfile')
      .mockReturnValueOnce({ city: null, state: null, pincode: null })
      .mockReturnValueOnce(null);

    try {
      const loc1 = await emailGatewayService.resolveBuyerRegisteredLocation({
        corporateEmail: 'buyer-partial@corp.com',
      });
      expect(loc1).toEqual({ city: '', state: '', pincode: '' });

      const loc2 = await emailGatewayService.resolveBuyerRegisteredLocation({
        corporateEmail: 'buyer-nullmap@corp.com',
      });
      expect(loc2).toEqual({ city: '', state: '', pincode: '' });
    } finally {
      dbPool.pool = origPool;
    }
  });
});

describe('emailGatewayService.processLineItemsAndGroups', () => {
  const buyerLoc = { city: 'Bangalore', state: 'Karnataka', pincode: '560001' };

  test('preserves partial location and does NOT replace Pune with Bangalore', async () => {
    const rawItems = [{ itemName: 'Laptop', deliveryCity: 'Pune' }];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);

    expect(groups).toHaveLength(1);
    expect(groups[0].deliveryCity).toBe('Pune');
    expect(groups[0].deliveryState).toBe('Maharashtra');
    expect(groups[0].deliveryCity).not.toBe('Bangalore');
    expect(groups[0].deliveryState).not.toBe('Karnataka');
    expect(groups[0].deliveryPincode).not.toBe('560001');
  });

  test('applies registered buyer location when item has no location at all', async () => {
    const rawItems = [{ itemName: 'Monitor' }];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);

    expect(groups).toHaveLength(1);
    expect(groups[0].deliveryCity).toBe('Bangalore');
    expect(groups[0].deliveryState).toBe('Karnataka');
    expect(groups[0].deliveryPincode).toBe('560001');
  });

  test('groups items with same date and location into a single group', async () => {
    const rawItems = [
      { itemName: 'Item 1', targetDate: '2026-10-01', deliveryCity: 'Bangalore' },
      { itemName: 'Item 2', targetDate: '2026-10-01', deliveryCity: 'Bangalore' },
    ];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);

    expect(groups).toHaveLength(1);
    expect(groups[0].items).toHaveLength(2);
  });

  test('splits items with different delivery dates into separate groups', async () => {
    const rawItems = [
      { itemName: 'Item 1', targetDate: '2028-10-01', deliveryCity: 'Bangalore' },
      { itemName: 'Item 2', targetDate: '2028-10-05', deliveryCity: 'Bangalore' },
    ];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);

    expect(groups).toHaveLength(2);
    expect(groups[0].targetDate).toBe('2028-10-01');
    expect(groups[1].targetDate).toBe('2028-10-05');
  });

  test('splits items with different delivery locations into separate groups', async () => {
    const rawItems = [
      { itemName: 'Item 1', targetDate: '2026-10-01', deliveryCity: 'Bangalore' },
      { itemName: 'Item 2', targetDate: '2026-10-01', deliveryCity: 'Hyderabad' },
    ];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);

    expect(groups).toHaveLength(2);
    expect(groups[0].deliveryCity).toBe('Bangalore');
    expect(groups[1].deliveryCity).toBe('Hyderabad');
  });

  test('uses deliveryLocation as deliveryCity when deliveryCity is not provided', async () => {
    const rawItems = [{ itemName: 'Laptop', deliveryLocation: 'Pune' }];
    const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);
    expect(groups[0].deliveryCity).toBe('Pune');
  });
});

describe('Email-to-RFQ Flow: Required Edge Cases (Tests 1 - 12)', () => {
  beforeEach(() => {
    rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockImplementation((email) => {
      if (email === SENDER) return buyerAccount();
      return null;
    });
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([]);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    rfqIngestionService.resetTaxonomyIndex();
  });

  const config = () => emailGatewayService.resolveConfig(FULL_ENV);

  test('TEST 1: Single item + date provided + location provided -> uses email date and location', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t1', rfqNumber: 'RFQ-T1' });
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        {
          itemName: 'Industrial Pump',
          quantity: 2,
          unit: 'Nos',
          targetDate: '2028-10-15',
          deliveryCity: 'Mumbai',
          deliveryState: 'Maharashtra',
          deliveryPincode: '400001',
        },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.targetDeliveryDate).toBe('2028-10-15');
    expect(payload.deliveryCity).toBe('Mumbai');
    expect(payload.deliveryState).toBe('Maharashtra');
    expect(payload.deliveryPincode).toBe('400001');
  });

  test('TEST 2: Single item + date missing + location provided -> date = current date + 5 days', async () => {
    const expectedDate = rfqIngestionService.defaultTargetDate(5);
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t2', rfqNumber: 'RFQ-T2' });
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        {
          itemName: 'Industrial Pump',
          quantity: 2,
          unit: 'Nos',
          targetDate: null,
          deliveryCity: 'Pune',
          deliveryState: 'Maharashtra',
          deliveryPincode: '411001',
        },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.targetDeliveryDate).toBe(expectedDate);
    expect(payload.deliveryCity).toBe('Pune');
    expect(payload.deliveryState).toBe('Maharashtra');
    expect(payload.deliveryPincode).toBe('411001');
  });

  test('TEST 3: Single item + date provided + location missing -> location = buyer registration default location', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t3', rfqNumber: 'RFQ-T3' });
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        {
          itemName: 'Industrial Pump',
          quantity: 2,
          unit: 'Nos',
          targetDate: '2028-10-20',
          deliveryCity: '',
          deliveryState: '',
          deliveryPincode: '',
        },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.targetDeliveryDate).toBe('2028-10-20');
    expect(payload.deliveryCity).toBe('Bangalore');
    expect(payload.deliveryState).toBe('Karnataka');
    expect(payload.deliveryPincode).toBe('560001');
  });

  test('TEST 4: Single item + date missing + location missing -> date = current + 5 days & location = buyer registration', async () => {
    const expectedDate = rfqIngestionService.defaultTargetDate(5);
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t4', rfqNumber: 'RFQ-T4' });
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        {
          itemName: 'Dell Laptop',
          quantity: 10,
          unit: 'Nos',
        },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.targetDeliveryDate).toBe(expectedDate);
    expect(payload.deliveryCity).toBe('Bangalore');
    expect(payload.deliveryState).toBe('Karnataka');
    expect(payload.deliveryPincode).toBe('560001');
  });

  test('TEST 5: 5 items + same date + same location -> 1 RFQ with 5 line items', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t5', rfqNumber: 'RFQ-T5' });
    const items = Array.from({ length: 5 }, (_, i) => ({
      itemName: `Component Item ${i + 1}`,
      quantity: (i + 1) * 5,
      unit: 'Nos',
      targetDate: '2026-10-15',
      deliveryCity: 'Bangalore',
      deliveryState: 'Karnataka',
      deliveryPincode: '560001',
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: items,
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.extractedEntities).toHaveLength(5);
  });

  test('TEST 6: 49 items + same date + same location -> 1 RFQ with exactly 49 line items', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t6', rfqNumber: 'RFQ-T6' });
    const items = Array.from({ length: 49 }, (_, i) => ({
      itemName: `Equipment Line Item ${i + 1}`,
      quantity: i + 1,
      unit: 'Nos',
      brand: i % 2 === 0 ? 'Dell' : 'HP',
      specifications: `Specification details for equipment line item ${i + 1}`,
      targetDate: '2026-10-15',
      deliveryCity: 'Bangalore',
      deliveryState: 'Karnataka',
      deliveryPincode: '560001',
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: items,
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.extractedEntities).toHaveLength(49);
    expect(payload.extractedEntities[0].quantity).toBe(1);
    expect(payload.extractedEntities[48].quantity).toBe(49);
    expect(payload.extractedEntities[0].brand).toBe('Dell');
  });

  test('TEST 7: Multiple items + different dates -> grouped into separate RFQs', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockImplementation((data) => ({
      id: `rfq-${data.targetDeliveryDate}`,
      rfqNumber: `RFQ-${data.targetDeliveryDate}`,
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        { itemName: 'Laptop Batch A', quantity: 10, unit: 'Nos', targetDate: '2028-09-21', deliveryCity: 'Bangalore' },
        { itemName: 'Printer Batch B', quantity: 5, unit: 'Nos', targetDate: '2028-09-25', deliveryCity: 'Bangalore' },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(result.rfqs).toHaveLength(2);
    expect(result.rfqs[0].targetDeliveryDate || createSpy.mock.calls[0][0].targetDeliveryDate).toBe('2028-09-21');
    expect(result.rfqs[1].targetDeliveryDate || createSpy.mock.calls[1][0].targetDeliveryDate).toBe('2028-09-25');
  });

  test('TEST 8: Multiple items + different locations -> grouped into separate RFQs', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockImplementation((data) => ({
      id: `rfq-${data.deliveryCity}`,
      rfqNumber: `RFQ-${data.deliveryCity}`,
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [
        { itemName: 'Server Unit', quantity: 2, unit: 'Nos', targetDate: '2026-09-21', deliveryCity: 'Bangalore' },
        { itemName: 'Router Unit', quantity: 4, unit: 'Nos', targetDate: '2026-09-21', deliveryCity: 'Hyderabad' },
      ],
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(result.rfqs).toHaveLength(2);
    expect(createSpy.mock.calls[0][0].deliveryCity).toBe('Bangalore');
    expect(createSpy.mock.calls[1][0].deliveryCity).toBe('Hyderabad');
  });

  test('TEST 9: 49 items + missing date + missing location -> all use default date and buyer location', async () => {
    const expectedDate = rfqIngestionService.defaultTargetDate(5);
    const createSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-t9', rfqNumber: 'RFQ-T9' });
    const items = Array.from({ length: 49 }, (_, i) => ({
      itemName: `Stationery Pack ${i + 1}`,
      quantity: 10 + i,
      unit: 'Nos',
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: items,
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(createSpy).toHaveBeenCalledTimes(1);
    const [payload] = createSpy.mock.calls[0];
    expect(payload.extractedEntities).toHaveLength(49);
    expect(payload.targetDeliveryDate).toBe(expectedDate);
    expect(payload.deliveryCity).toBe('Bangalore');
    expect(payload.deliveryState).toBe('Karnataka');
    expect(payload.deliveryPincode).toBe('560001');
  });

  test('TEST 10: 50 items -> rejected by 49-item limit validation with no silent data loss', async () => {
    const createSpy = jest.spyOn(storeService, 'createRFQ');
    const items = Array.from({ length: 50 }, (_, i) => ({
      itemName: `Bulk Line Item ${i + 1}`,
      quantity: 1,
      unit: 'Nos',
      targetDate: '2026-10-15',
      deliveryCity: 'Bangalore',
    }));

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: items,
    });

    const result = await emailGatewayService.processMessage(Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT);
    expect(result.detail).toContain('Maximum 49 line items per RFQ exceeded (received 50).');
    expect(createSpy).not.toHaveBeenCalled();
  });

  test('TEST 11: Unregistered buyer -> registration notification sent, no Gemini call, no RFQ created', async () => {
    const createRfqSpy = jest.spyOn(storeService, 'createRFQ');
    const mailerSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValueOnce({
      sent: false,
      reason: 'SMTP unavailable',
    });
    const recordSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    const geminiSpy = jest.spyOn(geminiService, 'extractLineItems');

    const unregEml = fixtures.PLAIN_REQUISITION_EML.split(SENDER).join('stranger.buyer@outside.org');
    const result = await emailGatewayService.processMessage(Buffer.from(unregEml, 'utf8'), emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_AUTO_REGISTER: 'false' }));

    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    expect(mailerSpy).toHaveBeenCalledWith('stranger.buyer@outside.org', expect.anything());
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.ACK_PENDING,
      detail: expect.stringContaining(EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER),
    }));
    expect(geminiSpy).not.toHaveBeenCalled();
    expect(createRfqSpy).not.toHaveBeenCalled();
  });

  test('unregistered buyer notification uses the default gateway address when config has no user', async () => {
    const mailerSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValueOnce({ sent: false });
    const recordSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    const unregEml = fixtures.PLAIN_REQUISITION_EML.split(SENDER).join('stranger.default@outside.org');
    const buyerConfig = {
      ...emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_AUTO_REGISTER: 'false' }),
      user: '',
    };

    const result = await emailGatewayService.processMessage(Buffer.from(unregEml, 'utf8'), buyerConfig);

    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    expect(mailerSpy).toHaveBeenCalledWith('stranger.default@outside.org', expect.objectContaining({
      gatewayAddress: null,
    }));
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.ACK_PENDING,
      detail: expect.stringContaining(EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER),
    }));
  });

  test('unregistered sender on vendor inbox queues its registration notice in the vendor retry lane', async () => {
    const mailerSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValueOnce({ sent: false });
    const recordSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    const unregEml = fixtures.PLAIN_REQUISITION_EML.split(SENDER).join('stranger.vendor@outside.org');
    const vendorConfig = {
      ...emailGatewayService.resolveConfig(FULL_ENV),
      user: 'vendor-intake@procucev.com',
      isVendorMailbox: true,
      autoRegisterUnregisteredBuyers: false,
    };

    const result = await emailGatewayService.processMessage(Buffer.from(unregEml, 'utf8'), vendorConfig);

    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    expect(mailerSpy).toHaveBeenCalledWith('stranger.vendor@outside.org', expect.objectContaining({
      gatewayAddress: 'vendor-intake@procucev.com',
    }));
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.ACK_PENDING,
      detail: expect.stringContaining(EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER),
    }));
  });

  test('vendor inbox registration notice uses the default gateway address when config has no user', async () => {
    const mailerSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValueOnce({ sent: false });
    const recordSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    const unregEml = fixtures.PLAIN_REQUISITION_EML.split(SENDER).join('stranger.vendor-default@outside.org');
    const vendorConfig = {
      ...emailGatewayService.resolveConfig({ ...FULL_ENV, EMAIL_GATEWAY_AUTO_REGISTER: 'false' }),
      user: '',
      isVendorMailbox: true,
    };

    const result = await emailGatewayService.processMessage(Buffer.from(unregEml, 'utf8'), vendorConfig);

    expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    expect(mailerSpy).toHaveBeenCalledWith('stranger.vendor-default@outside.org', expect.objectContaining({
      gatewayAddress: null,
    }));
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.ACK_PENDING,
      detail: expect.stringContaining(EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER),
    }));
  });

  test('TEST 12: Same email processed twice -> duplicate rejected, no second RFQ created', async () => {
    const googleapis = require('googleapis');
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    const gmailApiDouble = () => ({
      users: {
        messages: {
          list: jest.fn().mockResolvedValue({ data: { messages: [{ id: 'msg-dup-12' }] } }),
          get: jest.fn().mockResolvedValue({
            data: { raw: Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8').toString('base64url') },
          }),
          modify: jest.fn().mockResolvedValue({}),
        },
      },
    });
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(gmailApiDouble());

    jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    let hasProcessedFlag = false;
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockImplementation(async () => hasProcessedFlag);

    const createRfqSpy = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-dup', rfqNumber: 'RFQ-DUP-12' });
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      lineItems: [{ itemName: 'Centrifugal Pump', quantity: 2, unit: 'Nos' }],
    });

    // Poll 1: First time processed -> Ingested and RFQ created
    const poll1 = await emailGatewayService.pollOnce(config());
    expect(poll1.ingested).toBe(1);
    expect(createRfqSpy).toHaveBeenCalledTimes(1);

    // Ledger records completion
    hasProcessedFlag = true;

    // Poll 2: Scheduler polls mailbox again
    const poll2 = await emailGatewayService.pollOnce(config());
    expect(poll2.ingested).toBe(0);
    expect(poll2.outcomes[0].status).toBe(EMAIL_GATEWAY_MESSAGES.ALREADY_PROCESSED);
    // Verified: Exactly 1 RFQ created across both poll runs
    expect(createRfqSpy).toHaveBeenCalledTimes(1);
  });

  describe('Subscription-Based Sourcing Mode Resolution (resolveBuyerSourcingMode)', () => {
    beforeEach(() => {
      rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    });

    afterEach(() => {
      jest.restoreAllMocks();
      rfqIngestionService.resetTaxonomyIndex();
    });

    const raw = () => Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8');
    const config = () => emailGatewayService.resolveConfig(FULL_ENV);

    const mockExtraction = (overrides = {}) =>
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
        status: geminiService.EXTRACTION_STATUS.SUCCESS,
        model: 'gemini-test',
        documentTitle: 'Centrifugal Pumps',
        lineItems: [{ itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' }],
        ...overrides,
      });

    test('resolves version_1 plan to mode_1', () => {
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_1' })).toBe('mode_1');
      expect(resolveBuyerSourcingMode('version_1')).toBe('mode_1');
      expect(resolveBuyerSourcingMode('v1')).toBe('mode_1');
      expect(resolveBuyerSourcingMode('mode_1')).toBe('mode_1');
    });

    test('resolves version_2 plan to mode_2', () => {
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2' })).toBe('mode_2');
      expect(resolveBuyerSourcingMode('version_2')).toBe('mode_2');
      expect(resolveBuyerSourcingMode('v2')).toBe('mode_2');
      expect(resolveBuyerSourcingMode('mode_2')).toBe('mode_2');
    });

    test('resolves version_3 plan to mode_3', () => {
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3' })).toBe('mode_3');
      expect(resolveBuyerSourcingMode('version_3')).toBe('mode_3');
      expect(resolveBuyerSourcingMode('v3')).toBe('mode_3');
      expect(resolveBuyerSourcingMode('mode_3')).toBe('mode_3');
    });

    test('defaults to mode_0 for free_trial, unknown plan, or empty account', () => {
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial' })).toBe('mode_0');
      expect(resolveBuyerSourcingMode({ subscriptionPlan: 'unknown_plan' })).toBe('mode_0');
      expect(resolveBuyerSourcingMode({})).toBe('mode_0');
      expect(resolveBuyerSourcingMode(null)).toBe('mode_0');
      expect(resolveBuyerSourcingMode(undefined)).toBe('mode_0');
      expect(resolveBuyerSourcingMode(42)).toBe('mode_0');
    });

    test('selects highest active subscribed version when multiple subscriptions exist', () => {
      expect(resolveBuyerSourcingMode({
        subscriptions: [
          { plan: 'version_1', status: 'active' },
          { plan: 'version_2', status: 'active' },
        ],
      })).toBe('mode_2');
      expect(resolveBuyerSourcingMode({
        subscriptions: [
          { plan: 'version_2', status: 'active' },
          { plan: 'version_3', status: 'active' },
        ],
      })).toBe('mode_3');
    });

    test('ignores expired/inactive subscriptions and falls back to mode_0', () => {
      expect(resolveBuyerSourcingMode({
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'expired',
      })).toBe('mode_0');
      expect(resolveBuyerSourcingMode({
        subscriptions: [
          { plan: 'version_3', status: 'expired' },
        ],
      })).toBe('mode_0');
    });

    test('processMessage assigns mode_1 for buyer on version_1 plan', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount({ subscriptionPlan: 'version_1' }));
      const created = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-v1', rfqNumber: 'RFQ-V1-0001' });

      const result = await emailGatewayService.processMessage(raw(), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      const [payload] = created.mock.calls[0];
      expect(payload.sourcingMode).toBe('mode_1');
    });

    test('processMessage assigns mode_3 for buyer on version_3 plan', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount({ subscriptionPlan: 'version_3' }));
      const created = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-v3', rfqNumber: 'RFQ-V3-0001' });

      const result = await emailGatewayService.processMessage(raw(), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      const [payload] = created.mock.calls[0];
      expect(payload.sourcingMode).toBe('mode_3');
    });

    test('processMessage defaults to mode_0 for buyer on free_trial plan', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 }));
      const created = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-trial', rfqNumber: 'RFQ-TRIAL-0001' });

      const result = await emailGatewayService.processMessage(raw(), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      const [payload] = created.mock.calls[0];
      expect(payload.sourcingMode).toBe('mode_0');
    });

    test('processMessage defaults to mode_0 for buyer on free_trial with 5 remaining free credits', async () => {
      mockExtraction();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 }));
      const created = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-trial-5', rfqNumber: 'RFQ-TRIAL-0005' });

      const result = await emailGatewayService.processMessage(raw(), config());

      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      const [payload] = created.mock.calls[0];
      expect(payload.sourcingMode).toBe('mode_0');
    });
  });

  // ==============================================================================
  // VENDOR EMAIL QUOTATION INGESTION & COMPARISON INTEGRATION
  // ==============================================================================
  describe('Vendor quotation email ingestion', () => {
    const VENDOR_EMAIL = 'sales@apexsupplies.com';
    const RFQ_NUMBER = 'RFQ-2026-00421';

    const sampleRfq = {
      id: 'rfq-421',
      rfqNumber: RFQ_NUMBER,
      title: 'Centrifugal Pumps & Valves',
      category: 'Industrial Machinery',
      budget: 500000,
      targetDeliveryDate: '2026-10-20',
      extractedEntities: [
        { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' },
        { itemName: 'Gate Valve 100mm', quantity: 10, unit: 'Nos' },
      ],
      quotes: [],
      followUpData: {
        totalInvited: 3,
        respondedCount: 0,
        vendors: [
          {
            vendorId: 'v-apex-1',
            vendorName: 'Apex Supplies Ltd.',
            bidStatus: 'Pending',
            overallStatus: 'Chasing',
          },
        ],
      },
    };

    const sampleVendor = {
      id: 'v-apex-1',
      name: 'Apex Supplies Ltd.',
      email: VENDOR_EMAIL,
      contactPerson: 'Vikram Mehta',
      phone: '+91 98200 12345',
      category: 'Industrial Machinery',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
    };

    beforeEach(() => {
      jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
      jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('extractRfqReferenceFromEmail correctly identifies RFQ reference in subject, body, and headers', async () => {
      expect(
        (
          await emailGatewayService.extractRfqReferenceFromEmail({
            subject: 'Re: Quotation for RFQ-2026-00421 from Apex',
            textBody: 'Please find our pricing',
          })
        ).referencedNumber
      ).toBe('RFQ-2026-00421');

      expect(
        (
          await emailGatewayService.extractRfqReferenceFromEmail({
            subject: 'Our Official Quotation',
            textBody: 'In reference to RFQ #RFQ-2026-00421, here is our commercial offer.',
          })
        ).referencedNumber
      ).toBe('RFQ-2026-00421');

      expect(
        (
          await emailGatewayService.extractRfqReferenceFromEmail({
            subject: 'Quotation',
            textBody: 'Pricing attached',
            inReplyTo: '<rfq-2026-00421-dispatch@procucev.com>',
          })
        ).referencedNumber
      ).toBe('RFQ-2026-00421');

      expect(
        (
          await emailGatewayService.extractRfqReferenceFromEmail({
            subject: 'General enquiry',
            textBody: 'Hello, no RFQ mentioned here.',
          })
        ).referencedNumber
      ).toBeNull();
    });

    test('resolveVendorFromEmail finds registered vendor by email or assigned RFQ list', async () => {
      jest.spyOn(storeService, 'getVendors').mockReturnValue([sampleVendor]);

      const found = await emailGatewayService.resolveVendorFromEmail(VENDOR_EMAIL, sampleRfq);
      expect(found).toBeDefined();
      expect(found.id).toBe('v-apex-1');
      expect(found.name).toBe('Apex Supplies Ltd.');

      const assignedVendor = { id: 'v-assigned-99', name: 'Assigned Vendor Inc', email: 'assigned@vendor.com' };
      const rfqWithAssigned = { ...sampleRfq, assignedVendors: [assignedVendor] };
      const foundAssigned = await emailGatewayService.resolveVendorFromEmail('assigned@vendor.com', rfqWithAssigned);
      expect(foundAssigned).toEqual(assignedVendor);

      // Configured buyer and vendor gateway accounts are platform identities and never resolve as vendors
      const savedBuyerGatewayEnv = process.env.EMAIL_GATEWAY_ADDRESS;
      const savedVendorGatewayEnv = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      process.env.EMAIL_GATEWAY_ADDRESS = 'gateway-buyer@platform.test';
      process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = 'gateway-vendor@platform.test';
      const foundGateway = await emailGatewayService.resolveVendorFromEmail('gateway-vendor@platform.test', rfqWithAssigned);
      expect(foundGateway).toBeNull();

      const rfqEmptyAssigned = { ...sampleRfq, assignedVendors: [] };
      const foundGatewayFallback = await emailGatewayService.resolveVendorFromEmail('gateway-buyer@platform.test', rfqEmptyAssigned);
      expect(foundGatewayFallback).toBeNull();

      const rfqProcucevNotVendor = await emailGatewayService.resolveVendorFromEmail('gateway-buyer@platform.test', rfqEmptyAssigned);
      expect(rfqProcucevNotVendor).toBeNull();
      if (savedBuyerGatewayEnv === undefined) delete process.env.EMAIL_GATEWAY_ADDRESS;
      else process.env.EMAIL_GATEWAY_ADDRESS = savedBuyerGatewayEnv;
      if (savedVendorGatewayEnv === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = savedVendorGatewayEnv;

      const nullCheck = await emailGatewayService.resolveVendorFromEmail(null);
      expect(nullCheck).toBeNull();

      const notFound = await emailGatewayService.resolveVendorFromEmail('unknown@other.com', sampleRfq);
      expect(notFound).toBeNull();
    });

    test('processVendorQuoteMessage successfully ingests email quotation, updates RFQ, and records ledger', async () => {
      const emailRecord = {
        messageId: '<quote-msg-001@apexsupplies.com>',
        fromAddress: VENDOR_EMAIL,
        subject: `Re: Quotation Submission [${RFQ_NUMBER}]`,
        bodyText: `
          Dear Sourcing Team,
          We quote INR 12,000 per unit for Centrifugal Pump and INR 3,000 for Gate Valve.
          Lead time: 10 days.
          Warranty: 2 years.
          Payment Terms: Net 30 Days.
          Taxes: 18% GST extra.
          Delivery Charges: INR 3000.
        `,
        date: new Date().toISOString(),
      };

      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 12000,
        totalPrice: 4 * 12000 + 10 * 3000,
        leadTimeDays: 10,
        warrantyYears: 2,
        paymentTerms: 'Net 30 Days',
        complianceStatus: 'Fully Compliant',
        taxes: 18,
        deliveryCharges: 3000,
        remarks: 'Standard quotation',
        lineItemQuotes: [
          { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unitPrice: 12000, totalPrice: 48000 },
          { itemName: 'Gate Valve 100mm', quantity: 10, unitPrice: 3000, totalPrice: 30000 },
        ],
      });

      const auditSpy = jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      const addQuoteSpy = jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({
        ...sampleRfq,
        quotesCount: 1,
        status: 'In Evaluation',
      });

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(outcome.rfq.rfqNumber).toBe(RFQ_NUMBER);
      expect(addQuoteSpy).toHaveBeenCalledTimes(1);

      const [calledRfqId, savedQuote] = addQuoteSpy.mock.calls[0];
      expect(calledRfqId).toBe(sampleRfq.id);
      expect(savedQuote.source).toBe('email');
      expect(savedQuote.submissionMethod).toBe('Email Submission');
      expect(savedQuote.vendorName).toBe(sampleVendor.name);
      expect(savedQuote.unitPrice).toBe(12000);
      expect(auditSpy).toHaveBeenCalled();
    });

    test('processVendorQuoteMessage rejects quotation when unitPrice is 0 or missing and sends failure email', async () => {
      const emailRecord = {
        messageId: '<quote-zero-001@apexsupplies.com>',
        fromAddress: VENDOR_EMAIL,
        subject: `Re: Quotation Submission [${RFQ_NUMBER}]`,
        bodyText: 'Quotation without price',
      };

      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 0,
        totalPrice: 0,
        leadTimeDays: 7,
      });

      const addQuoteSpy = jest.spyOn(storeService, 'addQuoteToRFQ');
      const failMailSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
      expect(addQuoteSpy).not.toHaveBeenCalled();
      expect(failMailSpy).toHaveBeenCalledWith(
        VENDOR_EMAIL,
        expect.objectContaining({
          rfqNumber: RFQ_NUMBER,
          reason: expect.stringContaining('mandatory'),
        })
      );
    });

    test('processVendorQuoteMessage handles email sending errors gracefully', async () => {
      const emailRecord = {
        messageId: '<quote-zero-err@apexsupplies.com>',
        fromAddress: VENDOR_EMAIL,
        subject: `Re: Quotation Submission [${RFQ_NUMBER}]`,
        bodyText: 'Quotation without price',
      };

      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: null,
      });
      jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockRejectedValue(new Error('SMTP down'));

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);

      // Also test error in success ack
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 500,
        totalPrice: 500,
      });
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue(sampleRfq);
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockRejectedValue(new Error('SMTP down'));

      const successOutcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );
      expect(successOutcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    });

    test('processVendorQuoteMessage with minimal quote fields exercises default fallbacks', async () => {
      const emailRecord = {
        fromAddress: null,
        subject: `Re: Quotation Submission [${RFQ_NUMBER}]`,
        bodyText: 'Quote text',
      };

      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 500,
      });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(null);
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({ ...sampleRfq, quotesCount: 1 });
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });

      // Vendors get no free credits by default; one credit lets the quote through.
      const bareVendor = { id: 'v-bare', name: 'Bare Vendor', freeQuotationCredits: 1 };
      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        bareVendor
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    });

    test('processVendorQuoteMessage cross-derives unitPrice from totalPrice when unitPrice is missing', async () => {
      const emailRecord = {
        messageId: '<quote-total-only@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Total Quoted Value: 60,000',
      };
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 0,
        totalPrice: 60000,
      });
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({ ...sampleRfq, quotes: [{ unitPrice: 15000 }] });
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );
      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(outcome.quote.unitPrice).toBe(4286);
    });

    test('processVendorQuoteMessage derives unitPrice from lineItemQuotes when available', async () => {
      const emailRecord = {
        messageId: '<quote-line-only@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Item price quotes',
      };
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 0,
        totalPrice: 0,
        lineItemQuotes: [{ itemName: 'Item 1', unitPrice: 12500, quantity: 4 }],
      });
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({ ...sampleRfq, quotes: [{ unitPrice: 12500 }] });
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );
      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(outcome.quote.unitPrice).toBe(12500);
    });

    test('refuses a quote whose extraction states no unit price, with no second heuristic pass', async () => {
      const emailRecord = {
        messageId: '<quote-no-unit-price@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 18000',
      };
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        success: true,
        unitPrice: null,
        totalPrice: null,
        lineItemQuotes: [],
      });
      const addQuoteSpy = jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({ ...sampleRfq, quotes: [] });
      const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );
      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
      expect(addQuoteSpy).not.toHaveBeenCalled();
      expect(failSpy).toHaveBeenCalled();
    });

    test('does not send a second buyer quote email when local submission owns delivery', async () => {
      const emailRecord = {
        messageId: '<quote-buyer-mail-err@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 10000,
        totalPrice: 40000,
      });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue(sampleRfq);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockRejectedValue(new Error('SMTP down'));

      const outcome = await emailGatewayService.processVendorQuoteMessage(
        emailRecord,
        sampleRfq,
        sampleVendor
      );
      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(mailerService.sendQuoteReceivedEmail).not.toHaveBeenCalled();
    });

    test('does not directly duplicate a verified buyer quote email owned by the durable outbox', async () => {
      const emailRecord = {
        messageId: '<quote-buyer-outbox@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      const committedRfq = { ...sampleRfq, status: 'In Evaluation' };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: committedRfq,
        buyerQuoteNotificationQueued: true,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-outbox-test',
        organizationName: 'Buyer Organization',
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      const buyerEmailSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(buyerEmailSpy).not.toHaveBeenCalled();
    });

    test('does not directly send a vendor quote acknowledgement owned by the durable outbox', async () => {
      const emailRecord = {
        messageId: '<quote-vendor-ack-outbox@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      const committedRfq = { ...sampleRfq, status: 'In Evaluation' };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      const submit = jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: committedRfq,
        vendorQuoteAcknowledgementQueued: true,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-vendor-ack-test',
        organizationName: 'Buyer Organization',
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      const vendorAcknowledgement = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(submit).toHaveBeenCalledWith(sampleRfq.id, expect.objectContaining({ sourceMessageId: emailRecord.messageId }), expect.objectContaining({
        includeDeliveryState: true,
        vendorQuoteAcknowledgement: expect.objectContaining({
          idempotencyKey: expect.stringContaining(emailRecord.messageId),
          recipientEmail: VENDOR_EMAIL,
          recipientName: sampleVendor.name,
          buyerEmail: 'buyer@test.com',
        }),
      }));
      expect(vendorAcknowledgement).not.toHaveBeenCalled();
    });

    test('queues a direct vendor quote acknowledgement for retry when its provider refuses', async () => {
      const emailRecord = {
        messageId: '<quote-vendor-ack-retry@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      const committedRfq = { ...sampleRfq, status: 'In Evaluation' };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: committedRfq,
        quoteId: 'quote-vendor-ack-retry',
        vendorQuoteAcknowledgementQueued: false,
        buyerQuoteNotificationQueued: true,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-vendor-ack-retry',
        organizationName: 'Buyer Organization',
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: false, reason: 'SMTP unavailable' });
      const queueRetry = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(queueRetry).toHaveBeenCalledWith(
        expect.stringContaining('notice-vendor_quote_ack'),
        expect.objectContaining({
          to: VENDOR_EMAIL,
          rfqId: sampleRfq.id,
          rfqNumber: sampleRfq.rfqNumber,
          quoteId: 'quote-vendor-ack-retry',
          buyerEmail: 'buyer@test.com',
          deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK,
        })
      );
    });

    test('does not directly resend a buyer email owned by the auto-closure outbox', async () => {
      const emailRecord = {
        messageId: '<quote-buyer-autoclose@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      const closedRfq = { ...sampleRfq, status: 'Closed' };
      const openRfq = { ...sampleRfq, status: 'Active' };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: closedRfq,
        buyerQuoteNotificationQueued: false,
        autoClosureEmailQueued: true,
        autoClosedByQuote: true,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-autoclose-test',
        organizationName: 'Buyer Organization',
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      const buyerEmailSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, openRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(buyerEmailSpy).not.toHaveBeenCalled();
    });

    test.each([
      { owner: 'durable outbox', buyerProfileReminderQueued: true, autoClosureEmailQueued: false },
      { owner: 'auto-closure notification', buyerProfileReminderQueued: false, autoClosureEmailQueued: true },
    ])('does not directly resend a profile reminder when $owner owns delivery', async ({
      buyerProfileReminderQueued,
      autoClosureEmailQueued,
    }) => {
      const emailRecord = {
        messageId: '<quote-profile-reminder-outbox@apex.com>',
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      const committedRfq = { ...sampleRfq, status: 'In Evaluation' };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: committedRfq,
        buyerQuoteNotificationQueued: true,
        buyerProfileReminderQueued,
        autoClosureEmailQueued,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-pending-profile-reminder',
        corporateEmail: 'buyer@test.com',
        organizationName: 'Buyer Organization',
        status: 'PENDING_ONBOARDING',
        onboardingRequired: true,
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(true);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      const reminderEmail = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(reminderEmail).not.toHaveBeenCalled();
    });

    test.each([
      { description: 'provider refusal', delivery: { sent: false, reason: 'SMTP refused' }, storageConfigured: true, quoteId: 'quote-profile-reminder-failure' },
      { description: 'provider exception', delivery: new Error('SMTP unavailable'), storageConfigured: true, quoteId: 'quote-profile-reminder-failure' },
      { description: 'no-storage refusal', delivery: { sent: false, reason: 'SMTP refused' }, storageConfigured: false, quoteId: 'quote-profile-reminder-failure', recipientName: 'Buyer' },
      { description: 'missing quote reference', delivery: { sent: false, reason: 'SMTP refused' }, storageConfigured: true, quoteId: undefined },
    ])('clears the profile reminder marker after $description', async ({ description, delivery, storageConfigured, quoteId, recipientName = 'Buyer Organization' }) => {
      const emailRecord = {
        messageId: `<quote-profile-reminder-failure-${String(description).replaceAll(' ', '-')}@apex.com>`,
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(storageConfigured);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: { ...sampleRfq, status: 'In Evaluation' },
        quoteId,
        buyerQuoteNotificationQueued: false,
        buyerProfileReminderQueued: false,
        vendorQuoteAcknowledgementQueued: false,
        autoClosureEmailQueued: false,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-pending-profile-reminder',
        corporateEmail: 'buyer@test.com',
        ...(recipientName !== 'Buyer' ? { organizationName: recipientName } : {}),
        status: 'PENDING_ONBOARDING',
        onboardingRequired: true,
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(true);
      jest.spyOn(storeService, 'hasQuoteAckBeenSent').mockReturnValue(false);
      jest.spyOn(storeService, 'markQuoteAckSent').mockImplementation(() => {});
      const clearReminderMarker = jest.spyOn(storeService, '_unmarkQuoteAckSent').mockImplementation(() => {});
      const retryQueue = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);
      jest.spyOn(storeService, 'queuePendingQuoteNotification').mockImplementation(() => {});
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      const reminderEmail = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail');
      if (delivery instanceof Error) reminderEmail.mockRejectedValue(delivery);
      else reminderEmail.mockResolvedValue(delivery);

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(reminderEmail).toHaveBeenCalledTimes(1);
      expect(clearReminderMarker).toHaveBeenCalledWith(sampleRfq);
      if (storageConfigured && quoteId) {
        expect(retryQueue).toHaveBeenCalledWith(
          expect.stringContaining('#notice-buyer_profile_completion_reminder'),
          expect.objectContaining({
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_PROFILE_COMPLETION_REMINDER,
            rfqId: sampleRfq.id,
            rfqNumber: sampleRfq.rfqNumber,
            quoteId,
            recipientName,
          })
        );
      } else {
        expect(retryQueue).not.toHaveBeenCalled();
      }
      expect(storeService.addAuditLog).not.toHaveBeenCalledWith(expect.objectContaining({
        action: expect.stringContaining('Sent quotation acknowledgment and profile update reminder'),
      }));
    });

    test.each([
      { description: 'provider refusal', storageConfigured: true, quoteId: 'quote-buyer-mail-refusal' },
      { description: 'no-storage refusal', storageConfigured: false, quoteId: 'quote-buyer-mail-refusal' },
      { description: 'missing quote reference', storageConfigured: true, quoteId: undefined },
    ])('handles direct buyer quote email $description', async ({ description, storageConfigured, quoteId }) => {
      const emailRecord = {
        messageId: `<quote-buyer-mail-${String(description).replaceAll(' ', '-')}@apex.com>`,
        subject: 'Re: [RFQ-2026-00421] Bid',
        fromAddress: VENDOR_EMAIL,
        bodyText: 'Unit Price: 10000',
      };
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(storageConfigured);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 10000, totalPrice: 40000 });
      jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer@test.com');
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: { ...sampleRfq, status: 'In Evaluation' },
        quoteId,
        buyerQuoteNotificationQueued: false,
        buyerProfileReminderQueued: false,
        vendorQuoteAcknowledgementQueued: false,
        autoClosureEmailQueued: false,
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'buyer-quote-recipient',
        organizationName: 'Buyer Organization',
      });
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);
      jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: false, reason: 'SMTP refused' });
      const retryQueue = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

      const outcome = await emailGatewayService.processVendorQuoteMessage(emailRecord, sampleRfq, sampleVendor);

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      if (storageConfigured && quoteId) {
        expect(retryQueue).toHaveBeenCalledWith(
          expect.stringContaining('#notice-buyer_quote_received'),
          expect.objectContaining({
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED,
            rfqId: sampleRfq.id,
            rfqNumber: sampleRfq.rfqNumber,
            quoteId,
            recipientName: 'Buyer Organization',
          })
        );
      } else {
        expect(retryQueue).not.toHaveBeenCalled();
      }
    });

    test('processMessage falls back to extractionInput.documentText when message.bodyText is missing', async () => {
      const sampleBuffer = Buffer.from('From: intake@procucev.com\nSubject: Test\n\nBody content');
      jest.spyOn(emailIngestionService, 'prepareEmailForExtraction').mockResolvedValue({
        status: EMAIL_INGESTION_STATUS.READY,
        message: { fromAddress: 'intake@procucev.com', subject: 'Requisition' },
        extractionInput: { documentText: 'Line items text' },
      });
      const res = await emailGatewayService.processMessage(sampleBuffer, { user: 'intake@procucev.com' });
      expect(res.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    });

    test('processMessage routes RFQ vendor reply directly to vendor quote ingestion', async () => {
      const emlContent = `From: ${VENDOR_EMAIL}
To: rfq@procucev.com
Subject: Re: [RFQ-2026-00421] Official Quotation
Message-ID: <vendor-reply-123@apexsupplies.com>
Date: Wed, 16 Sep 2026 10:00:00 +0530
Content-Type: text/plain

Dear Buyer,
Here is our bid for RFQ-2026-00421.
Unit price: INR 14,000. Lead time: 12 days. Warranty: 2 years.
`;

      jest.spyOn(storeService, 'getRFQById').mockReturnValue(sampleRfq);
      jest.spyOn(storeService, 'getVendors').mockReturnValue([sampleVendor]);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 14000,
        totalPrice: 56000,
        leadTimeDays: 12,
        warrantyYears: 2,
        paymentTerms: 'Net 30 Days',
        complianceStatus: 'Fully Compliant',
        remarks: 'Email quote',
        lineItemQuotes: [],
      });

      const addQuoteSpy = jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({
        ...sampleRfq,
        quotesCount: 1,
      });

      const raw = Buffer.from(emlContent, 'utf8');
      const outcome = await emailGatewayService.processMessage(
        raw,
        emailGatewayService.resolveConfig(FULL_ENV)
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(outcome.rfq.rfqNumber).toBe(RFQ_NUMBER);
      expect(addQuoteSpy).toHaveBeenCalled();
    });

    test('processMessage handles vendor quotation when RFQ is not found', async () => {
      const emlContent = `From: ${VENDOR_EMAIL}
To: rfq@procucev.com
Subject: Re: [RFQ-NON-EXISTENT] Quote
Message-ID: <invalid-rfq-msg@apexsupplies.com>
Date: Wed, 16 Sep 2026 10:00:00 +0530
Content-Type: text/plain

Price INR 5000
`;

      jest.spyOn(storeService, 'getRFQById').mockReturnValue(null);
      jest.spyOn(storeService, 'getVendors').mockReturnValue([sampleVendor]);

      const raw = Buffer.from(emlContent, 'utf8');
      const outcome = await emailGatewayService.processMessage(
        raw,
        emailGatewayService.resolveConfig(FULL_ENV)
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.INVALID_RFQ);
    });

    test('processMessage handles vendor quotation when sender vendor is unknown', async () => {
      const emlContent = `From: unknown-vendor@random.com
To: rfq@procucev.com
Subject: Re: [RFQ-2026-00421] Quote
Message-ID: <unknown-vendor-msg@random.com>
Date: Wed, 16 Sep 2026 10:00:00 +0530
Content-Type: text/plain

Price INR 5000
`;

      jest.spyOn(storeService, 'getRFQById').mockReturnValue(sampleRfq);
      jest.spyOn(storeService, 'getVendors').mockReturnValue([]);

      const raw = Buffer.from(emlContent, 'utf8');
      const outcome = await emailGatewayService.processMessage(
        raw,
        emailGatewayService.resolveConfig(FULL_ENV)
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
    });
  });

  // ==============================================================================
  // DEDICATED VENDOR EMAIL GATEWAY (srinu20252026@gmail.com)
  // ==============================================================================
  describe('Dedicated Vendor Email Gateway (srinu20252026@gmail.com)', () => {
    const VENDOR_ENV = {
      VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
      VENDOR_EMAIL_GATEWAY_HOST: 'imap.gmail.com',
      VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'srinu20252026@gmail.com',
      VENDOR_DIRECT_RFQ_GATEWAY_USER: 'srinu20252026@gmail.com',
      VENDOR_EMAIL_GATEWAY_PASSWORD: 'test-vendor-gateway-password',
    };

    const vendorSampleRfq = {
      id: 'rfq-srinu-1',
      rfqNumber: 'RFQ-2026-00999',
      title: 'Industrial Motors',
      category: 'Motors',
      budget: 300000,
      assignedVendors: [
        { id: 'v-vendor-1', name: 'Vendor 1', email: 'vendor1@company.com' },
      ],
      quotes: [],
    };

    beforeEach(() => {
      emailGatewayService.stopPolling();
      emailGatewayService.vendorRuntime.isPolling = false;
      emailGatewayService.runtime.isPolling = false;
    });

    afterEach(() => {
      jest.restoreAllMocks();
      emailGatewayService.stopPolling();
      emailGatewayService.vendorRuntime.isPolling = false;
      emailGatewayService.runtime.isPolling = false;
    });

    test('resolveVendorConfig resolves environment overrides and defaults', () => {
      const def = emailGatewayService.resolveVendorConfig({});
      // No personal mailbox is assumed when the vendor gateway is not configured.
      expect(def.user).toBe('');
      expect(def.address).toBe('');
      expect(def.isVendorMailbox).toBe(true);

      const custom = emailGatewayService.resolveVendorConfig({
        VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'false',
        VENDOR_EMAIL_GATEWAY_POLL_MS: '60000',
        VENDOR_EMAIL_GATEWAY_MAX_PER_POLL: '25',
      });
      expect(custom.enabled).toBe(false);
      expect(custom.pollIntervalMs).toBe(60000);
      expect(custom.maxPerPoll).toBe(25);
    });

    test('pollVendorOnce skips when unconfigured or already running', async () => {
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(false);
      const resUnconf = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig({}));
      expect(resUnconf.skipped).toBe(true);
      expect(resUnconf.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);

      jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
      emailGatewayService.vendorRuntime.isPolling = true;
      emailGatewayService.vendorRuntime.pollStartedAt = Date.now();
      const resRunning = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(resRunning.skipped).toBe(true);
      expect(resRunning.reason).toBe(EMAIL_GATEWAY_MESSAGES.POLL_ALREADY_RUNNING);
      emailGatewayService.vendorRuntime.isPolling = false;
    });

    test('pollVendorOnce connects via the vendor Gmail API, ingests quote, and marks it read', async () => {
      const googleapis = require('googleapis');
      const vendorReplyEml = `From: vendor1@company.com
To: srinu20252026@gmail.com
Subject: Re: New RFQ RFQ-2026-00999 in Motors
Message-ID: <vendor-reply-unique-999@company.com>
Date: Wed, 16 Sep 2026 10:00:00 +0530
Content-Type: text/plain

Unit Price: INR 15,000
Lead Time: 5 days
`;
      jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
      const modify = jest.fn().mockResolvedValue({});
      jest.spyOn(googleapis.google, 'gmail').mockReturnValue({
        users: {
          messages: {
            list: jest.fn().mockResolvedValue({ data: { messages: [{ id: 'vendor-msg-101' }] } }),
            get: jest.fn().mockResolvedValue({
              data: { raw: Buffer.from(vendorReplyEml, 'utf8').toString('base64url') },
            }),
            modify,
          },
        },
      });

      jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
      jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(vendorSampleRfq);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        unitPrice: 15000,
        totalPrice: 15000,
        leadTimeDays: 5,
        warrantyYears: 1,
        paymentTerms: 'Net 30',
      });
      const addQuoteSpy = jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue({
        ...vendorSampleRfq,
        quotesCount: 1,
      });

      const config = emailGatewayService.resolveVendorConfig(VENDOR_ENV);
      const pollRes = await emailGatewayService.pollVendorOnce(config);

      expect(pollRes.skipped).toBe(false);
      expect(pollRes.ingested).toBe(1);
      expect(addQuoteSpy).toHaveBeenCalledTimes(1);
      expect(modify).toHaveBeenCalledWith({
        userId: 'me',
        id: 'vendor-msg-101',
        requestBody: { removeLabelIds: ['UNREAD'] },
      });
    });

    test('pollVendorOnce reports a Gmail API failure through the result rather than throwing', async () => {
      const googleapis = require('googleapis');
      jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
      jest.spyOn(googleapis.google, 'gmail').mockReturnValue({
        users: { messages: { list: jest.fn().mockRejectedValue(new Error('authentication failed')) } },
      });

      const config = emailGatewayService.resolveVendorConfig(VENDOR_ENV);
      const res = await emailGatewayService.pollVendorOnce(config);
      expect(res.skipped).toBe(false);
      expect(res.error).toBe('authentication failed');
      expect(emailGatewayService.vendorRuntime.lastError).toBe('authentication failed');
    });

    test('startVendorPolling starts interval and stopPolling clears both', () => {
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(true);
      const config = emailGatewayService.resolveVendorConfig(VENDOR_ENV);
      const startRes = emailGatewayService.startVendorPolling(config);
      expect(startRes.started).toBe(true);

      const doubleRes = emailGatewayService.startVendorPolling(config);
      expect(doubleRes.started).toBe(false);
      expect(doubleRes.reason).toBe(EMAIL_GATEWAY_MESSAGES.ALREADY_STARTED);

      expect(emailGatewayService.stopPolling()).toBe(false); // vendor only was running
      expect(emailGatewayService.vendorRuntime.pollTimer).toBeNull();
    });

    test('startVendorPolling refuses when disabled or unconfigured', () => {
      const disabledRes = emailGatewayService.startVendorPolling({ enabled: false });
      expect(disabledRes.started).toBe(false);
      expect(disabledRes.reason).toBe(EMAIL_GATEWAY_MESSAGES.DISABLED);

      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(false);
      const unconfRes = emailGatewayService.startVendorPolling({ enabled: true, isVendorMailbox: true });
      expect(unconfRes.started).toBe(false);
      expect(unconfRes.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);
    });

    test('processMessage on vendor mailbox rejects email without RFQ reference', async () => {
      const nonRfqEml = `From: vendor1@company.com
To: srinu20252026@gmail.com
Subject: General Enquiry
Message-ID: <general-vendor-msg@company.com>
Date: Wed, 16 Sep 2026 10:00:00 +0530
Content-Type: text/plain

Hello team, sending catalog.
`;
      const vendorConfig = emailGatewayService.resolveVendorConfig(VENDOR_ENV);
      const result = await emailGatewayService.processMessage(Buffer.from(nonRfqEml, 'utf8'), vendorConfig);

      expect(result.status).toBe(INGESTION_OUTCOME.INVALID_RFQ);
      expect(result.detail).toBe(EMAIL_GATEWAY_MESSAGES.VENDOR_GATEWAY_REQUIRES_RFQ);
    });

    test('resolveVendorFromEmail matches assigned vendor by domain or single assignment', async () => {
      const rfqWithDomainVendor = {
        id: 'rfq-domain-1',
        rfqNumber: 'RFQ-DOMAIN-1',
        assignedVendors: [
          { id: 'v-bhel', name: 'Bharat Heavy Electricals', email: 'procurement@bhel.in' },
        ],
      };

      // Match by exact domain when different user email
      const matchedDomain = await emailGatewayService.resolveVendorFromEmail(
        'sales.rep@bhel.in',
        rfqWithDomainVendor
      );
      expect(matchedDomain).toBeDefined();
      expect(matchedDomain.id).toBe('v-bhel');

      // Match single assigned vendor
      const singleAssigned = {
        id: 'rfq-single-1',
        rfqNumber: 'RFQ-SINGLE-1',
        assignedVendors: [
          { id: 'v-unique-1', name: 'Unique Vendor', email: 'orders@unique.com' },
        ],
      };
      const matchedSingle = await emailGatewayService.resolveVendorFromEmail(
        'rep@different-domain.com',
        singleAssigned
      );
      expect(matchedSingle).toBeDefined();
      expect(matchedSingle.id).toBe('v-unique-1');
    });

    test('getStatus surfaces vendor gateway status', async () => {
      const saved = { ...process.env };
      delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      Object.assign(process.env, VENDOR_ENV);
      try {
        const status = await emailGatewayService.getStatus();
        expect(status.vendorGateway).toBeDefined();
        expect(status.vendorGateway.gatewayAddress).toBe(VENDOR_ENV.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS);
        expect(status.vendorGateway.mailboxUser).toBe(VENDOR_ENV.VENDOR_DIRECT_RFQ_GATEWAY_USER);
      } finally {
        process.env = saved;
      }
    });

    test('getStatus reports no vendor gateway address when the gateway is not configured', async () => {
      const saved = { ...process.env };
      delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      delete process.env.VENDOR_DIRECT_RFQ_GATEWAY_USER;
      try {
        const status = await emailGatewayService.getStatus();
        expect(status.vendorGateway.gatewayAddress).toBeNull();
        expect(status.vendorGateway.mailboxUser).toBeNull();
      } finally {
        process.env = saved;
      }
    });

    test('pollVendorOnce handles unreadable message and already-processed message via the Gmail API', async () => {
      const googleapis = require('googleapis');
      jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
      jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);

      // 1. Unreadable message when the raw body is missing
      jest.spyOn(googleapis.google, 'gmail').mockReturnValueOnce({
        users: {
          messages: {
            list: jest.fn().mockResolvedValue({ data: { messages: [{ id: '201' }] } }),
            get: jest.fn().mockResolvedValue({ data: {} }),
            modify: jest.fn().mockResolvedValue({}),
          },
        },
      });
      const unreadRes = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(unreadRes.outcomes[0].status).toBe(INGESTION_OUTCOME.UNREADABLE);

      // 2. Already processed message
      const modify = jest.fn().mockResolvedValue({});
      jest.spyOn(googleapis.google, 'gmail').mockReturnValueOnce({
        users: {
          messages: {
            list: jest.fn().mockResolvedValue({ data: { messages: [{ id: '202' }] } }),
            get: jest.fn().mockResolvedValue({
              data: { raw: Buffer.from('From: a@b.com\n\nHi', 'utf8').toString('base64url') },
            }),
            modify,
          },
        },
      });
      jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(true);
      const seenRes = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(seenRes.outcomes[0].status).toBe(EMAIL_GATEWAY_MESSAGES.ALREADY_PROCESSED);
      expect(modify).toHaveBeenCalled();
    });

    test('pollVendorOnce handles processing errors and failed outcomes', async () => {
      const googleapis = require('googleapis');
      jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
      const gmailApiDouble = (messageId) => ({
        users: {
          messages: {
            list: jest.fn().mockResolvedValue({ data: { messages: [{ id: messageId }] } }),
            get: jest.fn().mockResolvedValue({
              data: { raw: Buffer.from('From: a@b.com\n\nHi', 'utf8').toString('base64url') },
            }),
            modify: jest.fn().mockResolvedValue({}),
          },
        },
      });

      // Error thrown while processing a message with a known id
      jest.spyOn(googleapis.google, 'gmail').mockReturnValueOnce(gmailApiDouble('throw-msg'));
      jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
      jest.spyOn(emailGatewayService, 'processMessage').mockRejectedValueOnce(new Error('Process parse explosion'));
      const recSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
      jest.spyOn(emailGatewayQueries, 'countFailedAttempts').mockResolvedValue(0);

      // A first failure is recorded as an attempt and left unread for a retry,
      // not written off under the message's own key.
      const errRes = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(errRes.outcomes[0].status).toBe(INGESTION_OUTCOME.FAILED);
      expect(errRes.outcomes[0].willRetry).toBe(true);
      expect(recSpy).toHaveBeenCalledWith(expect.objectContaining({
        messageId: 'gmail-throw-msg#attempt-1',
        status: INGESTION_OUTCOME.FAILED,
      }));

      // Non-ingested outcome status (e.g. INVALID_RFQ)
      jest.spyOn(googleapis.google, 'gmail').mockReturnValueOnce(gmailApiDouble('invalid-msg'));
      jest.spyOn(emailGatewayService, 'processMessage').mockResolvedValueOnce({
        status: INGESTION_OUTCOME.INVALID_RFQ,
        detail: 'No RFQ found',
        message: { messageId: '<invalid-msg@b.com>', fromAddress: 'a@b.com', subject: 'Enquiry' },
        rfq: null,
      });

      const invalidRes = await emailGatewayService.pollVendorOnce(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(invalidRes.ingested).toBe(0);
      expect(invalidRes.outcomes[0].status).toBe(INGESTION_OUTCOME.INVALID_RFQ);
    });

    test('startVendorPolling starts once the vendor Gmail API identity is configured, and a timer tick error is caught cleanly', async () => {
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(true);

      jest.useFakeTimers();
      jest.spyOn(emailGatewayService, 'pollVendorOnce').mockRejectedValueOnce(new Error('Vendor interval socket fail'));
      const started = emailGatewayService.startVendorPolling(emailGatewayService.resolveVendorConfig(VENDOR_ENV));
      expect(started.started).toBe(true);
      jest.advanceTimersByTime(60000);
      await Promise.resolve();
      await Promise.resolve();
      emailGatewayService.stopPolling();
      jest.useRealTimers();
    });

    test('startBuyerPolling covers all guard branches and timer ticks', async () => {
      // 1. Disabled
      const dis = emailGatewayService.startBuyerPolling({ enabled: false });
      expect(dis.started).toBe(false);
      expect(dis.reason).toBe(EMAIL_GATEWAY_MESSAGES.DISABLED);

      // 2. Not configured
      jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(false);
      const unconf = emailGatewayService.startBuyerPolling({ enabled: true });
      expect(unconf.started).toBe(false);
      expect(unconf.reason).toBe(EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED);

      // 3. Timer already started & timer tick error
      jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
      jest.useFakeTimers();
      jest.spyOn(emailGatewayService, 'pollOnce').mockRejectedValueOnce(new Error('Buyer interval tick error'));
      const buyerConf = emailGatewayService.resolveConfig(FULL_ENV);
      const ok = emailGatewayService.startBuyerPolling(buyerConf);
      expect(ok.started).toBe(true);

      const already = emailGatewayService.startBuyerPolling(buyerConf);
      expect(already.started).toBe(false);
      expect(already.reason).toBe(EMAIL_GATEWAY_MESSAGES.ALREADY_STARTED);

      jest.advanceTimersByTime(buyerConf.pollIntervalMs);
      await Promise.resolve();
      await Promise.resolve();
      emailGatewayService.stopPolling();
      jest.useRealTimers();
    });

    test('extractRfqReferenceFromEmail and resolveVendorFromEmail additional edge branches', async () => {
      // Null message
      expect(await emailGatewayService.extractRfqReferenceFromEmail(null)).toEqual({ targetRfq: null, referencedNumber: null });
      expect(await emailGatewayService.extractRfqReferenceFromEmail({})).toEqual({ targetRfq: null, referencedNumber: null });

      // Vendor matched by corporateEmail in vendor directory
      jest.spyOn(storeService, 'getVendors').mockReturnValue([
        { id: 'v-corp-99', name: 'Corp Vendor', corporateEmail: 'corp@supplier.com' },
      ]);
      const matchedCorp = await emailGatewayService.resolveVendorFromEmail('corp@supplier.com', null);
      expect(matchedCorp).toBeDefined();
      expect(matchedCorp.id).toBe('v-corp-99');

      // Direct vendor matched by exact email in assignedVendors
      const rfqDirect = {
        id: 'rfq-dir-1',
        rfqNumber: 'RFQ-DIR-1',
        assignedVendors: [{ id: 'v-direct', email: 'direct@supplier.com' }],
      };
      const directVendor = await emailGatewayService.resolveVendorFromEmail('direct@supplier.com', rfqDirect);
      expect(directVendor.id).toBe('v-direct');

      // A configured vendor gateway account is a platform identity and never resolves as a vendor
      const savedVendorGwEnv = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = 'gateway-vendor@platform.test';
      const matchedVendorGw = await emailGatewayService.resolveVendorFromEmail('gateway-vendor@platform.test', rfqDirect);
      expect(matchedVendorGw).toBeNull();
      if (savedVendorGwEnv === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = savedVendorGwEnv;

      // Direct vendor matched by getVendorById
      jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({ id: 'v-direct-id', name: 'ID Vendor' });
      const matchedById = await emailGatewayService.resolveVendorFromEmail('id-vendor@supplier.com');
      expect(matchedById.id).toBe('v-direct-id');

      // Custom domain matching
      const rfqDomain = {
        id: 'rfq-dom-1',
        rfqNumber: 'RFQ-DOM-1',
        assignedVendors: [{ id: 'v-custom-corp', email: 'sales@customcorp.com' }],
      };
      const domainVendor = await emailGatewayService.resolveVendorFromEmail('rep@customcorp.com', rfqDomain);
      expect(domainVendor.id).toBe('v-custom-corp');

      // Edge case: processLineItemsAndGroups with default arguments
      const processedDefaults = await emailGatewayService.processLineItemsAndGroups();
      expect(Array.isArray(processedDefaults)).toBe(true);
    });

    test('processMessage skips outbound system emails and self-sent notifications', async () => {
      jest.spyOn(emailIngestionService, 'prepareEmailForExtraction').mockResolvedValueOnce({
        status: 'READY',
        message: {
          messageId: 'outbound-msg-1',
          fromAddress: 'srinu20252026@gmail.com',
          subject: '[Procucev RFQ] New RFQ Invite (#RFQ261809164067)',
        },
      });

      const outcome = await emailGatewayService.processMessage('fake-raw-bytes', {
        user: 'srinu20252026@gmail.com',
        isVendorMailbox: true,
      });
      expect(outcome.status).toBe(emailGatewayService.INGESTION_OUTCOME.SKIPPED_OUTBOUND);
      expect(outcome.detail).toContain('Skipped');

      // Test buyer gateway address skip
      jest.spyOn(emailIngestionService, 'prepareEmailForExtraction').mockResolvedValueOnce({
        status: 'READY',
        message: {
          messageId: 'outbound-msg-2',
          fromAddress: 'rfqprocucev@gmail.com',
          subject: 'New RFQ RFQ261809164067 in IT',
        },
      });

      const buyerOutcome = await emailGatewayService.processMessage('fake-raw-bytes', {
        user: 'rfqprocucev@gmail.com',
      });
      expect(buyerOutcome.status).toBe(emailGatewayService.INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    });

    test('getStatus surfaces unconfigured vendor gateway', async () => {
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(false);
      jest.spyOn(emailGatewayService, 'resolveVendorConfig').mockReturnValueOnce({
        enabled: false,
        user: '',
        isVendorMailbox: true,
      });
      const unconfStatus = await emailGatewayService.getStatus();
      expect(unconfStatus.vendorGateway.configured).toBe(false);
    });

    test('startPolling with zero arguments and with dual configs', () => {
      jest.spyOn(mailerService, 'isGmailApiConfigured').mockReturnValue(true);
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(true);

      // 1. Zero arguments
      const resZero = emailGatewayService.startPolling();
      expect(resZero).toHaveProperty('buyer');
      expect(resZero).toHaveProperty('vendor');
      emailGatewayService.stopPolling();

      // 2. Dual configs (buyer + vendor)
      const buyerConf = emailGatewayService.resolveConfig(FULL_ENV);
      const vendorConf = emailGatewayService.resolveVendorConfig({
        ...FULL_ENV,
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'vendor-watch@gmail.com',
        VENDOR_DIRECT_RFQ_GATEWAY_USER: 'vendor-watch@gmail.com',
      });
      const resDual = emailGatewayService.startPolling(buyerConf, vendorConf);
      expect(resDual.started).toBe(true);
      expect(resDual.buyer.started).toBe(true);
      expect(resDual.vendor.started).toBe(true);
      emailGatewayService.stopPolling();

      // 3. startPolling(null, vendorConf)
      const resNullBuyer = emailGatewayService.startPolling(null, vendorConf);
      expect(resNullBuyer.started).toBe(true);
      emailGatewayService.stopPolling();

      // 4. startPolling with disabled configs
      const disBuyer = { enabled: false };
      const disVendor = { enabled: false };
      const resDisabled = emailGatewayService.startPolling(disBuyer, disVendor);
      expect(resDisabled.started).toBe(false);
    });

    test('vendor interval timer invokes pollVendorOnce and catches rejections', async () => {
      jest.spyOn(mailerService, 'isVendorGmailApiConfigured').mockReturnValue(true);
      jest.useFakeTimers();
      const pollSpy = jest.spyOn(emailGatewayService, 'pollVendorOnce').mockRejectedValueOnce(new Error('vendor poll exploded'));

      const vendorConf = emailGatewayService.resolveVendorConfig({
        ...FULL_ENV,
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'vendor-timer@gmail.com',
        VENDOR_DIRECT_RFQ_GATEWAY_USER: 'vendor-timer@gmail.com',
        VENDOR_EMAIL_GATEWAY_POLL_MS: '5000',
      });

      const res = emailGatewayService.startVendorPolling(vendorConf);
      expect(res.started).toBe(true);

      // Trigger interval tick
      jest.advanceTimersByTime(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS + 100);
      await Promise.resolve();
      await Promise.resolve();

      expect(pollSpy).toHaveBeenCalled();
      emailGatewayService.stopPolling();
      jest.useRealTimers();
    });

    test('1-minute default poll interval is configured for both gateways', () => {
      expect(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS).toBe(60000);
      expect(VENDOR_EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS).toBe(60000);

      const buyerConf = emailGatewayService.resolveConfig({});
      expect(buyerConf.pollIntervalMs).toBe(60000);

      const vendorConf = emailGatewayService.resolveVendorConfig({});
      expect(vendorConf.pollIntervalMs).toBe(60000);
    });

    test('pollBothInboxesOnce runs dual-inbox poll concurrently and returns aggregated metrics', async () => {
      jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValueOnce({
        skipped: false,
        considered: 2,
        ingested: 2,
        pending: 0,
        outcomes: [{ uid: 1, status: INGESTION_OUTCOME.INGESTED }],
      });

      jest.spyOn(emailGatewayService, 'pollVendorViaGmailApi').mockResolvedValueOnce({
        skipped: false,
        considered: 3,
        ingested: 1,
        pending: 0,
        outcomes: [{ uid: 10, status: INGESTION_OUTCOME.QUOTE_INGESTED }],
      });

      const result = await emailGatewayService.pollBothInboxesOnce();
      expect(result.totalConsidered).toBe(5);
      expect(result.totalIngested).toBe(3);
      expect(result.buyerMailbox.ingested).toBe(2);
      expect(result.vendorMailbox.ingested).toBe(1);
      expect(result).toHaveProperty('executedAt');
    });

    test('pollBothInboxesOnce handles partial failure gracefully without aborting the other inbox', async () => {
      jest.spyOn(emailGatewayService, 'pollOnce').mockRejectedValueOnce(new Error('IMAP connection reset'));
      jest.spyOn(emailGatewayService, 'pollVendorViaGmailApi').mockResolvedValueOnce({
        skipped: false,
        considered: 1,
        ingested: 1,
        pending: 0,
        outcomes: [{ uid: 20, status: INGESTION_OUTCOME.QUOTE_INGESTED }],
      });

      const result = await emailGatewayService.pollBothInboxesOnce();
      expect(result.buyerMailbox.error).toBe('IMAP connection reset');
      expect(result.vendorMailbox.ingested).toBe(1);
      expect(result.totalIngested).toBe(1);

      // Now test the inverse: vendor rejects, buyer succeeds
      jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValueOnce({
        skipped: false,
        considered: 1,
        ingested: 1,
        pending: 0,
        outcomes: [{ uid: 30, status: INGESTION_OUTCOME.INGESTED }],
      });
      jest.spyOn(emailGatewayService, 'pollVendorViaGmailApi').mockRejectedValueOnce(new Error('Vendor socket timeout'));

      const result2 = await emailGatewayService.pollBothInboxesOnce();
      expect(result2.vendorMailbox.error).toBe('Vendor socket timeout');
      expect(result2.buyerMailbox.ingested).toBe(1);
      expect(result2.totalIngested).toBe(1);
    });

    test('inbound multi-item RFQ sent to vendor inbox (srinu20252026@gmail.com) by registered buyer is blocked and creates no RFQ', async () => {
      const registeredBuyer = {
        id: 'buyer-dual-1',
        corporateEmail: 'buyer.procure@enterprise.com',
        organizationName: 'Enterprise Logistics Ltd',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500081',
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(registeredBuyer);
      const rfqCreateSpy = jest.spyOn(storeService, 'createRFQ');

      const multiItemEml = `From: buyer.procure@enterprise.com
To: srinu20252026@gmail.com
Subject: Urgent RFQ - Electrical & Mechanical Consumables
Message-ID: <rfq-multi-item-vendor-inbox@enterprise.com>
Date: Fri, 18 Sep 2026 14:00:00 +0530
Content-Type: text/plain

Please quote for the following items urgently:
1. Industrial Motor 15HP - 5 Nos - High torque specs
2. Ball Bearings 6205 - 100 Nos - SKF grade
3. V-Belts B-52 - 20 Nos - Heavy duty
Delivery needed in Hyderabad.
`;

      const vendorConfig = emailGatewayService.resolveVendorConfig(VENDOR_ENV);
      const result = await emailGatewayService.processMessage(Buffer.from(multiItemEml, 'utf8'), vendorConfig);

      expect(result.status).toBe(INGESTION_OUTCOME.SKIPPED_NON_BUYER_MAILBOX);
      expect(rfqCreateSpy).not.toHaveBeenCalled();
    });

    test('unregistered buyer sending RFQ to vendor inbox (srinu20252026@gmail.com) is blocked, sends notification, and creates no RFQ or buyer', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      const unauthSpy = jest.spyOn(mailerService, 'sendUnauthorizedBuyerNotificationEmail').mockResolvedValue(true);
      const rfqCreateSpy = jest.spyOn(storeService, 'createRFQ');

      const unauthEml = `From: unknown.sender@stranger.org
To: srinu20252026@gmail.com
Subject: Request for Quotation: Heavy Machinery Parts
Message-ID: <rfq-unauth-vendor-inbox@stranger.org>
Date: Fri, 18 Sep 2026 15:00:00 +0530
Content-Type: text/plain

Need quotation for 2 units Hydraulic Pump.
`;

      const vendorConfig = emailGatewayService.resolveVendorConfig({
        ...VENDOR_ENV,
        EMAIL_GATEWAY_AUTO_REGISTER: 'false',
        VENDOR_EMAIL_GATEWAY_AUTO_REGISTER: 'false',
      });
      const result = await emailGatewayService.processMessage(Buffer.from(unauthEml, 'utf8'), vendorConfig);

      expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
      expect(unauthSpy).toHaveBeenCalledWith(
        'unknown.sender@stranger.org',
        expect.objectContaining({
          subject: expect.stringContaining('Heavy Machinery Parts'),
        })
      );
      expect(rfqCreateSpy).not.toHaveBeenCalled();
    });

    test('unregistered buyer sending RFQ to vendor inbox is always blocked and never auto-registers even if EMAIL_GATEWAY_AUTO_REGISTER is true', async () => {
      const rfqCreateSpy = jest.spyOn(storeService, 'createRFQ');
      const getOrCreateSpy = jest.spyOn(emailGatewayService, 'getOrCreateBuyerAccount');
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);

      const unauthEml = `From: new.buyer@enterprise.org
To: srinu20252026@gmail.com
Subject: RFQ: 5 Units Industrial Water Pumps
Message-ID: <rfq-new-buyer-vendor-inbox@enterprise.org>
Date: Fri, 18 Sep 2026 15:00:00 +0530
Content-Type: text/plain

Need quotation for 5 units Water Pump.
`;

      const vendorConfig = emailGatewayService.resolveVendorConfig({
        ...VENDOR_ENV,
        EMAIL_GATEWAY_AUTO_REGISTER: 'true',
      });
      expect(vendorConfig.autoRegisterUnregisteredBuyers).toBe(false);

      const result = await emailGatewayService.processMessage(Buffer.from(unauthEml, 'utf8'), vendorConfig);

      expect(result.status).toBe(INGESTION_OUTCOME.SENDER_NOT_ALLOWED);
      expect(getOrCreateSpy).not.toHaveBeenCalled();
      expect(rfqCreateSpy).not.toHaveBeenCalled();
    });

    test('insufficient extraction or zero line items logs failure and does not create RFQ', async () => {
      const registeredBuyer = {
        id: 'buyer-insufficient',
        corporateEmail: 'buyer.test@corp.com',
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(registeredBuyer);
      const rfqCreateSpy = jest.spyOn(storeService, 'createRFQ');

      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValueOnce({
        status: 'EXTRACTION_FAILED',
        lineItems: [],
      });

      const badExtractionEml = `From: buyer.test@corp.com
To: rfq@procucev.com
Subject: Corrupted Requisition
Message-ID: <bad-extract-1@corp.com>
Date: Fri, 18 Sep 2026 16:00:00 +0530
Content-Type: text/plain

Can you quote something?
`;

      const result = await emailGatewayService.processMessage(Buffer.from(badExtractionEml, 'utf8'));
      expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
      expect(rfqCreateSpy).not.toHaveBeenCalled();
    });
  });

  afterAll(() => {
    emailGatewayService.stopPolling();
  });
});

// ==============================================================================
// Requirement 3: Complex RFQ (>10 line items) → portal-based bidding redirect
// ==============================================================================
describe('emailGatewayService.processVendorQuoteMessage complex-RFQ portal redirect', () => {
  const vendorRecord = {
    id: 'v-complex-portal',
    name: 'Complex Portal Vendor',
    email: 'complex.vendor@suppliers.com',
    freeQuotationCredits: 5,
    subscriptionPlan: 'premium',
    quotedRfqIds: [],
  };

  function complexRfq() {
    return {
      id: 'rfq-complex-portal',
      rfqNumber: 'RFQ-COMPLEX-900',
      title: 'Multi-Item Plant Overhaul',
      // 11 line items (> 10 threshold) forces portal-based bidding.
      extractedEntities: Array.from({ length: 11 }, (_, i) => ({
        itemName: `Component ${i + 1}`,
        quantity: 2,
        unit: 'Nos',
      })),
    };
  }

  const quoteMessage = {
    fromAddress: vendorRecord.email,
    subject: 'Re: Quotation for RFQ-COMPLEX-900',
    bodyText: 'Unit Price: INR 25,000\nLead Time: 7 days\nPayment Terms: Net 30',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 25000,
      totalPrice: 50000,
      leadTimeDays: 7,
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns PORTAL_SUBMISSION_REQUIRED, ingests no quote, and emails the vendor the portal redirect', async () => {
    const rfq = complexRfq();
    const redirectSpy = jest
      .spyOn(mailerService, 'sendComplexRfqPortalRedirectEmail')
      .mockResolvedValue({ sent: true });

    const result = await emailGatewayService.processVendorQuoteMessage(quoteMessage, rfq, vendorRecord);

    expect(result.status).toBe(INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED);
    expect(result.rfq).toBe(rfq);
    expect(result.detail).toContain(rfq.rfqNumber);
    // No quote was ingested onto the RFQ.
    expect(rfq.quotes).toBeUndefined();
    expect(redirectSpy).toHaveBeenCalledWith(
      vendorRecord.email,
      expect.objectContaining({
        rfq,
        vendorName: vendorRecord.name,
        itemCount: 11,
      })
    );
  });

  test('accepts an email bid for an RFQ with exactly ten items', async () => {
    const rfq = complexRfq();
    rfq.extractedEntities = rfq.extractedEntities.slice(0, 10);
    const redirectSpy = jest.spyOn(mailerService, 'sendComplexRfqPortalRedirectEmail');

    const result = await emailGatewayService.processVendorQuoteMessage(quoteMessage, rfq, vendorRecord);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(result.quote.source).toBe('email');
    expect(redirectSpy).not.toHaveBeenCalled();
  });

  test('uses lineItems as the item-count fallback for the portal-only threshold', async () => {
    const rfq = complexRfq();
    rfq.lineItems = rfq.extractedEntities;
    delete rfq.extractedEntities;
    const redirectSpy = jest
      .spyOn(mailerService, 'sendComplexRfqPortalRedirectEmail')
      .mockResolvedValue({ sent: true });

    const result = await emailGatewayService.processVendorQuoteMessage(quoteMessage, rfq, vendorRecord);

    expect(result.status).toBe(INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED);
    expect(rfq.quotes).toBeUndefined();
    expect(redirectSpy).toHaveBeenCalledWith(
      vendorRecord.email,
      expect.objectContaining({ rfq, itemCount: 11 })
    );
  });

  test('still returns PORTAL_SUBMISSION_REQUIRED when the portal redirect email throws (catch branch)', async () => {
    const rfq = complexRfq();
    const recordProcessedSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    jest
      .spyOn(mailerService, 'sendComplexRfqPortalRedirectEmail')
      .mockRejectedValue(new Error('smtp down'));
    const logErrorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

    const result = await emailGatewayService.processVendorQuoteMessage(quoteMessage, rfq, vendorRecord);

    expect(result.status).toBe(INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED);
    expect(logErrorSpy).toHaveBeenCalledWith(
      'Failed to send complex RFQ portal redirect email',
      expect.any(Error),
      'EMAIL_GATEWAY'
    );
    expect(recordProcessedSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.ACK_PENDING,
      rfqNumber: rfq.rfqNumber,
      detail: expect.stringContaining(EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT),
    }));
  });
});

// ==============================================================================
// processVendorQuoteMessage: eligibility, issue/query, validation and ingest
// branch coverage (called directly with crafted message/targetRfq/vendorRecord).
// ==============================================================================
describe('emailGatewayService.processVendorQuoteMessage branch coverage', () => {
  function simpleRfq(overrides = {}) {
    return {
      id: 'rfq-direct-1',
      rfqNumber: 'RFQ-DIRECT-1',
      title: 'Single Item Pump',
      buyerAccountId: 'buyer-direct',
      buyerAccountName: 'Direct Buyer Co',
      extractedEntities: [{ itemName: 'Pump', quantity: 2, unit: 'Nos' }],
      quotes: [],
      ...overrides,
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    storeService.buyerAccounts = [
      { id: 'buyer-direct', organizationName: 'Direct Buyer Co', corporateEmail: 'buyer.direct@corp.com' },
    ];
    storeService.rfqs = [];
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('ingests a valid email quote, acknowledges the vendor and emails the buyer (cc path)', async () => {
    const rfq = simpleRfq();
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-ingest', name: 'Ingest Vendor', email: 'ingest@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue('buyer.direct@corp.com');
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 2500,
      totalPrice: 5000,
      leadTimeDays: 7,
      lineItemQuotes: [{ unitPrice: 2500 }],
    });
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    const buyerSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendor.email,
      subject: 'Re: Quotation for RFQ-DIRECT-1',
      bodyText: 'Unit Price: INR 2,500',
      cc: ['watcher@corp.com'],
      messageId: '<m-ingest@suppliers.com>',
    };

    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(result.quote.unitPrice).toBe(2500);
    expect(ackSpy).toHaveBeenCalled();
    expect(ackSpy.mock.calls[0][1].cc).toBeUndefined();
    expect(buyerSpy).toHaveBeenCalled();
  });

  test('ingests a quote with no cc and no resolvable buyer email (skips the buyer notification)', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-1b', rfqNumber: 'RFQ-DIRECT-1B' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-nocc', name: 'No CC Vendor', email: 'nocc@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(null);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 1200, leadTimeDays: 7 });
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    const buyerSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    // Vendor uses textBody (not bodyText) and provides no cc.
    const message = { fromAddress: vendor.email, subject: 'Re: RFQ-DIRECT-1B', textBody: 'Unit Price: INR 1200' };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(ackSpy).toHaveBeenCalled();
    expect(buyerSpy).not.toHaveBeenCalled();
  });

  test('derives unit price from total price when the extracted unit price is missing', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-2', rfqNumber: 'RFQ-DIRECT-2' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-total', name: 'Total Vendor', email: 'total@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 0,
      totalPrice: 6000, // rfq quantity is 2 => derived unitPrice 3000
      leadTimeDays: 5,
    });
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    const message = { fromAddress: vendor.email, subject: 'Re: RFQ-DIRECT-2', bodyText: 'Total: INR 6000' };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(result.quote.unitPrice).toBe(3000);
  });

  test('rejects an exhausted vendor with CREDITS_EXHAUSTED and emails the upgrade notice (cc + upgradeUrl)', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-3', rfqNumber: 'RFQ-DIRECT-3' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-exhausted', name: 'Exhausted Vendor', email: 'exhausted@suppliers.com', freeQuotationCredits: 0, subscriptionPlan: 'premium', isSubscribed: false, quotedRfqIds: ['a', 'b', 'c', 'd', 'e'] };
    storeService.vendors = [vendor];

    const exhaustedSpy = jest.spyOn(mailerService, 'sendVendorCreditsExhaustedEmail').mockResolvedValue({ sent: true });

    const message = { fromAddress: vendor.email, subject: 'Re: RFQ-DIRECT-3', bodyText: 'Unit Price: INR 500', cc: 'cc.watch@corp.com' };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.CREDITS_EXHAUSTED);
    expect(exhaustedSpy).toHaveBeenCalled();
  });

  test('treats an issue/query reply as QUOTE_VALIDATION_FAILED and logs an inquiry', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-4', rfqNumber: 'RFQ-DIRECT-4' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-issue', name: 'Issue Vendor', email: 'issue@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 0 });
    const issueSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue({ sent: true });

    const message = {
      messageId: '<issue-query-4@suppliers.com>',
      fromAddress: vendor.email,
      subject: 'Re: RFQ-DIRECT-4',
      bodyText: 'I have a clarification query: the drawing is missing for item 2, please clarify.',
    };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(result.isIssueOrQuery).toBe(true);
    expect(issueSpy).toHaveBeenCalled();
    const auditCountAfterFirstProcessing = storeService.getAuditLogs().length;

    await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);
    expect(storeService.getRFQById(rfq.id).inquiries[0].messages).toHaveLength(1);
    expect(storeService.getAuditLogs()).toHaveLength(auditCountAfterFirstProcessing);
  });

  test('queues a refused vendor inquiry acknowledgement using persisted references', async () => {
    const rfq = simpleRfq({ id: 'rfq-vendor-inquiry-retry', rfqNumber: 'RFQ-VENDOR-INQUIRY-RETRY' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vendor-inquiry-retry', name: 'Issue Vendor', email: 'issue-retry@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];
    const message = {
      messageId: '<vendor-inquiry-retry@suppliers.com>',
      fromAddress: vendor.email,
      subject: 'Re: RFQ-VENDOR-INQUIRY-RETRY',
      bodyText: 'I have a clarification query: please confirm the drawing revision.',
    };
    const inquiry = { id: 'inquiry-retry-1', vendorEmail: vendor.email, messages: [] };
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 0 });
    jest.spyOn(storeService, 'addInquiryToRFQ').mockResolvedValue({
      inquiry,
      inquiryMessageId: 'message-retry-1',
    });
    const delivery = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail')
      .mockResolvedValue({ sent: false, reason: 'SMTP refused' });
    const queueRetry = jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockResolvedValue(true);

    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(delivery).toHaveBeenCalledTimes(1);
    expect(queueRetry).toHaveBeenCalledWith(
      expect.stringContaining('#notice-vendor_inquiry_ack'),
      expect.objectContaining({
        to: vendor.email,
        deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK,
        rfqId: rfq.id,
        rfqNumber: rfq.rfqNumber,
        inquiryId: inquiry.id,
        inquiryMessageId: 'message-retry-1',
      })
    );
    expect(queueRetry.mock.calls[0][1]).not.toHaveProperty('issueMessage');
    expect(queueRetry.mock.calls[0][1]).not.toHaveProperty('message');
  });

  test('does not acknowledge an issue email when its inquiry cannot be persisted', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-issue-write-failure', rfqNumber: 'RFQ-DIRECT-ISSUE-WRITE-FAILURE' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-issue-write-failure', name: 'Issue Vendor', email: 'issue-failure@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 0 });
    const failure = new Error('database unavailable');
    jest.spyOn(storeService, 'addInquiryToRFQ').mockRejectedValue(failure);
    const auditSpy = jest.spyOn(storeService, 'addAuditLog');
    const issueSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue({ sent: true });
    const loggerSpy = jest.spyOn(require('../src/services/loggerService').logger, 'error').mockImplementation(() => {});

    await expect(emailGatewayService.processVendorQuoteMessage({
      messageId: '<issue-query-write-failure@suppliers.com>',
      fromAddress: vendor.email,
      subject: 'Re: RFQ-DIRECT-ISSUE-WRITE-FAILURE',
      bodyText: 'I have a clarification query: the drawing is missing for item 2, please clarify.',
    }, rfq, vendor)).rejects.toBe(failure);

    expect(issueSpy).not.toHaveBeenCalled();
    expect(auditSpy).not.toHaveBeenCalled();
    expect(loggerSpy).toHaveBeenCalledWith('Failed to log vendor inquiry to RFQ', failure, 'EMAIL_GATEWAY');
  });

  test('fails validation when no positive unit price can be extracted (QUOTE_VALIDATION_FAILED)', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-5', rfqNumber: 'RFQ-DIRECT-5' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-noprice', name: 'No Price Vendor', email: 'noprice@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 0, totalPrice: 0 });
    const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = { fromAddress: vendor.email, subject: 'Re: RFQ-DIRECT-5', bodyText: 'Please find our proposal attached.' };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    const expectedQuoteFailureCc = 'gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com';

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failSpy).toHaveBeenCalledWith(vendor.email, expect.objectContaining({ cc: expectedQuoteFailureCc }));
  });

  test('sends quote failure email to vendor with standard internal CC list when AI extraction throws an error', async () => {
    const rfq = simpleRfq({ id: 'rfq-direct-extract-err', rfqNumber: 'RFQ-DIRECT-ERR', raisedByEmail: 'buyer-lead@corp.com' });
    storeService.rfqs = [rfq];
    const vendor = { id: 'vd-extract-err', name: 'Err Vendor', email: 'err@suppliers.com', freeQuotationCredits: 5, quotedRfqIds: [] };
    storeService.vendors = [vendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockRejectedValue(new Error('AI extraction failed'));
    const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendor.email,
      subject: 'Re: RFQ-DIRECT-ERR',
      bodyText: 'Here is bid',
      cc: ['quateam@procucev.com', 'stranger@external.test'],
    };
    const result = await emailGatewayService.processVendorQuoteMessage(message, rfq, vendor);

    expect(result.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failSpy).toHaveBeenCalledWith(
      vendor.email,
      expect.objectContaining({
        cc: 'gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com',
      })
    );
  });
});

describe('emailGatewayService.extractRfqReferenceFromEmail', () => {
  afterEach(() => jest.restoreAllMocks());

  test('returns nulls for a missing message and for a message with no RFQ reference', async () => {
    expect(await emailGatewayService.extractRfqReferenceFromEmail(null)).toEqual({ targetRfq: null, referencedNumber: null });
    const none = await emailGatewayService.extractRfqReferenceFromEmail({ subject: 'Hello there', bodyText: 'no reference here' });
    expect(none).toEqual({ targetRfq: null, referencedNumber: null });
  });

  test('resolves the target RFQ from the subject when the referenced number exists', async () => {
    jest.spyOn(storeService, 'getRFQByIdAsync').mockImplementation(async (cand) =>
      cand === 'RFQ-2026-0007' ? { id: 'rfq-x', rfqNumber: 'RFQ-2026-0007' } : null,
    );
    const res = await emailGatewayService.extractRfqReferenceFromEmail({ subject: 'Re: Quotation for #RFQ-2026-0007' });
    expect(res.targetRfq).toEqual({ id: 'rfq-x', rfqNumber: 'RFQ-2026-0007' });
    expect(res.referencedNumber).toBe('RFQ-2026-0007');
  });

  test('returns the referenced number but no RFQ when nothing matches in storage', async () => {
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
    const res = await emailGatewayService.extractRfqReferenceFromEmail({
      references: 'thread <RFQ-2026-0008-reply@host>',
      bodyText: 'see RFQ-2026-0008',
    });
    expect(res.targetRfq).toBeNull();
    expect(res.referencedNumber).toContain('RFQ-2026-0008');
  });

  test('ignores generic English words like RFQs in signatures or body', async () => {
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
    const res = await emailGatewayService.extractRfqReferenceFromEmail({
      subject: 'Quotation Request for Consumables',
      bodyText: 'Please find attached list. Buyers - Raise unlimited RFQs for free. Sellers - Get access to genuine RFQs',
    });
    expect(res.targetRfq).toBeNull();
    expect(res.referencedNumber).toBeNull();
  });
});

describe('emailGatewayService.resolveVendorFromEmail', () => {
  afterEach(() => jest.restoreAllMocks());

  test('returns null for internal gateway accounts and for a blank address', async () => {
    expect(await emailGatewayService.resolveVendorFromEmail('')).toBeNull();
    expect(await emailGatewayService.resolveVendorFromEmail('srinu20252026@gmail.com')).toBeNull();
    expect(await emailGatewayService.resolveVendorFromEmail('rfqprocucev@gmail.com')).toBeNull();
  });

  test('matches an assigned vendor by email, then by non-generic domain, then as the sole invitee', async () => {
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
    jest.spyOn(require('../src/db/pool'), 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([]);

    const byEmailRfq = { assignedVendors: [{ email: 'direct@acme-corp.com', name: 'Acme' }] };
    expect(await emailGatewayService.resolveVendorFromEmail('direct@acme-corp.com', byEmailRfq)).toEqual(
      expect.objectContaining({ email: 'direct@acme-corp.com' }),
    );

    const byDomainRfq = { assignedVendors: [{ email: 'sales@acme-corp.com', name: 'Acme' }] };
    expect(await emailGatewayService.resolveVendorFromEmail('other@acme-corp.com', byDomainRfq)).toEqual(
      expect.objectContaining({ email: 'sales@acme-corp.com' }),
    );

    const soleRfq = { assignedVendors: [{ email: 'only@webmail-generic.net', name: 'Only Vendor' }] };
    expect(await emailGatewayService.resolveVendorFromEmail('someone@gmail.com', soleRfq)).toEqual(
      expect.objectContaining({ name: 'Only Vendor' }),
    );
  });

  test('returns null when no vendor and no targetRfq attribution is possible', async () => {
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
    jest.spyOn(require('../src/db/pool'), 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([]);
    expect(await emailGatewayService.resolveVendorFromEmail('unknown@nowhere.com')).toBeNull();
  });
});

describe('emailGatewayService dual-registered buyer and vendor handling', () => {
  afterEach(() => jest.restoreAllMocks());

  test('allows dual-registered buyer who is also in vendors table to raise RFQs via email', async () => {
    const dualEmail = 'dual.user@procucev.com';
    const mockBuyer = { id: 'buyer-dual-1', corporateEmail: dualEmail, plan: 'growth', remainingFreeRFQs: 10 };
    const mockVendor = { id: 'vendor-dual-1', email: dualEmail, name: 'Dual Vendor' };

    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(mockBuyer);
    jest.spyOn(emailGatewayService, 'resolveVendorFromEmail').mockResolvedValue(mockVendor);
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);

    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      model: 'gemini-test',
      documentTitle: 'Safety Equipment Requisition',
      lineItems: [{ itemName: 'Safety Gloves', quantity: 100, unit: 'pairs' }],
    });

    jest.spyOn(storeService, 'createRFQ').mockReturnValue({
      id: 'rfq-dual-created',
      rfqNumber: 'RFQ-2026-9999',
    });

    const emlContent = `From: ${dualEmail}
To: rfq@procucev.com
Subject: Quotation Request for Consumables
Message-ID: <dual-msg-1@procucev.com>
Date: Fri, 23 Oct 2026 15:17:43 +0530
Content-Type: text/plain

Please find attached the list of consumables required.
Buyers - Raise unlimited RFQs for free
`;

    const raw = Buffer.from(emlContent, 'utf8');
    const outcome = await emailGatewayService.processMessage(
      raw,
      emailGatewayService.resolveConfig(FULL_ENV)
    );

    // Must NOT be INVALID_RFQ; must succeed in ingesting RFQ for the buyer
    expect(outcome.status).not.toBe(INGESTION_OUTCOME.INVALID_RFQ);
    expect(outcome.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(outcome.rfq.rfqNumber).toBe('RFQ-2026-9999');
  });
});

describe('Vendor Quotation Email Submission & Sourcing Mode CC Verification', () => {
  const buyerEmailV1 = 'buyer.v1@corp.com';
  const buyerEmailV3 = 'buyer.v3@corp.com';
  const buyerEmailV0 = 'buyer.v0@corp.com';
  const buyerEmailV2 = 'buyer.v2@corp.com';
  const vendorEmail = 'vendor.quotes@industrial.com';

  const vendorRecord = {
    id: 'vd-cc-test',
    name: 'Industrial Spares Co',
    email: vendorEmail,
    freeQuotationCredits: 5,
    quotedRfqIds: [],
  };

  function createTestRfq(id, rfqNumber, sourcingMode, buyerEmail) {
    return {
      id,
      rfqNumber,
      title: `Procurement for ${rfqNumber}`,
      sourcingMode,
      buyerAccountId: `buyer-${id}`,
      buyerEmail,
      corporateEmail: buyerEmail,
      extractedEntities: [{ itemName: 'Centrifugal Pump', quantity: 2, unit: 'Nos' }],
      quotes: [],
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Quotation failure notices go strictly to the replying vendor with fixed team CC (ignoring buyer & incoming CCs)
  test('V1 RFQ (mode_1): Quotation Could Not Be Processed uses fixed team CC and ignores incoming/buyer CC', async () => {
    const rfqV1 = createTestRfq('rfq-v1', 'RFQ-V1-FAIL', 'mode_1', buyerEmailV1);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV1);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue(null);
    const failMailSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V1-FAIL',
      bodyText: 'Attached our proposal but extraction fails',
      cc: ['quateam@procucev.com', buyerEmailV1],
      messageId: '<v1-fail@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV1, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failMailSpy).toHaveBeenCalledTimes(1);
    const failurePayload = failMailSpy.mock.calls[0][1];
    expect(failurePayload.cc).toBe('gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com');
    expect(failurePayload.cc).not.toContain('quateam@procucev.com');
    expect(failurePayload.cc).not.toContain(buyerEmailV1);
  });

  test('V3 RFQ (mode_3): Quotation Could Not Be Processed uses fixed team CC and V3 credits-exhausted still CCs buyer while stripping quateam', async () => {
    const rfqV3 = createTestRfq('rfq-v3', 'RFQ-V3-FAIL', 'mode_3', buyerEmailV3);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV3);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 0,
      totalPrice: 0,
    });
    const failMailSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V3-FAIL',
      bodyText: 'Price is zero',
      cc: ['quateam@procucev.com', 'other.cc@external.com'],
      messageId: '<v3-fail@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV3, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failMailSpy).toHaveBeenCalledTimes(1);
    const failurePayload = failMailSpy.mock.calls[0][1];
    expect(failurePayload.cc).toBe('gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com');

    // Non-quote-failure failure notices (credits exhausted) preserve V3 buyer CC while stripping quateam
    jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValueOnce({ eligible: false, subscriptionPlan: 'free_trial' });
    const creditsSpy = jest.spyOn(mailerService, 'sendVendorCreditsExhaustedEmail').mockResolvedValue({ sent: true });
    await emailGatewayService.processVendorQuoteMessage(message, rfqV3, vendorRecord);
    expect(creditsSpy.mock.calls[0][1].cc).toContain(buyerEmailV3);
    expect(creditsSpy.mock.calls[0][1].cc).not.toContain('quateam@procucev.com');
  });

  // V0 and V2 failure scenarios: Buyer must NOT be in CC and incoming CCs are ignored
  test('V0 RFQ (mode_0): failed quote email submission sends failure email WITHOUT buyer or incoming CCs in CC', async () => {
    const rfqV0 = createTestRfq('rfq-v0', 'RFQ-V0-FAIL', 'mode_0', buyerEmailV0);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV0);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue(null);
    const failMailSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V0-FAIL',
      bodyText: 'Proposal for RFQ-V0-FAIL',
      cc: [buyerEmailV0, 'quateam@procucev.com'],
      messageId: '<v0-fail@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV0, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failMailSpy).toHaveBeenCalledTimes(1);
    const failurePayload = failMailSpy.mock.calls[0][1];
    expect(failurePayload.cc).toBe('gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com');
    expect(failurePayload.cc).not.toContain(buyerEmailV0);
  });

  test('V2 RFQ (mode_2): failed quote email submission sends failure email WITHOUT buyer or incoming CCs in CC', async () => {
    const rfqV2 = createTestRfq('rfq-v2', 'RFQ-V2-FAIL', 'mode_2', buyerEmailV2);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV2);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 0, totalPrice: 0 });
    const failMailSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V2-FAIL',
      bodyText: 'Zero price proposal',
      cc: [buyerEmailV2, 'quateam@procucev.com'],
      messageId: '<v2-fail@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV2, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(failMailSpy).toHaveBeenCalledTimes(1);
    const failurePayload = failMailSpy.mock.calls[0][1];
    expect(failurePayload.cc).toBe('gmtrfq@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com');
    expect(failurePayload.cc).not.toContain(buyerEmailV2);
  });

  // Successful quotation submission scenarios: Buyer must NEVER be in CC
  test('V1 RFQ (mode_1): successful quotation submission does NOT add buyer in CC', async () => {
    const rfqV1 = createTestRfq('rfq-v1-success', 'RFQ-V1-OK', 'mode_1', buyerEmailV1);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV1);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 4500,
      totalPrice: 9000,
      leadTimeDays: 5,
    });
    jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue(rfqV1);
    jest.spyOn(storeService, 'consumeVendorQuotationCredit').mockReturnValue(true);
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue({ id: 'buyer-v1', corporateEmail: buyerEmailV1 });
    jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V1-OK',
      bodyText: 'Unit Price: INR 4500',
      cc: [buyerEmailV1],
      messageId: '<v1-ok@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV1, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(ackSpy).toHaveBeenCalledTimes(1);
    const ackPayload = ackSpy.mock.calls[0][1];
    expect(ackPayload.cc).toBeUndefined();
  });

  test('V3 RFQ (mode_3): successful quotation submission does NOT add buyer in CC', async () => {
    const rfqV3 = createTestRfq('rfq-v3-success', 'RFQ-V3-OK', 'mode_3', buyerEmailV3);
    jest.spyOn(storeService, 'resolveBuyerEmailForRFQ').mockReturnValue(buyerEmailV3);
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 3200,
      totalPrice: 6400,
      leadTimeDays: 4,
    });
    jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue(rfqV3);
    jest.spyOn(storeService, 'consumeVendorQuotationCredit').mockReturnValue(true);
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue({ id: 'buyer-v3', corporateEmail: buyerEmailV3 });
    jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(false);

    const message = {
      fromAddress: vendorEmail,
      subject: 'Quotation for RFQ-V3-OK',
      bodyText: 'Unit Price: INR 3200',
      messageId: '<v3-ok@industrial.com>',
    };

    const outcome = await emailGatewayService.processVendorQuoteMessage(message, rfqV3, vendorRecord);

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(ackSpy).toHaveBeenCalledTimes(1);
    const ackPayload = ackSpy.mock.calls[0][1];
    expect(ackPayload.cc).toBeUndefined();
  });

  test('pollVendorViaGmailApi checks mail_provider_cooldowns under vendorDirect providerKey', async () => {
    const mailTransport = require('../src/services/mailTransport');
    const getKeySpy = jest.spyOn(mailerService, 'getGmailProviderKey').mockReturnValue('gmail:vendorDirect:test');
    jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
    jest.spyOn(mailTransport, 'loadPersistedCooldowns').mockResolvedValue();
    jest.spyOn(mailTransport, 'getCooldown').mockReturnValue({
      until: Date.now() + 60000,
      reason: 'credentials rejected: invalid_grant',
    });

    const result = await emailGatewayService.pollVendorViaGmailApi(
      emailGatewayService.resolveVendorConfig({
        VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@test.com',
      })
    );

    expect(getKeySpy).toHaveBeenCalledWith('vendorDirect');
    expect(result).toMatchObject({ skipped: true, status: 'cooling_down' });
  });

  test('subjectless vendor reply to direct mailbox with RFQ ID in body creates quote and sends Email 11 ACK', async () => {
    const directAddr = 'gmtrfq@test.com';
    const savedDirect = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = directAddr;
    try {
      const rfq = {
        id: 'rfq-1796879051706',
        rfqNumber: 'RFQ261012159657',
        title: 'Injection Mould',
        status: 'Quotes Pending',
        sourcingMode: 'mode_1',
        buyerEmail: 'buyer@corp.test',
        items: [{ description: 'Mould', quantity: 10 }],
        assignedVendors: [{ id: 'v-sub-1', name: 'Apex Moulds', email: 'sales@apexmoulds.test' }],
        quotes: [],
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-sub-1', name: 'Apex Moulds', email: 'sales@apexmoulds.test' });
      jest.spyOn(storeService, 'getRFQByIdAsync').mockImplementation(async (id) => (
        id === 'rfq-1796879051706' || id === 'RFQ261012159657' ? rfq : undefined
      ));
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        success: true,
        unitPrice: 1500,
        totalPrice: 15000,
        leadTimeDays: 7,
      });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq,
        quote: { id: 'q-sub-1', vendorId: 'v-sub-1', unitPrice: 1500, totalPrice: 15000 },
      });
      const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

      const rawMime = [
        'From: sales@apexmoulds.test',
        `To: ${directAddr}`,
        'Subject: ',
        'Message-ID: <subjectless-body@apexmoulds.test>',
        '',
        'Quotation for rfq-1796879051706: Unit price INR 1500, Total INR 15000, lead time 7 days.',
      ].join('\r\n');

      const outcome = await emailGatewayService.processMessage(
        Buffer.from(rawMime, 'utf8'),
        emailGatewayService.resolveVendorConfig({
          VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
          VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: directAddr,
        })
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(ackSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (savedDirect === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = savedDirect;
    }
  });

  test('subjectless vendor reply with RFQ ID only inside attachment creates quote and sends Email 11 ACK', async () => {
    const directAddr = 'gmtrfq@test.com';
    const savedDirect = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = directAddr;
    try {
      const rfq = {
        id: 'rfq-attach-1',
        rfqNumber: 'RFQ261012999888',
        title: 'CNC Spares',
        status: 'Quotes Pending',
        sourcingMode: 'mode_2',
        buyerEmail: 'buyer@corp.test',
        items: [{ description: 'Shaft', quantity: 5 }],
        assignedVendors: [{ id: 'v-att-1', name: 'CNC Works', email: 'quotes@cncworks.test' }],
        quotes: [],
      };
      const emailIngestionService = require('../src/services/emailIngestionService');
      const quoteDocumentExtractor = require('../src/services/quoteDocumentExtractor');
      jest.spyOn(emailIngestionService, 'prepareEmailForExtraction').mockResolvedValue({
        status: 'READY',
        message: {
          messageId: '<subjectless-att@cncworks.test>',
          subject: '',
          fromAddress: 'quotes@cncworks.test',
          toAddresses: [directAddr],
          bodyText: 'Please find attached quotation.',
          attachments: [{ fileName: 'offer.pdf', contentType: 'application/pdf', role: 'inline', content: Buffer.from('pdf') }],
        },
        extractionInput: { documentText: 'Please find attached quotation.' },
      });
      jest.spyOn(quoteDocumentExtractor, 'extractVendorQuoteAttachments').mockReturnValue({
        extractedText: 'Reference: RFQ261012999888 Unit Price INR 2000',
        attachments: [],
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-att-1', name: 'CNC Works', email: 'quotes@cncworks.test' });
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        success: true,
        unitPrice: 2000,
        totalPrice: 10000,
        leadTimeDays: 5,
      });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq,
        quote: { id: 'q-att-1', vendorId: 'v-att-1', unitPrice: 2000, totalPrice: 10000 },
      });
      const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.processMessage(
        Buffer.from('raw', 'utf8'),
        emailGatewayService.resolveVendorConfig({
          VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
          VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: directAddr,
        })
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(ackSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (savedDirect === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = savedDirect;
    }
  });

  test('subjectless reply to invite mailbox redirects to portal without creating a quote', async () => {
    const inviteAddr = 'invitations@test.com';
    const savedInvite = process.env.VENDOR_INVITE_EMAIL_ADDRESS;
    process.env.VENDOR_INVITE_EMAIL_ADDRESS = inviteAddr;
    try {
      const rfq = {
        id: 'rfq-inv-1',
        rfqNumber: 'RFQ261012777666',
        title: 'Valves',
        status: 'Quotes Pending',
        sourcingMode: 'mode_0',
        assignedVendors: [{ id: 'v-inv-1', name: 'Valve Corp', email: 'sales@valvecorp.test' }],
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-inv-1', name: 'Valve Corp', email: 'sales@valvecorp.test' });
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      const submitSpy = jest.spyOn(storeService, 'submitVendorQuoteDurably');
      const redirectSpy = jest.spyOn(mailerService, 'sendVendorInvitePortalRedirectEmail').mockResolvedValue({ sent: true });

      const rawMime = [
        'From: sales@valvecorp.test',
        `To: ${inviteAddr}`,
        'Subject: ',
        'Message-ID: <subjectless-invite@valvecorp.test>',
        '',
        'Quote for RFQ261012777666: INR 500 per unit.',
      ].join('\r\n');

      const outcome = await emailGatewayService.processMessage(
        Buffer.from(rawMime, 'utf8'),
        emailGatewayService.resolveVendorInviteConfig({
          VENDOR_INVITE_GATEWAY_ENABLED: 'true',
          VENDOR_INVITE_EMAIL_ADDRESS: inviteAddr,
        })
      );

      expect(outcome.status).toBe(INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED);
      expect(submitSpy).not.toHaveBeenCalled();
      expect(redirectSpy).toHaveBeenCalledTimes(1);
    } finally {
      if (savedInvite === undefined) delete process.env.VENDOR_INVITE_EMAIL_ADDRESS;
      else process.env.VENDOR_INVITE_EMAIL_ADDRESS = savedInvite;
    }
  });

  test('getOrCreateLabelId caches label IDs per mailbox scope so buyer and vendor mailboxes never collide', async () => {
    emailGatewayService.clearLabelCache();
    const buyerGmail = {
      users: {
        labels: {
          list: jest.fn().mockResolvedValue({ data: { labels: [{ id: 'Label_Buyer_Proc', name: 'Processed' }] } }),
          create: jest.fn(),
        },
      },
    };
    const vendorGmail = {
      users: {
        labels: {
          list: jest.fn().mockResolvedValue({ data: { labels: [{ id: 'Label_Vendor_Proc', name: 'Processed' }] } }),
          create: jest.fn(),
        },
      },
    };

    const buyerLabelId = await emailGatewayService.getOrCreateLabelId(buyerGmail, 'Processed', 'rfq@procucev.com');
    const vendorLabelId = await emailGatewayService.getOrCreateLabelId(vendorGmail, 'Processed', 'gmtrfq@procucev.com');

    expect(buyerLabelId).toBe('Label_Buyer_Proc');
    expect(vendorLabelId).toBe('Label_Vendor_Proc');
    expect(buyerGmail.users.labels.list).toHaveBeenCalledTimes(1);
    expect(vendorGmail.users.labels.list).toHaveBeenCalledTimes(1);
  });
});

describe('Email Quote Credit Deduction Rules (Modes 0, 2, 3), Zero-Credit Upgrade Email & Download Parity', () => {
  beforeEach(() => {
    storeService.reset();
    emailGatewayService.resetAutoReplyMemory();
    emailGatewayService.clearIngestionThrottle?.();
    jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('Mode 0 email quote deducts -1 for BOTH buyer-uploaded internal and subscribed Procucev vendors, and unlocks RFQ for 0-cost portal download', async () => {
    const rfqM0 = {
      id: 'rfq-em-m0',
      rfqNumber: 'RFQ-EM-M0',
      title: 'Control Valves M0',
      sourcingMode: 'mode_0',
      status: 'Quotes Pending',
      buyerAccountId: 'buyer-em-m0',
      buyerEmail: 'buyer.m0@corp.test',
      assignedVendors: [],
      followUpData: { vendors: [] },
      quotes: [],
      extractedEntities: [{ itemName: 'Control Valve', quantity: 2 }],
    };
    const internalVendor = {
      id: 'v-em-m0-int',
      name: 'Internal M0 Co',
      email: 'sales@internalm0.test',
      source: 'buyer_uploaded',
      buyerId: 'buyer-em-m0',
      subscriptionPlan: 'premium',
      isSubscribed: false,
      freeQuotationCredits: 5,
      freeRfqDownloadCredits: 5,
      rfqDownloadsUsed: 0,
      quotedRfqIds: [],
      unlockedRfqIds: [],
    };
    const subscribedVendor = {
      id: 'v-em-m0-sub',
      name: 'Subscribed Select Co',
      email: 'sales@subselect.test',
      source: 'procucev_network',
      subscriptionPlan: 'Select',
      isSubscribed: true,
      rfqDownloadsUsed: 10,
      quotedRfqIds: [],
      unlockedRfqIds: [],
    };
    storeService.rfqs = [rfqM0];
    storeService.vendors = [internalVendor, subscribedVendor];

    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 1500,
      totalPrice: 3000,
      leadTimeDays: 5,
    });
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    const outInt = await emailGatewayService.processVendorQuoteMessage(
      {
        fromAddress: internalVendor.email,
        subject: 'Re: RFQ-EM-M0',
        bodyText: 'Unit Price 1500',
        messageId: '<m0-int@test>',
      },
      rfqM0,
      internalVendor
    );
    expect(outInt.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    const updatedInt = storeService.getVendorById(internalVendor.id, 'all');
    expect(updatedInt.freeQuotationCredits).toBe(4);
    expect(updatedInt.rfqDownloadsUsed).toBe(1);
    expect(updatedInt.unlockedRfqIds).toEqual(expect.arrayContaining([rfqM0.id, rfqM0.rfqNumber]));

    // Later portal download does NOT double-charge
    const dlAfter = await storeService.unlockRFQForVendor(internalVendor.id, rfqM0.id);
    expect(dlAfter).toMatchObject({ success: true, alreadyUnlocked: true, creditCharged: 0 });
    expect(storeService.getVendorById(internalVendor.id, 'all').freeQuotationCredits).toBe(4);

    // Subscribed Select Procucev vendor also deducts -1 in mode_0
    const outSub = await emailGatewayService.processVendorQuoteMessage(
      {
        fromAddress: subscribedVendor.email,
        subject: 'Re: RFQ-EM-M0',
        bodyText: 'Unit Price 1600',
        messageId: '<m0-sub@test>',
      },
      rfqM0,
      subscribedVendor
    );
    expect(outSub.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    const updatedSub = storeService.getVendorById(subscribedVendor.id, 'all');
    expect(updatedSub.rfqDownloadsUsed).toBe(11);
    expect(updatedSub.unlockedRfqIds).toEqual(expect.arrayContaining([rfqM0.id, rfqM0.rfqNumber]));
  });

  test('Mode 2 & Mode 3 email quotes deduct -1 for Procucev vendors (even when in assignedVendors/followUpData.vendors) and 0 for buyer-uploaded internal vendors', async () => {
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      unitPrice: 2200,
      totalPrice: 2200,
      leadTimeDays: 6,
    });
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    for (const mode of ['mode_2', 'mode_3']) {
      const networkVendor = {
        id: `v-em-${mode}-net`,
        name: `Procucev ${mode} Vendor`,
        email: `net.${mode}@supplier.test`,
        source: 'procucev_network',
        subscriptionPlan: 'connect',
        isSubscribed: true,
        rfqDownloadsUsed: 3,
        quotedRfqIds: [],
        unlockedRfqIds: [],
      };
      const internalVendor = {
        id: `v-em-${mode}-int`,
        name: `Internal ${mode} Vendor`,
        email: `int.${mode}@supplier.test`,
        source: 'buyer_uploaded',
        buyerId: `buyer-${mode}`,
        addedByBuyerCompany: 'Buyer Corp',
        freeQuotationCredits: 5,
        rfqDownloadsUsed: 0,
        quotedRfqIds: [],
        unlockedRfqIds: [],
      };
      const rfqMode = {
        id: `rfq-em-${mode}`,
        rfqNumber: `RFQ-EM-${mode.toUpperCase()}`,
        title: `Pump ${mode}`,
        sourcingMode: mode,
        status: 'Quotes Pending',
        buyerAccountId: `buyer-${mode}`,
        buyerAccountName: 'Buyer Corp',
        buyerEmail: `buyer.${mode}@corp.test`,
        assignedVendors: [{ id: networkVendor.id, email: networkVendor.email, vendorSource: 'procucev_network' }],
        followUpData: { vendors: [{ vendorId: networkVendor.id, email: networkVendor.email }] },
        quotes: [],
        extractedEntities: [{ itemName: 'Pump', quantity: 1 }],
      };
      storeService.rfqs = [rfqMode];
      storeService.vendors = [networkVendor, internalVendor];

      const resNet = await emailGatewayService.processVendorQuoteMessage(
        { fromAddress: networkVendor.email, subject: `Re: ${rfqMode.rfqNumber}`, bodyText: 'Price 2200', messageId: `<${mode}-net@t>` },
        rfqMode,
        networkVendor
      );
      expect(resNet.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(storeService.getVendorById(networkVendor.id, 'all').rfqDownloadsUsed).toBe(4);
      expect(storeService.getVendorById(networkVendor.id, 'all').unlockedRfqIds).toContain(rfqMode.id);

      const resInt = await emailGatewayService.processVendorQuoteMessage(
        { fromAddress: internalVendor.email, subject: `Re: ${rfqMode.rfqNumber}`, bodyText: 'Price 2100', messageId: `<${mode}-int@t>` },
        rfqMode,
        internalVendor
      );
      expect(resInt.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
      expect(storeService.getVendorById(internalVendor.id, 'all').freeQuotationCredits).toBe(5);
    }
  });

  test('Mode 0 / Mode 2 / Mode 3 email quote with 0 credits logs CREDITS_EXHAUSTED, skips quote creation, and sends existing upgrade-plan email (including CC-attributed deduplication & Error label)', async () => {
    const rfqM3 = {
      id: 'rfq-em-m3-zero',
      rfqNumber: 'RFQ-EM-M3-ZERO',
      title: 'Zero Credit Valve',
      sourcingMode: 'mode_3',
      status: 'Quotes Pending',
      buyerEmail: 'buyer.m3zero@corp.test',
      assignedVendors: [{ id: 'v-em-zero', email: 'primary@vendorzero.test' }],
      quotes: [],
      extractedEntities: [{ itemName: 'Valve', quantity: 1 }],
    };
    const zeroVendor = {
      id: 'v-em-zero',
      name: 'Zero Credit Vendor',
      email: 'primary@vendorzero.test',
      source: 'procucev_network',
      subscriptionPlan: 'premium',
      isSubscribed: false,
      freeQuotationCredits: 0,
      freeRfqDownloadCredits: 0,
      quotedRfqIds: [],
      unlockedRfqIds: [],
    };
    storeService.rfqs = [rfqM3];
    storeService.vendors = [zeroVendor];

    const submitSpy = jest.spyOn(storeService, 'submitVendorQuoteDurably');
    const exhaustedSpy = jest.spyOn(mailerService, 'sendVendorCreditsExhaustedEmail').mockResolvedValue({ sent: true });

    // CC-attributed reply from alternate sender
    const outcome = await emailGatewayService.processVendorQuoteMessage(
      {
        fromAddress: 'colleague@vendorzero.test',
        toAddress: 'gmtrfq@procucev.com',
        cc: ['PRIMARY@vendorzero.test', 'watcher@vendorzero.test', 'gmtrfq@procucev.com'],
        subject: 'Re: RFQ-EM-M3-ZERO',
        bodyText: 'Unit Price: 900',
        messageId: '<m3-zero-cc@vendorzero.test>',
      },
      rfqM3,
      zeroVendor
    );

    expect(outcome.status).toBe(INGESTION_OUTCOME.CREDITS_EXHAUSTED);
    expect(submitSpy).not.toHaveBeenCalled();
    expect(rfqM3.quotes).toHaveLength(0);
    expect(storeService.getVendorById(zeroVendor.id, 'all').freeQuotationCredits).toBe(0);
    expect(exhaustedSpy).toHaveBeenCalledTimes(1);
    expect(exhaustedSpy.mock.calls[0][0]).toBe('colleague@vendorzero.test');
    const emailPayload = exhaustedSpy.mock.calls[0][1];
    expect(emailPayload.rfqNumber).toBe('RFQ-EM-M3-ZERO');
    expect(emailPayload.upgradeUrl).toBeTruthy();
    expect(emailPayload.cc).toContain('primary@vendorzero.test');
    expect(emailPayload.cc).toContain('watcher@vendorzero.test');
    expect(emailPayload.cc).not.toContain('colleague@vendorzero.test');
    // Built email uses existing template wording (credits exhausted + not submitted + upgrade CTA)
    const rendered = mailerService.buildVendorCreditsExhaustedEmail(exhaustedSpy.mock.calls[0][0], emailPayload);
    expect(rendered.html).toContain('No bid has been created from your reply');
    expect(rendered.html).toContain('Click Here to Go to Portal and Upgrade Plan');
    expect(rendered.html).toContain(emailPayload.upgradeUrl);

    // Fallback when submitVendorQuoteDurably throws VENDOR_QUOTE_CREDITS_EXHAUSTED
    jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValueOnce({ eligible: true, subscriptionPlan: 'connect' });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({ unitPrice: 900, totalPrice: 900, leadTimeDays: 3 });
    submitSpy.mockRejectedValueOnce(Object.assign(new Error('exhausted in db'), { code: 'VENDOR_QUOTE_CREDITS_EXHAUSTED', statusCode: 403 }));
    const fallbackOutcome = await emailGatewayService.processVendorQuoteMessage(
      {
        fromAddress: zeroVendor.email,
        toAddress: 'gmtrfq@procucev.com',
        subject: 'Re: RFQ-EM-M3-ZERO',
        bodyText: 'Unit Price: 900',
        messageId: '<m3-zero-race@vendorzero.test>',
      },
      rfqM3,
      zeroVendor
    );
    expect(fallbackOutcome.status).toBe(INGESTION_OUTCOME.CREDITS_EXHAUSTED);
    expect(exhaustedSpy).toHaveBeenCalledTimes(2);

    // Also verify pollVendorViaGmailApi logs CREDITS_EXHAUSTED and moves email out of Unread/Inbox to Error label
    emailGatewayService.clearLabelCache();
    emailGatewayService.resetAutoReplyMemory();
    const { google } = require('googleapis');
    const gmailModify = jest.fn().mockResolvedValue({ data: {} });
    const rawZeroMsg = [
      `From: ${zeroVendor.email}`,
      'To: gmtrfq@procucev.com',
      'Subject: Re: RFQ-EM-M3-ZERO',
      'Message-ID: <poll-zero-m3@vendorzero.test>',
      '',
      'Unit Price: 900',
    ].join('\r\n');
    const gmailMock = {
      users: {
        labels: {
          list: jest.fn().mockResolvedValue({
            data: { labels: [{ id: 'Lbl_Proc', name: 'Processed' }, { id: 'Lbl_Err', name: 'Error' }] },
          }),
          create: jest.fn(),
        },
        messages: {
          list: jest.fn().mockResolvedValue({ data: { messages: [{ id: 'gmail-zero-1' }], resultSizeEstimate: 1 } }),
          get: jest.fn().mockResolvedValue({ data: { raw: Buffer.from(rawZeroMsg, 'utf8').toString('base64url') } }),
          modify: gmailModify,
        },
      },
    };
    jest.spyOn(google, 'gmail').mockReturnValue(gmailMock);
    jest.spyOn(mailerService, 'getVendorGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
    const recordSpy = jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);

    const pollRes = await emailGatewayService.pollVendorViaGmailApi(
      emailGatewayService.resolveVendorConfig({
        VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@procucev.com',
      })
    );
    expect(pollRes.outcomes[0]).toMatchObject({ status: INGESTION_OUTCOME.CREDITS_EXHAUSTED });
    expect(recordSpy).toHaveBeenCalledWith(expect.objectContaining({
      status: INGESTION_OUTCOME.CREDITS_EXHAUSTED,
      rfqNumber: 'RFQ-EM-M3-ZERO',
    }));
    expect(gmailModify).toHaveBeenCalledWith(expect.objectContaining({
      id: 'gmail-zero-1',
      requestBody: expect.objectContaining({
        addLabelIds: ['Lbl_Err'],
        removeLabelIds: ['UNREAD', 'INBOX'],
      }),
    }));
  });

  test('Mode 1 email regression: buyer-uploaded internal vendor stays 0 credit while unmapped free-trial deducts -1', async () => {
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({ unitPrice: 800, totalPrice: 800, leadTimeDays: 4 });
    jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    const rfqM1 = {
      id: 'rfq-em-m1-reg',
      rfqNumber: 'RFQ-EM-M1-REG',
      title: 'Mode 1 Pumps',
      sourcingMode: 'mode_1',
      status: 'Quotes Pending',
      buyerAccountId: 'buyer-em-m1',
      buyerEmail: 'buyer.m1@corp.test',
      assignedVendors: [{ id: 'v-em-m1-int', email: 'm1.int@supplier.test' }],
      quotes: [],
      extractedEntities: [{ itemName: 'Pump', quantity: 1 }],
    };
    const m1Internal = {
      id: 'v-em-m1-int',
      name: 'M1 Internal',
      email: 'm1.int@supplier.test',
      source: 'buyer_uploaded',
      buyerId: 'buyer-em-m1',
      freeQuotationCredits: 5,
      rfqDownloadsUsed: 0,
      quotedRfqIds: [],
      unlockedRfqIds: [],
    };
    storeService.rfqs = [rfqM1];
    storeService.vendors = [m1Internal];

    const resM1 = await emailGatewayService.processVendorQuoteMessage(
      { fromAddress: m1Internal.email, subject: 'Re: RFQ-EM-M1-REG', bodyText: 'Price 800', messageId: '<m1-int@t>' },
      rfqM1,
      m1Internal
    );
    expect(resM1.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(storeService.getVendorById(m1Internal.id, 'all').freeQuotationCredits).toBe(5);
  });
});



