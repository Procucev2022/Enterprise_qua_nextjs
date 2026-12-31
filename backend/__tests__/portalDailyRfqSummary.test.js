'use strict';

const pool = require('../src/db/pool');
const mailerService = require('../src/services/mailerService');
const eventOutboxService = require('../src/services/eventOutboxService');
const { buildPortalDailyRfqSummaryTemplate } = require('../src/services/transactionalEmailTemplates');
const {
  formatIstDateStr,
  getPreviousIstDateStr,
  getIstDayUtcBounds,
  isPortalCreatedRfq,
  groupPortalRfqsByBuyer,
  buildIdempotencyKey,
  getPortalRfqsForIstDay,
  runScheduledPortalDailyRfqSummary,
  resetInMemorySentKeys,
} = require('../src/services/portalDailyRfqSummaryService');
const { EVENT_OUTBOX_TYPES } = require('../src/config/constants');
const { createD1SqliteDatabase } = require('./fixtures/d1SqliteDatabase');

function makePortalRfq(index, overrides = {}) {
  return {
    id: `rfq-portal-${index}`,
    rfqNumber: `RFQ2026${String(index).padStart(4, '0')}`,
    title: `Procurement Request #${index}`,
    source: 'manual_entry',
    buyerAccountId: 'buyer-1',
    buyerEmail: 'buyer1@example.com',
    raisedByName: 'Aarav Buyer',
    deliveryLocation: 'Hyderabad, Telangana',
    targetDeliveryDate: '2027-01-25',
    createdAt: '2026-12-30T05:00:00.000Z', // 10:30 AM IST on 2026-12-30
    extractedEntities: [{ itemName: `Item ${index}`, quantity: 10, unit: 'Nos' }],
    ...overrides,
  };
}

