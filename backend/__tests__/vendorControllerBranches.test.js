const vendorController = require('../src/controllers/vendorController');
const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const vendorPresenceService = require('../src/services/vendorPresenceService');
const zohoPaymentService = require('../src/services/zohoPaymentService');
const zohoReconciliationService = require('../src/services/zohoReconciliationService');
const invoiceService = require('../src/services/invoiceService');

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  res.setHeader = jest.fn().mockReturnValue(res);
  res.send = jest.fn().mockReturnValue(res);
  return res;
}

describe('Vendor Controller Dedicated Branch Boost Suite', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('getVendorRfqCredits', () => {
    test('rejects unauthenticated caller with 401', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.getVendorRfqCredits({ params: { id: 'me' } }, res, next);
      expect(res.status).toHaveBeenCalledWith(401);
    });

    test('returns zeroed structure when caller is buyer role', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.getVendorRfqCredits(
        { params: { id: 'me' }, user: { role: 'buyer', email: 'buyer@example.com' } },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            freeCreditsAllocated: 0,
            freeCreditsRemaining: 0,
          }),
        })
      );
    });

    test('returns 404 when explicit vendor id is not found and default 5 free credits for id=me', async () => {
      const res = mockRes();
      const next = jest.fn();
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);

      // G-05: Explicit unknown vendor ID fails closed with 404 (no enumeration/fallback grant).
      await vendorController.getVendorRfqCredits(
        { params: { id: 'v-nonexistent' }, user: { role: 'vendor', email: 'unknown@vendor.com' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(404);
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: false }));

      const resMe = mockRes();
      await vendorController.getVendorRfqCredits(
        { params: { id: 'me' }, user: { role: 'vendor', email: 'unknown@vendor.com' } },
        resMe,
        next
      );
      expect(resMe.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            freeCreditsAllocated: 5,
            freeCreditsRemaining: 5,
          }),
        })
      );
    });

    test('returns credits from storeService when vendor is found by id and by email', async () => {
      const res = mockRes();
      const next = jest.fn();
      const mockVendor = { id: 'v-credit-1', email: 'vcredit@example.com' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(mockVendor);
      jest.spyOn(storeService, 'getVendorRfqCredits').mockReturnValue({
        vendorId: 'v-credit-1',
        freeCreditsAllocated: 10,
        freeCreditsUsed: 2,
        freeCreditsRemaining: 8,
      });

      await vendorController.getVendorRfqCredits(
        { params: { id: 'v-credit-1' }, user: { role: 'vendor', email: 'vcredit@example.com' } },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ freeCreditsRemaining: 8 }),
        })
      );

      // Lookup with id='me' falling back to user.email
      const resMe = mockRes();
      await vendorController.getVendorRfqCredits(
        { params: { id: 'me' }, user: { role: 'vendor', email: 'vcredit@example.com' } },
        resMe,
        next
      );
      expect(resMe.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ freeCreditsRemaining: 8 }),
        })
      );
    });

    test('forwards errors to next(err)', async () => {
      const res = mockRes();
      const next = jest.fn();
      jest.spyOn(storeService, 'getVendorById').mockImplementation(() => {
        throw new Error('Credits lookup failed');
      });

      await vendorController.getVendorRfqCredits(
        { params: { id: 'v-err' }, user: { role: 'vendor', email: 'err@vendor.com' } },
        res,
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('getBulkImportSessionStatus', () => {
    test('rejects unauthorized roles via assertBulkImportRole', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.getBulkImportSessionStatus(
        { params: { sessionId: '00000000-0000-4000-8000-000000000001' }, user: { role: 'vendor' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('returns 404 when session is not found in DB', async () => {
      const res = mockRes();
      const next = jest.fn();
      jest.spyOn(domainQueries, 'getBulkImportSessionFromDB').mockResolvedValue(null);

      await vendorController.getBulkImportSessionStatus(
        { params: { sessionId: '00000000-0000-4000-8000-000000000002' }, user: { role: 'admin' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(404);
    });

    test('returns session data when found in DB', async () => {
      const res = mockRes();
      const next = jest.fn();
      const session = {
        id: '00000000-0000-4000-8000-000000000003',
        created_by_email: 'cm@procucev.com',
        status: 'COMPLETED',
        totalRows: 50,
      };
      jest.spyOn(domainQueries, 'getBulkImportSessionFromDB').mockResolvedValue(session);

      await vendorController.getBulkImportSessionStatus(
        { params: { sessionId: session.id }, user: { role: 'category_manager', email: 'CM@procucev.com' } },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        data: { id: session.id, status: 'COMPLETED', totalRows: 50 },
      });
    });

    test('forwards DB errors to next(err)', async () => {
      const res = mockRes();
      const next = jest.fn();
      jest.spyOn(domainQueries, 'getBulkImportSessionFromDB').mockRejectedValue(new Error('DB connection drop'));

      await vendorController.getBulkImportSessionStatus(
        { params: { sessionId: '00000000-0000-4000-8000-000000000004' }, user: { role: 'admin' } },
        res,
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('getVendorsPresence & recordVendorHeartbeat', () => {
    test('getVendorsPresence validates query params schema', async () => {
      const res = mockRes();
      const next = jest.fn();

      // Invalid identifiers (exceeds maxLength 2000 to fail validation schema)
      const resBad = mockRes();
      await vendorController.getVendorsPresence(
        { query: { identifiers: 'x'.repeat(2005) } },
        resBad,
        next
      );
      expect(resBad.status).toHaveBeenCalledWith(400);

      // Valid identifiers
      jest.spyOn(vendorPresenceService, 'getPresenceDurably').mockResolvedValue({ onlineCount: 2 });
      await vendorController.getVendorsPresence(
        { query: { identifiers: 'v1,v2' } },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith({ onlineCount: 2 });

      // Error forwarding
      jest.spyOn(vendorPresenceService, 'getPresenceDurably').mockRejectedValue(new Error('Presence query failed'));
      await vendorController.getVendorsPresence(
        { query: { identifiers: 'v1' } },
        res,
        next
      );
      expect(next).toHaveBeenCalled();
    });

    test('recordVendorHeartbeat validates schema and missing identifier', async () => {
      const res = mockRes();
      const next = jest.fn();

      // Invalid body schema
      const resBad = mockRes();
      await vendorController.recordVendorHeartbeat(
        { body: { status: 9999 }, user: { role: 'vendor', email: 'vendor@example.com' } },
        resBad,
        next
      );
      expect(resBad.status).toHaveBeenCalledWith(400);

      // Missing session
      await vendorController.recordVendorHeartbeat(
        { body: { status: 'online' }, user: null },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(401);

      const resBuyer = mockRes();
      await vendorController.recordVendorHeartbeat(
        { body: { status: 'online' }, user: { role: 'buyer', email: 'buyer@example.com' } },
        resBuyer,
        next
      );
      expect(resBuyer.status).toHaveBeenCalledWith(403);

      const resMissingEmail = mockRes();
      await vendorController.recordVendorHeartbeat(
        { body: { status: 'online' }, user: { role: 'vendor' } },
        resMissingEmail,
        next
      );
      expect(resMissingEmail.status).toHaveBeenCalledWith(400);

      // Successful heartbeat
      jest.spyOn(vendorPresenceService, 'recordHeartbeatDurably').mockResolvedValue({ recorded: true });
      const resOk = mockRes();
      await vendorController.recordVendorHeartbeat(
        {
          body: { identifier: 'spoofed@example.com', role: 'admin', status: 'online' },
          user: { role: 'vendor', email: 'owner@example.com', sub: 'vendor-subject' },
        },
        resOk,
        next
      );
      expect(resOk.json).toHaveBeenCalledWith({ recorded: true });
      expect(vendorPresenceService.recordHeartbeatDurably).toHaveBeenCalledWith(expect.objectContaining({
        identifier: 'owner@example.com',
        role: 'vendor',
        vendorId: null,
      }));

      // Error forwarding
      jest.spyOn(vendorPresenceService, 'recordHeartbeatDurably').mockRejectedValue(new Error('Heartbeat error'));
      await vendorController.recordVendorHeartbeat(
        { body: { identifier: 'v-err' }, user: { role: 'vendor', email: 'owner@example.com' } },
        res,
        next
      );
      expect(next).toHaveBeenCalled();
    });
  });

  describe('getSubscriptionPricing', () => {
    test('returns pricing config on success', () => {
      const res = mockRes();
      vendorController.getSubscriptionPricing({}, res);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.any(Object),
        })
      );
    });
  });

  describe('getVendors query filters & limits', () => {
    test('filters vendors by email and search with short words in minorCategories', async () => {
      const mockList = [
        {
          id: 'v-flt-1',
          name: 'Pumps Inc',
          email: 'pumps@example.com',
          majorCategory: 'Industrial Machinery',
          minorCategories: ['pump', 'valves'],
        },
        {
          id: 'v-flt-2',
          name: 'Steel Works',
          email: 'steel@example.com',
          majorCategory: 'Metals',
          minorCategories: ['pipe', 'rod'],
        },
      ];
      jest.spyOn(storeService, 'getVendors').mockReturnValue(mockList);

      // Email filter
      const resEmail = mockRes();
      const next = jest.fn();
      await vendorController.getVendors({ query: { email: 'pumps' } }, resEmail, next);
      expect(resEmail.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-flt-1' })],
        })
      );

      // search <= 3 chars searching minorCategories: 'rod'
      const resQShort = mockRes();
      await vendorController.getVendors({ query: { search: 'rod' } }, resQShort, next);
      expect(resQShort.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-flt-2' })],
        })
      );

      // limit parameter
      const resLimit = mockRes();
      await vendorController.getVendors({ query: { limit: '1' } }, resLimit, next);
      expect(resLimit.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-flt-1' })],
        })
      );
    });
  });

  describe('getVendorById ownership & query branches', () => {
    test('vendor user can look up their own profile matching user.email', async () => {
      const res = mockRes();
      const next = jest.fn();
      const mockVendor = { id: 'v-self-1', email: 'self@vendor.com', name: 'Self Vendor' };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(mockVendor);

      await vendorController.getVendorById(
        {
          params: { id: 'self@vendor.com' },
          user: { role: 'vendor', email: 'self@vendor.com' },
          query: {},
        },
        res,
        next
      );

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ id: 'v-self-1' }),
        })
      );
    });

    test('supports explicit query.buyerId parameter', async () => {
      const res = mockRes();
      const next = jest.fn();
      const mockVendor = { id: 'v-buyer-scoped', email: 'buyer@vendor.com' };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(mockVendor);

      await vendorController.getVendorById(
        {
          params: { id: 'v-buyer-scoped' },
          user: { role: 'admin' },
          query: { buyerId: 'b-org-99' },
        },
        res,
        next
      );

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ id: 'v-buyer-scoped' }),
        })
      );
    });
  });

  describe('createVendor role handling & uniqueness', () => {
    test('category_manager assigns procucev_network source', async () => {
      const res = mockRes();
      const next = jest.fn();
      const newVendor = { id: 'v-cm-1', name: 'CM Vendor', majorCategory: 'Tools', email: 'cm@vendor.com' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      const addVendorSpy = jest.spyOn(storeService, 'addVendorDurably').mockResolvedValue(newVendor);
      jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({ error: null });

      await vendorController.createVendor(
        {
          body: { name: 'CM Vendor', majorCategory: 'Tools', email: 'cm@vendor.com' },
          user: { role: 'category_manager', email: 'cm@procucev.com' },
          query: {},
        },
        res,
        next
      );

      expect(addVendorSpy).toHaveBeenCalledWith(expect.objectContaining({ source: 'procucev_network' }), 'cm@procucev.com', null);
      expect(res.status).toHaveBeenCalledWith(201);
    });

    test('rejects invalid or unauthorized roles with 403', async () => {
      const res = mockRes();
      const next = jest.fn();

      await vendorController.createVendor(
        {
          body: { name: 'Unauthorized', majorCategory: 'Tools' },
          user: { role: 'guest' },
        },
        res,
        next
      );

      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('rejects vendor creation when contact phone already exists with 409', async () => {
      const res = mockRes();
      const next = jest.fn();
      storeService.vendors = [{ id: 'v-exist-phone', phone: '+919876543210' }];

      await vendorController.createVendor(
        {
          body: { name: 'Duplicate Phone', majorCategory: 'Tools', email: 'dup@phone.com', phone: '+919876543210' },
          user: { role: 'admin' },
        },
        res,
        next
      );

      expect(res.status).toHaveBeenCalledWith(409);
    });
  });

  describe('updateSubscription & createSubscriptionPaymentLink branches', () => {
    test('updateSubscription validates plan against VALID_VENDOR_SUBSCRIPTION_PLANS', async () => {
      const res = mockRes();
      const next = jest.fn();
      const vendor = { id: 'v-sub-1', email: 'sub@vendor.com' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);

      // Invalid plan (e.g. 'enterprise')
      await vendorController.updateSubscription(
        {
          params: { id: 'v-sub-1' },
          body: { plan: 'enterprise' },
          user: { role: 'admin' },
        },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(400);

      // Valid plan 'premium'
      const resOk = mockRes();
      jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValue({ ...vendor, subscriptionPlan: 'premium' });
      await vendorController.updateSubscription(
        {
          params: { id: 'v-sub-1' },
          body: { plan: 'premium' },
          user: { role: 'admin' },
        },
        resOk,
        next
      );
      expect(resOk.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ subscriptionPlan: 'premium' }),
        })
      );
    });

    test('createSubscriptionPaymentLink validates email, plan, and duration', async () => {
      const next = jest.fn();

      // Missing vendor
      const res404 = mockRes();
      jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
      await vendorController.createSubscriptionPaymentLink(
        { params: { id: 'v-missing' }, user: { role: 'admin' } },
        res404,
        next
      );
      expect(res404.status).toHaveBeenCalledWith(404);

      // Invalid plan
      const resPlan = mockRes();
      const vendorWithEmail = { id: 'v-ok', email: 'ok@vendor.com', phone: '+919876543210' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(vendorWithEmail);
      await vendorController.createSubscriptionPaymentLink(
        { params: { id: 'v-ok' }, body: { plan: 'invalid_tier' }, user: { role: 'admin' } },
        resPlan,
        next
      );
      expect(resPlan.status).toHaveBeenCalledWith(400);

      // Vendor with no email
      const resNoEmail = mockRes();
      const vendorNoEmail = { id: 'v-no-email', email: '' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(vendorNoEmail);
      await vendorController.createSubscriptionPaymentLink(
        {
          params: { id: 'v-no-email' },
          body: { plan: 'connect', billingDuration: '6_months' },
          user: { role: 'admin' },
        },
        resNoEmail,
        next
      );
      expect(resNoEmail.status).toHaveBeenCalledWith(400);

      // Invalid pricing amount <= 0
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendorWithEmail);
      const { ZOHO_SUBSCRIPTION_PRICING } = require('../src/config/constants');
      ZOHO_SUBSCRIPTION_PRICING.connect = -1;
      const resBadPrice = mockRes();
      await vendorController.createSubscriptionPaymentLink(
        {
          params: { id: 'v-ok' },
          body: { plan: 'connect', billingDuration: '12_months' },
          user: { role: 'admin' },
        },
        resBadPrice,
        next
      );
      delete ZOHO_SUBSCRIPTION_PRICING.connect;
      expect(resBadPrice.status).toHaveBeenCalledWith(400);

      // Successful Zoho payment link creation with duration '6_months'
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendorWithEmail);
      jest.spyOn(zohoPaymentService, 'createPaymentLink').mockResolvedValue({
        paymentUrl: 'https://payment.zoho.com/test',
        zohoPaymentLinkId: 'zpl_123',
        status: 'CREATED',
      });
      jest.spyOn(storeService, 'createPaymentLinkRecordDurably').mockResolvedValue({
        id: 'pl-123',
        paymentUrl: 'https://payment.zoho.com/test',
        status: 'CREATED',
      });

      const resSuccess = mockRes();
      await vendorController.createSubscriptionPaymentLink(
        {
          params: { id: 'v-ok' },
          body: { plan: 'connect', billingDuration: '6_months' },
          user: { role: 'admin' },
        },
        resSuccess,
        next
      );
      expect(resSuccess.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ paymentLinkId: 'pl-123' }),
        })
      );

      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendorWithEmail);
      jest.spyOn(zohoPaymentService, 'createPaymentLink').mockResolvedValueOnce({
        paymentUrl: 'https://payment.zoho.com/untracked',
        zohoPaymentLinkId: 'zpl-untracked',
        status: 'CREATED',
      });
      jest.spyOn(storeService, 'createPaymentLinkRecordDurably').mockRejectedValueOnce(
        Object.assign(new Error('database unavailable'), { statusCode: 503, code: 'PAYMENT_LINK_PERSISTENCE_UNAVAILABLE' })
      );
      const resPersistFail = mockRes();
      await vendorController.createSubscriptionPaymentLink(
        {
          params: { id: 'v-ok' },
          body: { plan: 'connect', billingDuration: '12_months' },
          user: { role: 'admin' },
        },
        resPersistFail,
        next
      );
      expect(resPersistFail.status).toHaveBeenCalledWith(503);

      // Error from Zoho service returns 502
      jest.spyOn(zohoPaymentService, 'createPaymentLink').mockRejectedValue(new Error('Zoho down'));
      const res502 = mockRes();
      await vendorController.createSubscriptionPaymentLink(
        {
          params: { id: 'v-ok' },
          body: { plan: 'connect' },
          user: { role: 'admin' },
        },
        res502,
        next
      );
      expect(res502.status).toHaveBeenCalledWith(502);
    });
  });

  describe('getPaymentLinks and downloadInvoice', () => {
    test('getPaymentLinks handles missing vendor, reconciliation reload, and errors', async () => {
      const next = jest.fn();

      // Missing vendor 404
      const res404 = mockRes();
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      await vendorController.getPaymentLinks({ params: { id: 'v-none' }, user: { role: 'admin' } }, res404, next);
      expect(res404.status).toHaveBeenCalledWith(404);

      // Vendor found and reconciliation reload
      const resOk = mockRes();
      const vendor = { id: 'v-pay-1', email: 'pay@vendor.com' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'getPaymentLinksForVendor').mockResolvedValue([{ id: 'pl-1' }]);
      jest.spyOn(zohoReconciliationService, 'reconcilePendingLinks').mockResolvedValue(1);

      await vendorController.getPaymentLinks({ params: { id: 'v-pay-1' }, user: { role: 'admin' } }, resOk, next);
      expect(resOk.json).toHaveBeenCalledWith({ success: true, data: [{ id: 'pl-1' }] });

      // Error forwarding
      jest.spyOn(storeService, 'getPaymentLinksForVendor').mockRejectedValue(new Error('Fetch links failed'));
      await vendorController.getPaymentLinks({ params: { id: 'v-pay-1' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalled();
    });

    test('downloadInvoice handles 404s, PDF receipt generation, and error forwarding', async () => {
      const next = jest.fn();

      // Missing vendor 404
      const res404 = mockRes();
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      await vendorController.downloadInvoice({ params: { id: 'v-none', linkId: 'l1' }, user: { role: 'admin' } }, res404, next);
      expect(res404.status).toHaveBeenCalledWith(404);

      // Missing payment link or mismatch 404
      const vendor = { id: 'v-inv-1', email: 'inv@vendor.com', name: 'Invoice Vendor' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(null);

      const resLink404 = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-bad' }, user: { role: 'admin' } }, resLink404, next);
      expect(resLink404.status).toHaveBeenCalledWith(404);

      // Successful PDF generation and streaming
      const validLink = { id: 'l-good', payerType: 'vendor', vendorId: 'v-inv-1', planId: 'connect' };
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(validLink);
      jest.spyOn(invoiceService, 'generateReceiptPdf').mockResolvedValue(Buffer.from('PDF_BYTES'));

      const resPdf = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-good' }, user: { role: 'admin' } }, resPdf, next);
      expect(resPdf.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');
      expect(resPdf.send).toHaveBeenCalled();

      // Successful matching via email and via req.user.vendorId
      const emailLink = { id: 'l-email', payerType: 'vendor', vendorId: 'inv@vendor.com', planId: 'connect' };
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(emailLink);
      const resEmailPdf = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-email' }, user: { role: 'admin' } }, resEmailPdf, next);
      expect(resEmailPdf.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');

      const userVendorLink = { id: 'l-user-vend', payerType: 'vendor', vendorId: 'user-vend-id', planId: 'connect' };
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(userVendorLink);
      const resUserVendorPdf = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-user-vend' }, user: { role: 'vendor', email: 'inv@vendor.com', vendorId: 'user-vend-id' } }, resUserVendorPdf, next);
      expect(resUserVendorPdf.setHeader).toHaveBeenCalledWith('Content-Type', 'application/pdf');

      // PayerType mismatch (e.g. buyer link requested under vendor route)
      const buyerLink = { id: 'l-buyer', payerType: 'buyer', vendorId: 'v-inv-1', planId: 'connect' };
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(buyerLink);
      const resBuyerMismatch = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-buyer' }, user: { role: 'admin' } }, resBuyerMismatch, next);
      expect(resBuyerMismatch.status).toHaveBeenCalledWith(404);

      // Error forwarding
      jest.spyOn(storeService, 'getPaymentLinkById').mockRejectedValueOnce(new Error('DB failure'));
      await vendorController.downloadInvoice({ params: { id: 'v-inv-1', linkId: 'l-good' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalled();
    });
  });

  describe('bulkImportVendors branches', () => {
    test('bulkImportVendors handles buyer without account, empty rows, and size overflow', async () => {
      const next = jest.fn();

      // Buyer without account 403
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      const resNoAccount = mockRes();
      await vendorController.bulkImportVendors(
        { user: { role: 'buyer', email: 'noorg@buyer.com' }, body: { vendors: [{ name: 'V' }] } },
        resNoAccount,
        next
      );
      expect(resNoAccount.status).toHaveBeenCalledWith(403);

      // Empty rows 400
      const resEmpty = mockRes();
      await vendorController.bulkImportVendors(
        { user: { role: 'admin' }, body: { vendors: [] } },
        resEmpty,
        next
      );
      expect(resEmpty.status).toHaveBeenCalledWith(400);

      // Exceeding MAX_BULK_IMPORT_ROWS_PER_REQUEST (15) -> 400
      const resOverflow = mockRes();
      const sixteenRows = Array.from({ length: 16 }, (_, i) => ({ name: `Vendor ${i}` }));
      await vendorController.bulkImportVendors(
        { user: { role: 'admin' }, body: { vendors: sixteenRows } },
        resOverflow,
        next
      );
      expect(resOverflow.status).toHaveBeenCalledWith(400);
    });
  });

  describe('generateOnboardingEmailPreview permissions', () => {
    test('rejects unauthenticated user with 401', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.generateOnboardingEmailPreview({ params: { id: 'v-1' }, user: null }, res, next);
      expect(res.status).toHaveBeenCalledWith(401);
    });

    test('rejects unauthorized role (vendor) with 403', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.generateOnboardingEmailPreview(
        { params: { id: 'v-1' }, user: { role: 'vendor' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(403);
    });
  });

  describe('reviseRating validation', () => {
    test('rejects vendor caller with 403', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.reviseRating(
        { params: { id: 'v-1' }, body: {}, user: { role: 'vendor' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('rejects missing score components with 400', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.reviseRating(
        { params: { id: 'v-1' }, body: { qualityScore: 80 }, user: { role: 'buyer' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(400);
    });
  });

  describe('assertVendorOwnership early return and catch blocks boost', () => {
    test('assertVendorOwnership early returns 403 on unauthorized actions', async () => {
      const next = jest.fn();
      const existingVendor = { id: 'v-own-1', email: 'owner@vendor.com', buyerId: 'b-owner-1' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(existingVendor);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(existingVendor);
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'b-different' });

      const unauthorizedBuyer = { role: 'buyer', email: 'unauth@buyer.com' };

      // deleteVendor
      const resDel = mockRes();
      await vendorController.deleteVendor({ params: { id: 'v-own-1' }, user: unauthorizedBuyer }, resDel, next);
      expect(resDel.status).toHaveBeenCalledWith(403);

      // generateOnboardingEmailPreview
      const resEmail = mockRes();
      await vendorController.generateOnboardingEmailPreview({ params: { id: 'v-own-1' }, user: unauthorizedBuyer }, resEmail, next);
      expect(resEmail.status).toHaveBeenCalledWith(403);

      // updateSubscription
      const resSub = mockRes();
      await vendorController.updateSubscription({ params: { id: 'v-own-1' }, body: { plan: 'premium' }, user: unauthorizedBuyer }, resSub, next);
      expect(resSub.status).toHaveBeenCalledWith(403);

      // createSubscriptionPaymentLink
      const resPayLink = mockRes();
      await vendorController.createSubscriptionPaymentLink({ params: { id: 'v-own-1' }, body: { plan: 'connect' }, user: unauthorizedBuyer }, resPayLink, next);
      expect(resPayLink.status).toHaveBeenCalledWith(403);

      // getPaymentLinks
      const resLinks = mockRes();
      await vendorController.getPaymentLinks({ params: { id: 'v-own-1' }, user: unauthorizedBuyer }, resLinks, next);
      expect(resLinks.status).toHaveBeenCalledWith(403);

      // downloadInvoice
      const resInv = mockRes();
      await vendorController.downloadInvoice({ params: { id: 'v-own-1', linkId: 'l-1' }, user: unauthorizedBuyer }, resInv, next);
      expect(resInv.status).toHaveBeenCalledWith(403);

      // updateCategories
      const resCat = mockRes();
      await vendorController.updateCategories({ params: { id: 'v-own-1' }, body: {}, user: unauthorizedBuyer }, resCat, next);
      expect(resCat.status).toHaveBeenCalledWith(403);
    });

    test('updateVendor, deleteVendor, and updateCategories catch blocks forward errors to next', async () => {
      const next = jest.fn();

      // updateVendor error
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockRejectedValueOnce(new Error('Update DB crash'));
      await vendorController.updateVendor({ params: { id: 'v-crash' }, body: {}, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // deleteVendor error
      jest.spyOn(storeService, 'getVendorById').mockImplementationOnce(() => {
        throw new Error('Delete crash');
      });
      await vendorController.deleteVendor({ params: { id: 'v-crash' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // updateCategories error
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockRejectedValueOnce(new Error('Taxonomy crash'));
      await vendorController.updateCategories({ params: { id: 'v-crash' }, body: {}, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });

    test('getSubscriptionPricing 500 error catch block', () => {
      const errRes = {
        json: jest.fn().mockImplementationOnce(() => {
          throw new Error('JSON serialisation fail');
        }).mockReturnValue({}),
        status: jest.fn().mockReturnThis(),
      };
      vendorController.getSubscriptionPricing({}, errRes);
      expect(errRes.status).toHaveBeenCalledWith(500);
    });

    test('bulkImportVendors with valid buyer account sets buyer attribution', async () => {
      const next = jest.fn();
      const res = mockRes();
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'b-authed-org',
        organizationName: 'Authed Corp',
      });
      const resVendor = { id: 'v-bulk-1', name: 'Bulk 1' };
      jest.spyOn(storeService, 'bulkAddVendors').mockResolvedValue({
        results: [
          { rowNumber: 1, vendor: { ...resVendor, id: 'v-bulk-skipped', onboardingEmailStatus: 'skipped' }, onboardingEmailStatus: 'skipped', hasIssues: false },
          { rowNumber: 2, vendor: { ...resVendor, id: 'v-bulk-failed', onboardingEmailStatus: 'failed' }, onboardingEmailStatus: 'failed', hasIssues: false },
        ],
        importedCount: 2,
        duplicateCount: 0,
        missingEmailCount: 0,
      });
      jest.spyOn(domainQueries, 'createBulkImportSessionInDB').mockResolvedValue({ id: 'sess-100' });
      jest.spyOn(domainQueries, 'incrementBulkImportSessionInDB').mockResolvedValue(true);

      await vendorController.bulkImportVendors(
        {
          user: { role: 'buyer', email: 'buyer@authed.com' },
          body: { vendors: [
            { name: 'Bulk Vendor', email: 'bulk1@vendor.com', majorCategory: 'Tools' },
            { name: 'Bulk Vendor Two', email: 'bulk2@vendor.com', majorCategory: 'Tools' },
          ] },
        },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            sessionId: expect.any(String),
            onboardingFailed: 1,
            onboardingSkipped: 1,
          }),
        })
      );
      // The import is attributed to the signed-in user, not to a built-in mailbox.
      expect(storeService.bulkAddVendors).toHaveBeenCalledWith(expect.any(Array), 'buyer@authed.com');
    });

    test('isHydratedFromDB surfaces persisted source in getVendors and getVendorById', async () => {
      const next = jest.fn();
      storeService.isHydratedFromDB = true;

      // getVendors with page
      jest.spyOn(storeService, 'getVendors').mockReturnValue([{ id: 'v-p1', name: 'V1' }]);
      const resPage = mockRes();
      await vendorController.getVendors({ query: { page: '1', pageSize: '10' } }, resPage, next);
      expect(resPage.json).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'persisted' })
      );

      // getVendors without page
      const resAll = mockRes();
      await vendorController.getVendors({ query: {} }, resAll, next);
      expect(resAll.json).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'persisted' })
      );

      // getVendorById
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({ id: 'v-p1', name: 'V1' });
      const resById = mockRes();
      await vendorController.getVendorById({ params: { id: 'v-p1' }, user: { role: 'admin' }, query: {} }, resById, next);
      expect(resById.json).toHaveBeenCalledWith(
        expect.objectContaining({ source: 'persisted' })
      );

      storeService.isHydratedFromDB = false;
    });

    test('getVendors fails closed and logs when the persisted vendor page query throws', async () => {
      const next = jest.fn();
      const res = mockRes();
      const pool = require('../src/db/pool');
      const { logger } = require('../src/services/loggerService');
      const logError = jest.spyOn(logger, 'error').mockImplementation(() => {});
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService.vendors = [
        { id: 'v-b1', name: 'Alpha Fasteners', email: 'alpha@fast.com', majorCategory: 'Industrial', buyerId: 'b-99' },
        { id: 'v-b2', name: 'Beta Tools', email: 'beta@tools.com', majorCategory: 'Tools', buyerId: 'b-other' },
      ];
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValue(new Error('D1 DB is overloaded'));

      await vendorController.getVendors(
        { query: { page: '1', pageSize: '10', buyerId: 'buyer@example.com', search: 'alpha' } },
        res,
        next
      );

      expect(res.status).toHaveBeenCalledWith(503);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
          code: 'PERSISTENCE_UNAVAILABLE',
          retryable: true,
        })
      );
      expect(res.json).not.toHaveBeenCalledWith(expect.objectContaining({ source: 'in_memory_fallback' }));
      expect(logError).toHaveBeenCalledWith(
        'Persisted vendor directory page query failed',
        expect.objectContaining({ operation: 'vendor-directory-page-read', hasBuyerScope: true }),
        'VENDOR_CONTROLLER'
      );
      expect(logError.mock.calls[0][1]).not.toHaveProperty('buyerId');
      expect(next).not.toHaveBeenCalled();
    });

    test('recordVendorHeartbeat rejects vendor sessions without an email identity', async () => {
      const next = jest.fn();
      const res = mockRes();
      const recordHeartbeat = jest.spyOn(vendorPresenceService, 'recordHeartbeat').mockReturnValue({ recorded: true });

      await vendorController.recordVendorHeartbeat(
        { body: {}, user: { role: 'vendor', sub: 'usr-sub-only' } },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(400);
      expect(recordHeartbeat).not.toHaveBeenCalled();
    });

    test('covers updateVendor, updateSubscription, and catch branches in vendorController', async () => {
      const next = jest.fn();

      // updateVendor 404
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
      const resUp404 = mockRes();
      await vendorController.updateVendor({ params: { id: 'missing-v' }, body: {} }, resUp404, next);
      expect(resUp404.status).toHaveBeenCalledWith(404);

      // generateOnboardingEmailPreview catch
      jest.spyOn(storeService, 'getVendorById').mockImplementation(() => {
        throw new Error('Onboarding email error');
      });
      await vendorController.generateOnboardingEmailPreview(
        { params: { id: 'v1' }, user: { role: 'admin' } },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // updateSubscription 404
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      const resSub404 = mockRes();
      await vendorController.updateSubscription(
        { params: { id: 'missing-v' }, user: { role: 'admin' }, body: { plan: 'premium' } },
        resSub404,
        next
      );
      expect(resSub404.status).toHaveBeenCalledWith(404);

      // updateSubscription catch
      jest.spyOn(storeService, 'getVendorById').mockImplementation(() => {
        throw new Error('Sub update error');
      });
      await vendorController.updateSubscription(
        { params: { id: 'v1' }, user: { role: 'admin' }, body: {} },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // downloadInvoice catch
      jest.spyOn(storeService, 'getVendorById').mockImplementation(() => {
        throw new Error('Download invoice error');
      });
      await vendorController.downloadInvoice({ params: { id: 'v1', linkId: 'l1' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // updateCategories 404
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
      const resCat404 = mockRes();
      await vendorController.updateCategories({ params: { id: 'missing-v' }, body: {} }, resCat404, next);
      expect(resCat404.status).toHaveBeenCalledWith(404);

      // bulkImportVendors with existing sessionId
      const existingSessionId = '00000000-0000-4000-8000-000000000005';
      jest.spyOn(domainQueries, 'getBulkImportSessionFromDB').mockResolvedValue({ id: existingSessionId });
      jest.spyOn(domainQueries, 'incrementBulkImportSessionInDB').mockResolvedValue(true);
      jest.spyOn(storeService, 'bulkAddVendors').mockResolvedValue({
        results: [{ rowNumber: 1, vendor: { id: 'v1' }, hasIssues: false }],
        importedCount: 1,
        duplicateCount: 0,
        missingEmailCount: 0,
      });
      const resSess = mockRes();
      await vendorController.bulkImportVendors(
        {
          user: { role: 'admin' },
          body: { sessionId: existingSessionId, vendors: [{ name: 'V', email: 'v@v.com', majorCategory: 'Tools' }] },
        },
        resSess,
        next
      );
      expect(resSess.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, data: expect.objectContaining({ sessionId: existingSessionId }) })
      );

      // Branch coverage for id === 'me' in updateSubscription, createSubscriptionPaymentLink, getPaymentLinks, downloadInvoice
      const meVendor = { id: 'v-me', email: 'me@vendor.com', phone: '+919988776655' };
      jest.spyOn(storeService, 'getVendorById').mockImplementation((queryId) => {
        if (queryId === 'me@vendor.com') return meVendor;
        return null;
      });
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
      jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValue({ ...meVendor, subscriptionPlan: 'premium' });
      jest.spyOn(storeService, 'getPaymentLinksForVendor').mockResolvedValue([]);
      jest.spyOn(storeService, 'getPaymentLinkById').mockResolvedValue(null);

      const resSubMe = mockRes();
      await vendorController.updateSubscription(
        { params: { id: 'me' }, body: { plan: 'premium' }, user: { email: 'me@vendor.com', role: 'vendor' } },
        resSubMe,
        next
      );
      expect(resSubMe.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

      const resPayMe = mockRes();
      await vendorController.createSubscriptionPaymentLink(
        { params: { id: 'me' }, body: { plan: 'connect' }, user: { email: 'me@vendor.com', role: 'vendor' } },
        resPayMe,
        next
      );
      // Zoho payment link created or attempted
      expect(resPayMe.json).toHaveBeenCalled();

      const resLinksMe = mockRes();
      await vendorController.getPaymentLinks(
        { params: { id: 'me' }, user: { email: 'me@vendor.com', role: 'vendor' } },
        resLinksMe,
        next
      );
      expect(resLinksMe.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

      const resInvMe = mockRes();
      await vendorController.downloadInvoice(
        { params: { id: 'me', linkId: 'missing-link' }, user: { email: 'me@vendor.com', role: 'vendor' } },
        resInvMe,
        next
      );
      expect(resInvMe.status).toHaveBeenCalledWith(404);

      // Bulk delete vendor when deleteVendorDurably returns false
      const nonDeletable = { id: 'v-nodelete', email: 'admin@qua.com' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(nonDeletable);
      jest.spyOn(storeService, 'deleteVendorDurably').mockResolvedValue(false);
      const resBulkDel = mockRes();
      await vendorController.bulkDeleteVendors(
        { body: { vendorIds: ['v-nodelete'] }, user: { role: 'admin', email: 'admin@qua.com' } },
        resBulkDel,
        next
      );
      expect(resBulkDel.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, skippedIds: ['v-nodelete'] })
      );

      // Public vendor with 11+ digits un-prefixed phone to exercise maskPhoneNumber slice branch
      const phoneVendor = {
        id: 'v-phone-long',
        name: 'Phone Vendor',
        email: 'phone@vendor.com',
        phone: '123456789012',
      };
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(phoneVendor);
      const resPubPhone = mockRes();
      await vendorController.getPublicVendorById(
        { params: { id: 'v-phone-long' } },
        resPubPhone,
        next
      );
      expect(resPubPhone.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, data: expect.objectContaining({ phone: expect.any(String) }) })
      );

      // Public vendor when sanitizePublicVendor returns null
      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue('invalid-vendor-object');
      const resPubInvalid = mockRes();
      await vendorController.getPublicVendorById(
        { params: { id: 'v-invalid' } },
        resPubInvalid,
        next
      );
      expect(resPubInvalid.status).toHaveBeenCalledWith(404);
    });

    test('deleteVendor and bulkDeleteVendors allow buyers to delete their uploaded vendors permanently', async () => {
      const next = jest.fn();
      const buyerUser = { role: 'buyer', email: 'procurement@acme.com', sub: 'buyer-sub-1' };
      const timestampVendor = {
        id: 'v-1792579884052-6ip0',
        name: 'Internal Rigor Supplies',
        email: 'rigor@internal.com',
        buyerEmail: 'procurement@acme.com',
        addedByBuyerCompany: 'Acme Corp',
        source: 'buyer_manual',
      };

      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        id: 'acc-buyer-1',
        organizationName: 'Acme Corp',
      });
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(timestampVendor);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(timestampVendor);
      const deleteDurablySpy = jest.spyOn(storeService, 'deleteVendorDurably').mockResolvedValue(true);

      // Single delete
      const resDelete = mockRes();
      await vendorController.deleteVendor(
        { params: { id: 'v-1792579884052-6ip0' }, user: buyerUser },
        resDelete,
        next
      );
      expect(resDelete.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, message: expect.stringContaining('deleted successfully') })
      );
      expect(deleteDurablySpy).toHaveBeenCalledWith('v-1792579884052-6ip0', 'procurement@acme.com');

      // Deletion when vendor is not in memory or DB must fail closed with 404 (G-86 / ownership safety)
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      deleteDurablySpy.mockClear();
      const resCleanup = mockRes();
      await vendorController.deleteVendor(
        { params: { id: 'v-1792579884052-6ip0' }, user: buyerUser },
        resCleanup,
        next
      );
      expect(resCleanup.status).toHaveBeenCalledWith(404);
      expect(resCleanup.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: false })
      );
      expect(deleteDurablySpy).not.toHaveBeenCalled();

      // Bulk delete skips missing vendors and deletes owned vendors
      const resBulkSkipped = mockRes();
      await vendorController.bulkDeleteVendors(
        { body: { vendorIds: ['v-1792579884052-6ip0'] }, user: buyerUser },
        resBulkSkipped,
        next
      );
      expect(resBulkSkipped.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, deletedCount: 0, skippedIds: ['v-1792579884052-6ip0'] })
      );

      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(timestampVendor);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(timestampVendor);
      const resBulk = mockRes();
      await vendorController.bulkDeleteVendors(
        { body: { vendorIds: ['v-1792579884052-6ip0'] }, user: buyerUser },
        resBulk,
        next
      );
      expect(resBulk.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, deletedCount: 1, deletedIds: ['v-1792579884052-6ip0'] })
      );
    });
  });

  describe('vendor self-service, buyer locked fields and bulk import role gating', () => {
    test('vendor role updates only self-editable fields', async () => {
      const res = mockRes();
      const next = jest.fn();
      const vendorUser = { role: 'vendor', email: 'vendor@edit.test', id: 'v-vendor-edit-1' };
      const existingVendor = { id: 'v-vendor-edit-1', email: 'vendor@edit.test', name: 'Original Name' };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(existingVendor);
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => ({ ...existingVendor, ...updates }));

      await vendorController.updateVendor(
        {
          params: { id: 'v-vendor-edit-1' },
          user: vendorUser,
          body: {
            name: 'Updated Name',
            rating: 5.0,
            city: 'Mumbai',
          },
        },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ name: 'Updated Name', city: 'Mumbai' }),
        })
      );
    });

    test('buyer role drops locked statutory fields on updateVendor', async () => {
      const res = mockRes();
      const next = jest.fn();
      const buyerUser = { role: 'buyer', email: 'buyer@lock.test', id: 'b-1', orgName: 'Buyer Org' };
      const existingVendor = { id: 'v-buyer-lock-1', email: 'vendor@lock.test', addedByBuyerCompany: 'Buyer Org', majorCategory: 'IT', minorCategories: ['Hardware'] };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'ba-lock', organizationName: 'Buyer Org' });
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(existingVendor);
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => ({ ...existingVendor, ...updates }));

      await vendorController.updateVendor(
        {
          params: { id: 'v-buyer-lock-1' },
          user: buyerUser,
          body: {
            pan: 'LOCKEDPAN1',
            gstin: 'LOCKEDGST1',
            name: 'Allowed Name Change',
            majorCategory: 'IT',
            minorCategories: ['Hardware'],
          },
        },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ name: 'Allowed Name Change' }),
        })
      );
    });

    test('validates and normalizes PAN fields and formats masked phone numbers across prefixes', async () => {
      const vendorUser = { role: 'vendor', email: 'vendor@pan.test', id: 'v-pan-1' };
      const vendorRecord = { id: 'v-pan-1', email: 'vendor@pan.test', majorCategory: 'IT', minorCategories: ['Hardware'] };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendorRecord);
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => ({ ...vendorRecord, ...updates }));

      // 1. Valid PAN
      const res1 = mockRes();
      await vendorController.updateVendor({ params: { id: 'v-pan-1' }, user: vendorUser, body: { pan: 'aamcp4349l' } }, res1, jest.fn());
      expect(res1.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

      // 2. Dummy PAN
      const res2 = mockRes();
      await vendorController.updateVendor({ params: { id: 'v-pan-1' }, user: vendorUser, body: { pan: 'AAAAA0000A' } }, res2, jest.fn());
      expect(res2.status).toHaveBeenCalledWith(400);

      // 3. Invalid PAN regex
      const res3 = mockRes();
      await vendorController.updateVendor({ params: { id: 'v-pan-1' }, user: vendorUser, body: { pan: 'INVALID123' } }, res3, jest.fn());
      expect(res3.status).toHaveBeenCalledWith(400);

      // 4. Blank PAN string (deleted)
      const res4 = mockRes();
      await vendorController.updateVendor({ params: { id: 'v-pan-1' }, user: vendorUser, body: { pan: '   ' } }, res4, jest.fn());
      expect(res4.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

      // 5. Masked phone with + international prefix and digits > 10
      const sanitized1 = vendorController.sanitizePublicVendor({ ...vendorRecord, phone: '+14155552671' });
      expect(sanitized1.phone).toContain('+ ');
      const sanitized2 = vendorController.sanitizePublicVendor({ ...vendorRecord, phone: '+919876543210' });
      expect(sanitized2.phone).toContain('+91 ');
      const sanitized3 = vendorController.sanitizePublicVendor({ ...vendorRecord, phone: '080123456789' });
      expect(sanitized3.phone).toBeDefined();
    });

    test('bulkImportVendors rejects unauthorized role with 403', async () => {
      const res = mockRes();
      const next = jest.fn();
      await vendorController.bulkImportVendors(
        { user: { role: 'vendor', email: 'v@bad.test' }, body: {} },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(403);
    });

    test('createVendor maps body.gstNumber to gstin and gst', async () => {
      const res = mockRes();
      const next = jest.fn();
      const adminUser = { role: 'admin', email: 'admin@gst.test', id: 'adm-1' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
      jest.spyOn(storeService, 'addVendorDurably').mockImplementation(async (data) => ({
        id: 'v-gst-created',
        ...data,
      }));

      await vendorController.createVendor(
        {
          user: adminUser,
          body: {
            name: 'GST Test Company',
            gstNumber: '29ABCDE1234F1Z5',
            email: 'gsttest@vendor.com',
            majorCategory: 'Civil',
            minorCategories: ['Cement'],
          },
        },
        res,
        next
      );
      expect(res.status).toHaveBeenCalledWith(201);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({
            gstin: '29ABCDE1234F1Z5',
            gst: '29ABCDE1234F1Z5',
          }),
        })
      );
    });

    test('createVendor configures CM/direct onboarding for admin without buyerId and preserves buyer scoping when buyerId is provided', async () => {
      const adminUser = { role: 'admin', email: 'admin-cm@procucev.test', id: 'adm-cm-1' };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
      const addSpy = jest.spyOn(storeService, 'addVendorDurably').mockImplementation(async (data) => ({
        id: 'v-adm-direct',
        ...data,
      }));
      const provSpy = jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({ status: 'sent', error: null });

      const resNoBuyer = mockRes();
      await vendorController.createVendor(
        {
          user: adminUser,
          query: {},
          body: { name: 'Admin Direct Supplier', email: 'adm-direct@sup.test', majorCategory: 'IT' },
        },
        resNoBuyer,
        jest.fn()
      );
      expect(resNoBuyer.status).toHaveBeenCalledWith(201);
      expect(addSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'procucev_network',
          createdByRole: 'admin',
          isCmCreated: true,
        }),
        adminUser.email,
        null
      );
      expect(provSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'v-adm-direct' }),
        adminUser.email,
        { isCmCreated: true, mailboxChannel: 'direct' }
      );

      addSpy.mockClear();
      provSpy.mockClear();
      const resWithBuyer = mockRes();
      await vendorController.createVendor(
        {
          user: adminUser,
          query: { buyerId: 'buyer-org-99' },
          body: { name: 'Admin Buyer Scoped Supplier', email: 'adm-scoped@sup.test', majorCategory: 'IT' },
        },
        resWithBuyer,
        jest.fn()
      );
      expect(resWithBuyer.status).toHaveBeenCalledWith(201);
      expect(addSpy).toHaveBeenCalledWith(
        expect.not.objectContaining({ isCmCreated: true }),
        adminUser.email,
        'buyer-org-99'
      );
      expect(provSpy).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'v-adm-direct' }),
        adminUser.email,
        undefined
      );
    });

    test('updateVendor updates isActive status when called by buyer role', async () => {
      const res = mockRes();
      const next = jest.fn();
      const buyerUser = { role: 'buyer', email: 'buyer@status.test', id: 'b-status-1', orgName: 'Status Org' };
      const existingVendor = {
        id: 'v-status-toggle',
        email: 'status@toggle.test',
        addedByBuyerCompany: 'Status Org',
        isActive: true,
        majorCategory: 'Civil',
        minorCategories: ['Cement'],
      };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'ba-status', organizationName: 'Status Org' });
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(existingVendor);
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => ({
        ...existingVendor,
        ...updates,
      }));

      await vendorController.updateVendor(
        {
          params: { id: 'v-status-toggle' },
          user: buyerUser,
          body: {
            isActive: false,
            majorCategory: 'Civil',
            minorCategories: ['Cement'],
          },
        },
        res,
        next
      );
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          data: expect.objectContaining({ isActive: false }),
        })
      );
    });

    describe('checkVendorOwnershipWithContext branch coverage', () => {
      const ctx = {
        scopeSet: new Set(['buyer-scope-1']),
        sId: 'buyer-sid-1',
        uEmail: 'buyer.uemail@test.com',
        orgName: 'acme corp',
      };

      test('returns false when vendor is falsy', () => {
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, null, ctx)).toBe(false);
      });

      test('returns true when sId matches vendor.buyerId or vendor.buyerAccountId', () => {
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { buyerId: 'buyer-sid-1' }, ctx)).toBe(true);
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { buyerAccountId: 'buyer-sid-1' }, ctx)).toBe(true);
      });

      test('returns true when uEmail matches vendor.buyerEmail', () => {
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { buyerEmail: 'buyer.uemail@test.com' }, ctx)).toBe(true);
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { buyerAccountId: 'buyer-sid-1' }, ctx)).toBe(true);
      });

      test('returns true when vendor.buyerId is in scopeSet', () => {
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { buyerId: 'buyer-scope-1' }, ctx)).toBe(true);
      });

      test('returns true when vendor.addedByBuyerCompany matches orgName', () => {
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'buyer' }, { addedByBuyerCompany: 'ACME CORP' }, ctx)).toBe(true);
      });

      test('returns false for bare synthetic vendor ID strings without an owning vendor record (G-03)', () => {
        const buyerUser = { role: 'buyer' };
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'v-hist-123', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'v-buyer-456', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'vm-789', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'v-ingest-321', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'v-bulk-654', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, 'unsupported-999', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext(buyerUser, '', ctx)).toBe(false);
        expect(vendorController.checkVendorOwnershipWithContext({ role: 'vendor' }, 'v-buyer-456', ctx)).toBe(false);
      });
    });

    describe('buildBuyerOwnershipContext: ownership across multiple buyer_accounts rows for one email', () => {
      // A buyer can end up with more than one buyer_accounts row sharing the
      // same corporate_email (re-registration, org re-provisioning), and
      // is_active is a single pointer rather than a per-user flag, so
      // getBuyerAccountByEmail resolves only the current active/most-recently
      // touched row. A vendor imported while an *older* row of this buyer's
      // own was active still carries that older row's id as buyerId, and the
      // buyer must still be able to edit it after the active row changes.
      const buyerUser = { role: 'buyer', email: 'multi@buyer.test', sub: 'buyer-sub-multi' };

      test('updateVendor saves category changes for a vendor whose buyerId belongs to a now-inactive row sharing this buyer\'s email', async () => {
        const olderRow = { id: 'buyer-row-older', corporateEmail: 'multi@buyer.test' };
        const activeRow = { id: 'buyer-row-active', corporateEmail: 'multi@buyer.test' };
        const vendor = {
          id: 'v-hist-123-older',
          email: 'vendor@supplier.test',
          source: 'historical_purchase_dump',
          buyerId: olderRow.id,
          buyerAccountId: olderRow.id,
          majorCategory: 'Engineering Spares - Electrical',
          minorCategories: ['Cables'],
        };

        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(activeRow);
        jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([activeRow, olderRow]);
        jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValue({ ...vendor, minorCategories: ['Cables', 'Pumps'] });

        const res = mockRes();
        const next = jest.fn();
        await vendorController.updateVendor(
          { params: { id: vendor.id }, user: buyerUser, body: { minorCategories: ['Cables', 'Pumps'] } },
          res,
          next
        );

        expect(res.status).not.toHaveBeenCalledWith(403);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({ success: true, data: expect.objectContaining({ minorCategories: ['Cables', 'Pumps'] }) })
        );
      });

      test('still denies a vendor genuinely owned by a different buyer email entirely', async () => {
        const vendor = {
          id: 'v-hist-999-foreign',
          email: 'vendor2@supplier.test',
          source: 'historical_purchase_dump',
          buyerId: 'buyer-row-foreign',
          buyerAccountId: 'buyer-row-foreign',
          buyerEmail: 'other-buyer@elsewhere.test',
        };

        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'buyer-row-active', corporateEmail: 'multi@buyer.test' });
        jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([{ id: 'buyer-row-active', corporateEmail: 'multi@buyer.test' }]);

        const res = mockRes();
        const next = jest.fn();
        await vendorController.updateVendor(
          { params: { id: vendor.id }, user: buyerUser, body: { minorCategories: ['Cables'] } },
          res,
          next
        );

        expect(res.status).toHaveBeenCalledWith(403);
      });

      test('fails closed (403, not a crash) when getBuyerAccountsByEmailFromDB rejects', async () => {
        const olderRow = { id: 'buyer-row-older', corporateEmail: 'multi@buyer.test' };
        const vendor = {
          id: 'v-hist-321-err',
          email: 'vendor3@supplier.test',
          source: 'historical_purchase_dump',
          buyerId: olderRow.id,
          buyerAccountId: olderRow.id,
        };

        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({ id: 'buyer-row-active', corporateEmail: 'multi@buyer.test' });
        jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockRejectedValue(new Error('DB unavailable'));

        const res = mockRes();
        const next = jest.fn();
        await vendorController.updateVendor(
          { params: { id: vendor.id }, user: buyerUser, body: { minorCategories: ['Cables'] } },
          res,
          next
        );

        // The multi-account widening is best-effort: when it fails, ownership
        // falls back to the single currently-active row (pre-fix behavior) and
        // denies rather than throwing or silently granting access.
        expect(res.status).toHaveBeenCalledWith(403);
      });
    });

    describe('empanelFallbackVendorForEvaluation branch coverage', () => {
      const buyerUser = { role: 'buyer', email: 'owner@buyer.test', sub: 'buyer-sub-1' };
      const buyerAccount = { id: 'ba-owner', organizationName: 'Owner Corp' };

      test('returns null when requireEmail is true and email is missing', async () => {
        const result = await vendorController.empanelFallbackVendorForEvaluation({
          candidate: { name: 'Nameless' },
          buyerAccount,
          resolvedOrgId: 'org-1',
          user: buyerUser,
          buyerCompany: 'Owner Corp',
          requireEmail: true,
        });
        expect(result).toBeNull();
      });

      test('returns existing vendor if caller owns it in storeService', async () => {
        const ownedVendor = {
          id: 'v-owned-exist',
          email: 'existing.owned@vendor.test',
          buyerId: 'ba-owner',
        };
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(ownedVendor);

        const result = await vendorController.empanelFallbackVendorForEvaluation({
          candidate: { email: 'existing.owned@vendor.test', name: 'Existing Owned' },
          buyerAccount,
          resolvedOrgId: 'org-1',
          user: buyerUser,
          buyerCompany: 'Owner Corp',
          requireEmail: true,
        });
        expect(result).toEqual(ownedVendor);
      });

      test('returns null if existing vendor is owned by another buyer', async () => {
        const foreignVendor = {
          id: 'v-foreign-exist',
          email: 'foreign.exist@vendor.test',
          buyerId: 'other-buyer-999',
        };
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(foreignVendor);

        const result = await vendorController.empanelFallbackVendorForEvaluation({
          candidate: { email: 'foreign.exist@vendor.test', name: 'Foreign Exist' },
          buyerAccount,
          resolvedOrgId: 'org-1',
          user: buyerUser,
          buyerCompany: 'Owner Corp',
          requireEmail: true,
        });
        expect(result).toBeNull();
      });

      test('defaults category to empty string when category is missing', async () => {
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
        jest.spyOn(storeService, 'empanelIngestedVendor').mockImplementation(async (vendorData) => vendorData);

        const result = await vendorController.empanelFallbackVendorForEvaluation({
          candidate: { email: 'unassigned@vendor.test', name: 'Unassigned Category Co' },
          buyerAccount,
          resolvedOrgId: 'org-1',
          user: buyerUser,
          buyerCompany: 'Owner Corp',
          requireEmail: false,
          allowUnassignedCategory: true,
        });
        expect(result.majorCategory).toBe('');
      });
    });

    describe('resolveFallbackVendorRecord branch coverage', () => {
      const vendorIngestionQueries = require('../src/db/vendorIngestionQueries');
      const buyerUser = { role: 'buyer', email: 'owner@buyer.test', sub: 'buyer-sub-1' };
      const buyerAccount = { id: 'ba-owner', organizationId: 'org-owner', organizationName: 'Owner Corp' };
      const buyerScope = ['ba-owner', 'org-owner'];

      test('returns foreign vendor when caller owns it via foreignCheck', async () => {
        const ownedForeign = {
          id: 'v-foreign-caller-owned',
          email: 'foreign.caller@test.com',
          buyerId: 'ba-owner',
        };
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback')
          .mockResolvedValueOnce(null) // id lookup
          .mockResolvedValueOnce(null) // email lookup in buyerScope
          .mockResolvedValueOnce(ownedForeign); // 'all' scope lookup

        const result = await vendorController.resolveFallbackVendorRecord({
          id: 'v-foreign-caller-owned',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: { vendorEmail: 'foreign.caller@test.com' },
          requireEmail: true,
        });
        expect(result.vendor).toEqual(ownedForeign);
        expect(result.promoted).toBe(false);
      });

      test('returns null vendor when foreignCheck belongs to another buyer', async () => {
        const foreignRecord = {
          id: 'v-foreign-other',
          email: 'foreign.other@test.com',
          buyerId: 'completely-different-buyer',
        };
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback')
          .mockResolvedValueOnce(null) // id lookup
          .mockResolvedValueOnce(null) // email lookup in buyerScope
          .mockResolvedValueOnce(foreignRecord); // 'all' scope lookup

        const result = await vendorController.resolveFallbackVendorRecord({
          id: 'v-foreign-other',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: { vendorEmail: 'foreign.other@test.com' },
          requireEmail: true,
        });
        expect(result.vendor).toBeNull();
      });

      test('covers candidateOrgIds loop catching errors and finding record on second candidate', async () => {
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
        jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord')
          .mockRejectedValueOnce(new Error('Network error on candidate 1'))
          .mockResolvedValueOnce({
            id: 'vmr-loop-test',
            email: 'loop.vendor@test.com',
            companyName: 'Loop Vendor Ltd',
            majorCategory: 'Civil',
            minorCategories: ['Cement'],
          });
        jest.spyOn(storeService, 'empanelIngestedVendor').mockResolvedValue({
          id: 'v-loop-promoted',
          name: 'Loop Vendor Ltd',
          email: 'loop.vendor@test.com',
          majorCategory: 'Civil',
        });

        const result = await vendorController.resolveFallbackVendorRecord({
          id: 'v-master-vmr-loop-test',
          user: buyerUser,
          buyerAccount,
          buyerScope: ['candidate-org-1', 'candidate-org-2'],
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: {},
          requireEmail: true,
        });
        expect(result.vendor).toBeDefined();
      });

      test('covers candidateEmail foreignMasterMatch owned by caller', async () => {
        const ownedMasterVendor = {
          id: 'v-master-match-owned',
          email: 'mastermatch@test.com',
          buyerId: 'ba-owner',
        };
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback')
          .mockResolvedValueOnce(null) // first email check
          .mockResolvedValueOnce(null) // master candidateEmail in buyerScope
          .mockResolvedValueOnce(ownedMasterVendor); // foreignMasterMatch in 'all'
        jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord').mockResolvedValueOnce({
          id: 'vmr-match-test',
          email: 'mastermatch@test.com',
          companyName: 'Master Match Co',
        });

        const result = await vendorController.resolveFallbackVendorRecord({
          id: 'v-master-vmr-match-test',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: {},
          requireEmail: true,
        });
        expect(result.vendor).toEqual(ownedMasterVendor);
      });

      test('covers lines 1918-1955: synthetic v-master resolution when master record is absent and email-only identity is supplied', async () => {
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
        jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord').mockResolvedValue(null);
        if (typeof vendorIngestionQueries.findVendorMasterRecordById === 'function') {
          jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecordById').mockResolvedValue(null);
        }
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
        jest.spyOn(storeService, 'empanelIngestedVendor').mockImplementation(async (candidateData) => ({
          id: 'v-synthetic-lines1920-promoted',
          ...candidateData,
        }));

        // Case A: Missing email when requireEmail is true
        const noEmailResult = await vendorController.resolveFallbackVendorRecord({
          id: 'v-master-lines1920-noemail',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: { vendorName: 'Just Name No Email' },
          requireEmail: true,
        });
        expect(noEmailResult.missingEmail).toBe(true);
        expect(noEmailResult.vendor).toBeNull();

        // Case B: Invalid category when allowUnassignedCategory is false
        const invalidCatResult = await vendorController.resolveFallbackVendorRecord({
          id: 'v-master-lines1920-badcat',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: { vendorEmail: 'badcat@vendor.test' }, // No category -> hasCategory: false
          requireEmail: true,
          allowUnassignedCategory: false,
        });
        expect(invalidCatResult.missingCategory).toBe(true);
        expect(invalidCatResult.vendor).toBeNull();

        // Case C: Complete effective candidate payload with all fields populated
        const fullCandidateResult = await vendorController.resolveFallbackVendorRecord({
          id: 'v-master-lines1920-full',
          user: buyerUser,
          buyerAccount,
          buyerScope,
          resolvedOrgId: 'org-owner',
          buyerCompany: 'Owner Corp',
          bodyData: {
            vendorEmail: 'fullcandidate@vendor.test',
            contactPerson: 'Jane Doe',
            phone: '9988776655',
            location: 'Bengaluru',
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560001',
            gstNumber: '29ABCDE1234F1Z5',
            vendorCode: 'VC-FULL-99',
            majorCategory: 'Civil',
            minorCategories: ['Cement'],
            clientMappedCategories: ['Infrastructure'],
          },
          requireEmail: true,
          allowUnassignedCategory: true,
        });
        expect(fullCandidateResult.promoted).toBe(true);
        expect(fullCandidateResult.vendor.email).toBe('fullcandidate@vendor.test');
        expect(fullCandidateResult.vendor.contactPerson).toBe('Jane Doe');
        expect(fullCandidateResult.vendor.pincode).toBe('560001');
      });
    });

    describe('resolveOrPromoteVendorForStatusChange branch coverage', () => {
      const vendorIngestionQueries = require('../src/db/vendorIngestionQueries');
      const buyerUser = { role: 'buyer', email: 'owner@buyer.test', sub: 'buyer-sub-1', orgId: 'org-1' };
      const buyerAccount = { id: 'ba-owner', organizationId: 'org-1', organizationName: 'Owner Corp' };

      test('covers candidateOrgIds loop and global collision in status change', async () => {
        jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord')
          .mockRejectedValueOnce(new Error('Candidate 1 failed'))
          .mockResolvedValueOnce({
            id: 'vmr-status-test',
            email: 'collision@vendor.test',
          });
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback')
          .mockResolvedValueOnce(null) // id lookup in 'all'
          .mockResolvedValueOnce(null) // buyerOwned lookup in buyerScope
          .mockResolvedValueOnce({ id: 'v-global-collided', email: 'collision@vendor.test', buyerId: 'other-buyer' }); // globalCollision

        const result = await vendorController.resolveOrPromoteVendorForStatusChange({
          id: 'v-master-vmr-status-test',
          user: buyerUser,
          isActive: false,
          buyerContext: {
            buyerAccount,
            resolvedOrgId: 'org-1',
            buyerScope: ['org-1', 'ba-owner'],
            scopeSet: new Set(['org-1', 'ba-owner']),
            buyerCompany: 'Owner Corp',
          },
        });
        expect(result.ownershipDenied).toBe(false);
        expect(result.vendor).toBeDefined();
        expect(result.vendor.isActive).toBe(false);
      });

      test('bulkUpdateVendorStatus reactivates multiple vendors concurrently and accurately', async () => {
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(buyerAccount);
        jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(buyerAccount);
        const mockVendors = [
          { id: 'v-bulk-1', name: 'Vendor 1', email: 'v1@test.com', buyerId: 'ba-owner', isActive: false, previousStatus: 'VERIFIED' },
          { id: 'v-bulk-2', name: 'Vendor 2', email: 'v2@test.com', buyerId: 'ba-owner', isActive: false, previousStatus: 'REGISTERED' },
          { id: 'v-bulk-3', name: 'Vendor 3', email: 'v3@test.com', buyerId: 'ba-owner', isActive: false, previousStatus: 'EMPANELLED' },
        ];
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockImplementation(async (id) => {
          return mockVendors.find((v) => v.id === id) || null;
        });
        jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => {
          const match = mockVendors.find((v) => v.id === id);
          return match ? { ...match, ...updates } : null;
        });

        const res = {
          status: jest.fn().mockReturnThis(),
          json: jest.fn().mockReturnThis(),
        };
        await vendorController.bulkUpdateVendorStatus(
          {
            user: buyerUser,
            body: { vendorIds: ['v-bulk-1', 'v-bulk-2', 'v-bulk-3'], isActive: true },
          },
          res,
          jest.fn()
        );

        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
          success: true,
          isActive: true,
          updatedCount: 3,
          data: expect.arrayContaining([
            expect.objectContaining({ id: 'v-bulk-1', isActive: true, status: 'VERIFIED' }),
            expect.objectContaining({ id: 'v-bulk-2', isActive: true, status: 'REGISTERED' }),
            expect.objectContaining({ id: 'v-bulk-3', isActive: true, status: 'EMPANELLED' }),
          ]),
        }));
      });
    });

    describe('createVendor with optional rfqId (RFQ Details Add Vendor + Invite)', () => {
      const constants = require('../src/config/constants');
      const buyerUser = { role: 'buyer', email: 'buyer@org.test', sub: 'buyer-1', orgId: 'org-rfq-1' };
      const buyerAccount = { id: 'ba-rfq-1', organizationId: 'org-rfq-1', organizationName: 'Buyer Org Pvt Ltd' };
      const validBody = {
        name: 'Precision Components Ltd',
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
        contactPerson: 'Asha Rao',
        email: 'asha-rfq-invite@precisioncomp.in',
        phone: '9876509988',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        gstin: '27AABCU9603R1ZM',
        rfqId: 'rfq-m2-1',
      };

      beforeEach(() => {
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(buyerAccount);
        jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(buyerAccount);
      });

      test('normalizeSourcingMode and isDirectVendorAddSupportedRfqMode handle aliases and Mode 0 vs 1/2/3', () => {
        expect(constants.normalizeSourcingMode('0')).toBe('mode_0');
        expect(constants.normalizeSourcingMode('1')).toBe('mode_1');
        expect(constants.normalizeSourcingMode('2')).toBe('mode_2');
        expect(constants.normalizeSourcingMode('3')).toBe('mode_3');
        expect(constants.normalizeSourcingMode('')).toBeNull();
        expect(constants.isDirectVendorAddSupportedRfqMode('mode_0')).toBe(false);
        expect(constants.isDirectVendorAddSupportedRfqMode('0')).toBe(false);
        expect(constants.isDirectVendorAddSupportedRfqMode(null)).toBe(false);
        expect(constants.isDirectVendorAddSupportedRfqMode('mode_1')).toBe(true);
        expect(constants.isDirectVendorAddSupportedRfqMode('mode_2')).toBe(true);
        expect(constants.isDirectVendorAddSupportedRfqMode('mode_3')).toBe(true);
        expect(constants.isDirectVendorAddSupportedRfqMode('2')).toBe(true);
      });

      test('rejects invalid rfqId (400), vendor role with rfqId (403), missing RFQ (404), unauthorized buyer (403), and Mode 0 RFQ (400)', async () => {
        const next = jest.fn();

        // 1. Blank rfqId
        let res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: { ...validBody, rfqId: '   ' } }, res, next);
        expect(res.status).toHaveBeenCalledWith(400);

        // 2. Vendor role supplying rfqId
        res = mockRes();
        await vendorController.createVendor(
          { user: { role: 'vendor', email: 'v@vendor.test' }, body: { ...validBody } },
          res,
          next
        );
        expect(res.status).toHaveBeenCalledWith(403);

        // 3. Missing RFQ -> 404
        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce(null);
        res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: { ...validBody } }, res, next);
        expect(res.status).toHaveBeenCalledWith(404);

        // 4. Unauthorized buyer -> 403
        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce({
          id: 'rfq-other',
          rfqNumber: 'RFQ-OTHER',
          sourcingMode: 'mode_2',
          buyerAccountId: 'ba-different-buyer',
          createdBy: 'other@buyer.test',
        });
        res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: { ...validBody, rfqId: 'rfq-other' } }, res, next);
        expect(res.status).toHaveBeenCalledWith(403);

        // 5. Mode 0 RFQ -> 400
        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce({
          id: 'rfq-m0',
          rfqNumber: 'RFQ-M0',
          sourcingMode: 'mode_0',
          buyerAccountId: buyerAccount.id,
          createdBy: buyerUser.email,
        });
        res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: { ...validBody, rfqId: 'rfq-m0' } }, res, next);
        expect(res.status).toHaveBeenCalledWith(400);
      });

      test('adds new vendor, provisions onboarding credentials, and invites via inviteVendorsToRFQ for Mode 1/2/3', async () => {
        const modeRfq = {
          id: 'rfq-m2-1',
          rfqNumber: 'RFQ-M2-001',
          sourcingMode: 'mode_2',
          buyerAccountId: buyerAccount.id,
          createdBy: buyerUser.email,
          quotes: [],
        };
        const createdVendor = {
          id: 'v-new-101',
          name: validBody.name,
          email: validBody.email,
          majorCategory: validBody.majorCategory,
          buyerId: buyerAccount.id,
        };
        const updatedRFQ = { ...modeRfq, assignedVendors: [{ id: createdVendor.id, name: createdVendor.name }] };

        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(modeRfq);
        jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValue(null);
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
        const addSpy = jest.spyOn(storeService, 'addVendorDurably').mockResolvedValue(createdVendor);
        const onboardSpy = jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({ status: 'sent' });
        const inviteSpy = jest.spyOn(storeService, 'inviteVendorsToRFQ').mockResolvedValue({
          updatedRFQ,
          invitedCount: 1,
          excludedCount: 0,
          excludedVendors: [],
        });

        const res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: { ...validBody } }, res, jest.fn());

        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(addSpy.mock.calls[0][0].rfqId).toBeUndefined();
        expect(onboardSpy).toHaveBeenCalledWith(createdVendor, buyerUser.email, undefined);
        expect(inviteSpy).toHaveBeenCalledWith('rfq-m2-1', ['v-new-101'], buyerUser.email, { actorRole: 'buyer' });
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            success: true,
            onboardingStatus: 'sent',
            rfq: expect.objectContaining({ id: 'rfq-m2-1' }),
            rfqInvite: expect.objectContaining({
              rfqId: 'rfq-m2-1',
              rfqNumber: 'RFQ-M2-001',
              invitedCount: 1,
            }),
          })
        );
      });

      test('resolves existing vendor (email DB fallback, claimed migrated, phone) without duplicate creation and invites via inviteVendorsToRFQ', async () => {
        const modeRfq = {
          id: 'rfq-m3-1',
          rfqNumber: 'RFQ-M3-001',
          sourcingMode: 'mode_3',
          buyerAccountId: buyerAccount.id,
          createdBy: buyerUser.email,
        };
        const existingVendor = {
          id: 'v-existing-202',
          name: validBody.name,
          email: validBody.email,
          phone: validBody.phone,
          buyerId: buyerAccount.id,
        };

        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(modeRfq);
        jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValueOnce(null);
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(null);
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(existingVendor);
        jest.spyOn(storeService, 'isVendorPrivateToDifferentBuyer').mockReturnValue(false);
        const addSpy = jest.spyOn(storeService, 'addVendorDurably');
        const onboardSpy = jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({
          status: 'account_exists',
          error: 'Existing login preserved',
        });
        const inviteSpy = jest.spyOn(storeService, 'inviteVendorsToRFQ').mockResolvedValue({
          updatedRFQ: { ...modeRfq, assignedVendors: [{ id: existingVendor.id }] },
          invitedCount: 1,
          excludedCount: 0,
          excludedVendors: [],
        });

        let res = mockRes();
        await vendorController.createVendor(
          { user: buyerUser, body: { ...validBody, rfqId: 'rfq-m3-1' } },
          res,
          jest.fn()
        );

        expect(addSpy).not.toHaveBeenCalled();
        expect(onboardSpy).toHaveBeenCalledWith(existingVendor, buyerUser.email, undefined);
        expect(inviteSpy).toHaveBeenCalledWith('rfq-m3-1', ['v-existing-202'], buyerUser.email, { actorRole: 'buyer' });
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
          expect.objectContaining({
            success: true,
            existingVendor: true,
            onboardingStatus: 'account_exists',
            data: expect.objectContaining({ onboardingEmailStatus: 'account_exists' }),
            rfqInvite: expect.objectContaining({ invitedCount: 1 }),
          })
        );

        // Claimed migrated vendor also gets invited when rfqId is present
        jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValueOnce({ ...existingVendor, id: 'v-claimed-1' });
        res = mockRes();
        await vendorController.createVendor(
          { user: buyerUser, body: { ...validBody, rfqId: 'rfq-m3-1' } },
          res,
          jest.fn()
        );
        expect(inviteSpy).toHaveBeenLastCalledWith('rfq-m3-1', ['v-claimed-1'], buyerUser.email, { actorRole: 'buyer' });
        expect(res.status).toHaveBeenCalledWith(200);

        // Existing vendor matched by phone when email not found + private to different buyer -> 409
        const origVendors = storeService.vendors;
        storeService.vendors = [{ id: 'v-phone-priv', email: 'other@private.in', contactPhone: validBody.phone, buyerId: 'other-buyer' }];
        try {
          jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValueOnce(null);
          jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
          jest.spyOn(storeService, 'isVendorPrivateToDifferentBuyer').mockReturnValueOnce(true);
          res = mockRes();
          await vendorController.createVendor(
            { user: buyerUser, body: { ...validBody, rfqId: 'rfq-m3-1' } },
            res,
            jest.fn()
          );
          expect(res.status).toHaveBeenCalledWith(409);

          // Same-buyer phone match proceeds cleanly
          jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValueOnce(null);
          jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
          jest.spyOn(storeService, 'isVendorPrivateToDifferentBuyer').mockReturnValueOnce(false);
          res = mockRes();
          await vendorController.createVendor(
            { user: buyerUser, body: { ...validBody, rfqId: 'rfq-m3-1' } },
            res,
            jest.fn()
          );
          expect(inviteSpy).toHaveBeenLastCalledWith('rfq-m3-1', ['v-phone-priv'], buyerUser.email, { actorRole: 'buyer' });
          expect(res.status).toHaveBeenCalledWith(200);
        } finally {
          storeService.vendors = origVendors;
        }
      });

      test('preserves standard Vendor Directory behavior without rfqId (never calls inviteVendorsToRFQ)', async () => {
        const createdVendor = { id: 'v-dir-1', name: validBody.name, email: validBody.email };
        jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValue(null);
        jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null).mockReturnValueOnce(createdVendor);
        jest.spyOn(storeService, 'addVendorDurably').mockResolvedValue(createdVendor);
        jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({ status: 'sent' });
        const inviteSpy = jest.spyOn(storeService, 'inviteVendorsToRFQ');

        const { rfqId: _omitted, ...dirBody } = validBody;
        const res = mockRes();
        await vendorController.createVendor({ user: buyerUser, body: dirBody }, res, jest.fn());

        expect(inviteSpy).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json.mock.calls[0][0].rfqInvite).toBeUndefined();
      });
    });

    describe('vendor 10-category selection limit (excluding buyer-mapped categories)', () => {
      const elevenCategories = Array.from({ length: 11 }, (_, i) => `Category ${i + 1}`);
      const tenCategories = elevenCategories.slice(0, 10);

      test('rejects vendor createVendor, updateVendor, and updateCategories with >10 non-buyer-mapped categories', async () => {
        const next = jest.fn();
        const vendorUser = { role: 'vendor', id: 'v-cap-1', email: 'cap@vendor.com' };
        const existingVendor = {
          id: 'v-cap-1',
          email: 'cap@vendor.com',
          majorCategory: 'Electrical',
          clientMappedCategories: ['Buyer Cat A'],
        };

        // createVendor with 11 categories as vendor -> 400
        const resCreate = mockRes();
        await vendorController.createVendor(
          {
            user: vendorUser,
            body: {
              name: 'Cap Vendor',
              email: 'cap@vendor.com',
              majorCategory: 'Electrical',
              minorCategories: elevenCategories,
            },
          },
          resCreate,
          next
        );
        expect(resCreate.status).toHaveBeenCalledWith(400);

        // updateVendor with 11 non-buyer categories -> 400
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(existingVendor);
        const resUpdate = mockRes();
        await vendorController.updateVendor(
          { params: { id: 'v-cap-1' }, user: vendorUser, body: { minorCategories: elevenCategories } },
          resUpdate,
          next
        );
        expect(resUpdate.status).toHaveBeenCalledWith(400);

        // updateCategories with 11 non-buyer categories -> 400 (even if body spoofs clientMappedCategories)
        const resCatFail = mockRes();
        await vendorController.updateCategories(
          {
            params: { id: 'v-cap-1' },
            user: vendorUser,
            body: {
              clientMappedCategories: ['Spoofed'],
              vendorSelectedCategories: elevenCategories,
            },
          },
          resCatFail,
          next
        );
        expect(resCatFail.status).toHaveBeenCalledWith(400);

        // updateCategories with 10 non-buyer categories + 1 buyer-mapped category -> 200
        jest.spyOn(storeService, 'updateVendorCategoriesDurably').mockResolvedValue({
          ...existingVendor,
          vendorSelectedCategories: [...tenCategories, 'Buyer Cat A'],
        });
        const resCatPass = mockRes();
        await vendorController.updateCategories(
          {
            params: { id: 'v-cap-1' },
            user: vendorUser,
            body: {
              clientMappedCategories: ['Buyer Cat A'],
              vendorSelectedCategories: [...tenCategories, 'Buyer Cat A'],
            },
          },
          resCatPass,
          next
        );
        expect(resCatPass.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        // Buyer role can select >10 categories without restriction
        const buyerUser = { role: 'buyer', id: 'buyer-cap-1', email: 'buyer@corp.com' };
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
          ...existingVendor,
          buyerEmail: buyerUser.email,
        });
        const resBuyerPass = mockRes();
        await vendorController.updateCategories(
          {
            params: { id: 'v-cap-1' },
            user: buyerUser,
            body: {
              majorCategory: 'Electrical',
              minorCategories: elevenCategories,
              clientMappedCategories: elevenCategories,
            },
          },
          resBuyerPass,
          next
        );
        expect(resBuyerPass.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      });
    });

    describe('createVendor validation, ownership fields, and getPublicVendorById edge branches', () => {
      test('createVendor covers PAN rejection, invalid buyer email, vendor credential trimming, and claimMigratedVendorProfile', async () => {
        const next = jest.fn();
        const resBadPan = mockRes();
        await vendorController.createVendor(
          {
            user: { role: 'vendor', id: 'u-v-pan', email: 'vpan@co.in' },
            body: { name: 'Bad Pan Co', majorCategory: 'IT', minorCategories: ['Laptops'], pan: 'INVALIDPAN' },
          },
          resBadPan,
          next
        );
        expect(resBadPan.status).toHaveBeenCalledWith(400);

        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
          id: 'b-1',
          corporateEmail: 'buyer@co.in',
          organizationName: 'Co',
        });
        const resBadBuyerEmail = mockRes();
        await vendorController.createVendor(
          {
            user: { role: 'buyer', id: 'u-b-1', email: 'buyer@co.in', orgName: 'Co' },
            body: { name: 'Bad Email Co', majorCategory: 'IT', minorCategories: ['Laptops'], email: 'not-valid' },
          },
          resBadBuyerEmail,
          next
        );
        expect(resBadBuyerEmail.status).toHaveBeenCalledWith(400);

        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
          id: 'b-1',
          corporateEmail: 'buyer@co.in',
          organizationName: 'Co',
        });
        const resBlankBuyerEmail = mockRes();
        await vendorController.createVendor(
          {
            user: { role: 'buyer', id: 'u-b-1', email: 'buyer@co.in', orgName: 'Co' },
            body: { name: 'Blank Email Co', majorCategory: 'IT', minorCategories: ['Laptops'], email: '   ' },
          },
          resBlankBuyerEmail,
          next
        );
        expect(resBlankBuyerEmail.status).toHaveBeenCalledWith(400);

        jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValueOnce({
          id: 'v-claimed-1',
          name: 'Claimed Co',
          email: 'trimmed@co.in',
          tempPassword: 'secret',
        });
        const resClaimed = mockRes();
        await vendorController.createVendor(
          {
            user: { role: 'vendor', id: 'u-v-trim', email: 'trimmed@co.in' },
            body: {
              name: 'Claimed Co',
              majorCategory: 'IT',
              minorCategories: ['Laptops'],
              email: '  Trimmed@Co.in ',
              password: ' pass123 ',
              tempPassword: ' tmp123 ',
              contactPhone: '+91 9876543210',
            },
          },
          resClaimed,
          next
        );
        expect(resClaimed.status).toHaveBeenCalledWith(201);
      });

      test('updateVendor checks orgId/buyerOrganizationId/buyerEmail ownership and getPublicVendorById guards private rosters', async () => {
        const next = jest.fn();
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
          id: 'v-org-own',
          name: 'Org Owned Co',
          buyerOrganizationId: 'org-mine',
          email: 'v@org.in',
        });
        jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValueOnce({
          id: 'v-org-own',
          name: 'Updated Org Co',
        });
        const resOrgOwn = mockRes();
        await vendorController.updateVendor(
          {
            params: { id: 'v-org-own' },
            user: { role: 'buyer', id: 'u-mine', email: 'b@mine.in', orgId: 'org-mine' },
            body: { name: 'Updated Org Co' },
          },
          resOrgOwn,
          next
        );
        expect(resOrgOwn.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
          id: 'v-org-foreign',
          name: 'Foreign Org Co',
          orgId: 'org-other',
          email: 'v@other.in',
        });
        const resOrgForeign = mockRes();
        await vendorController.updateVendor(
          {
            params: { id: 'v-org-foreign' },
            user: { role: 'buyer', id: 'u-mine', email: 'b@mine.in', orgId: 'org-mine' },
            body: { name: 'Hacked' },
          },
          resOrgForeign,
          next
        );
        expect(resOrgForeign.status).toHaveBeenCalledWith(403);

        const domainQueries = require('../src/db/domainQueries');
        const resNoId = mockRes();
        await vendorController.getPublicVendorById({ params: { id: '' } }, resNoId, next);
        expect(resNoId.status).toHaveBeenCalledWith(400);

        jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValueOnce(null);
        const resNotFound = mockRes();
        await vendorController.getPublicVendorById({ params: { id: 'v-none' } }, resNotFound, next);
        expect(resNotFound.status).toHaveBeenCalledWith(404);

        jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValueOnce({
          id: 'v-private-1',
          name: 'Private Roster',
          buyerId: 'buyer-123',
        });
        const resPrivate = mockRes();
        await vendorController.getPublicVendorById({ params: { id: 'v-private-1' } }, resPrivate, next);
        expect(resPrivate.status).toHaveBeenCalledWith(404);

        jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValueOnce({
          id: 'v-public-ok',
          name: 'Public Network Co',
          email: 'pub@network.in',
          source: 'procucev_network',
        });
        const resPublicOk = mockRes();
        resPublicOk.setHeader = jest.fn();
        await vendorController.getPublicVendorById({ params: { id: 'v-public-ok' }, user: null }, resPublicOk, next);
        expect(resPublicOk.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockRejectedValueOnce(new Error('db fail'));
        await vendorController.getPublicVendorById({ params: { id: 'v-err' } }, mockRes(), next);
        expect(next).toHaveBeenCalled();

        jest.spyOn(domainQueries, 'getPublicVendorFiltersFromDB').mockResolvedValueOnce({ categories: ['IT'], states: ['KA'] });
        const resFiltersOk = mockRes();
        resFiltersOk.setHeader = jest.fn();
        await vendorController.getPublicVendorFilters({}, resFiltersOk, next);
        expect(resFiltersOk.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        jest.spyOn(domainQueries, 'getPublicVendorFiltersFromDB').mockRejectedValueOnce(new Error('filter fail'));
        await vendorController.getPublicVendorFilters({}, mockRes(), next);
        expect(next).toHaveBeenCalled();

        jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValueOnce(new Error('public page fail'));
        await vendorController.getPublicVendors({ query: {} }, mockRes(), next);
        expect(next).toHaveBeenCalled();

        // authenticateVendorDirectory missing/invalid/valid key
        const prevKey = process.env.VENDOR_DIRECTORY_ACCESS_KEY;
        try {
          delete process.env.VENDOR_DIRECTORY_ACCESS_KEY;
          const res503 = mockRes();
          await vendorController.authenticateVendorDirectory({ body: {} }, res503, next);
          expect(res503.status).toHaveBeenCalledWith(503);

          process.env.VENDOR_DIRECTORY_ACCESS_KEY = 'secret-dir-key';
          const res401 = mockRes();
          await vendorController.authenticateVendorDirectory({ body: { accessKey: 'wrong' } }, res401, next);
          expect(res401.status).toHaveBeenCalledWith(401);

          const res200 = mockRes();
          await vendorController.authenticateVendorDirectory({ body: { passcode: 'secret-dir-key' } }, res200, next);
          expect(res200.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        } finally {
          if (prevKey === undefined) delete process.env.VENDOR_DIRECTORY_ACCESS_KEY;
          else process.env.VENDOR_DIRECTORY_ACCESS_KEY = prevKey;
        }

        // getBuyerDashboardVendorSummary in-memory fallback (exercises tallyNetworkVendorCategories)
        const pool = require('../src/db/pool');
        jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
        jest.spyOn(storeService, 'getVendors').mockResolvedValueOnce([
          null,
          { id: 'v-b1', buyerId: 'buyer-sum-1', isActive: true },
          { id: 'v-b2', addedByBuyerCompany: 'acme co', status: 'INACTIVE' },
          { id: 'v-n1', isProcucevNetwork: true, isActive: true, majorCategory: 'IT' },
          { id: 'v-n2', isBuyerUploaded: false, isActive: true, category: 'Packaging' },
          { id: 'v-n3', vendorCategory: 'Procucev - AI Rec', isActive: false },
          { id: 'v-other', buyerId: 'other-buyer', isActive: true },
        ]);
        jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValueOnce({
          id: 'buyer-sum-1',
          organizationId: 'org-sum-1',
          organizationName: 'Acme Co',
          corporateEmail: 'sum@acme.in',
        });
        jest.spyOn(storeService, 'getRFQs').mockReturnValueOnce([]);
        const resSummaryMem = mockRes();
        resSummaryMem.setHeader = jest.fn();
        await vendorController.getBuyerDashboardVendorSummary(
          { user: { role: 'buyer', id: 'u-sum-1', email: 'sum@acme.in' }, query: {} },
          resSummaryMem,
          next
        );
        expect(resSummaryMem.json).toHaveBeenCalledWith(
          expect.objectContaining({
            yourVendorsCount: 2,
            yourVendorsActiveCount: 1,
            yourVendorsInactiveCount: 1,
            procucevNetworkVendorsCount: 2,
          })
        );

        // Global admin summary fallback with query filters + autoProvisionEmailMatchedVendors + ownership string/mismatch checks
        jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
        jest.spyOn(storeService, 'getVendors').mockResolvedValueOnce([
          { id: 'v-glob-1', buyerId: 'b-glob', isActive: true },
          { id: 'v-glob-2', isProcucevNetwork: true, isActive: true, majorCategory: '' },
        ]);
        jest.spyOn(storeService, 'getRFQs').mockReturnValueOnce([]);
        const resAdminMem = mockRes();
        resAdminMem.setHeader = jest.fn();
        await vendorController.getBuyerDashboardVendorSummary(
          {
            user: { role: 'admin', id: 'u-admin-1', email: 'admin@procucev.com' },
            query: {
              dateRange: '30d',
              category: 'IT',
              status: 'ACTIVE',
              search: 'Acme',
              sourcingMode: 'mode_2',
              startDate: '2026-12-01',
              endDate: '2026-12-15',
              buyerId: 'all',
            },
          },
          resAdminMem,
          next
        );
        expect(resAdminMem.json).toHaveBeenCalledWith(expect.objectContaining({ yourVendorsCount: 1 }));

        // Ownership mismatch / unauthenticated / email-search auto-provisioning branches
        const identityQueries = require('../src/db/identityQueries');
        expect(await vendorController.checkVendorOwnership(null, { id: 'x' })).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'vendor', email: 'a@b.in' }, { email: 'other@b.in' })).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, { buyerAccountId: 'other-acc' })).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, { buyerEmail: 'other@c.in' })).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, 'v-hist-1')).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, 'v-buyer-1')).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, 'vm-1')).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, 'v-ingest-1')).toBe(false);
        expect(await vendorController.checkVendorOwnership({ role: 'buyer', id: 'u1', email: 'b@c.in' }, 'v-bulk-1')).toBe(false);
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({ id: 'x', name: 'X' });
        await vendorController.updateVendor({ user: null, params: { id: 'x' }, body: { name: 'Y' } }, mockRes(), next);

        // autoProvisionEmailMatchedVendors via getVendors persisted search
        const domainQueries2 = require('../src/db/domainQueries');
        jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(true);
        jest.spyOn(domainQueries2, 'getVendorsPageFromDB').mockResolvedValueOnce({
          rows: [{ id: 'v-existing', email: 'already@example.com', corporateEmail: 'corp@example.com' }],
          total: 1,
        });
        jest.spyOn(identityQueries, 'findVendorUsersByEmailSearch').mockResolvedValueOnce([
          { email: 'already@example.com' },
          { email: 'newuser@dom.test' },
          { email: '' },
        ]);
        jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValueOnce({
          id: 'v-prov-new',
          name: 'Provisioned Vendor',
          email: 'newuser@dom.test',
        });
        const resAutoProv = mockRes();
        await vendorController.getVendors(
          { user: { role: 'admin', id: 'u-adm', email: 'admin@procucev.com' }, query: { search: '@dom.test', limit: '20' } },
          resAutoProv,
          next
        );
        expect(resAutoProv.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        // VND-003: vendor self-edit GSTIN / PAN / State cross-validation (reject mismatch, accept valid match, allow cleared GST)
        const existingVendorForGst = {
          id: 'v-gst-check-1',
          email: 'gstcheck@vendor.test',
          name: 'GST Vendor',
          gst: '29AAMCP4349L1ZO',
          pan: 'AAMCP4349L',
          state: 'Karnataka',
        };
        jest.spyOn(storeService, 'getVendorById').mockReturnValue(existingVendorForGst);
        jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValue({ ...existingVendorForGst, state: 'Karnataka' });

        const resBadState = mockRes();
        await vendorController.updateVendor(
          {
            user: { role: 'vendor', id: 'u-gst', email: 'gstcheck@vendor.test' },
            params: { id: 'v-gst-check-1' },
            body: { gst: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Andhra Pradesh' },
          },
          resBadState,
          next
        );
        expect(resBadState.status).toHaveBeenCalledWith(400);

        const resGoodGst = mockRes();
        await vendorController.updateVendor(
          {
            user: { role: 'vendor', id: 'u-gst', email: 'gstcheck@vendor.test' },
            params: { id: 'v-gst-check-1' },
            body: { gstin: '29AAMCP4349L1ZO', pan: 'AAMCP4349L', state: 'Karnataka' },
          },
          resGoodGst,
          next
        );
        expect(resGoodGst.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        const resBlankGst = mockRes();
        await vendorController.updateVendor(
          {
            user: { role: 'vendor', id: 'u-gst', email: 'gstcheck@vendor.test' },
            params: { id: 'v-gst-check-1' },
            body: { gst: '', pan: 'AAMCP4349L' },
          },
          resBlankGst,
          next
        );
        expect(resBlankGst.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        // Cover fallback branches when existing vendor stores gstin/panNumber/no state
        jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({
          id: 'v-gst-check-2',
          email: 'gstcheck@vendor.test',
          name: 'Legacy GSTIN Vendor',
          gstin: '29AAMCP4349L1ZO',
          panNumber: 'AAMCP4349L',
        });
        jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValueOnce({ id: 'v-gst-check-2', state: 'Karnataka' });
        const resStateOnlyFallback = mockRes();
        await vendorController.updateVendor(
          {
            user: { role: 'vendor', id: 'u-gst', email: 'gstcheck@vendor.test' },
            params: { id: 'v-gst-check-2' },
            body: { state: 'Karnataka' },
          },
          resStateOnlyFallback,
          next
        );
        expect(resStateOnlyFallback.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({
          id: 'v-gst-check-3',
          email: 'gstcheck@vendor.test',
          name: 'Empty Fields Vendor',
        });
        const resMissingPanState = mockRes();
        await vendorController.updateVendor(
          {
            user: { role: 'vendor', id: 'u-gst', email: 'gstcheck@vendor.test' },
            params: { id: 'v-gst-check-3' },
            body: { gst: '29AAMCP4349L1ZO' },
          },
          resMissingPanState,
          next
        );
        expect(resMissingPanState.status).toHaveBeenCalledWith(400);
      });
    });

    describe('getVendors in-memory filters and ownership/master fallback branches', () => {
      test('filters publicOnly, buyerUploadedOnly, subscriptionOnly, search tokens, and email without DB storage', async () => {
        const pool = require('../src/db/pool');
        const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');
        jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
        jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockRejectedValueOnce(new Error('scope fail'));

        const memVendors = [
          {
            id: 'v-mem-1',
            name: 'Steel Corp',
            email: 'steel@corp.test',
            majorCategory: 'IT Hardware',
            minorCategories: ['AI Chips', 'Servers'],
            subscriptionPlan: 'growth',
            isProcucevNetwork: true,
            isBuyerUploaded: false,
          },
          {
            id: 'v-mem-2',
            name: 'Free Buyer Vendor',
            email: 'buyer-v@corp.test',
            majorCategory: 'Mechanical',
            minorCategories: ['Bearings'],
            subscriptionPlan: 'free',
            isBuyerUploaded: true,
            buyerId: 'ba-own-mem',
            raw: { isSubscribed: 1 },
          },
          {
            id: 'v-mem-3',
            name: 'Inactive Vendor',
            email: 'off@corp.test',
            majorCategory: 'Civil',
            status: 'Inactive',
            isActive: false,
            isProcucevNetwork: true,
            vendorCategory: 'Procucev - AI Rec',
          },
        ];
        jest.spyOn(storeService, 'getVendors').mockResolvedValue(memVendors);
        jest.spyOn(storeService, 'isProcucevVendor').mockImplementation((v) => Boolean(v.isProcucevNetwork));
        jest.spyOn(storeService, 'isBuyerUploaded').mockImplementation((v) => Boolean(v.isBuyerUploaded));

        const next = jest.fn();

        const resPublic = mockRes();
        await vendorController.getVendors({ user: null, query: { publicOnly: 'true' } }, resPublic, next);
        expect(resPublic.json).toHaveBeenCalledWith(expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-mem-1' })],
        }));

        const resBuyerUp = mockRes();
        await vendorController.getVendors(
          { user: { role: 'buyer', email: 'm@b.test', orgId: 'ba-own-mem' }, query: { buyerUploadedOnly: 'true', activeOnly: 'true', subscriptionOnly: 'true', search: 'it bearings', email: 'buyer-v@' } },
          resBuyerUp,
          next
        );
        expect(resBuyerUp.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        const resLongSearch = mockRes();
        await vendorController.getVendors(
          { user: { role: 'admin', email: 'admin@p.test' }, query: { search: 'hardware', subscriptionOnly: 'true' } },
          resLongSearch,
          next
        );
        expect(resLongSearch.json).toHaveBeenCalledWith(expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-mem-1' })],
        }));

        const resMinorLongSearch = mockRes();
        await vendorController.getVendors(
          { user: { role: 'admin', email: 'admin@p.test' }, query: { search: 'chips', subscriptionOnly: 'true' } },
          resMinorLongSearch,
          next
        );
        expect(resMinorLongSearch.json).toHaveBeenCalledWith(expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-mem-1' })],
        }));

        const resShortSearch = mockRes();
        await vendorController.getVendors(
          { user: { role: 'admin', email: 'admin@p.test' }, query: { search: 'ai' } },
          resShortSearch,
          next
        );
        expect(resShortSearch.json).toHaveBeenCalledWith(expect.objectContaining({
          success: true,
          data: [expect.objectContaining({ id: 'v-mem-1' })],
        }));

        // Empty token search branch
        const resBlankSearch = mockRes();
        await vendorController.getVendors(
          { user: { role: 'admin', email: 'admin@p.test' }, query: { search: '   ', activeOnly: 'true' } },
          resBlankSearch,
          next
        );
        expect(resBlankSearch.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        // Masking branches for vendor caller viewing self vs another vendor with corporateEmail/mobile/mobileNumber/contactPerson
        memVendors.push({
          id: 'v-mem-4',
          name: 'Other Contact Vendor',
          email: 'other@v.test',
          corporateEmail: 'corp@v.test',
          mobile: '9876543210',
          mobileNumber: '9876543211',
          contactPerson: 'Jane Doe',
          isProcucevNetwork: true,
        });
        const resVendorCaller = mockRes();
        await vendorController.getVendors(
          { user: { role: 'vendor', email: 'self@v.test', vendorId: 'v-mem-1' }, query: {} },
          resVendorCaller,
          next
        );
        expect(resVendorCaller.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));

        const resGetByIdEmptyScope = mockRes();
        jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockResolvedValueOnce({
          ownerIds: [],
          rfqBuyerIds: [],
          orgIds: [],
          orgNames: [],
        });
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
        await vendorController.getVendorById(
          { user: { role: 'buyer', email: 'empty@b.test', sub: 'u-empty' }, params: { id: 'v-missing-empty' }, query: {} },
          resGetByIdEmptyScope,
          next
        );
        expect(resGetByIdEmptyScope.status).toHaveBeenCalledWith(404);
      });

      test('admin/CM falls back to findVendorMasterRecordById for synthetic master vendor IDs', async () => {
        const vendorIngestionQueries = require('../src/db/vendorIngestionQueries');
        jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);
        jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord').mockResolvedValue(null);
        const byIdSpy = jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecordById').mockResolvedValue(null);

        const res = mockRes();
        const next = jest.fn();
        await vendorController.updateVendorStatus(
          {
            user: { role: 'admin', email: 'admin@p.test' },
            params: { id: 'vmaster-999' },
            body: { isActive: false },
          },
          res,
          next
        );
        expect(byIdSpy).not.toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(404);
      });
    });
  });
});

