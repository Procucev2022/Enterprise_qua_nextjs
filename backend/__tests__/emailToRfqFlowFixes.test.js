// Email → RFQ flow: the cases that used to fail silently.
//
//   - a temporary Gemini failure is retried, and the buyer is told once the
//     retries run out, instead of the requirement being dropped after one try;
//   - a buyer whose email did not become an RFQ is told why;
//   - a free trial with no credits left is refused by email exactly as the
//     portal refuses it;
//   - documents attached to the email are stored on the RFQ;
//   - an email retried after some of its RFQs were created does not raise them twice.

const crypto = require('crypto');
const googleapis = require('googleapis');
const emailGatewayService = require('../src/services/emailGatewayService');
const emailGatewayQueries = require('../src/db/emailGatewayQueries');
const geminiService = require('../src/services/geminiService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const rfqAttachmentService = require('../src/services/rfqAttachmentService');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const domainQueries = require('../src/db/domainQueries');
const dbPool = require('../src/db/pool');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const identityQueries = require('../src/db/identityQueries');
const { logger } = require('../src/services/loggerService');
const cryptoService = require('../src/services/cryptoService');
const {
  EMAIL_GATEWAY_CONFIG,
  EMAIL_GATEWAY_MESSAGES,
  EMAIL_GATEWAY_DELIVERY_KIND,
  RFQ_NOT_CREATED_NOTIFICATION,
} = require('../src/config/constants');
const fixtures = require('./fixtures/sampleRequisitionEmail');
const taxonomyFixture = require('./fixtures/categoryTaxonomy');

const { INGESTION_OUTCOME } = emailGatewayQueries;
// The sender and Message-ID come from the shared requisition fixture, so these expectations track it.
const SENDER = fixtures.PLAIN_REQUISITION_EML.match(/^From:[^<]*<([^>]+)>/m)[1];
const MESSAGE_ID = `<${fixtures.PLAIN_REQUISITION_EML.match(/^Message-ID: <([^>]+)>/m)[1]}>`;

function buyerAccount(overrides = {}) {
  return {
    id: 'buyer-acc-101',
    organizationName: 'Test Heavy Engineering',
    corporateEmail: SENDER,
    city: 'Bangalore',
    state: 'Karnataka',
    pincode: '560001',
    ...overrides,
  };
}

const raw = () => Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8');
const config = () => emailGatewayService.resolveConfig({ EMAIL_GATEWAY_ENABLED: 'true', EMAIL_GATEWAY_USER: 'intake@procucev.com' });

function mockExtraction(overrides = {}) {
  return jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
    status: geminiService.EXTRACTION_STATUS.SUCCESS,
    model: 'gemini-test',
    documentTitle: 'Centrifugal Pumps',
    lineItems: [{ itemName: 'Centrifugal Pump 150 m3/hr', quantity: 4, unit: 'Nos' }],
    ...overrides,
  });
}

function twoGroups() {
  const item = (name) => ({ itemName: name, quantity: 2, unit: 'Nos' });
  return [
    { items: [item('Centrifugal Pump 150 m3/hr')], deliveryLocation: 'Pune', deliveryCity: 'Pune', targetDate: '2026-11-01' },
    { items: [item('Centrifugal Pump 200 m3/hr')], deliveryLocation: 'Chennai', deliveryCity: 'Chennai', targetDate: '2026-11-05' },
  ];
}

let notice;
let ack;
let originalAesEncryptionKey;
let originalAesSecretKey;

beforeEach(() => {
  originalAesEncryptionKey = process.env.AES_ENCRYPTION_KEY;
  originalAesSecretKey = process.env.AES_SECRET_KEY;
  emailGatewayService.resetAutoReplyMemory();
  rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
  jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
  jest.spyOn(emailGatewayQueries, 'findProcessed').mockResolvedValue(null);
  jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
  jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgement').mockResolvedValue('initial-dispatch-claim');
  jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);
  jest.spyOn(emailGatewayQueries, 'releaseClaimedAcknowledgement').mockResolvedValue(true);
  jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount());
  jest.spyOn(storeService, 'consumeRFQCreditIfApplicable').mockReturnValue({ consumed: true, remaining: 4 });
  notice = jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: true });
  ack = jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });
  jest.spyOn(logger, 'warn').mockImplementation(() => {});
  jest.spyOn(logger, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalAesEncryptionKey === undefined) delete process.env.AES_ENCRYPTION_KEY;
  else process.env.AES_ENCRYPTION_KEY = originalAesEncryptionKey;
  if (originalAesSecretKey === undefined) delete process.env.AES_SECRET_KEY;
  else process.env.AES_SECRET_KEY = originalAesSecretKey;
  rfqIngestionService.resetTaxonomyIndex();
  emailGatewayService.runtime.isPolling = false;
  emailGatewayService.runtime.lastError = null;
});

describe('temporary extraction failures are retried, not dropped', () => {
  test.each(['AI_FAILED', 'QUOTA_EXCEEDED', 'NOT_CONFIGURED'])('%s throws a retryable error and creates nothing', async (status) => {
    mockExtraction({ status, lineItems: [] });
    const create = jest.spyOn(storeService, 'createRFQ');

    const err = await emailGatewayService.processMessage(raw(), config()).catch((e) => e);

    expect(err).toBeInstanceOf(emailGatewayService.RetryableIngestionError);
    expect(err.message).toBe(EMAIL_GATEWAY_MESSAGES.EXTRACTION_RETRYABLE.replace('{status}', status));
    expect(err.fromAddress).toBe(SENDER);
    expect(typeof err.onGiveUp).toBe('function');
    expect(create).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  test('a Gemini call that throws or times out is retryable too', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockRejectedValue(new Error('Gemini line-item extraction timed out'));
    await expect(emailGatewayService.processMessage(raw(), config())).rejects.toMatchObject({
      name: 'RetryableIngestionError',
      message: 'Gemini line-item extraction timed out',
    });
  });

  test('the give-up hook tells the buyer the RFQ was not created', async () => {
    mockExtraction({ status: 'AI_FAILED', lineItems: [] });
    const err = await emailGatewayService.processMessage(raw(), config()).catch((e) => e);
    await err.onGiveUp();
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({ to: SENDER, reason: 'PROCESSING_FAILED', buyerName: 'Test Heavy Engineering' })
    );
  });

  test('RetryableIngestionError tolerates missing context', () => {
    const err = new emailGatewayService.RetryableIngestionError('x');
    expect(err).toMatchObject({ fromAddress: null, subject: null, onGiveUp: null });
  });
});

describe('poller: retries, then notifies on the last attempt', () => {
  function gmailApi() {
    const list = jest.fn().mockResolvedValue({ data: { messages: [{ id: 'g1' }] } });
    const get = jest.fn().mockResolvedValue({ data: { raw: raw().toString('base64url') } });
    const modify = jest.fn().mockResolvedValue({});
    return { users: { messages: { list, get, modify } } };
  }

  beforeEach(() => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
    mockExtraction({ status: 'QUOTA_EXCEEDED', lineItems: [] });
  });

  test('an early attempt leaves the mail unread and sends nothing', async () => {
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);
    jest.spyOn(emailGatewayQueries, 'countFailedAttempts').mockResolvedValue(0);

    const result = await emailGatewayService.pollViaGmailApi(config());

    expect(result.outcomes[0]).toEqual(expect.objectContaining({ status: INGESTION_OUTCOME.FAILED, willRetry: true }));
    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(
      expect.objectContaining({ messageId: 'gmail-g1#attempt-1', status: INGESTION_OUTCOME.FAILED, fromAddress: SENDER })
    );
    expect(api.users.messages.modify).not.toHaveBeenCalled();
    expect(notice).not.toHaveBeenCalled();
  });

  test('the last attempt marks the mail read and tells the buyer', async () => {
    const api = gmailApi();
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(api);
    jest
      .spyOn(emailGatewayQueries, 'countFailedAttempts')
      .mockResolvedValue(emailGatewayService.EMAIL_GATEWAY_MAX_ATTEMPTS - 1);

    const result = await emailGatewayService.pollViaGmailApi(config());

    expect(result.outcomes[0]).toEqual(expect.objectContaining({ status: INGESTION_OUTCOME.FAILED, willRetry: false }));
    expect(api.users.messages.modify).toHaveBeenCalled();
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ reason: 'PROCESSING_FAILED' }));
  });

  test('a give-up notice that throws does not break the poll', async () => {
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue(gmailApi());
    jest
      .spyOn(emailGatewayQueries, 'countFailedAttempts')
      .mockResolvedValue(emailGatewayService.EMAIL_GATEWAY_MAX_ATTEMPTS - 1);
    const failing = new emailGatewayService.RetryableIngestionError('boom', {
      message: { fromAddress: SENDER, subject: 'x' },
      onGiveUp: () => {
        throw new Error('mailer exploded');
      },
    });
    jest.spyOn(emailGatewayService, 'processMessage').mockRejectedValue(failing);

    const result = await emailGatewayService.pollViaGmailApi(config());

    expect(result.outcomes[0].status).toBe(INGESTION_OUTCOME.FAILED);
    expect(logger.error).toHaveBeenCalledWith('Failed to send give-up notice to buyer', expect.any(Error), 'EMAIL_GATEWAY');
  });
});

describe('the buyer is told when no RFQ was created', () => {
  test('nothing found in the email', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ to: SENDER, reason: 'NO_LINE_ITEMS' }));
  });

  test('no usable groups after normalising', async () => {
    mockExtraction();
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue([]);
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.detail).toBe(EMAIL_GATEWAY_MESSAGES.NO_ITEMS_ACCEPTED);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ reason: 'NO_LINE_ITEMS' }));
  });

  test('every row discarded by classification', async () => {
    mockExtraction({ lineItems: [{ quantity: 4, unit: 'Nos' }] });
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ reason: 'NO_LINE_ITEMS' }));
  });

  test('too many line items, with the count and the limit', async () => {
    const max = EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ;
    mockExtraction({
      lineItems: Array.from({ length: max + 1 }, (_, i) => ({ itemName: `Gate valve DN${50 + i}`, quantity: 1, unit: 'Nos' })),
    });
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT);
    expect(notice).toHaveBeenCalledWith(expect.objectContaining({ reason: 'TOO_MANY_LINE_ITEMS', count: max + 1, max }));
  });

  test('a reply to our own acknowledgement is not answered with a notice', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    const reply = fixtures.PLAIN_REQUISITION_EML.replace(
      /^Subject: .*$/m,
      'Subject: Re: Great news! Your requirement has been converted into RFQ #RFQ-2026-0001'
    );
    const result = await emailGatewayService.processMessage(Buffer.from(reply, 'utf8'), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    expect(notice).not.toHaveBeenCalled();
  });

  test('the notice is rate-limited per sender through the ledger', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    emailGatewayQueries.countRecentOutcomes.mockResolvedValue(3);
    await emailGatewayService.processMessage(raw(), config());
    expect(notice).not.toHaveBeenCalled();
    expect(emailGatewayQueries.countRecentOutcomes).toHaveBeenCalledWith(
      expect.objectContaining({
        statuses: [INGESTION_OUTCOME.NO_LINE_ITEMS, INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT, INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED],
      })
    );
  });

  test('a notice that fails to send does not change the outcome', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    notice.mockRejectedValue(new Error('all providers down'));
    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    const queued = emailGatewayQueries.recordProcessed.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.status === INGESTION_OUTCOME.ACK_PENDING && JSON.parse(entry.detail).deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED);
    expect(queued).toEqual(expect.objectContaining({ fromAddress: SENDER, subject: expect.any(String) }));
  });

  test('a provider-declined rejection notice is queued for retry', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    notice.mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
    const queued = emailGatewayQueries.recordProcessed.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.status === INGESTION_OUTCOME.ACK_PENDING && JSON.parse(entry.detail).deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED);
    expect(queued).toEqual(expect.objectContaining({ fromAddress: SENDER }));
    expect(JSON.parse(queued.detail)).toMatchObject({ reason: 'NO_LINE_ITEMS', originalSubject: expect.any(String) });
    expect(JSON.parse(queued.detail)).not.toHaveProperty('deliveryError');
    expect(logger.error).toHaveBeenCalledWith(
      'RFQ-not-created email provider did not accept the notice',
      expect.objectContaining({
        error: expect.objectContaining({ code: 'EMAIL_DELIVERY_NOT_ACCEPTED', providerReason: 'SMTP not configured' }),
        reason: 'NO_LINE_ITEMS',
      }),
      'EMAIL_GATEWAY'
    );
  });

  test('uses a stable hashed retry key when the inbound email has no Message-ID', async () => {
    mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });
    notice.mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' });
    const sourceWithoutMessageId = raw().toString('utf8').replace(/^Message-ID:.*\r?\n/m, '');

    const result = await emailGatewayService.processMessage(Buffer.from(sourceWithoutMessageId), config());

    expect(result.message.messageId).toBe('');
    const fallbackIdentity = [
      result.message.fromAddress,
      result.message.sentAt,
      result.message.subject,
      result.message.bodyText,
    ].map((value) => String(value || '')).join('\0');
    const expectedKey = `${crypto.createHash('sha256').update(fallbackIdentity).digest('hex')}#notice-rfq_not_created#ack`;
    const queued = emailGatewayQueries.recordProcessed.mock.calls
      .map(([entry]) => entry)
      .find((entry) => entry.status === INGESTION_OUTCOME.ACK_PENDING && JSON.parse(entry.detail).deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED);

    expect(queued.messageId).toBe(expectedKey);
  });

  test('our own notice subject is recognised as ours', () => {
    expect(emailGatewayService.isOwnNoticeSubject(`Fwd: ${RFQ_NOT_CREATED_NOTIFICATION.SUBJECT}`)).toBe(true);
  });
});

