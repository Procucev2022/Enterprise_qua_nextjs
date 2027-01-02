const storeService = require('../src/services/storeService');
const pool = require('../src/db/pool');
const eventOutboxService = require('../src/services/eventOutboxService');
const mailerService = require('../src/services/mailerService');
const dailyRfqReportService = require('../src/services/dailyRfqReportService');
const { EVENT_OUTBOX_TYPES, RFQ_MODES } = require('../src/config/constants');
const { logger } = require('../src/services/loggerService');

describe('dailyRfqReportService Suite', () => {
  const originalEnv = { ...process.env };
  const TEST_DAILY_REPORT_RECIPIENT = 'daily-report@test.example';

  beforeEach(() => {
    jest.clearAllMocks();
    dailyRfqReportService.resetRuntimeState();
    process.env = { ...originalEnv };
    process.env.DAILY_RFQ_REPORT_EMAILS = TEST_DAILY_REPORT_RECIPIENT;
  });

  afterEach(() => {
    jest.restoreAllMocks();
    dailyRfqReportService.resetRuntimeState();
    process.env = { ...originalEnv };
  });

  describe('Timezone & Date Helpers', () => {
    test('getTzDateParts extracts correct YYYY-MM-DD and time in Asia/Kolkata', () => {
      // 2026-11-04 06:45:15 UTC is 12:15:15 IST
      const refDate = new Date('2026-11-04T06:45:15.000Z');
      const parts = dailyRfqReportService.getTzDateParts(refDate, 'Asia/Kolkata');

      expect(parts.year).toBe(2026);
      expect(parts.month).toBe(11);
      expect(parts.day).toBe(4);
      expect(parts.hour).toBe(12);
      expect(parts.minute).toBe(15);
      expect(parts.second).toBe(15);
      expect(parts.dateStr).toBe('2026-11-04');
    });

    test('getTzDateParts handles invalid date by falling back to current date', () => {
      const parts = dailyRfqReportService.getTzDateParts(new Date('invalid'));
      expect(parts.year).toBeGreaterThanOrEqual(2026);
      expect(parts.dateStr).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('getTzDateParts with null timezone uses default', () => {
      const parts = dailyRfqReportService.getTzDateParts(new Date(), null);
      expect(parts.year).toBeDefined();
    });

    test('getYesterdayDateStr returns previous day in target timezone', () => {
      const refDate = new Date('2026-11-04T02:00:00.000Z'); // 07:30 AM IST on Nov 4
      const yesterday = dailyRfqReportService.getYesterdayDateStr(refDate, 'Asia/Kolkata');
      expect(yesterday).toBe('2026-11-03');
    });

    test('getRfqDateStr converts ISO timestamp to local YYYY-MM-DD or null', () => {
      expect(dailyRfqReportService.getRfqDateStr(null)).toBeNull();
      expect(dailyRfqReportService.getRfqDateStr('invalid-date')).toBeNull();

      // 2026-11-03 20:00:00 UTC is 2026-11-04 01:30:00 IST
      const istNextDay = dailyRfqReportService.getRfqDateStr('2026-11-03T20:00:00.000Z', 'Asia/Kolkata');
      expect(istNextDay).toBe('2026-11-04');

      // 2026-11-03 10:00:00 UTC is 2026-11-03 15:30:00 IST
      const istSameDay = dailyRfqReportService.getRfqDateStr('2026-11-03T10:00:00.000Z', null);
      expect(istSameDay).toBe('2026-11-03');
    });

    test('formatRfqTime formats time to HH:mm:ss or returns fallback', () => {
      expect(dailyRfqReportService.formatRfqTime(null)).toBe('-');
      expect(dailyRfqReportService.formatRfqTime('not-a-date')).toBe('-');

      const timeStr = dailyRfqReportService.formatRfqTime('2026-11-03T09:00:00.000Z', 'Asia/Kolkata');
      expect(timeStr).toMatch(/^\d{2}:\d{2}:\d{2}$/);
      expect(timeStr).toBe('14:30:00');

      const timeDefaultTz = dailyRfqReportService.formatRfqTime('2026-11-03T09:00:00.000Z', null);
      expect(timeDefaultTz).toBe('14:30:00');
    });

    test('formatDateLabel formats valid and invalid date strings', () => {
      expect(dailyRfqReportService.formatDateLabel('')).toBe('');
      expect(dailyRfqReportService.formatDateLabel('invalid')).toBe('invalid');

      const label = dailyRfqReportService.formatDateLabel('2026-11-03');
      expect(label).toContain('November 2026');
      expect(label).toContain('03');
    });
  });

  describe('resolveRecipients', () => {
    test('returns array override when provided with valid emails', () => {
      const rec = dailyRfqReportService.resolveRecipients(['custom1@test.example', 'custom2@test.example']);
      expect(rec).toEqual(['custom1@test.example', 'custom2@test.example']);
    });

    test('array with empty values falls through to DAILY_RFQ_REPORT_EMAILS', () => {
      const rec = dailyRfqReportService.resolveRecipients(['', '   ']);
      expect(rec).toEqual([TEST_DAILY_REPORT_RECIPIENT]);
    });

    test('splits comma-separated string override', () => {
      const rec = dailyRfqReportService.resolveRecipients('a@test.com, b@test.com');
      expect(rec).toEqual(['a@test.com', 'b@test.com']);
    });

    test('string with empty tokens falls through to DAILY_RFQ_REPORT_EMAILS', () => {
      const rec = dailyRfqReportService.resolveRecipients('   ,   ');
      expect(rec).toEqual([TEST_DAILY_REPORT_RECIPIENT]);
    });

    test('uses DAILY_RFQ_REPORT_EMAILS env variable when set and strips excluded internal aliases', () => {
      process.env.DAILY_RFQ_REPORT_EMAILS = 'gmtrfq@procucev.com, quateam@procucev.com, anshul.goel@procucev.com, veerababu.v@procucev.com, sudheer.kangala@procucev.com';
      const rec = dailyRfqReportService.resolveRecipients();
      expect(rec).toEqual(['quateam@procucev.com', 'veerababu.v@procucev.com', 'sudheer.kangala@procucev.com']);
    });

    test('DAILY_RFQ_REPORT_EMAILS with only whitespace yields no recipients', () => {
      process.env.DAILY_RFQ_REPORT_EMAILS = '  ,  ';
      expect(dailyRfqReportService.resolveRecipients()).toEqual([]);
    });

    test('never reads CATEGORY_MANAGER_DAILY_REPORT_EMAILS, even when DAILY_RFQ_REPORT_EMAILS is unset', () => {
      delete process.env.DAILY_RFQ_REPORT_EMAILS;
      process.env.CATEGORY_MANAGER_DAILY_REPORT_EMAILS = 'legacy@test.example';
      expect(dailyRfqReportService.resolveRecipients()).toEqual([]);
    });

    test('returns no recipients when no inputs or env are present, in dev and production alike', () => {
      const origNodeEnv = process.env.NODE_ENV;
      const origEmails = process.env.DAILY_RFQ_REPORT_EMAILS;
      try {
        delete process.env.DAILY_RFQ_REPORT_EMAILS;
        process.env.NODE_ENV = 'development';
        expect(dailyRfqReportService.resolveRecipients([])).toEqual([]);
        process.env.NODE_ENV = 'production';
        expect(dailyRfqReportService.resolveRecipients()).toEqual([]);
      } finally {
        process.env.NODE_ENV = origNodeEnv;
        if (origEmails === undefined) delete process.env.DAILY_RFQ_REPORT_EMAILS; else process.env.DAILY_RFQ_REPORT_EMAILS = origEmails;
      }
    });

    test('sendDailyRfqReport reports not_configured and sends nothing when no recipient is configured', async () => {
      delete process.env.DAILY_RFQ_REPORT_EMAILS;
      process.env.CATEGORY_MANAGER_DAILY_REPORT_EMAILS = 'legacy@test.example';
      const mailerService = require('../src/services/mailerService');
      const deliverSpy = jest.spyOn(mailerService, 'deliver');
      const result = await dailyRfqReportService.sendDailyRfqReport({ date: '2026-11-03' });
      expect(result).toMatchObject({ sent: false, success: false, status: 'not_configured' });
      expect(result.reason).toBe('No recipients are configured. Set DAILY_RFQ_REPORT_EMAILS to a comma-separated list of addresses, then retry.');
      expect(deliverSpy).not.toHaveBeenCalled();
    });
  });

  describe('getDailyRfqReportData', () => {
    test('aggregates RFQs matching targetDate across modes and channels', async () => {
      const sampleRfqs = [
        {
          id: 'rfq-1',
          rfqNumber: 'RFQ-2026-001',
          title: 'Packaging Boxes',
          category: 'Packaging',
          sourcingMode: RFQ_MODES.MODE_0,
          source: 'web_portal',
          buyerAccountName: 'Buyer Corp A',
          budget: 50000,
          deliveryLocation: 'Mumbai',
          status: 'Quotes Pending',
          createdAt: '2026-11-03T05:00:00.000Z',
          quotes: [{ id: 'q-1' }],
        },
        {
          id: 'rfq-2',
          rfqNumber: 'RFQ-2026-002',
          title: 'CNC Machined Parts',
          category: 'Industrial Machinery',
          sourcingMode: RFQ_MODES.MODE_1,
          source: 'email_gateway',
          buyerAccountName: 'Buyer Corp B',
          budget: 250000,
          createdAt: '2026-11-03T09:00:00.000Z',
        },
        {
          id: 'rfq-3',
          rfqNumber: 'RFQ-2026-003',
          title: 'Electrical Transformers',
          category: 'Electricals',
          sourcingMode: RFQ_MODES.MODE_2,
          source: 'manual_entry',
          buyerAccountName: 'Buyer Corp C',
          budget: 0,
          createdAt: '2026-11-03T11:00:00.000Z',
        },
        {
          id: 'rfq-4',
          rfqNumber: 'RFQ-2026-004',
          title: 'Automotive Valves',
          category: 'Automotive',
          sourcingMode: RFQ_MODES.MODE_3,
          source: 'ai_extraction',
          buyerAccountName: 'Buyer Corp D',
          createdAt: '2026-11-03T14:00:00.000Z',
        },
        {
          id: 'rfq-custom',
          // no rfqNumber, no title, no category, no buyerAccountName, no deliveryLocation, no status
          sourcingMode: 'mode_custom_unmapped',
          source: 'custom_feed_unmapped',
          quotesCount: 3,
          createdAt: '2026-11-03T15:00:00.000Z',
        },
        null,
        { id: 'rfq-no-date', createdAt: null },
        { id: 'rfq-old', rfqNumber: 'RFQ-OLD', createdAt: '2026-11-01T10:00:00.000Z' },
      ];

      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValueOnce();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(sampleRfqs);

      const report = await dailyRfqReportService.getDailyRfqReportData({
        targetDate: '2026-11-03',
        timezone: 'Asia/Kolkata',
      });

      expect(report.reportDate).toBe('2026-11-03');
      expect(report.summary.totalRFQs).toBe(5);
      expect(report.summary.bySourcingMode[RFQ_MODES.MODE_0]).toBe(2);
      expect(report.summary.bySource.web_portal).toBe(2);
      expect(report.rfqs[4].title).toBe('Not specified');
      expect(report.rfqs[4].category).toBe('Not specified');
      expect(report.rfqs[4].deliveryLocation).toBe('Not specified');
      expect(report.rfqs[4].status).toBe('Not specified');
      expect(report.rfqs[4].quotesCount).toBe(3);
    });

    test('handles default targetDate and invalid targetDate format fallback', async () => {
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValueOnce();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);

      // targetDate null defaults to yesterday
      const report1 = await dailyRfqReportService.getDailyRfqReportData();
      expect(report1.reportDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);

      // targetDate with invalid format falls back to yesterday
      const report2 = await dailyRfqReportService.getDailyRfqReportData({ targetDate: 'invalid-date-format' });
      expect(report2.reportDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    });

    test('handles missing syncRFQsFromDB and getRFQs returning non-array', async () => {
      const origSync = storeService.syncRFQsFromDB;
      delete storeService.syncRFQsFromDB;
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(null);

      const report = await dailyRfqReportService.getDailyRfqReportData({ targetDate: '2026-11-03' });
      expect(report.summary.totalRFQs).toBe(0);

      storeService.syncRFQsFromDB = origSync;
    });

    test('uses indexed D1 rfqs query for Asia/Kolkata single-day report and falls back on error', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const querySpy = jest.spyOn(pool, 'query').mockResolvedValueOnce({
        rows: [
          {
            id: 'rfq-d1-str',
            rfq_number: 'RFQ-D1-1',
            created_at: '2026-11-03T06:00:00.000Z',
            raw: JSON.stringify({ title: 'D1 String Raw', sourcingMode: RFQ_MODES.MODE_1, source: 'web_portal' }),
          },
          {
            id: 'rfq-d1-obj',
            rfq_number: 'RFQ-D1-2',
            created_at: '2026-11-03T07:00:00.000Z',
            raw: { title: 'D1 Object Raw', createdAt: '2026-11-03T07:00:00.000Z', sourcingMode: RFQ_MODES.MODE_0 },
          },
          {
            id: 'rfq-d1-empty',
            rfq_number: 'RFQ-D1-3',
            created_at: '2026-11-03T08:00:00.000Z',
            raw: null,
          },
        ],
      });
      const report = await dailyRfqReportService.getDailyRfqReportData({
        targetDate: '2026-11-03',
        timezone: 'Asia/Kolkata',
      });
      expect(querySpy).toHaveBeenCalled();
      expect(report.summary.totalRFQs).toBe(3);

      // Query failure falls back to in-memory store snapshot
      querySpy.mockRejectedValueOnce(new Error('D1 transient error'));
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([
        { id: 'rfq-fb', rfqNumber: 'RFQ-FB', createdAt: '2026-11-03T09:00:00.000Z' },
      ]);
      const fallbackReport = await dailyRfqReportService.getDailyRfqReportData({
        targetDate: '2026-11-03',
        timezone: 'Asia/Kolkata',
      });
      expect(fallbackReport.summary.totalRFQs).toBe(1);
    });

    test('logs warning and continues when syncRFQsFromDB rejects on non-indexed path', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(storeService, 'syncRFQsFromDB').mockRejectedValueOnce(new Error('sync failed'));
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const report = await dailyRfqReportService.getDailyRfqReportData({
        targetDate: '2026-11-03',
        timezone: 'UTC',
      });
      expect(report.summary.totalRFQs).toBe(0);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('Failed to sync RFQs'),
        expect.objectContaining({ error: 'sync failed' }),
        expect.any(String)
      );
    });

    test('supports fromDate and toDate range filtering with valid and invalid timestamps', async () => {
      const fromDate = new Date('2026-11-03T00:00:00.000Z');
      const toDate = new Date('2026-11-03T23:59:59.999Z');

      const sampleRfqs = [
        { id: 'rfq-in', rfqNumber: 'RFQ-IN', createdAt: '2026-11-03T12:00:00.000Z' },
        { id: 'rfq-bad-date', rfqNumber: 'RFQ-BAD', createdAt: 'invalid-timestamp' },
        { id: 'rfq-out', rfqNumber: 'RFQ-OUT', createdAt: '2026-11-04T12:00:00.000Z' },
      ];

      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValueOnce();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(sampleRfqs);

      const report = await dailyRfqReportService.getDailyRfqReportData({ fromDate, toDate });
      expect(report.summary.totalRFQs).toBe(1);
      expect(report.rfqs[0].rfqNumber).toBe('RFQ-IN');
    });

    test('resolves category-only values and strips divisions across all ingestion channels', async () => {
      const sampleRfqs = [
        {
          id: 'rfq-ai-1',
          rfqNumber: 'RFQ-AI-01',
          title: 'Automation Equipment Supply',
          category: 'CAPEX - Equipment & Machinery',
          majorCategory: 'CAPEX - Equipment & Machinery',
          minorCategory: 'Material Handling Equipments',
          sourcingMode: RFQ_MODES.MODE_0,
          source: 'ai_extraction',
          buyerAccountName: 'Procucev',
          createdAt: '2026-12-01T06:00:00.000Z',
          extractedEntities: [
            {
              itemName: 'Automation Equipment',
              majorCategory: 'CAPEX - Equipment & Machinery',
              minorCategory: 'Material Handling Equipments',
              category: 'Material Handling Equipments',
            },
          ],
        },
        {
          id: 'rfq-manual-1',
          rfqNumber: 'RFQ-MAN-01',
          title: 'Galvanised steel tubing 20 mm NB',
          category: 'Engineering Spares - Mechanical',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Pipes & Pipe Fittings',
          sourcingMode: RFQ_MODES.MODE_1,
          source: 'manual_entry',
          buyerAccountName: 'Procucev',
          createdAt: '2026-12-01T06:30:00.000Z',
        },
        {
          id: 'rfq-gateway-1',
          rfqNumber: 'RFQ-GW-01',
          title: 'ELECTRIC MOP Procurement',
          // Email gateway stores header division in rfq.category and leaves top-level minorCategory unset
          category: 'Others – New Product',
          sourcingMode: RFQ_MODES.MODE_0,
          source: 'email_gateway',
          buyerAccountName: 'Info Enterprise',
          createdAt: '2026-12-01T07:00:00.000Z',
          extractedEntities: [
            {
              itemName: 'Electric Mop',
              majorCategory: 'Others – New Product',
              minorCategory: 'Home Appliances',
              category: 'Home Appliances',
            },
          ],
        },
        {
          id: 'rfq-multi-cat',
          rfqNumber: 'RFQ-MULTI-01',
          title: 'Mixed Spares Order',
          category: 'Engineering Spares - Mechanical',
          minorCategories: ['Bearings & Accessories', 'Fasteners', 'bearings & accessories'],
          sourcingMode: RFQ_MODES.MODE_2,
          source: 'web_portal',
          buyerAccountName: 'Multi Corp',
          createdAt: '2026-12-01T07:30:00.000Z',
          lineItems: [
            null,
            { majorCategory: 'Engineering Spares - Mechanical', subCategory: 'Fasteners', category: 'Engineering Spares - Mechanical' },
            { majorCategory: 'Engineering Spares - Mechanical', minorCategory: 'Pipes & Pipe Fittings' },
          ],
        },
        {
          id: 'rfq-division-only',
          rfqNumber: 'RFQ-DIV-01',
          title: 'Division Only Requisition',
          category: 'Others - New Service',
          majorCategory: 'Others - New Service',
          minorCategory: 'Not specified',
          sourcingMode: RFQ_MODES.MODE_0,
          source: 'manual_entry',
          buyerAccountName: 'Supply Zone',
          createdAt: '2026-12-01T08:00:00.000Z',
          extractedEntities: [
            {
              itemName: 'Unclassified Service',
              majorCategory: 'Others - New Service',
              minorCategory: '',
              category: 'Others - New Service',
            },
          ],
        },
      ];

      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValueOnce();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(sampleRfqs);

      const report = await dailyRfqReportService.getDailyRfqReportData({
        targetDate: '2026-12-01',
        timezone: 'Asia/Kolkata',
      });

      expect(report.summary.totalRFQs).toBe(5);
      expect(report.rfqs[0].category).toBe('Material Handling Equipments');
      expect(report.rfqs[1].category).toBe('Pipes & Pipe Fittings');
      expect(report.rfqs[2].category).toBe('Home Appliances');
      expect(report.rfqs[3].category).toBe('Bearings & Accessories, Fasteners, Pipes & Pipe Fittings');
      expect(report.rfqs[4].category).toBe('Not specified');
      expect(report.summary.byCategory).toEqual({
        'Material Handling Equipments': 1,
        'Pipes & Pipe Fittings': 1,
        'Home Appliances': 1,
        'Bearings & Accessories, Fasteners, Pipes & Pipe Fittings': 1,
        'Not specified': 1,
      });
    });
  });

  describe('resolveRfqCategory', () => {
    test('handles invalid inputs, placeholders, All Categories, custom divisions, and non-string fields safely', () => {
      expect(dailyRfqReportService.resolveRfqCategory(null)).toBe('Not specified');
      expect(dailyRfqReportService.resolveRfqCategory('invalid')).toBe('Not specified');
      expect(
        dailyRfqReportService.resolveRfqCategory({
          category: 'All Categories',
          majorCategory: 'Custom Unlisted Division',
          minorCategory: 123,
          subCategory: 'Uncategorized',
          minorCategories: ['N/A', '   '],
          extractedEntities: [null, { minorCategory: 'Custom Unlisted Division', category: 'Valves & Pumps' }],
        })
      ).toBe('Valves & Pumps');
      expect(
        dailyRfqReportService.resolveRfqCategory({
          category: 'Custom Unlisted Division',
          majorCategory: 'Custom Unlisted Division',
        })
      ).toBe('Not specified');
      expect(
        dailyRfqReportService.resolveRfqCategory({
          category: 'Occupational Health and Safety',
        })
      ).toBe('Not specified');
    });
  });

  describe('Email Template Builders', () => {
    test('buildDailyRfqEmailHtml generates rich HTML and handles missing mailerService helpers', () => {
      const origGetUrl = mailerService.getPublicFrontendUrl;
      const origGetLogo = mailerService.getLogoUrl;
      delete mailerService.getPublicFrontendUrl;
      delete mailerService.getLogoUrl;

      const html = dailyRfqReportService.buildDailyRfqEmailHtml({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: { totalRFQs: 0 },
        rfqs: [],
        recipients: ['veerababu.v@procucev.com'],
      });

      expect(html).toContain('PROCUCEV ENTERPRISE PROCUREMENT');
      expect(html).toContain('https://equa.procucev.com');

      mailerService.getPublicFrontendUrl = origGetUrl;
      mailerService.getLogoUrl = origGetLogo;
    });

    test('buildDailyRfqEmailHtml generates rich HTML with RFQ rows', () => {
      const html = dailyRfqReportService.buildDailyRfqEmailHtml({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: {
          totalRFQs: 1,
          bySourcingMode: { [RFQ_MODES.MODE_0]: 1 },
          bySource: { web_portal: 1 },
        },
        rfqs: [
          {
            index: 1,
            rfqNumber: 'RFQ-101',
            title: 'Steel Fasteners',
            sourcingModeLabel: 'Mode 0',
            sourceLabel: 'Web Portal',
            category: 'Hardware',
            buyerAccountName: 'Buyer Alpha',
            createdAtFormatted: '10:30:00',
            status: 'Quotes Pending',
          },
        ],
        recipients: ['veerababu.v@procucev.com'],
      });

      expect(html).toContain('Steel Fasteners');
      expect(html).toContain("Yesterday's RFQs");

      const htmlWithDivisionFallback = dailyRfqReportService.buildDailyRfqEmailHtml({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: { totalRFQs: 1, bySourcingMode: {}, bySource: {} },
        rfqs: [
          {
            index: 1,
            rfqNumber: 'RFQ-102',
            title: 'Pneumatic Cylinders',
            sourcingModeLabel: 'Mode 1',
            sourceLabel: 'Email Gateway',
            category: 'Engineering Spares - Mechanical',
            minorCategory: 'Cylinders',
            buyerAccountName: 'Buyer Beta',
            createdAtFormatted: '11:00:00',
            status: 'Quotes Pending',
          },
        ],
        recipients: ['veerababu.v@procucev.com'],
      });
      expect(htmlWithDivisionFallback).toContain('Cylinders');
      expect(htmlWithDivisionFallback).not.toContain('Engineering Spares - Mechanical');
    });

    test('buildDailyRfqEmailText generates plain text manifest with and without rows', () => {
      const text1 = dailyRfqReportService.buildDailyRfqEmailText({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: { totalRFQs: 0 },
        rfqs: [],
        recipients: ['veerababu.v@procucev.com'],
      });
      expect(text1).toContain('No RFQs were ingested yesterday');

      const text2 = dailyRfqReportService.buildDailyRfqEmailText({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: { totalRFQs: 1, bySourcingMode: {}, bySource: {} },
        rfqs: [
          {
            index: 1,
            rfqNumber: 'RFQ-TXT',
            title: 'Flange Joint',
            sourcingModeLabel: 'Mode 1',
            sourceLabel: 'Email',
            category: 'Steel',
            buyerAccountName: 'Buyer One',
            createdAtFormatted: '12:00:00',
          },
        ],
        recipients: ['veerababu.v@procucev.com'],
      });
      expect(text2).toContain('RFQ-TXT');
      expect(text2).toContain('Flange Joint');

      const textWithDivisionStrip = dailyRfqReportService.buildDailyRfqEmailText({
        reportDateFormatted: 'Tuesday, 03 November 2026',
        reportDate: '2026-11-03',
        summary: { totalRFQs: 1, bySourcingMode: {}, bySource: {} },
        rfqs: [
          {
            index: 1,
            rfqNumber: 'RFQ-TXT-2',
            title: 'Switchgear Panel',
            sourcingModeLabel: 'Mode 2',
            sourceLabel: 'Manual Entry',
            category: 'Engineering Spares - Electrical',
            minorCategory: 'Electrical-Lv Switch Gears',
            buyerAccountName: 'Buyer Two',
            createdAtFormatted: '13:00:00',
          },
        ],
        recipients: ['veerababu.v@procucev.com'],
      });
      expect(textWithDivisionStrip).toContain('Category: Electrical-Lv Switch Gears');
      expect(textWithDivisionStrip).not.toContain('Engineering Spares - Electrical');
    });
  });

  describe('sendDailyRfqReport', () => {
    test('dryRun returns simulated report without mailer dispatch', async () => {
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValueOnce();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);
      const deliverSpy = jest.spyOn(mailerService, 'deliver');

      const result = await dailyRfqReportService.sendDailyRfqReport({
        date: '2026-11-03',
        dryRun: true,
      });

      expect(result.success).toBe(true);
      expect(result.dryRun).toBe(true);
      expect(deliverSpy).not.toHaveBeenCalled();
    });

    test('reports delivery only when the mailer confirms provider acceptance', async () => {
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);

      const origFrom = mailerService.fromAddress;
      delete mailerService.fromAddress;

      jest.spyOn(mailerService, 'deliver')
        .mockResolvedValueOnce({ sent: true, messageId: 'daily-report-accepted' })
        .mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' })
        .mockResolvedValueOnce(null);

      const res1 = await dailyRfqReportService.sendDailyRfqReport({ date: '2026-11-03', recipients: ['daily-report@test.example'] });
      expect(res1.success).toBe(true);
      expect(res1.messageId).toBe('daily-report-accepted');

      mailerService.fromAddress = origFrom;

      const res2 = await dailyRfqReportService.sendDailyRfqReport({ date: '2026-11-03' });
      expect(res2.success).toBe(false);

      const res3 = await dailyRfqReportService.sendDailyRfqReport({ date: '2026-11-03' });
      expect(res3.success).toBe(false);
    });
  });

  describe('Scheduler Lifecycle & checkAndTriggerScheduledReport', () => {
    test('checkAndTriggerScheduledReport skips when not scheduled time', async () => {
      const refDate = new Date('2026-11-04T03:00:00.000Z');
      const res = await dailyRfqReportService.checkAndTriggerScheduledReport(refDate, 'Asia/Kolkata', 6, 0);
      expect(res.triggered).toBe(false);
      expect(res.reason).toContain('Not scheduled time');
    });

    test('checkAndTriggerScheduledReport tolerates scheduler drift within the configured grace window', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);
      jest.spyOn(mailerService, 'deliver').mockResolvedValue({ sent: true });

      const delayedRun = await dailyRfqReportService.checkAndTriggerScheduledReport(
        new Date('2026-11-04T00:33:00.000Z'),
        'Asia/Kolkata',
        6,
        0
      );
      expect(delayedRun.triggered).toBe(true);

      const expiredWindow = await dailyRfqReportService.checkAndTriggerScheduledReport(
        new Date('2026-11-04T00:35:00.000Z'),
        'Asia/Kolkata',
        6,
        0
      );
      expect(expiredWindow.triggered).toBe(false);
      expect(expiredWindow.reason).toContain('Not scheduled time');
    });

    test('checkAndTriggerScheduledReport retries unconfirmed delivery and avoids duplicate success', async () => {
      const scheduledTime = new Date('2026-11-04T00:30:00.000Z');

      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([]);
      jest.spyOn(mailerService, 'deliver')
        .mockResolvedValueOnce({ sent: false, reason: 'SMTP not configured' })
        .mockResolvedValueOnce({ sent: true, messageId: 'daily-report-retry-accepted' });

      process.env.DAILY_RFQ_REPORT_EMAILS = 'daily-report@test.example';
      const failedRun = await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(failedRun.triggered).toBe(true);
      expect(failedRun.dispatchResult.success).toBe(false);

      const firstSuccessfulRun = await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(firstSuccessfulRun.triggered).toBe(true);
      expect(firstSuccessfulRun.dispatchResult.success).toBe(true);

      const duplicateRun = await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(duplicateRun.triggered).toBe(false);
      expect(duplicateRun.reason).toContain('already scheduled or dispatched today');
    });

    test('durably queues one report per scheduled date and reuses its key after restart', async () => {
      const scheduledTime = new Date('2026-11-04T00:30:00.000Z');
      const queued = jest.spyOn(eventOutboxService, 'enqueueEventOutbox')
        .mockResolvedValue({ id: 'retry:daily-report-2026-11-04', status: 'pending' });
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const firstRun = await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(firstRun).toMatchObject({
        triggered: true,
        dispatchResult: { success: true, queued: true, reportDate: '2026-11-03' },
      });
      expect(queued).toHaveBeenCalledWith(
        EVENT_OUTBOX_TYPES.DAILY_RFQ_REPORT_EMAIL,
        'scheduled:2026-11-04',
        {
          reportDate: '2026-11-03',
          timezone: 'Asia/Kolkata',
          recipients: [TEST_DAILY_REPORT_RECIPIENT],
        }
      );

      const duplicateRun = await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(duplicateRun.triggered).toBe(false);
      expect(queued).toHaveBeenCalledTimes(1);

      dailyRfqReportService.resetRuntimeState();
      await dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0);
      expect(queued).toHaveBeenCalledTimes(2);
      expect(queued.mock.calls[1][1]).toBe(queued.mock.calls[0][1]);
    });

    test('leaves the scheduled date eligible when durable enqueue fails', async () => {
      const scheduledTime = new Date('2026-11-04T00:30:00.000Z');
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const queued = jest.spyOn(eventOutboxService, 'enqueueEventOutbox')
        .mockRejectedValueOnce(new Error('database temporarily unavailable'))
        .mockResolvedValueOnce({ id: 'retry:daily-report-2026-11-04', status: 'pending' });

      await expect(dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0))
        .rejects.toThrow('database temporarily unavailable');
      await expect(dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0))
        .resolves.toMatchObject({ triggered: true, dispatchResult: { queued: true } });
      expect(queued).toHaveBeenCalledTimes(2);
    });

    test('throws when durable event outbox returns no confirmation id', async () => {
      const scheduledTime = new Date('2026-11-04T00:30:00.000Z');
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValueOnce({});
      await expect(dailyRfqReportService.checkAndTriggerScheduledReport(scheduledTime, 'Asia/Kolkata', 6, 0))
        .rejects.toThrow('Daily RFQ report was not confirmed in the durable event outbox.');
    });

    test('startDailyReportScheduler executes timer tick and handles errors inside setInterval', async () => {
      let registeredCallback = null;
      const origSetInterval = global.setInterval;
      global.setInterval = jest.fn((cb) => {
        registeredCallback = cb;
        return { unref: jest.fn() };
      });

      const loggerErrorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const failingCheckFn = jest.fn().mockRejectedValue(new Error('Scheduler tick failed'));

      dailyRfqReportService.startDailyReportScheduler({ pollIntervalMs: 1000, checkFn: failingCheckFn });
      expect(dailyRfqReportService.isSchedulerRunning()).toBe(true);
      expect(registeredCallback).toBeInstanceOf(Function);

      // Explicitly invoke callback and wait for error handling
      await registeredCallback();

      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Error during scheduled daily RFQ report check'),
        expect.any(Error),
        expect.any(String)
      );

      global.setInterval = origSetInterval;
      dailyRfqReportService.stopDailyReportScheduler();
      loggerErrorSpy.mockRestore();
    });

    test('startDailyReportScheduler handles timer without unref method', () => {
      const origSetInterval = global.setInterval;
      global.setInterval = jest.fn().mockReturnValue({ unref: null });

      const res = dailyRfqReportService.startDailyReportScheduler();
      expect(res.started).toBe(true);

      global.setInterval = origSetInterval;
      dailyRfqReportService.stopDailyReportScheduler();
    });

    test('startDailyReportScheduler respects DAILY_RFQ_REPORT_ENABLED=false', () => {
      process.env.DAILY_RFQ_REPORT_ENABLED = 'false';
      const status = dailyRfqReportService.startDailyReportScheduler();
      expect(status.started).toBe(false);
      expect(status.reason).toBe('Disabled');
      expect(dailyRfqReportService.isSchedulerRunning()).toBe(false);
    });

    test('startDailyReportScheduler returns Already running when started twice', () => {
      dailyRfqReportService.startDailyReportScheduler();
      const res = dailyRfqReportService.startDailyReportScheduler();
      expect(res.started).toBe(false);
      expect(res.reason).toBe('Already running');
    });
  });
});
