'use strict';

const emailGatewayService = require('../src/services/emailGatewayService');
const emailIngestionService = require('../src/services/emailIngestionService');
const geminiService = require('../src/services/geminiService');
const mailerService = require('../src/services/mailerService');
const storeService = require('../src/services/storeService');
const pool = require('../src/db/pool');
const { EMAIL_GATEWAY_CONFIG, GEMINI_CONFIG } = require('../src/config/constants');
const { INGESTION_OUTCOME } = emailGatewayService;

describe('Email-to-RFQ Missing Details Validation & Buyer Confirmation Workflow', () => {
  let buyer;
  let matchingVendor;
  let gatewayConfig;

  beforeEach(() => {
    jest.clearAllMocks();
    storeService.reset();
    emailGatewayService.resetAutoReplyMemory();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

    buyer = storeService.addBuyerAccount({
      organizationName: 'Acme Manufacturing',
      corporateEmail: 'buyer@acme.com',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560001',
      subscriptionPlan: 'version_2',
    });

    matchingVendor = {
      id: 'vendor-blr-1',
      name: 'Bengaluru Fasteners Pvt Ltd',
      email: 'sales@blrfaster.com',
      category: 'Engineering Spares - Mechanical',
      minorCategory: 'Fasteners',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560001',
      status: 'Active',
      source: 'procucev_network',
    };
    storeService.vendors = [matchingVendor];

    gatewayConfig = emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ENABLED: 'true',
      EMAIL_GATEWAY_USER: 'rfq@procucev.com',
      EMAIL_GATEWAY_ADDRESS: 'rfq@procucev.com',
      STRICT_BUYER_RFQ_MAILBOX: 'rfq@procucev.com',
    });

    jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true, messageId: 'ack-1' });
    jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function buildRawEmail({ from, to = 'rfq@procucev.com', subject, body, messageId }) {
    return Buffer.from(
      [
        `From: ${from}`,
        `To: ${to}`,
        `Subject: ${subject}`,
        `Message-ID: ${messageId || `<msg-${Date.now()}-${Math.random()}@acme.com>`}`,
        'Content-Type: text/plain; charset="utf-8"',
        '',
        body,
      ].join('\r\n'),
      'utf8'
    );
  }

  test('applies defaults (Qty=1, UOM=NOS, Spec=Item Description), holds vendor notifications, and requests buyer confirmation when quantity is missing', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      category: 'Engineering Spares - Mechanical',
      lineItems: [
        {
          itemName: 'Stainless Steel Hex Bolt M12',
          itemDescription: 'Stainless Steel Hex Bolt M12 Grade 304',
          quantity: null,
          unit: '',
          technicalSpecs: '',
        },
      ],
    });

    const notifySpy = jest.spyOn(storeService, 'notifyVendorsOfNewRFQ');
    const emailVendorsSpy = jest.spyOn(storeService, 'emailRFQToMatchedVendors');

    const raw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: 'RFQ for Hex Bolts',
      body: 'Please quote for Stainless Steel Hex Bolt M12.',
    });

    const result = await emailGatewayService.processMessage(raw, gatewayConfig);

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(result.rfq).toBeDefined();
    expect(result.rfq.pendingBuyerConfirmation).toBe(true);
    expect(result.rfq.buyerConfirmationStatus).toBe('pending');
    expect(result.rfq.status).toBe(EMAIL_GATEWAY_CONFIG.PENDING_BUYER_CONFIRMATION_STATUS);
    expect(result.rfq.assignedVendors || []).toHaveLength(0);

    const entity = result.rfq.extractedEntities[0];
    expect(entity.quantity).toBe(1);
    expect(entity.unit).toBe('Nos');
    expect(entity.technicalSpecs).toBe('Stainless Steel Hex Bolt M12 Grade 304');

    // No vendor notifications or emails sent yet
    expect(notifySpy).not.toHaveBeenCalled();
    expect(emailVendorsSpy).not.toHaveBeenCalled();

    // Buyer acknowledgement sent with pendingBuyerConfirmation flag
    expect(mailerService.sendRfqAcknowledgementEmail).toHaveBeenCalledTimes(1);
    expect(mailerService.sendRfqAcknowledgementEmail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: 'buyer@acme.com',
        rfqNumber: result.rfq.rfqNumber,
        pendingBuyerConfirmation: true,
      })
    );
  });

  test('updates RFQ fields and dispatches to eligible vendors when buyer replies within 1 hour', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      category: 'Engineering Spares - Mechanical',
      lineItems: [
        {
          itemName: 'Stainless Steel Hex Bolt M12',
          itemDescription: 'Stainless Steel Hex Bolt M12 Grade 304',
          quantity: null,
          unit: '',
          technicalSpecs: '',
        },
      ],
    });

    const initialRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: 'RFQ for Hex Bolts',
      body: 'Please quote for Stainless Steel Hex Bolt M12.',
    });
    const createdRes = await emailGatewayService.processMessage(initialRaw, gatewayConfig);
    const rfqNumber = createdRes.rfq.rfqNumber;

    const notifySpy = jest.spyOn(storeService, 'notifyVendorsOfNewRFQ');
    const emailVendorsSpy = jest.spyOn(storeService, 'emailRFQToMatchedVendors');

    const replyRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: `Re: [Action Required: Confirm RFQ Details] ${rfqNumber}`,
      body: 'Confirmed. Quantity: 250\nUOM: PCS\nSpecification: SS304 M12x60mm Full Thread',
    });

    const replyRes = await emailGatewayService.processMessage(replyRaw, gatewayConfig);

    expect(replyRes.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(replyRes.rfq.pendingBuyerConfirmation).toBe(false);
    expect(replyRes.rfq.buyerConfirmationStatus).toBe('confirmed');
    expect(replyRes.rfq.status).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_STATUS);

    const updatedEntity = replyRes.rfq.extractedEntities[0];
    expect(updatedEntity.quantity).toBe(250);
    expect(updatedEntity.unit).toBe('PCS');
    expect(updatedEntity.technicalSpecs).toBe('SS304 M12x60mm Full Thread');

    expect(replyRes.rfq.assignedVendors.some((v) => v.id === matchingVendor.id)).toBe(true);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(emailVendorsSpy).toHaveBeenCalledTimes(1);
  });

  test('does not dispatch to vendors when buyer replies after the 1-hour confirmation window expires', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      category: 'Engineering Spares - Mechanical',
      lineItems: [
        {
          itemName: 'Gate Valve 2 Inch',
          itemDescription: 'Cast Iron Gate Valve 2 Inch',
          quantity: null,
          unit: '',
          technicalSpecs: '',
        },
      ],
    });

    const initialRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: 'RFQ for Gate Valve',
      body: 'Need Cast Iron Gate Valve 2 Inch.',
    });
    const createdRes = await emailGatewayService.processMessage(initialRaw, gatewayConfig);
    const rfq = storeService.updateRFQ(createdRes.rfq.id, {
      buyerConfirmationDeadline: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });

    const notifySpy = jest.spyOn(storeService, 'notifyVendorsOfNewRFQ');
    const emailVendorsSpy = jest.spyOn(storeService, 'emailRFQToMatchedVendors');

    const lateReplyRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: `Re: ${rfq.rfqNumber}`,
      body: 'Quantity: 10\nUOM: NOS',
    });
    const lateRes = await emailGatewayService.processMessage(lateReplyRaw, gatewayConfig);

    expect(lateRes.rfq.buyerConfirmationStatus).toBe('expired');
    expect(lateRes.rfq.pendingBuyerConfirmation).toBe(true);
    expect(notifySpy).not.toHaveBeenCalled();
    expect(emailVendorsSpy).not.toHaveBeenCalled();
  });

  test('preserves existing workflow unchanged when quantity is provided in the buyer email', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      category: 'Engineering Spares - Mechanical',
      lineItems: [
        {
          itemName: 'Stainless Steel Hex Bolt M12',
          quantity: 100,
          unit: 'PCS',
          technicalSpecs: 'Grade 304',
        },
      ],
    });

    const notifySpy = jest.spyOn(storeService, 'notifyVendorsOfNewRFQ');
    const emailVendorsSpy = jest.spyOn(storeService, 'emailRFQToMatchedVendors');

    const raw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: 'RFQ for 100 Hex Bolts',
      body: 'Please quote for 100 PCS Stainless Steel Hex Bolt M12 Grade 304.',
    });

    const result = await emailGatewayService.processMessage(raw, gatewayConfig);

    expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(result.rfq.pendingBuyerConfirmation).toBeUndefined();
    expect(result.rfq.status).toBe(EMAIL_GATEWAY_CONFIG.INGESTED_STATUS);
    expect(notifySpy).toHaveBeenCalledTimes(1);
    expect(emailVendorsSpy).toHaveBeenCalledTimes(1);
    expect(mailerService.sendRfqAcknowledgementEmail).toHaveBeenCalledWith(
      expect.not.objectContaining({ pendingBuyerConfirmation: true })
    );
  });

  test('confirms with defaults when buyer replies without overriding fields, and handles DB-backed auto-assignment', async () => {
    jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
      status: geminiService.EXTRACTION_STATUS.SUCCESS,
      category: 'Engineering Spares - Mechanical',
      lineItems: [
        { itemName: 'Flange Gasket', itemDescription: 'PTFE Flange Gasket', quantity: null, unit: '', technicalSpecs: '' },
        { itemName: 'Bolt Set', quantity: 10, unit: 'PCS', technicalSpecs: 'M10' },
      ],
    });

    const initialRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: 'RFQ for Gasket and Bolts',
      body: 'Need PTFE Flange Gasket and 10 PCS Bolt Set.',
    });
    const createdRes = await emailGatewayService.processMessage(initialRaw, gatewayConfig);

    // Confirm with no field overrides ("Confirmed") and DB storage enabled during confirmation dispatch
    const cachedRfq = storeService.getRFQById(createdRes.rfq.id);
    jest.spyOn(storeService, 'updateRFQDurably').mockImplementation(async (id, patch) => {
      pool.hasStorage.mockReturnValue(true);
      return { ...cachedRfq, ...patch };
    });
    const assignDbSpy = jest.spyOn(storeService, 'autoAssignVendorsFromDB').mockRejectedValue(new Error('DB assign transient'));

    const replyRaw = buildRawEmail({
      from: 'buyer@acme.com',
      subject: `Re: ${createdRes.rfq.rfqNumber}`,
      body: 'Confirmed, please proceed.',
    });
    const replyRes = await emailGatewayService.processMessage(replyRaw, gatewayConfig);

    expect(replyRes.status).toBe(INGESTION_OUTCOME.INGESTED);
    expect(replyRes.rfq.pendingBuyerConfirmation).toBe(false);
    expect(replyRes.rfq.extractedEntities[0].quantity).toBe(1);
    expect(replyRes.rfq.extractedEntities[1].quantity).toBe(10);
    expect(assignDbSpy).toHaveBeenCalled();
  });

  test('processes Industrial Safety Gloves email without Qty/UOM/Spec end-to-end through geminiService email tier', async () => {
    const prevKey = GEMINI_CONFIG.API_KEY;
    GEMINI_CONFIG.API_KEY = 'test-gemini-key';
    const originalFetch = global.fetch;
    let capturedSystemPrompt = '';

    global.fetch = jest.fn(async (_url, init) => {
      const parsedBody = JSON.parse(init.body);
      capturedSystemPrompt = parsedBody.system_instruction?.parts?.[0]?.text || '';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      documentTitle: 'Industrial Safety Gloves',
                      category: 'Safety Equipment & PPE',
                      majorCategory: 'Safety Equipment & PPE',
                      minorCategory: 'Personal Protective Equipment',
                      deliveryLocation: 'Ahmedabad, Gujarat, 380001',
                      deliveryCity: 'Ahmedabad',
                      deliveryState: 'Gujarat',
                      deliveryPincode: '380001',
                      items: [['Industrial Safety Gloves', null, null, null, null, null, 'Personal Protective Equipment']],
                    }),
                  },
                ],
              },
            },
          ],
        }),
      };
    });

    const notifySpy = jest.spyOn(storeService, 'notifyVendorsOfNewRFQ');
    const emailVendorsSpy = jest.spyOn(storeService, 'emailRFQToMatchedVendors');

    try {
      const raw = buildRawEmail({
        from: 'buyer@acme.com',
        subject: 'RFQ – Industrial Safety Gloves',
        body: [
          'Hi Team,',
          '',
          'We need a quotation for the following product.',
          '',
          'Item Description: Industrial Safety Gloves',
          '',
          'Delivery Location: Ahmedabad, Gujarat, 380001',
          '',
          'Please share your best price.',
          '',
          'Regards,',
          'Test Buyer',
        ].join('\n'),
      });

      const result = await emailGatewayService.processMessage(raw, gatewayConfig);

      expect(capturedSystemPrompt).toContain('even if quantity, unit of measure (UOM), or specification is missing');
      expect(result.status).toBe(INGESTION_OUTCOME.INGESTED);
      expect(result.rfq).toBeDefined();
      expect(result.rfq.pendingBuyerConfirmation).toBe(true);
      expect(result.rfq.buyerConfirmationStatus).toBe('pending');
      expect(result.rfq.deliveryPincode).toBe('380001');

      const entity = result.rfq.extractedEntities[0];
      expect(entity.itemName).toBe('Industrial Safety Gloves');
      expect(entity.quantity).toBe(1);
      expect(entity.unit).toBe('Nos');
      expect(entity.technicalSpecs).toBe('Industrial Safety Gloves');

      expect(notifySpy).not.toHaveBeenCalled();
      expect(emailVendorsSpy).not.toHaveBeenCalled();
      expect(mailerService.sendRfqNotCreatedEmail).not.toHaveBeenCalled();
      expect(mailerService.sendRfqAcknowledgementEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          pendingBuyerConfirmation: true,
          rfqNumber: result.rfq.rfqNumber,
        })
      );
    } finally {
      global.fetch = originalFetch;
      GEMINI_CONFIG.API_KEY = prevKey;
    }
  });
});