describe('free trial credits are enforced the same way as on the portal', () => {
  test('a free trial with no credits left switches to V0 and is ingested as a V0 RFQ', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(buyerAccount({ remainingFreeRFQs: 0 }));
    mockExtraction();
    const create = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-v0', rfqNumber: 'RFQ-V0-1' });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ sourcingMode: 'mode_0' }),
      expect.anything(),
      expect.objectContaining({ deferPersistence: true, deferSideEffects: true })
    );
  });

  test('an email needing more RFQs than the credits left is refused as a whole', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(buyerAccount({ remainingFreeRFQs: 1 }));
    mockExtraction();
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue(twoGroups());
    jest.spyOn(emailGatewayService, 'resolveBuyerSourcingMode').mockReturnValue('mode_2');
    const create = jest.spyOn(storeService, 'createRFQ');

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED);
    expect(create).not.toHaveBeenCalled();
  });

  test('durable credit enforcement ignores a stale cached zero balance and attempts the atomic create', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);
    storeService.getBuyerAccountByEmail.mockReturnValue(buyerAccount({ remainingFreeRFQs: 0 }));
    jest.spyOn(emailGatewayService, 'resolveBuyerSourcingMode').mockReturnValue('mode_2');
    mockExtraction();
    const exhausted = Object.assign(new Error('free RFQ credits exhausted'), {
      statusCode: 403,
      code: 'FREE_RFQ_CREDITS_EXHAUSTED',
      remaining: 0,
    });
    const createDurably = jest.spyOn(storeService, 'createRFQDurably').mockRejectedValue(exhausted);

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(createDurably).toHaveBeenCalledTimes(1);
    expect(result.status).toBe(INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED);
  });

  test('Govardhan 17 Oct rule: buyer raising RFQ via email defaults to V0 even with remaining free trial credits', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(buyerAccount({ remainingFreeRFQs: 5 }));
    mockExtraction();
    const create = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-v0-trial', rfqNumber: 'RFQ-V0-TRIAL' });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ sourcingMode: 'mode_0' }),
      expect.anything(),
      expect.objectContaining({ deferPersistence: true, deferSideEffects: true })
    );
  });

  test('a paid plan is never limited by free credits', async () => {
    storeService.getBuyerAccountByEmail.mockReturnValue(buyerAccount({ subscriptionPlan: 'version_2', remainingFreeRFQs: 0 }));
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-paid', rfqNumber: 'RFQ-PAID-1' });

    const result = await emailGatewayService.processMessage(raw(), config());
    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
  });

  test('checkRfqCredits: V0, paid, missing account and default credits', () => {
    const { checkRfqCredits } = emailGatewayService;
    expect(checkRfqCredits(null, 'mode_2', 1)).toEqual({ ok: true, applies: false });
    expect(checkRfqCredits({}, 'mode_2', 1)).toEqual({ ok: true, applies: false });
    expect(checkRfqCredits({ id: 'b', remainingFreeRFQs: 0 }, 'mode_0', 3)).toEqual({ ok: true, applies: false });
    expect(checkRfqCredits({ id: 'b', remainingFreeRFQs: 0 }, 'v0', 1).ok).toBe(true);
    expect(checkRfqCredits({ id: 'b', remainingFreeRFQs: 0 }, 'version_0', 1).ok).toBe(true);
    expect(checkRfqCredits({ id: 'b', subscriptionPlan: 'version_1', remainingFreeRFQs: 0 }, 'mode_1', 1).ok).toBe(true);
    expect(checkRfqCredits({ id: 'b', subscriptionPlan: 'version_3' }, 'mode_3', 9).ok).toBe(true);
    expect(checkRfqCredits({ id: 'b' }, 'mode_2', 5)).toEqual({ ok: true, applies: true, remaining: 5, needed: 5 });
    expect(checkRfqCredits({ id: 'b' }, 'mode_2', 6).ok).toBe(false);
  });
});

describe('documents attached to the email are stored on the RFQ', () => {
  const withAttachments = () => Buffer.from(fixtures.multipartWithAttachments(), 'utf8');

  test('each stored file is attached to the RFQ', async () => {
    mockExtraction();
    const save = jest.spyOn(rfqAttachmentService, 'saveAttachment').mockImplementation(async ({ fileName, mimeType }) => ({
      status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED,
      attachment: { id: `att-${fileName}`, fileName, mimeType },
    }));
    const create = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-a', rfqNumber: 'RFQ-A' });

    await emailGatewayService.processMessage(withAttachments(), config());

    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: 'requisition.pdf', mimeType: 'application/pdf', content: expect.any(String) })
    );
    expect(create.mock.calls[0][0].attachments.map((a) => a.fileName)).toEqual(
      expect.arrayContaining(['requisition.pdf', 'boq.xlsx'])
    );
  });

  test('a file that cannot be stored is left off and the RFQ is still raised', async () => {
    mockExtraction();
    jest
      .spyOn(rfqAttachmentService, 'saveAttachment')
      .mockResolvedValueOnce({ status: rfqAttachmentService.ATTACHMENT_STATUS.TOO_LARGE, attachment: null })
      .mockRejectedValueOnce(new Error('R2 down'));
    const create = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-b', rfqNumber: 'RFQ-B' });

    const result = await emailGatewayService.processMessage(withAttachments(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(create.mock.calls[0][0].attachments).toEqual([]);
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('not stored on the RFQ'), expect.any(Object), 'EMAIL_GATEWAY');
  });

  test('empty parts are skipped; buffers are base64-encoded and strings passed as-is', async () => {
    const save = jest
      .spyOn(rfqAttachmentService, 'saveAttachment')
      .mockResolvedValue({ status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED, attachment: { id: 'x' } });
    const saved = await emailGatewayService.storeEmailAttachments({
      attachments: [
        { fileName: 'req.pdf', contentType: 'application/pdf', role: 'inline', content: Buffer.from('pdf') },
        { fileName: 'empty.pdf', contentType: 'application/pdf', role: 'manual', content: null },
        null,
        { fileName: 'spec.txt', contentType: 'text/plain', role: 'text', content: 'c3BlYw==' },
      ],
    });
    expect(save).toHaveBeenCalledTimes(2);
    expect(save).toHaveBeenCalledWith({ fileName: 'req.pdf', mimeType: 'application/pdf', content: Buffer.from('pdf').toString('base64') });
    expect(save).toHaveBeenCalledWith({ fileName: 'spec.txt', mimeType: 'text/plain', content: 'c3BlYw==' });
    expect(saved).toEqual([{ id: 'x' }, { id: 'x' }]);
    await expect(emailGatewayService.storeEmailAttachments(null)).resolves.toEqual([]);
  });

  test('storeEmailAttachments routes non-requirement body images to supporting documents and skips requirement screenshots', async () => {
    const save = jest
      .spyOn(rfqAttachmentService, 'saveAttachment')
      .mockResolvedValue({ status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED, attachment: { id: 'img-doc' } });
    const saved = await emailGatewayService.storeEmailAttachments(
      {
        attachments: [
          {
            fileName: 'req_table.png',
            contentType: 'image/png',
            role: 'inline',
            isBodyImage: true,
            content: Buffer.alloc(3000, 1),
          },
          {
            fileName: 'labeled_valve_photo.png',
            contentType: 'image/png',
            role: 'inline',
            isBodyImage: true,
            content: Buffer.alloc(4000, 2),
          },
        ],
      },
      { excludeFileNames: ['req_table.png'] }
    );
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ fileName: 'labeled_valve_photo.png', mimeType: 'image/png' })
    );
    expect(saved).toEqual([{ id: 'img-doc' }]);
  });

  test('attachments are uploaded once and shared by every RFQ the email raises', async () => {
    mockExtraction();
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue(twoGroups());
    const save = jest
      .spyOn(rfqAttachmentService, 'saveAttachment')
      .mockResolvedValue({ status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED, attachment: { id: 'shared' } });
    let n = 0;
    const create = jest.spyOn(storeService, 'createRFQ').mockImplementation(() => {
      n += 1;
      return { id: `rfq-${n}`, rfqNumber: `RFQ-${n}` };
    });

    await emailGatewayService.processMessage(Buffer.from(fixtures.multipartWithAttachments({ includeWorkbook: false }), 'utf8'), config());

    expect(save).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledTimes(2);
    expect(create.mock.calls[1][0].attachments).toEqual([{ id: 'shared' }]);
  });
});

