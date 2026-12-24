const storeService = require('../src/services/storeService');
const emailGatewayService = require('../src/services/emailGatewayService');
const mailerService = require('../src/services/mailerService');

describe('Internal self-reply proxy quote update & Submission #1 Final===Initial fix', () => {
  const ORIGINAL_ENV = { ...process.env };
  const DIRECT_MAILBOX = 'direct-gateway@example.test';
  const VENDOR_EMAIL_A = 'vendor-alpha@example.test';
  const VENDOR_EMAIL_B = 'vendor-beta@example.test';

  beforeEach(() => {
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = DIRECT_MAILBOX;
    process.env.EMAIL_GATEWAY_ADDRESS = 'buyer-gateway@example.test';
    process.env.VENDOR_INVITE_EMAIL_ADDRESS = 'invite-gateway@example.test';
    process.env.NODE_ENV = 'test';
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
  });

  describe('mailerService X-Procucev-System header tagging', () => {
    test('does not error on test env delivery and preserves custom headers path', async () => {
      const res = await mailerService.deliver({
        to: VENDOR_EMAIL_A,
        subject: 'RFQ Invitation',
        text: 'Hello',
        headers: { 'X-Custom': 'yes' },
      }, 'test label');
      expect(res.status).toBe('skipped');
    });
  });

  describe('isManualInternalProxyCandidate guards (loop prevention)', () => {
    const directConfig = { isVendorMailbox: true, isInviteOnlyMailbox: false, address: DIRECT_MAILBOX };

    test('blocks platform messages tagged with X-Procucev-System: 1', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
        isProcucevSystemMessage: true,
      }, directConfig);
      expect(candidate).toBe(false);
    });

    test('blocks automated messages with Auto-Submitted / automatedReason', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
        automatedReason: 'auto-submitted: auto-replied',
      }, directConfig);
      expect(candidate).toBe(false);
    });

    test('blocks own outbound notice subjects', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Action Required – Quotation Could Not Be Processed for RFQ RFQ262312498690',
        bodyText: 'Unit Price: 500\nRemarks: vendor-alpha@example.test',
      }, directConfig);
      expect(candidate).toBe(false);
    });

    test('blocks outbound system template body markers', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690',
        bodyText: 'RFQ Invitation\nGreetings from Procucev!\nUnit Price: 500',
      }, directConfig);
      expect(candidate).toBe(false);
    });

    test('blocks self-sent message without price table and RFQ hint', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Hello',
        bodyText: 'Just checking in.',
      }, directConfig);
      expect(candidate).toBe(false);
    });

    test('blocks messages from invite-only or buyer mailboxes', () => {
      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
      }, { isVendorMailbox: true, isInviteOnlyMailbox: true, address: DIRECT_MAILBOX })).toBe(false);

      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
      }, { isVendorMailbox: false, address: DIRECT_MAILBOX })).toBe(false);
    });

    test('allows manual self-reply on direct vendor mailbox with RFQ ref and price table', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690 in Mechanical',
        bodyText: '1 | TMT Bars | Fe 550D | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
      }, directConfig);
      expect(candidate).toBe(true);
    });

    test('allows Gmail-style Re: thread reply when stripped bodyText excludes quoted system invitation', () => {
      const candidate = emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: New RFQ RFQ262312498690 in Engineering Spares - Mechanical',
        bodyText: '1 | TMT Bars | Fe 550D | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test',
        rawBodyText: '1 | TMT Bars | Fe 550D | 25 | Nos | 1200\nRemarks: vendor-alpha@example.test\n\nOn Wed, Dec 23, 2026 at 10:00 AM Procucev <direct-gateway@example.test> wrote:\nRFQ Invitation\nGreetings from Procucev!',
      }, directConfig);
      expect(candidate).toBe(true);
    });

    test('blocks self-sent message with rate line but no RFQ reference, or RFQ ref but no rate line', () => {
      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Update',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200',
      }, directConfig)).toBe(false);

      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: RFQ262312498690',
        bodyText: 'Please confirm delivery date.',
      }, directConfig)).toBe(false);
    });

    test('blocks when direct mailbox sender is missing or does not match env var', () => {
      expect(emailGatewayService.isManualInternalProxyCandidate({
        subject: 'Re: RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200',
      }, directConfig)).toBe(false);

      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: 'other@example.test',
        subject: 'Re: RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200',
      }, directConfig)).toBe(false);

      delete process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
      expect(emailGatewayService.isManualInternalProxyCandidate({
        fromAddress: DIRECT_MAILBOX,
        subject: 'Re: RFQ262312498690',
        bodyText: '1 | TMT Bars | 25 | Nos | 1200',
      }, { isVendorMailbox: true, isInviteOnlyMailbox: false })).toBe(false);
    });
  });

  describe('resolveProxyTargetVendorFromRemarks', () => {
    const sampleRfq = {
      id: 'rfq-proxy-1',
      rfqNumber: 'RFQ262312498690',
      quotes: [
        {
          id: 'q-1',
          vendorId: 'v-alpha',
          vendorName: 'Veera Solutions Pvt LTD',
          vendorEmail: VENDOR_EMAIL_A,
          vendorCategory: 'Client List',
        },
      ],
      assignedVendors: [
        {
          id: 'v-beta',
          name: 'Apex Valves Pvt Ltd',
          email: VENDOR_EMAIL_B,
        },
        {
          id: 'v-gamma-1',
          name: 'Duplicate Name Corp',
          email: 'dup1@example.test',
        },
        {
          id: 'v-gamma-2',
          name: 'Duplicate Name Corp',
          email: 'dup2@example.test',
        },
      ],
    };

    test('matches unique vendor by exact email in Remarks', () => {
      const res = emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: On behalf of ${VENDOR_EMAIL_A}\nThanks`,
      }, sampleRfq);
      expect(res.status).toBe('matched');
      expect(res.vendor.id).toBe('v-alpha');
      expect(res.vendorEmail).toBe(VENDOR_EMAIL_A);
    });

    test('returns ambiguous when multiple vendors match emails in Remarks', () => {
      const res = emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: ${VENDOR_EMAIL_A} and ${VENDOR_EMAIL_B}`,
      }, sampleRfq);
      expect(res.status).toBe('ambiguous');
      expect(res.matches).toBe(2);
    });

    test('matches unique vendor by normalized company name in Remarks', () => {
      const res = emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: Veera Solutions Pvt LTD',
      }, sampleRfq);
      expect(res.status).toBe('matched');
      expect(res.vendor.id).toBe('v-alpha');
    });

    test('returns ambiguous when multiple vendors match company name in Remarks', () => {
      const res = emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: Duplicate Name Corp',
      }, sampleRfq);
      expect(res.status).toBe('ambiguous');
      expect(res.matches).toBe(2);
      expect(res.vendor).toBeNull();
    });

    test('handles Remarks with punctuation only or empty candidate lists', () => {
      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: ---',
      }, sampleRfq).status).toBe('not_found');

      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: ${VENDOR_EMAIL_A}`,
      }, { id: 'rfq-empty', assignedVendors: [null, { name: 'No Id' }] }).status).toBe('not_found');
    });

    test('returns not_found when Remarks is missing or matches 0 vendors', () => {
      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200',
      }, sampleRfq).status).toBe('not_found');

      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: unknown-vendor@example.test',
      }, sampleRfq).status).toBe('not_found');

      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({
        bodyText: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: Nonexistent Co',
      }, sampleRfq).status).toBe('not_found');

      expect(emailGatewayService.resolveProxyTargetVendorFromRemarks({}, null).status).toBe('not_found');
    });
  });

  describe('processMessage internal proxy integration paths', () => {
    const buildRawEmail = ({ from, to, subject, body, extraHeaders = [] }) => Buffer.from([
      `From: ${from}`,
      `To: ${to}`,
      `Subject: ${subject}`,
      `Message-ID: <proxy-${Date.now()}-${Math.random().toString(36).slice(2)}@mail.test>`,
      'Content-Type: text/plain; charset=UTF-8',
      ...extraHeaders,
      '',
      body,
    ].join('\r\n'));

    test('returns SKIPPED_OUTBOUND when X-Procucev-System: 1 header is present', async () => {
      const raw = buildRawEmail({
        from: DIRECT_MAILBOX,
        to: DIRECT_MAILBOX,
        subject: 'Re: RFQ262312498690',
        body: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: ${VENDOR_EMAIL_A}`,
        extraHeaders: ['X-Procucev-System: 1'],
      });
      const res = await emailGatewayService.processMessage(raw, {
        isVendorMailbox: true,
        isInviteOnlyMailbox: false,
        address: DIRECT_MAILBOX,
      });
      expect(res.status).toBe('SKIPPED_OUTBOUND');
      expect(res.detail).toBe('Skipped self-sent or outbound system message');
    });

    test('returns SKIPPED_AMBIGUOUS_PROXY_VENDOR when no target RFQ resolves', async () => {
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(null);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);
      const raw = buildRawEmail({
        from: DIRECT_MAILBOX,
        to: DIRECT_MAILBOX,
        subject: 'Re: RFQ999999999999',
        body: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: ${VENDOR_EMAIL_A}`,
      });
      const res = await emailGatewayService.processMessage(raw, {
        isVendorMailbox: true,
        isInviteOnlyMailbox: false,
        address: DIRECT_MAILBOX,
      });
      expect(res.status).toBe('SKIPPED_OUTBOUND');
      expect(res.detail).toMatch(/SKIPPED_AMBIGUOUS_PROXY_VENDOR/);
    });

    test('returns SKIPPED_AMBIGUOUS_PROXY_VENDOR when vendor reference in Remarks is missing/ambiguous', async () => {
      const rfq = {
        id: 'rfq-int-1',
        rfqNumber: 'RFQ262312498690',
        status: 'In Evaluation',
        assignedVendors: [{ id: 'v-a', name: 'Alpha', email: VENDOR_EMAIL_A }],
        quotes: [],
        lineItems: [{ itemName: 'TMT Bars', quantity: 25, unit: 'Nos' }],
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(rfq);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([rfq]);
      const raw = buildRawEmail({
        from: DIRECT_MAILBOX,
        to: DIRECT_MAILBOX,
        subject: 'Re: RFQ262312498690',
        body: '1 | TMT Bars | 25 | Nos | 1200\nRemarks: unknown@example.test',
      });
      const res = await emailGatewayService.processMessage(raw, {
        isVendorMailbox: true,
        isInviteOnlyMailbox: false,
        address: DIRECT_MAILBOX,
      });
      expect(res.status).toBe('SKIPPED_OUTBOUND');
      expect(res.detail).toMatch(/SKIPPED_AMBIGUOUS_PROXY_VENDOR/);
    });

    test('routes unique Remarks vendor match through processVendorQuoteMessage as email_internal_proxy', async () => {
      const geminiService = require('../src/services/geminiService');
      const rfq = {
        id: 'rfq-int-2',
        rfqNumber: 'RFQ262312498690',
        status: 'In Evaluation',
        currency: 'INR',
        assignedVendors: [{ id: 'v-alpha', name: 'Veera Solutions Pvt LTD', email: VENDOR_EMAIL_A }],
        quotes: [{
          id: 'q-orig',
          vendorId: 'v-alpha',
          vendorName: 'Veera Solutions Pvt LTD',
          vendorEmail: VENDOR_EMAIL_A,
          unitPrice: 200,
          totalPrice: 5000,
          initialUnitPrice: 200,
          initialTotalAmount: 5000,
          submissionCount: 1,
          revisionCount: 0,
          hasResubmitted: false,
          source: 'email',
          sourceMessageId: '<orig-msg@mail.test>',
          lineItemQuotes: [{ sNo: 1, itemName: 'TMT Bars', quantity: 25, unitPrice: 200, totalPrice: 5000 }],
        }],
        lineItems: [{ itemName: 'TMT Bars', quantity: 25, unit: 'Nos' }],
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(rfq);
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([rfq]);
      jest.spyOn(geminiService, 'extractQuotationFromEmail').mockResolvedValue({
        status: geminiService.EXTRACTION_STATUS.OK,
        unitPrice: 1200,
        totalPrice: 30000,
        lineItemQuotes: [{ sNo: 1, itemName: 'TMT Bars', quantity: 25, unitPrice: 1200, totalPrice: 30000 }],
        remarks: `Updated on behalf of ${VENDOR_EMAIL_A}`,
      });
      const submitSpy = jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({ rfq });
      jest.spyOn(storeService, 'addAuditLog').mockReturnValue(null);
      const raw = buildRawEmail({
        from: DIRECT_MAILBOX,
        to: DIRECT_MAILBOX,
        subject: 'Re: RFQ262312498690',
        body: `1 | TMT Bars | 25 | Nos | 1200\nRemarks: ${VENDOR_EMAIL_A}`,
      });
      const res = await emailGatewayService.processMessage(raw, {
        isVendorMailbox: true,
        isInviteOnlyMailbox: false,
        address: DIRECT_MAILBOX,
      });
      expect(res.status).toBe('QUOTE_UPDATED');
      expect(submitSpy).toHaveBeenCalledTimes(1);
      const submittedQuote = submitSpy.mock.calls[0][1];
      expect(submittedQuote.source).toBe('email_internal_proxy');
      expect(submittedQuote.submissionMethod).toBe('Email Internal Proxy');
      expect(submittedQuote.submittedByEmail).toBe(DIRECT_MAILBOX);
      expect(submittedQuote.onBehalfOfVendorEmail).toBe(VENDOR_EMAIL_A);
    });
  });

  describe('storeService.applyQuoteBidPriceHistory Submission #1 idempotency', () => {
    test('first-time bid keeps submissionCount=1, revisionCount=0, hasResubmitted=false, final=null', () => {
      const first = storeService.applyQuoteBidPriceHistory({
        id: 'q-100',
        vendorId: 'v-100',
        vendorName: 'Veera Solutions Pvt LTD',
        unitPrice: 200,
        totalPrice: 5000,
        source: 'email',
        sourceMessageId: '<msg-1@mail.test>',
        submittedByEmail: VENDOR_EMAIL_A,
        lineItemQuotes: [{ sNo: 1, itemName: 'TMT Bars', quantity: 25, unitPrice: 200, totalPrice: 5000 }],
      }, [], 'INR');

      expect(first.submissionCount).toBe(1);
      expect(first.revisionCount).toBe(0);
      expect(first.hasResubmitted).toBe(false);
      expect(first.initialUnitPrice).toBe(200);
      expect(first.initialTotalAmount).toBe(5000);
      expect(first.finalUnitPrice).toBeNull();
      expect(first.finalNegotiatedPrice).toBeNull();
      expect(first.lineItemQuotes[0].finalUnitPrice).toBeNull();
      expect(first.lineItemQuotes[0].finalNegotiatedPrice).toBeNull();

      // Re-applying exact same sourceMessageId must remain idempotent (never bump to 2)
      const dup = storeService.applyQuoteBidPriceHistory({
        id: 'q-100',
        vendorId: 'v-100',
        vendorName: 'Veera Solutions Pvt LTD',
        unitPrice: 200,
        totalPrice: 5000,
        source: 'email',
        sourceMessageId: '<msg-1@mail.test>',
        submittedByEmail: VENDOR_EMAIL_A,
        lineItemQuotes: [{ sNo: 1, itemName: 'TMT Bars', quantity: 25, unitPrice: 200, totalPrice: 5000 }],
      }, [first], 'INR');

      expect(dup.submissionCount).toBe(1);
      expect(dup.revisionCount).toBe(0);
      expect(dup.hasResubmitted).toBe(false);
      expect(dup.finalUnitPrice).toBeNull();
      expect(dup.finalNegotiatedPrice).toBeNull();
      expect(dup.revisionHistory).toBeUndefined();

      // Second distinct sourceMessageId updates Final while locking Initial
      const second = storeService.applyQuoteBidPriceHistory({
        id: 'q-100',
        vendorId: 'v-100',
        vendorName: 'Veera Solutions Pvt LTD',
        unitPrice: 1200,
        totalPrice: 30000,
        source: 'email_internal_proxy',
        sourceMessageId: '<msg-2@mail.test>',
        submittedByEmail: DIRECT_MAILBOX,
        onBehalfOfVendorEmail: VENDOR_EMAIL_A,
        lineItemQuotes: [{ sNo: 1, itemName: 'TMT Bars', quantity: 25, unitPrice: 1200, totalPrice: 30000 }],
      }, [dup], 'INR');

      expect(second.submissionCount).toBe(2);
      expect(second.revisionCount).toBe(1);
      expect(second.hasResubmitted).toBe(true);
      expect(second.initialUnitPrice).toBe(200);
      expect(second.initialTotalAmount).toBe(5000);
      expect(second.finalUnitPrice).toBe(1200);
      expect(second.finalNegotiatedPrice).toBe(30000);
      expect(second.revisionHistory).toHaveLength(1);
      expect(second.revisionHistory[0].source).toBe('email_internal_proxy');
      expect(second.revisionHistory[0].submittedByEmail).toBe(DIRECT_MAILBOX);
      expect(second.revisionHistory[0].onBehalfOfVendorEmail).toBe(VENDOR_EMAIL_A);
    });

    test('portal first-time bid also stays at submissionCount=1 with final=null', () => {
      const portalFirst = storeService.applyQuoteBidPriceHistory({
        id: 'q-portal',
        vendorId: 'v-portal',
        unitPrice: 500,
        totalPrice: 5000,
        source: 'portal',
        lineItemQuotes: [{ sNo: 1, itemName: 'Sensors', quantity: 10, unitPrice: 500, totalPrice: 5000 }],
      }, [], 'INR');

      expect(portalFirst.submissionCount).toBe(1);
      expect(portalFirst.revisionCount).toBe(0);
      expect(portalFirst.hasResubmitted).toBe(false);
      expect(portalFirst.finalUnitPrice).toBeNull();
      expect(portalFirst.finalNegotiatedPrice).toBeNull();
    });

    test('duplicate sourceMessageId preserves previousQuote immutably across fallback branches', () => {
      const minimalPrev = {
        vendorId: 'v-min',
        sourceMessageId: '<dup-min@mail.test>',
        unitPrice: 100,
        totalPrice: 1000,
        submittedAt: '2026-12-24T01:00:00.000Z',
      };
      const resultMinimal = storeService.applyQuoteBidPriceHistory({
        id: 'q-fallback-id',
        vendorId: 'v-min',
        sourceMessageId: '<dup-min@mail.test>',
        unitPrice: 999,
        totalPrice: 9999,
        submittedAt: '2026-12-24T02:00:00.000Z',
      }, [minimalPrev], 'INR');

      expect(resultMinimal.id).toBe('q-fallback-id');
      expect(resultMinimal.unitPrice).toBe(100);
      expect(resultMinimal.totalPrice).toBe(1000);
      expect(resultMinimal.submittedAt).toBe('2026-12-24T01:00:00.000Z');
      expect(resultMinimal.submissionCount).toBe(1);
      expect(resultMinimal.revisionCount).toBe(0);
      expect(resultMinimal.hasResubmitted).toBe(false);
      expect(resultMinimal.finalUnitPrice).toBeNull();
      expect(resultMinimal.finalNegotiatedPrice).toBeNull();

      const richPrev = {
        id: 'q-rich',
        vendorId: 'v-rich',
        sourceMessageId: '<dup-rich@mail.test>',
        submissionCount: 2,
        revisionCount: 1,
        hasResubmitted: true,
        finalUnitPrice: 250,
        finalNegotiatedPrice: 2500,
        lineItemQuotes: [{ sNo: 1, unitPrice: 250 }],
        revisionHistory: [{ submissionNumber: 2, source: 'email' }],
      };
      const resultRich = storeService.applyQuoteBidPriceHistory({
        id: 'q-ignore',
        vendorId: 'v-rich',
        sourceMessageId: '<dup-rich@mail.test>',
        unitPrice: 777,
      }, [richPrev], 'INR');

      expect(resultRich.id).toBe('q-rich');
      expect(resultRich.submissionCount).toBe(2);
      expect(resultRich.revisionCount).toBe(1);
      expect(resultRich.hasResubmitted).toBe(true);
      expect(resultRich.finalUnitPrice).toBe(250);
      expect(resultRich.finalNegotiatedPrice).toBe(2500);
      expect(resultRich.lineItemQuotes[0]).not.toBe(richPrev.lineItemQuotes[0]);
      expect(resultRich.revisionHistory[0]).not.toBe(richPrev.revisionHistory[0]);
    });
  });

  describe('submitVendorQuoteDurably deep-clone and rollback branches', () => {
    const pool = require('../src/db/pool');
    const domainQueries = require('../src/db/domainQueries');

    test('deep-clones quotes/lineItems/revisionHistory and restores cache cleanly when cached RFQ is mutated or removed', async () => {
      const rfqId = 'rfq-clone-1';
      const origLine = { sNo: 1, itemName: 'Bolts', unitPrice: 100 };
      const origRev = { submissionNumber: 2, source: 'email' };
      const rfq = {
        id: rfqId,
        rfqNumber: 'RFQ-CLONE-1',
        status: 'Open',
        sourcingMode: 'mode_1',
        quotes: [
          null,
          {
            id: 'q-existing',
            vendorId: 'v-other',
            lineItemQuotes: [null, origLine],
            revisionHistory: [null, origRev],
          },
        ],
        lineItems: [{ itemName: 'Bolts', quantity: 10, unit: 'Nos' }],
        assignedVendors: [{ id: 'v-new', name: 'New Vendor', email: VENDOR_EMAIL_B }],
      };
      const vendor = {
        id: 'v-new',
        name: 'New Vendor',
        email: VENDOR_EMAIL_B,
        subscriptionPlan: 'unlimited',
        isUnlimited: true,
      };
      const savedRfqs = [...storeService.rfqs];
      try {
        jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
        jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({ rfq, raw: JSON.stringify(rfq) });
        jest.spyOn(domainQueries, 'getVendorSnapshotByIdFromDB').mockResolvedValue({ vendor, raw: JSON.stringify(vendor) });
        jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: true, freeCreditsRemaining: 5 });

        // Case 1: cachedIndex !== -1, and addQuoteToRFQ removes the RFQ from cache -> finally unshifts previousCached back
        storeService.rfqs = [rfq];
        const addSpy = jest.spyOn(storeService, 'addQuoteToRFQ').mockImplementationOnce(() => {
          storeService.rfqs = [];
          return null;
        });
        await storeService.submitVendorQuoteDurably(rfqId, { vendorId: 'v-new', unitPrice: 50, totalPrice: 500 });
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(storeService.rfqs).toHaveLength(1);
        expect(storeService.rfqs[0]).toBe(rfq);

        // Case 2: cachedIndex === -1 -> unshifted then filtered out in finally
        storeService.rfqs = [];
        addSpy.mockImplementationOnce(() => null);
        await storeService.submitVendorQuoteDurably(rfqId, { vendorId: 'v-new', unitPrice: 50, totalPrice: 500 });
        expect(storeService.rfqs).toHaveLength(0);

        // Case 3: cachedIndex !== -1, stays in cache -> restored in place
        storeService.rfqs = [rfq];
        addSpy.mockImplementationOnce(() => null);
        await storeService.submitVendorQuoteDurably(rfqId, { vendorId: 'v-new', unitPrice: 50, totalPrice: 500 });
        expect(storeService.rfqs[0]).toBe(rfq);
      } finally {
        storeService.rfqs = savedRfqs;
      }
    });
  });
});
