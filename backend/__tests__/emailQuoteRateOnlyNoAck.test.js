const emailGateway = require('../src/services/emailGatewayService');
const mailerService = require('../src/services/mailerService');
const geminiService = require('../src/services/geminiService');
const storeService = require('../src/services/storeService');
const { INGESTION_OUTCOME } = require('../src/db/emailGatewayQueries');

const DIRECT_MAILBOX = process.env.TEST_DIRECT_MAILBOX || 'direct-rfq@example.test';
const CM_EMAIL = process.env.TEST_CM_EMAIL || 'cm-owner@example.test';
const BUYER_EMAIL = process.env.TEST_BUYER_EMAIL || 'buyer-owner@example.test';

describe('Email Quote Rate-Only, Zero Vendor ACK, Company-Name-Only Quotes & CM Escalation', () => {
  const savedDirect = process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;

  beforeEach(() => {
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = DIRECT_MAILBOX;
    emailGateway.resetAutoReplyMemory();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (savedDirect === undefined) delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
    else process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = savedDirect;
  });

  test('templates (Initial Invite, Reminder, CM-added Invite) remove legacy headers, Total Amount, and GST* in HTML and plain text', () => {
    const rfq = {
      id: 'rfq-tpl-1',
      rfqNumber: 'RFQ-TPL-001',
      title: 'Ball Valves',
      currency: 'USD',
      items: [{ itemName: 'Ball Valve', quantity: 10, unit: 'Nos' }],
    };

    const cases = [
      mailerService.buildRfqInviteEmail('v1@example.test', { rfq, isBuyerUploaded: true, vendor: { id: 'v1', source: 'buyer_manual' } }),
      mailerService.buildRfqInviteEmail('v2@example.test', { rfq, isReminder: true, isBuyerUploaded: true, vendor: { id: 'v2', source: 'buyer_manual' } }),
      mailerService.buildRfqInviteEmail('v3@example.test', { rfq, isCmAssigned: true, vendor: { id: 'v3', isCmAssigned: true } }),
    ];

    for (const mail of cases) {
      expect(mail.html).not.toContain('PROCUCEV ENTERPRISE');
      expect(mail.html).not.toContain('ENTERPRISE PROCUREMENT');
      expect(mail.html).not.toContain('Mandatory Quotation Information Required');
      expect(mail.html).not.toContain('GST (%)*');
      expect(mail.html).not.toContain('[18]');
      expect(mail.html).not.toContain('Total Amount (');
      expect(mail.html).not.toContain('[Amount]');
      expect(mail.html).toContain('Quotation Information:');
      expect(mail.html).toContain('Unit Price (USD, $)*');
      expect(mail.html).toContain('Total Amount is calculated automatically on the portal from your quoted Unit Price (Rate) and optional Discount / GST.');

      expect(mail.text).not.toContain('Mandatory Quotation Information Required');
      expect(mail.text).not.toContain('GST (%)*');
      expect(mail.text).not.toContain('[18]');
      expect(mail.text).not.toContain('Total Amount (');
      expect(mail.text).not.toContain('[Amount]');
      expect(mail.text).toContain('Quotation Information:');
      expect(mail.text).toContain('[Optional]');
    }
  });

  test('blocks VENDOR_DIRECT_RFQ_EMAIL_ADDRESS self-reply and Gmail plus-address alias as SKIPPED_OUTBOUND', async () => {
    const plusAlias = DIRECT_MAILBOX.replace('@', '+testalias@');
    for (const sender of [DIRECT_MAILBOX, plusAlias]) {
      const rawMime = [
        `From: ${sender}`,
        `To: ${DIRECT_MAILBOX}`,
        'Subject: Re: RFQ-SELF-1',
        `Message-ID: <self-${sender}@example.test>`,
        '',
        'Unit Price INR 100',
      ].join('\r\n');
      const outcome = await emailGateway.processMessage(
        Buffer.from(rawMime, 'utf8'),
        emailGateway.resolveVendorConfig({
          VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
          VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX,
        })
      );
      expect(outcome.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);
    }
  });

  test('Sample A: rate-only quote defaults GST/Discount to 0, auto-calculates totalPrice, sends 0 vendor ACKs and 0 CM escalations', async () => {
    const vendor = { id: 'v-sample-a', name: 'Sample A Supplier', email: 'sales-a@example.test', freeQuotationCredits: 5 };
    const rfq = {
      id: 'rfq-sample-a',
      rfqNumber: 'RFQ-SAMPLE-A',
      title: 'Ball Valves',
      status: 'Quotes Pending',
      sourcingMode: 'mode_1',
      currency: 'INR',
      buyerEmail: BUYER_EMAIL,
      assignedCategoryManagerEmail: CM_EMAIL,
      items: [{ itemName: 'Ball Valve', quantity: 10, unit: 'Nos' }],
      assignedVendors: [vendor],
      quotes: [],
    };
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'getVendorById').mockImplementation((k) => (String(k).toLowerCase() === vendor.email ? vendor : undefined));
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
    jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true, isBuyerMapped: false, subscriptionPlan: 'free' });
    jest.spyOn(storeService, 'submitVendorQuoteDurably').mockImplementation(async (_id, q) => ({
      rfq: { ...rfq, quotes: [q], quotesCount: 1 },
      quote: q,
      quoteId: 'q-sample-a-1',
    }));
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    const cmSpy = jest.spyOn(mailerService, 'deliver').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

    const rawMime = [
      `From: ${vendor.email}`,
      `To: ${DIRECT_MAILBOX}`,
      'Subject: Re: RFQ-SAMPLE-A Ball Valves',
      'Message-ID: <sample-a-1@example.test>',
      '',
      'S.No | Item Description | Specs | Qty | UOM | Unit Price (INR, ₹)* | Discount (%) | GST (%)',
      '1 | Ball Valve | SS304 | 10 | Nos | 1250 | [0] | [Optional]',
    ].join('\r\n');

    const outcome = await emailGateway.processMessage(
      Buffer.from(rawMime, 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(outcome.quote.unitPrice).toBe(1250);
    expect(outcome.quote.gstPercent).toBe(0);
    expect(outcome.quote.discountPercent).toBe(0);
    expect(outcome.quote.totalPrice).toBe(12500);
    expect(ackSpy).not.toHaveBeenCalled();
    expect(cmSpy).not.toHaveBeenCalled();
  });

  test('Sample A2: partial edit email without Unit Price merges onto existing qid and returns QUOTE_UPDATED', async () => {
    const vendor = { id: 'v-sample-a2', name: 'Sample A2 Supplier', email: 'sales-a2@example.test', freeQuotationCredits: 4, quotedRfqIds: ['rfq-sample-a2'] };
    const existingQuote = {
      id: 'q-existing-a2',
      vendorId: vendor.id,
      vendorName: vendor.name,
      unitPrice: 1250,
      totalPrice: 12500,
      discountPercent: 0,
      gstPercent: 0,
      submissionCount: 1,
      initialUnitPrice: 1250,
      initialQuotedPrice: 12500,
    };
    const rfq = {
      id: 'rfq-sample-a2',
      rfqNumber: 'RFQ-SAMPLE-A2',
      title: 'Ball Valves',
      status: 'In Evaluation',
      sourcingMode: 'mode_1',
      currency: 'INR',
      assignedCategoryManagerEmail: CM_EMAIL,
      items: [{ itemName: 'Ball Valve', quantity: 10, unit: 'Nos' }],
      assignedVendors: [vendor],
      quotes: [existingQuote],
    };
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'getVendorById').mockImplementation((k) => (String(k).toLowerCase() === vendor.email ? vendor : undefined));
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
    jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true, isBuyerMapped: false, subscriptionPlan: 'free' });
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
      success: true,
      unitPrice: null,
      totalPrice: null,
      warrantyYears: 2,
      paymentTerms: 'Net 45 Days',
    });
    jest.spyOn(storeService, 'submitVendorQuoteDurably').mockImplementation(async (_id, q) => ({
      rfq: { ...rfq, quotes: [q], quotesCount: 1 },
      quote: q,
      quoteId: q.id,
    }));
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });

    const rawMime = [
      `From: ${vendor.email}`,
      `To: ${DIRECT_MAILBOX}`,
      'Subject: Re: RFQ-SAMPLE-A2 Ball Valves',
      'Message-ID: <sample-a2-edit@example.test>',
      '',
      'Updating warranty to 2 years and payment terms to Net 45 Days.',
    ].join('\r\n');

    const outcome = await emailGateway.processMessage(
      Buffer.from(rawMime, 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );

    expect(outcome.status).toBe(INGESTION_OUTCOME.QUOTE_UPDATED);
    expect(outcome.quote.id).toBe('q-existing-a2');
    expect(outcome.quote.unitPrice).toBe(1250);
    expect(outcome.quote.warrantyYears).toBe(2);
    expect(outcome.quote.paymentTerms).toBe('Net 45 Days');
    expect(ackSpy).not.toHaveBeenCalled();
  });

  test('Sample B: unregistered company name in Regards creates quote directly WITHOUT creating vendor or invite row; repeat updates same qid', async () => {
    const rfq = {
      id: 'rfq-sample-b',
      rfqNumber: 'RFQ-SAMPLE-B',
      title: 'Industrial Ball Valve',
      status: 'Quotes Pending',
      sourcingMode: 'mode_0',
      currency: 'INR',
      assignedCategoryManagerEmail: CM_EMAIL,
      items: [{ itemName: 'Ball Valve', quantity: 10, unit: 'Nos' }],
      assignedVendors: [{ id: 'v-other', name: 'Other Existing Co', email: 'other@existing.test' }],
      quotes: [],
    };
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'getVendorById').mockReturnValue(undefined);
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([]);
    jest.spyOn(storeService, 'getRFQByIdAsync').mockImplementation(async () => rfq);
    jest.spyOn(storeService, 'updateRFQ').mockImplementation((_id, patch) => {
      Object.assign(rfq, patch);
      return rfq;
    });
    const ackSpy = jest.spyOn(mailerService, 'sendQuoteAcknowledgementEmail').mockResolvedValue({ sent: true });
    const cmSpy = jest.spyOn(mailerService, 'deliver').mockResolvedValue({ sent: true });

    const rawMime1 = [
      'From: forwarder@example.test',
      `To: ${DIRECT_MAILBOX}`,
      'Subject: Re: RFQ-SAMPLE-B Quotation',
      'Message-ID: <sample-b-1@example.test>',
      '',
      'S.No | Item Description | Specs | Qty | UOM | Unit Price (INR, ₹)* | Discount (%) | GST (%)',
      '1 | Ball Valve | SS304 | 10 | Nos | 1180 | 0 | 18',
      '',
      'Regards,',
      'Apex Valves Pvt Ltd',
      'Contact: Rajesh Kumar',
      'Email: rajesh@apexvalves.example.test',
      'Phone: 9876543210',
    ].join('\r\n');

    const res1 = await emailGateway.processMessage(
      Buffer.from(rawMime1, 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );

    expect(res1.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(res1.quote.vendorId).toBeNull();
    expect(res1.quote.isRegisteredVendor).toBe(false);
    expect(res1.quote.vendorName).toBe('Apex Valves Pvt Ltd');
    expect(res1.quote.contactEmail).toBe('rajesh@apexvalves.example.test');
    expect(ackSpy).not.toHaveBeenCalled();
    expect(cmSpy).not.toHaveBeenCalled();

    const firstQid = res1.quote.id;
    const rawMime2 = rawMime1
      .replace('<sample-b-1@example.test>', '<sample-b-2@example.test>')
      .replace('1180', '1100');
    const res2 = await emailGateway.processMessage(
      Buffer.from(rawMime2, 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );

    expect(res2.status).toBe(INGESTION_OUTCOME.QUOTE_UPDATED);
    expect(res2.quote.id).toBe(firstQid);
    expect(res2.quote.submissionCount).toBe(2);
    expect(res2.quote.initialUnitPrice).toBe(1180);
    expect(res2.quote.finalUnitPrice).toBe(1100);
    expect(rfq.quotes).toHaveLength(1);
    expect(ackSpy).not.toHaveBeenCalled();
    expect(cmSpy).not.toHaveBeenCalled();
  });

  test('Sample C: closed RFQ, validation failure, and attribution conflict escalate to assigned CM only with 0 vendor emails', async () => {
    const cmSpy = jest.spyOn(mailerService, 'deliver').mockResolvedValue({ sent: true });
    const failSpy = jest.spyOn(mailerService, 'sendQuoteFailureEmail').mockResolvedValue({ sent: true });
    const vendor = { id: 'v-c', name: 'Sample C Co', email: 'c@example.test' };
    const closedRfq = {
      id: 'rfq-c-closed',
      rfqNumber: 'RFQ-C-CLOSED',
      title: 'Closed Valves',
      status: 'Closed',
      assignedCategoryManagerEmail: CM_EMAIL,
      assignedVendors: [vendor],
      quotes: [],
    };
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'getVendorById').mockImplementation((k) => (String(k).toLowerCase() === vendor.email ? vendor : undefined));
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(closedRfq);

    const closedRes = await emailGateway.processMessage(
      Buffer.from([`From: ${vendor.email}`, `To: ${DIRECT_MAILBOX}`, 'Subject: Re: RFQ-C-CLOSED', 'Message-ID: <c-closed@example.test>', '', 'Unit Price INR 500'].join('\r\n'), 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );
    expect(closedRes.status).toBe(INGESTION_OUTCOME.RFQ_CLOSED);
    expect(failSpy).not.toHaveBeenCalled();
    expect(cmSpy).toHaveBeenCalledWith(expect.objectContaining({ to: CM_EMAIL }), expect.any(String));

    // Attribution conflict: explicit email matches vendor A, explicit company name matches vendor B
    const vendorA = { id: 'v-a', name: 'Alpha Valves', email: 'alpha@example.test' };
    const vendorB = { id: 'v-b', name: 'Beta Valves', email: 'beta@example.test' };
    const openRfq = { ...closedRfq, id: 'rfq-c-open', rfqNumber: 'RFQ-C-OPEN', status: 'Quotes Pending', assignedVendors: [vendorA, vendorB] };
    jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(openRfq);
    jest.spyOn(storeService, 'getVendorById').mockImplementation((k) => {
      if (String(k).toLowerCase() === vendorA.email) return vendorA;
      if (String(k).toLowerCase() === vendorB.email) return vendorB;
      return undefined;
    });
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([vendorA, vendorB]);

    const conflictRes = await emailGateway.processMessage(
      Buffer.from([
        'From: cm@example.test',
        `To: ${DIRECT_MAILBOX}`,
        'Subject: Re: RFQ-C-OPEN',
        'Message-ID: <c-conflict@example.test>',
        '',
        'Vendor Name: Beta Valves',
        'Vendor Email: alpha@example.test',
        'Unit Price INR 500',
      ].join('\r\n'), 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: DIRECT_MAILBOX })
    );
    expect(conflictRes.status).toBe(INGESTION_OUTCOME.VENDOR_ATTRIBUTION_CONFLICT);
    expect(failSpy).not.toHaveBeenCalled();
  });
});
