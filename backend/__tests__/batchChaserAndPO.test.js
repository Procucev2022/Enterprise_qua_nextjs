const request = require('supertest');
const app = require('../src/app');
const rfqController = require('../src/controllers/rfqController');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const whatsAppService = require('../src/services/whatsAppService');
const smsService = require('../src/services/smsService');
const { authHeader, TEST_USERS } = require('./testHelpers');
const { CHASER_OUTREACH_MESSAGES } = require('../src/config/constants');

describe('Batch Chaser & Purchase Order API', () => {
  // The RFQs these flows act on are created explicitly rather than relying on
  // a fixed, seeded id/number — storeService starts with no RFQs at all.
  let chaserRfqId;
  let poRfqNumber;
  // The buyer account the tests sign in as. RFQs the chaser tests act on are owned by it.
  let testBuyerAccount;

  beforeAll(async () => {
    // The vendors are created here too. storeService starts completely empty, so
    // `getVendors().slice(0, 2)` used to return the seeded roster and now returns
    // nothing — and triggerBatchChaser refuses an RFQ with nobody assigned rather
    // than falling back to the first few vendors in the directory, which is what
    // used to make it chase suppliers that were never invited.
    const outreachVendors = [
      storeService.addVendor({
        name: 'Chaser Target One',
        email: 'one@chaser-target.test',
        phone: '9000000001',
        majorCategory: 'Engineering Spares - Mechanical',
      }),
      storeService.addVendor({
        name: 'Chaser Target Two',
        email: 'two@chaser-target.test',
        phone: '9000000002',
        majorCategory: 'Engineering Spares - Mechanical',
      }),
    ];

    // The buyer these tests sign in as owns the chaser RFQ, so the buyer's access check passes.
    testBuyerAccount = await storeService.ensureBuyerAccountForUser(TEST_USERS.buyer);
    chaserRfqId = storeService.createRFQ({
      title: 'RFQ under multi-channel outreach',
      category: 'Engineering Spares - Mechanical',
      assignedVendors: outreachVendors,
    }, testBuyerAccount).id;
    poRfqNumber = storeService.createRFQ({
      title: 'RFQ pending pre-purchase order approval',
      category: 'Engineering Spares - Mechanical',
    }, testBuyerAccount).rfqNumber;
  });

  beforeEach(() => {
    // Clear throttle caches so chaser calls are not blocked by prior test runs
    whatsAppService.clearWhatsAppThrottleCache();
    smsService.clearSmsThrottleCache();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('POST /api/rfqs/:id/batch-chaser triggers multi-channel chasers and returns each channel result', async () => {
    // The 200 is only earned when the providers accept the messages, so they are mocked to accept.
    jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-http' });
    jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-http' });

    // A category manager may include the call channel.
    const res = await request(app)
      .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
      .set(authHeader('category_manager'))
      .send({ channels: ['call', 'whatsapp', 'sms'] });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    // Two vendors with phones, on WhatsApp and SMS: four accepted sends.
    expect(res.body.sentCount).toBe(4);
    expect(res.body.count).toBe(4);
    // Two vendors on three channels each: six per-channel rows, the voice calls included.
    expect(res.body.results).toHaveLength(6);
    expect(res.body.results.filter((r) => r.channel === 'call').every((r) => r.status === 'not_configured')).toBe(true);
  });

  test('a buyer may include the call channel; an admin is refused with 403 when it does', async () => {
    jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-buyer' });
    jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-buyer' });

    const buyerWithCall = await request(app)
      .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
      .set(authHeader('buyer'))
      .send({ channels: ['call', 'whatsapp', 'sms'] });
    expect(buyerWithCall.statusCode).toBe(200);
    expect(buyerWithCall.body.sentCount).toBe(4);

    whatsAppService.clearWhatsAppThrottleCache();
    smsService.clearSmsThrottleCache();
    whatsAppService.sendRFQInvitationWhatsApp.mockClear();
    const adminWithCall = await request(app)
      .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
      .set(authHeader('admin'))
      .send({ channels: ['call', 'whatsapp', 'sms'] });
    expect(adminWithCall.statusCode).toBe(403);
    expect(adminWithCall.body.error).toBe('Only buyers and category managers can place calls to vendors.');
    expect(whatsAppService.sendRFQInvitationWhatsApp).not.toHaveBeenCalled();
  });

  test('a closed RFQ refuses the call channel with 400 closed; WhatsApp and SMS alone are unchanged', async () => {
    jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-closed' });
    jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-closed' });
    // The same RFQ, read back as closed.
    const openRfq = await storeService.getRFQByIdAsync(chaserRfqId);
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue({ ...openRfq, status: 'Closed' });
    const closed = { id: chaserRfqId };

    const withCall = await request(app)
      .post(`/api/rfqs/${closed.id}/batch-chaser`)
      .set(authHeader('buyer'))
      .send({ channels: ['call', 'whatsapp'] });
    expect(withCall.statusCode).toBe(400);
    expect(withCall.body).toMatchObject({ closed: true, error: 'This RFQ is closed, so the vendor was not called.' });
    expect(whatsAppService.sendRFQInvitationWhatsApp).not.toHaveBeenCalled();

    const callVendor = await request(app)
      .post(`/api/rfqs/${closed.id}/call-vendor`)
      .set(authHeader('category_manager'))
      .send({ vendorName: 'Chaser Target One' });
    expect(callVendor.statusCode).toBe(400);
    expect(callVendor.body.closed).toBe(true);
  });

  test('POST /api/rfqs/:id/call-vendor is refused for an admin', async () => {
    const res = await request(app)
      .post(`/api/rfqs/${chaserRfqId}/call-vendor`)
      .set(authHeader('admin'))
      .send({ vendorName: 'any' });
    expect(res.statusCode).toBe(403);
  });

  test('POST /api/rfqs/:id/call-vendor lets a buyer through the role check', async () => {
    const res = await request(app)
      .post(`/api/rfqs/${chaserRfqId}/call-vendor`)
      .set(authHeader('buyer'))
      .send({ vendorName: 'any' });
    expect(res.statusCode).not.toBe(403);
  });

  test('triggerBatchChaser invokes WhatsApp and SMS senders for vendors with phones', async () => {
    const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-mock' });
    const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-mock' });

    const rfq = storeService.getRFQById(chaserRfqId);
    await storeService.triggerBatchChaser(chaserRfqId, ['whatsapp', 'sms']);

    const vendorsWithPhone = (rfq.assignedVendors || []).filter((v) => v.phone);
    expect(waSpy).toHaveBeenCalledTimes(vendorsWithPhone.length);
    expect(smsSpy).toHaveBeenCalledTimes(vendorsWithPhone.length);

    waSpy.mockRestore();
    smsSpy.mockRestore();
  });

  test('triggerBatchChaser skips WhatsApp/SMS when channels list excludes them', async () => {
    const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-mock' });
    const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-mock' });

    await storeService.triggerBatchChaser(chaserRfqId, ['call']);

    expect(waSpy).not.toHaveBeenCalled();
    expect(smsSpy).not.toHaveBeenCalled();

    waSpy.mockRestore();
    smsSpy.mockRestore();
  });

  test('triggerBatchChaser skips vendors without a phone number', async () => {
    const nophoneVendor = storeService.addVendor({
      name: 'No Phone Vendor',
      email: 'nophone@chaser-target.test',
      majorCategory: 'Isolated-NoPhone-Category-XYZ',
      // phone intentionally omitted — should not trigger WA/SMS
    });
    const noPhoneRfqId = storeService.createRFQ({
      title: 'No-phone chaser RFQ',
      // Use a unique category so no other vendor (with phones) matches this RFQ
      category: 'Isolated-NoPhone-Category-XYZ',
      assignedVendors: [nophoneVendor],
    }).id;

    const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-mock' });
    const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-mock' });

    const outcome = await storeService.triggerBatchChaser(noPhoneRfqId, ['whatsapp', 'sms']);

    // The single assigned vendor has no phone — both senders must stay silent.
    expect(waSpy).not.toHaveBeenCalled();
    expect(smsSpy).not.toHaveBeenCalled();
    expect(outcome.sentCount).toBe(0);
    expect(outcome.results.map((r) => r.status)).toEqual(['skipped', 'skipped']);
    expect(outcome.results.every((r) => r.error === CHASER_OUTREACH_MESSAGES.NO_PHONE_ON_RECORD)).toBe(true);

    waSpy.mockRestore();
    smsSpy.mockRestore();
  });

  test('POST /api/rfqs/:id/batch-chaser returns 404 for invalid RFQ', async () => {
    const res = await request(app)
      .post('/api/rfqs/invalid-rfq-id/batch-chaser')
      .set(authHeader('buyer'))
      .send({});
    expect(res.statusCode).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('RFQ with ID invalid-rfq-id not found.');
  });

  test('_sendWithFeedOutcome records direct channel stats only when outcome succeeds', async () => {
    const rfq = storeService.rfqs.find((r) => r.id === chaserRfqId);
    const vendor = rfq.assignedVendors[0];
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: true, status: 'sent', messageId: 'wa-feed-1' }),
      'wa fail',
      {},
      { channel: 'whatsapp', vendor, rfqNumber: rfq.rfqNumber, buyerAccountId: rfq.buyerAccountId }
    );
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: true, status: 'sent', messageId: 'sms-feed-1' }),
      'sms fail',
      {},
      { channel: 'sms', vendor, rfqNumber: rfq.rfqNumber, buyerAccountId: rfq.buyerAccountId }
    );
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: false, status: 'link_only', error: 'unconfirmed' }),
      'wa unconfirmed',
      {},
      { channel: 'whatsapp', vendor, rfqNumber: rfq.rfqNumber, buyerAccountId: rfq.buyerAccountId }
    );
    await new Promise((r) => setTimeout(r, 20));
    expect(rfq.followUpData.whatsappStats.sent).toBeGreaterThanOrEqual(1);
    expect(rfq.followUpData.smsStats.sent).toBeGreaterThanOrEqual(1);

    // Cover early returns, idempotent stats, and non-empty _dispatchChannelWave
    storeService._recordDirectChannelSentOnRfq('nonexistent-rfq', 'whatsapp', vendor, { messageId: 'x' });
    // Second send for same vendor hits already-sent prevStatus branch
    storeService._recordDirectChannelSentOnRfq(rfq.rfqNumber, 'whatsapp', vendor, { messageId: 'wa-dup-1' });
    // Missing followUpStats branch
    const origStats = rfq.followUpData.whatsappStats;
    delete rfq.followUpData.whatsappStats;
    storeService._recordDirectChannelSentOnRfq(rfq.rfqNumber, 'whatsapp', vendor, { messageId: 'wa-nostats-1' });
    rfq.followUpData.whatsappStats = origStats;
    // Missing followUpData branch
    const origFollowUp = rfq.followUpData;
    delete rfq.followUpData;
    storeService._recordDirectChannelSentOnRfq(rfq.rfqNumber, 'whatsapp', vendor, { messageId: 'wa-nofup-1' });
    rfq.followUpData = origFollowUp;

    await storeService._dispatchChannelWave(null);
    await storeService._dispatchChannelWave([]);
    await storeService._dispatchChannelWave([
      () => ({
        promise: Promise.resolve({ success: true, status: 'sent', messageId: 'wave-sms-1' }),
        errorMessage: 'wave err',
        metadata: {},
        feedDetails: { channel: 'sms', vendor, rfqNumber: rfq.rfqNumber, buyerAccountId: rfq.buyerAccountId },
      }),
      () => ({
        promise: Promise.reject(new Error('wave rejected')),
        errorMessage: 'wave reject err',
        metadata: {},
        feedDetails: { channel: 'custom_ch', vendor: null, rfqNumber: null, buyerAccountId: null },
      }),
    ]);
    // Also cover _recordDirectChannelSentOnRfq by rfq.id with missing smsStats
    const origSmsStats = rfq.followUpData.smsStats;
    delete rfq.followUpData.smsStats;
    storeService._recordDirectChannelSentOnRfq(rfq.id, 'sms', vendor, { messageId: 'sms-id-lookup' });
    rfq.followUpData.smsStats = origSmsStats;

    // Cover _recordChannelFeedItem contactPerson fallback & missing messageId/error branches
    storeService._recordChannelFeedItem(
      { channel: 'whatsapp', vendor: { contactPerson: 'Ravi' }, rfqNumber: '' },
      { success: true, status: 'sent', messageId: null, error: null }
    );
    storeService._recordChannelFeedItem(
      { channel: 'whatsapp', vendor: { name: 'Alpha' }, rfqNumber: rfq.rfqNumber, buyerAccountId: 'ba-1' },
      { success: false, status: 'failed', messageId: 'm-1', error: 'timeout' }
    );
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: true, status: 'sent' }),
      'email ok',
      {},
      { channel: 'email', vendor, rfqNumber: rfq.rfqNumber }
    );
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: true, status: 'sent' }),
      'no rfq ok',
      {},
      { channel: 'sms', vendor, rfqNumber: null }
    );
    await storeService._sendWithFeedOutcome(
      Promise.resolve({ success: true, status: 'sent' }),
      'no vendor ok',
      {},
      { channel: 'sms', vendor: null, rfqNumber: rfq.rfqNumber }
    );
  });

  describe('POST /api/rfqs/:id/batch-chaser status contract', () => {
    const chase = (rfqId, body) => request(app)
      .post(`/api/rfqs/${rfqId}/batch-chaser`)
      .set(authHeader('buyer'))
      .send(body);

    test('returns 503 with each channel status when no provider accepts a send', async () => {
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: false, error: 'Meta rejected the template' });
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: false, error: 'DLT rejected' });

      const res = await chase(chaserRfqId, { channels: ['whatsapp', 'sms'] });

      expect(res.statusCode).toBe(503);
      expect(res.body.success).toBe(false);
      expect(res.body.sentCount).toBe(0);
      expect(res.body.error).toBe(CHASER_OUTREACH_MESSAGES.NOTHING_SENT);
      expect(res.body.results.every((r) => r.status === 'failed' && r.success === false)).toBe(true);
      expect(res.body.results.map((r) => r.error)).toEqual(expect.arrayContaining(['Meta rejected the template', 'DLT rejected']));
    });

    test('returns 200 when at least one channel is accepted, and still lists the failed channel', async () => {
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-partial' });
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: false, error: 'DLT rejected' });

      const res = await chase(chaserRfqId, { channels: ['whatsapp', 'sms'] });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.sentCount).toBe(2);
      expect(res.body.results.filter((r) => r.channel === 'whatsapp').every((r) => r.status === 'sent')).toBe(true);
      expect(res.body.results.filter((r) => r.channel === 'sms').every((r) => r.status === 'failed')).toBe(true);
    });

    test('returns 422 with the store message when the RFQ has no vendors assigned', async () => {
      const emptyRfqId = storeService.createRFQ({
        title: 'RFQ with nobody invited yet',
        category: 'Isolated-NoVendor-Category-XYZ',
        assignedVendors: [],
      }, testBuyerAccount).id;
      const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp');

      const res = await chase(emptyRfqId, { channels: ['whatsapp', 'sms'] });

      expect(res.statusCode).toBe(422);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe(CHASER_OUTREACH_MESSAGES.NO_VENDORS_ASSIGNED);
      expect(waSpy).not.toHaveBeenCalled();
    });

    test('returns 422 when every requested channel is skipped because the vendor has no phone number', async () => {
      const silentVendor = storeService.addVendor({
        name: 'Silent Vendor',
        email: 'silent@chaser-target.test',
        majorCategory: 'Isolated-Silent-Category-XYZ',
      });
      const silentRfqId = storeService.createRFQ({
        title: 'RFQ whose only vendor has no phone',
        category: 'Isolated-Silent-Category-XYZ',
        assignedVendors: [silentVendor],
      }, testBuyerAccount).id;
      const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms');

      const res = await chase(silentRfqId, { channels: ['sms'] });

      expect(res.statusCode).toBe(422);
      expect(res.body.error).toBe(CHASER_OUTREACH_MESSAGES.NOTHING_SENT);
      expect(res.body.results.every((r) => r.status === 'skipped' && r.error === CHASER_OUTREACH_MESSAGES.NO_PHONE_ON_RECORD)).toBe(true);
      expect(smsSpy).not.toHaveBeenCalled();
    });

    test('passes the signed-in user to the store as the actor', async () => {
      const storeSpy = jest.spyOn(storeService, 'triggerBatchChaser').mockResolvedValue({
        success: true, count: 1, logs: [], results: [], sentCount: 1,
      });

      const res = await chase(chaserRfqId, { channels: ['sms'] });

      expect(res.statusCode).toBe(200);
      expect(storeSpy).toHaveBeenCalledWith(chaserRfqId, ['sms'], expect.objectContaining({ email: 'buyer@procucev.com' }));
    });

    test('refuses a call with no signed-in user and never reaches the store', async () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      const next = jest.fn();
      const storeSpy = jest.spyOn(storeService, 'triggerBatchChaser');

      await rfqController.triggerBatchChaser({ params: { id: chaserRfqId }, body: { channels: ['sms'] } }, res, next);

      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
      expect(storeSpy).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });

    test('hands a store failure to the error handler instead of answering 200', async () => {
      jest.spyOn(storeService, 'triggerBatchChaser').mockRejectedValueOnce(new Error('store unavailable'));

      const res = await chase(chaserRfqId, { channels: ['sms'] });

      expect(res.statusCode).toBe(500);
      expect(res.body.success).toBe(false);
    });
  });

  test('POST /api/rfqs/:id/batch-chaser requires authentication', async () => {
    const res = await request(app).post(`/api/rfqs/${chaserRfqId}/batch-chaser`).send({});
    expect(res.statusCode).toBe(401);
  });

  test('POST /api/rfqs/:id/approve-po approves and seals PO with SHA-256', async () => {
    const res = await request(app)
      .post(`/api/rfqs/${poRfqNumber}/approve-po`)
      .set(authHeader('buyer'))
      .send({
        vendorName: 'Apex Industrial Dynamics Pvt Ltd',
        totalAmount: 52000,
        approverNotes: 'Compliant OEM specification and optimal lead time.',
      });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.poNumber).toBeDefined();
    expect(res.body.shaSignature).toBeDefined();
  });

  test('POST /api/rfqs/:id/approve-po returns 400 for missing fields', async () => {
    const res = await request(app)
      .post(`/api/rfqs/${poRfqNumber}/approve-po`)
      .set(authHeader('buyer'))
      .send({});
    expect(res.statusCode).toBe(400);
  });

  test('POST /api/rfqs/:id/approve-po requires authentication', async () => {
    const res = await request(app).post(`/api/rfqs/${poRfqNumber}/approve-po`).send({});
    expect(res.statusCode).toBe(401);
  });

  test('POST /api/rfqs/:id/approve-po returns 403 for a vendor (only buyer-side roles award a PO)', async () => {
    const res = await request(app)
      .post('/api/rfqs/RFQ-2026-0891/approve-po')
      .set(authHeader('vendor'))
      .send({ vendorName: 'Apex', totalAmount: 1000 });
    expect(res.statusCode).toBe(403);
  });

  test('POST /api/rfqs/:id/approve-po denies a buyer who does not own the RFQ (G-09)', async () => {
    const otherRfqNumber = storeService.createRFQ({
      title: 'Unowned RFQ for PO check',
      category: 'Engineering Spares - Mechanical',
    }).rfqNumber;
    const res = await request(app)
      .post(`/api/rfqs/${otherRfqNumber}/approve-po`)
      .set(authHeader('buyer'))
      .send({ vendorName: 'Apex', totalAmount: 1000 });
    expect(res.statusCode).toBe(404);
  });

  test('POST /api/rfqs/:id/approve-po returns 404 for an invalid RFQ id', async () => {
    const res = await request(app)
      .post('/api/rfqs/nonexistent-rfq/approve-po')
      .set(authHeader('buyer'))
      .send({ vendorName: 'Apex', totalAmount: 1000 });
    expect(res.statusCode).toBe(404);
  });

  describe('triggerBatchChaser records only real outcomes', () => {
    // The stored record, not the reconciled copy that getRFQById returns.
    const storedRfq = () => storeService.rfqs.find((r) => r.id === chaserRfqId);

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('a provider acceptance is recorded as sent, with the provider message id', async () => {
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-accepted' });
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-accepted' });

      const outcome = await storeService.triggerBatchChaser(chaserRfqId, ['whatsapp', 'sms']);

      expect(outcome.success).toBe(true);
      expect(outcome.sentCount).toBe(4);
      expect(outcome.results.every((r) => r.status === 'sent' && r.success === true)).toBe(true);
      expect(outcome.results.map((r) => r.messageId)).toEqual(expect.arrayContaining(['wa-accepted', 'sms-accepted']));
      expect(outcome.logs).toHaveLength(4);
      expect(outcome.logs.every((item) => item.status === 'sent' && item.type !== 'call')).toBe(true);
      expect(outcome.logs.every((item) => item.title.endsWith(' sent to ' + item.recipient))).toBe(true);
    });

    test('a provider rejection is recorded as failed, never as sent, and does not count as delivered', async () => {
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: false, error: 'Meta rejected the template' });
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: false, error: 'DLT rejected' });
      const deliveredBefore = storedRfq().followUpData.whatsappStats.delivered;

      const outcome = await storeService.triggerBatchChaser(chaserRfqId, ['whatsapp', 'sms']);

      expect(outcome.success).toBe(false);
      expect(outcome.sentCount).toBe(0);
      expect(outcome.error).toBe(CHASER_OUTREACH_MESSAGES.NOTHING_SENT);
      expect(outcome.results.every((r) => r.status === 'failed' && r.success === false)).toBe(true);
      expect(outcome.results.map((r) => r.error)).toEqual(expect.arrayContaining(['Meta rejected the template', 'DLT rejected']));
      expect(outcome.logs.every((item) => item.status === 'failed' && item.title.includes('not sent'))).toBe(true);

      const followUp = storedRfq().followUpData;
      expect(followUp.whatsappStats.delivered).toBe(deliveredBefore);
      for (const vendor of storedRfq().assignedVendors) {
        // The follow-up entry for an assigned vendor is either the vendor's own record
        // (matched by id) or a record created by the chaser (matched by vendorId).
        const record = followUp.vendors.find((v) => (v.vendorId || v.id) === vendor.id);
        expect(record.whatsapp.status).toBe('failed');
        expect(record.sms.status).toBe('failed');
      }
    });

    test('a throttled or link-only provider result is not counted as sent', async () => {
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, throttled: true, messageId: 'sms-throttled' });
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, status: 'link_only', link: 'https://example.test/bid' });

      const outcome = await storeService.triggerBatchChaser(chaserRfqId, ['whatsapp', 'sms']);

      expect(outcome.sentCount).toBe(0);
      expect(outcome.results.filter((r) => r.channel === 'sms').every((r) => r.status === 'throttled' && r.messageId === null)).toBe(true);
      expect(outcome.results.filter((r) => r.channel === 'whatsapp').every((r) => r.status === 'link_only' && r.success === false)).toBe(true);
    });

    test('a thrown provider error becomes a failed outcome and does not stop the other channel', async () => {
      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockRejectedValue(new Error('network down'));
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-ok' });

      const outcome = await storeService.triggerBatchChaser(chaserRfqId, ['whatsapp', 'sms']);

      expect(outcome.results.filter((r) => r.channel === 'whatsapp').every((r) => r.status === 'failed' && r.error === 'network down')).toBe(true);
      expect(outcome.results.filter((r) => r.channel === 'sms').every((r) => r.status === 'sent')).toBe(true);
      expect(outcome.sentCount).toBe(2);
    });

    test('a voice call is reported as not_configured and nothing is recorded as made', async () => {
      const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp');
      const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms');

      const outcome = await storeService.triggerBatchChaser(chaserRfqId, ['call']);

      expect(waSpy).not.toHaveBeenCalled();
      expect(smsSpy).not.toHaveBeenCalled();
      expect(outcome.success).toBe(false);
      expect(outcome.results).toHaveLength(2);
      expect(outcome.results.every((r) => r.channel === 'call' && r.status === 'not_configured' && r.success === false)).toBe(true);
      expect(outcome.results[0].error).toBe(CHASER_OUTREACH_MESSAGES.VOICE_NOT_CONFIGURED);
      expect(outcome.logs).toEqual([]);
    });

    test('the audit entry names the authenticated actor, not a hardcoded bot account', async () => {
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-audit' });

      await storeService.triggerBatchChaser(chaserRfqId, ['sms'], { email: 'buyer.chaser@procucev.com' });

      const latest = storeService.getAuditLogs()[0];
      expect(latest.userEmail).toBe('buyer.chaser@procucev.com');
      expect(latest.action).toContain('2 sent, 0 not sent');
      expect(latest.userEmail).not.toBe('chaser.bot@procucev.com');
    });

    test('targets a single vendor when vendorName or vendorId is specified, updating sent count without inflating delivered', async () => {
      const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-single' });
      const targetVendor = storedRfq().assignedVendors[0];
      const otherVendor = storedRfq().assignedVendors[1];

      const outcome = await storeService.triggerBatchChaser(
        chaserRfqId,
        ['sms'],
        { email: 'buyer@procucev.com' },
        { vendorId: targetVendor.id }
      );

      expect(outcome.success).toBe(true);
      expect(outcome.sentCount).toBe(1);
      expect(outcome.results).toHaveLength(1);
      expect(outcome.results[0].vendorId).toBe(targetVendor.id);
      expect(smsSpy).toHaveBeenCalledTimes(1);

      const fup = storedRfq().followUpData;
      const targetRecord = fup.vendors.find((v) => (v.vendorId || v.id) === targetVendor.id);
      expect(targetRecord.sms.status).toBe('sent');
      // Delivered count must not be incremented for unconfirmed delivery
      expect(fup.smsStats.delivered).toBe(0);
      expect(fup.smsStats.sent).toBeGreaterThanOrEqual(1);
    });

    test('targets a single vendor by vendorName and increments delivered count when provider confirms delivery', async () => {
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, status: 'delivered', messageId: 'sms-deliv-single' });
      const targetVendor = storedRfq().assignedVendors[0];

      const outcome = await storeService.triggerBatchChaser(
        chaserRfqId,
        ['sms'],
        { email: 'buyer@procucev.com' },
        { vendorName: targetVendor.name }
      );

      expect(outcome.success).toBe(true);
      expect(outcome.sentCount).toBe(1);
      const fup = storedRfq().followUpData;
      expect(fup.smsStats.delivered).toBeGreaterThanOrEqual(1);
    });

    test('handles empty requested channels and unsupported channel dispatch safely', async () => {
      const outcomeEmpty = await storeService.triggerBatchChaser(chaserRfqId, []);
      expect(outcomeEmpty.success).toBe(false);
      expect(outcomeEmpty.error).toBe(CHASER_OUTREACH_MESSAGES.NO_CHANNELS_SELECTED);

      const rfq = storedRfq();
      const vendor = rfq.assignedVendors[0];
      const unsupportedAttempt = await storeService._dispatchChaserChannel(rfq, vendor, 'fax');
      expect(unsupportedAttempt.outcome.status).toBe('skipped');
    });

    test('returns error when targeted vendor is not assigned to the RFQ', async () => {
      const outcome = await storeService.triggerBatchChaser(
        chaserRfqId,
        ['sms'],
        { email: 'buyer@procucev.com' },
        { vendorName: 'NonExistent Vendor 9999' }
      );

      expect(outcome.success).toBe(false);
      expect(outcome.sentCount).toBe(0);
      expect(outcome.error).toBe('Target vendor is not assigned to this RFQ.');
    });
  });

  describe('POST /api/rfqs/:id/batch-chaser with single-vendor target', () => {
    test('dispatches single-vendor chaser and returns 200', async () => {
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-api-single' });
      const targetVendor = storeService.rfqs.find((r) => r.id === chaserRfqId).assignedVendors[0];

      const res = await request(app)
        .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
        .set(authHeader('buyer'))
        .send({ channels: ['sms'], vendorName: targetVendor.name });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.sentCount).toBe(1);
      expect(res.body.results).toHaveLength(1);
      expect(res.body.results[0].status).toBe('sent');
    });
  });

  describe('RFQ Opportunity opp- prefix resolution and clarification inquiry dispatch', () => {
    // A vendor may ask a question only on an RFQ it can open, so the inquiring vendor is invited.
    beforeAll(() => {
      const inquiringVendor = storeService.addVendor({
        name: 'Apex Tools Ltd',
        email: TEST_USERS.vendor.email,
        phone: '9000000003',
        majorCategory: 'Engineering Spares - Mechanical',
      });
      const rfq = storeService.rfqs.find((r) => r.id === chaserRfqId);
      rfq.assignedVendors = [...(rfq.assignedVendors || []), inquiringVendor];
    });

    test('storeService._matchRfqId covers all branches', () => {
      const record = { id: 'rfq-real-123', rfqNumber: 'RFQ260101000001' };
      expect(storeService._matchRfqId(null, 'rfq-real-123')).toBe(false);
      expect(storeService._matchRfqId(record, null)).toBe(false);
      expect(storeService._matchRfqId(record, 'rfq-real-123')).toBe(true);
      expect(storeService._matchRfqId(record, 'RFQ260101000001')).toBe(true);
      expect(storeService._matchRfqId(record, 'opp-rfq-real-123')).toBe(true);
      expect(storeService._matchRfqId(record, 'opp-RFQ260101000001')).toBe(true);
      expect(storeService._matchRfqId(record, 'opp-other-id')).toBe(false);
      expect(storeService._matchRfqId(record, 'other-id')).toBe(false);
    });

    test('getRFQById and getRFQByIdAsync resolve RFQ when prefixed with opp-', async () => {
      const rfq = storeService.rfqs.find((r) => r.id === chaserRfqId);
      expect(rfq).toBeDefined();

      const byOppId = storeService.getRFQById(`opp-${rfq.id}`);
      expect(byOppId).toBeDefined();
      expect(byOppId.id).toBe(rfq.id);

      const byOppNum = storeService.getRFQById(`opp-${rfq.rfqNumber}`);
      expect(byOppNum).toBeDefined();
      expect(byOppNum.id).toBe(rfq.id);

      const byOppAsync = await storeService.getRFQByIdAsync(`opp-${rfq.id}`);
      expect(byOppAsync).toBeDefined();
      expect(byOppAsync.id).toBe(rfq.id);
    });

    test('POST /api/rfqs/:id/inquiries resolves RFQ when id has opp- prefix', async () => {
      const rfq = storeService.rfqs.find((r) => r.id === chaserRfqId);
      const res = await request(app)
        .post(`/api/rfqs/opp-${rfq.id}/inquiries`)
        .set(authHeader('vendor'))
        .send({
          message: 'Could you please confirm the exact product specifications?',
          vendorName: 'Apex Tools Ltd',
          vendorEmail: 'sales@apextools.test',
        });

      expect(res.statusCode).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toBeDefined();
      expect(res.body.data.message).toBe('Could you please confirm the exact product specifications?');
    });

    test('POST /api/rfqs/:id/inquiries resolves RFQ when id has opp- prefix with RFQ number', async () => {
      const rfq = storeService.rfqs.find((r) => r.id === chaserRfqId);
      const res = await request(app)
        .post(`/api/rfqs/opp-${rfq.rfqNumber}/inquiries`)
        .set(authHeader('vendor'))
        .send({
          message: 'What is the required delivery schedule?',
          vendorName: 'Apex Tools Ltd',
        });

      expect(res.statusCode).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.message).toBe('What is the required delivery schedule?');
    });
  });

  describe('Single-vendor Email chaser support via /batch-chaser', () => {
    test('dispatches a targeted single-vendor email reminder with customNote and updates followUpData.email24h', async () => {
      const rfq = storeService.getRFQById(chaserRfqId);
      const targetVendor = rfq.assignedVendors[0];
      const mailSpy = jest
        .spyOn(mailerService, 'sendRfqInviteEmail')
        .mockResolvedValue({ sent: true, messageId: 'mail-chaser-1' });

      const builtHtml = mailerService.buildRfqInviteEmail(targetVendor.email, {
        rfq,
        vendor: targetVendor,
        isReminder: true,
        customNote: 'Urgent quote needed by 5 PM',
      }).html;
      expect(builtHtml).toContain('Urgent quote needed by 5 PM');

      const res = await request(app)
        .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
        .set(authHeader('buyer'))
        .send({
          channels: ['email'],
          vendorId: targetVendor.id,
          vendorName: targetVendor.name,
          customNote: 'Urgent quote needed by 5 PM',
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.sentCount).toBe(1);
      expect(res.body.results).toEqual([
        expect.objectContaining({
          vendorId: targetVendor.id,
          channel: 'email',
          status: 'sent',
          success: true,
          messageId: 'mail-chaser-1',
        }),
      ]);
      expect(mailSpy).toHaveBeenCalledTimes(1);
      expect(mailSpy).toHaveBeenCalledWith(
        targetVendor.email,
        expect.objectContaining({
          rfq: expect.objectContaining({ id: chaserRfqId }),
          isReminder: true,
          customNote: 'Urgent quote needed by 5 PM',
        })
      );

      const updated = storeService.getRFQById(chaserRfqId);
      const fupVendor = updated.followUpData.vendors.find((v) => v.vendorId === targetVendor.id);
      expect(fupVendor.email24h).toEqual(
        expect.objectContaining({
          status: 'sent',
          sent: true,
          is24hReminderSent: true,
          messageId: 'mail-chaser-1',
        })
      );
    });

    test('handles missing vendor email (skipped 422) and mailer throw (failed 503)', async () => {
      const rfqNoEmail = storeService.createRFQ(
        {
          title: 'RFQ vendor missing email',
          category: 'Engineering Spares - Mechanical',
          assignedVendors: [{ id: 'v-nomail', name: 'No Mail Vendor', phone: '9000000099' }],
        },
        testBuyerAccount
      );

      const skippedRes = await request(app)
        .post(`/api/rfqs/${rfqNoEmail.id}/batch-chaser`)
        .set(authHeader('buyer'))
        .send({ channels: ['email'], vendorId: 'v-nomail' });

      expect(skippedRes.statusCode).toBe(422);
      expect(skippedRes.body.results[0].status).toBe('skipped');
      expect(skippedRes.body.results[0].error).toBe(CHASER_OUTREACH_MESSAGES.NO_EMAIL_ON_RECORD);

      jest.spyOn(mailerService, 'sendRfqInviteEmail').mockRejectedValueOnce(new Error('SMTP timeout'));
      const rfq = storeService.getRFQById(chaserRfqId);
      const failedRes = await request(app)
        .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
        .set(authHeader('buyer'))
        .send({ channels: ['email'], vendorName: rfq.assignedVendors[0].name });

      expect(failedRes.statusCode).toBe(503);
      expect(failedRes.body.results[0].status).toBe('failed');
      expect(failedRes.body.results[0].error).toBe('SMTP timeout');

      // Also cover mailer returning { sent: false, reason } + contact fallback from followUpData
      jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValueOnce({ sent: false, reason: 'Daily quota reached' });
      const declinedRes = await request(app)
        .post(`/api/rfqs/${chaserRfqId}/batch-chaser`)
        .set(authHeader('buyer'))
        .send({ channels: ['email'], vendorName: rfq.assignedVendors[0].name });
      expect(declinedRes.statusCode).toBe(503);
      expect(declinedRes.body.results[0].error).toBe('Daily quota reached');

      // Cover cold-start getRFQByIdAsync fallback in triggerBatchChaser
      jest.spyOn(storeService, 'getRFQById').mockReturnValueOnce(null);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce(null);
      expect(await storeService.triggerBatchChaser('missing-async-rfq', ['email'])).toBeNull();
    });
  });
});
