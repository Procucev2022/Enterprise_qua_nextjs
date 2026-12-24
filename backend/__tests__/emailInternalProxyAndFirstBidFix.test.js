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
  });
});