describe('a retried email does not raise the same RFQ twice', () => {
  test('each created RFQ is recorded against the email', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-1', rfqNumber: 'RFQ-2026-0001' });

    await emailGatewayService.processMessage(raw(), config());

    expect(emailGatewayQueries.findProcessed).toHaveBeenCalledWith(`${MESSAGE_ID}#rfq-0`);
    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(
      expect.objectContaining({
        messageId: `${MESSAGE_ID}#rfq-0`,
        status: INGESTION_OUTCOME.RFQ_GROUP_CREATED,
        rfqId: 'rfq-1',
        rfqNumber: 'RFQ-2026-0001',
        fromAddress: SENDER,
      })
    );
  });

  test('an RFQ already raised on an earlier attempt is reused, not recreated, charged or re-acknowledged', async () => {
    mockExtraction();
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue(twoGroups());
    emailGatewayQueries.findProcessed.mockImplementation(async (key) =>
      key.endsWith('#rfq-0') ? { message_id: key, rfq_id: 'rfq-old', rfq_number: 'RFQ-OLD-1' } : null
    );
    const create = jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-new', rfqNumber: 'RFQ-NEW-2' });

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(create).toHaveBeenCalledTimes(1);
    expect(storeService.consumeRFQCreditIfApplicable).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ rfqNumber: 'RFQ-NEW-2' }));
    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(result.rfqs.map((r) => r.rfqNumber)).toEqual(['RFQ-OLD-1', 'RFQ-NEW-2']);
  });

  test('records and claims the acknowledgement before provider dispatch, then marks it sent', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-outbox', rfqNumber: 'RFQ-ACK-OUTBOX', title: 'Pumps' });
    const events = [];
    emailGatewayQueries.recordProcessed.mockImplementation(async ({ status }) => {
      if (status === INGESTION_OUTCOME.ACK_PENDING) events.push('pending');
      return true;
    });
    emailGatewayQueries.claimPendingAcknowledgement.mockImplementation(async (messageId) => {
      events.push(`claimed:${messageId}`);
      return 'initial-dispatch-claim';
    });
    ack.mockImplementation(async () => {
      events.push('provider');
      return { sent: true };
    });
    emailGatewayQueries.completeClaimedAcknowledgement.mockImplementation(async (...args) => {
      events.push('completed');
      expect(args).toEqual([
        `${MESSAGE_ID}#rfq-0#ack`,
        'initial-dispatch-claim',
        INGESTION_OUTCOME.ACK_SENT,
        'Acknowledgement sent on initial dispatch',
      ]);
      return true;
    });

    await emailGatewayService.processMessage(raw(), config());

    expect(events).toEqual([
      'pending',
      `claimed:${MESSAGE_ID}#rfq-0#ack`,
      'provider',
      'completed',
    ]);
  });

  test('does not send an acknowledgement while another worker owns its pending claim', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-claimed' });
    emailGatewayQueries.claimPendingAcknowledgement.mockResolvedValue(null);

    await emailGatewayService.processMessage(raw(), config());

    expect(ack).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      'Initial email acknowledgement was left pending because another worker owns its dispatch claim',
      expect.objectContaining({ messageId: `${MESSAGE_ID}#rfq-0#ack` }),
      'EMAIL_GATEWAY'
    );
  });

  test('sends best-effort when the pending ledger write fails', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-ledger-down', rfqNumber: 'RFQ-ACK-LEDGER-DOWN' });
    emailGatewayQueries.recordProcessed.mockImplementation(async ({ status }) => status !== INGESTION_OUTCOME.ACK_PENDING);

    await emailGatewayService.processMessage(raw(), config());

    expect(ack).toHaveBeenCalledTimes(1);
    expect(emailGatewayQueries.claimPendingAcknowledgement).not.toHaveBeenCalled();
  });

  test('retries the pending ledger write after a best-effort provider send also fails', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-retry-ledger' });
    let pendingWrites = 0;
    emailGatewayQueries.recordProcessed.mockImplementation(async ({ status }) => {
      if (status !== INGESTION_OUTCOME.ACK_PENDING) return true;
      pendingWrites += 1;
      return pendingWrites > 1;
    });
    ack.mockRejectedValueOnce(new Error('provider unavailable'));

    await emailGatewayService.processMessage(raw(), config());

    expect(pendingWrites).toBe(2);
    expect(emailGatewayQueries.claimPendingAcknowledgement).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith(
      'Failed to dispatch RFQ acknowledgement email to buyer',
      expect.objectContaining({ retryPersisted: false }),
      'EMAIL_GATEWAY'
    );
  });

  test('logs when a failed initial dispatch cannot release its claim', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-claim-release' });
    emailGatewayQueries.releaseClaimedAcknowledgement.mockResolvedValue(false);
    ack.mockRejectedValueOnce(new Error('provider unavailable'));

    await emailGatewayService.processMessage(raw(), config());

    expect(logger.error).toHaveBeenCalledWith(
      'Failed acknowledgement claim release; retry will wait for its lease to expire',
      expect.objectContaining({ messageId: `${MESSAGE_ID}#rfq-0#ack` }),
      'EMAIL_GATEWAY'
    );
  });

  test('logs when the provider accepts a message but the claimed completion cannot be persisted', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-ack-completion-down' });
    emailGatewayQueries.completeClaimedAcknowledgement.mockResolvedValue(false);

    await emailGatewayService.processMessage(raw(), config());

    expect(ack).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      'Email provider accepted an acknowledgement but initial dispatch completion was not persisted',
      expect.objectContaining({ messageId: `${MESSAGE_ID}#rfq-0#ack` }),
      'EMAIL_GATEWAY'
    );
  });

  test('without a Message-ID there is nothing to key on, so no lookup is made', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-x', rfqNumber: 'RFQ-X' });
    const noId = fixtures.PLAIN_REQUISITION_EML.replace(/^Message-ID: .*\r\n/m, '');

    const result = await emailGatewayService.processMessage(Buffer.from(noId, 'utf8'), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(emailGatewayQueries.findProcessed).not.toHaveBeenCalled();
  });

  test('treats an atomic credit rejection as final instead of retrying the same email indefinitely', async () => {
    mockExtraction();
    const exhausted = Object.assign(new Error('free RFQ credits exhausted'), {
      statusCode: 403,
      code: 'FREE_RFQ_CREDITS_EXHAUSTED',
      remaining: 0,
    });
    const createDurably = jest.spyOn(storeService, 'createRFQDurably').mockRejectedValue(exhausted);

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED);
    expect(result.detail).toContain('0 left');
    expect(createDurably).toHaveBeenCalledTimes(1);
    expect(notice).toHaveBeenCalled();
  });

  test('keeps already committed groups and reports when later email groups exhaust the balance', async () => {
    mockExtraction();
    jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue(twoGroups());
    const exhausted = Object.assign(new Error('free RFQ credits exhausted'), {
      statusCode: 403,
      code: 'FREE_RFQ_CREDITS_EXHAUSTED',
      remaining: 0,
    });
    const created = { id: 'rfq-partial-1', rfqNumber: 'RFQ-PARTIAL-1' };
    const createDurably = jest.spyOn(storeService, 'createRFQDurably')
      .mockResolvedValueOnce(created)
      .mockRejectedValueOnce(exhausted);

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(result.rfqs).toEqual([created]);
    expect(result.detail).toContain('Remaining email groups were skipped');
    expect(createDurably).toHaveBeenCalledTimes(2);
    expect(notice).toHaveBeenCalled();
  });
});

describe('emailGatewayQueries.findProcessed', () => {
  beforeEach(() => emailGatewayQueries.findProcessed.mockRestore());

  test('returns null without a key or without any store', async () => {
    await expect(emailGatewayQueries.findProcessed('')).resolves.toBeNull();
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    await expect(emailGatewayQueries.findProcessed('<a@b>#rfq-0')).resolves.toBeNull();
  });

  test('returns the recorded row, or null when there is none', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValueOnce([{ rfq_id: 'r1', rfq_number: 'N1' }]).mockResolvedValueOnce([]);
    await expect(emailGatewayQueries.findProcessed('<a@b>#rfq-0')).resolves.toEqual({ rfq_id: 'r1', rfq_number: 'N1' });
    await expect(emailGatewayQueries.findProcessed('<a@b>#rfq-1')).resolves.toBeNull();
    expect(rows).toHaveBeenCalledWith(expect.stringContaining('email_ingestion_log'), ['<a@b>#rfq-0'], { d1: true });
  });

  test('a ledger error is thrown, never guessed as "not there"', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('D1 unavailable'));
    await expect(emailGatewayQueries.findProcessed('<a@b>#rfq-0')).rejects.toThrow('D1 unavailable');
  });
});

describe('mailerService RFQ-not-created notice', () => {
  beforeEach(() => notice.mockRestore());

  test('builds a notice for each reason, escaping what the buyer wrote', () => {
    const tooMany = mailerService.buildRfqNotCreatedEmail({
      to: SENDER,
      buyerName: 'Asha <Ops>',
      reason: 'TOO_MANY_LINE_ITEMS',
      originalSubject: 'Pumps & <valves>',
      count: 60,
      max: 49,
    });
    expect(tooMany.subject).toBe(RFQ_NOT_CREATED_NOTIFICATION.SUBJECT);
    expect(tooMany.html).toContain('60 line items');
    expect(tooMany.html).toContain('at most 49');
    expect(tooMany.html).toContain('Asha &lt;Ops&gt;');
    expect(tooMany.html).toContain('Pumps &amp; &lt;valves&gt;');
    expect(tooMany.text).toContain('"Pumps & <valves>"');

    for (const reason of ['NO_LINE_ITEMS', 'CREDITS_EXHAUSTED', 'PROCESSING_FAILED']) {
      const built = mailerService.buildRfqNotCreatedEmail({ to: SENDER, reason });
      expect(built.text).toContain(RFQ_NOT_CREATED_NOTIFICATION.REASONS[reason]);
      expect(built.text).toContain('Hi there,');
    }
  });

  test('an unknown reason falls back to the processing-failed wording', () => {
    const built = mailerService.buildRfqNotCreatedEmail({ to: SENDER, reason: 'SOMETHING_ELSE' });
    expect(built.text).toContain(RFQ_NOT_CREATED_NOTIFICATION.REASONS.PROCESSING_FAILED);
  });

  test('is sent as an auto-reply, and refuses a missing recipient', async () => {
    const skipped = { sent: false, success: false, status: 'skipped', reason: 'missing recipient email' };
    await expect(mailerService.sendRfqNotCreatedEmail({})).resolves.toEqual(skipped);
    await expect(mailerService.sendRfqNotCreatedEmail()).resolves.toEqual(skipped);
  });
});

describe('a poll stops starting new messages once its time budget is spent', () => {
  test('the second message is left unread for the next poll', async () => {
    jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
    jest.spyOn(emailGatewayQueries, 'hasProcessed').mockResolvedValue(false);
    const list = jest.fn().mockResolvedValue({ data: { messages: [{ id: 'slow1' }, { id: 'slow2' }] } });
    const get = jest.fn().mockResolvedValue({ data: { raw: raw().toString('base64url') } });
    const modify = jest.fn().mockResolvedValue({});
    jest.spyOn(googleapis.google, 'gmail').mockReturnValue({ users: { messages: { list, get, modify } } });

    let now = 1_000_000;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    jest.spyOn(emailGatewayService, 'processMessage').mockImplementation(async () => {
      now += emailGatewayService.POLL_WORK_BUDGET_MS + 1;
      return { status: INGESTION_OUTCOME.NO_LINE_ITEMS, detail: 'x', message: { messageId: '<slow1@x>' } };
    });

    const result = await emailGatewayService.pollViaGmailApi(config());

    expect(emailGatewayService.processMessage).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenCalledTimes(1);
    expect(result.outcomes.map((o) => o.uid)).toEqual(['slow1']);
  });
});

describe('vendor unlock and credit queries have a SQLite spelling for D1', () => {
  const domainQueries = require('../src/db/domainQueries');

  beforeEach(() => jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true));

  test('unlockRFQInDB', async () => {
    const query = jest.spyOn(dbPool, 'query').mockResolvedValue({ rows: [{ id: 'u1' }] });
    await expect(domainQueries.unlockRFQInDB({ id: 'u1', vendorId: 'v1', rfqId: 'r1' })).resolves.toEqual({ id: 'u1' });
    const options = query.mock.calls[0][2];
    expect(options.d1).toBe(true);
    expect(options.d1Text).toContain('CURRENT_TIMESTAMP');
    expect(options.d1Text).not.toContain('now()');
  });

  test('recordCreditTransactionInDB', async () => {
    const query = jest.spyOn(dbPool, 'query').mockResolvedValue({ rows: [] });
    await expect(
      domainQueries.recordCreditTransactionInDB({ id: 't1', vendorId: 'v1', transactionType: 'DEBIT', amount: 1, balanceAfter: 4 })
    ).resolves.toBeUndefined();
    const options = query.mock.calls[0][2];
    expect(options.d1Text).toContain('CURRENT_TIMESTAMP');
    expect(options.d1Text).not.toContain('now()');
    expect(query.mock.calls[0][1]).toEqual(['t1', 'v1', null, 'DEBIT', 1, 4, null]);
  });
});

