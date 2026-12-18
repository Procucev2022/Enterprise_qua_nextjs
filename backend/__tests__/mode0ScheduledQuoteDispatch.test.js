const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const pool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const mailerService = require('../src/services/mailerService');
const storeService = require('../src/services/storeService');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const { MODE_0_QUOTE_EMAIL_INTERVAL_MS } = require('../src/config/constants');

describe('Mode 0 Scheduled Quote Email Dispatch via VENDOR_DIRECT_RFQ_EMAIL_ADDRESS', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.restoreAllMocks();
    storeService.rfqs = [];
    storeService.buyerAccounts = [];
    storeService.vendors = [];
    if (storeService._mode0QuoteDispatchInFlight) {
      storeService._mode0QuoteDispatchInFlight.clear();
    }
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
    jest.restoreAllMocks();
  });

  test('D1 SQLite query plans use idx_rfqs_sourcing_mode and idx_rfqs_rfq_number without full table scan', async () => {
    const db = createD1SqliteDatabase();
    const statements = installD1Binding(db);
    try {
      const rfq1 = {
        id: 'rfq-m0-sql-1',
        rfqNumber: 'RFQ-M0-SQL-1',
        sourcingMode: 'mode_0',
        status: 'Quotes Pending',
        buyerEmail: 'buyer.m0@example.test',
        quotes: [{ id: 'q-1', vendorId: 'v-1', unitPrice: 1200, totalPrice: 2400 }],
      };
      const rfqMode1 = {
        id: 'rfq-m1-sql-1',
        rfqNumber: 'RFQ-M1-SQL-1',
        sourcingMode: 'mode_1',
        status: 'Quotes Pending',
        buyerEmail: 'buyer.m1@example.test',
        quotes: [{ id: 'q-2', vendorId: 'v-2', unitPrice: 900, totalPrice: 900 }],
      };
      db.prepare(
        `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, raw) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(rfq1.id, rfq1.rfqNumber, 'Valves', rfq1.status, 'mode_0', JSON.stringify(rfq1));
      db.prepare(
        `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, raw) VALUES (?, ?, ?, ?, ?, ?)`
      ).run(rfqMode1.id, rfqMode1.rfqNumber, 'Valves', rfqMode1.status, 'mode_1', JSON.stringify(rfqMode1));

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const listed = await domainQueries.listMode0RfqsWithQuotesFromDB(10);
      expect(listed).toHaveLength(1);
      expect(listed[0].rfqNumber).toBe('RFQ-M0-SQL-1');

      const claimed = await domainQueries.claimMode0QuoteEmailDispatchInDB('RFQ-M0-SQL-1', {
        signature: '1:abc',
        dispatchedAtIso: '2026-12-18T10:00:00.000Z',
        dispatchedCount: 1,
        expectedPreviousSignature: '',
      });
      expect(claimed).not.toBeNull();
      expect(claimed.mode0QuoteDispatchSignature).toBe('1:abc');

      // Overlapping claim for the same signature must fail atomically
      const duplicateClaim = await domainQueries.claimMode0QuoteEmailDispatchInDB('RFQ-M0-SQL-1', {
        signature: '1:abc',
        dispatchedAtIso: '2026-12-18T10:00:05.000Z',
        dispatchedCount: 1,
        expectedPreviousSignature: '',
      });
      expect(duplicateClaim).toBeNull();

      // Release back to empty clears the fields
      await expect(
        domainQueries.releaseMode0QuoteEmailDispatchClaimInDB('RFQ-M0-SQL-1', { previousSignature: '' })
      ).resolves.toBe(true);
      const afterClear = await domainQueries.listMode0RfqsWithQuotesFromDB(10);
      expect(afterClear[0].mode0QuoteDispatchSignature).toBeUndefined();

      // Claim once, then claim a second signature and restore back to first signature
      await domainQueries.claimMode0QuoteEmailDispatchInDB('RFQ-M0-SQL-1', {
        signature: '1:abc',
        dispatchedAtIso: '2026-12-18T10:00:00.000Z',
        dispatchedCount: 1,
        expectedPreviousSignature: '',
      });
      await domainQueries.claimMode0QuoteEmailDispatchInDB('RFQ-M0-SQL-1', {
        signature: '2:def',
        dispatchedAtIso: '2026-12-18T11:00:00.000Z',
        dispatchedCount: 2,
        expectedPreviousSignature: '1:abc',
      });
      await domainQueries.releaseMode0QuoteEmailDispatchClaimInDB('RFQ-M0-SQL-1', {
        previousSignature: '1:abc',
        previousDispatchedAt: '2026-12-18T10:00:00.000Z',
        previousCount: 1,
      });
      const restored = await domainQueries.listMode0RfqsWithQuotesFromDB(10);
      expect(restored[0].mode0QuoteDispatchSignature).toBe('1:abc');
      expect(restored[0].mode0QuoteDispatchedCount).toBe(1);

      const allPlans = statements.flatMap((s) => s.plan || []).join(' | ');
      expect(allPlans).toContain('USING INDEX idx_rfqs_sourcing_mode');
      expect(allPlans).toMatch(/USING INDEX .*rfq/i);
      expect(allPlans).not.toContain('SCAN rfqs');
    } finally {
      delete globalThis.__CF_ENV__;
      db.close();
    }
  });

  test('mailerService routes mode_0 comparison email via VENDOR_DIRECT_RFQ_EMAIL_ADDRESS while keeping modes 1/2/3 untouched', async () => {
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS = 'direct-gateway@procucev.test';
    process.env.EMAIL_GATEWAY_ADDRESS = 'buyer-rfq@procucev.test';
    process.env.SMTP_FROM = 'default-buyer@procucev.test';

    const mode0Mail = mailerService.buildRfqFinalComparisonEmail('buyer@client.test', {
      rfq: { rfqNumber: 'RFQ-M0-MAIL-1', title: 'Valves', sourcingMode: 'mode_0' },
      quotes: [{ vendorName: 'Vendor One', unitPrice: 500, totalPrice: 1000 }],
      recipientName: 'Buyer One',
    });
    expect(mode0Mail.from).toContain('direct-gateway@procucev.test');
    expect(mode0Mail.replyTo).toBe('buyer-rfq@procucev.test');
    expect(mode0Mail.attachments).toBeUndefined();
    expect(mode0Mail.html).not.toContain('Quotation Comparison Matrix');
    expect(mode0Mail.html).toContain('1 quotation received.');

    for (const mode of ['mode_1', 'mode_2', 'mode_3']) {
      const otherMail = mailerService.buildRfqFinalComparisonEmail('buyer@client.test', {
        rfq: { rfqNumber: `RFQ-${mode}`, title: 'Valves', sourcingMode: mode },
        quotes: [{ vendorName: 'Vendor One', unitPrice: 500, totalPrice: 1000 }],
      });
      expect(otherMail.from).toContain('default-buyer@procucev.test');
      expect(otherMail.replyTo).toBeUndefined();
      expect(otherMail.html).toContain('Quotation Comparison Matrix');
      expect(otherMail.attachments).toHaveLength(2);
    }

    const sendRes = await mailerService.sendRfqFinalComparisonEmail('buyer@client.test', {
      rfq: { rfqNumber: 'RFQ-M0-MAIL-1', title: 'Valves', sourcingMode: 'mode_0' },
      quotes: [{ vendorName: 'Vendor One', unitPrice: 500, totalPrice: 1000 }],
    });
    expect(sendRes).toEqual({ sent: false, success: false, status: 'skipped', reason: 'test environment' });
  });

  test('Mode 0 quote skips immediate RFQ_QUOTE_RECEIVED_EMAIL, dispatches on scheduler tick, avoids duplicates, and resends on new/updated quotes', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const hydrateSpy = jest.spyOn(storeService, 'hydrateFromDB');

    const rfq = {
      id: 'rfq-m0-sched-1',
      rfqNumber: 'RFQ-M0-SCHED-1',
      title: 'Industrial Pumps',
      sourcingMode: 'mode_0',
      status: 'Quotes Pending',
      buyerEmail: 'buyer.sched@client.test',
      buyerName: 'Sched Buyer',
      quotes: [],
    };
    storeService.rfqs = [rfq];

    const delivery = await storeService.submitVendorQuoteDurably(
      rfq.id,
      { vendorId: 'v-1', vendorName: 'Vendor Alpha', unitPrice: 1000, totalPrice: 2000, submittedAt: '2026-12-18T09:00:00Z' },
      { includeDeliveryState: true, deferV0BuyerDispatch: true }
    );
    expect(delivery.buyerQuoteNotificationQueued).toBe(false);

    const sendSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockResolvedValue({ sent: true });

    // First scheduler tick dispatches quote #1
    const t0 = new Date('2026-12-18T10:00:00Z');
    const run1 = await rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs(10, { now: t0 });
    expect(run1).toEqual({ checked: 1, dispatched: 1, skipped: 0, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0]).toBe('buyer.sched@client.test');
    expect(sendSpy.mock.calls[0][1].quotes).toHaveLength(1);
    expect(hydrateSpy).not.toHaveBeenCalled();

    // Second scheduler tick with no new quotes does NOT resend
    const t1 = new Date(t0.getTime() + MODE_0_QUOTE_EMAIL_INTERVAL_MS + 1000);
    const run2 = await rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs(10, { now: t1 });
    expect(run2).toEqual({ checked: 1, dispatched: 0, skipped: 1, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // Second vendor quote arrives before interval elapses -> throttled until interval passes
    storeService.rfqs[0].quotes.push({
      id: 'q-2',
      vendorId: 'v-2',
      vendorName: 'Vendor Beta',
      unitPrice: 950,
      totalPrice: 1900,
      submittedAt: '2026-12-18T10:05:00Z',
    });
    const tBeforeInterval = new Date(t0.getTime() + 5 * 60 * 1000);
    const runThrottled = await rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs(10, { now: tBeforeInterval });
    expect(runThrottled).toEqual({ checked: 1, dispatched: 0, skipped: 1, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // After interval passes -> updated comparison email sent with 2 quotes
    const t2 = new Date(t0.getTime() + MODE_0_QUOTE_EMAIL_INTERVAL_MS + 5000);
    const run3 = await rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs(10, { now: t2 });
    expect(run3).toEqual({ checked: 1, dispatched: 1, skipped: 0, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(2);
    expect(sendSpy.mock.calls[1][1].quotes).toHaveLength(2);

    // Vendor resubmission (updated price & revisionCount) triggers updated email after interval
    storeService.rfqs[0].quotes[0].revisionCount = 1;
    storeService.rfqs[0].quotes[0].unitPrice = 900;
    storeService.rfqs[0].quotes[0].totalPrice = 1800;
    storeService.rfqs[0].quotes[0].updatedAt = '2026-12-18T12:00:00Z';
    const t3 = new Date(t2.getTime() + MODE_0_QUOTE_EMAIL_INTERVAL_MS + 5000);
    const run4 = await rfqChaserScheduler.dispatchScheduledMode0QuoteEmailJobs(10, { now: t3 });
    expect(run4).toEqual({ checked: 1, dispatched: 1, skipped: 0, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(3);
  });

  test('overlapping runs do not double-send and failed send releases claim for retry', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const rfq = {
      id: 'rfq-m0-retry-1',
      rfqNumber: 'RFQ-M0-RETRY-1',
      title: 'Pipes',
      sourcingMode: 'mode_0',
      status: 'Quotes Pending',
      buyerEmail: 'buyer.retry@client.test',
      quotes: [{ id: 'q-r1', vendorId: 'v-r1', unitPrice: 400, totalPrice: 800 }],
    };
    storeService.rfqs = [rfq];

    const sendSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail')
      .mockResolvedValueOnce({ sent: false, reason: 'smtp_down' })
      .mockRejectedValueOnce(new Error('network timeout'))
      .mockResolvedValueOnce({ sent: true });

    const failSoft = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: new Date('2026-12-18T10:00:00Z') });
    expect(failSoft).toEqual({ checked: 1, dispatched: 0, skipped: 1, failed: 0 });
    expect(rfq.mode0QuoteDispatchSignature).toBeUndefined();

    const failThrow = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: new Date('2026-12-18T10:01:00Z') });
    expect(failThrow).toEqual({ checked: 1, dispatched: 0, skipped: 0, failed: 1 });
    expect(rfq.mode0QuoteDispatchSignature).toBeUndefined();

    const retryOk = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: new Date('2026-12-18T10:02:00Z') });
    expect(retryOk).toEqual({ checked: 1, dispatched: 1, skipped: 0, failed: 0 });
    expect(sendSpy).toHaveBeenCalledTimes(3);
  });

  test('covers DB-backed Mode 0 sweep branches: missing buyerEmail, concurrent claim miss, in-flight guard, and previousSignature rollback', async () => {
    expect(storeService._buildMode0QuoteDispatchSignature(null)).toBeNull();
    expect(storeService._buildMode0QuoteDispatchSignature({ quotes: [{}] })).toMatch(/^1:/);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const rfqDb = {
      id: 'rfq-m0-db-1',
      rfqNumber: 'RFQ-M0-DB-1',
      title: 'Gears',
      sourcingMode: 'mode_0',
      status: 'Quotes Pending',
      buyerAccountId: 'buyer-acc-1',
      quotes: [{ id: 'q-db-1', vendorId: 'v-db-1', unitPrice: 200, totalPrice: 400 }],
      mode0QuoteDispatchSignature: 'old-sig',
      mode0QuoteDispatchedAt: '2026-12-18T08:00:00Z',
      mode0QuoteDispatchedCount: 1,
    };

    storeService._mode0QuoteDispatchInFlight = new Set(['RFQ-M0-INFLIGHT']);
    jest.spyOn(domainQueries, 'listMode0RfqsWithQuotesFromDB').mockResolvedValueOnce([
      { rfqNumber: '' },
      { rfqNumber: 'RFQ-M0-INFLIGHT', sourcingMode: 'mode_0', quotes: [{ id: 'q-inf', unitPrice: 10 }] },
      rfqDb,
    ]);
    // Simulate concurrent claim returning null
    jest.spyOn(domainQueries, 'claimMode0QuoteEmailDispatchInDB').mockResolvedValueOnce(null);
    const resMiss = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: '2026-12-18T10:00:00Z' });
    expect(resMiss).toEqual({ checked: 3, dispatched: 0, skipped: 3, failed: 0 });

    // Missing buyer email releases claim
    jest.spyOn(domainQueries, 'listMode0RfqsWithQuotesFromDB').mockResolvedValueOnce([
      { ...rfqDb, buyerAccountId: 'missing-buyer' },
    ]);
    jest.spyOn(domainQueries, 'claimMode0QuoteEmailDispatchInDB').mockResolvedValueOnce({
      ...rfqDb,
      buyerAccountId: 'missing-buyer',
    });
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValueOnce(null);
    const releaseSpy = jest.spyOn(domainQueries, 'releaseMode0QuoteEmailDispatchClaimInDB').mockResolvedValue(true);
    const resNoBuyer = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: '2026-12-18T10:00:00Z' });
    expect(resNoBuyer).toEqual({ checked: 1, dispatched: 0, skipped: 1, failed: 0 });
    expect(releaseSpy).toHaveBeenCalledWith('RFQ-M0-DB-1', expect.objectContaining({ previousSignature: 'old-sig' }));

    // Successful DB lookup via getBuyerAccountByIdFromDB dispatches email
    jest.spyOn(domainQueries, 'listMode0RfqsWithQuotesFromDB').mockResolvedValueOnce([rfqDb]);
    jest.spyOn(domainQueries, 'claimMode0QuoteEmailDispatchInDB').mockResolvedValueOnce(rfqDb);
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValueOnce({
      id: 'buyer-acc-1',
      corporateEmail: 'db.buyer@client.test',
      organizationName: 'DB Buyer Org',
    });
    const sendSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockResolvedValueOnce({ sent: true });
    const resOk = await storeService.dispatchScheduledMode0QuoteEmails(10, { now: '2026-12-18T10:00:00Z' });
    expect(resOk).toEqual({ checked: 1, dispatched: 1, skipped: 0, failed: 0 });
    expect(sendSpy).toHaveBeenCalledWith('db.buyer@client.test', expect.objectContaining({ recipientName: 'DB Buyer Org' }));
  });
});
