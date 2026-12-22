const { createD1SqliteDatabase } = require('./fixtures/d1SqliteDatabase');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const queries = require('../src/db/vendorQuoteSubmissionQueries');

const RFQ_ID = 'rfq-atomic-quote';
const VENDOR_ID = 'vendor-atomic-quote';
const rfq = (overrides = {}) => ({
  id: RFQ_ID,
  rfqNumber: 'RFQ-ATOMIC-QUOTE',
  category: 'Pumps',
  status: 'Open',
  sourcingMode: 'mode_1',
  budget: 1000,
  quotes: [],
  quotesCount: 0,
  assignedVendors: [],
  ...overrides,
});
const vendor = (overrides = {}) => ({
  id: VENDOR_ID,
  name: 'Atomic Vendor',
  subscriptionPlan: 'free_trial',
  freeQuotationCredits: 2,
  freeRfqDownloadCredits: 2,
  quotedRfqIds: [],
  unlockedRfqIds: [],
  ...overrides,
});
const baseOptions = (overrides = {}) => {
  const expectedRFQ = rfq();
  const expectedVendor = vendor();
  const updatedRFQ = rfq({
    status: 'In Evaluation',
    quotes: [{ vendorId: VENDOR_ID, unitPrice: 250 }],
    quotesCount: 1,
  });
  return {
    vendorId: VENDOR_ID,
    rfqId: RFQ_ID,
    rfqNumber: expectedRFQ.rfqNumber,
    transactionId: 'tx-atomic-quote',
    idempotencyKey: `rfq-quote:${VENDOR_ID}:${RFQ_ID}`,
    isBuyerMapped: false,
    isResubmission: false,
    expectedVendor,
    expectedRFQ,
    updatedRFQ,
    ...overrides,
  };
};
const d1Rows = ({ initialVendor = vendor(), savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1, quotedRfqIds: [RFQ_ID], unlockedRfqIds: [RFQ_ID, 'RFQ-ATOMIC-QUOTE'] }), savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ vendorId: VENDOR_ID, unitPrice: 250 }], quotesCount: 1 }), existingLedger = null, newLedger = { id: 'tx-atomic-quote', amount: -1 } } = {}) => [
  { rows: [{ raw: initialVendor }] },
  { rows: [{ raw: rfq() }] },
  { rows: existingLedger ? [existingLedger] : [] },
  { rows: [{ raw: savedRFQ }] },
  { rows: [{ raw: savedVendor }] },
  { rows: newLedger ? [newLedger] : [] },
];