describe('portalDailyRfqSummaryService', () => {
  beforeEach(() => {
    resetInMemorySentKeys();
    jest.restoreAllMocks();
  });

  test('computes exact IST calendar day UTC bounds (00:00:00.000+05:30 to 23:59:59.999+05:30)', () => {
    const bounds = getIstDayUtcBounds('2026-12-30');
    expect(bounds.startIso).toBe('2026-12-29T18:30:00.000Z');
    expect(bounds.endIso).toBe('2026-12-30T18:29:59.999Z');
    expect(bounds.displayDate).toContain('30');
    expect(formatIstDateStr(new Date('2026-12-30T18:45:00.000Z'))).toBe('2026-12-31'); // 00:15 IST next day
    expect(formatIstDateStr(new Date('2026-12-30T18:00:00.000Z'))).toBe('2026-12-30'); // 23:30 IST same day
    expect(getPreviousIstDateStr(new Date('2026-12-31T00:30:00.000Z'))).toBe('2026-12-30');
  });

  test('excludes email_gateway RFQs from portal classification and buyer grouping', () => {
    expect(isPortalCreatedRfq({ source: 'manual_entry' })).toBe(true);
    expect(isPortalCreatedRfq({ source: 'web_portal' })).toBe(true);
    expect(isPortalCreatedRfq({ source: 'ai_extraction' })).toBe(true);
    expect(isPortalCreatedRfq({ source: 'email_upload' })).toBe(true);
    expect(isPortalCreatedRfq({ source: 'email_gateway' })).toBe(false);
    expect(isPortalCreatedRfq({ source: 'EMAIL_GATEWAY' })).toBe(false);
    expect(isPortalCreatedRfq(null)).toBe(false);

    const groups = groupPortalRfqsByBuyer([
      makePortalRfq(1),
      makePortalRfq(2, { source: 'email_gateway' }),
      makePortalRfq(3, { buyerAccountId: '', buyerEmail: 'fallback@example.com' }),
      makePortalRfq(4, { buyerAccountId: '', buyerEmail: '' }),
      makePortalRfq(5, { buyerAccountId: 'null', buyerEmail: 'null' }),
      makePortalRfq(6, { buyerAccountId: 'undefined', buyerEmail: 'a@b.com' }),
      makePortalRfq(7, { buyerAccountId: '   ', buyerEmail: '   ' }),
    ]);
    expect(groups).toHaveLength(2);
    expect(groups[0].rfqs).toHaveLength(1);
    expect(groups[1].buyerKey).toBe('fallback@example.com');
  });

  test('sends NO summary email when buyer creates 5 portal RFQs in 1 IST day', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail').mockResolvedValue({ sent: true });
    const rfqs = Array.from({ length: 5 }, (_, i) => makePortalRfq(i + 1));

    const result = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });

    expect(sendSpy).not.toHaveBeenCalled();
    expect(result.outcomes).toEqual([
      expect.objectContaining({ buyerKey: 'buyer-1', status: 'skipped', reason: 'below_threshold', count: 5 }),
    ]);
  });

  test('sends 1 summary email with ALL 6 portal RFQs when buyer creates 6 portal RFQs in 1 IST day', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail').mockResolvedValue({ sent: true });
    const rfqs = Array.from({ length: 6 }, (_, i) => makePortalRfq(i + 1));

    const result = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });

    expect(sendSpy).toHaveBeenCalledTimes(1);
    const payload = sendSpy.mock.calls[0][0];
    expect(payload.to).toBe('buyer1@example.com');
    expect(payload.rfqs).toHaveLength(6);
    expect(payload.rfqs[0]).toMatchObject({
      rfqNumber: 'RFQ20260001',
      title: 'Procurement Request #1',
      deliveryLocation: 'Hyderabad, Telangana',
    });
    expect(result.outcomes[0]).toMatchObject({ status: 'sent', count: 6 });

    // Idempotency retry: second run does NOT send a duplicate email
    const retry = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(retry.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'duplicate', count: 6 });
  });

  test('handles mixed portal + email_gateway RFQs correctly', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail').mockResolvedValue({ sent: true });

    // 4 portal + 3 email_gateway => portal count is 4 <= 5 => NO summary email
    const mixedBelow = [
      ...Array.from({ length: 4 }, (_, i) => makePortalRfq(i + 1)),
      ...Array.from({ length: 3 }, (_, i) => makePortalRfq(10 + i, { source: 'email_gateway' })),
    ];
    const belowRes = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs: mixedBelow });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(belowRes.outcomes[0].status).toBe('skipped');

    // 6 portal + 2 email_gateway => 1 summary email containing ONLY the 6 portal RFQs
    const mixedAbove = [
      ...Array.from({ length: 6 }, (_, i) => makePortalRfq(20 + i)),
      ...Array.from({ length: 2 }, (_, i) => makePortalRfq(30 + i, { source: 'email_gateway' })),
    ];
    await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs: mixedAbove });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].rfqs).toHaveLength(6);
    expect(sendSpy.mock.calls[0][0].rfqs.every((r) => r.rfqNumber.startsWith('RFQ2026002'))).toBe(true);
  });

  test('separates 23:30 IST and 00:15 IST next day onto separate IST calendar days', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail').mockResolvedValue({ sent: true });

    const rfqs = [
      ...Array.from({ length: 5 }, (_, i) => makePortalRfq(i + 1, { createdAt: '2026-12-30T18:00:00.000Z' })), // 23:30 IST Dec 30
      makePortalRfq(6, { createdAt: '2026-12-30T18:45:00.000Z' }), // 00:15 IST Dec 31
    ];
    const res = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(sendSpy).not.toHaveBeenCalled();
    expect(res.outcomes[0]).toMatchObject({ status: 'skipped', reason: 'below_threshold', count: 5 });
  });

  test('enqueues durable outbox job with idempotency key when storage is enabled', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue({ id: 'outbox-1' });
    const rfqs = Array.from({ length: 6 }, (_, i) => makePortalRfq(i + 1));

    const res = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
    expect(enqueueSpy).toHaveBeenCalledWith(
      EVENT_OUTBOX_TYPES.PORTAL_DAILY_RFQ_SUMMARY_EMAIL,
      buildIdempotencyKey('buyer-1', '2026-12-30'),
      expect.objectContaining({
        buyerKey: 'buyer-1',
        to: 'buyer1@example.com',
        reportDate: '2026-12-30',
      })
    );
    expect(res.outcomes[0]).toMatchObject({ status: 'queued', count: 6 });
  });

  test('logs failed buyer without crashing batch for other buyers', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail')
      .mockRejectedValueOnce(new Error('OAuth expired'))
      .mockResolvedValueOnce({ sent: false });

    const rfqs = [
      ...Array.from({ length: 6 }, (_, i) => makePortalRfq(i + 1, { buyerAccountId: 'buyer-a', buyerEmail: 'a@example.com' })),
      ...Array.from({ length: 6 }, (_, i) => makePortalRfq(10 + i, { buyerAccountId: 'buyer-b', buyerEmail: 'b@example.com' })),
    ];
    const res = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(res.outcomes).toHaveLength(2);
    expect(res.outcomes[0]).toMatchObject({ buyerKey: 'buyer-a', status: 'failed' });
    expect(res.outcomes[1]).toMatchObject({ buyerKey: 'buyer-b', status: 'failed', reason: 'not_accepted' });
  });

  test('uses indexed created_at range query on D1 and handles SQLite CURRENT_TIMESTAMP + email_gateway exclusions', async () => {
    const db = createD1SqliteDatabase();
    db.exec(`
      INSERT INTO rfqs (id, rfq_number, status, category, created_at, raw) VALUES
      ('r1', 'RFQ-1', 'Active', 'IT', '2026-12-30T05:00:00.000Z', '{"id":"r1","source":"manual_entry","title":"Portal ISO","buyerEmail":"b@x.com"}'),
      ('r2', 'RFQ-2', 'Active', 'IT', '2026-12-30T06:00:00.000Z', '{"id":"r2","source":"  EMAIL_GATEWAY  ","title":"Email 1","buyerEmail":"b@x.com"}'),
      ('r3', 'RFQ-3', 'Active', 'IT', '2026-12-30T19:00:00.000Z', '{"id":"r3","source":"web_portal","title":"Next IST day ISO","buyerEmail":"b@x.com"}'),
      ('r4', 'RFQ-4', 'Active', 'IT', '2026-12-29 18:30:00', '{"id":"r4","source":"email_upload","title":"Start IST space format","buyerEmail":"b@x.com"}'),
      ('r5', 'RFQ-5', 'Active', 'IT', '2026-12-30 19:00:00', '{"id":"r5","source":"ai_extraction","title":"Next IST day space format","buyerEmail":"b@x.com"}'),
      ('r6', 'RFQ-6', 'Active', 'IT', '2026-12-30 07:00:00', '{"id":"r6","title":"Null source counts as portal","buyerEmail":"b@x.com"}');
    `);

    const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (_pgSql, params, opts) => {
      const sql = opts.d1Text;
      const values = opts.d1Params || params;
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...values);
      expect(plan.map((p) => p.detail).join(' ')).toMatch(/idx_rfqs_created_at/);
      const rows = db.prepare(sql).all(...values);
      return { rows };
    });

    const rows = await getPortalRfqsForIstDay('2026-12-30');
    expect(querySpy).toHaveBeenCalledTimes(1);
    expect(rows.map((r) => r.rfqNumber)).toEqual(['RFQ-4', 'RFQ-6', 'RFQ-1']);
  });

  test('escapes dynamic HTML in buildPortalDailyRfqSummaryTemplate', () => {
    const rendered = buildPortalDailyRfqSummaryTemplate({
      buyerName: 'Buyer <script>alert(1)</script>',
      reportDate: '2026-12-30',
      displayDate: '30 Dec 2026',
      rfqs: [
        {
          rfqNumber: 'RFQ-1',
          title: '<b>Widget</b> & Co',
          deliveryLocation: 'Pune <img src=x>',
          deliveryDateIst: '05 Jan 2027',
          itemCount: 3,
          createdTimeIst: '10:30 AM',
        },
      ],
    });
    expect(rendered.subject).toBe('Daily Summary: 1 Portal RFQs Created on 30 Dec 2026 (Procucev)');
    expect(rendered.html).not.toContain('<script>alert(1)</script>');
    expect(rendered.html).toContain('&lt;b&gt;Widget&lt;/b&gt; &amp; Co');
    expect(rendered.text).toContain('RFQ-1');

    // Cover fallback branches: empty call, non-array rfqs, even/odd rows, missing optional fields
    const empty = buildPortalDailyRfqSummaryTemplate();
    expect(empty.subject).toContain('0 Portal RFQs Created on Not specified');
    const nonArray = buildPortalDailyRfqSummaryTemplate({ reportDate: '2026-12-30', rfqs: 'invalid' });
    expect(nonArray.subject).toContain('0 Portal RFQs Created on 2026-12-30');
    const multi = buildPortalDailyRfqSummaryTemplate({
      buyerName: 'Buyer',
      displayDate: '30 Dec 2026',
      rfqs: [
        { id: 'only-id' },
        { rfqNumber: 'RFQ-2', title: 'Item 2', deliveryLocation: 'Hyd', deliveryDateIst: '02 Jan 2027', itemCount: 5, createdTimeIst: '09:00 AM' },
      ],
    });
    expect(multi.html).toContain('#ffffff');
    expect(multi.html).toContain('#f8fafc');
    expect(multi.html).toContain('only-id');
    expect(multi.text).toContain('Items: 5');
  });

  test('covers mailerService.sendPortalDailyRfqSummaryEmail and eventOutboxService PORTAL_DAILY_RFQ_SUMMARY_EMAIL branches', async () => {
    const mailRes = await mailerService.sendPortalDailyRfqSummaryEmail({
      to: 'buyer@example.com',
      buyerName: 'Test Buyer',
      reportDate: '2026-12-30',
      displayDate: '30 Dec 2026',
      rfqs: [{ rfqNumber: 'RFQ-1', title: 'Pump', deliveryLocation: 'Pune', deliveryDateIst: '05 Jan 2027', itemCount: 2, createdTimeIst: '10:00 AM' }],
    });
    expect(mailRes).toBeDefined();

    // Direct dispatch through eventOutboxService helper paths
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const eventOutboxQueries = require('../src/db/eventOutboxQueries');
    const claimJob = (raw) => ({
      id: 'outbox-portal-sum-1',
      eventType: EVENT_OUTBOX_TYPES.PORTAL_DAILY_RFQ_SUMMARY_EMAIL,
      event_type: EVENT_OUTBOX_TYPES.PORTAL_DAILY_RFQ_SUMMARY_EMAIL,
      leaseToken: 'lease-1',
      lease_token: 'lease-1',
      attempts: 1,
      raw,
    });
    jest.spyOn(eventOutboxQueries, 'markEventOutboxCompleteInDB').mockResolvedValue(true);
    const rescheduleSpy = jest.spyOn(eventOutboxQueries, 'rescheduleEventOutboxInDB').mockResolvedValue(true);
    const claimSpy = jest.spyOn(eventOutboxQueries, 'claimDueEventOutboxInDB');
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail');

    // 1. Success
    claimSpy.mockResolvedValueOnce([claimJob({
      buyerKey: 'buyer-1',
      to: 'buyer@example.com',
      buyerName: 'Buyer',
      reportDate: '2026-12-30',
      displayDate: '30 Dec 2026',
      rfqs: [{ rfqNumber: 'RFQ-1', title: 'Valve' }],
    })]);
    sendSpy.mockResolvedValueOnce({ sent: true });
    await eventOutboxService.dispatchDueEventOutboxJobs(1);
    expect(sendSpy).toHaveBeenCalledTimes(1);

    // 2. Invalid payload (missing buyerKey/email/date/rfqs)
    claimSpy.mockResolvedValueOnce([claimJob({ buyerKey: '', to: 'bad', reportDate: 'bad', rfqs: [] })]);
    await eventOutboxService.dispatchDueEventOutboxJobs(1);

    // 3. Provider did not accept (sent: false) + non-string optional fields
    claimSpy.mockResolvedValueOnce([claimJob({
      buyerKey: 'buyer-2',
      to: 'buyer@example.com',
      reportDate: '2026-12-30',
      rfqs: [{ rfqNumber: 'RFQ-2', title: 'Pump' }],
    })]);
    sendSpy.mockResolvedValueOnce({ sent: false });
    await eventOutboxService.dispatchDueEventOutboxJobs(1);
    expect(rescheduleSpy).toHaveBeenCalled();

    // 4. Rejects invalid IST date input in getIstDayUtcBounds
    expect(() => getIstDayUtcBounds('bad-date')).toThrow(/Invalid IST calendar date/);
    expect(() => getIstDayUtcBounds('2026-99-99')).toThrow(/Invalid IST calendar date/);
  });

  test('covers location fallbacks, invalid dates, and malformed raw JSON rows', async () => {
    jest.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: [
        { id: 'bad-json', rfq_number: 'RFQ-BAD', created_at: '2026-12-30T05:00:00.000Z', raw: '{invalid' },
        { id: 'obj-raw', rfq_number: 'RFQ-OBJ', created_at: '2026-12-30T05:00:00.000Z', raw: { source: 'web_portal', buyerEmail: 'c@x.com' } },
      ],
    });
    const rows = await getPortalRfqsForIstDay('2026-12-30');
    expect(rows).toHaveLength(2);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const sendSpy = jest.spyOn(mailerService, 'sendPortalDailyRfqSummaryEmail').mockResolvedValue({ sent: true });
    const rfqs = Array.from({ length: 6 }, (_, i) =>
      makePortalRfq(i + 1, {
        deliveryLocation: '',
        deliveryCity: i === 0 ? 'Chennai' : '',
        deliveryState: i === 0 ? 'TN' : '',
        deliveryPincode: '',
        targetDeliveryDate: i === 0 ? '' : 'not-a-date',
        title: '',
        extractedEntities: null,
        items: [{ itemName: 'Fallback item' }],
        raisedByName: '',
        buyerAccountName: '',
        buyerName: '',
      })
    );
    await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(sendSpy).toHaveBeenCalledTimes(1);
    expect(sendSpy.mock.calls[0][0].rfqs[0].deliveryLocation).toBe('Chennai, TN');
    expect(sendSpy.mock.calls[0][0].rfqs[0].deliveryDateIst).toBe('Not specified');
    expect(sendSpy.mock.calls[0][0].rfqs[1].deliveryLocation).toBe('Not specified');
    expect(sendSpy.mock.calls[0][0].rfqs[1].deliveryDateIst).toBe('not-a-date');
  });

  test('covers missing createdAt/raw/db-backed scheduled run and null outbox id', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(pool, 'query').mockResolvedValueOnce({
      rows: Array.from({ length: 6 }, (_, i) => ({
        id: `db-r-${i}`,
        rfq_number: `RFQ-DB-${i}`,
        created_at: i === 0 ? '' : '2026-12-30T05:00:00.000Z',
        raw: i === 0 ? null : JSON.stringify({
          source: 'manual_entry',
          buyerAccountId: 'buyer-db',
          buyerEmail: 'db@example.com',
          title: `DB RFQ ${i}`,
          targetDeliveryDate: i === 1 ? null : '2027-01-20',
          extractedEntities: i === 2 ? undefined : [],
          items: [],
        }),
      })),
    });
    const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue(null);
    const res = await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'));
    expect(res.outcomes).toEqual([
      { buyerKey: 'buyer-db', count: 5, reason: 'below_threshold', status: 'skipped' },
    ]); // db-r-0 has null raw so 5 valid rows remain (<= 5)
    expect(enqueueSpy).not.toHaveBeenCalled();

    // Cover invalid createdAt + missing rfqNumber + null outbox return
    const rfqs = Array.from({ length: 6 }, (_, i) =>
      makePortalRfq(i + 1, {
        rfqNumber: '',
        buyerAccountId: 'buyer-null-outbox',
        buyerEmail: 'nulloutbox@example.com',
        createdAt: '2026-12-30T05:00:00.000Z',
      })
    );
    await runScheduledPortalDailyRfqSummary(new Date('2026-12-31T00:30:00.000Z'), { rfqs });
    expect(enqueueSpy).toHaveBeenCalledTimes(1);
  });
});