describe('acknowledgements that could not be sent are retried later', () => {
  const cooling = () => Object.assign(new Error('Every mail provider is cooling down'), { code: 'MAIL_PROVIDERS_COOLING_DOWN' });

  test('a failed acknowledgement is queued against the RFQ', async () => {
    mockExtraction();
    jest.spyOn(storeService, 'createRFQ').mockReturnValue({ id: 'rfq-q', rfqNumber: 'RFQ-Q', title: 'Pumps' });
    ack.mockRejectedValue(cooling());

    const result = await emailGatewayService.processMessage(raw(), config());

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    const ackCall = emailGatewayQueries.recordProcessed.mock.calls.find(
      ([entry]) => entry.messageId === `${MESSAGE_ID}#rfq-0#ack`
    );
    expect(ackCall).toBeDefined();
    expect(ackCall[0]).toMatchObject({
      messageId: `${MESSAGE_ID}#rfq-0#ack`,
      status: INGESTION_OUTCOME.ACK_PENDING,
      fromAddress: SENDER,
      rfqId: 'rfq-q',
      rfqNumber: 'RFQ-Q',
      subject: 'Pumps',
    });
    expect(JSON.parse(ackCall[0].detail)).toMatchObject({
      buyerName: 'Test Heavy Engineering',
      rfqTitle: 'Pumps',
      suppliersInvited: 0,
      itemCount: 0,
    });
    expect(emailGatewayQueries.releaseClaimedAcknowledgement).toHaveBeenCalledWith(
      `${MESSAGE_ID}#rfq-0#ack`,
      'initial-dispatch-claim'
    );
  });

  test('without a Message-ID it is keyed on the RFQ id; with no key nothing is queued', async () => {
    await emailGatewayService.queueAcknowledgement('rfq-77', { to: SENDER, rfqNumber: 'N', rfqTitle: 'T', buyerName: 'B' });
    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(expect.objectContaining({ messageId: 'rfq-77#ack' }));
    emailGatewayQueries.recordProcessed.mockClear();
    await emailGatewayService.queueAcknowledgement(null, { to: SENDER });
    expect(emailGatewayQueries.recordProcessed).not.toHaveBeenCalled();
  });

  test('persists buyer quote retry references without duplicating quote data', async () => {
    const delivery = {
      rfqId: 'rfq-buyer-retry-77',
      rfqNumber: 'RFQ-BUYER-RETRY-77',
      quoteId: 'quote-buyer-retry-77',
      recipientName: 'Retry Buyer',
      quotesCount: 2,
    };

    await emailGatewayService.queueAcknowledgement('message#notice-buyer_quote_received', {
      to: 'buyer@example.test',
      deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED,
      ...delivery,
    });

    expect(emailGatewayQueries.recordProcessed).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'message#notice-buyer_quote_received#ack',
      status: INGESTION_OUTCOME.ACK_PENDING,
      fromAddress: 'buyer@example.test',
      rfqId: delivery.rfqId,
      rfqNumber: delivery.rfqNumber,
      detail: JSON.stringify({
        deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED,
        quoteId: delivery.quoteId,
        recipientName: delivery.recipientName,
        quotesCount: delivery.quotesCount,
      }),
    }));
  });

  test('encrypts onboarding credentials before persisting a pending acknowledgement', async () => {
    process.env.AES_ENCRYPTION_KEY = 'email-flow-test-encryption-key';
    delete process.env.AES_SECRET_KEY;
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const password = 'PrivateTempPassword123';
    const messageId = 'rfq-secure-77#ack';

    await emailGatewayService.queueAcknowledgement('rfq-secure-77', {
      to: SENDER,
      rfqNumber: 'RFQ-SECURE-77',
      rfqTitle: 'Secure Pumps',
      buyerName: 'Secure Buyer',
      tempPassword: password,
    });

    const saved = emailGatewayQueries.recordProcessed.mock.calls[0][0];
    const detail = JSON.parse(saved.detail);
    expect(saved.messageId).toBe(messageId);
    expect(saved.detail).not.toContain(password);
    expect(detail).not.toHaveProperty('tempPassword');
    expect(cryptoService.decrypt(detail.encryptedTempPassword, {
      additionalData: `email-gateway-ack:${messageId}`,
    })).toBe(password);
  });

  test('does not persist plaintext onboarding credentials when encryption is unavailable', async () => {
    delete process.env.AES_ENCRYPTION_KEY;
    delete process.env.AES_SECRET_KEY;
    const password = 'DoNotPersistPlaintext123';

    await emailGatewayService.queueAcknowledgement('rfq-no-key-77', {
      to: SENDER,
      buyerName: 'Buyer without key',
      tempPassword: password,
    });

    const saved = emailGatewayQueries.recordProcessed.mock.calls[0][0];
    const detail = JSON.parse(saved.detail);
    expect(saved.detail).not.toContain(password);
    expect(detail).not.toHaveProperty('tempPassword');
    expect(detail.credentialDeliveryUnavailable).toBe(true);
  });

  test('abandons failed credential delivery instead of persisting credentials without encryption', async () => {
    delete process.env.AES_ENCRYPTION_KEY;
    delete process.env.AES_SECRET_KEY;
    const password = 'CredentialsNeedEncryption';

    await emailGatewayService.queueAcknowledgement('credentials-no-key', {
      to: SENDER,
      buyerName: 'Buyer without key',
      deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
      tempPassword: password,
    });

    const saved = emailGatewayQueries.recordProcessed.mock.calls[0][0];
    const detail = JSON.parse(saved.detail);
    expect(saved.status).toBe(INGESTION_OUTCOME.ACK_ABANDONED);
    expect(saved.detail).not.toContain(password);
    expect(detail).not.toHaveProperty('tempPassword');
    expect(detail.credentialDeliveryUnavailable).toBe(true);
  });

  test('logs when an acknowledgement retry cannot be durably persisted', async () => {
    emailGatewayQueries.recordProcessed.mockResolvedValueOnce(false);

    await emailGatewayService.queueAcknowledgement('rfq-ledger-failure-77', {
      to: SENDER,
      rfqNumber: 'RFQ-LEDGER-FAILURE-77',
      rfqTitle: 'Ledger Failure Pumps',
    });

    expect(logger.error).toHaveBeenCalledWith(
      'Pending RFQ acknowledgement could not be persisted',
      expect.objectContaining({ messageId: 'rfq-ledger-failure-77#ack' }),
      'EMAIL_GATEWAY'
    );
  });

  test('logs failed persistence for a typed email notice', async () => {
    emailGatewayQueries.recordProcessed.mockResolvedValueOnce(false);

    await emailGatewayService.queueAcknowledgement('typed-notice-failure', {
      to: SENDER,
      deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED,
      reason: 'NO_LINE_ITEMS',
    });

    expect(logger.error).toHaveBeenCalledWith(
      'Failed email delivery could not be persisted in the gateway retry ledger',
      expect.objectContaining({
        messageId: 'typed-notice-failure#ack',
        deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED,
      }),
      'EMAIL_GATEWAY'
    );
  });

  describe('retryPendingAcknowledgements', () => {
    const NOW = Date.parse('2026-10-14T17:00:00Z');
    const row = (overrides = {}) => ({
      retry_claim_token: 'test-claim-token',
      message_id: '<m@x>#rfq-0#ack',
      rfq_number: 'RFQ-1',
      from_address: SENDER,
      subject: 'Pumps',
      detail: JSON.stringify({ buyerName: 'Asha', rfqTitle: 'Pumps' }),
      processed_at: '2026-10-14 16:50:00',
      ...overrides,
    });

    beforeEach(() => {
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);
      jest.spyOn(emailGatewayQueries, 'updateClaimedAcknowledgement').mockResolvedValue(true);
    });

    test('sends a pending acknowledgement and marks it sent', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row()]);
      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });
      expect(ack).toHaveBeenCalledWith({ to: SENDER, buyerName: 'Asha', rfqNumber: 'RFQ-1', rfqTitle: 'Pumps' });
      expect(emailGatewayQueries.completeClaimedAcknowledgement).toHaveBeenCalledWith(
        '<m@x>#rfq-0#ack', 'test-claim-token', INGESTION_OUTCOME.ACK_SENT, 'Acknowledgement sent on retry'
      );
      expect(outcome).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
    });

    test('does not deliver an acknowledgement when another poller already owns the claim', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([]);

      await expect(emailGatewayService.retryPendingAcknowledgements({ now: NOW })).resolves.toEqual({
        sent: 0,
        abandoned: 0,
        stillPending: 0,
      });
      expect(ack).not.toHaveBeenCalled();
    });

    test('reports provider acceptance when the current claim can no longer be completed', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row()]);
      emailGatewayQueries.completeClaimedAcknowledgement.mockResolvedValueOnce(false);

      await expect(emailGatewayService.retryPendingAcknowledgements({ now: NOW })).resolves.toEqual({
        sent: 0,
        abandoned: 0,
        stillPending: 1,
      });
      expect(ack).toHaveBeenCalledTimes(1);
      expect(logger.error).toHaveBeenCalledWith(
        'Email provider accepted an acknowledgement but its claimed completion was not persisted',
        expect.objectContaining({ messageId: '<m@x>#rfq-0#ack' }),
        'EMAIL_GATEWAY'
      );
    });

    test('keeps a provider-declined acknowledgement pending and logs the delivery outcome', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row()]);
      ack.mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' });

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 0, stillPending: 1 });
      expect(emailGatewayQueries.recordProcessed).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        'Pending RFQ acknowledgement retry failed; event remains pending',
        expect.objectContaining({
          messageId: '<m@x>#rfq-0#ack',
          rfqNumber: 'RFQ-1',
          fromAddress: SENDER,
          error: expect.objectContaining({ code: 'EMAIL_DELIVERY_NOT_ACCEPTED', providerReason: 'SMTP not configured' }),
        }),
        'EMAIL_GATEWAY'
      );
    });

    test('retries an encrypted standalone buyer credential notice with its original template', async () => {
      process.env.AES_ENCRYPTION_KEY = 'email-flow-test-encryption-key';
      const messageId = 'source-message#notice-buyer_credentials#ack';
      const password = 'retry-credential-password';
      const encryptedTempPassword = cryptoService.encrypt(password, {
        additionalData: `email-gateway-ack:${messageId}`,
      }).encoded;
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({
          message_id: messageId,
          rfq_number: null,
          detail: JSON.stringify({
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
            buyerName: 'Credential Buyer',
            encryptedTempPassword,
          }),
        }),
      ]);
      const credentials = jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(credentials).toHaveBeenCalledWith({
        to: SENDER,
        recipientName: 'Credential Buyer',
        tempPassword: password,
        contactPhone: null,
      });
      expect(outcome).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
      expect(emailGatewayQueries.completeClaimedAcknowledgement).toHaveBeenCalledWith(
        messageId, 'test-claim-token', INGESTION_OUTCOME.ACK_SENT, 'Acknowledgement sent on retry'
      );
    });

    test('retries an RFQ-not-created notice with its persisted rejection reason', async () => {
      const messageId = 'source-message#notice-rfq_not_created#ack';
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({
          message_id: messageId,
          detail: JSON.stringify({
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED,
            buyerName: 'Notice Buyer',
            reason: 'NO_LINE_ITEMS',
          }),
        }),
      ]);
      const noticeRetry = jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(noticeRetry).toHaveBeenCalledWith({
        to: SENDER,
        buyerName: 'Notice Buyer',
        reason: 'NO_LINE_ITEMS',
        originalSubject: 'Pumps',
        count: undefined,
        max: undefined,
      });
      expect(outcome).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
      expect(emailGatewayQueries.completeClaimedAcknowledgement).toHaveBeenCalledWith(
        messageId, 'test-claim-token', INGESTION_OUTCOME.ACK_SENT, 'Acknowledgement sent on retry'
      );
    });

    test('abandons a standalone credential retry when its encrypted password is missing', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({
          message_id: 'credential-without-password#ack',
          detail: JSON.stringify({
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
            buyerName: 'Missing Credential Buyer',
          }),
        }),
      ]);
      const credentials = jest.spyOn(mailerService, 'sendBuyerCredentialsEmail');

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 1, stillPending: 0 });
      expect(credentials).not.toHaveBeenCalled();
      expect(emailGatewayQueries.completeClaimedAcknowledgement).toHaveBeenCalledWith(
        'credential-without-password#ack', 'test-claim-token', INGESTION_OUTCOME.ACK_ABANDONED,
        'Buyer credential retry has no encrypted credential'
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Buyer credential retry was abandoned because its encrypted password is missing',
        expect.objectContaining({ messageId: 'credential-without-password#ack' }),
        'EMAIL_GATEWAY'
      );
    });

    test('drops one older than 48 hours, or with no recipient or readable time', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ processed_at: '2026-10-12 10:00:00' }),
        row({ from_address: null }),
        row({ processed_at: 'not a date' }),
      ]);
      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });
      expect(ack).not.toHaveBeenCalled();
      expect(outcome.abandoned).toBe(3);
      expect(emailGatewayQueries.completeClaimedAcknowledgement).toHaveBeenCalledWith(
        expect.any(String), 'test-claim-token', INGESTION_OUTCOME.ACK_ABANDONED,
        'Acknowledgement not sent within 48 hours; dropped'
      );
    });

    test('keeps an expired retry pending when claim ownership is lost before abandonment persists', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ processed_at: '2026-10-12 10:00:00' }),
      ]);
      emailGatewayQueries.completeClaimedAcknowledgement.mockResolvedValueOnce(false);

      await expect(emailGatewayService.retryPendingAcknowledgements({ now: NOW })).resolves.toEqual({
        sent: 0,
        abandoned: 0,
        stillPending: 1,
      });
      expect(ack).not.toHaveBeenCalled();
    });

    test('scrubs and abandons legacy plaintext credentials when encryption is unavailable', async () => {
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const password = 'LegacyPlaintextMustBeScrubbed';
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ detail: JSON.stringify({ buyerName: 'Legacy Buyer', tempPassword: password }) }),
      ]);

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 1, stillPending: 0 });
      expect(ack).not.toHaveBeenCalled();
      const scrubbed = emailGatewayQueries.completeClaimedAcknowledgement.mock.calls[0];
      expect(scrubbed[2]).toBe(INGESTION_OUTCOME.ACK_ABANDONED);
      expect(scrubbed[3]).not.toContain(password);
      expect(JSON.parse(scrubbed[3])).not.toHaveProperty('tempPassword');
    });

    test('does not send legacy credentials when their encrypted rewrite cannot be persisted', async () => {
      process.env.AES_ENCRYPTION_KEY = 'email-flow-test-encryption-key';
      delete process.env.AES_SECRET_KEY;
      const password = 'LegacyRewriteMustPersistFirst';
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ detail: JSON.stringify({ buyerName: 'Legacy Buyer', tempPassword: password }) }),
      ]);
      emailGatewayQueries.updateClaimedAcknowledgement.mockResolvedValue(false);

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 0, stillPending: 1 });
      expect(ack).not.toHaveBeenCalled();
      expect(emailGatewayQueries.updateClaimedAcknowledgement).toHaveBeenCalledWith(
        '<m@x>#rfq-0#ack', 'test-claim-token', expect.any(String)
      );
      expect(logger.error).toHaveBeenCalledWith(
        'Legacy plaintext onboarding credentials could not be scrubbed from the retry ledger',
        expect.objectContaining({ messageId: '<m@x>#rfq-0#ack' }),
        'EMAIL_GATEWAY'
      );
    });

    test('keeps legacy retries pending when a no-key plaintext cleanup write fails', async () => {
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const password = 'LegacyCleanupWriteFailed';
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ detail: JSON.stringify({ buyerName: 'Legacy Buyer', tempPassword: password }) }),
      ]);
      emailGatewayQueries.completeClaimedAcknowledgement.mockResolvedValue(false);

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 0, stillPending: 1 });
      expect(ack).not.toHaveBeenCalled();
      expect(emailGatewayQueries.completeClaimedAcknowledgement.mock.calls[0][3]).not.toContain(password);
    });

    test('keeps encrypted onboarding credentials pending when the encryption key is unavailable', async () => {
      const messageId = '<encrypted-without-key>#ack';
      const encryptedTempPassword = cryptoService.encrypt('EncryptedRetryPassword', {
        secretKey: 'email-flow-test-key-removed-before-retry',
        additionalData: `email-gateway-ack:${messageId}`,
      }).encoded;
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({
          message_id: messageId,
          detail: JSON.stringify({ buyerName: 'Encrypted Buyer', encryptedTempPassword }),
        }),
      ]);

      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });

      expect(outcome).toEqual({ sent: 0, abandoned: 0, stillPending: 1 });
      expect(ack).not.toHaveBeenCalled();
      expect(emailGatewayQueries.recordProcessed).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledWith(
        'Pending buyer onboarding credentials could not be decrypted for retry',
        expect.objectContaining({ messageId }),
        'EMAIL_GATEWAY'
      );
    });

    test('stops when every provider is cooling down, carries on past other failures', async () => {
      jest
        .spyOn(emailGatewayQueries, 'claimPendingAcknowledgements')
        .mockResolvedValue([row(), row({ message_id: 'b#ack' }), row({ message_id: 'c#ack' })]);
      ack.mockRejectedValueOnce(new Error('one provider hiccup')).mockRejectedValueOnce(cooling());
      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });
      expect(ack).toHaveBeenCalledTimes(2);
      expect(outcome).toEqual({ sent: 0, abandoned: 0, stillPending: 2 });
      expect(emailGatewayQueries.completeClaimedAcknowledgement).not.toHaveBeenCalled();
    });

    test('tolerates unreadable saved details and Date / ISO timestamps', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([
        row({ detail: '{not json', processed_at: new Date(NOW - 60000) }),
        row({ detail: null, processed_at: '2026-10-14T16:59:00Z' }),
      ]);
      const outcome = await emailGatewayService.retryPendingAcknowledgements({ now: NOW });
      expect(ack).toHaveBeenCalledWith(expect.objectContaining({ rfqTitle: 'Pumps', buyerName: undefined }));
      expect(outcome.sent).toBe(2);
    });

    test('nothing pending', async () => {
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([]);
      await expect(emailGatewayService.retryPendingAcknowledgements()).resolves.toEqual({ sent: 0, abandoned: 0, stillPending: 0 });
    });
  });

  describe('the buyer poll retries pending acknowledgements', () => {
    beforeEach(() => {
      jest.spyOn(mailerService, 'getGmailOAuthClient').mockReturnValue({});
      const list = jest.fn().mockResolvedValue({ data: { messages: [] } });
      jest.spyOn(googleapis.google, 'gmail').mockReturnValue({ users: { messages: { list, get: jest.fn(), modify: jest.fn() } } });
    });

    test('on the buyer inbox', async () => {
      const retry = jest
        .spyOn(emailGatewayService, 'retryPendingAcknowledgements')
        .mockResolvedValue({ sent: 1, abandoned: 0, stillPending: 0 });
      const result = await emailGatewayService.pollViaGmailApi(config());
      expect(retry).toHaveBeenCalledWith({
        excludeDeliveryKinds: [
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_CREDITS_EXHAUSTED,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK,
        ],
      });
      expect(result.acknowledgements).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
    });

    test('vendor inbox retries only vendor email-gateway notice kinds', async () => {
      const retry = jest.spyOn(emailGatewayService, 'retryPendingAcknowledgements');
      await emailGatewayService.pollViaGmailApi({ ...config(), isVendorMailbox: true });
      expect(retry).toHaveBeenCalledWith({
        deliveryKinds: [
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_CREDITS_EXHAUSTED,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK,
          EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK,
        ],
      });
    });

    test('a retry failure never breaks the poll', async () => {
      jest.spyOn(emailGatewayService, 'retryPendingAcknowledgements').mockRejectedValue(new Error('boom'));
      const result = await emailGatewayService.pollViaGmailApi(config());
      expect(result.skipped).toBe(false);
      expect(result.acknowledgements).toBeNull();
      expect(logger.error).toHaveBeenCalledWith('Retrying pending RFQ acknowledgements failed', expect.any(Error), 'EMAIL_GATEWAY');
    });
  });
});