describe('atomic vendor quote submission queries', () => {
  afterEach(() => jest.restoreAllMocks());

  test('builds one guarded D1 batch for RFQ, vendor, and ledger writes', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions());
    expect(built.statements).toHaveLength(7);
    expect(built.statements[3].text).toContain('raw = $9');
    expect(built.statements[3].text).toContain('freeQuotationCredits');
    expect(built.statements[4].text).toContain('changes() > 0');
    expect(built.statements[4].text).toContain('UPDATE vendors SET raw = json_set');
    expect(built.statements[4].text).not.toContain('v.raw');
    expect(built.statements[4].text).not.toMatch(/\bv\.\w+/);
    expect(built.statements[5].text).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
    expect(built.statements[6].text).toContain('INSERT OR IGNORE INTO rfq_unlocks');
    expect(built.creditCharged).toBe(1);
    expect(built.updatedVendor.freeQuotationCredits).toBe(1);
  });

  test('does not reference unaliased table prefix v.raw in D1 vendor quote updates', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions());
    const vendorUpdate = built.statements[4];
    expect(vendorUpdate.text).not.toMatch(/\bv\.raw\b/);
    expect(vendorUpdate.text).not.toMatch(/\bv\.\w+/);
    expect(vendorUpdate.text).toContain("json_extract(raw, '$.unlimitedQuoteSubmissions')");
  });

  test('correctly exempts unlimited and subscribed vendors in D1 vendor quote updates without alias errors', () => {
    const unlimitedVendor = vendor({ isUnlimited: true, unlimitedQuoteSubmissions: true });
    const builtUnlimited = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({ expectedVendor: unlimitedVendor }));
    expect(builtUnlimited.creditCharged).toBe(0);
    expect(builtUnlimited.statements[4].text).not.toMatch(/\bv\.raw\b/);
    expect(builtUnlimited.statements[4].text).not.toMatch(/\bv\.\w+/);

    const subscribedVendor = vendor({ subscriptionPlan: 'enterprise', isSubscribed: true });
    const builtSubscribed = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({ expectedVendor: subscribedVendor }));
    expect(builtSubscribed.creditCharged).toBe(0);
    expect(builtSubscribed.statements[4].text).not.toMatch(/\bv\.raw\b/);
    expect(builtSubscribed.statements[4].text).not.toMatch(/\bv\.\w+/);
  });

  test('adds a quote email intent to the same D1 batch as the quote and credit writes', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-atomic-1',
      quoteNotificationEventId: 'outbox-quote-atomic-1',
      quoteNotificationRecipient: 'buyer@example.test',
      quoteNotificationRecipientName: 'Buyer Org',
    }));
    const event = built.statements[6];

    expect(built.statements).toHaveLength(8);
    expect(event.text).toContain('INSERT OR IGNORE INTO event_outbox');
    expect(event.text).toContain("json_each(CASE");
    expect(event.text).toContain("'$.quotes'");
    expect(built.statements[7].text).toContain('INSERT OR IGNORE INTO rfq_unlocks');
    expect(event.params).toEqual([
      'outbox-quote-atomic-1',
      'rfq_quote_received_email',
      RFQ_ID,
      'quote-atomic-1',
      'buyer@example.test',
      'Buyer Org',
      'pending',
    ]);
  });

  test('marks quote notification events as onboarding-deferred in the D1 transaction', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-onboarding-1',
      quoteNotificationEventId: 'outbox-quote-onboarding-1',
      quoteNotificationRecipient: 'buyer@example.test',
      quoteNotificationPendingOnboarding: true,
    }));

    expect(built.statements[6].params.at(-1)).toBe('onboarding');
    expect(built.statements[6].text).toContain('json_object');
  });

  test('adds one buyer profile reminder to the same D1 batch as the first quote', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-profile-reminder-1',
      buyerProfileReminderEventId: 'outbox-profile-reminder-rfq-1',
      buyerProfileReminderRecipient: 'buyer@example.test',
      buyerProfileReminderRecipientName: 'Buyer Organization',
    }));
    const event = built.statements[6];

    expect(event.text).toContain('INSERT OR IGNORE INTO event_outbox');
    expect(event.text).toContain("'$.quotes'");
    expect(event.params).toEqual([
      'outbox-profile-reminder-rfq-1',
      'buyer_profile_completion_reminder_email',
      RFQ_ID,
      'quote-profile-reminder-1',
      'buyer@example.test',
      'Buyer Organization',
    ]);
  });

  test('adds the vendor quote acknowledgement to the same D1 batch as the committed quote', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-vendor-ack-1',
      updatedRFQ: rfq({ quotes: [{ id: 'quote-vendor-ack-1', vendorId: VENDOR_ID }] }),
      vendorQuoteAcknowledgementEventId: 'outbox-vendor-ack-1',
      vendorQuoteAcknowledgementRecipient: 'vendor@example.test',
      vendorQuoteAcknowledgementRecipientName: 'Vendor Org',
      vendorQuoteAcknowledgementBuyerEmail: 'buyer@example.test',
    }));
    const event = built.statements[6];

    expect(built.statements).toHaveLength(8);
    expect(event.text).toContain('INSERT OR IGNORE INTO event_outbox');
    expect(event.text).toContain('SELECT $1, $2, json($3),');
    expect(event.text.match(/\bSELECT\b/g)).toHaveLength(2);
    expect(event.text).toContain("json_each(CASE");
    expect(event.params).toEqual([
      'outbox-vendor-ack-1',
      'rfq_vendor_quote_ack_email',
      JSON.stringify({
        rfqId: RFQ_ID,
        quoteId: 'quote-vendor-ack-1',
        recipientEmail: 'vendor@example.test',
        recipientName: 'Vendor Org',
        buyerEmail: 'buyer@example.test',
        cc: null,
      }),
      RFQ_ID,
      'quote-vendor-ack-1',
    ]);
  });

  test('rejects a vendor quote acknowledgement without a persisted quote and recipient', () => {
    expect(() => queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      vendorQuoteAcknowledgementEventId: 'outbox-vendor-ack-invalid',
      vendorQuoteAcknowledgementRecipient: 'vendor@example.test',
    }))).toThrow(expect.objectContaining({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' }));
  });

  test('rejects a buyer profile reminder without a quote and recipient', () => {
    expect(() => queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      buyerProfileReminderEventId: 'outbox-profile-reminder-invalid',
      buyerProfileReminderRecipient: 'buyer@example.test',
    }))).toThrow(expect.objectContaining({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' }));
  });

  test('rejects an incomplete durable quote notification intent', () => {
    expect(() => queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteNotificationEventId: 'outbox-quote-invalid',
      quoteNotificationRecipient: 'buyer@example.test',
    }))).toThrow(expect.objectContaining({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' }));
  });

  test('adds an auto-closure acknowledgement to the same D1 batch as the closing quote', () => {
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-closing-1',
      autoClosureEmailEventId: 'outbox-auto-close-1',
      autoClosureRecipientEmail: 'buyer@example.test',
      autoClosureRecipientName: 'Buyer Org',
      autoClosureComparisonJobId: 'comparison-rfq-atomic-quote',
      autoClosureComparisonFireAt: '2026-11-06T10:05:00.000Z',
      updatedRFQ: rfq({ status: 'Closed', quotes: [{ id: 'quote-closing-1', vendorId: VENDOR_ID }] }),
    }));
    const event = built.statements[6];
    const comparisonJob = built.statements[7];

    expect(built.statements).toHaveLength(9);
    expect(event.text).toContain('INSERT OR IGNORE INTO event_outbox');
    expect(event.text).toContain("r.status = 'Closed'");
    expect(event.text).toContain("json_each(CASE");
    expect(event.params).toEqual([
      'outbox-auto-close-1',
      'rfq_auto_closure_ack_email',
      RFQ_ID,
      'quote-closing-1',
      'buyer@example.test',
      'Buyer Org',
    ]);
    expect(comparisonJob.text).toContain('INSERT OR IGNORE INTO rfq_comparison_queue');
    expect(comparisonJob.text).toContain("r.status = 'Closed'");
    expect(comparisonJob.text).toContain("json_each(CASE");
    expect(comparisonJob.params).toEqual([
      'comparison-rfq-atomic-quote',
      RFQ_ID,
      'RFQ-ATOMIC-QUOTE',
      '2026-11-06T10:05:00.000Z',
      'quote-closing-1',
    ]);
  });

  test('rejects an incomplete durable auto-closure acknowledgement intent', () => {
    expect(() => queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      autoClosureEmailEventId: 'outbox-auto-close-invalid',
      autoClosureRecipientEmail: 'buyer@example.test',
    }))).toThrow(expect.objectContaining({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' }));
  });

  test('rejects a comparison job without a closed RFQ and fire time', () => {
    expect(() => queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      quoteId: 'quote-not-closed',
      autoClosureComparisonJobId: 'comparison-not-closed',
      autoClosureComparisonFireAt: '2026-11-06T10:05:00.000Z',
    }))).toThrow(expect.objectContaining({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' }));
  });

  test('builds a zero-charge resubmission when the vendor already has an RFQ marker', () => {
    const options = baseOptions({ expectedVendor: vendor({ freeQuotationCredits: 0, quotedRfqIds: [RFQ_ID] }) });
    const built = queries.makeD1VendorQuoteSubmissionStatements(options);
    expect(built.alreadyQuoted).toBe(true);
    expect(built.creditCharged).toBe(0);
    expect(built.updatedVendor.freeQuotationCredits).toBe(0);
  });

  test('parses raw record variants and serializes snapshot inputs', () => {
    expect(queries.parseRaw('{"id":"rfq-parsed"}')).toEqual({ id: 'rfq-parsed' });
    expect(queries.parseRaw({ id: 'rfq-object' })).toEqual({ id: 'rfq-object' });
    expect(queries.parseRaw('[]')).toEqual({});
    expect(queries.parseRaw(null)).toEqual({});
    expect(() => queries.parseRaw('{invalid json')).toThrow(expect.objectContaining({ code: 'INVALID_RFQ_RECORD' }));
    expect(queries.serializeExpectedRaw('{"id":"raw"}')).toBe('{"id":"raw"}');
    expect(queries.serializeExpectedRaw({ id: 'object' })).toBe('{"id":"object"}');
    expect(queries.serializeExpectedRaw(null)).toBe('{}');
    expect(queries.isAlreadyQuoted(vendor(), RFQ_ID, null)).toBe(false);
    expect(queries.isAlreadyQuoted(vendor({ quotedRfqIds: [RFQ_ID] }), RFQ_ID, null)).toBe(true);
    expect(queries.isAlreadyQuoted(vendor(), RFQ_ID, { id: 'ledger' })).toBe(true);
  });

  test('builds nullable RFQ fields and zero-value ledger decisions', () => {
    const options = baseOptions({
      rfqNumber: null,
      isBuyerMapped: true,
      updatedRFQ: { id: RFQ_ID },
      expectedRFQ: JSON.stringify(rfq()),
      expectedVendor: JSON.stringify(vendor()),
    });
    const built = queries.makeD1VendorQuoteSubmissionStatements(options);
    expect(built.creditCharged).toBe(0);
    expect(built.statements[3].params.slice(2, 7)).toEqual([null, null, null, null, null]);
    expect(built.statements[4].params[3]).toBeNull();
  });

  test('does nothing when storage is not configured and validates required snapshots', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toBeNull();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    await expect(queries.submitVendorQuoteInDB({ vendorId: VENDOR_ID })).rejects.toMatchObject({
      statusCode: 400,
      code: 'INVALID_VENDOR_QUOTE_SUBMISSION',
    });
  });

  test('commits the RFQ, vendor balance, and ledger in one PostgreSQL transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1, quotedRfqIds: [RFQ_ID], unlockedRfqIds: [RFQ_ID, 'RFQ-ATOMIC-QUOTE'] });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ vendorId: VENDOR_ID, unitPrice: 250 }], quotesCount: 1 });
    const ledger = { id: 'tx-atomic-quote', vendor_id: VENDOR_ID, amount: -1 };
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [ledger] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    const result = await queries.submitVendorQuoteInDB(baseOptions());

    expect(result).toMatchObject({ rfq: savedRFQ, vendor: savedVendor, creditCharged: 1 });
    expect(client.query).toHaveBeenCalledTimes(7);
    expect(client.query.mock.calls[0][0]).toContain('FOR UPDATE');
    expect(client.query.mock.calls[1][0]).toContain('FOR UPDATE');
    expect(client.query.mock.calls[5][0]).toContain('ON CONFLICT (idempotency_key) DO NOTHING');
    expect(client.query.mock.calls[6][0]).toContain('INSERT INTO rfq_unlocks');
  });

  test('queues the buyer quote email in the same PostgreSQL transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ id: 'quote-pg-1', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-atomic-quote', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'outbox-quote-pg-1' }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-pg-1',
      quoteNotificationEventId: 'outbox-quote-pg-1',
      quoteNotificationRecipient: 'buyer@example.test',
      quoteNotificationRecipientName: 'Buyer Org',
    }));

    expect(client.query).toHaveBeenCalledTimes(8);
    expect(client.query.mock.calls[7][0]).toContain('INSERT INTO event_outbox');
    expect(client.query.mock.calls[7][1]).toEqual([
      'outbox-quote-pg-1',
      'rfq_quote_received_email',
      JSON.stringify({
        rfqId: RFQ_ID,
        quoteId: 'quote-pg-1',
        recipientEmail: 'buyer@example.test',
        recipientName: 'Buyer Org',
      }),
      'pending',
    ]);
  });

  test('queues the vendor quote acknowledgement in the same PostgreSQL transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ id: 'quote-vendor-ack-pg', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-atomic-quote', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-vendor-ack-pg',
      vendorQuoteAcknowledgementEventId: 'outbox-vendor-ack-pg',
      vendorQuoteAcknowledgementRecipient: 'vendor@example.test',
      vendorQuoteAcknowledgementRecipientName: 'Vendor Org',
      vendorQuoteAcknowledgementBuyerEmail: 'buyer@example.test',
    }));

    expect(client.query).toHaveBeenCalledTimes(8);
    expect(client.query.mock.calls[7][0]).toContain('INSERT INTO event_outbox');
    expect(client.query.mock.calls[7][1]).toEqual([
      'outbox-vendor-ack-pg',
      'rfq_vendor_quote_ack_email',
      JSON.stringify({
        rfqId: RFQ_ID,
        quoteId: 'quote-vendor-ack-pg',
        recipientEmail: 'vendor@example.test',
        recipientName: 'Vendor Org',
        buyerEmail: 'buyer@example.test',
        cc: null,
      }),
    ]);
  });

  test('sanitizes, deduplicates, and filters malformed vendor quote acknowledgement CC entries', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ id: 'quote-vendor-ack-cc-sanitize', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-vendor-ack-cc-sanitize', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-vendor-ack-cc-sanitize',
      updatedRFQ: savedRFQ,
      vendorQuoteAcknowledgementEventId: 'outbox-vendor-ack-cc-sanitize',
      vendorQuoteAcknowledgementRecipient: 'vendor@example.test',
      vendorQuoteAcknowledgementRecipientName: 'Vendor Org',
      vendorQuoteAcknowledgementBuyerEmail: 'buyer@example.test',
      vendorQuoteAcknowledgementCc: ' Sales@Vendor.test , , invalid-email, sales@vendor.test, manager@vendor.test ',
    }));

    expect(JSON.parse(client.query.mock.calls[7][1][2]).cc).toBe('sales@vendor.test, manager@vendor.test');
  });

  test('queues a buyer profile reminder in the same PostgreSQL quote transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ id: 'quote-profile-reminder-pg', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-profile-reminder', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'outbox-profile-reminder-rfq-1' }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-profile-reminder-pg',
      buyerProfileReminderEventId: 'outbox-profile-reminder-rfq-1',
      buyerProfileReminderRecipient: 'buyer@example.test',
      buyerProfileReminderRecipientName: 'Buyer Organization',
    }));

    expect(client.query).toHaveBeenCalledTimes(8);
    expect(client.query.mock.calls[7][0]).toContain('INSERT INTO event_outbox');
    expect(client.query.mock.calls[7][1]).toEqual([
      'outbox-profile-reminder-rfq-1',
      'buyer_profile_completion_reminder_email',
      JSON.stringify({
        rfqId: RFQ_ID,
        quoteId: 'quote-profile-reminder-pg',
        recipientEmail: 'buyer@example.test',
        recipientName: 'Buyer Organization',
      }),
    ]);
  });

  test('stores onboarding-deferred quote event state with the PostgreSQL quote transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ id: 'quote-pg-onboarding-1', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-onboarding-quote', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'outbox-quote-pg-onboarding-1' }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-pg-onboarding-1',
      quoteNotificationEventId: 'outbox-quote-pg-onboarding-1',
      quoteNotificationRecipient: 'buyer@example.test',
      quoteNotificationPendingOnboarding: true,
    }));

    expect(client.query.mock.calls[7][0]).toContain('VALUES ($1, $2, $3::jsonb, $4, now()');
    expect(client.query.mock.calls[7][1][3]).toBe('onboarding');
  });

  test('queues an auto-closure acknowledgement in the same PostgreSQL transaction', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1 });
    const savedRFQ = rfq({ status: 'Closed', quotes: [{ id: 'quote-pg-close-1', vendorId: VENDOR_ID }] });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: savedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-atomic-quote', amount: -1 }] })
      .mockResolvedValueOnce({ rows: [{ id: 'outbox-auto-close-pg-1' }] })
      .mockResolvedValueOnce({ rows: [] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-pg-close-1',
      autoClosureEmailEventId: 'outbox-auto-close-pg-1',
      autoClosureRecipientEmail: 'buyer@example.test',
      autoClosureRecipientName: 'Buyer Org',
      autoClosureComparisonJobId: 'comparison-rfq-atomic-quote',
      autoClosureComparisonFireAt: '2026-11-06T10:05:00.000Z',
      updatedRFQ: rfq({ status: 'Closed', quotes: [{ id: 'quote-pg-close-1', vendorId: VENDOR_ID }] }),
    }));

    expect(client.query).toHaveBeenCalledTimes(9);
    expect(client.query.mock.calls[7][0]).toContain('INSERT INTO event_outbox');
    expect(client.query.mock.calls[7][1]).toEqual([
      'outbox-auto-close-pg-1',
      'rfq_auto_closure_ack_email',
      JSON.stringify({
        rfqId: RFQ_ID,
        quoteId: 'quote-pg-close-1',
        recipientEmail: 'buyer@example.test',
        recipientName: 'Buyer Org',
      }),
    ]);
    expect(client.query.mock.calls[8][0]).toContain('INSERT INTO rfq_comparison_queue');
    expect(client.query.mock.calls[8][1]).toEqual([
      'comparison-rfq-atomic-quote',
      RFQ_ID,
      'RFQ-ATOMIC-QUOTE',
      '2026-11-06T10:05:00.000Z',
    ]);
  });

  test('writes null optional RFQ columns for a sparse PostgreSQL quote update', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const updatedRFQ = { id: RFQ_ID };
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: updatedRFQ }] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-sparse', amount: -1 }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    await queries.submitVendorQuoteInDB(baseOptions({ updatedRFQ }));

    expect(client.query.mock.calls[4][1]).toEqual([
      RFQ_ID,
      null,
      null,
      null,
      null,
      null,
      JSON.stringify({ ...updatedRFQ, currency: 'INR' }),
    ]);
  });

  test('returns missing and concurrent snapshot outcomes without writes', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const client = { query: jest.fn().mockResolvedValueOnce({ rows: [] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toEqual({ notFound: true });

    client.query.mockReset()
      .mockResolvedValueOnce({ rows: [{ raw: vendor({ name: 'newer vendor state' }) }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] });
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toEqual({ conflict: true });
    expect(client.query).toHaveBeenCalledTimes(2);
  });

  test('rejects exhausted PostgreSQL credits and leaves both rows unchanged', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const exhausted = vendor({ freeQuotationCredits: 0, freeRfqDownloadCredits: 0 });
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: exhausted }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ expectedVendor: exhausted }))).resolves.toMatchObject({
      creditsExhausted: true,
      freeCreditsRemaining: 0,
    });
    expect(client.query).toHaveBeenCalledTimes(3);
  });

  test('allows a replay without a second debit and records the missing zero-value ledger row', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const replayVendor = vendor({ freeQuotationCredits: 0, freeRfqDownloadCredits: 0, quotedRfqIds: [RFQ_ID] });
    const replayRFQ = rfq({ quotes: [{ vendorId: VENDOR_ID, unitPrice: 200 }] });
    const savedVendor = { ...replayVendor, unlockedRfqIds: [RFQ_ID, 'RFQ-ATOMIC-QUOTE'] };
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: replayVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: replayRFQ }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: savedVendor }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq({ ...replayRFQ, quotesCount: 1 }) }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ id: 'tx-replay', amount: 0 }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation((callback) => callback(client));

    const result = await queries.submitVendorQuoteInDB(baseOptions({ expectedVendor: replayVendor, expectedRFQ: replayRFQ, isResubmission: true }));
    expect(result.creditCharged).toBe(0);
    expect(Math.abs(client.query.mock.calls[5][1][3])).toBe(0);
    expect(client.query).toHaveBeenCalledTimes(7);
  });

  test('rejects missing PostgreSQL row writes and a missing idempotency ledger', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const client = { query: jest.fn()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] }) };
    jest.spyOn(pool, 'withTransaction').mockImplementation(async (callback) => callback(client));
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('updated no persisted vendor or RFQ row');

    client.query.mockReset()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('updated no persisted vendor or RFQ row');

    client.query.mockReset()
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
      .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] });
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('did not persist its idempotency ledger');
  });

  test('rejects the non-atomic D1 HTTP adapter and records the failure', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue({ _isHttpClient: true });
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toMatchObject({
      statusCode: 503,
      code: 'ATOMIC_PERSISTENCE_REQUIRED',
    });
  });

  test('commits through the D1 batch and returns its persisted rows', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const batch = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue(d1Rows());
    const result = await queries.submitVendorQuoteInDB(baseOptions());
    expect(result.creditCharged).toBe(1);
    expect(result.rfq.quotesCount).toBe(1);
    expect(batch).toHaveBeenCalledWith(expect.any(Object), expect.arrayContaining([
      expect.objectContaining({ text: expect.stringContaining('changes() > 0') }),
    ]));
  });

  test('classifies missing D1 rows, stale snapshots, and exhausted credits', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const batch = jest.spyOn(d1Bridge, 'batchD1');
    batch.mockResolvedValueOnce([{ rows: [] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toEqual({ notFound: true });

    batch.mockResolvedValueOnce([{ rows: [{ raw: vendor({ name: 'newer' }) }] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toEqual({ conflict: true });

    const noCredits = vendor({ freeQuotationCredits: 0, freeRfqDownloadCredits: 0 });
    batch.mockResolvedValueOnce([{ rows: [{ raw: noCredits }] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions({ expectedVendor: noCredits }))).resolves.toMatchObject({
      creditsExhausted: true,
      freeCreditsRemaining: 0,
    });
  });

  test('reports failed D1 guarded writes and transaction errors', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const batch = jest.spyOn(d1Bridge, 'batchD1');
    batch.mockResolvedValueOnce([{ rows: [{ raw: vendor() }] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [] }, { rows: [] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).resolves.toEqual({ conflict: true });

    batch.mockResolvedValueOnce([{ rows: [{ raw: vendor() }] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('not followed by its vendor credit write');

    batch.mockResolvedValueOnce([{ rows: [{ raw: vendor() }] }, { rows: [{ raw: rfq() }] }, { rows: [] }, { rows: [{ raw: rfq() }] }, { rows: [{ raw: vendor() }] }, { rows: [] }]);
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('did not persist its idempotency ledger');

    batch.mockRejectedValueOnce(new Error('D1 batch failed'));
    await expect(queries.submitVendorQuoteInDB(baseOptions())).rejects.toThrow('D1 batch failed');
  });

  test('accepts an existing ledger during a D1 replay without double charging', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const replayVendor = vendor({ freeQuotationCredits: 0, freeRfqDownloadCredits: 0, quotedRfqIds: [RFQ_ID] });
    const ledger = { id: 'existing-ledger', amount: -1 };
    const batch = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue(d1Rows({
      initialVendor: replayVendor,
      existingLedger: ledger,
      newLedger: null,
      savedVendor: { ...replayVendor, unlockedRfqIds: [RFQ_ID, 'RFQ-ATOMIC-QUOTE'] },
      savedRFQ: rfq({ status: 'In Evaluation', quotes: [{ vendorId: VENDOR_ID, unitPrice: 250 }], quotesCount: 1 }),
    }));
    const result = await queries.submitVendorQuoteInDB(baseOptions({ expectedVendor: replayVendor, isResubmission: true }));
    expect(result).toMatchObject({ vendor: expect.any(Object), rfq: expect.any(Object), transaction: ledger });
    expect(result.creditCharged).toBe(0);
    expect(result.transaction).toBe(ledger);
    expect(batch).toHaveBeenCalledTimes(1);
  });

  test('preserves and prefers explicit snapshot raw strings for D1 compare-and-swap statements', () => {
    const rawRfq = '{"id":"rfq-custom","customKey":"val"}';
    const rawVendor = '{"id":"vendor-custom","customKey":"val"}';
    const built = queries.makeD1VendorQuoteSubmissionStatements(baseOptions({
      expectedRFQRaw: rawRfq,
      expectedVendorRaw: rawVendor,
    }));
    expect(built.statements[3].params[8]).toBe(rawRfq);
    expect(built.statements[3].params[9]).toBe(rawVendor);
    expect(built.statements[4].params[1]).toBe(rawVendor);
    expect(built.statements[3].text).toContain('json(raw) = json($9)');
    expect(built.statements[4].text).toContain('json(raw) = json($2)');
  });

  test('does not conflict on D1 when stored vendor JSON contains a legacy dummy PAN or tempPassword stripped on domain reads', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const rawVendorWithDummyPan = JSON.stringify({
      ...vendor(),
      pan: 'ABCPE1234F',
      panNumber: 'ABCPE1234F',
      tempPassword: 'one-time-password',
    });
    const normalizedExpectedVendor = vendor();
    const savedVendor = vendor({ freeQuotationCredits: 1, freeRfqDownloadCredits: 1, quotedRfqIds: [RFQ_ID], unlockedRfqIds: [RFQ_ID, 'RFQ-ATOMIC-QUOTE'] });
    const savedRFQ = rfq({ status: 'In Evaluation', quotes: [{ vendorId: VENDOR_ID, unitPrice: 250 }], quotesCount: 1 });
    jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue(d1Rows({
      initialVendor: rawVendorWithDummyPan,
      savedVendor,
      savedRFQ,
    }));

    const result = await queries.submitVendorQuoteInDB(baseOptions({
      expectedVendor: normalizedExpectedVendor,
      expectedVendorRaw: rawVendorWithDummyPan,
    }));

    expect(result).toMatchObject({ vendor: savedVendor, rfq: savedRFQ, creditCharged: 1 });
  });

  test('rejects incomplete PostgreSQL outbox and comparison intents', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
    const mockClient = () => ({
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ raw: vendor() }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'ledger-1' }] }),
    });

    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(mockClient()));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ quoteNotificationEventId: 'ev-1' }))).rejects.toMatchObject({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' });

    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(mockClient()));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ buyerProfileReminderEventId: 'ev-2' }))).rejects.toMatchObject({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' });

    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(mockClient()));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ vendorQuoteAcknowledgementEventId: 'ev-3' }))).rejects.toMatchObject({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' });

    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(mockClient()));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ autoClosureEmailEventId: 'ev-4' }))).rejects.toMatchObject({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' });

    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(mockClient()));
    await expect(queries.submitVendorQuoteInDB(baseOptions({ autoClosureComparisonJobId: 'job-1' }))).rejects.toMatchObject({ code: 'INVALID_VENDOR_QUOTE_SUBMISSION' });
  });

  test('handles subscriber quote submission in D1 and PostgreSQL with unlock markers', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
    jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);

    // 1. Connect subscriber without unlock: charges 1 credit
    const subVendor = vendor({ subscriptionPlan: 'connect', rfqDownloadsUsed: 10, unlockedRfqIds: [] });
    const subOpts = baseOptions({ expectedVendor: subVendor });
    const client1 = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: subVendor }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ raw: { ...subVendor, rfqDownloadsUsed: 11 } }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'ledger-sub' }] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(client1));
    const res1 = await queries.submitVendorQuoteInDB(subOpts);
    expect(res1.creditCharged).toBe(1);

    // 2. Connect subscriber with unlock by rfqNumber: charges 0 credits
    const unlockedSubVendor = vendor({ subscriptionPlan: 'connect', rfqDownloadsUsed: 10, unlockedRfqIds: ['RFQ-ATOMIC-QUOTE'] });
    const unlockedOpts = baseOptions({ expectedVendor: unlockedSubVendor });
    const client2 = {
      query: jest.fn()
        .mockResolvedValueOnce({ rows: [{ raw: unlockedSubVendor }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ raw: unlockedSubVendor }] })
        .mockResolvedValueOnce({ rows: [{ raw: rfq() }] })
        .mockResolvedValueOnce({ rows: [{ id: 'ledger-sub-0' }] }),
    };
    jest.spyOn(pool, 'withTransaction').mockImplementation((cb) => cb(client2));
    const res2 = await queries.submitVendorQuoteInDB(unlockedOpts);
    expect(res2.creditCharged).toBe(0);
  });
});

