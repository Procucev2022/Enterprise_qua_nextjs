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
    expect(outcome.quote.gstPercent).toBeNull();
    expect(outcome.quote.discountPercent).toBeNull();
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

  test('covers explicit vendor company matching, legal suffix stripping, duplicates, and fallback branches', async () => {
    expect(emailGateway.normalizeCompanyName('  Apex-Valves, Pvt. Ltd.! ')).toBe('apex valves pvt ltd');
    expect(emailGateway.stripCompanyLegalSuffixes('Apex Valves Pvt. Ltd.')).toBe('apex valves');

    // Empty / blank company name
    expect(await emailGateway.resolveVendorByCompanyName('')).toEqual({ vendor: null, conflict: false });

    const vExact = { id: 'v-ex', name: 'Omega Pumps Pvt Ltd', email: 'omega@example.test' };
    const vDup1 = { id: 'v-d1', name: 'Delta Motors', email: 'd1@example.test' };
    const vDup2 = { id: 'v-d2', name: 'Delta Motors', email: 'd2@example.test' };
    const vSuffix1 = { id: 'v-s1', name: 'Kilo Gears Pvt Ltd', email: 's1@example.test' };
    const vSuffix2 = { id: 'v-s2', name: 'Kilo Gears LLP', email: 's2@example.test' };
    const vUniqueSuffix = { id: 'v-us', name: 'Zeta Seals Private Limited', email: 'zs@example.test' };
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([
      vExact, vDup1, vDup2, vSuffix1, vSuffix2, vUniqueSuffix,
      { id: 'v-ex', name: 'Omega Pumps Pvt Ltd' }, // dedupe by id
      null,
    ]);

    expect(await emailGateway.resolveVendorByCompanyName('Omega Pumps Pvt Ltd')).toEqual({ vendor: vExact, conflict: false });
    expect(await emailGateway.resolveVendorByCompanyName('Delta Motors')).toEqual({ vendor: null, conflict: true });
    expect(await emailGateway.resolveVendorByCompanyName('Kilo Gears')).toEqual({ vendor: null, conflict: true });
    expect(await emailGateway.resolveVendorByCompanyName('Zeta Seals Corp')).toEqual({ vendor: vUniqueSuffix, conflict: false });
    expect(await emailGateway.resolveVendorByCompanyName('Totally Unknown LLC')).toEqual({ vendor: null, conflict: false });

    // resolveVendorByCompanyName when getVendors throws
    jest.spyOn(storeService, 'getVendors').mockRejectedValueOnce(new Error('db err'));
    expect(await emailGateway.resolveVendorByCompanyName('No Match Co')).toEqual({ vendor: null, conflict: false });

    // extractExplicitVendorDetails with text fallback and Regards-less / email / phone fields
    const d1 = emailGateway.extractExplicitVendorDetails({
      text: 'Company Name: Nova Pipes\nEmail: nova@pipes.test\nContact Person: Priya\nMobile: +91 98765 43210',
    });
    expect(d1).toEqual({
      explicitVendorCompanyName: 'Nova Pipes',
      explicitVendorEmail: 'nova@pipes.test',
      contactName: 'Priya',
      contactPhone: '+91 98765 43210',
    });
    expect(emailGateway.extractExplicitVendorDetails({})).toEqual({
      explicitVendorCompanyName: null,
      explicitVendorEmail: null,
      contactName: null,
      contactPhone: null,
    });
  });

  test('covers escalateEmailFailureToCm missing CM email and mailer error branches', async () => {
    const savedCm = process.env.CATEGORY_MANAGER_EMAIL;
    delete process.env.CATEGORY_MANAGER_EMAIL;
    try {
      expect(await emailGateway.escalateEmailFailureToCm({ status: 'RFQ_CLOSED', detail: 'Closed' })).toBe(false);

      jest.spyOn(mailerService, 'deliver').mockRejectedValueOnce(new Error('smtp fail'));
      expect(await emailGateway.escalateEmailFailureToCm({
        targetRfq: { rfqNumber: 'RFQ-ESC-1', assignedCategoryManagerEmail: CM_EMAIL },
        message: { fromAddress: 'v@example.test', subject: 'Quote' },
        status: 'QUOTE_VALIDATION_FAILED',
        detail: 'Bad price',
      })).toBe(false);
    } finally {
      if (savedCm === undefined) delete process.env.CATEGORY_MANAGER_EMAIL;
      else process.env.CATEGORY_MANAGER_EMAIL = savedCm;
    }
  });

  test('covers processCompanyNameOnlyQuoteMessage extraction error, validation failure, total/line derivations, and partial edit', async () => {
    const cmSpy = jest.spyOn(mailerService, 'deliver').mockResolvedValue({ sent: true });
    const rfq = {
      id: 'rfq-unreg-cov',
      rfqNumber: 'RFQ-UNREG-COV',
      title: 'Motors',
      status: 'Quotes Pending',
      currency: 'INR',
      assignedCategoryManagerEmail: CM_EMAIL,
      extractedEntities: [{ itemName: 'Motor', quantity: 4, unit: 'Nos' }],
      quotes: [],
    };
    jest.spyOn(storeService, 'updateRFQ').mockImplementation((_id, patch) => {
      Object.assign(rfq, patch);
      return rfq;
    });

    // AI extraction throws -> QUOTE_VALIDATION_FAILED + CM escalation
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockRejectedValueOnce(new Error('gemini down'));
    const errRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', textBody: 'quote' },
      rfq,
      { explicitVendorCompanyName: 'Unreg Co' }
    );
    expect(errRes.status).toBe(INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED);
    expect(cmSpy).toHaveBeenCalled();

    // Derive unitPrice from totalPrice when unitPrice is missing
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: 0,
      totalPrice: 8000,
      warranty: '18 Months',
    });
    const totalRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Total 8000', messageId: '<u-tot@t>' },
      rfq,
      { explicitVendorCompanyName: 'Unreg Co' }
    );
    expect(totalRes.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(totalRes.quote.unitPrice).toBe(2000);
    expect(totalRes.quote.warranty).toBe('18 Months');

    // Partial edit without unitPrice updates existing qid
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: null,
      totalPrice: null,
      leadTimeDays: 12,
      paymentTerms: 'Net 60',
      remarks: 'Updated terms',
    });
    const editRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Update terms', messageId: '<u-edit@t>' },
      rfq,
      { explicitVendorCompanyName: 'Unreg Co' }
    );
    expect(editRes.status).toBe(INGESTION_OUTCOME.QUOTE_UPDATED);
    expect(editRes.quote.id).toBe(totalRes.quote.id);
    expect(editRes.quote.unitPrice).toBe(2000);
    expect(editRes.quote.leadTimeDays).toBe(12);

    // Derive unitPrice from lineItemQuotes
    const rfqLine = { ...rfq, id: 'rfq-unreg-line', quotes: [], extractedEntities: undefined, lineItems: [{ itemName: 'M', quantity: 2 }] };
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: 0,
      totalPrice: 0,
      lineItemQuotes: [{ itemName: 'M', unitPrice: 750 }],
    });
    const lineRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Line quote' },
      rfqLine,
      { explicitVendorCompanyName: 'Line Unreg Co' }
    );
    expect(lineRes.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(lineRes.quote.unitPrice).toBe(750);
    expect(lineRes.quote.totalPrice).toBe(1500);

    // Closed RFQ for company-name-only quote logs RFQ_CLOSED and escalates to CM
    const closedCompanyRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Quote' },
      { ...rfq, status: 'Closed' },
      { explicitVendorCompanyName: 'Closed Unreg Co', explicitVendorEmail: 'closed@unreg.test' }
    );
    expect(closedCompanyRes.status).toBe(INGESTION_OUTCOME.RFQ_CLOSED);
    expect(cmSpy).toHaveBeenCalled();

    // resolveVendorAttribution explicit registered email and explicit registered company name
    const regVendor = { id: 'v-reg-exp', name: 'Exact Registered Co', email: 'exact@reg.test' };
    jest.spyOn(storeService, 'getVendorById').mockImplementation((k) => (String(k).toLowerCase() === regVendor.email ? regVendor : undefined));
    jest.spyOn(storeService, 'getVendors').mockResolvedValue([regVendor]);
    const attrByEmail = await emailGateway.resolveVendorAttribution(
      { fromAddress: 'cm@example.test', bodyText: 'Vendor Email: exact@reg.test\nPrice 100' },
      rfqLine
    );
    expect(attrByEmail.vendorRecord).toBe(regVendor);

    const attrByName = await emailGateway.resolveVendorAttribution(
      { fromAddress: 'cm@example.test', bodyText: 'Vendor Name: Exact Registered Co\nPrice 100' },
      rfqLine
    );
    expect(attrByName.vendorRecord).toBe(regVendor);

    // Additional branch coverage for recordRecentError, getOrCreateLabelId, escalateEmailFailureToCm, and Gmail dot-alias self-mail
    emailGateway.recordRecentError(null, {});
    const errState = {};
    for (let i = 0; i < 22; i += 1) {
      emailGateway.recordRecentError(errState, i === 0 ? {} : { status: `ERR_${i}` });
    }
    expect(errState.recentErrors).toHaveLength(20);
    expect(await emailGateway.getOrCreateLabelId(null, 'Processed')).toBeNull();
    expect(await emailGateway.getOrCreateLabelId({ users: { labels: {} } }, '')).toBeNull();

    // Gmail dot-alias self-reply & malformed sender address (no @)
    const dotResult = await emailGateway.processMessage(
      Buffer.from([
        'From: gmt.rfq@gmail.com',
        'To: gmtrfq@gmail.com',
        'Subject: Re: RFQ-DOT-1',
        'Message-ID: <dot-alias@gmail.com>',
        '',
        'Price 100',
      ].join('\r\n'), 'utf8'),
      emailGateway.resolveVendorConfig({
        VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true',
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@gmail.com',
      })
    );
    expect(dotResult.status).toBe(INGESTION_OUTCOME.SKIPPED_OUTBOUND);

    // escalateEmailFailureToCm with empty args & non-RFQ target
    expect(await emailGateway.escalateEmailFailureToCm()).toBe(false);
    jest.spyOn(mailerService, 'deliver').mockResolvedValueOnce({ sent: true });
    expect(await emailGateway.escalateEmailFailureToCm({
      targetRfq: { categoryManagerEmail: CM_EMAIL },
      message: {},
      status: 'PROCESSING_ERROR',
    })).toBe(true);

    // processCompanyNameOnlyQuoteMessage with poFinalised: true and missing rfqItems
    expect((await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'quote' },
      { id: 'rfq-po', rfqNumber: 'RFQ-PO', status: 'In Evaluation', poFinalised: true, assignedCategoryManagerEmail: CM_EMAIL },
      { explicitVendorCompanyName: 'PO Closed Co' }
    )).status).toBe(INGESTION_OUTCOME.RFQ_CLOSED);

    const noItemRfq = { id: 'rfq-no-item', rfqNumber: 'RFQ-NO-ITEM', status: 'Quotes Pending', quotes: [] };
    jest.spyOn(storeService, 'updateRFQ').mockImplementation((_id, patch) => ({ ...noItemRfq, ...patch }));
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: 500,
    });
    const noItemRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Unit Price 500' },
      noItemRfq,
      { explicitVendorCompanyName: 'No Item Co' }
    );
    expect(noItemRes.status).toBe(INGESTION_OUTCOME.QUOTE_INGESTED);
    expect(noItemRes.quote.totalPrice).toBeNull();

    // Additional fallback branches in processCompanyNameOnlyQuoteMessage (htmlBody/html, missing messageId/fromAddress, non-numeric discount/gst, existingQuote with missing submissionCount/initialUnitPrice)
    const bareRfq = {
      id: 'rfq-bare-co',
      rfqNumber: 'RFQ-BARE-CO',
      status: 'Quotes Pending',
      extractedEntities: [{ itemName: 'Item', quantity: 2 }],
      quotes: [{ id: 'q-bare-existing', vendorId: null, vendorName: 'Bare Co', unitPrice: 100, totalPrice: 200 }],
    };
    jest.spyOn(storeService, 'updateRFQ').mockImplementation((_id, patch) => ({ ...bareRfq, ...patch }));
    jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValueOnce({
      success: true,
      unitPrice: 150,
      discountPercent: 10,
      gstPercent: 5,
    });
    const bareRes = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { htmlBody: '<p>Price 150</p>' },
      bareRfq,
      { explicitVendorCompanyName: 'Bare Co' }
    );
    expect(bareRes.status).toBe(INGESTION_OUTCOME.QUOTE_UPDATED);
    expect(bareRes.quote.submissionCount).toBe(2);
    expect(bareRes.quote.initialUnitPrice).toBe(100);
    expect(bareRes.quote.finalUnitPrice).toBe(150);

    // Company-name-only quote with no existingQuote & second distinct company-name-only quote on same RFQ
    const multiRfq = { id: 'rfq-multi-co', rfqNumber: 'RFQ-MULTI-CO', status: 'Quotes Pending', extractedEntities: [{ itemName: 'Valve', quantity: 1 }], quotes: [] };
    jest.spyOn(storeService, 'updateRFQ').mockImplementation((_id, patch) => {
      Object.assign(multiRfq, patch);
      return multiRfq;
    });
    jest.spyOn(geminiService, 'extractQuotationFromEmail')
      .mockResolvedValueOnce({ success: true, unitPrice: 1000, totalPrice: 1000 })
      .mockResolvedValueOnce({ success: true, unitPrice: 950, totalPrice: 950 });
    const co1 = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Quote 1' },
      multiRfq,
      { explicitVendorCompanyName: 'First Unreg Co' }
    );
    const co2 = await emailGateway.processCompanyNameOnlyQuoteMessage(
      { fromAddress: 'fwd@example.test', bodyText: 'Quote 2' },
      multiRfq,
      { explicitVendorCompanyName: 'Second Unreg Co' }
    );
    expect(co1.quote.id).not.toBe(co2.quote.id);
    expect(multiRfq.quotes).toHaveLength(2);

    // resolveVendorAttribution: malformed email without '@' and explicit company name conflict with excluded gateway email
    const noAtSender = await emailGateway.processMessage(
      Buffer.from('From: not-an-email\r\nTo: gmtrfq@gmail.com\r\nSubject: Hi\r\n\r\nHello', 'utf8'),
      emailGateway.resolveVendorConfig({ VENDOR_DIRECT_RFQ_GATEWAY_ENABLED: 'true', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@gmail.com' })
    );
    expect(noAtSender.status).toBeDefined();
    expect(await emailGateway.resolveVendorByCompanyName('Unique Co', { assignedVendors: [{ name: 'Unique Co' }, { name: 'Other Co' }] })).toEqual({
      vendor: { name: 'Unique Co' },
      conflict: false,
    });
    expect(emailGateway.extractExplicitVendorDetails({ rawBodyText: 'Best Regards:\n  \nSignoff Corp\nemail@signoff.test\n+91-9999999999' }).explicitVendorCompanyName).toBe('Signoff Corp');
  });
});