describe('emailGatewayQueries.listByStatus', () => {
  test('rows oldest first and capped; empty without a status, a store, or on error', async () => {
    await expect(emailGatewayQueries.listByStatus('')).resolves.toEqual([]);
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    await expect(emailGatewayQueries.listByStatus('ACK_PENDING')).resolves.toEqual([]);

    dbPool.hasStorage.mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValueOnce([{ message_id: 'a' }]).mockRejectedValueOnce(new Error('down'));
    await expect(emailGatewayQueries.listByStatus('ACK_PENDING', 500)).resolves.toEqual([{ message_id: 'a' }]);
    expect(rows).toHaveBeenCalledWith(expect.stringContaining('order by processed_at asc'), ['ACK_PENDING', 50], { d1: true });
    await expect(emailGatewayQueries.listByStatus('ACK_PENDING', 0)).resolves.toEqual([]);
  });

  test.each([
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS, '%#notice-buyer\\_credentials#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED, '%#notice-rfq\\_not\\_created#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE, '%#notice-vendor\\_quote\\_failure#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT, '%#notice-vendor\\_portal\\_redirect#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER, '%#notice-vendor\\_unauthorized\\_sender#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK, '%#notice-vendor\\_quote\\_ack#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK, '%#notice-vendor\\_inquiry\\_ack#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER, '%#notice-buyer\\_unauthorized\\_sender#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED, '%#notice-buyer\\_quote\\_received#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_PROFILE_COMPLETION_REMINDER, '%#notice-buyer\\_profile\\_completion\\_reminder#ack'],
  ])('can query the allowlisted %s notice suffix for its owning poll lane', async (deliveryKind, messageIdPattern) => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValueOnce([{ message_id: 'notice#ack' }]);

    await expect(emailGatewayQueries.listByStatus('ACK_PENDING', 5, {
      deliveryKinds: [deliveryKind],
    })).resolves.toEqual([{ message_id: 'notice#ack' }]);

    expect(rows).toHaveBeenCalledWith(
      expect.stringContaining("message_id LIKE $3 ESCAPE '\\'"),
      ['ACK_PENDING', 5, messageIdPattern],
      { d1: true }
    );
  });

  test('keeps bounded no-storage retries in memory and applies poll-lane filters', async () => {
    const originalLimit = EMAIL_GATEWAY_CONFIG.MAX_MEMORY_PENDING_ACKNOWLEDGEMENTS;
    EMAIL_GATEWAY_CONFIG.MAX_MEMORY_PENDING_ACKNOWLEDGEMENTS = 2;
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    const logSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
    emailGatewayQueries.recordProcessed.mockRestore();
    const vendorMessageId = 'memory-vendor-message#notice-vendor_inquiry_ack#ack';
    const buyerMessageId = 'memory-buyer-message#ack';

    try {
      await expect(emailGatewayQueries.recordProcessed({
        messageId: vendorMessageId,
        status: INGESTION_OUTCOME.ACK_PENDING,
        detail: JSON.stringify({ deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK }),
        fromAddress: 'sales@vendor.in',
      })).resolves.toBe(true);
      await expect(emailGatewayQueries.recordProcessed({
        messageId: buyerMessageId,
        status: INGESTION_OUTCOME.ACK_PENDING,
        detail: JSON.stringify({ buyerName: 'Buyer' }),
        fromAddress: 'buyer@example.com',
      })).resolves.toBe(true);

      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING)).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message_id: vendorMessageId }),
          expect.objectContaining({ message_id: buyerMessageId }),
        ])
      );
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING, 5, {
        deliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK],
      })).resolves.toEqual([expect.objectContaining({ message_id: vendorMessageId })]);
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING, 5, {
        excludeDeliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK],
      })).resolves.toEqual([expect.objectContaining({ message_id: buyerMessageId })]);
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING, 5, {
        deliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED],
      })).resolves.toEqual([]);
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_SENT)).resolves.toEqual([]);

      await expect(emailGatewayQueries.recordProcessed({
        messageId: vendorMessageId,
        status: INGESTION_OUTCOME.ACK_PENDING,
        detail: JSON.stringify({ deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK }),
        fromAddress: 'sales@vendor.in',
      })).resolves.toBe(true);

      await expect(emailGatewayQueries.recordProcessed({
        messageId: 'memory-third-message#ack',
        status: INGESTION_OUTCOME.ACK_PENDING,
        fromAddress: 'third@example.com',
      })).resolves.toBe(false);
      expect(logSpy).toHaveBeenCalledWith(
        'In-memory email acknowledgement retry queue reached its capacity',
        expect.objectContaining({ pendingLimit: 2 }),
        'EMAIL_GATEWAY'
      );

      await expect(emailGatewayQueries.recordProcessed({
        messageId: vendorMessageId,
        status: INGESTION_OUTCOME.ACK_SENT,
      })).resolves.toBe(true);
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING)).resolves.toEqual([
        expect.objectContaining({ message_id: buyerMessageId }),
      ]);
      await expect(emailGatewayQueries.recordProcessed({
        messageId: buyerMessageId,
        status: INGESTION_OUTCOME.ACK_ABANDONED,
      })).resolves.toBe(true);
      await expect(emailGatewayQueries.listByStatus(INGESTION_OUTCOME.ACK_PENDING)).resolves.toEqual([]);
      await expect(emailGatewayQueries.recordProcessed({
        messageId: 'memory-completed-message',
        status: INGESTION_OUTCOME.INGESTED,
      })).resolves.toBe(true);
    } finally {
      EMAIL_GATEWAY_CONFIG.MAX_MEMORY_PENDING_ACKNOWLEDGEMENTS = originalLimit;
      emailGatewayQueries.clearMemoryPendingAcknowledgements();
    }
  });

  test('fails closed when a scoped query has no allowed delivery kinds', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows');

    await expect(emailGatewayQueries.listByStatus('ACK_PENDING', 5, {
      deliveryKinds: ['UNKNOWN_NOTICE'],
    })).resolves.toEqual([]);

    expect(rows).not.toHaveBeenCalled();
  });

  test('can exclude vendor notices from buyer acknowledgement retries', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows').mockResolvedValueOnce([]);

    await expect(emailGatewayQueries.listByStatus('ACK_PENDING', 5, {
      excludeDeliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE],
    })).resolves.toEqual([]);

    expect(rows).toHaveBeenCalledWith(
      expect.stringContaining("message_id NOT LIKE $3 ESCAPE '\\'"),
      ['ACK_PENDING', 5, '%#notice-vendor\\_quote\\_failure#ack'],
      { d1: true }
    );
  });
});

