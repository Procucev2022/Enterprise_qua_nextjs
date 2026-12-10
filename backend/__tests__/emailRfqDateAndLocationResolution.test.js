const rfqIngestionService = require('../src/services/rfqIngestionService');
const pincodeService = require('../src/services/pincodeService');
const emailGatewayService = require('../src/services/emailGatewayService');
const emailGatewayQueries = require('../src/db/emailGatewayQueries');
const geminiService = require('../src/services/geminiService');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const { logger } = require('../src/services/loggerService');
const fixtures = require('./fixtures/sampleRequisitionEmail');
const taxonomyFixture = require('./fixtures/categoryTaxonomy');

const SENDER = fixtures.PLAIN_REQUISITION_EML.match(/^From:[^<]*<([^>]+)>/m)[1];

function buyerAccount(overrides = {}) {
  return {
    id: 'buyer-acc-loc-1',
    organizationName: 'Acme Industrial Ltd',
    corporateEmail: SENDER,
    city: 'Bengaluru',
    state: 'Karnataka',
    pincode: '560037',
    location: 'Whitefield, Bengaluru, Karnataka, 560037',
    ...overrides,
  };
}

describe('Email-to-RFQ Delivery Date & Address Resolution', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    pincodeService.clearPostalLookupCache();
    rfqIngestionService.primeTaxonomyIndex(taxonomyFixture.CATEGORY_TAXONOMY_FIXTURE);
    jest.spyOn(emailGatewayQueries, 'findProcessed').mockResolvedValue(null);
    jest.spyOn(emailGatewayQueries, 'recordProcessed').mockResolvedValue(true);
    jest.spyOn(emailGatewayQueries, 'countRecentOutcomes').mockResolvedValue(0);
    jest.spyOn(emailGatewayQueries, 'claimPendingAcknowledgement').mockResolvedValue('claim-1');
    jest.spyOn(emailGatewayQueries, 'completeClaimedAcknowledgement').mockResolvedValue(true);
    jest.spyOn(emailGatewayQueries, 'releaseClaimedAcknowledgement').mockResolvedValue(true);
    jest.spyOn(storeService, 'consumeRFQCreditIfApplicable').mockReturnValue({ consumed: true, remaining: 4 });
    jest.spyOn(mailerService, 'sendRfqNotCreatedEmail').mockResolvedValue({ sent: true });
    jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockResolvedValue({ sent: true });
    jest.spyOn(logger, 'warn').mockImplementation(() => {});
    jest.spyOn(logger, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    globalThis.fetch = originalFetch;
    pincodeService.clearPostalLookupCache();
    rfqIngestionService.resetTaxonomyIndex();
  });

  describe('1. Delivery Date Resolution (IST / Asia/Kolkata & closingDeadline clamp)', () => {
    test('keeps future date, defaults past date (2026-08-20 on 2026-12-10) and missing date to +5 days', () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-10T11:45:00+05:30'));

      expect(rfqIngestionService.getIstDateString()).toBe('2026-12-10');
      expect(rfqIngestionService.getIstDateString(new Date(), 0)).toBe('2026-12-10');
      expect(rfqIngestionService.defaultTargetDate()).toBe('2026-12-15');
      expect(rfqIngestionService.defaultTargetDate(5)).toBe('2026-12-15');
      expect(rfqIngestionService.ensureFutureDeliveryDate('2027-01-20', 5)).toBe('2027-01-20');
      expect(rfqIngestionService.ensureFutureDeliveryDate('2026-12-10', 5)).toBe('2026-12-10');
      expect(rfqIngestionService.ensureFutureDeliveryDate('2026-08-20', 5)).toBe('2026-12-15');
      expect(rfqIngestionService.ensureFutureDeliveryDate('47000', 5)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(rfqIngestionService.ensureFutureDeliveryDate('35000', 5)).toBe('2026-12-15');
      expect(rfqIngestionService.ensureFutureDeliveryDate(null, 5)).toBe('2026-12-15');
      expect(rfqIngestionService.ensureFutureDeliveryDate('unparseable', 5)).toBe('2026-12-15');
    });

    test('normalizes "today" in Asia/Kolkata even when UTC date is still yesterday', () => {
      // 2026-12-10 01:00 IST is 2026-12-09 19:30 UTC
      jest.useFakeTimers().setSystemTime(new Date('2026-12-09T19:30:00.000Z'));

      expect(rfqIngestionService.getIstDateString(new Date(), 0)).toBe('2026-12-10');
      expect(rfqIngestionService.ensureFutureDeliveryDate('2026-12-10', 5)).toBe('2026-12-10');
      expect(rfqIngestionService.ensureFutureDeliveryDate('2026-12-09', 5)).toBe('2026-12-15');
    });

    test('clamps closingDeadline so it does not exceed targetDeliveryDate', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-10T11:45:00+05:30'));
      const rfq = await storeService.createRFQ(
        {
          title: 'Short-window Pump RFQ',
          targetDeliveryDate: '2026-12-11',
          extractedEntities: [{ itemName: 'Pump', quantity: 2, unit: 'Nos' }],
        },
        buyerAccount()
      );

      expect(rfq.targetDeliveryDate).toBe('2026-12-11');
      expect(new Date(rfq.closingDeadline).getTime()).toBeLessThanOrEqual(
        Date.UTC(2026, 11, 11, 23, 59, 59, 999) - (5 * 60 + 30) * 60 * 1000
      );
    });

    test('formats omitted deadline in IST when clampedClosingMs is between 00:00 and 05:29 IST (previous UTC day)', async () => {
      // 2026-12-10 01:00 IST is 2026-12-09 19:30 UTC; adding RFQ_AUTO_CLOSE_AFTER_MS (48h) lands at 01:00 IST on 2026-12-12 (19:30 UTC on 2026-12-11)
      jest.useFakeTimers().setSystemTime(new Date('2026-12-09T19:30:00.000Z'));
      const rfq = await storeService.createRFQ(
        {
          title: 'Early-morning IST RFQ',
          createdAt: '2026-12-09 19:30 UTC',
          targetDeliveryDate: '2026-12-20',
          extractedEntities: [{ itemName: 'Valve', quantity: 5, unit: 'Nos' }],
        },
        buyerAccount()
      );

      const expectedIstDeadline = rfqIngestionService.getIstDateString(new Date(rfq.closingDeadline), 0);
      expect(rfq.closingDeadline.slice(0, 10)).not.toBe(expectedIstDeadline);
      expect(rfq.deadline).toBe(expectedIstDeadline);
      expect(rfq.deadline).not.toBe(rfq.targetDeliveryDate);
    });

    test('clamps explicit deadline to targetDeliveryDate when deadline exceeds targetDeliveryDate', async () => {
      jest.useFakeTimers().setSystemTime(new Date('2026-12-10T11:45:00+05:30'));
      const rfq = await storeService.createRFQ(
        {
          title: 'Explicit Deadline Clamp RFQ',
          deadline: '2026-12-25',
          targetDeliveryDate: '2026-12-18',
          extractedEntities: [{ itemName: 'Flange', quantity: 4, unit: 'Nos' }],
        },
        buyerAccount()
      );

      expect(rfq.targetDeliveryDate).toBe('2026-12-18');
      expect(rfq.deadline).toBe('2026-12-18');
    });
  });

  describe('2. PincodeService 5-Step Address Resolution & Caching', () => {
    const buyerLoc = {
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
      location: 'Whitefield, Bengaluru, Karnataka, 560037',
    };

    test('Step 1: Full location (pincode + city + state) keeps normalized values without API call', async () => {
      globalThis.fetch = jest.fn();
      const res = await pincodeService.resolveEmailDeliveryLocation(
        { city: ' Pune ', state: 'maharashtra', pincode: '411 001' },
        buyerLoc
      );
      expect(res).toEqual({
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        location: 'Pune, Maharashtra, 411001',
        hasExplicitLocation: true,
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    test('Step 2: Only pincode given -> city and state populated from Postal PIN API and cached', async () => {
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'Nariman Point', District: 'Mumbai', State: 'Maharashtra', Pincode: '400021' }],
          },
        ],
      });

      const [res1, res2] = await Promise.all([
        pincodeService.resolveEmailDeliveryLocation({ pincode: '400021' }, buyerLoc),
        pincodeService.resolveEmailDeliveryLocation({ pincode: '400021' }, buyerLoc),
      ]);
      const res3 = await pincodeService.resolveEmailDeliveryLocation({ pincode: '400021' }, buyerLoc);

      expect(res1).toEqual({
        city: 'Mumbai',
        state: 'Maharashtra',
        pincode: '400021',
        location: 'Mumbai, Maharashtra, 400021',
        hasExplicitLocation: true,
      });
      expect(res2).toEqual(res1);
      expect(res3).toEqual(res1);
      expect(globalThis.fetch).toHaveBeenCalledTimes(1);
    });

    test('Step 3: Only city given -> pincode and state populated via /postoffice/{city}', async () => {
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'Pune City', District: 'Pune', State: 'Maharashtra', Pincode: '411002' }],
          },
        ],
      });

      const res = await pincodeService.resolveEmailDeliveryLocation({ city: 'Pune' }, buyerLoc);
      expect(res).toEqual({
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411002',
        location: 'Pune, Maharashtra, 411002',
        hasExplicitLocation: true,
      });
      expect(globalThis.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/postoffice/Pune'),
        expect.any(Object)
      );
    });

    test('Step 4: Only state given -> first pincode and city populated for that state (API + offline fallback)', async () => {
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'GPO Mumbai', District: 'Mumbai', State: 'Maharashtra', Pincode: '400001' }],
          },
        ],
      });

      const resApi = await pincodeService.resolveEmailDeliveryLocation({ state: 'Maharashtra' }, buyerLoc);
      expect(resApi).toEqual({
        city: 'Mumbai',
        state: 'Maharashtra',
        pincode: '400001',
        location: 'Mumbai, Maharashtra, 400001',
        hasExplicitLocation: true,
      });

      // Offline fallback when API fails
      pincodeService.clearPostalLookupCache();
      globalThis.fetch = jest.fn().mockRejectedValue(new Error('Network down'));
      const resOffline = await pincodeService.resolveEmailDeliveryLocation({ state: 'Tamil Nadu' }, buyerLoc);
      expect(resOffline).toEqual({
        city: 'Chennai',
        state: 'Tamil Nadu',
        pincode: '600001',
        location: 'Chennai, Tamil Nadu, 600001',
        hasExplicitLocation: true,
      });
    });

    test('Step 5: No location fields -> falls back to buyer registered DB address', async () => {
      globalThis.fetch = jest.fn();
      const res = await pincodeService.resolveEmailDeliveryLocation({}, buyerLoc);
      expect(res).toEqual({
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560037',
        location: 'Whitefield, Bengaluru, Karnataka, 560037',
        hasExplicitLocation: false,
      });
      expect(globalThis.fetch).not.toHaveBeenCalled();
    });

    test('handles dummy pincodes, non-OK responses, combined street addresses, and missing fetch', async () => {
      globalThis.fetch = jest.fn().mockResolvedValue({ ok: false, status: 503 });
      const dummyRes = await pincodeService.lookupPostalByPincode('123456');
      expect(dummyRes).toEqual({ pincode: '123456', city: '', state: '' });

      const failedPin = await pincodeService.lookupPostalByPincode('400001');
      expect(failedPin).toEqual({ pincode: '400001', city: '', state: '' });

      const emptyCity = await pincodeService.lookupPostalByCity('', 'Maharashtra');
      expect(emptyCity).toEqual({ pincode: '', city: '', state: 'Maharashtra' });

      const emptyState = await pincodeService.lookupPostalByState('');
      expect(emptyState).toEqual({ pincode: '', city: '', state: '' });

      globalThis.fetch = undefined;
      expect(await pincodeService.lookupPostalByPincode('400001')).toEqual({ pincode: '400001', city: '', state: '' });
      expect(await pincodeService.lookupPostalByState('UnknownState')).toEqual({ pincode: '', city: '', state: 'UnknownState' });
      expect(await pincodeService.resolveEmailDeliveryLocation()).toEqual({
        city: '',
        state: '',
        pincode: '',
        location: '',
        hasExplicitLocation: false,
      });

      // Match post office by Name when District differs from search city
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'Nariman Point', District: 'Mumbai', State: 'Maharashtra', Pincode: '400021' }],
          },
        ],
      });
      const byName = await pincodeService.lookupPostalByCity('Nariman Point');
      expect(byName).toEqual({ pincode: '400021', city: 'Nariman Point', state: 'Maharashtra' });

      // API Status !== Success & pool[0] fallback & combined city field
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [{ Status: 'Error', PostOffice: null }],
      });
      expect(await pincodeService.lookupPostalByPincode('400099')).toEqual({ pincode: '400099', city: '', state: '' });

      pincodeService.clearPostalLookupCache();
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'Other Area', District: 'Other District', State: 'Gujarat', Pincode: '380009' }],
          },
        ],
      });
      const fallbackPool = await pincodeService.lookupPostalByCity('Navrangpura', 'Maharashtra');
      expect(fallbackPool).toEqual({ pincode: '380009', city: 'Navrangpura', state: 'Gujarat' });

      const combinedCity = await pincodeService.resolveEmailDeliveryLocation(
        { city: 'MIDC Chakan, Pune, 410501' },
        buyerLoc
      );
      expect(combinedCity.city).toBe('Pune');
      expect(combinedCity.pincode).toBe('410501');

      // Partial pairs: pincode+city (missing state) and city+state (missing pincode)
      pincodeService.clearPostalLookupCache();
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [
              { Name: 'Sub Office', District: 'Mumbai', State: 'Maharashtra', Pincode: '400002' },
              { Name: 'GPO', District: 'Mumbai', State: 'Maharashtra', Pincode: '400001' },
            ],
          },
        ],
      });
      const pinWithCity = await pincodeService.resolveEmailDeliveryLocation({ pincode: '400001', city: 'Mumbai' }, buyerLoc);
      expect(pinWithCity.state).toBe('Maharashtra');

      const cityWithState = await pincodeService.resolveEmailDeliveryLocation({ city: 'Mumbai', state: 'Maharashtra' }, buyerLoc);
      expect(cityWithState.pincode).toBe('400002');

      globalThis.fetch = undefined;
      const combined = await pincodeService.resolveEmailDeliveryLocation(
        { location: 'Plot 14, MIDC Chakan, Pune, Maharashtra - 410501' },
        buyerLoc
      );
      expect(combined.city).toBe('Pune');
      expect(combined.state).toBe('Maharashtra');
      expect(combined.pincode).toBe('410501');
      expect(combined.hasExplicitLocation).toBe(true);
    });
  });

  describe('3. End-to-End processLineItemsAndGroups & processMessage (no buyer DB bleed)', () => {
    const config = () => emailGatewayService.resolveConfig({
      EMAIL_GATEWAY_ENABLED: 'true',
      EMAIL_GATEWAY_USER: 'intake@procucev.com',
    });

    test('normalizes pincode spaces and city/state casing so matching items stay in one RFQ group', async () => {
      globalThis.fetch = jest.fn();
      const groups = await emailGatewayService.processLineItemsAndGroups(
        [
          { itemName: 'Pipe 1', deliveryCity: ' Pune ', deliveryState: 'maharashtra', deliveryPincode: '411 001', targetDate: '2027-03-01' },
          { itemName: 'Pipe 2', deliveryCity: 'Pune', deliveryState: 'Maharashtra', deliveryPincode: '411001', targetDate: '2027-03-01' },
        ],
        {},
        { city: 'Bengaluru', state: 'Karnataka', pincode: '560037' }
      );

      expect(groups).toHaveLength(1);
      expect(groups[0].items).toHaveLength(2);
      expect(groups[0].deliveryPincode).toBe('411001');
      expect(groups[0].hasExplicitLocation).toBe(true);
    });

    test('processMessage with ONLY state (Maharashtra) does NOT mix buyer DB Bengaluru/560037 and defaults past date to +5 days', async () => {
      jest.useFakeTimers({ advanceTimers: true }).setSystemTime(new Date('2026-12-10T11:45:00+05:30'));
      globalThis.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => [
          {
            Status: 'Success',
            PostOffice: [{ Name: 'GPO Mumbai', District: 'Mumbai', State: 'Maharashtra', Pincode: '400001' }],
          },
        ],
      });

      const buyer = buyerAccount();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyer);
      const createSpy = jest.spyOn(storeService, 'createRFQDurably');
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
        status: geminiService.EXTRACTION_STATUS.SUCCESS,
        model: 'gemini-test',
        documentTitle: 'Valves Requirement',
        deliveryDate: '2026-08-20',
        deliveryState: 'Maharashtra',
        lineItems: [{ itemName: 'Gate Valve DN50', quantity: 10, unit: 'Nos' }],
      });

      const result = await emailGatewayService.processMessage(
        Buffer.from(fixtures.PLAIN_REQUISITION_EML, 'utf8'),
        config()
      );

      expect(result.status).toBe(emailGatewayQueries.INGESTION_OUTCOME.INGESTED);
      expect(createSpy).toHaveBeenCalledTimes(1);
      const createdRfq = await createSpy.mock.results[0].value;
      expect(createdRfq.targetDeliveryDate).toBe('2026-12-15');
      expect(createdRfq.deliveryState).toBe('Maharashtra');
      expect(createdRfq.deliveryCity).toBe('Mumbai');
      expect(createdRfq.deliveryPincode).toBe('400001');
      expect(createdRfq.deliveryLocation).toBe('Mumbai, Maharashtra, 400001');
      expect(createdRfq.deliveryCity).not.toBe('Bengaluru');
      expect(createdRfq.deliveryPincode).not.toBe('560037');
    });
  });
});