let DatabaseSync;
try {
  ({ DatabaseSync } = require('node:sqlite'));
} catch {
  // node:sqlite requires Node 22+
}
const describeWithSqlite = DatabaseSync ? describe : describe.skip;

describeWithSqlite('vendorQuoteSubmissionQueries D1 SQLite execution', () => {
  let db;

  beforeEach(() => {
    db = createD1SqliteDatabase();
    // Run statements directly without running EXPLAIN QUERY PLAN between batch statements,
    // because SQLite resets changes() to 0 after EXPLAIN QUERY PLAN.
    const run = (sql, args) => {
      const returnsRows = /^\s*(SELECT|WITH)\b/i.test(sql) || /\bRETURNING\b/i.test(sql);
      if (returnsRows) {
        const results = db.prepare(sql).all(...args);
        return { results, success: true, meta: { changes: results.length } };
      }
      const info = db.prepare(sql).run(...args);
      return { results: [], success: true, meta: { changes: Number(info?.changes || 0) } };
    };
    globalThis.__CF_ENV__ = {
      DB: {
        prepare(sql) {
          return {
            bind: (...args) => ({ all: async () => run(sql, args) }),
            all: async () => run(sql, []),
          };
        },
        async batch(preparedStatements) {
          const out = [];
          for (const stmt of preparedStatements) {
            out.push(await stmt.all());
          }
          return out;
        },
      },
    };
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete globalThis.__CF_ENV__;
    if (db) db.close();
  });

  test('executes D1 vendor quote submission with vendor quote acknowledgement and buyer notifications cleanly in SQLite', async () => {
    const initialVendor = vendor({ email: 'sales@sharvielectronics.com', name: 'Sharvi Electronics' });
    const initialRFQ = rfq();
    const updatedRFQ = rfq({
      status: 'In Evaluation',
      quotes: [{ id: 'quote-sqlite-1', vendorId: VENDOR_ID, unitPrice: 250, currency: 'INR' }],
      quotesCount: 1,
    });
    const vendorRaw = JSON.stringify(initialVendor);
    const rfqRaw = JSON.stringify(initialRFQ);

    db.prepare('INSERT INTO vendors (id, email, major_category, status, source, raw) VALUES (?, ?, ?, ?, ?, ?)')
      .run(VENDOR_ID, initialVendor.email, 'Pumps', 'Approved', 'manual', vendorRaw);
    db.prepare('INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, raw) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(RFQ_ID, initialRFQ.rfqNumber, initialRFQ.category, initialRFQ.status, initialRFQ.sourcingMode, initialRFQ.budget, rfqRaw);

    const result = await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-sqlite-1',
      expectedVendor: initialVendor,
      expectedVendorRaw: vendorRaw,
      expectedRFQ: initialRFQ,
      expectedRFQRaw: rfqRaw,
      updatedRFQ,
      quoteNotificationEventId: 'outbox-buyer-sqlite-1',
      quoteNotificationRecipient: 'buyer@example.test',
      quoteNotificationRecipientName: 'Buyer Org',
      vendorQuoteAcknowledgementEventId: 'outbox-ack-sqlite-1',
      vendorQuoteAcknowledgementRecipient: 'sales@sharvielectronics.com',
      vendorQuoteAcknowledgementRecipientName: 'Sharvi Electronics',
      vendorQuoteAcknowledgementBuyerEmail: 'buyer@example.test',
      vendorQuoteAcknowledgementCc: ' Ops@Vendor.test , sales@sharvielectronics.com , ops@vendor.test ',
    }));

    expect(result.creditCharged).toBe(1);
    expect(result.vendor.freeQuotationCredits).toBe(1);
    expect(result.rfq.quotes).toHaveLength(1);
    expect(result.rfq.quotes[0].id).toBe('quote-sqlite-1');

    const persistedRfq = JSON.parse(db.prepare('SELECT raw FROM rfqs WHERE id = ?').get(RFQ_ID).raw);
    expect(persistedRfq.quotes).toHaveLength(1);
    expect(persistedRfq.status).toBe('In Evaluation');

    const ackRow = db.prepare('SELECT id, event_type, status, raw FROM event_outbox WHERE id = ?').get('outbox-ack-sqlite-1');
    expect(ackRow).toMatchObject({
      id: 'outbox-ack-sqlite-1',
      event_type: 'rfq_vendor_quote_ack_email',
      status: 'pending',
    });
    expect(JSON.parse(ackRow.raw)).toEqual({
      rfqId: RFQ_ID,
      quoteId: 'quote-sqlite-1',
      recipientEmail: 'sales@sharvielectronics.com',
      recipientName: 'Sharvi Electronics',
      buyerEmail: 'buyer@example.test',
      cc: 'ops@vendor.test, sales@sharvielectronics.com',
    });

    const buyerRow = db.prepare('SELECT id, event_type, status, raw FROM event_outbox WHERE id = ?').get('outbox-buyer-sqlite-1');
    expect(buyerRow).toMatchObject({
      id: 'outbox-buyer-sqlite-1',
      event_type: 'rfq_quote_received_email',
      status: 'pending',
    });
  });

  test('executes D1 auto-closure outbox, profile reminder, and comparison queue statements cleanly in SQLite', async () => {
    const initialVendor = vendor({ email: 'sales2@example.test', name: 'Closing Vendor' });
    const initialRFQ = rfq({ status: 'In Evaluation' });
    const closingRFQ = rfq({
      status: 'Closed',
      quotes: [{ id: 'quote-close-sqlite-1', vendorId: VENDOR_ID, unitPrice: 180, currency: 'INR' }],
      quotesCount: 1,
    });
    const vendorRaw = JSON.stringify(initialVendor);
    const rfqRaw = JSON.stringify(initialRFQ);

    db.prepare('INSERT INTO vendors (id, email, major_category, status, source, raw) VALUES (?, ?, ?, ?, ?, ?)')
      .run(VENDOR_ID, initialVendor.email, 'Pumps', 'Approved', 'manual', vendorRaw);
    db.prepare('INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, raw) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(RFQ_ID, initialRFQ.rfqNumber, initialRFQ.category, initialRFQ.status, initialRFQ.sourcingMode, initialRFQ.budget, rfqRaw);

    const result = await queries.submitVendorQuoteInDB(baseOptions({
      quoteId: 'quote-close-sqlite-1',
      expectedVendor: initialVendor,
      expectedVendorRaw: vendorRaw,
      expectedRFQ: initialRFQ,
      expectedRFQRaw: rfqRaw,
      updatedRFQ: closingRFQ,
      buyerProfileReminderEventId: 'outbox-profile-sqlite-1',
      buyerProfileReminderRecipient: 'buyer@example.test',
      buyerProfileReminderRecipientName: 'Buyer Org',
      vendorQuoteAcknowledgementEventId: 'outbox-ack-close-sqlite-1',
      vendorQuoteAcknowledgementRecipient: 'sales2@example.test',
      vendorQuoteAcknowledgementRecipientName: 'Closing Vendor',
      autoClosureEmailEventId: 'outbox-autoclose-sqlite-1',
      autoClosureRecipientEmail: 'buyer@example.test',
      autoClosureRecipientName: 'Buyer Org',
      autoClosureComparisonJobId: 'comp-sqlite-1',
      autoClosureComparisonFireAt: '2026-12-20T10:00:00.000Z',
    }));

    expect(result.rfq.status).toBe('Closed');
    expect(db.prepare('SELECT id, event_type FROM event_outbox WHERE id = ?').get('outbox-profile-sqlite-1')).toMatchObject({
      id: 'outbox-profile-sqlite-1',
      event_type: 'buyer_profile_completion_reminder_email',
    });
    expect(db.prepare('SELECT id, event_type FROM event_outbox WHERE id = ?').get('outbox-autoclose-sqlite-1')).toMatchObject({
      id: 'outbox-autoclose-sqlite-1',
      event_type: 'rfq_auto_closure_ack_email',
    });
    expect(db.prepare('SELECT id, rfq_id, status FROM rfq_comparison_queue WHERE id = ?').get('comp-sqlite-1')).toMatchObject({
      id: 'comp-sqlite-1',
      rfq_id: RFQ_ID,
      status: 'pending',
    });
  });

  test('enforces mode_0 (-1 for all vendors & unlockedRfqIds write-back), mode_2/mode_3 network vs buyer-uploaded, anti-double-charge, and mode_1 parity in SQLite', async () => {
    const insertPair = (vObj, rObj) => {
      db.prepare('INSERT OR REPLACE INTO vendors (id, email, major_category, status, source, raw) VALUES (?, ?, ?, ?, ?, ?)')
        .run(vObj.id, vObj.email || `${vObj.id}@test.com`, 'Pumps', 'Approved', vObj.source || 'procucev_network', JSON.stringify(vObj));
      db.prepare('INSERT OR REPLACE INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, raw) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(rObj.id, rObj.rfqNumber, rObj.category, rObj.status, rObj.sourcingMode, rObj.budget, JSON.stringify(rObj));
    };

    // 1. mode_0: buyer-uploaded internal vendor (1st time, not unlocked) deducts -1 & records rfq.id + rfq.rfqNumber in unlockedRfqIds
    const vM0Internal = vendor({
      id: 'v-m0-internal',
      source: 'buyer_uploaded',
      buyerId: 'buyer-1',
      freeQuotationCredits: 4,
      freeRfqDownloadCredits: 4,
      rfqDownloadsUsed: 0,
    });
    const rM0 = rfq({ id: 'rfq-m0-1', rfqNumber: 'RFQ-M0-1', sourcingMode: 'mode_0', buyerAccountId: 'buyer-1' });
    insertPair(vM0Internal, rM0);
    const resM0Int = await queries.submitVendorQuoteInDB({
      vendorId: vM0Internal.id,
      rfqId: rM0.id,
      rfqNumber: rM0.rfqNumber,
      transactionId: 'tx-m0-int',
      idempotencyKey: `rfq-quote:${vM0Internal.id}:${rM0.id}`,
      isBuyerMapped: true, // ignored in mode_0
      isResubmission: false,
      quoteId: 'q-m0-int',
      expectedVendor: vM0Internal,
      expectedRFQ: rM0,
      updatedRFQ: { ...rM0, status: 'In Evaluation', quotes: [{ id: 'q-m0-int', vendorId: vM0Internal.id, unitPrice: 100 }], quotesCount: 1 },
    });
    expect(resM0Int.creditCharged).toBe(1);
    expect(resM0Int.vendor.freeQuotationCredits).toBe(3);
    expect(resM0Int.vendor.rfqDownloadsUsed).toBe(1);
    expect(resM0Int.vendor.unlockedRfqIds).toEqual(expect.arrayContaining([rM0.id, rM0.rfqNumber]));
    expect(db.prepare('SELECT transaction_type, amount FROM vendor_credit_transactions WHERE id = ?').get('tx-m0-int')).toEqual({
      transaction_type: 'RFQ_QUOTE',
      amount: -1,
    });

    // 2. mode_0: subscribed Connect (case-normalized 'Connect') & UNLIMITED with 0 free credits both deduct -1 without blocking UNLIMITED
    const vM0Connect = vendor({
      id: 'v-m0-connect',
      subscriptionPlan: 'Connect',
      isSubscribed: true,
      rfqDownloadsUsed: 49,
    });
    const rM0Sub = rfq({ id: 'rfq-m0-sub', rfqNumber: 'RFQ-M0-SUB', sourcingMode: 'mode_0' });
    insertPair(vM0Connect, rM0Sub);
    const resM0Conn = await queries.submitVendorQuoteInDB({
      vendorId: vM0Connect.id,
      rfqId: rM0Sub.id,
      rfqNumber: rM0Sub.rfqNumber,
      transactionId: 'tx-m0-conn',
      idempotencyKey: `rfq-quote:${vM0Connect.id}:${rM0Sub.id}`,
      isBuyerMapped: false,
      isResubmission: false,
      quoteId: 'q-m0-conn',
      expectedVendor: vM0Connect,
      expectedRFQ: rM0Sub,
      updatedRFQ: { ...rM0Sub, status: 'In Evaluation', quotes: [{ id: 'q-m0-conn', vendorId: vM0Connect.id, unitPrice: 110 }], quotesCount: 1 },
    });
    expect(resM0Conn.creditCharged).toBe(1);
    expect(resM0Conn.vendor.rfqDownloadsUsed).toBe(50);

    // Exhausted Connect (50/50 used) in mode_0 is blocked with creditsExhausted
    const rM0Sub2 = rfq({ id: 'rfq-m0-sub2', rfqNumber: 'RFQ-M0-SUB2', sourcingMode: 'mode_0' });
    insertPair(resM0Conn.vendor, rM0Sub2);
    const resM0ConnExh = await queries.submitVendorQuoteInDB({
      vendorId: vM0Connect.id,
      rfqId: rM0Sub2.id,
      rfqNumber: rM0Sub2.rfqNumber,
      transactionId: 'tx-m0-conn-exh',
      idempotencyKey: `rfq-quote:${vM0Connect.id}:${rM0Sub2.id}`,
      isBuyerMapped: false,
      isResubmission: false,
      quoteId: 'q-m0-conn-exh',
      expectedVendor: resM0Conn.vendor,
      expectedRFQ: rM0Sub2,
      updatedRFQ: { ...rM0Sub2, quotes: [{ id: 'q-m0-conn-exh', vendorId: vM0Connect.id, unitPrice: 110 }], quotesCount: 1 },
    });
    expect(resM0ConnExh).toMatchObject({ creditsExhausted: true, freeCreditsRemaining: 0 });

    // UNLIMITED with 0 freeQuotationCredits still records -1 and rfqDownloadsUsed + 1 without CREDITS_EXHAUSTED
    const vM0Unlim = vendor({
      id: 'v-m0-unlim',
      subscriptionPlan: 'UNLIMITED',
      isSubscribed: true,
      freeQuotationCredits: 0,
      freeRfqDownloadCredits: 0,
      rfqDownloadsUsed: 2,
    });
    insertPair(vM0Unlim, rM0Sub2);
    const resM0Unlim = await queries.submitVendorQuoteInDB({
      vendorId: vM0Unlim.id,
      rfqId: rM0Sub2.id,
      rfqNumber: rM0Sub2.rfqNumber,
      transactionId: 'tx-m0-unlim',
      idempotencyKey: `rfq-quote:${vM0Unlim.id}:${rM0Sub2.id}`,
      isBuyerMapped: false,
      isResubmission: false,
      quoteId: 'q-m0-unlim',
      expectedVendor: vM0Unlim,
      expectedRFQ: rM0Sub2,
      updatedRFQ: { ...rM0Sub2, status: 'In Evaluation', quotes: [{ id: 'q-m0-unlim', vendorId: vM0Unlim.id, unitPrice: 120 }], quotesCount: 1 },
    });
    expect(resM0Unlim.creditCharged).toBe(1);
    expect(resM0Unlim.vendor.rfqDownloadsUsed).toBe(3);
    expect(resM0Unlim.vendor.freeQuotationCredits).toBe(0);

    // 3. Anti-double-charge: unlocked via rfqNumber & resubmitted via rfqNumber even with 0 credits -> 0 deducted
    const vZeroUnlocked = vendor({
      id: 'v-zero-unlocked',
      freeQuotationCredits: 0,
      freeRfqDownloadCredits: 0,
      unlockedRfqIds: [rM0Sub2.rfqNumber],
    });
    insertPair(vZeroUnlocked, rM0Sub2);
    const resUnlockedZero = await queries.submitVendorQuoteInDB({
      vendorId: vZeroUnlocked.id,
      rfqId: rM0Sub2.id,
      rfqNumber: rM0Sub2.rfqNumber,
      transactionId: 'tx-zero-unl',
      idempotencyKey: `rfq-quote:${vZeroUnlocked.id}:${rM0Sub2.id}`,
      isBuyerMapped: false,
      isResubmission: false,
      quoteId: 'q-zero-unl',
      expectedVendor: vZeroUnlocked,
      expectedRFQ: rM0Sub2,
      updatedRFQ: { ...rM0Sub2, status: 'In Evaluation', quotes: [{ id: 'q-zero-unl', vendorId: vZeroUnlocked.id, unitPrice: 130 }], quotesCount: 1 },
    });
    expect(resUnlockedZero.creditCharged).toBe(0);

    const vZeroQuoted = vendor({
      id: 'v-zero-quoted',
      freeQuotationCredits: 0,
      freeRfqDownloadCredits: 0,
      quotedRfqIds: [rM0Sub2.rfqNumber],
    });
    insertPair(vZeroQuoted, rM0Sub2);
    const resQuotedZero = await queries.submitVendorQuoteInDB({
      vendorId: vZeroQuoted.id,
      rfqId: rM0Sub2.id,
      rfqNumber: rM0Sub2.rfqNumber,
      transactionId: 'tx-zero-q',
      idempotencyKey: `rfq-quote:${vZeroQuoted.id}:${rM0Sub2.id}`,
      isBuyerMapped: false,
      isResubmission: false,
      quoteId: 'q-zero-q',
      expectedVendor: vZeroQuoted,
      expectedRFQ: rM0Sub2,
      updatedRFQ: { ...rM0Sub2, status: 'In Evaluation', quotes: [{ id: 'q-zero-q', vendorId: vZeroQuoted.id, unitPrice: 140 }], quotesCount: 1 },
    });
    expect(resQuotedZero.creditCharged).toBe(0);

    // 4. mode_2 & mode_3: Procucev Network subscribed deducts -1; buyer-uploaded internal deducts 0
    for (const mode of ['mode_2', 'mode_3']) {
      const rMode = rfq({ id: `rfq-${mode}-1`, rfqNumber: `RFQ-${mode.toUpperCase()}-1`, sourcingMode: mode });
      const vNet = vendor({ id: `v-${mode}-net`, subscriptionPlan: 'SELECT', isSubscribed: true, rfqDownloadsUsed: 5 });
      insertPair(vNet, rMode);
      const resNet = await queries.submitVendorQuoteInDB({
        vendorId: vNet.id,
        rfqId: rMode.id,
        rfqNumber: rMode.rfqNumber,
        transactionId: `tx-${mode}-net`,
        idempotencyKey: `rfq-quote:${vNet.id}:${rMode.id}`,
        isBuyerMapped: false,
        isResubmission: false,
        quoteId: `q-${mode}-net`,
        expectedVendor: vNet,
        expectedRFQ: rMode,
        updatedRFQ: { ...rMode, status: 'In Evaluation', quotes: [{ id: `q-${mode}-net`, vendorId: vNet.id, unitPrice: 200 }], quotesCount: 1 },
      });
      expect(resNet.creditCharged).toBe(1);
      expect(resNet.vendor.rfqDownloadsUsed).toBe(6);

      const vBuyerInt = vendor({ id: `v-${mode}-int`, source: 'buyer_uploaded', freeQuotationCredits: 5 });
      insertPair(vBuyerInt, rMode);
      const resInt = await queries.submitVendorQuoteInDB({
        vendorId: vBuyerInt.id,
        rfqId: rMode.id,
        rfqNumber: rMode.rfqNumber,
        transactionId: `tx-${mode}-int`,
        idempotencyKey: `rfq-quote:${vBuyerInt.id}:${rMode.id}`,
        isBuyerMapped: true,
        isResubmission: false,
        quoteId: `q-${mode}-int`,
        expectedVendor: vBuyerInt,
        expectedRFQ: rMode,
        updatedRFQ: { ...rMode, status: 'In Evaluation', quotes: [{ id: `q-${mode}-int`, vendorId: vBuyerInt.id, unitPrice: 210 }], quotesCount: 1 },
      });
      expect(resInt.creditCharged).toBe(0);
      expect(resInt.vendor.freeQuotationCredits).toBe(5);
    }
  });
});