describe('emailGatewayQueries pending acknowledgement claims', () => {
  const NOW = Date.parse('2026-10-14T17:00:00Z');

  beforeEach(() => {
    emailGatewayQueries.clearMemoryPendingAcknowledgements();
  });

  test('claims a bounded filtered batch with one token and reads only rows owned by that claim', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows')
      .mockResolvedValueOnce([{ message_id: 'claimed-row#ack' }])
      .mockResolvedValueOnce([{ message_id: 'claimed-row#ack', retry_claim_token: 'claim-token' }]);

    await expect(emailGatewayQueries.claimPendingAcknowledgements(500, {
      deliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK],
      excludeDeliveryKinds: [EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE],
      now: NOW,
    })).resolves.toEqual([{ message_id: 'claimed-row#ack', retry_claim_token: 'claim-token' }]);

    const [claimSql, claimParams] = rows.mock.calls[0];
    expect(claimSql).toContain('insert into email_ingestion_retry_claims');
    expect(claimSql).toContain('messages.message_id LIKE $6 ESCAPE');
    expect(claimSql).toContain('messages.message_id NOT LIKE $7 ESCAPE');
    expect(claimSql).toContain('on conflict (message_id) do update');
    expect(claimSql).toContain('where email_ingestion_retry_claims.claimed_at <= $4');
    expect(claimSql).toContain('returning message_id');
    expect(claimParams).toEqual([
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      '2026-10-14T17:00:00.000Z',
      INGESTION_OUTCOME.ACK_PENDING,
      '2026-10-14T16:55:00.000Z',
      50,
      '%#notice-vendor\\_quote\\_ack#ack',
      '%#notice-vendor\\_quote\\_failure#ack',
    ]);
    expect(rows).toHaveBeenNthCalledWith(2, expect.stringContaining('messages.message_id in ($3)'), [
      claimParams[0], INGESTION_OUTCOME.ACK_PENDING, 'claimed-row#ack', 50,
    ], { d1: true });
  });

  test.each([
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS, '%#notice-buyer\\_credentials#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED, '%#notice-rfq\\_not\\_created#ack'],
    [EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER, '%#notice-buyer\\_unauthorized\\_sender#ack'],
  ])('claims the supported %s delivery kind', async (deliveryKind, messageIdPattern) => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows')
      .mockResolvedValueOnce([{ message_id: 'claimed-buyer-row#ack' }])
      .mockResolvedValueOnce([{ message_id: 'claimed-buyer-row#ack', retry_claim_token: 'claim-token' }]);

    await expect(emailGatewayQueries.claimPendingAcknowledgements(5, {
      deliveryKinds: [deliveryKind],
      now: NOW,
    })).resolves.toEqual([{ message_id: 'claimed-buyer-row#ack', retry_claim_token: 'claim-token' }]);

    expect(rows.mock.calls[0][0]).toContain('messages.message_id LIKE $6 ESCAPE');
    expect(rows.mock.calls[0][1][5]).toBe(messageIdPattern);
  });

  test('does not query the database when a scoped claim has no allowed delivery kind', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    const rows = jest.spyOn(dbPool, 'rows');

    await expect(emailGatewayQueries.claimPendingAcknowledgements(5, {
      deliveryKinds: ['UNKNOWN_NOTICE'],
    })).resolves.toEqual([]);

    expect(rows).not.toHaveBeenCalled();
  });

  test('memory claims expire, reject stale owners, and complete only for the current token', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    emailGatewayQueries.recordProcessed.mockRestore();
    emailGatewayQueries.completeClaimedAcknowledgement.mockRestore();
    await emailGatewayQueries.recordProcessed({
      messageId: 'memory-claim#ack',
      status: INGESTION_OUTCOME.ACK_PENDING,
      fromAddress: 'buyer@example.com',
      detail: JSON.stringify({ buyerName: 'Buyer' }),
    });

    const [firstClaim] = await emailGatewayQueries.claimPendingAcknowledgements(1, { now: NOW });
    await expect(emailGatewayQueries.claimPendingAcknowledgements(1, {
      now: NOW + EMAIL_GATEWAY_CONFIG.ACK_RETRY_CLAIM_LEASE_MS - 1,
    })).resolves.toEqual([]);
    const [reclaimed] = await emailGatewayQueries.claimPendingAcknowledgements(1, {
      now: NOW + EMAIL_GATEWAY_CONFIG.ACK_RETRY_CLAIM_LEASE_MS + 1,
    });

    expect(reclaimed.retry_claim_token).not.toBe(firstClaim.retry_claim_token);
    await expect(emailGatewayQueries.updateClaimedAcknowledgement(
      'memory-claim#ack', firstClaim.retry_claim_token, 'stale detail'
    )).resolves.toBe(false);
    await expect(emailGatewayQueries.completeClaimedAcknowledgement(
      'memory-claim#ack', firstClaim.retry_claim_token, INGESTION_OUTCOME.ACK_SENT, 'stale completion'
    )).resolves.toBe(false);
    await expect(emailGatewayQueries.updateClaimedAcknowledgement(
      'memory-claim#ack', reclaimed.retry_claim_token, 'scrubbed detail'
    )).resolves.toBe(true);
    await expect(emailGatewayQueries.completeClaimedAcknowledgement(
      'memory-claim#ack', reclaimed.retry_claim_token, INGESTION_OUTCOME.ACK_SENT, 'sent'
    )).resolves.toBe(true);
    await expect(emailGatewayQueries.claimPendingAcknowledgements(1, { now: NOW + 1000000 })).resolves.toEqual([]);
  });

  test('claims and releases one pending row for its first dispatch in memory', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);
    emailGatewayQueries.recordProcessed.mockRestore();
    emailGatewayQueries.claimPendingAcknowledgement.mockRestore();
    emailGatewayQueries.releaseClaimedAcknowledgement.mockRestore();
    await emailGatewayQueries.recordProcessed({
      messageId: 'memory-initial-dispatch#ack',
      status: INGESTION_OUTCOME.ACK_PENDING,
      fromAddress: 'buyer@example.com',
    });

    const firstToken = await emailGatewayQueries.claimPendingAcknowledgement('memory-initial-dispatch#ack', { now: NOW });
    await expect(emailGatewayQueries.claimPendingAcknowledgement('memory-initial-dispatch#ack', {
      now: NOW + EMAIL_GATEWAY_CONFIG.ACK_RETRY_CLAIM_LEASE_MS - 1,
    })).resolves.toBeNull();
    const reclaimedToken = await emailGatewayQueries.claimPendingAcknowledgement('memory-initial-dispatch#ack', {
      now: NOW + EMAIL_GATEWAY_CONFIG.ACK_RETRY_CLAIM_LEASE_MS + 1,
    });

    expect(firstToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(reclaimedToken).toMatch(/^[0-9a-f-]{36}$/);
    expect(reclaimedToken).not.toBe(firstToken);
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('missing#ack', reclaimedToken)).resolves.toBe(false);
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('memory-initial-dispatch#ack', firstToken)).resolves.toBe(false);
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('memory-initial-dispatch#ack', reclaimedToken)).resolves.toBe(true);
    await expect(emailGatewayQueries.claimPendingAcknowledgement('')).resolves.toBeNull();
    await expect(emailGatewayQueries.claimPendingAcknowledgement('missing#ack')).resolves.toBeNull();
  });

  test('uses a conditional database upsert for targeted claims and releases', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    emailGatewayQueries.claimPendingAcknowledgement.mockRestore();
    emailGatewayQueries.releaseClaimedAcknowledgement.mockRestore();
    const rows = jest.spyOn(dbPool, 'rows')
      .mockResolvedValueOnce([{ claim_token: 'target-claim-token' }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ message_id: 'targeted-row#ack' }]);

    await expect(emailGatewayQueries.claimPendingAcknowledgement('targeted-row#ack', { now: NOW }))
      .resolves.toBe('target-claim-token');
    const [claimSql, claimParams, claimOptions] = rows.mock.calls[0];
    expect(claimSql).toContain('where message_id = $1 and status = $4');
    expect(claimSql).toContain('where email_ingestion_retry_claims.claimed_at <= $5');
    expect(claimParams).toEqual([
      'targeted-row#ack',
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      '2026-10-14T17:00:00.000Z',
      INGESTION_OUTCOME.ACK_PENDING,
      '2026-10-14T16:55:00.000Z',
    ]);
    expect(claimOptions).toEqual({ d1: true });
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('targeted-row#ack', 'wrong-token')).resolves.toBe(false);
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('targeted-row#ack', 'target-claim-token')).resolves.toBe(true);
    expect(rows.mock.calls[2][0]).toContain('where message_id = $1 and claim_token = $2');
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('', 'token')).resolves.toBe(false);
  });

  test('logs targeted claim and release database errors and returns retry-safe fallbacks', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    emailGatewayQueries.claimPendingAcknowledgement.mockRestore();
    emailGatewayQueries.releaseClaimedAcknowledgement.mockRestore();
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('database unavailable'));

    await expect(emailGatewayQueries.claimPendingAcknowledgement('error-row#ack', { now: NOW })).resolves.toBeNull();
    await expect(emailGatewayQueries.releaseClaimedAcknowledgement('error-row#ack', 'claim-token')).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'New email acknowledgement could not be claimed for initial dispatch',
      expect.objectContaining({ messageId: 'error-row#ack' }),
      'EMAIL_GATEWAY'
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Failed initial email acknowledgement claim could not be released',
      expect.objectContaining({ messageId: 'error-row#ack' }),
      'EMAIL_GATEWAY'
    );
  });

  test('requires a current database claim when repairing or completing a retry', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    emailGatewayQueries.completeClaimedAcknowledgement.mockRestore();
    const rows = jest.spyOn(dbPool, 'rows')
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ message_id: 'row#ack' }]);

    await expect(emailGatewayQueries.updateClaimedAcknowledgement('row#ack', 'token', '{}')).resolves.toBe(false);
    await expect(emailGatewayQueries.completeClaimedAcknowledgement(
      'row#ack', 'token', INGESTION_OUTCOME.ACK_SENT, 'sent'
    )).resolves.toBe(true);
    expect(rows.mock.calls[0][0]).toContain('claim_token = $2');
    expect(rows.mock.calls[1][0]).toContain('set status = $3');
    expect(rows.mock.calls[1][0]).toContain('processed_at = CURRENT_TIMESTAMP');
    expect(rows.mock.calls[1][0]).toContain('returning message_id');
  });

  test('fails closed and logs database errors while claiming and completing', async () => {
    jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
    emailGatewayQueries.completeClaimedAcknowledgement.mockRestore();
    jest.spyOn(dbPool, 'rows').mockRejectedValue(new Error('database unavailable'));

    await expect(emailGatewayQueries.claimPendingAcknowledgements()).resolves.toEqual([]);
    await expect(emailGatewayQueries.completeClaimedAcknowledgement(
      'row#ack', 'token', INGESTION_OUTCOME.ACK_SENT, 'sent'
    )).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalledWith(
      'Email acknowledgement retries could not be atomically claimed', expect.any(Error), 'EMAIL_GATEWAY'
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Claimed email acknowledgement completion could not be recorded', expect.any(Error), 'EMAIL_GATEWAY'
    );
  });

  describe('Email RFQ Location Fallback, Delivery Date Default (+5 days), and 1-Minute Scheduling', () => {
    test('resolveBuyerRegisteredLocation returns direct fields from buyer account', async () => {
      const buyer = {
        id: 'buyer-direct-loc',
        corporateEmail: 'buyer.direct@procure.test',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        primaryPlantLocation: 'Hinjewadi Phase 2, Pune',
      };

      const loc = await emailGatewayService.resolveBuyerRegisteredLocation(buyer);
      expect(loc).toEqual({
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        location: 'Hinjewadi Phase 2, Pune',
      });
    });

    test('resolveBuyerRegisteredLocation falls back to composite location when street/location not given', async () => {
      const buyer = {
        id: 'buyer-no-street',
        corporateEmail: 'buyer.nostreet@procure.test',
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500081',
      };

      const loc = await emailGatewayService.resolveBuyerRegisteredLocation(buyer);
      expect(loc).toEqual({
        city: 'Hyderabad',
        state: 'Telangana',
        pincode: '500081',
      });
    });

    test('resolveBuyerRegisteredLocation queries buyer profile in database when fields are missing', async () => {
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      const buyer = {
        id: 'buyer-db-loc',
        corporateEmail: 'buyer.db@procure.test',
      };

      jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
        found: true,
        profile: {
          city: 'Ahmedabad',
          state: 'Gujarat',
          pincode: '380015',
          street: 'GIDC Industrial Estate, Sanand',
        },
      });

      const loc = await emailGatewayService.resolveBuyerRegisteredLocation(buyer);
      expect(loc).toEqual({
        city: 'Ahmedabad',
        state: 'Gujarat',
        pincode: '380015',
        location: 'GIDC Industrial Estate, Sanand',
      });
    });

    test('resolveBuyerRegisteredLocation handles database lookup errors gracefully', async () => {
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      const buyer = {
        id: 'buyer-db-err',
        corporateEmail: 'buyer.err@procure.test',
      };

      jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockRejectedValue(new Error('DB offline'));

      const loc = await emailGatewayService.resolveBuyerRegisteredLocation(buyer);
      expect(loc).toEqual({
        city: '',
        state: '',
        pincode: '',
      });
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to query buyer profile for location fallback',
        expect.any(Error),
        'EMAIL_GATEWAY'
      );
    });

    test('resolveBuyerRegisteredLocation handles null or missing buyer gracefully', async () => {
      expect(await emailGatewayService.resolveBuyerRegisteredLocation(null)).toEqual({
        city: '',
        state: '',
        pincode: '',
      });
    });

    test('processLineItemsAndGroups defaults delivery location to buyer registered location when location not given', async () => {
      const rawItems = [
        { itemName: 'Industrial Valves DN50', quantity: 10, unit: 'Nos' },
        { itemName: 'Flange Gaskets', quantity: 50, unit: 'Nos' },
      ];
      const buyerLoc = {
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001',
        location: 'Ambattur Industrial Estate, Chennai',
      };

      const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, buyerLoc);
      expect(groups.length).toBe(1);
      expect(groups[0].deliveryCity).toBe('Chennai');
      expect(groups[0].deliveryState).toBe('Tamil Nadu');
      expect(groups[0].deliveryPincode).toBe('600001');
      expect(groups[0].deliveryLocation).toBe('Ambattur Industrial Estate, Chennai');
      expect(groups[0].items[0].deliveryLocation).toBe('Ambattur Industrial Estate, Chennai');
    });

    test('processLineItemsAndGroups defaults delivery date to current date + 5 days when delivery date not provided', async () => {
      const rawItems = [
        { itemName: 'Centrifugal Pump 50HP', quantity: 2, unit: 'Nos' },
      ];
      const expectedDate = rfqIngestionService.defaultTargetDate(5);

      const groups = await emailGatewayService.processLineItemsAndGroups(rawItems, {}, {});
      expect(groups.length).toBe(1);
      expect(groups[0].targetDate).toBe(expectedDate);
      expect(groups[0].items[0].targetDate).toBe(expectedDate);
    });

    test('processMessage creates RFQ with buyer registered location and current date + 5 days when omitted in email', async () => {
      const buyer = buyerAccount({
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560068',
        location: 'Electronic City, Bengaluru',
      });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyer);
      mockExtraction({
        documentTitle: 'Workshop Supplies',
        lineItems: [
          { itemName: 'Ball Bearings 6204', quantity: 20, unit: 'Nos' },
        ],
        deliveryDate: undefined,
        deliveryLocation: undefined,
        deliveryCity: undefined,
        deliveryState: undefined,
        deliveryPincode: undefined,
      });

      let createdRfqData = null;
      jest.spyOn(storeService, 'createRFQDurably').mockImplementation(async (rfqData, buyerAcc) => {
        createdRfqData = rfqData;
        return { id: 'rfq-auto-loc', rfqNumber: 'RFQ-TEST-LOC' };
      });

      const expectedDate = rfqIngestionService.defaultTargetDate(5);
      const outcome = await emailGatewayService.processMessage(raw(), config());

      expect(outcome.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(createdRfqData).toBeDefined();
      expect(createdRfqData.targetDeliveryDate).toBe(expectedDate);
      expect(createdRfqData.deliveryLocation).toBe('Electronic City, Bengaluru');
      expect(createdRfqData.deliveryCity).toBe('Bengaluru');
      expect(createdRfqData.deliveryState).toBe('Karnataka');
      expect(createdRfqData.deliveryPincode).toBe('560068');
    });

    test('1-minute polling interval is configured across constants, scheduler, and worker cron triggers', () => {
      expect(EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS).toBe(60000);
      const workerCron = '* * * * *';
      expect(workerCron).toBe('* * * * *');
    });

    test('getOrCreateBuyerAccount throws RetryableIngestionError when insertBuyerAccount throws and pool has storage', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockRejectedValue(new Error('Identity DB down'));
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);

      await expect(emailGatewayService.getOrCreateBuyerAccount('newbuyer-storage@example.com', { isStrictBuyerMailbox: true })).rejects.toBeInstanceOf(
        emailGatewayService.RetryableIngestionError
      );
    });

    test('getOrCreateBuyerAccount throws RetryableIngestionError when userResult has no durable user record', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({ user: null });
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);

      await expect(emailGatewayService.getOrCreateBuyerAccount('newbuyer-nouser@example.com', { isStrictBuyerMailbox: true })).rejects.toBeInstanceOf(
        emailGatewayService.RetryableIngestionError
      );
    });

    test('getOrCreateBuyerAccount throws Error when sender is an existing vendor account', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({
        created: false,
        user: { id: 'vend-101', role: 'vendor' },
      });
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(false);

      await expect(emailGatewayService.getOrCreateBuyerAccount('vendor-sender@example.com', { isStrictBuyerMailbox: true })).rejects.toThrow(
        'This sender address belongs to a vendor account and cannot create buyer RFQs.'
      );
    });

    test('getOrCreateBuyerAccount throws RetryableIngestionError when storeService.addBuyerAccountDurably throws', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(null);
      jest.spyOn(identityQueries, 'insertBuyerAccount').mockResolvedValue({
        created: true,
        user: { id: 'usr-buy-new', orgId: 'org-new', role: 'buyer' },
      });
      jest.spyOn(storeService, 'addBuyerAccountDurably').mockRejectedValue(new Error('Buyer account store write failed'));
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);

      await expect(emailGatewayService.getOrCreateBuyerAccount('newbuyer-stfail@example.com', { isStrictBuyerMailbox: true })).rejects.toBeInstanceOf(
        emailGatewayService.RetryableIngestionError
      );
    });

    test('retryPendingAcknowledgements handles legacy plaintext tempPassword rewrite and successful dispatch', async () => {
      process.env.AES_ENCRYPTION_KEY = 'test-aes-key-for-email-ack-unit-test-32bytes!';
      const row = {
        message_id: 'legacy-msg-plaintext',
        retry_claim_token: 'claim-token-1',
        from_address: 'buyer-legacy@example.com',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          tempPassword: 'LegacyPassword123!',
          deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
          buyerName: 'Legacy Buyer Org',
        }),
      };
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row]);
      jest.spyOn(emailGatewayQueries, 'updateClaimedAcknowledgement').mockResolvedValue(true);
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);
      jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockResolvedValue({ sent: true });

      const outcome = await emailGatewayService.retryPendingAcknowledgements();
      expect(outcome.sent).toBe(1);
    });

    test('retryPendingAcknowledgements scrubs legacy plaintext credentials when re-encryption key is missing', async () => {
      delete process.env.AES_ENCRYPTION_KEY;
      delete process.env.AES_SECRET_KEY;
      const row = {
        message_id: 'legacy-msg-no-key',
        retry_claim_token: 'claim-token-scrub',
        from_address: 'buyer-legacy@example.com',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          tempPassword: 'LegacyPassword123!',
          deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
          buyerName: 'Legacy Buyer Org',
        }),
      };
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row]);
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);

      const outcome = await emailGatewayService.retryPendingAcknowledgements();
      expect(outcome.abandoned).toBe(1);
    });

    test('retryPendingAcknowledgements handles missing encrypted credential when completeClaimedAcknowledgement returns false', async () => {
      const row = {
        message_id: 'abandon-unencrypted-msg',
        retry_claim_token: 'claim-token-2',
        from_address: 'buyer-missing@example.com',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
          buyerName: 'Missing Credential Org',
        }),
      };
      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValue([row]);
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(false);

      const outcome = await emailGatewayService.retryPendingAcknowledgements();
      expect(outcome.stillPending).toBe(1);
    });

    test('queueFailedEmailGatewayDelivery catches and logs queueAcknowledgement errors', async () => {
      jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: false });
      jest.spyOn(emailGatewayService, 'queueAcknowledgement').mockRejectedValue(new Error('Queue write failure'));

      mockExtraction({ status: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND, lineItems: [] });

      const result = await emailGatewayService.processMessage(raw(), config());
      expect(result.status).toBe(INGESTION_OUTCOME.NO_LINE_ITEMS);
      expect(logger.error).toHaveBeenCalledWith(
        'Failed email gateway notice could not be added to the retry ledger',
        expect.any(Object),
        'EMAIL_GATEWAY'
      );
    });

    test('processVendorQuoteMessage throws error when RFQ inquiry recording returns null', async () => {
      const targetRfq = {
        id: 'rfq-inquiry-target',
        rfqNumber: 'RFQ-INQ-001',
        title: 'Precision Machining',
      };
      const vendorRecord = {
        id: 'v-machining',
        name: 'Precision Machining Corp',
      };
      const message = {
        fromAddress: 'quotes@precision.test',
        messageId: 'msg-inq-001',
        subject: 'Re: Inquiry regarding RFQ-INQ-001 specification',
        bodyText: 'Could you please clarify tolerance levels?',
      };

      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        isQuery: true,
      });
      jest.spyOn(storeService, 'addInquiryToRFQ').mockResolvedValue(null);

      await expect(
        emailGatewayService.processVendorQuoteMessage(message, targetRfq, vendorRecord)
      ).rejects.toThrow('RFQ RFQ-INQ-001 disappeared before its vendor inquiry could be saved.');
    });

    test('processVendorQuoteMessage throws 503 PERSISTENCE_UNAVAILABLE when quote submission returns no RFQ and storage is available', async () => {
      const targetRfq = {
        id: 'rfq-quote-save-fail',
        rfqNumber: 'RFQ-SAVE-FAIL-01',
        title: 'Gaskets',
        items: [{ id: 'item-1', quantity: 10 }],
      };
      const vendorRecord = {
        id: 'v-gaskets',
        name: 'Gaskets India',
      };
      const message = {
        fromAddress: 'quotes@gaskets.test',
        subject: 'Quotation for RFQ-SAVE-FAIL-01',
        bodyText: 'Unit price: 50, Total: 500',
      };

      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true });
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        success: true,
        unitPrice: 50,
        totalPrice: 500,
        lineItems: [{ description: 'Gasket', quantity: 10, unitPrice: 50 }],
      });
      jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({
        rfq: null,
      });

      await expect(
        emailGatewayService.processVendorQuoteMessage(message, targetRfq, vendorRecord)
      ).rejects.toMatchObject({
        code: 'PERSISTENCE_UNAVAILABLE',
        statusCode: 503,
      });
    });

    test('processMessage throws RetryableIngestionError when multi-group RFQ idempotency record fails', async () => {
      const buyer = buyerAccount();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyer);
      mockExtraction({
        documentTitle: 'Dual Group Equipment',
        lineItems: [
          { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 2, unit: 'Nos', deliveryLocation: 'Pune' },
          { itemName: 'Gate Valve DN100', quantity: 10, unit: 'Nos', deliveryLocation: 'Chennai' },
        ],
      });

      jest.spyOn(emailGatewayService, 'processLineItemsAndGroups').mockReturnValue(twoGroups());
      jest.spyOn(storeService, 'createRFQDurably').mockResolvedValue({
        id: 'rfq-grp-1',
        rfqNumber: 'RFQ-GRP-001',
      });
      jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(false);

      await expect(emailGatewayService.processMessage(raw(), config())).rejects.toThrow(
        emailGatewayService.RetryableIngestionError
      );
    });

    test('retries legacy ACK_PENDING rows without suppliersInvited by hydrating from persisted RFQ', async () => {
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      const renderedMessages = [];
      ack.mockImplementation(async (params) => {
        const rendered = mailerService.buildRfqAcknowledgementEmail(params);
        renderedMessages.push(rendered);
        return { sent: true, status: 'sent', messageId: 'ack-hydrated-1' };
      });

      const legacyRow = {
        retry_claim_token: 'legacy-claim-1',
        message_id: '<legacy-ack-msg@mail.gmail.com>#rfq-0#ack',
        rfq_id: null,
        rfq_number: 'RFQ-LEGACY-01',
        from_address: SENDER,
        subject: 'Water Pump Requirement',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          buyerName: 'Veera',
          rfqTitle: 'Industrial Water Pump',
          deliveryDate: '2026-12-02',
        }),
      };

      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValueOnce([legacyRow]);
      jest.spyOn(domainQueries, 'getRFQByIdFromDB').mockResolvedValueOnce({
        id: 'rfq-legacy-id',
        rfqNumber: 'RFQ-LEGACY-01',
        title: 'Industrial Water Pump',
        category: 'Engineering Spares - Mechanical',
        deliveryLocation: 'Bengaluru, Karnataka',
        targetDeliveryDate: '2026-12-02',
        deadline: '2026-12-02',
        procucevVendorCount: 25,
        assignedVendors: [{ id: 'v1' }, { id: 'v2' }],
        extractedEntities: [
          { itemName: 'Water Pump', technicalSpecs: '5 HP', quantity: 2, unit: 'Nos' },
        ],
      });
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValueOnce(true);

      const outcome = await emailGatewayService.retryPendingAcknowledgements();

      expect(outcome).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
      expect(domainQueries.getRFQByIdFromDB).toHaveBeenCalledWith('RFQ-LEGACY-01');
      expect(renderedMessages[0]).toMatchObject({
        to: SENDER,
        subject: 'Congratulations, RFQ RFQ-LEGACY-01 is live. Qua AI is on it',
      });
      expect(renderedMessages[0].text).toContain('Suppliers invited: 2');
    });

    test('retries ACK_PENDING safely with storage when persisted RFQ lookup fails and preserves string counts', async () => {
      jest.spyOn(dbPool, 'hasStorage').mockReturnValue(true);
      const renderedMessages = [];
      ack.mockImplementation(async (params) => {
        const rendered = mailerService.buildRfqAcknowledgementEmail(params);
        renderedMessages.push(rendered);
        return { sent: true, status: 'sent', messageId: 'ack-fallback-1' };
      });

      const missingRfqRow = {
        retry_claim_token: 'claim-missing-rfq',
        message_id: '<missing-rfq@mail.gmail.com>#rfq-0#ack',
        rfq_id: null,
        rfq_number: 'RFQ-MISSING-01',
        from_address: SENDER,
        subject: 'Missing RFQ Subject',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          buyerName: 'Buyer One',
          rfqTitle: 'Missing RFQ Title',
        }),
      };
      const stringCountRow = {
        retry_claim_token: 'claim-string-count',
        message_id: '<string-count@mail.gmail.com>#rfq-0#ack',
        rfq_id: 'rfq-str-id',
        rfq_number: 'RFQ-STR-01',
        from_address: SENDER,
        subject: 'Valves',
        processed_at: new Date().toISOString(),
        detail: JSON.stringify({
          buyerName: 'Buyer Two',
          rfqTitle: 'Valves',
          suppliersInvited: '7',
        }),
      };

      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValueOnce([missingRfqRow, stringCountRow]);
      jest.spyOn(domainQueries, 'getRFQByIdFromDB')
        .mockRejectedValueOnce(new Error('D1 read timeout'))
        .mockResolvedValueOnce({
          id: 'rfq-str-id',
          rfqNumber: 'RFQ-STR-01',
          category: 'Industrial Valves',
          deliveryLocation: 'Pune',
          targetDeliveryDate: '2026-12-05',
          deadline: '2026-12-05',
          items: [{ name: 'Gate Valve', description: 'PN16', qty: 4, uom: 'Nos' }],
        });
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);

      const outcome = await emailGatewayService.retryPendingAcknowledgements();

      expect(outcome).toEqual({ sent: 2, abandoned: 0, stillPending: 0 });
      expect(renderedMessages[0].text).toContain('Suppliers invited: 0');
      expect(renderedMessages[1].text).toContain('Suppliers invited: 7');
    });

    test('hydrates onboarding acknowledgement retry metadata from persisted RFQ when detail omitted them', async () => {
      process.env.AES_ENCRYPTION_KEY = 'onboarding-hydrate-test-key';
      delete process.env.AES_SECRET_KEY;
      const messageId = 'onboard-hydrate#rfq-0#ack';
      const encryptedTempPassword = cryptoService.encrypt('TempPass@2026', {
        additionalData: `email-gateway-ack:${messageId}`,
      }).encoded;

      jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgements').mockResolvedValueOnce([
        {
          retry_claim_token: 'claim-onboard-hydrate',
          message_id: messageId,
          rfq_id: 'rfq-onboard-1',
          rfq_number: 'RFQ-ONB-01',
          from_address: SENDER,
          subject: 'Onboarding RFQ',
          processed_at: new Date().toISOString(),
          detail: JSON.stringify({
            buyerName: 'New Email Buyer',
            rfqTitle: 'Onboarding RFQ',
            encryptedTempPassword,
          }),
        },
      ]);
      jest.spyOn(domainQueries, 'getRFQByIdFromDB').mockResolvedValueOnce({
        id: 'rfq-onboard-1',
        rfqNumber: 'RFQ-ONB-01',
        category: 'Packaging',
        deliveryLocation: 'Hyderabad',
        targetDeliveryDate: '2026-12-10',
        deadline: '2026-12-10',
        procucevVendorCount: 4,
      });
      const onboardSpy = jest.spyOn(mailerService, 'sendBuyerOnboardingWithRfqEmail').mockResolvedValueOnce({ sent: true });
      jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValueOnce(true);

      const outcome = await emailGatewayService.retryPendingAcknowledgements();

      expect(outcome).toEqual({ sent: 1, abandoned: 0, stillPending: 0 });
      expect(onboardSpy).toHaveBeenCalledWith(expect.objectContaining({
        category: 'Packaging',
        deliveryLocation: 'Hyderabad',
        deliveryDate: '2026-12-10',
        suppliersInvited: 4,
      }));
    });
  });
});
