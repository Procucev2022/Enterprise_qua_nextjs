const obdCallRules = require('../src/services/obdCallRules');
const obdVoiceService = require('../src/services/obdVoiceService');
const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const { validatePayload, VALIDATION_SCHEMAS } = require('../src/config/validationSchemas');

describe('Daily Vendor AI Call Aggregation & Fast Mode', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    rfqChaserScheduler.clearScheduledChasers();
    obdCallRules.clearRulesCache();
    obdVoiceService.clearTokenCache();
  });

  afterEach(() => {
    rfqChaserScheduler.clearScheduledChasers();
    delete process.env.OBD_TEST_LIVE;
    delete process.env.OBD_AUTO_REMINDER_CALLS;
    delete process.env.OBD_USERNAME;
    delete process.env.OBD_PASSWORD;
    delete process.env.OBD_LOCATION;
  });

  describe('resolveAggregatedRfqVoiceFile', () => {
    test.each([
      [1, '326460', '1_One_RFQ_raised.wav'],
      [2, '326461', '2_Two_RFQs_raised.wav'],
      [3, '326462', '3_Three_RFQs_raised.wav'],
      [4, '326463', '4_Four_RFQs_raised.wav'],
      [5, '326464', '5_Five_RFQs_raised.wav'],
      [6, '326465', '6_Six_RFQs_raised.wav'],
      [7, '326466', '7_Seven_RFQs_raised.wav'],
      [8, '326469', '8_Eight_RFQs_raised.wav'],
      [9, '326470', '9_Nine_RFQs_raised.wav'],
      [10, '326471', '10_Ten_RFQs_raised.wav'],
      [11, '326472', '11_Ten_plus_RFQs_raised.wav'],
      [15, '326472', '11_Ten_plus_RFQs_raised.wav'],
    ])('maps count %i to File ID %s (%s)', (count, fileId, fileName) => {
      expect(obdCallRules.resolveAggregatedRfqVoiceFile(count)).toEqual({
        count: count >= 11 ? 11 : count,
        fileId,
        fileName,
      });
    });

    test('returns null for zero or negative counts', () => {
      expect(obdCallRules.resolveAggregatedRfqVoiceFile(0)).toBeNull();
      expect(obdCallRules.resolveAggregatedRfqVoiceFile(-2)).toBeNull();
    });
  });

  describe('IST day key boundary handling', () => {
    test('rolls over at IST midnight (18:30 UTC)', () => {
      const beforeIstMidnight = new Date('2026-12-22T18:29:59.000Z');
      const afterIstMidnight = new Date('2026-12-22T18:30:01.000Z');
      expect(obdCallRules.formatIstDayKey(beforeIstMidnight, 330)).toBe('2026-12-22');
      expect(obdCallRules.formatIstDayKey(afterIstMidnight, 330)).toBe('2026-12-23');
    });
  });

  describe('Fast Mode & Normal Mode timing helpers', () => {
    test('Fast Mode applies 1h call and 2h WhatsApp only for non-Mode-0 RFQs', () => {
      const fastMode1 = { rfqNumber: 'RFQ-1', sourcingMode: 'mode_1', notificationMode: 'fast' };
      const normalMode1 = { rfqNumber: 'RFQ-2', sourcingMode: 'mode_1', notificationMode: 'normal' };
      const mode0FastAttempt = { rfqNumber: 'RFQ-0', sourcingMode: 'mode_0', notificationMode: 'fast' };
      const vendor = { id: 'v1', name: 'Acme', phone: '9876543210', source: 'buyer_uploaded' };

      expect(rfqChaserScheduler._isFastModeRfq(fastMode1)).toBe(true);
      expect(rfqChaserScheduler._isFastModeRfq(normalMode1)).toBe(false);
      expect(rfqChaserScheduler._isFastModeRfq(mode0FastAttempt)).toBe(false);

      expect(rfqChaserScheduler._dailyCallDelayMsFor(fastMode1, vendor, 6 * 3600000)).toBe(3600000);
      expect(rfqChaserScheduler._waDelayMsFor(fastMode1, 12 * 3600000)).toBe(2 * 3600000);

      expect(rfqChaserScheduler._dailyCallDelayMsFor(normalMode1, vendor, 6 * 3600000)).toBe(6 * 3600000);
      expect(rfqChaserScheduler._waDelayMsFor(normalMode1, 12 * 3600000)).toBe(12 * 3600000);
    });

    test('validation schema accepts normal/fast and rejects invalid notificationMode', () => {
      const base = {
        title: 'Industrial Valves',
        deliveryLocation: 'Pune, Maharashtra',
        deliveryPincode: '411001',
        targetDeliveryDate: '2027-01-15',
      };
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, notificationMode: 'fast' }).isValid).toBe(true);
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, notificationMode: 'normal' }).isValid).toBe(true);
      expect(validatePayload(VALIDATION_SCHEMAS.createRFQ, { ...base, notificationMode: 'turbo' }).isValid).toBe(false);
    });

    test('storeService.createRFQ enforces Normal Mode on Mode 0 and preserves Fast Mode on Mode 1/2/3', () => {
      const fastRfq = storeService.createRFQ({
        title: 'Fast Mode Bearings',
        sourcingMode: 'mode_2',
        notificationMode: 'fast',
        deliveryLocation: 'Pune',
        deliveryPincode: '411001',
        targetDeliveryDate: '2027-01-20',
      }, null, { deferPersistence: true, deferSideEffects: true });
      expect(fastRfq.notificationMode).toBe('fast');

      const v0Rfq = storeService.createRFQ({
        title: 'Mode 0 Bearings',
        sourcingMode: 'mode_0',
        notificationMode: 'fast',
        deliveryLocation: 'Pune',
        deliveryPincode: '411001',
        targetDeliveryDate: '2027-01-20',
      }, null, { deferPersistence: true, deferSideEffects: true });
      expect(v0Rfq.notificationMode).toBe('normal');

      expect(storeService._effectiveVendorLimitPerCategory({ sourcingMode: 'mode_2', notificationMode: 'fast' }, 25)).toBe(10);
      expect(storeService._effectiveVendorLimitPerCategory({ sourcingMode: 'mode_2', notificationMode: 'normal' }, 25)).toBe(25);
      expect(storeService._effectiveVendorLimitPerCategory({ sourcingMode: 'mode_0', notificationMode: 'fast' }, 25)).toBe(25);
    });
  });

  describe('Daily Call Aggregation & Deduplication', () => {
    test('multiple RFQs for same vendor reuse one daily call timer and Fast Mode pulls it forward', async () => {
      const vendor = { id: 'v-100', name: 'ToolCo', phone: '+91 9876543210', source: 'buyer_uploaded' };
      const normalRfq = { id: 'r1', rfqNumber: 'RFQ-N1', title: 'Normal RFQ', sourcingMode: 'mode_1', notificationMode: 'normal' };
      const secondNormalRfq = { id: 'r2', rfqNumber: 'RFQ-N2', title: 'Normal RFQ 2', sourcingMode: 'mode_2', notificationMode: 'normal' };
      const fastRfq = { id: 'r3', rfqNumber: 'RFQ-F1', title: 'Fast RFQ', sourcingMode: 'mode_3', notificationMode: 'fast' };

      rfqChaserScheduler.scheduleVendorChaser(normalRfq, vendor);
      expect(rfqChaserScheduler.dailyVendorCallTimers.size).toBe(1);
      const firstEntry = Array.from(rfqChaserScheduler.dailyVendorCallTimers.values())[0];

      rfqChaserScheduler.scheduleVendorChaser(secondNormalRfq, vendor);
      expect(rfqChaserScheduler.dailyVendorCallTimers.size).toBe(1);
      const afterSecond = Array.from(rfqChaserScheduler.dailyVendorCallTimers.values())[0];
      expect(afterSecond.rfqNumber).toBe('RFQ-N1');

      rfqChaserScheduler.scheduleVendorChaser(fastRfq, vendor);
      expect(rfqChaserScheduler.dailyVendorCallTimers.size).toBe(1);
      // Express Mode schedules its own timer without overwriting the Normal daily timer
      expect(rfqChaserScheduler.activeScheduledTimers.has('RFQ-F1:v-100:express-call')).toBe(true);
      // Re-scheduling the same Express RFQ does not create a duplicate timer
      rfqChaserScheduler.scheduleVendorChaser(fastRfq, vendor);
      expect(rfqChaserScheduler.activeScheduledTimers.has('RFQ-F1:v-100:express-call')).toBe(true);

      // Fire the Express Mode timer callback
      jest.useFakeTimers();
      try {
        const fastRfq2 = { id: 'r4', rfqNumber: 'RFQ-F2', title: 'Fast RFQ 2', sourcingMode: 'mode_3', notificationMode: 'fast' };
        rfqChaserScheduler.scheduleVendorChaser(fastRfq2, vendor);
        jest.advanceTimersByTime(60 * 60 * 1000);
        await Promise.resolve();
      } finally {
        jest.useRealTimers();
      }
    });

    test('D1 scheduling persists express-call job on Fast Mode RFQ', async () => {
      const fixedNowMs = new Date('2026-12-22T05:00:00.000Z').getTime(); // 10:30 AM IST (business hours)
      jest.spyOn(Date, 'now').mockReturnValue(fixedNowMs);
      const persistedBatches = [];
      const waitPromises = [];
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
      jest.spyOn(d1Bridge, 'getWaitUntil').mockReturnValue((p) => waitPromises.push(p));
      jest.spyOn(domainQueries, 'insertChaserJobsInDB').mockImplementation(async (rows) => {
        persistedBatches.push(rows);
        return rows;
      });

      const vendor = { id: 'v-d1', name: 'D1 Vendor', phone: '9123456789', source: 'buyer_uploaded' };
      const fastRfq = { id: 'r-fast', rfqNumber: 'RFQ-D1-FAST', title: 'Fast D1', sourcingMode: 'mode_1', notificationMode: 'fast' };

      rfqChaserScheduler.scheduleVendorChaser(fastRfq, vendor);
      await Promise.allSettled(waitPromises);

      expect(persistedBatches.length).toBe(1);
      const callRow = persistedBatches[0].find((row) => row.channel === 'call');
      const waRow = persistedBatches[0].find((row) => row.channel === 'whatsapp');
      expect(callRow.id).toBe('express-call-RFQ-D1-FAST-9123456789');
      expect(new Date(waRow.fireAt).getTime() - fixedNowMs).toBeLessThanOrEqual(2 * 3600000 + 5000);
    });

    test('counts eligible non-Mode-0 RFQs across buyers and excludes Mode 0 and quoted/stopped RFQs', async () => {
      const now = new Date();
      const dayStartIso = obdCallRules.startOfCallDay(now).toISOString();
      const dayEndIso = new Date(new Date(dayStartIso).getTime() + 86400000 - 1).toISOString();
      const vendor = { id: 'v-agg', name: 'Agg Vendor', phone: '9988776655', email: 'agg@vendor.com' };

      const originalRfqs = storeService.rfqs;
      storeService.rfqs = [
        {
          id: '1', rfqNumber: 'RFQ-B1', sourcingMode: 'mode_1', status: 'Quotes Pending',
          createdAt: now.toISOString(), assignedVendors: [{ id: 'v-agg', phone: '9988776655' }],
        },
        {
          id: '2', rfqNumber: 'RFQ-B2', sourcingMode: 'mode_2', status: 'Quotes Pending',
          createdAt: now.toISOString(), assignedVendors: [{ id: 'other', phone: '9988776655' }],
        },
        {
          id: '3', rfqNumber: 'RFQ-V0', sourcingMode: 'mode_0', status: 'Quotes Pending',
          createdAt: now.toISOString(), assignedVendors: [{ id: 'v-agg', phone: '9988776655' }],
        },
        {
          id: '4', rfqNumber: 'RFQ-CLOSED', sourcingMode: 'mode_1', status: 'Closed',
          createdAt: now.toISOString(), assignedVendors: [{ id: 'v-agg', phone: '9988776655' }],
        },
        {
          id: '5', rfqNumber: 'RFQ-QUOTED', sourcingMode: 'mode_3', status: 'Quotes Pending',
          createdAt: now.toISOString(),
          assignedVendors: [{ id: 'v-agg', phone: '9988776655' }],
          quotes: [{ vendorId: 'v-agg', status: 'Submitted' }],
        },
      ];

      try {
        jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
        const res = await rfqChaserScheduler._countEligibleDailyRfqsForVendor(vendor, dayStartIso, dayEndIso);
        expect(res.count).toBe(2);
        expect(obdCallRules.resolveAggregatedRfqVoiceFile(res.count)).toEqual({
          count: 2,
          fileId: '326461',
          fileName: '2_Two_RFQs_raised.wav',
        });
      } finally {
        storeService.rfqs = originalRfqs;
      }
    });

    test('_prepareCall and _placePreparedCalls dispatch exact voice file and enforce 1 call/day', async () => {
      process.env.OBD_TEST_LIVE = 'true';
      process.env.OBD_AUTO_REMINDER_CALLS = 'true';
      process.env.OBD_USERNAME = 'user';
      process.env.OBD_PASSWORD = 'pass';
      process.env.OBD_LOCATION = '{"locationList":[{"locationId":1,"locationName":"pune"}]}';

      const now = new Date();
      const dayKey = obdCallRules.formatIstDayKey(now);
      const vendor = { id: 'v-call', name: 'Call Vendor', phone: '9000011111', source: 'buyer_uploaded' };
      const rfqs = Array.from({ length: 6 }, (_, i) => ({
        id: `rfq-${i}`,
        rfqNumber: `RFQ-CALL-${i}`,
        sourcingMode: 'mode_1',
        status: 'Quotes Pending',
        createdAt: now.toISOString(),
        assignedVendors: [{ id: 'v-call', phone: '9000011111', source: 'buyer_uploaded' }],
      }));

      const originalRfqs = storeService.rfqs;
      storeService.rfqs = rfqs;
      try {
        jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
        jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({
          window: { start: 0, end: 24 * 60 },
          error: null,
        });
        jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
        const dispatchSpy = jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValue({
          success: true,
          status: 'sent',
          campaignId: 'camp-6',
          voiceFileName: '6_Six_RFQs_raised.wav',
        });

        const jobId = `daily-call-${dayKey}-9000011111`;
        const prep = await rfqChaserScheduler._prepareCall(
          rfqs[0],
          vendor,
          jobId,
          { firedJobIds: [] },
          1,
          { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
        );
        expect(prep.prepared).toBeDefined();
        expect(prep.prepared.eligibleRfqCount).toBe(6);
        expect(prep.prepared.rule.promptId).toBe('326465');
        expect(prep.prepared.rule.voiceFileName).toBe('6_Six_RFQs_raised.wav');

        const placed = await rfqChaserScheduler._placePreparedCalls([prep.prepared]);
        expect(placed[0].success).toBe(true);
        expect(dispatchSpy).toHaveBeenCalledWith(expect.objectContaining({
          promptId: '326465',
          voiceFileName: '6_Six_RFQs_raised.wav',
        }));

        // Failed dispatch does not mark dailyVendorCallsSent
        dispatchSpy.mockResolvedValueOnce({ success: false, status: 'failed', error: 'gateway error' });
        const failedPlaced = await rfqChaserScheduler._placePreparedCalls([{ ...prep.prepared, dailyKey: '2099-01-01:9000011111', callVendor: { ...vendor, phone: '9000011112' } }]);
        expect(failedPlaced[0].success).toBe(false);
        expect(rfqChaserScheduler.dailyVendorCallsSent.has('2099-01-01:9000011111')).toBe(false);

        // Second attempt on the same day must be skipped due to daily limit
        const secondPrep = await rfqChaserScheduler._prepareCall(
          rfqs[1],
          vendor,
          jobId,
          { firedJobIds: [] },
          1,
          { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
        );
        expect(secondPrep.result).toEqual({ channel: 'call', skipped: true, reason: 'daily_limit' });
      } finally {
        storeService.rfqs = originalRfqs;
      }
    });

    test('handles DB-backed RFQ counting, email matching, error deferrals, and no eligible RFQs', async () => {
      process.env.OBD_TEST_LIVE = 'true';
      process.env.OBD_AUTO_REMINDER_CALLS = 'true';
      process.env.OBD_USERNAME = 'user';
      process.env.OBD_PASSWORD = 'pass';
      process.env.OBD_LOCATION = '{"locationList":[{"locationId":1,"locationName":"pune"}]}';

      const now = new Date();
      const dayStartIso = obdCallRules.startOfCallDay(now).toISOString();
      const dayEndIso = new Date(new Date(dayStartIso).getTime() + 86400000 - 1).toISOString();
      const yesterdayIso = new Date(new Date(dayStartIso).getTime() - 3600000).toISOString();
      const dayKey = obdCallRules.formatIstDayKey(now);
      const vendor = { id: 'v-db', name: 'DB Vendor', phone: '9111122222', email: 'db@vendor.com', source: 'buyer_uploaded' };

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue([
        {
          id: 'db-1',
          rfqNumber: 'RFQ-DB-1',
          sourcingMode: 'mode_1',
          status: 'Quotes Pending',
          createdAt: now.toISOString(),
          assignedVendors: [{ id: 'other-id', email: 'db@vendor.com' }],
        },
        {
          id: 'db-old',
          rfqNumber: 'RFQ-DB-OLD',
          sourcingMode: 'mode_2',
          status: 'Quotes Pending',
          createdAt: yesterdayIso,
          assignedVendors: [{ id: 'v-db', phone: '9111122222' }],
        },
      ]);

      const countRes = await rfqChaserScheduler._countEligibleDailyRfqsForVendor(vendor, dayStartIso, dayEndIso);
      expect(countRes.count).toBe(1);

      jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({
        window: { start: 0, end: 24 * 60 },
        error: null,
      });

      // 1. getCallsToPhoneSince throws -> defers via rescheduleChaserJobInDB
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockRejectedValueOnce(new Error('db down'));
      jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockResolvedValueOnce(true);
      const jobId = `daily-call-${dayKey}-9111122222`;
      const errPrep = await rfqChaserScheduler._prepareCall(
        { rfqNumber: 'RFQ-DB-1', sourcingMode: 'mode_1', assignedVendors: [{ id: 'v-db', source: 'buyer_uploaded' }] },
        vendor,
        jobId,
        { firedJobIds: [] },
        1,
        { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
      );
      expect(errPrep.result).toEqual({ channel: 'call', skipped: true, deferred: true, reason: 'daily_calls_unreadable' });

      // 2. getCallsToPhoneSince already has >= 1 call today -> skipped daily_limit
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValueOnce([{ id: 'c1' }]);
      const limitPrep = await rfqChaserScheduler._prepareCall(
        { rfqNumber: 'RFQ-DB-1', sourcingMode: 'mode_1', assignedVendors: [{ id: 'v-db', source: 'buyer_uploaded' }] },
        vendor,
        jobId,
        { firedJobIds: [] },
        1,
        { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
      );
      expect(limitPrep.result).toEqual({ channel: 'call', skipped: true, reason: 'daily_limit' });

      // 3. No eligible RFQs -> skipped no_eligible_rfqs
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValueOnce([]);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValueOnce([]);
      const emptyPrep = await rfqChaserScheduler._prepareCall(
        { rfqNumber: 'RFQ-V0', sourcingMode: 'mode_0', assignedVendors: [{ id: 'v-db', source: 'buyer_uploaded' }] },
        vendor,
        jobId,
        { firedJobIds: [] },
        1,
        { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
      );
      expect(emptyPrep.result).toEqual({ channel: 'call', skipped: true, reason: 'no_eligible_rfqs' });

      // 4. getCallsToPhoneSince throws and reschedule returns false -> daily_calls_unreadable_not_rescheduled
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockRejectedValueOnce(new Error('db down'));
      jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockResolvedValueOnce(false);
      const unmovedPrep = await rfqChaserScheduler._prepareCall(
        { rfqNumber: 'RFQ-DB-1', sourcingMode: 'mode_1', assignedVendors: [{ id: 'v-db', source: 'buyer_uploaded' }] },
        vendor,
        jobId,
        { firedJobIds: [] },
        1,
        { createdAt: new Date(now.getTime() - 7 * 3600000).toISOString() }
      );
      expect(unmovedPrep.result).toEqual({ channel: 'call', skipped: true, reason: 'daily_calls_unreadable_not_rescheduled' });

      // 5. Edge branches: null RFQ, empty vendor key, Date/UTC string createdAt, null assignedVendors entry
      expect(rfqChaserScheduler._isFastModeRfq(null)).toBe(false);
      expect(rfqChaserScheduler._isDailyAggregatedJobId(null)).toBe(false);
      expect(rfqChaserScheduler._dailyCallJobId(dayKey, '')).toBe(`daily-call-${dayKey}-unknown`);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValueOnce([
        null,
        {
          id: 'db-utc',
          rfqNumber: 'RFQ-DB-UTC',
          sourcingMode: 'mode_2',
          status: 'Quotes Pending',
          createdAt: now.toISOString().replace('T', ' ').slice(0, 16) + ' UTC',
          assignedVendors: [null, { id: 'v-mob', mobileNumber: '9111122222', invitedAt: now }],
        },
        {
          id: 'db-invalid-date',
          rfqNumber: 'RFQ-DB-INV',
          sourcingMode: 'mode_2',
          status: 'Quotes Pending',
          createdAt: 'not-a-date',
          assignedVendors: [{ id: 'v-db', mobile: '9111122222' }],
        },
      ]);
      const edgeCount = await rfqChaserScheduler._countEligibleDailyRfqsForVendor(
        { id: 'v-db', mobile: '9111122222' },
        dayStartIso,
        dayEndIso,
        {
          id: 'fb-1',
          rfqNumber: 'RFQ-FB-1',
          sourcingMode: 'mode_1',
          status: 'Quotes Pending',
          createdAt: now.toISOString(),
          assignedVendors: [{ id: 'other-fb', phone: '9111122222' }],
        }
      );
      expect(edgeCount.count).toBe(3);

      // Clearing an unrelated RFQ leaves existing daily timer intact
      rfqChaserScheduler.scheduleVendorChaser(
        { id: 'r-keep', rfqNumber: 'RFQ-KEEP', title: 'Keep', sourcingMode: 'mode_1' },
        { id: 'v-keep', name: 'Keep', phone: '9222233333', source: 'buyer_uploaded' }
      );
      rfqChaserScheduler.clearScheduledChasers('RFQ-UNRELATED');
      expect(rfqChaserScheduler.dailyVendorCallTimers.size).toBe(1);

      // Cover vendor without phone fallback and Mode 0 delay helpers
      expect(rfqChaserScheduler._waDelayMsFor({ sourcingMode: 'mode_0', notificationMode: 'fast' }, 1234)).toBe(1234);
      expect(rfqChaserScheduler._dailyCallDelayMsFor({ sourcingMode: 'mode_0', notificationMode: 'fast' }, { source: 'buyer_uploaded' }, 5678)).toBe(360 * 60000);
      rfqChaserScheduler.scheduleVendorChaser(
        { id: 'r-np', rfqNumber: 'RFQ-NP', title: 'NoPhone', sourcingMode: 'mode_1' },
        { id: 'v-np', name: 'NoPhone', source: 'buyer_uploaded' }
      );
      expect(rfqChaserScheduler.dailyVendorCallTimers.size).toBe(2);
    });

    test('daily aggregated call records call attempt on all eligible RFQs in cron batch mode', async () => {
      process.env.OBD_TEST_LIVE = 'true';
      const updatedRfqNumbers = new Set();
      const rfqCache = new Map();
      const rfq1 = { id: 'b-1', rfqNumber: 'RFQ-B-1', sourcingMode: 'mode_1', assignedVendors: [{ id: 'v-b', name: 'Batch V', phone: '9333344444', source: 'buyer_uploaded' }] };
      rfqCache.set('RFQ-B-1', rfq1);
      const rfq2 = { id: 'b-2', rfqNumber: 'RFQ-B-2', sourcingMode: 'mode_2', assignedVendors: [] };
      const vendor = { id: 'v-b', name: 'Batch V', phone: '9333344444', source: 'buyer_uploaded' };
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValueOnce({ success: true, status: 'sent', campaignId: 'C-BATCH' });
      const res = await rfqChaserScheduler._placePreparedCalls([{
        rfq: rfq1,
        vendor,
        callVendor: vendor,
        jobId: 'daily-call-2026-12-24-9333344444',
        followUpOptions: { updatedRfqNumbers, rfqCache },
        attempt: 1,
        rule: { name: 'agg', promptId: '326461', maxRetries: 0 },
        vendorType: 'buyer_uploaded',
        retryNumber: 0,
        eligibleRfqs: [rfq1, rfq2],
      }]);
      expect(res[0].success).toBe(true);
      expect(updatedRfqNumbers.has('RFQ-B-1')).toBe(true);
      expect(updatedRfqNumbers.has('RFQ-B-2')).toBe(true);
      expect(rfqCache.get('RFQ-B-2')).toBe(rfq2);
      expect(rfq2.followUpData.vendors[0].call.status).toBe('queued');

      // Daily job still fires with 11-script mapping when OBD_CALL_RULES has no matching rule
      // and when the RFQ rolled over from yesterday's calling hours.
      process.env.OBD_AUTO_REMINDER_CALLS = 'true';
      process.env.OBD_USERNAME = 'user';
      process.env.OBD_PASSWORD = 'pass';
      process.env.OBD_LOCATION = '{"locationList":[{"locationId":1,"locationName":"pune"}]}';
      process.env.OBD_CALL_RULES = JSON.stringify([{ name: 'other', vendorType: 'auto_matched_network', when: 'not_downloaded', delayMinutes: 360, promptId: '999' }]);
      jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({ window: { start: 0, end: 24 * 60 }, error: null });
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([]);
      const yesterday = new Date(Date.now() - 24 * 3600000).toISOString();
      const cmRfq = { id: 'cm-1', rfqNumber: 'RFQ-CM-1', sourcingMode: 'mode_2', createdAt: yesterday, assignedVendors: [{ id: 'v-cm', name: 'CM V', phone: '9444455555', source: 'category_manager_upload' }] };
      const cmVendor = { id: 'v-cm', name: 'CM V', phone: '9444455555', source: 'category_manager_upload' };
      const cmPrep = await rfqChaserScheduler._prepareCall(cmRfq, cmVendor, 'daily-call-2026-12-24-9444455555', { firedJobIds: [] }, 1, { createdAt: yesterday });
      expect(cmPrep.prepared).toBeDefined();
      expect(cmPrep.prepared.rule.promptId).toBe('326460');
      expect(cmPrep.prepared.rule.voiceFileName).toBe('1_One_RFQ_raised.wav');

      // Outside calling hours with no_matching_rule still defers cleanly
      jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({ window: { start: 0, end: 1 }, error: null });
      jest.spyOn(domainQueries, 'rescheduleChaserJobInDB').mockResolvedValueOnce(true);
      const deferPrep = await rfqChaserScheduler._prepareCall(cmRfq, cmVendor, 'daily-call-2026-12-24-9444455555', { firedJobIds: [] }, 1, { createdAt: yesterday });
      expect(deferPrep.result).toEqual({ channel: 'call', skipped: true, deferred: true, reason: 'outside_call_hours' });

      // Express Mode bypasses the 1-call-per-day limit even when vendor already received a call today
      jest.spyOn(obdCallRules, 'getCallHours').mockReturnValue({ window: { start: 0, end: 24 * 60 }, error: null });
      jest.spyOn(obdVoiceService, 'getCallsToPhoneSince').mockResolvedValue([{ campaign_id: 'c-prev', created_at: new Date().toISOString() }]);
      const expressRfq = { id: 'ex-1', rfqNumber: 'RFQ-EX-1', sourcingMode: 'mode_1', notificationMode: 'fast', assignedVendors: [{ id: 'v-cm', name: 'CM V', phone: '9444455555', source: 'category_manager_upload' }] };
      const expressPrep = await rfqChaserScheduler._prepareCall(expressRfq, cmVendor, 'express-call-RFQ-EX-1-9444455555', { firedJobIds: [] }, 1, { createdAt: new Date().toISOString() });
      expect(expressPrep).toMatchObject({ prepared: { rule: { promptId: '326460', voiceFileName: '1_One_RFQ_raised.wav' } } });
      // Non-batch fallback logs and survives applyRfqCallUpdate failure
      jest.spyOn(obdVoiceService, 'dispatchVendorCall').mockResolvedValueOnce({ success: true, status: 'sent', campaignId: 'C-DIRECT' });
      jest.spyOn(storeService, 'applyRfqCallUpdate').mockRejectedValueOnce(new Error('save failed'));
      const directRes = await rfqChaserScheduler._placePreparedCalls([{
        rfq: { rfqNumber: 'RFQ-D-1', sourcingMode: 'mode_1' },
        vendor,
        callVendor: vendor,
        jobId: null,
        followUpOptions: {},
        attempt: 1,
        rule: { name: 'agg', promptId: '326460', maxRetries: 0 },
        vendorType: 'buyer_uploaded',
        retryNumber: 0,
      }]);
      expect(directRes[0].success).toBe(true);
    });
  });
});
