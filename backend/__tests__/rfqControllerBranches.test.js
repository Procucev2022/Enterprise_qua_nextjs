const rfqController = require('../src/controllers/rfqController');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const rfqAttachmentService = require('../src/services/rfqAttachmentService');
const quoteAttachmentService = require('../src/services/quoteAttachmentService');
const emailGatewayService = require('../src/services/emailGatewayService');
const extractionStagingService = require('../src/services/extractionStagingService');
const rfqIngestionService = require('../src/services/rfqIngestionService');
const rfqSummaryService = require('../src/services/rfqSummaryService');
const geminiService = require('../src/services/geminiService');
const { logger } = require('../src/services/loggerService');
const pool = require('../src/db/pool');
const eventOutboxService = require('../src/services/eventOutboxService');
const { EVENT_OUTBOX_TYPES } = require('../src/config/constants');

// One line item with every field the RFQ form requires. The controller rewrites rows in place,
// so each request spreads a fresh copy rather than sharing one object.
const COMPLETE_LINE_ITEM = {
  itemName: 'Pump',
  technicalSpecs: 'Centrifugal, 5 HP, cast iron casing',
  quantity: 1,
  unit: 'Nos',
  majorCategory: 'Pumps & Motors',
  minorCategory: 'Centrifugal Pumps',
};

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
    setHeader(name, value) {
      this.headers[name] = value;
      return this;
    },
    send(content) {
      this.data = content;
      return this;
    },
  };
  return res;
}

describe('rfqController Comprehensive Branch Coverage', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  describe('getAllRFQs and canVendorViewRfq branches', () => {
    test('getAllRFQs formats output for non-admin user with assigned vendors and quotes', async () => {
      const rfqs = [
        {
          id: 'rfq-all-1',
          assignedVendors: [{ vendorId: 'v-1', vendorName: 'V1', status: 'Invited' }],
          quotes: [{ id: 'q-1', vendorId: 'v-1', vendorName: 'V1', submittedAt: '2026-01-01', totalAmount: 100 }],
        },
      ];
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(rfqs);

      const req = { user: { role: 'buyer', email: 'b@test.com' } };
      const res = mockRes();
      const next = jest.fn();

      await rfqController.getAllRFQs(req, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.data.success).toBe(true);
      expect(res.data.data[0].assignedVendors[0].vendorName).toBe('V1');
      expect(res.data.data[0].quotes[0].id).toBe('q-1');

      // Admin role gets raw rfqs
      const reqAdmin = { user: { role: 'admin' } };
      const resAdmin = mockRes();
      await rfqController.getAllRFQs(reqAdmin, resAdmin, next);
      expect(resAdmin.data.data).toEqual(rfqs);

      storeService.getRFQs.mockRestore();
    });

    test('getAllRFQs respects pagination and filter query parameters', async () => {
      const pageResult = {
        rows: [{ id: 'rfq-p2-1', rfqNumber: 'RFQ-P2-1' }],
        total: 250,
        page: 2,
        limit: 100,
        totalPages: 3,
      };
      jest.spyOn(storeService, 'getRFQsPage').mockReturnValue(pageResult);

      const req = {
        user: { role: 'admin' },
        query: {
          page: '2',
          limit: '100',
          search: 'cable',
          status: 'Quotes Pending',
          buyer: 'Buyer Co',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
        },
      };
      const res = mockRes();
      const next = jest.fn();

      await rfqController.getAllRFQs(req, res, next);
      expect(res.statusCode).toBe(200);
      expect(res.data.success).toBe(true);
      expect(res.data.total).toBe(250);
      expect(res.data.page).toBe(2);
      expect(res.data.limit).toBe(100);
      expect(res.data.totalPages).toBe(3);
      expect(res.data.data).toEqual(pageResult.rows);
      expect(storeService.getRFQsPage).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 2,
          limit: 100,
          search: 'cable',
          status: 'Quotes Pending',
          buyer: 'Buyer Co',
          startDate: '2026-01-01',
          endDate: '2026-12-31',
        })
      );

      storeService.getRFQsPage.mockRestore();
    });

    test('getAllRFQs serves the page from storage without re-syncing the in-memory RFQ list', async () => {
      const syncSpy = jest.spyOn(storeService, 'syncRFQsFromDB');
      const pageSpy = jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({
        rows: [{ id: 'rfq-page-only', rfqNumber: 'RFQ-PAGE-ONLY' }],
        total: 1,
        page: 1,
        limit: 100,
        totalPages: 1,
      });
      const res = mockRes();
      const next = jest.fn();

      await rfqController.getAllRFQs({ user: { role: 'category_manager' }, query: {} }, res, next);

      expect(next).not.toHaveBeenCalled();
      expect(res.data.data).toEqual([{ id: 'rfq-page-only', rfqNumber: 'RFQ-PAGE-ONLY' }]);
      expect(pageSpy).toHaveBeenCalledTimes(1);
      expect(syncSpy).not.toHaveBeenCalled();
      syncSpy.mockRestore();
      pageSpy.mockRestore();
    });

    test('getAllRFQs forwards skipCount=true and omits total and totalPages', async () => {
      const pageSpy = jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({
        rows: [{ id: 'rfq-exp-1', rfqNumber: 'RFQ-EXP-1' }],
        total: null,
        page: 2,
        limit: 100,
        totalPages: null,
      });
      const res = mockRes();
      const next = jest.fn();

      await rfqController.getAllRFQs(
        {
          user: { role: 'admin' },
          query: {
            page: '2',
            limit: '100',
            startDate: '2026-11-01',
            endDate: '2026-12-28',
            skipCount: 'true',
          },
        },
        res,
        next
      );

      expect(next).not.toHaveBeenCalled();
      expect(pageSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          page: 2,
          limit: 100,
          startDate: '2026-11-01',
          endDate: '2026-12-28',
          skipCount: true,
        })
      );
      expect(res.data.total).toBeUndefined();
      expect(res.data.totalPages).toBeUndefined();
      expect(res.data.page).toBe(2);
      expect(res.data.limit).toBe(100);
      expect(res.data.data).toEqual([{ id: 'rfq-exp-1', rfqNumber: 'RFQ-EXP-1' }]);
      pageSpy.mockRestore();
    });
  });

  describe('getVendorCandidates, inviteVendors, and validateVendorCategories', () => {
    test('getVendorCandidates respects query limit, handles 404 and catch block', async () => {
      const next = jest.fn();

      // 404
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.getVendorCandidates({ params: { id: 'rfq-none' } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // Success with query limit
      const rfq = { id: 'rfq-cand-1' };
      storeService.getRFQByIdAsync.mockResolvedValue(rfq);
      const candidates = Array.from({ length: 10 }, (_, i) => ({ id: `v-${i}` }));
      jest.spyOn(storeService, 'candidateVendorsForRFQ').mockReturnValue(candidates);

      const resLimit = mockRes();
      await rfqController.getVendorCandidates(
        { params: { id: 'rfq-cand-1' }, query: { limit: '3' }, user: { role: 'admin' } },
        resLimit,
        next
      );
      expect(resLimit.statusCode).toBe(200);
      expect(resLimit.data.data.length).toBe(3);

      // Catch block
      storeService.candidateVendorsForRFQ.mockImplementation(() => { throw new Error('cand err'); });
      const resErr = mockRes();
      await rfqController.getVendorCandidates({ params: { id: 'rfq-cand-1' }, user: { role: 'admin' } }, resErr, next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQByIdAsync.mockRestore();
      storeService.candidateVendorsForRFQ.mockRestore();
    });

    test('inviteVendors validations, success, and catch block', async () => {
      const next = jest.fn();

      // Empty vendorIds
      const resEmpty = mockRes();
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: [] } }, resEmpty, next);
      expect(resEmpty.statusCode).toBe(400);

      // Over 20 vendorIds returns 400
      const resLimit = mockRes();
      const twentyOne = Array.from({ length: 21 }, (_, i) => `v-${i + 1}`);
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: twentyOne } }, resLimit, next);
      expect(resLimit.statusCode).toBe(400);
      expect(resLimit.data.error).toContain('Maximum of 20 vendors');

      // Only falsy vendorIds returns 400
      const resFalsy = mockRes();
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: ['', null] } }, resFalsy, next);
      expect(resFalsy.statusCode).toBe(400);

      // 404
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // Success
      storeService.getRFQByIdAsync.mockResolvedValue({ id: 'rfq-1' });
      jest.spyOn(storeService, 'inviteVendorsToRFQ').mockResolvedValue({
        updatedRFQ: { id: 'rfq-1' },
        invitedCount: 1,
        excludedCount: 1,
        excludedVendors: ['v-2'],
      });
      const resOk = mockRes();
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] }, user: { role: 'admin', email: 'cm@test.com' } }, resOk, next);
      expect(resOk.statusCode).toBe(200);
      expect(resOk.data.invitedCount).toBe(1);

      // The RFQ can disappear between the controller's read and durable write.
      storeService.inviteVendorsToRFQ.mockResolvedValue(null);
      const resMissingAfterRead = mockRes();
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] }, user: { role: 'admin' } }, resMissingAfterRead, next);
      expect(resMissingAfterRead.statusCode).toBe(404);

      // Catch block
      storeService.inviteVendorsToRFQ.mockRejectedValue(new Error('invite err'));
      await rfqController.inviteVendors({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQByIdAsync.mockRestore();
      storeService.inviteVendorsToRFQ.mockRestore();
    });

    test('validateVendorCategories validations, success, and catch block', async () => {
      const next = jest.fn();
      // The vendor IDs used below are fixtures for real vendor records. Unknown IDs have their own test.
      const vendorSpy = jest.spyOn(storeService, 'getVendorById').mockImplementation((vid) => ({ id: vid, name: `Vendor ${vid}`, majorCategory: 'Raw Materials' }));

      // Invalid vendorIds
      const resBad = mockRes();
      await rfqController.validateVendorCategories({ params: { id: 'rfq-1' }, body: {} }, resBad, next);
      expect(resBad.statusCode).toBe(400);

      // 404
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.validateVendorCategories({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // Success with excluded
      storeService.getRFQByIdAsync.mockResolvedValue({ id: 'rfq-1' });
      jest.spyOn(storeService, 'validateAndShortlistVendors').mockReturnValue({
        shortlisted: [{ id: 'v-1' }],
        excluded: [{ id: 'v-2' }],
      });
      const resOk = mockRes();
      await rfqController.validateVendorCategories({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1', 'v-2'] }, user: { role: 'admin' } }, resOk, next);
      expect(resOk.statusCode).toBe(200);
      expect(resOk.data.excluded.length).toBe(1);

      // Success with 0 excluded
      storeService.validateAndShortlistVendors.mockReturnValue({ shortlisted: [{ id: 'v-1' }], excluded: [] });
      const resAll = mockRes();
      await rfqController.validateVendorCategories({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] }, user: { role: 'admin' } }, resAll, next);
      expect(resAll.data.message).toBe('All vendors match RFQ category.');

      // Catch block
      storeService.validateAndShortlistVendors.mockImplementation(() => { throw new Error('val err'); });
      await rfqController.validateVendorCategories({ params: { id: 'rfq-1' }, body: { vendorIds: ['v-1'] }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQByIdAsync.mockRestore();
      storeService.validateAndShortlistVendors.mockRestore();
      vendorSpy.mockRestore();
    });

    test('validateVendorCategories refuses vendor IDs that are not in the directory and shortlists nothing', async () => {
      const next = jest.fn();
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue({ id: 'rfq-1' });
      jest.spyOn(storeService, 'getVendorById').mockImplementation((vid) => (
        vid === 'v-real' ? { id: vid, name: 'Real Vendor', majorCategory: 'Raw Materials' } : null
      ));
      const shortlistSpy = jest.spyOn(storeService, 'validateAndShortlistVendors');
      const res = mockRes();

      await rfqController.validateVendorCategories({
        params: { id: 'rfq-1' },
        body: { vendorIds: ['v-real', 'v-missing'] },
        user: { role: 'admin' },
      }, res, next);

      expect(res.statusCode).toBe(400);
      expect(res.data.success).toBe(false);
      expect(res.data.unknownVendorIds).toEqual(['v-missing']);
      expect(res.data.error).toContain('v-missing');
      expect(shortlistSpy).not.toHaveBeenCalled();
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('requestVendorCategoryUpdate', () => {
    test('requestVendorCategoryUpdate validations, email dispatch, and error handling', async () => {
      const next = jest.fn();

      // Missing email
      const resNoEmail = mockRes();
      await rfqController.requestVendorCategoryUpdate({ body: {} }, resNoEmail, next);
      expect(resNoEmail.statusCode).toBe(400);

      const invalidEmailResponse = mockRes();
      await rfqController.requestVendorCategoryUpdate({ body: { vendorEmail: 'not-an-email' } }, invalidEmailResponse, next);
      expect(invalidEmailResponse.statusCode).toBe(400);
      expect(invalidEmailResponse.data.details.vendorEmail).toMatch(/valid vendor email/);

      // Vendor lookup via getVendorById, with buyer account lookup
      const vendor = {
        id: 'v-req-1',
        name: 'Req Vendor',
        email: 'req@vendor.com',
        majorCategory: 'Pumps & Valves',
      };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        companyName: 'Acme Buyers',
        corporateEmail: 'corp@acme.com',
      });
      const mailSpy = jest.spyOn(mailerService, 'sendVendorCategoryMismatchEmail').mockResolvedValue({ sent: true });
      const auditSpy = jest.spyOn(storeService, 'addAuditLog').mockImplementation(() => {});
      const warnSpy = jest.spyOn(logger, 'warn');
      const errorSpy = jest.spyOn(logger, 'error');

      const resSuccess = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        {
          body: { vendorId: 'v-req-1', rfqNumber: 'RFQ-001', rfqCategory: 'Electrical' },
          user: { email: 'buyer@acme.com', name: 'Buyer John' },
        },
        resSuccess,
        next
      );

      expect(resSuccess.statusCode).toBe(200);
      expect(resSuccess.data.success).toBe(true);
      expect(mailSpy).toHaveBeenCalledWith('req@vendor.com', expect.objectContaining({
        buyerAccountName: 'Acme Buyers',
        vendorName: 'Req Vendor',
      }));

      // Vendor lookup via vendorEmail fallback
      storeService.getVendorById.mockReturnValue(null);
      storeService.getVendorByEmail = jest.fn().mockReturnValue(vendor);

      const resEmailFallback = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        {
          body: { vendorEmail: 'req@vendor.com', vendorName: 'Fallback Name' },
          user: { email: 'buyer@acme.com' },
        },
        resEmailFallback,
        next
      );
      expect(resEmailFallback.statusCode).toBe(200);

      // Catch error
      storeService.getVendorById.mockReturnValue(vendor);
      mailSpy.mockRejectedValue(new Error('mail err'));
      const rejectedResponse = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        { body: { vendorEmail: 'req@vendor.com' } },
        rejectedResponse,
        next
      );
      expect(next).not.toHaveBeenCalled();
      expect(rejectedResponse.statusCode).toBe(503);
      expect(rejectedResponse.data).toEqual(expect.objectContaining({ success: false, retryable: true }));
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining('provider request failed'),
        expect.objectContaining({ vendorId: 'v-req-1', operation: 'request-vendor-category-update' }),
        'RFQ_CONTROLLER'
      );

      const refusedResponse = mockRes();
      mailSpy.mockResolvedValue({ sent: false, reason: 'provider_declined' });
      await rfqController.requestVendorCategoryUpdate(
        { body: { vendorEmail: 'req@vendor.com', rfqNumber: 'RFQ-REFUSED' } },
        refusedResponse,
        next
      );
      expect(refusedResponse.statusCode).toBe(503);
      expect(refusedResponse.data).toEqual(expect.objectContaining({ success: false, retryable: true }));
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('was not accepted by a provider'),
        expect.objectContaining({ rfqNumber: 'RFQ-REFUSED', vendorId: 'v-req-1' }),
        'RFQ_CONTROLLER'
      );
      expect(auditSpy).toHaveBeenCalledTimes(2);

      storeService.getVendorById.mockRestore();
      storeService.getBuyerAccountByEmail.mockRestore();
      mailSpy.mockRestore();
      auditSpy.mockRestore();
    });

    test('persists category update intent and reports queued delivery when the provider has not accepted it yet', async () => {
      const vendor = { id: 'v-queued', email: 'queued@vendor.com', name: 'Queued Vendor', majorCategory: 'Pumps' };
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
      const enqueue = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue({
        id: 'category-update-event',
        status: 'pending',
      });
      const dispatch = jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs').mockResolvedValue({
        completedIds: [],
      });
      const mailSpy = jest.spyOn(mailerService, 'sendVendorCategoryMismatchEmail');
      const res = mockRes();
      const idempotencyKey = '9a1e9b1a-18d7-4ab3-8ea0-4a00418df17f';

      await rfqController.requestVendorCategoryUpdate({
        body: { vendorId: vendor.id, idempotencyKey, rfqNumber: 'RFQ-QUEUED', rfqCategory: 'Pumps' },
      }, res, jest.fn());

      expect(res.statusCode).toBe(202);
      expect(res.data).toMatchObject({ success: true, deliveryStatus: 'queued', outboxId: 'category-update-event' });
      expect(enqueue).toHaveBeenCalledWith(
        EVENT_OUTBOX_TYPES.VENDOR_CATEGORY_UPDATE_EMAIL,
        idempotencyKey,
        expect.objectContaining({ recipientEmail: vendor.email, vendorId: vendor.id })
      );
      expect(dispatch).toHaveBeenCalledWith(1, ['category-update-event']);
      expect(mailSpy).not.toHaveBeenCalled();
    });

    test('does not resend an idempotent request that already completed', async () => {
      const vendor = { id: 'v-complete', email: 'sent@vendor.com', name: 'Sent Vendor', majorCategory: 'Pumps' };
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(vendor);
      jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue({
        id: 'category-update-completed',
        status: 'completed',
      });
      const dispatch = jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs');
      const res = mockRes();

      await rfqController.requestVendorCategoryUpdate({
        body: {
          vendorId: vendor.id,
          idempotencyKey: 'a24d35b5-7276-4652-8b6a-121aa3ab222f',
        },
      }, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(res.data).toMatchObject({ success: true, deliveryStatus: 'sent' });
      expect(dispatch).not.toHaveBeenCalled();
    });

    test('rejects invalid vendor emails, sanitizes invalid buyerEmail, and reports 503 when outbox hits auth cooldown or dead-letter', async () => {
      const { EMAIL_REGEX, RFQ_NOTIFICATION_MESSAGES } = require('../src/config/constants');
      expect(EMAIL_REGEX.test('http://www.google.co.in/maps/@17.038,82.123')).toBe(false);

      // Vendor record with URL in email field is rejected cleanly before enqueueing
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
        id: 'v-url-email',
        name: 'Bad Email Vendor',
        email: 'http://www.google.co.in/maps/@17.038',
      });
      const resBadEmail = mockRes();
      await rfqController.requestVendorCategoryUpdate({ body: { vendorId: 'v-url-email' } }, resBadEmail, jest.fn());
      expect(resBadEmail.statusCode).toBe(400);

      // Invalid buyer corporateEmail is nulled out instead of dead-lettering persisted payload
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const validVendor = { id: 'v-auth-fail', name: 'Vendor', email: 'v@example.test', majorCategory: 'IT' };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(validVendor);
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue({
        companyName: ' ',
        corporateEmail: 'not-valid',
      });
      const enqueueSpy = jest.spyOn(eventOutboxService, 'enqueueEventOutbox').mockResolvedValue({
        id: 'cat-auth-1',
        status: 'pending',
      });
      const cooledDispatch = { claimed: 1, completed: 0, retried: 1, dead: 0, completedIds: [] };
      Object.defineProperty(cooledDispatch, 'authUnavailable', { value: true, enumerable: false });
      jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs').mockResolvedValueOnce(cooledDispatch);

      const resAuthFail = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        {
          body: { vendorId: validVendor.id, rfqNumber: ' ', rfqCategory: ' ', rfqTitle: ' ' },
          user: { email: 'buyer@test.com', name: 'Buyer' },
        },
        resAuthFail,
        jest.fn()
      );
      expect(enqueueSpy).toHaveBeenCalledWith(
        EVENT_OUTBOX_TYPES.VENDOR_CATEGORY_UPDATE_EMAIL,
        expect.any(String),
        expect.objectContaining({
          buyerEmail: null,
          rfqNumber: 'NEW-RFQ',
          rfqTitle: 'Procurement Requisition',
        })
      );
      expect(resAuthFail.statusCode).toBe(503);
      expect(resAuthFail.data).toMatchObject({
        success: false,
        retryable: true,
        error: RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_PROVIDER_UNAVAILABLE,
      });

      // Permanent dead-letter refusal returns 503 with retryable: false
      jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs').mockResolvedValueOnce({
        claimed: 1,
        completed: 0,
        retried: 0,
        dead: 1,
        completedIds: [],
      });
      const resDead = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        { body: { vendorId: validVendor.id } },
        resDead,
        jest.fn()
      );
      expect(resDead.statusCode).toBe(503);
      expect(resDead.data).toMatchObject({
        success: false,
        retryable: false,
        error: RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED,
      });
    });
  });

  describe('createRFQ category and line item validations, and post-creation hooks', () => {
    test('createRFQ category mismatch between major and minor returns 400', async () => {
      const next = jest.fn();
      jest.spyOn(rfqIngestionService, 'canonicalMajor').mockReturnValue('Pumps & Motors');
      jest.spyOn(rfqIngestionService, 'isMinorUnderMajor').mockReturnValue(false);

      // Minor without major
      const resMinorOnly = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            minorCategory: 'Centrifugal Pumps',
            lineItems: [{ itemName: 'Item 1' }],
          },
        },
        resMinorOnly,
        next
      );
      expect(resMinorOnly.statusCode).toBe(400);

      // Minor not under major
      const resMismatch = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            category: 'Pumps & Motors',
            majorCategory: 'Pumps & Motors',
            minorCategory: 'Invalid Minor',
            lineItems: [{ itemName: 'Item 1' }],
          },
        },
        resMismatch,
        next
      );
      expect(resMismatch.statusCode).toBe(400);

      // Line item targetDate in the past
      const resPastDate = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            lineItems: [{ itemName: 'Item 1', targetDate: '2020-01-01' }],
          },
        },
        resPastDate,
        next
      );
      expect(resPastDate.statusCode).toBe(400);

      // Line item with invalid majorCategory
      rfqIngestionService.canonicalMajor.mockReturnValueOnce(null);
      const resBadMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            lineItems: [{ itemName: 'Item 1', majorCategory: 'Unknown Major' }],
          },
        },
        resBadMajor,
        next
      );
      expect(resBadMajor.statusCode).toBe(400);

      // Line item minorCategory without major
      const resLineMinorNoMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            lineItems: [{ itemName: 'Item 1', minorCategory: 'Centrifugal Pumps' }],
          },
        },
        resLineMinorNoMajor,
        next
      );
      expect(resLineMinorNoMajor.statusCode).toBe(400);

      // Line item minorCategory not under major
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(false);
      const resLineMismatch = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test RFQ',
            lineItems: [{ itemName: 'Item 1', majorCategory: 'Pumps & Motors', minorCategory: 'Wrong Minor' }],
          },
        },
        resLineMismatch,
        next
      );
      expect(resLineMismatch.statusCode).toBe(400);

      rfqIngestionService.canonicalMajor.mockRestore();
      rfqIngestionService.isMinorUnderMajor.mockRestore();
    });

    test('createRFQ post-creation warning catches and refundFreeRFQ on failure', async () => {
      const next = jest.fn();
      jest.spyOn(rfqIngestionService, 'canonicalMajor').mockReturnValue('Pumps & Motors');
      jest.spyOn(rfqIngestionService, 'isMinorUnderMajor').mockReturnValue(true);

      // V0 augmentV0AssignmentsFromDB warning catch
      const createdV0 = {
        id: 'rfq-v0-created',
        rfqNumber: 'RFQ-V0-CR',
        sourcingMode: 'mode_0',
        deadline: '2027-01-01',
        lineItems: [{ itemName: 'Pump' }],
      };
      jest.spyOn(storeService, 'createRFQ').mockReturnValue(createdV0);
      jest.spyOn(storeService, 'augmentV0AssignmentsFromDB').mockRejectedValue(new Error('augment error'));
      jest.spyOn(mailerService, 'sendRequisitionNotificationEmail').mockResolvedValue(true);
      jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockImplementation(() => { throw new Error('mailer warning'); });

      const priorGatewayAddress = process.env.EMAIL_GATEWAY_ADDRESS;
      process.env.EMAIL_GATEWAY_ADDRESS = 'intake@procucev.com';
      const resV0 = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'V0 RFQ',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2027-10-10',
            deliveryLocation: 'Navi Mumbai Plant',
            deliveryPincode: '400701',
            sourcingMode: 'mode_0',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
            source: 'email_gateway',
            buyerEmail: 'b@test.com',
          },
        },
        resV0,
        next
      );
      expect(resV0.statusCode).toBe(201);

      // No gateway address configured: the email-gateway RFQ is refused before it is saved.
      if (priorGatewayAddress === undefined) delete process.env.EMAIL_GATEWAY_ADDRESS;
      else process.env.EMAIL_GATEWAY_ADDRESS = priorGatewayAddress;
      const noGatewayCreateSpy = jest.spyOn(storeService, 'createRFQDurably');
      noGatewayCreateSpy.mockClear();
      const resNoGateway = mockRes();
      const savedGatewayAddress = process.env.EMAIL_GATEWAY_ADDRESS;
      delete process.env.EMAIL_GATEWAY_ADDRESS;
      try {
        await rfqController.createRFQ(
          {
            body: {
              title: 'V0 RFQ',
              category: 'Pumps & Motors',
              targetDeliveryDate: '2027-10-10',
              deliveryLocation: 'Navi Mumbai Plant',
              deliveryPincode: '400701',
              sourcingMode: 'mode_0',
              lineItems: [{ ...COMPLETE_LINE_ITEM }],
              source: 'email_gateway',
              buyerEmail: 'b@test.com',
            },
          },
          resNoGateway,
          next
        );
      } finally {
        if (savedGatewayAddress !== undefined) process.env.EMAIL_GATEWAY_ADDRESS = savedGatewayAddress;
      }
      expect(resNoGateway.statusCode).toBe(503);
      expect(resNoGateway.data).toMatchObject({ success: false, status: 'not_configured' });
      expect(noGatewayCreateSpy).not.toHaveBeenCalled();
      noGatewayCreateSpy.mockRestore();

      // V2 resolveProcucevVendorCountFromDB count elevation and error catch
      const createdV2 = {
        id: 'rfq-v2-created',
        rfqNumber: 'RFQ-V2-CR',
        sourcingMode: 'mode_2',
        procucevVendorCount: 2,
        lineItems: [{ itemName: 'Pump' }],
      };
      storeService.createRFQ.mockReturnValue(createdV2);
      jest.spyOn(storeService, 'resolveProcucevVendorCountFromDB').mockResolvedValue(5);

      const resV2 = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'V2 RFQ',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2027-10-10',
            deliveryLocation: 'Navi Mumbai Plant',
            deliveryPincode: '400701',
            sourcingMode: 'mode_2',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
        },
        resV2,
        next
      );
      expect(resV2.statusCode).toBe(201);
      expect(resV2.data.data.procucevVendorCount).toBe(5);

      // resolveProcucevVendorCountFromDB throwing error
      storeService.resolveProcucevVendorCountFromDB.mockRejectedValue(new Error('resolve db err'));
      const resV2Err = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'V2 RFQ',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2027-10-10',
            deliveryLocation: 'Navi Mumbai Plant',
            deliveryPincode: '400701',
            sourcingMode: 'mode_2',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
        },
        resV2Err,
        next
      );
      expect(resV2Err.statusCode).toBe(201);

      // The store owns credit consumption; the controller must not run a second debit/refund pair.
      const buyerAcc = { id: 'buyer-refund-1', remainingFreeRFQs: 5, subscriptionPlan: 'free' };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(buyerAcc);
      const consumeSpy = jest.spyOn(storeService, 'consumeRFQCreditIfApplicable').mockReturnValue({ consumed: true });
      const refundSpy = jest.spyOn(storeService, 'refundFreeRFQ').mockImplementation(() => {});
      jest.spyOn(storeService, 'createRFQDurably').mockRejectedValue(new Error('create throw'));

      const resFail = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Failing RFQ',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2027-10-10',
            deliveryLocation: 'Navi Mumbai Plant',
            deliveryPincode: '400701',
            sourcingMode: 'mode_1',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
            buyerEmail: 'fail@buyer.com',
          },
          user: { role: 'buyer', email: 'fail@buyer.com' },
        },
        resFail,
        next
      );
      expect(consumeSpy).not.toHaveBeenCalled();
      expect(refundSpy).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.any(Error));
    });
  });

  describe('Email gateway, attachments, and staging', () => {
    test('getEmailGatewayStatus and pollEmailGateway coverage', async () => {
      const next = jest.fn();

      // getEmailGatewayStatus success and catch
      jest.spyOn(emailGatewayService, 'getStatus').mockResolvedValue({ enabled: true });
      const resStatus = mockRes();
      await rfqController.getEmailGatewayStatus({}, resStatus, next);
      expect(resStatus.statusCode).toBe(200);
      expect(resStatus.data.data.enabled).toBe(true);

      emailGatewayService.getStatus.mockRejectedValue(new Error('stat err'));
      await rfqController.getEmailGatewayStatus({}, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // pollEmailGateway: skipped, error, success, and catch
      jest.spyOn(emailGatewayService, 'pollOnce').mockResolvedValue({ skipped: true, reason: 'Off' });
      const resSkip = mockRes();
      await rfqController.pollEmailGateway({}, resSkip, next);
      expect(resSkip.statusCode).toBe(409);

      emailGatewayService.pollOnce.mockResolvedValue({ error: 'Gateway down' });
      const resErr = mockRes();
      await rfqController.pollEmailGateway({}, resErr, next);
      expect(resErr.statusCode).toBe(502);

      emailGatewayService.pollOnce.mockResolvedValue({ considered: 2, ingested: 2, pending: 0 });
      const resOk = mockRes();
      await rfqController.pollEmailGateway({ user: { email: 'b@test.com' } }, resOk, next);
      expect(resOk.statusCode).toBe(200);

      emailGatewayService.pollOnce.mockRejectedValue(new Error('poll err'));
      await rfqController.pollEmailGateway({}, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      emailGatewayService.getStatus.mockRestore();
      emailGatewayService.pollOnce.mockRestore();
    });

    test('stageExtractionDocument buffer check, sizes, and catch', async () => {
      const next = jest.fn();

      // Not buffer
      const resBad = mockRes();
      await rfqController.stageExtractionDocument({ body: null, headers: {} }, resBad, next);
      expect(resBad.statusCode).toBe(400);

      // TOO_LARGE
      jest.spyOn(extractionStagingService, 'stage').mockResolvedValue({ status: 'TOO_LARGE' });
      const resLarge = mockRes();
      await rfqController.stageExtractionDocument({ body: Buffer.from('data'), query: {}, headers: {} }, resLarge, next);
      expect(resLarge.statusCode).toBe(413);

      // Not SAVED
      extractionStagingService.stage.mockResolvedValue({ status: 'ERROR', error: 'Storage failed' });
      const resNotSaved = mockRes();
      await rfqController.stageExtractionDocument({ body: Buffer.from('data'), query: {}, headers: {} }, resNotSaved, next);
      expect(resNotSaved.statusCode).toBe(502);

      // SAVED
      extractionStagingService.stage.mockResolvedValue({ status: 'SAVED', key: 'stage-key-1', size: 100 });
      const resSaved = mockRes();
      await rfqController.stageExtractionDocument({ body: Buffer.from('data'), query: {}, headers: {} }, resSaved, next);
      expect(resSaved.statusCode).toBe(200);
      expect(resSaved.data.data.key).toBe('stage-key-1');

      // Catch
      extractionStagingService.stage.mockRejectedValue(new Error('stage err'));
      await rfqController.stageExtractionDocument({ body: Buffer.from('data'), query: {}, headers: {} }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      extractionStagingService.stage.mockRestore();
    });

    test('uploadRFQAttachment and downloadRFQAttachment coverage', async () => {
      const next = jest.fn();

      // uploadRFQAttachment validation error
      const resBad = mockRes();
      await rfqController.uploadRFQAttachment({ body: {} }, resBad, next);
      expect(resBad.statusCode).toBe(400);

      // status WRITE_FAILED and INVALID_TYPE
      jest.spyOn(rfqAttachmentService, 'saveAttachment').mockResolvedValue({
        status: rfqAttachmentService.ATTACHMENT_STATUS.WRITE_FAILED,
      });
      const resWriteFail = mockRes();
      await rfqController.uploadRFQAttachment({ body: { fileName: 'test.pdf', mimeType: 'application/pdf', content: 'base64' } }, resWriteFail, next);
      expect(resWriteFail.statusCode).toBe(500);

      rfqAttachmentService.saveAttachment.mockResolvedValue({
        status: 'UNSUPPORTED_TYPE',
      });
      const resUnsup = mockRes();
      await rfqController.uploadRFQAttachment({ body: { fileName: 'test.exe', mimeType: 'application/x-msdownload', content: 'base64' } }, resUnsup, next);
      expect(resUnsup.statusCode).toBe(422);

      // downloadRFQAttachment 404, success, and catch
      jest.spyOn(rfqAttachmentService, 'loadAttachment').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.downloadRFQAttachment({ params: { attachmentId: 'att-none' } }, res404, next);
      expect(res404.statusCode).toBe(404);

      rfqAttachmentService.loadAttachment.mockResolvedValue({
        meta: { mimeType: 'application/pdf', fileName: 'sample.pdf' },
        content: Buffer.from('pdf data'),
      });
      // G-23: Unauthenticated/unlinked attachment fails closed with 404 even when blob exists.
      const resUnlinked = mockRes();
      await rfqController.downloadRFQAttachment({ params: { attachmentId: 'att-1' } }, resUnlinked, next);
      expect(resUnlinked.statusCode).toBe(404);

      // Authenticated admin with customMetadata-linked RFQ streams the attachment.
      rfqAttachmentService.loadAttachment.mockResolvedValue({
        meta: { mimeType: 'application/pdf', fileName: 'sample.pdf', customMetadata: { rfqId: 'rfq-att-1' } },
        content: Buffer.from('pdf data'),
      });
      const rfqSpy = jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce({ id: 'rfq-att-1', attachments: [{ id: 'att-1' }] });
      const resStream = mockRes();
      await rfqController.downloadRFQAttachment(
        { params: { attachmentId: 'att-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
        resStream,
        next
      );
      expect(resStream.headers['Content-Type']).toBe('application/pdf');

      rfqSpy.mockResolvedValueOnce({ id: 'rfq-att-1', attachments: [{ id: 'att-1' }] });
      rfqAttachmentService.loadAttachment.mockRejectedValue(new Error('load err'));
      await rfqController.downloadRFQAttachment(
        { params: { attachmentId: 'att-1' }, user: { role: 'admin', email: 'admin@procucev.com' } },
        mockRes(),
        next
      );
      rfqSpy.mockRestore();
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      rfqAttachmentService.saveAttachment.mockRestore();
      rfqAttachmentService.loadAttachment.mockRestore();
    });

    test('uploadQuoteAttachment and downloadQuoteAttachment branches', async () => {
      const next = jest.fn();

      // uploadQuoteAttachment role guard
      const resNonVendor = mockRes();
      await rfqController.uploadQuoteAttachment({ user: { role: 'buyer', email: 'b@test.com' } }, resNonVendor, next);
      expect(resNonVendor.statusCode).toBe(403);

      // uploadQuoteAttachment 404 when rfq or vendor missing
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.uploadQuoteAttachment({ user: { role: 'vendor', email: 'v@test.com' }, params: { id: 'rfq-none' } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // uploadQuoteAttachment status handling
      const rfq = { id: 'rfq-att-1' };
      const vendor = { id: 'v-att-1', email: 'v@test.com' };
      storeService.getRFQByIdAsync.mockResolvedValue(rfq);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);

      jest.spyOn(quoteAttachmentService, 'saveQuoteAttachment').mockResolvedValue({
        status: rfqAttachmentService.ATTACHMENT_STATUS.WRITE_FAILED,
      });
      const resFail = mockRes();
      await rfqController.uploadQuoteAttachment(
        { user: { role: 'vendor', id: 'v-att-1', email: 'v@test.com' }, params: { id: 'rfq-att-1' }, body: {} },
        resFail,
        next
      );
      expect(resFail.statusCode).toBe(500);

      quoteAttachmentService.saveQuoteAttachment.mockResolvedValue({
        status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED,
        attachment: { id: 'quote-att-1' },
      });
      const resSaved = mockRes();
      await rfqController.uploadQuoteAttachment(
        { user: { role: 'vendor', id: 'v-att-1', email: 'v@test.com' }, params: { id: 'rfq-att-1' }, body: {} },
        resSaved,
        next
      );
      expect(resSaved.statusCode).toBe(201);

      // downloadQuoteAttachment 404 when RFQ missing
      storeService.getRFQByIdAsync.mockResolvedValue(null);
      const resDl404 = mockRes();
      await rfqController.downloadQuoteAttachment({ params: { id: 'rfq-none' } }, resDl404, next);
      expect(resDl404.statusCode).toBe(404);

      // downloadQuoteAttachment 403 when buyer accesses during 48 hour window
      storeService.getRFQByIdAsync.mockResolvedValue(rfq);
      jest.spyOn(storeService, 'isWithin48HourWindow').mockReturnValue(true);
      const resDl403 = mockRes();
      await rfqController.downloadQuoteAttachment({ user: { role: 'admin' }, params: { id: 'rfq-att-1' } }, resDl403, next);
      expect(resDl403.statusCode).toBe(404); // attachmentId undefined so quote not found -> 404

      // downloadQuoteAttachment 404 when attachment not found on quote
      rfq.quotes = [{ vendorId: 'v-att-1', attachments: [] }];
      const resNoQuote = mockRes();
      await rfqController.downloadQuoteAttachment({ user: { role: 'admin' }, params: { id: 'rfq-att-1', attachmentId: 'att-missing' } }, resNoQuote, next);
      expect(resNoQuote.statusCode).toBe(404);

      // downloadQuoteAttachment vendor role access control
      rfq.quotes = [{ vendorId: 'v-other', attachments: [{ id: 'att-found' }] }];
      const resVendorMismatch = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'vendor', id: 'v-att-1', email: 'v@test.com' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' } },
        resVendorMismatch,
        next
      );
      expect(resVendorMismatch.statusCode).toBe(404);

      // downloadQuoteAttachment success
      rfq.quotes = [{ vendorId: 'v-att-1', attachments: [{ id: 'att-found' }] }];
      jest.spyOn(quoteAttachmentService, 'loadQuoteAttachment').mockResolvedValue({
        access: { rfqId: 'rfq-att-1', vendorId: 'v-att-1' },
        meta: { mimeType: 'application/pdf', fileName: 'quote.pdf' },
        content: Buffer.from('quote pdf'),
      });
      const resDlOk = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'admin' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' } },
        resDlOk,
        next
      );
      expect(resDlOk.headers['Content-Type']).toBe('application/pdf');
      expect(resDlOk.headers['Content-Disposition']).toBe('attachment; filename="quote.pdf"');

      // downloadQuoteAttachment inline view mode (?inline=true) + unsealed vs 48h sealed buyer check
      const resInlineOk = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'vendor', id: 'v-att-1', email: 'v@test.com' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' }, query: { inline: 'true' } },
        resInlineOk,
        next
      );
      expect(resInlineOk.headers['Content-Type']).toBe('application/pdf');
      expect(resInlineOk.headers['Content-Disposition']).toBe('inline; filename="quote.pdf"');

      rfq.buyerAccountId = 'ba-1';
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'ba-1' });
      const resBuyerSealed = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'buyer', buyerAccountId: 'ba-1', email: 'b@test.com' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' }, query: { inline: '1' } },
        resBuyerSealed,
        next
      );
      expect(resBuyerSealed.statusCode).toBe(403);

      // Mode 0 attachment download: blocked while open, allowed once closed
      rfq.sourcingMode = 'mode_0';
      rfq.status = 'Quotes Received';
      const resM0OpenDl = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'buyer', buyerAccountId: 'ba-1', email: 'b@test.com' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' } },
        resM0OpenDl,
        next
      );
      expect(resM0OpenDl.statusCode).toBe(403);

      rfq.status = 'Closed';
      const resM0ClosedDl = mockRes();
      await rfqController.downloadQuoteAttachment(
        { user: { role: 'buyer', buyerAccountId: 'ba-1', email: 'b@test.com' }, params: { id: 'rfq-att-1', attachmentId: 'att-found' } },
        resM0ClosedDl,
        next
      );
      expect(resM0ClosedDl.statusCode).toBe(200);
      expect(resM0ClosedDl.headers['Content-Disposition']).toBe('attachment; filename="quote.pdf"');

      storeService.ensureBuyerAccountForUser.mockRestore();

      storeService.getRFQByIdAsync.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.isWithin48HourWindow.mockRestore();
      quoteAttachmentService.saveQuoteAttachment.mockRestore();
      quoteAttachmentService.loadQuoteAttachment.mockRestore();
    });
  });

  describe('updateRFQ and extendRFQ comprehensive branches', () => {
    test('updateRFQ vendor role guard, invalid categories, line items, and Parsing transition', async () => {
      const next = jest.fn();
      const vendor = { id: 'v-vendor-update', email: 'v@update.com' };
      const rfq = {
        id: 'rfq-update-1',
        category: 'Pumps & Motors',
        status: 'Parsing',
        extractedEntities: [],
        assignedVendors: [],
      };
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(rfq);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);

      // Vendor role guard
      const resVendor = mockRes();
      await rfqController.updateRFQ({ params: { id: 'rfq-update-1' }, user: { role: 'vendor', email: 'v@update.com' } }, resVendor, next);
      expect(resVendor.statusCode).toBe(403);

      // Target delivery date in past
      const resPast = mockRes();
      await rfqController.updateRFQ(
        { params: { id: 'rfq-update-1' }, body: { targetDeliveryDate: '2020-01-01' }, user: { role: 'admin' } },
        resPast,
        next
      );
      expect(resPast.statusCode).toBe(400);

      // Declared minor without major
      rfq.category = null;
      rfq.majorCategory = null;
      const resMinorNoMajor = mockRes();
      await rfqController.updateRFQ(
        { params: { id: 'rfq-update-1' }, body: { minorCategory: 'Centrifugal Pumps' }, user: { role: 'admin' } },
        resMinorNoMajor,
        next
      );
      expect(resMinorNoMajor.statusCode).toBe(400);

      // ExtractedEntities past targetDate
      rfq.category = 'Pumps & Motors';
      const resItemPast = mockRes();
      await rfqController.updateRFQ(
        { params: { id: 'rfq-update-1' }, body: { extractedEntities: [{ itemName: 'Pump', targetDate: '2020-01-01' }] }, user: { role: 'admin' } },
        resItemPast,
        next
      );
      expect(resItemPast.statusCode).toBe(400);

      // ExtractedEntities minor category without major category
      const resItemNoMajor = mockRes();
      await rfqController.updateRFQ(
        { params: { id: 'rfq-update-1' }, body: { extractedEntities: [{ itemName: 'Pump', minorCategory: 'Centrifugal Pumps' }] }, user: { role: 'admin' } },
        resItemNoMajor,
        next
      );
      expect(resItemNoMajor.statusCode).toBe(400);

      // Status transition from Parsing to Quotes Pending when vendors assigned
      jest.spyOn(storeService, 'updateRFQDurably').mockResolvedValue({ ...rfq, status: 'Quotes Pending' });
      const resOk = mockRes();
      await rfqController.updateRFQ(
        { params: { id: 'rfq-update-1' }, body: { assignedVendors: [{ id: 'v-1' }] }, user: { role: 'admin' } },
        resOk,
        next
      );
      expect(resOk.statusCode).toBe(200);

      // storeService.updateRFQDurably returning null
      storeService.updateRFQDurably.mockResolvedValue(null);
      const resNull = mockRes();
      await rfqController.updateRFQ({ params: { id: 'rfq-update-1' }, body: {}, user: { role: 'admin' } }, resNull, next);
      expect(resNull.statusCode).toBe(404);

      storeService.updateRFQDurably.mockRejectedValueOnce(Object.assign(new Error('database unavailable'), { statusCode: 503 }));
      await rfqController.updateRFQ({ params: { id: 'rfq-update-1' }, body: { title: 'Storage failure' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.objectContaining({ statusCode: 503 }));

      storeService.getRFQById.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.updateRFQDurably.mockRestore();
    });

    test('extendRFQ 404, invalid payload, failure reason, and success', async () => {
      const next = jest.fn();

      // 404
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.extendRFQ({ params: { id: 'rfq-none' }, user: { role: 'admin' } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // Invalid payload
      storeService.getRFQByIdAsync.mockResolvedValue({ id: 'rfq-ext-1' });
      const resBad = mockRes();
      await rfqController.extendRFQ({ params: { id: 'rfq-ext-1' }, body: { days: 'invalid' }, user: { role: 'admin' } }, resBad, next);
      expect(resBad.statusCode).toBe(400);

      // extendRFQ returns failure
      jest.spyOn(storeService, 'extendRFQDurably').mockResolvedValue({ success: false, reason: 'ALREADY_EXTENDED', error: 'Already extended' });
      const resFail = mockRes();
      await rfqController.extendRFQ({ params: { id: 'rfq-ext-1' }, body: { days: 1 }, user: { role: 'admin' } }, resFail, next);
      expect(resFail.statusCode).toBe(400);

      // extendRFQ returns success
      storeService.extendRFQDurably.mockResolvedValue({
        success: true,
        rfq: { id: 'rfq-ext-1', closingDeadline: '2026-12-01' },
      });
      const resOk = mockRes();
      await rfqController.extendRFQ({ params: { id: 'rfq-ext-1' }, body: { days: 1 }, user: { role: 'admin', email: 'b@test.com' } }, resOk, next);
      expect(resOk.statusCode).toBe(200);
      expect(storeService.getRFQByIdAsync).toHaveBeenCalledWith('rfq-ext-1');

      storeService.getRFQByIdAsync.mockRestore();
      storeService.extendRFQDurably.mockRestore();
    });
  });

  describe('addQuote and downloadRFQ branches', () => {
    test('addQuote attachment validation, unlock check, credits, and catch block', async () => {
      const next = jest.fn();
      const vendor = { id: 'v-quote-1', name: 'Vendor 1', email: 'v@quote.com' };
      const rfq = { id: 'rfq-quote-1', sourcingMode: 'mode_0' };

      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);

      // Attachments not an array
      const resNotArr = mockRes();
      await rfqController.addQuote(
        { user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' }, params: { id: 'rfq-quote-1' }, body: { attachments: 'bad' } },
        resNotArr,
        next
      );
      expect(resNotArr.statusCode).toBe(400);

      // Attachments > 5
      const resTooMany = mockRes();
      await rfqController.addQuote(
        {
          user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' },
          params: { id: 'rfq-quote-1' },
          body: { attachments: Array.from({ length: 6 }, (_, i) => ({ id: `att-${i}` })) },
        },
        resTooMany,
        next
      );
      expect(resTooMany.statusCode).toBe(400);

      // Missing unitPrice
      const resNoPrice = mockRes();
      await rfqController.addQuote(
        { user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' }, params: { id: 'rfq-quote-1' }, body: {} },
        resNoPrice,
        next
      );
      expect(resNoPrice.statusCode).toBe(400);

      // Mode 0 locked RFQ without unlimited access
      jest.spyOn(storeService, 'isRfqUnlockedForVendor').mockReturnValue(false);
      const resLocked = mockRes();
      await rfqController.addQuote(
        { user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' }, params: { id: 'rfq-quote-1' }, body: { unitPrice: 100 } },
        resLocked,
        next
      );
      expect(resLocked.statusCode).toBe(403);
      expect(resLocked.data.downloadRequired).toBe(true);

      // Exhausted credits without unlimited access
      storeService.isRfqUnlockedForVendor.mockReturnValue(true);
      jest.spyOn(storeService, 'checkVendorQuotationEligibility').mockReturnValue({ eligible: false, freeCreditsRemaining: 0, subscriptionPlan: 'free' });
      const resExhausted = mockRes();
      await rfqController.addQuote(
        { user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' }, params: { id: 'rfq-quote-1' }, body: { unitPrice: 100 } },
        resExhausted,
        next
      );
      expect(resExhausted.statusCode).toBe(403);
      expect(resExhausted.data.upgradeRequired).toBe(true);

      // Invalid bid document from different RFQ
      storeService.checkVendorQuotationEligibility.mockReturnValue({ eligible: true });
      jest.spyOn(quoteAttachmentService, 'loadQuoteAttachment').mockResolvedValue({
        access: { rfqId: 'rfq-diff', vendorId: 'v-quote-1' },
      });
      const resBadDoc = mockRes();
      await rfqController.addQuote(
        {
          user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' },
          params: { id: 'rfq-quote-1' },
          body: { unitPrice: 100, attachments: [{ id: 'att-1' }] },
        },
        resBadDoc,
        next
      );
      expect(resBadDoc.statusCode).toBe(400);

      // addQuoteToRFQ returns null
      quoteAttachmentService.loadQuoteAttachment.mockResolvedValue({
        access: { rfqId: 'rfq-quote-1', vendorId: 'v-quote-1' },
        meta: { id: 'att-1', fileName: 'bid.pdf' },
      });
      jest.spyOn(storeService, 'addQuoteToRFQ').mockReturnValue(null);
      const resNull = mockRes();
      await rfqController.addQuote(
        {
          user: { role: 'vendor', id: 'v-quote-1', email: 'v@quote.com' },
          params: { id: 'rfq-quote-1' },
          body: { unitPrice: 100, attachments: [{ id: 'att-1' }] },
        },
        resNull,
        next
      );
      expect(resNull.statusCode).toBe(404);

      storeService.getRFQByIdAsync.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.isRfqUnlockedForVendor.mockRestore();
      storeService.checkVendorQuotationEligibility.mockRestore();
      quoteAttachmentService.loadQuoteAttachment.mockRestore();
      storeService.addQuoteToRFQ.mockRestore();
    });

    test('downloadRFQ and generateEmailPreview exhaustion and non-vendor download', async () => {
      const next = jest.fn();
      const rfq = { id: 'rfq-dl-1', rfqNumber: 'RFQ-DL-1' };
      const vendor = { id: 'v-dl-1', email: 'v@dl.com', rfqDownloadsUsed: 5 };

      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(rfq);
      jest.spyOn(storeService, 'getVendorById').mockReturnValue(vendor);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);
      jest.spyOn(storeService, 'updateVendor').mockReturnValue(true);

      // downloadRFQ credits exhausted
      jest.spyOn(storeService, 'unlockRFQForVendor').mockResolvedValue({
        success: false,
        creditsExhausted: true,
        freeCreditsRemaining: 0,
        error: 'Credits exhausted',
      });
      const resDlEx = mockRes();
      await rfqController.downloadRFQ(
        { user: { role: 'vendor', id: 'v-dl-1', email: 'v@dl.com' }, params: { id: 'rfq-dl-1' } },
        resDlEx,
        next
      );
      expect(resDlEx.statusCode).toBe(403);

      // downloadRFQ for non-vendor (buyer)
      const resDlBuyer = mockRes();
      await rfqController.downloadRFQ(
        { user: { role: 'admin' }, params: { id: 'rfq-dl-1' } },
        resDlBuyer,
        next
      );
      expect(resDlBuyer.statusCode).toBe(200);

      // G-86: generateEmailPreview is strictly read-only and must never deduct/unlock credits on GET.
      storeService.unlockRFQForVendor.mockClear();
      const resPrevEx = mockRes();
      await rfqController.generateEmailPreview(
        { user: { role: 'vendor', id: 'v-dl-1', email: 'v@dl.com' }, params: { id: 'rfq-dl-1' }, query: {} },
        resPrevEx,
        next
      );
      expect(resPrevEx.statusCode).toBe(200);
      expect(storeService.unlockRFQForVendor).not.toHaveBeenCalled();

      // Permission failures and missing durable unlock state must not return an RFQ payload.
      storeService.unlockRFQForVendor.mockResolvedValue({
        success: false,
        unauthorized: true,
        error: 'You do not have permission to access this RFQ.',
      });
      const resDenied = mockRes();
      await rfqController.downloadRFQ(
        { user: { role: 'vendor', id: 'v-dl-1', email: 'v@dl.com' }, params: { id: 'rfq-dl-1' } },
        resDenied,
        next
      );
      expect(resDenied.statusCode).toBe(403);
      expect(resDenied.data).toMatchObject({ success: false, error: 'You do not have permission to access this RFQ.' });

      storeService.unlockRFQForVendor.mockResolvedValue({ success: false, notFound: true, error: 'RFQ is unavailable.' });
      const resMissingUnlock = mockRes();
      await rfqController.downloadRFQ(
        { user: { role: 'vendor', id: 'v-dl-1', email: 'v@dl.com' }, params: { id: 'rfq-dl-1' } },
        resMissingUnlock,
        next
      );
      expect(resMissingUnlock.statusCode).toBe(404);

      storeService.unlockRFQForVendor.mockResolvedValue(null);
      const resUnknownFailure = mockRes();
      await rfqController.downloadRFQ(
        { user: { role: 'vendor', id: 'v-dl-1', email: 'v@dl.com' }, params: { id: 'rfq-dl-1' } },
        resUnknownFailure,
        next
      );
      expect(resUnknownFailure.statusCode).toBe(503);

      storeService.getRFQByIdAsync.mockRestore();
      storeService.getRFQById.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.updateVendor.mockRestore();
      storeService.unlockRFQForVendor.mockRestore();
    });

    test('rejects downloadRFQ, generateEmailPreview, and addQuote for Closed and Expired RFQs without deducting credits', async () => {
      const next = jest.fn();
      const unlockSpy = jest.spyOn(storeService, 'unlockRFQForVendor').mockResolvedValue({ success: true });
      const quoteSpy = jest.spyOn(storeService, 'submitVendorQuoteDurably').mockResolvedValue({ success: true });
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-closed-1', email: 'v@closed.com' });
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);

      for (const status of ['Closed', 'Expired']) {
        const closedRfq = { id: `rfq-${status.toLowerCase()}`, rfqNumber: `RFQ-${status}`, status };
        jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(closedRfq);
        jest.spyOn(storeService, 'getRFQById').mockReturnValue(closedRfq);

        const resDl = mockRes();
        await rfqController.downloadRFQ(
          { user: { role: 'vendor', id: 'v-closed-1', email: 'v@closed.com' }, params: { id: closedRfq.id } },
          resDl,
          next
        );
        expect(resDl.statusCode).toBe(400);
        expect(resDl.data).toMatchObject({ success: false, closed: true });

        const resPreview = mockRes();
        await rfqController.generateEmailPreview(
          { user: { role: 'vendor', id: 'v-closed-1', email: 'v@closed.com' }, params: { id: closedRfq.id }, query: {} },
          resPreview,
          next
        );
        expect(resPreview.statusCode).toBe(400);
        expect(resPreview.data).toMatchObject({ success: false, closed: true });

        const resQuote = mockRes();
        await rfqController.addQuote(
          {
            user: { role: 'vendor', id: 'v-closed-1', email: 'v@closed.com' },
            params: { id: closedRfq.id },
            body: { unitPrice: 1000, totalPrice: 1000, leadTimeDays: 5 },
          },
          resQuote,
          next
        );
        expect(resQuote.statusCode).toBe(400);
        expect(resQuote.data).toMatchObject({ success: false, closed: true });
      }

      expect(unlockSpy).not.toHaveBeenCalled();
      expect(quoteSpy).not.toHaveBeenCalled();

      storeService.getRFQByIdAsync.mockRestore();
      storeService.getRFQById.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      unlockSpy.mockRestore();
      quoteSpy.mockRestore();
    });
  });

  describe('addInquiry and replyInquiry comprehensive suite', () => {
    test('addInquiry validations, dispatch, and error handling', async () => {
      const next = jest.fn();

      // Missing message
      const resNoMsg = mockRes();
      await rfqController.addInquiry({ params: { id: 'rfq-1' }, body: {} }, resNoMsg, next);
      expect(resNoMsg.statusCode).toBe(400);

      // 404
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.addInquiry({ params: { id: 'rfq-1' }, body: { message: 'Question' } }, res404, next);
      expect(res404.statusCode).toBe(404);

      // Fallback to rfqNumber when id is not found. A public (Mode 0) RFQ, so the vendor may open it.
      const rfqFallback = { id: 'rfq-1', rfqNumber: 'RFQ-001', title: 'Pumps RFQ', sourcingMode: 'mode_0' };
      storeService.getRFQByIdAsync.mockImplementation(async (targetId) => targetId === 'RFQ-001' ? rfqFallback : null);
      jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue({
        inquiry: { id: 'inq-fb', message: 'Question' },
        updatedRfq: rfqFallback,
      });
      const resFb = mockRes();
      await rfqController.addInquiry(
        {
          params: { id: 'opp-unknown' },
          body: { message: 'Question', rfqNumber: 'RFQ-001' },
          user: { role: 'vendor', id: 'v-1' },
          _resolvedVendor: { id: 'v-1', email: 'v-1@test.com' },
        },
        resFb,
        next
      );
      expect(resFb.statusCode).toBe(201);
      storeService.addInquiryToRFQ.mockRestore();

      // addInquiryToRFQ returns null
      const rfq = { id: 'rfq-1', rfqNumber: 'RFQ-001', title: 'Pumps RFQ', sourcingMode: 'mode_0' };
      storeService.getRFQByIdAsync.mockResolvedValue(rfq);
      jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue(null);
      const resNull = mockRes();
      await rfqController.addInquiry({ params: { id: 'rfq-1' }, body: { message: 'Question' } }, resNull, next);
      expect(resNull.statusCode).toBe(404);

      // Success
      storeService.addInquiryToRFQ.mockReturnValue({
        inquiry: { id: 'inq-1', message: 'Question' },
        updatedRfq: rfq,
      });
      const mailSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue({ sent: true });
      const resOk = mockRes();
      await rfqController.addInquiry(
        {
          params: { id: 'rfq-1' },
          body: { message: 'Question', vendorEmail: 'v@test.com', vendorName: 'Vendor Name' },
          user: { role: 'vendor', id: 'v-1', email: 'v@test.com' },
          _resolvedVendor: { id: 'v-1', email: 'v@test.com' },
        },
        resOk,
        next
      );
      expect(resOk.statusCode).toBe(201);
      expect(resOk.data.data.id).toBe('inq-1');
      expect(mailSpy).toHaveBeenCalledWith('v@test.com', expect.objectContaining({ rfqNumber: 'RFQ-001' }));

      // Catch error
      storeService.getRFQByIdAsync.mockRejectedValue(new Error('inq err'));
      await rfqController.addInquiry({ params: { id: 'rfq-1' }, body: { message: 'Question' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQByIdAsync.mockRestore();
      storeService.addInquiryToRFQ.mockRestore();
      mailSpy.mockRestore();
    });

    test('addInquiry tracks Worker email delivery and logs provider refusal', async () => {
      const rfq = { id: 'rfq-inq-refused', rfqNumber: 'RFQ-INQ-REFUSED', title: 'Pumps RFQ', sourcingMode: 'mode_0' };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue({
        inquiry: { id: 'inq-refused', message: 'Question' },
        updatedRfq: rfq,
      });
      jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail')
        .mockResolvedValue({ sent: false, reason: 'provider_declined' });

      const previousWaitUntil = globalThis.__CF_WAIT_UNTIL__;
      const backgroundTasks = [];
      globalThis.__CF_WAIT_UNTIL__ = (task) => backgroundTasks.push(task);
      const loggerErrorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const response = mockRes();
      try {
        await rfqController.addInquiry(
          {
            params: { id: rfq.id },
            body: { message: 'Question', vendorEmail: 'vendor@example.com' },
            user: { role: 'vendor', id: 'vendor-inq', email: 'vendor@example.com' },
            _resolvedVendor: { id: 'vendor-inq', email: 'vendor@example.com' },
          },
          response,
          jest.fn()
        );
        await Promise.all(backgroundTasks);
      } finally {
        if (previousWaitUntil === undefined) delete globalThis.__CF_WAIT_UNTIL__;
        else globalThis.__CF_WAIT_UNTIL__ = previousWaitUntil;
      }

      expect(response.statusCode).toBe(201);
      expect(backgroundTasks).toHaveLength(1);
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        'Failed to send vendor inquiry acknowledgment email',
        expect.objectContaining({
          rfqNumber: rfq.rfqNumber,
          error: expect.objectContaining({
            code: 'EMAIL_DELIVERY_NOT_ACCEPTED',
            deliveryResultPresent: true,
          }),
        }),
        'RFQ_CONTROLLER'
      );
    });

    test('addInquiry dispatches a durable acknowledgement without sending a second direct email', async () => {
      const rfq = { id: 'rfq-inq-durable', rfqNumber: 'RFQ-INQ-DURABLE', title: 'Pumps RFQ', sourcingMode: 'mode_0' };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      const addInquirySpy = jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue({
        inquiry: { id: 'inq-durable', message: 'Question' },
        updatedRfq: rfq,
        acknowledgementOutboxEvent: { id: 'rfq-inquiry-outbox', status: 'pending' },
      });
      const dispatchSpy = jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs').mockResolvedValue({
        completedIds: ['rfq-inquiry-outbox'],
      });
      const directMailSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue({ sent: true });
      const previousWaitUntil = globalThis.__CF_WAIT_UNTIL__;
      const backgroundTasks = [];
      globalThis.__CF_WAIT_UNTIL__ = (task) => backgroundTasks.push(task);
      const response = mockRes();
      try {
        await rfqController.addInquiry(
          {
            params: { id: rfq.id },
            body: { message: 'Question', vendorEmail: 'vendor@example.com' },
            user: { role: 'vendor', id: 'vendor-inq', email: 'vendor@example.com' },
            _resolvedVendor: { id: 'vendor-inq', email: 'vendor@example.com' },
          },
          response,
          jest.fn()
        );
        await Promise.all(backgroundTasks);
      } finally {
        if (previousWaitUntil === undefined) delete globalThis.__CF_WAIT_UNTIL__;
        else globalThis.__CF_WAIT_UNTIL__ = previousWaitUntil;
      }

      expect(addInquirySpy).toHaveBeenCalledWith(rfq.id, expect.objectContaining({
        queueAcknowledgement: true,
      }));
      expect(response.statusCode).toBe(201);
      expect(response.data.acknowledgementStatus).toBe('queued');
      expect(dispatchSpy).toHaveBeenCalledWith(1, ['rfq-inquiry-outbox']);
      expect(directMailSpy).not.toHaveBeenCalled();
    });

    test('does not resend the acknowledgement when the inquiry message is a duplicate', async () => {
      const rfq = { id: 'rfq-inq-duplicate', rfqNumber: 'RFQ-INQ-DUPLICATE', title: 'Pumps RFQ', sourcingMode: 'mode_0' };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfq);
      jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue({
        inquiry: { id: 'inq-duplicate', message: 'Question' },
        updatedRfq: rfq,
        duplicate: true,
      });
      const dispatchSpy = jest.spyOn(eventOutboxService, 'dispatchDueEventOutboxJobs');
      const directMailSpy = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail');
      const response = mockRes();

      await rfqController.addInquiry(
        {
          params: { id: rfq.id },
          body: { message: 'Question', vendorEmail: 'vendor@example.com' },
          user: { role: 'vendor', id: 'vendor-inq', email: 'vendor@example.com' },
          _resolvedVendor: { id: 'vendor-inq', email: 'vendor@example.com' },
        },
        response,
        jest.fn()
      );

      expect(response.statusCode).toBe(201);
      expect(response.data.acknowledgementStatus).toBe('already_recorded');
      expect(dispatchSpy).not.toHaveBeenCalled();
      expect(directMailSpy).not.toHaveBeenCalled();
    });

    test('replyInquiry validations, success, and error handling', async () => {
      const next = jest.fn();

      // Missing reply
      const resNoReply = mockRes();
      await rfqController.replyInquiry({ params: { id: 'rfq-1', inquiryId: 'inq-1' }, body: {} }, resNoReply, next);
      expect(resNoReply.statusCode).toBe(400);

      // 404 RFQ
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(null);
      const res404 = mockRes();
      await rfqController.replyInquiry(
        { params: { id: 'rfq-1', inquiryId: 'inq-1' }, body: { reply: 'Answer' } },
        res404,
        next
      );
      expect(res404.statusCode).toBe(404);

      // Fallback to rfqNumber when id is not found for reply
      const rfqReplyFb = { id: 'rfq-1', rfqNumber: 'RFQ-REPLY-FB' };
      storeService.getRFQByIdAsync.mockImplementation(async (targetId) => targetId === 'RFQ-REPLY-FB' ? rfqReplyFb : null);
      jest.spyOn(storeService, 'replyToRFQInquiry').mockReturnValue({
        inquiry: { id: 'inq-1', reply: 'Answer' },
        updatedRfq: rfqReplyFb,
      });
      const resReplyFb = mockRes();
      await rfqController.replyInquiry(
        { params: { id: 'opp-unknown', inquiryId: 'inq-1' }, body: { reply: 'Answer', rfqNumber: 'RFQ-REPLY-FB' } },
        resReplyFb,
        next
      );
      expect(resReplyFb.statusCode).toBe(200);
      storeService.replyToRFQInquiry.mockRestore();

      // 404 inquiry not found on RFQ
      const rfq = { id: 'rfq-1' };
      storeService.getRFQByIdAsync.mockResolvedValue(rfq);
      jest.spyOn(storeService, 'replyToRFQInquiry').mockReturnValue(null);
      const resNull = mockRes();
      await rfqController.replyInquiry(
        { params: { id: 'rfq-1', inquiryId: 'inq-1' }, body: { reply: 'Answer' } },
        resNull,
        next
      );
      expect(resNull.statusCode).toBe(404);

      // Success
      storeService.replyToRFQInquiry.mockReturnValue({
        inquiry: { id: 'inq-1', reply: 'Answer' },
        updatedRfq: rfq,
      });
      const resOk = mockRes();
      await rfqController.replyInquiry(
        {
          params: { id: 'rfq-1', inquiryId: 'inq-1' },
          body: { reply: 'Answer' },
          user: { name: 'Lead Buyer', email: 'buyer@corp.com' },
        },
        resOk,
        next
      );
      expect(resOk.statusCode).toBe(200);
      expect(resOk.data.data.reply).toBe('Answer');

      // Catch error
      storeService.getRFQByIdAsync.mockRejectedValue(new Error('reply err'));
      await rfqController.replyInquiry(
        { params: { id: 'rfq-1', inquiryId: 'inq-1' }, body: { reply: 'Answer' } },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQByIdAsync.mockRestore();
      storeService.replyToRFQInquiry.mockRestore();
    });
  });

  describe('Comprehensive branch boost for rfqController', () => {
    test('getAllRFQs with summaryOnly = true formats mapped properties', async () => {
      const rfqs = [
        {
          id: 'rfq-sum-1',
          rfqNumber: 'RFQ-SUM-001',
          title: 'Summary Test',
          category: 'Pumps & Motors',
          status: 'Open',
          sourcingMode: 'mode_1',
          budget: 50000,
          createdAt: '2026-01-01',
          deadline: '2026-02-01',
          targetDeliveryDate: '2026-03-01',
          deliveryLocation: 'Mumbai',
          quotesCount: 1,
          buyerAccountId: 'acc-1',
          buyerAccountName: 'Acme',
          assignedVendors: [
            { vendorId: 'v-1', vendorName: 'V1', corporateEmail: 'v1@corp.test', status: 'Invited' },
            { vendorId: 'v-2', vendorName: 'V2', email: 'v2@direct.test', status: 'Invited' },
            { vendorId: 'v-3', vendorName: 'V3', status: 'Invited' },
          ],
          quotes: [{ id: 'q-1', vendorId: 'v-1', vendorName: 'V1', submittedAt: '2026-01-02', totalAmount: 45000 }],
        },
      ];
      jest.spyOn(storeService, 'getRFQs').mockReturnValue(rfqs);

      const req = { user: { role: 'buyer', email: 'b@test.com' }, query: { summary: 'true' } };
      const res = mockRes();
      await rfqController.getAllRFQs(req, res, jest.fn());

      expect(res.statusCode).toBe(200);
      expect(res.data.success).toBe(true);
      expect(res.data.data[0].id).toBe('rfq-sum-1');
      expect(res.data.data[0].assignedVendors[0].vendorName).toBe('V1');
      expect(res.data.data[0].assignedVendors[0].email).toBe('v1@corp.test');
      expect(res.data.data[0].assignedVendors[1].email).toBe('v2@direct.test');
      expect(res.data.data[0].assignedVendors[2].email).toBeNull();
      expect(res.data.data[0].quotes[0].id).toBe('q-1');
      storeService.getRFQs.mockRestore();
    });

    test('canVendorViewRfq via getRFQById with unlimited and V0/V2/V3 category rules', async () => {
      const next = jest.fn();

      // Unlimited download access vendor on non-private RFQ
      const rfqUnlimited = { id: 'rfq-unlim-view', sourcingMode: 'mode_1', buyerAccountId: 'b-unlim' };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfqUnlimited);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(false);
      jest.spyOn(storeService, 'isVendorPrivateToDifferentBuyer').mockReturnValue(false);

      const reqUnlimited = {
        params: { id: 'rfq-unlim-view' },
        user: { role: 'vendor', email: 'unlim@vendor.com', unlimitedRfqDownloads: true },
      };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({
        id: 'v-unlim',
        email: 'unlim@vendor.com',
        unlimitedRfqDownloads: true,
      });

      const resUnlimited = mockRes();
      await rfqController.getRFQById(reqUnlimited, resUnlimited, next);
      expect(resUnlimited.statusCode).toBe(200);

      // Vendor without majorCategory on V0 RFQ
      const rfqV0 = { id: 'rfq-v0-view', sourcingMode: 'mode_0' };
      storeService.getRFQByIdAsync.mockResolvedValue(rfqV0);
      jest.spyOn(storeService, '_rfqCategorySignals').mockReturnValue(['Pumps & Motors']);
      const reqV0NoCat = {
        params: { id: 'rfq-v0-view' },
        user: { role: 'vendor', email: 'nocat@vendor.com' },
      };
      storeService.getVendorById.mockReturnValue({
        id: 'v-nocat',
        email: 'nocat@vendor.com',
        majorCategory: '',
      });
      const resV0NoCat = mockRes();
      await rfqController.getRFQById(reqV0NoCat, resV0NoCat, next);
      expect(resV0NoCat.statusCode).toBe(200);

      storeService.getRFQByIdAsync.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.isVendorPrivateToDifferentBuyer.mockRestore();
      storeService._rfqCategorySignals.mockRestore();
      storeService.getVendorById.mockRestore();
    });

    test('createRFQ category validations and quota rejections', async () => {
      const next = jest.fn();

      // Past targetDeliveryDate
      const resPast = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2020-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resPast,
        next
      );
      expect(resPast.statusCode).toBe(400);
      expect(resPast.data.error).toContain('Target date cannot be earlier than today');

      // Invalid canonical major category
      jest.spyOn(rfqIngestionService, 'canonicalMajor').mockReturnValue(null);
      const resBadMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Invalid Cat 123',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resBadMajor,
        next
      );
      expect(resBadMajor.statusCode).toBe(400);
      expect(resBadMajor.data.error).toContain('Invalid major category');

      // Minor category not under major
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      jest.spyOn(rfqIngestionService, 'isMinorUnderMajor').mockReturnValue(false);
      const resBadMinor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            minorCategory: 'Bad Minor',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resBadMinor,
        next
      );
      expect(resBadMinor.statusCode).toBe(400);
      expect(resBadMinor.data.error).toContain('does not belong to major category');

      // Line item targetDate in past
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(true);
      const resItemPast = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM, targetDate: '2020-01-01' }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resItemPast,
        next
      );
      expect(resItemPast.statusCode).toBe(400);

      // Line item invalid major category
      rfqIngestionService.canonicalMajor.mockImplementation((c) => (c === 'Pumps & Motors' ? 'Pumps & Motors' : null));
      const resItemBadMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM, majorCategory: 'Unknown Major' }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resItemBadMajor,
        next
      );
      expect(resItemBadMajor.statusCode).toBe(400);

      // Line item minor without major
      const resItemMinorNoMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: '',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ minorCategory: 'Some Minor' }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resItemMinorNoMajor,
        next
      );
      expect(resItemMinorNoMajor.statusCode).toBe(400);

      // Line item minor not under major
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(false);
      const resItemBadCombo = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ majorCategory: 'Pumps & Motors', minorCategory: 'Wrong Sub' }],
          },
          user: { role: 'buyer', email: 'b@corp.com' },
        },
        resItemBadCombo,
        next
      );
      expect(resItemBadCombo.statusCode).toBe(400);

      // Unentitled mode (version_1 plan requesting mode_2)
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(true);
      const buyerAccount = { id: 'buyer-v1', subscriptionPlan: 'version_1', remainingFreeRFQs: 5 };
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockReturnValue(buyerAccount);

      const resUnentitled = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            sourcingMode: 'mode_2',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
          user: { role: 'buyer', email: 'b@v1.com' },
        },
        resUnentitled,
        next
      );
      expect(resUnentitled.statusCode).toBe(403);
      expect(resUnentitled.data.error).toContain('does not include mode_2');

      // The persisted transaction is authoritative for the latest balance (e.g. concurrent spend after controller precheck).
      const buyerExhausted = { id: 'buyer-exh', subscriptionPlan: 'free', remainingFreeRFQs: 1 };
      storeService.getBuyerAccountByEmail.mockReturnValue(buyerExhausted);
      const creditExhaustedError = Object.assign(new Error('Free RFQ credits exhausted'), {
        statusCode: 403,
        code: 'FREE_RFQ_CREDITS_EXHAUSTED',
      });
      const createDurably = jest.spyOn(storeService, 'createRFQDurably').mockRejectedValueOnce(creditExhaustedError);
      const consumeSpy = jest.spyOn(storeService, 'consumeRFQCreditIfApplicable').mockReturnValue({ consumed: true });
      const resExhausted = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            sourcingMode: 'mode_1',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
          },
          user: { role: 'buyer', email: 'b@exh.com' },
        },
        resExhausted,
        next
      );
      expect(next).toHaveBeenCalledWith(creditExhaustedError);
      expect(consumeSpy).not.toHaveBeenCalled();

      // A downstream acknowledgement failure does not undo the RFQ transaction.
      const successfulRFQ = {
        id: 'rfq-created-mailfail',
        rfqNumber: 'RFQ-MAIL-FAIL',
        title: 'Test',
        category: 'Pumps & Motors',
        sourcingMode: 'mode_0',
        deliveryLocation: 'Mumbai',
        targetDeliveryDate: '2099-01-01',
        deadline: '2099-01-10',
        assignedVendors: [],
        extractedEntities: [],
      };
      createDurably.mockResolvedValue(successfulRFQ);
      const mailError = new Error('SMTP down');
      jest.spyOn(mailerService, 'sendRfqAcknowledgementEmail').mockRejectedValue(mailError);
      const previousWaitUntil = globalThis.__CF_WAIT_UNTIL__;
      const backgroundTasks = [];
      globalThis.__CF_WAIT_UNTIL__ = (task) => backgroundTasks.push(task);
      const loggerErrorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      const resMailFail = mockRes();
      try {
        await rfqController.createRFQ(
          {
            body: {
              title: 'Test',
              category: 'Pumps & Motors',
              sourcingMode: 'mode_0',
              targetDeliveryDate: '2099-01-01',
              deliveryLocation: 'Mumbai',
              deliveryPincode: '400001',
              lineItems: [{ ...COMPLETE_LINE_ITEM }],
            },
            user: { role: 'buyer', email: 'b@mailfail.com' },
          },
          resMailFail,
          next
        );
        await Promise.all(backgroundTasks);
      } finally {
        if (previousWaitUntil === undefined) delete globalThis.__CF_WAIT_UNTIL__;
        else globalThis.__CF_WAIT_UNTIL__ = previousWaitUntil;
      }
      expect(resMailFail.statusCode).toBe(201);
      expect(resMailFail.data.data.id).toBe('rfq-created-mailfail');
      expect(backgroundTasks).toHaveLength(0);
      expect(mailerService.sendRfqAcknowledgementEmail).not.toHaveBeenCalled();

      mailerService.sendRfqAcknowledgementEmail.mockResolvedValue({ sent: false, reason: 'provider_declined' });
      const refusalTasks = [];
      globalThis.__CF_WAIT_UNTIL__ = (task) => refusalTasks.push(task);
      const resMailRefused = mockRes();
      try {
        await rfqController.createRFQ(
          {
            body: {
              title: 'Test',
              category: 'Pumps & Motors',
              sourcingMode: 'mode_0',
              targetDeliveryDate: '2099-01-01',
              deliveryLocation: 'Mumbai',
              deliveryPincode: '400001',
              lineItems: [{ ...COMPLETE_LINE_ITEM }],
            },
            user: { role: 'buyer', email: 'b@mailrefused.com' },
          },
          resMailRefused,
          next
        );
        await Promise.all(refusalTasks);
      } finally {
        if (previousWaitUntil === undefined) delete globalThis.__CF_WAIT_UNTIL__;
        else globalThis.__CF_WAIT_UNTIL__ = previousWaitUntil;
      }
      expect(resMailRefused.statusCode).toBe(201);
      expect(refusalTasks).toHaveLength(0);
      expect(mailerService.sendRfqAcknowledgementEmail).not.toHaveBeenCalled();
      expect(loggerErrorSpy).not.toHaveBeenCalledWith(
        'Failed to deliver RFQ creation acknowledgement email',
        expect.anything(),
        'RFQ_CONTROLLER'
      );

      // A persistence failure is forwarded; the controller no longer performs a separate best-effort refund.
      createDurably.mockRejectedValueOnce(new Error('DB creation crash'));
      const refundSpy = jest.spyOn(storeService, 'refundFreeRFQ').mockReturnValue(true);
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test',
            category: 'Pumps & Motors',
            sourcingMode: 'mode_1',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
          },
          user: { role: 'buyer', email: 'b@crash.com' },
        },
        mockRes(),
        next
      );
      expect(refundSpy).not.toHaveBeenCalled();
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      rfqIngestionService.canonicalMajor.mockRestore();
      rfqIngestionService.isMinorUnderMajor.mockRestore();
      storeService.getBuyerAccountByEmail.mockRestore();
      consumeSpy.mockRestore();
      createDurably.mockRestore();
      mailerService.sendRfqAcknowledgementEmail.mockRestore();
      refundSpy.mockRestore();
    });

    test('ingestRFQ and getRFQSummary endpoints', async () => {
      const next = jest.fn();

      // ingestRFQ validation failure
      const resIngestInvalid = mockRes();
      await rfqController.ingestRFQ({ body: {} }, resIngestInvalid, next);
      expect(resIngestInvalid.statusCode).toBe(400);

      // ingestRFQ 0 line items accepted -> 422
      jest.spyOn(rfqIngestionService, 'buildRFQDraft').mockResolvedValue({
        draft: {},
        classification: { accepted: 0, rejected: 2 },
      });
      const resIngest422 = mockRes();
      await rfqController.ingestRFQ(
        { body: { lineItems: [{ description: 'Pump' }] } },
        resIngest422,
        next
      );
      expect(resIngest422.statusCode).toBe(422);

      // ingestRFQ success
      rfqIngestionService.buildRFQDraft.mockResolvedValue({
        draft: { title: 'Draft RFQ' },
        classification: { accepted: 5, rejected: 0 },
      });
      const resIngestOk = mockRes();
      await rfqController.ingestRFQ(
        { body: { lineItems: [{ description: 'Good Pump' }] } },
        resIngestOk,
        next
      );
      expect(resIngestOk.statusCode).toBe(200);
      expect(resIngestOk.data.data.title).toBe('Draft RFQ');

      // ingestRFQ catch block
      rfqIngestionService.buildRFQDraft.mockRejectedValue(new Error('ingest crash'));
      await rfqController.ingestRFQ(
        { body: { lineItems: [{ description: 'Crash' }] } },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // getRFQSummary success
      jest.spyOn(rfqSummaryService, 'buildPortfolioSummary').mockReturnValue({ totalRFQs: 12 });
      const resSummary = mockRes();
      await rfqController.getRFQSummary({ user: { role: 'admin' } }, resSummary, next);
      expect(resSummary.statusCode).toBe(200);
      expect(resSummary.data.data.totalRFQs).toBe(12);

      // getRFQSummary catch block
      rfqSummaryService.buildPortfolioSummary.mockImplementation(() => { throw new Error('summary crash'); });
      await rfqController.getRFQSummary({ user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      rfqIngestionService.buildRFQDraft.mockRestore();
      rfqSummaryService.buildPortfolioSummary.mockRestore();
    });

    test('extractRFQFromDocument handles fileKey branches', async () => {
      const next = jest.fn();

      // fileKey not found -> 422
      jest.spyOn(extractionStagingService, 'load').mockResolvedValue(null);
      const resNoKey = mockRes();
      await rfqController.extractRFQFromDocument(
        { body: { fileName: 'test.pdf', fileKey: 'missing-key' } },
        resNoKey,
        next
      );
      expect(resNoKey.statusCode).toBe(422);
      expect(resNoKey.data.reason).toBe('NO_CONTENT');

      // fileKey found -> loads buffer to base64
      extractionStagingService.load.mockResolvedValue(Buffer.from('sample pdf bytes'));
      const cleanupError = new Error('cleanup storage failure');
      jest.spyOn(extractionStagingService, 'remove').mockRejectedValue(cleanupError);
      jest.spyOn(logger, 'error');
      jest.spyOn(geminiService, 'extractLineItems').mockResolvedValue({
        status: geminiService.EXTRACTION_STATUS.SUCCESS,
        lineItems: [{ description: 'Extracted Pump', quantity: 1, unit: 'pcs' }],
        documentTitle: 'Title',
        category: 'Pumps & Motors',
      });
      const resWithKey = mockRes();
      await rfqController.extractRFQFromDocument(
        { body: { fileName: 'test.pdf', fileKey: 'valid-key' } },
        resWithKey,
        next
      );
      expect(resWithKey.statusCode).toBe(200);
      expect(resWithKey.data.success).toBe(true);
      await Promise.resolve();
      expect(logger.error).toHaveBeenCalledWith(
        'Failed to remove staged RFQ document after extraction',
        cleanupError,
        'RFQ_CONTROLLER'
      );

      extractionStagingService.load.mockRestore();
      geminiService.extractLineItems.mockRestore();
    });

    test('uploadRFQAttachment success and downloadQuoteAttachment 403/404/catch', async () => {
      const next = jest.fn();

      // uploadRFQAttachment success
      jest.spyOn(rfqAttachmentService, 'saveAttachment').mockResolvedValue({
        status: rfqAttachmentService.ATTACHMENT_STATUS.SAVED,
        attachment: { id: 'att-saved-1', fileName: 'specs.pdf' },
      });
      const resUploadOk = mockRes();
      await rfqController.uploadRFQAttachment(
        { body: { fileName: 'specs.pdf', mimeType: 'application/pdf', content: 'dGVzdA==' } },
        resUploadOk,
        next
      );
      expect(resUploadOk.statusCode).toBe(201);
      expect(resUploadOk.data.data.id).toBe('att-saved-1');

      // uploadRFQAttachment catch block
      rfqAttachmentService.saveAttachment.mockRejectedValue(new Error('upload crash'));
      await rfqController.uploadRFQAttachment(
        { body: { fileName: 'specs.pdf', mimeType: 'application/pdf', content: 'dGVzdA==' } },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // downloadQuoteAttachment 403 for buyer during 48-hour window
      const rfqSealed = { id: 'rfq-sealed', buyerAccountId: 'buyer-acc-sealed', quotes: [] };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfqSealed);
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'buyer-acc-sealed' });
      jest.spyOn(storeService, 'isWithin48HourWindow').mockReturnValue(true);

      const resSealed = mockRes();
      await rfqController.downloadQuoteAttachment(
        {
          params: { id: 'rfq-sealed', attachmentId: 'att-1' },
          user: { role: 'buyer', email: 'b@sealed.com' },
        },
        resSealed,
        next
      );
      expect(resSealed.statusCode).toBe(403);
      expect(resSealed.data.error).toContain('sealed during the bidding window');

      // downloadQuoteAttachment 404 when stored.access does not match
      storeService.isWithin48HourWindow.mockReturnValue(false);
      rfqSealed.quotes = [{ id: 'q-1', vendorId: 'v-1', attachments: [{ id: 'att-1' }] }];
      jest.spyOn(quoteAttachmentService, 'loadQuoteAttachment').mockResolvedValue({
        access: { rfqId: 'different-rfq', vendorId: 'v-1' },
        content: Buffer.from('data'),
        meta: { fileName: 'quote.pdf' },
      });

      const resMismatch = mockRes();
      await rfqController.downloadQuoteAttachment(
        {
          params: { id: 'rfq-sealed', attachmentId: 'att-1' },
          user: { role: 'admin' },
        },
        resMismatch,
        next
      );
      expect(resMismatch.statusCode).toBe(404);

      // downloadQuoteAttachment catch block
      quoteAttachmentService.loadQuoteAttachment.mockRejectedValue(new Error('download quote crash'));
      await rfqController.downloadQuoteAttachment(
        {
          params: { id: 'rfq-sealed', attachmentId: 'att-1' },
          user: { role: 'admin' },
        },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      rfqAttachmentService.saveAttachment.mockRestore();
      storeService.getRFQByIdAsync.mockRestore();
      storeService.ensureBuyerAccountForUser.mockRestore();
      storeService.isWithin48HourWindow.mockRestore();
      quoteAttachmentService.loadQuoteAttachment.mockRestore();
    });

    test('updateRFQ category validations and catch block', async () => {
      const next = jest.fn();
      const existing = { id: 'rfq-up-1', status: 'Draft', category: 'Pumps & Motors' };
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(existing);

      // Invalid declaredMajor
      jest.spyOn(rfqIngestionService, 'canonicalMajor').mockReturnValue(null);
      const resBadMajor = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-1' },
          body: { majorCategory: 'Invalid Major' },
          user: { role: 'admin' },
        },
        resBadMajor,
        next
      );
      expect(resBadMajor.statusCode).toBe(400);

      // Minor not under major
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      jest.spyOn(rfqIngestionService, 'isMinorUnderMajor').mockReturnValue(false);
      const resBadMinor = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-1' },
          body: { minorCategory: 'Wrong Minor' },
          user: { role: 'admin' },
        },
        resBadMinor,
        next
      );
      expect(resBadMinor.statusCode).toBe(400);

      // extractedEntities with invalid major
      rfqIngestionService.canonicalMajor.mockImplementation((c) => (c === 'Pumps & Motors' ? 'Pumps & Motors' : null));
      const resItemBadMajor = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-1' },
          body: { extractedEntities: [{ majorCategory: 'Unknown Major' }] },
          user: { role: 'admin' },
        },
        resItemBadMajor,
        next
      );
      expect(resItemBadMajor.statusCode).toBe(400);

      // extractedEntities with minor without major
      existing.category = '';
      existing.majorCategory = '';
      const resItemMinorNoMajor = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-1' },
          body: { extractedEntities: [{ minorCategory: 'Sub Minor' }] },
          user: { role: 'admin' },
        },
        resItemMinorNoMajor,
        next
      );
      expect(resItemMinorNoMajor.statusCode).toBe(400);

      // extractedEntities with minor not under major
      existing.category = 'Pumps & Motors';
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(false);
      const resItemBadCombo = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-1' },
          body: { extractedEntities: [{ majorCategory: 'Pumps & Motors', minorCategory: 'Wrong Sub' }] },
          user: { role: 'admin' },
        },
        resItemBadCombo,
        next
      );
      expect(resItemBadCombo.statusCode).toBe(400);

      // Catch block
      storeService.getRFQById.mockImplementation(() => { throw new Error('update crash'); });
      await rfqController.updateRFQ({ params: { id: 'rfq-up-1' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQById.mockRestore();
      rfqIngestionService.canonicalMajor.mockRestore();
      rfqIngestionService.isMinorUnderMajor.mockRestore();
    });

    test('deleteRFQ, downloadRFQ, and controller error catches', async () => {
      const next = jest.fn();

      // deleteRFQ returns false -> 404
      const existing = { id: 'rfq-del-1', rfqNumber: 'RFQ-DEL-001' };
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(existing);
      jest.spyOn(storeService, 'deleteRFQDurably').mockResolvedValue(false);

      const resDelFail = mockRes();
      await rfqController.deleteRFQ(
        { params: { id: 'rfq-del-1' }, user: { role: 'admin' } },
        resDelFail,
        next
      );
      expect(resDelFail.statusCode).toBe(404);

      // deleteRFQ returns true -> 200
      storeService.deleteRFQDurably.mockResolvedValue(true);
      const resDelOk = mockRes();
      await rfqController.deleteRFQ(
        { params: { id: 'rfq-del-1' }, user: { role: 'admin' } },
        resDelOk,
        next
      );
      expect(resDelOk.statusCode).toBe(200);
      expect(resDelOk.data.data.rfqNumber).toBe('RFQ-DEL-001');

      // deleteRFQ catch block
      storeService.deleteRFQDurably.mockRejectedValue(new Error('delete crash'));
      await rfqController.deleteRFQ({ params: { id: 'rfq-del-1' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // downloadRFQ vendor profile not found -> 400
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(existing);
      jest.spyOn(storeService, 'ensureVendorProfileForUser')
        .mockResolvedValueOnce({ id: 'v-temp', email: 'missing@v.com', unlimitedRfqDownloads: true })
        .mockResolvedValueOnce(null);
      const resNoVend = mockRes();
      await rfqController.downloadRFQ(
        { params: { id: 'rfq-del-1' }, user: { role: 'vendor', email: 'missing@v.com', unlimitedRfqDownloads: true } },
        resNoVend,
        next
      );
      expect(resNoVend.statusCode).toBe(400);

      // triggerBatchChaser and approvePO catch blocks. The buyer can reach rfq-1, so the store is called and throws.
      const chaserBuyerSpy = jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'buyer-acc-chaser' });
      storeService.getRFQByIdAsync.mockResolvedValueOnce({ id: 'rfq-1', buyerAccountId: 'buyer-acc-chaser' });
      jest.spyOn(storeService, 'triggerBatchChaser').mockImplementation(() => { throw new Error('chaser crash'); });
      await rfqController.triggerBatchChaser({ params: { id: 'rfq-1' }, body: {}, user: { email: 'buyer@procucev.com', role: 'buyer' } }, mockRes(), next);
      chaserBuyerSpy.mockRestore();
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      jest.spyOn(storeService, 'approvePurchaseOrder').mockImplementation(() => { throw new Error('approve crash'); });
      await rfqController.approvePO(
        {
          params: { id: 'rfq-1' },
          user: { role: 'buyer', email: 'b@corp.com' },
          body: { vendorName: 'V', totalAmount: 100 },
        },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      storeService.getRFQById.mockRestore();
      storeService.deleteRFQDurably.mockRestore();
      storeService.getRFQByIdAsync.mockRestore();
      storeService.ensureVendorProfileForUser.mockRestore();
      storeService.triggerBatchChaser.mockRestore();
      storeService.approvePurchaseOrder.mockRestore();
    });

    test('Final push: coverage for lines 141, 268, 346, 562, 668, 1368, 1536, 1603, 1768, 1817, 1870, 1895, 1939', async () => {
      const next = jest.fn();

      // Line 141: canVendorViewRfq vendor covers category via signals.some
      const rfqV0Sig = { id: 'rfq-v0-sig', sourcingMode: 'mode_0' };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfqV0Sig);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(false);
      jest.spyOn(storeService, 'isVendorPrivateToDifferentBuyer').mockReturnValue(false);
      jest.spyOn(storeService, '_rfqCategorySignals').mockReturnValue(['Pumps & Motors']);
      jest.spyOn(storeService, 'vendorCoversCategory').mockReturnValue(true);

      const reqV0Sig = {
        params: { id: 'rfq-v0-sig' },
        user: { role: 'vendor', email: 'sig@vendor.com' },
      };
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({
        id: 'v-sig',
        email: 'sig@vendor.com',
        majorCategory: 'Pumps & Motors',
      });
      const resV0Sig = mockRes();
      await rfqController.getRFQById(reqV0Sig, resV0Sig, next);
      expect(resV0Sig.statusCode).toBe(200);

      // Line 268: applyVendorBuyerPrivacy on mode_0 when bidSubmittedAt is >= 50h ago -> re-masked as Protected
      const oldTime = new Date(Date.now() - 50 * 3600 * 1000).toISOString();
      const rfqOldQuote = {
        id: 'rfq-old-quote',
        sourcingMode: 'mode_0',
        buyerAccountId: 'b-old',
        quotes: [{ id: 'q-old', vendorId: 'v-sig', submittedAt: oldTime }],
      };
      storeService.getRFQByIdAsync.mockResolvedValue(rfqOldQuote);
      storeService.vendorCoversRFQ.mockReturnValue(true);
      const resOldQuote = mockRes();
      await rfqController.getRFQById(reqV0Sig, resOldQuote, next);
      expect(resOldQuote.statusCode).toBe(200);
      expect(resOldQuote.data.data.buyerDetailsHidden).toBe(true);

      // Line 346: getRFQs with summary = 'true'
      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue(undefined);
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([
        { id: 'rfq-sum-2', rfqNumber: 'RFQ-SUM-2', title: 'T', category: 'C', status: 'Open' },
      ]);
      const resGetSummary = mockRes();
      await rfqController.getRFQs({ user: { role: 'admin' }, query: { summary: 'true' } }, resGetSummary, next);
      expect(resGetSummary.statusCode).toBe(200);
      expect(resGetSummary.data.data[0].id).toBe('rfq-sum-2');

      // Line 562: requestVendorCategoryUpdate with storeService.recordAuditEntry
      storeService.recordAuditEntry = jest.fn();
      jest.spyOn(mailerService, 'sendVendorCategoryMismatchEmail').mockResolvedValue({ sent: true });
      const resAuditEntry = mockRes();
      await rfqController.requestVendorCategoryUpdate(
        {
          body: { vendorId: 'v-audit', vendorEmail: 'v@audit.com' },
          user: { email: 'buyer@audit.com' },
        },
        resAuditEntry,
        next
      );
      expect(resAuditEntry.statusCode).toBe(200);
      expect(storeService.recordAuditEntry).toHaveBeenCalled();
      delete storeService.recordAuditEntry;

      // Line 668: createRFQ with declaredMinor without declaredMajor -> 400
      const resMinorNoMajor = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Test Minor No Major',
            category: '',
            majorCategory: '',
            lineItems: [{ ...COMPLETE_LINE_ITEM }],
            minorCategory: 'Valves',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
          },
          user: { role: 'buyer', email: 'b@test.com' },
        },
        resMinorNoMajor,
        next
      );
      expect(resMinorNoMajor.statusCode).toBe(400);
      expect(resMinorNoMajor.data.error).toContain('without a valid major category');

      // Lines 1368-1369: uploadQuoteAttachment catch block
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue({ id: 'rfq-att-err', sourcingMode: 'mode_0' });
      jest.spyOn(storeService, 'getVendorById').mockReturnValue({ id: 'v-att-err', email: 'sig@vendor.com' });
      storeService.vendorCoversRFQ.mockReturnValue(true);
      jest.spyOn(quoteAttachmentService, 'saveQuoteAttachment').mockRejectedValue(new Error('quote att crash'));
      await rfqController.uploadQuoteAttachment(
        {
          params: { id: 'rfq-att-err' },
          body: { fileName: 'test.pdf', mimeType: 'application/pdf', content: 'dGVzdA==' },
          user: { role: 'vendor', email: 'sig@vendor.com' },
        },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // Lines 1536-1537: updateRFQ with !item.majorCategory && effectiveLineMajor
      const rfqToUpdate = { id: 'rfq-up-eff', status: 'Draft', category: 'Pumps & Motors' };
      jest.spyOn(storeService, 'getRFQById').mockReturnValue(rfqToUpdate);
      jest.spyOn(rfqIngestionService, 'canonicalMajor').mockReturnValue('Pumps & Motors');
      jest.spyOn(rfqIngestionService, 'isMinorUnderMajor').mockReturnValue(true);
      jest.spyOn(storeService, 'updateRFQDurably').mockResolvedValue({ ...rfqToUpdate, title: 'Updated' });
      const resUpdateEff = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-up-eff' },
          body: { extractedEntities: [{ minorCategory: 'Centrifugal', targetDate: '2099-01-01' }] },
          user: { role: 'admin' },
        },
        resUpdateEff,
        next
      );
      expect(resUpdateEff.statusCode).toBe(200);

      // Lines 1603-1604: extendRFQ catch block
      storeService.getRFQById.mockImplementation(() => { throw new Error('extend crash'); });
      await rfqController.extendRFQ({ params: { id: 'rfq-ext-err' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // Lines 1768-1769: addQuote catch block
      storeService.getRFQByIdAsync.mockImplementationOnce(() => { throw new Error('add quote crash'); });
      await rfqController.addQuote(
        {
          params: { id: 'rfq-quote-err' },
          body: { totalAmount: 500, unitPrice: 500 },
          user: { role: 'vendor', email: 'sig@vendor.com' },
        },
        mockRes(),
        next
      );
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // Lines 1817-1818: downloadRFQ catch block
      storeService.getRFQByIdAsync.mockImplementation(() => { throw new Error('download rfq crash'); });
      await rfqController.downloadRFQ({ params: { id: 'rfq-dl-err' }, user: { role: 'admin' } }, mockRes(), next);
      expect(next).toHaveBeenCalledWith(expect.any(Error));

      // Line 1870: triggerBatchChaser success, for a buyer who owns the RFQ
      jest.spyOn(storeService, 'triggerBatchChaser').mockResolvedValue({
        success: true, count: 1, logs: [], sentCount: 1, results: [{ channel: 'sms', status: 'sent', success: true }],
      });
      const chaserOwnerSpy = jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'buyer-acc-chaser' });
      storeService.getRFQByIdAsync.mockResolvedValueOnce({ id: 'rfq-chaser-ok', buyerAccountId: 'buyer-acc-chaser' });
      const resChaserOk = mockRes();
      await rfqController.triggerBatchChaser({ params: { id: 'rfq-chaser-ok' }, body: { channels: ['sms'] }, user: { email: 'buyer@procucev.com', role: 'buyer' } }, resChaserOk, next);
      chaserOwnerSpy.mockRestore();
      expect(resChaserOk.statusCode).toBe(200);
      expect(resChaserOk.data.sentCount).toBe(1);

      // A request that names no chaser channel is refused with a 400 and never reaches the store.
      storeService.getRFQByIdAsync.mockResolvedValueOnce({ id: 'rfq-chaser-ok', buyerAccountId: 'buyer-acc-chaser' });
      const chaserSpy = jest.spyOn(storeService, 'triggerBatchChaser');
      chaserSpy.mockClear();
      const resChaserNoChannels = mockRes();
      await rfqController.triggerBatchChaser({ params: { id: 'rfq-chaser-ok' }, body: {}, user: { email: 'admin@procucev.com', role: 'admin' } }, resChaserNoChannels, next);
      expect(resChaserNoChannels.statusCode).toBe(400);
      expect(resChaserNoChannels.data).toMatchObject({ success: false });
      expect(chaserSpy).not.toHaveBeenCalled();

      // Line 1895: approvePO resolves canonical vendorName server-side even when client sends masked Mode 0/3 label
      storeService.getRFQByIdAsync.mockResolvedValueOnce({
        id: 'rfq-po-ok',
        buyerAccountId: 'buyer-acc-po',
        quotes: [{ id: 'q-po-1', vendorId: 'v-po-1', vendorName: 'Canonical Vendor Pvt Ltd' }],
      });
      const poOwnerSpy = jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({ id: 'buyer-acc-po' });
      const approveDurableSpy = jest
        .spyOn(storeService, 'approvePurchaseOrderDurably')
        .mockResolvedValueOnce({ success: true, poNumber: 'PO-2026-001' });
      const resPoOk = mockRes();
      await rfqController.approvePO(
        {
          params: { id: 'rfq-po-ok' },
          user: { role: 'buyer', email: 'b@po.com' },
          body: { vendorId: 'v-po-1', vendorName: 'Procucev Verified Vendor #1', totalAmount: 15000 },
        },
        resPoOk,
        next
      );
      poOwnerSpy.mockRestore();
      expect(resPoOk.statusCode).toBe(200);
      expect(resPoOk.data.poNumber).toBe('PO-2026-001');
      expect(approveDurableSpy).toHaveBeenCalledWith(
        'rfq-po-ok',
        'v-po-1',
        'Canonical Vendor Pvt Ltd',
        15000,
        undefined,
        'b@po.com'
      );

      // G-09/G-11: Rejects masked vendorName when no matchingQuote resolves canonical identity
      storeService.getRFQByIdAsync.mockResolvedValueOnce({
        id: 'rfq-po-masked',
        buyerAccountId: 'buyer-acc-po',
        quotes: [],
      });
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({ id: 'buyer-acc-po' });
      const resPoMasked = mockRes();
      await rfqController.approvePO(
        {
          params: { id: 'rfq-po-masked' },
          user: { role: 'buyer', email: 'b@po.com' },
          body: { vendorName: 'Procucev Verified Vendor #1', totalAmount: 15000 },
        },
        resPoMasked,
        next
      );
      expect(resPoMasked.statusCode).toBe(400);

      // Line 1939: addInquiry with rejected sendVendorIssueAcknowledgementEmail
      storeService.getRFQByIdAsync.mockResolvedValue({ id: 'rfq-inq-ack', rfqNumber: 'RFQ-INQ-001', title: 'Inq RFQ', buyerAccountId: 'ba-inq' });
      jest.spyOn(storeService, 'addInquiryToRFQ').mockReturnValue({
        inquiry: { id: 'inq-ack-1', message: 'Help' },
        updatedRfq: { id: 'rfq-inq-ack' },
      });
      jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockRejectedValue(new Error('Inq email fail'));
      const resInqAck = mockRes();
      await rfqController.addInquiry(
        {
          params: { id: 'rfq-inq-ack' },
          body: { message: 'Inquiry message', vendorEmail: 'v@inq.com' },
          user: { role: 'buyer', email: 'b@inq.com' },
          _resolvedRfqScope: { role: 'buyer', restricted: true, buyerAccountId: 'ba-inq', user: { role: 'buyer', email: 'b@inq.com' } },
        },
        resInqAck,
        next
      );
      expect(resInqAck.statusCode).toBe(201);
      expect(resInqAck.data.data.id).toBe('inq-ack-1');

      // Lines 664 & 727-728: createRFQ with body.majorCategory and lineItem without majorCategory
      rfqIngestionService.canonicalMajor.mockReturnValue('Pumps & Motors');
      rfqIngestionService.isMinorUnderMajor.mockReturnValue(true);
      jest.spyOn(storeService, 'createRFQ').mockReturnValue({
        id: 'rfq-cat-fill',
        rfqNumber: 'RFQ-FILL',
        title: 'Fill Cat',
        category: 'Pumps & Motors',
        deliveryLocation: 'Mumbai',
        targetDeliveryDate: '2099-01-01',
        deadline: '2099-01-10',
        assignedVendors: [],
        extractedEntities: [],
      });
      const resFillCat = mockRes();
      await rfqController.createRFQ(
        {
          body: {
            title: 'Fill Cat',
            majorCategory: 'Pumps & Motors',
            category: 'Pumps & Motors',
            sourcingMode: 'mode_0',
            targetDeliveryDate: '2099-01-01',
            deliveryLocation: 'Mumbai',
            deliveryPincode: '400001',
            lineItems: [{ ...COMPLETE_LINE_ITEM, minorCategory: 'Centrifugal', targetDate: '2099-01-01' }],
          },
          user: { role: 'buyer', email: 'b@fill.com' },
        },
        resFillCat,
        next
      );
      expect(resFillCat.statusCode).toBe(201);
      storeService.createRFQ.mockRestore();

      // Lines 1545-1550: updateRFQ with existing.status === 'Parsing' transitioning to 'Quotes Pending'
      const rfqParsing = {
        id: 'rfq-parsing-1',
        status: 'Parsing',
        category: 'Pumps & Motors',
        assignedVendors: [{ vendorId: 'v-1' }],
      };
      storeService.getRFQById.mockReturnValue(rfqParsing);
      const resParsingOk = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: 'rfq-parsing-1' },
          body: {
            extractedEntities: [
              { majorCategory: 'Pumps & Motors', minorCategory: 'Centrifugal', targetDate: '2099-01-01' },
            ],
          },
          user: { role: 'admin' },
        },
        resParsingOk,
        next
      );
      expect(resParsingOk.statusCode).toBe(200);

      // Lines 193-197: getRFQById with buyer role and concluded RFQ (PO Generated / Expired)
      const rfqConcluded = {
        id: 'rfq-conc-1',
        sourcingMode: 'mode_1',
        status: 'PO Generated',
        poFinalised: true,
        buyerAccountId: 'b-conc',
        createdAt: new Date().toISOString(),
      };
      storeService.getRFQByIdAsync.mockResolvedValue(rfqConcluded);
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'b-conc' });
      const resConc = mockRes();
      await rfqController.getRFQById({ params: { id: 'rfq-conc-1' }, user: { role: 'buyer', email: 'b@conc.com' } }, resConc, next);
      expect(resConc.statusCode).toBe(200);
      expect(resConc.data.data.quotesHidden).toBe(false);
      storeService.ensureBuyerAccountForUser.mockRestore();

      // Line 226-228: applyVendorBuyerPrivacy matching vendorRecord.email
      const rfqEmailQuote = {
        id: 'rfq-email-quote',
        sourcingMode: 'mode_1',
        quotes: [{ id: 'q-em', vendorEmail: 'matched@vendor.com', submittedAt: oldTime }],
      };
      storeService.getRFQByIdAsync.mockResolvedValue(rfqEmailQuote);
      storeService.getVendorById.mockReturnValue({
        id: 'v-email-match',
        email: 'matched@vendor.com',
      });
      const resEmailMatch = mockRes();
      await rfqController.getRFQById(
        { params: { id: 'rfq-email-quote' }, user: { role: 'vendor', email: 'matched@vendor.com' } },
        resEmailMatch,
        next
      );
      expect(resEmailMatch.statusCode).toBe(200);
      expect(resEmailMatch.data.data.quotes.length).toBe(1);

      storeService.getRFQByIdAsync.mockRestore();
      storeService.vendorCoversRFQ.mockRestore();
      storeService.isVendorPrivateToDifferentBuyer.mockRestore();
      storeService._rfqCategorySignals.mockRestore();
      storeService.vendorCoversCategory.mockRestore();
      storeService.getVendorById.mockRestore();
      storeService.syncRFQsFromDB.mockRestore();
      storeService.getRFQs.mockRestore();
      mailerService.sendVendorCategoryMismatchEmail.mockRestore();
      quoteAttachmentService.saveQuoteAttachment.mockRestore();
      storeService.getRFQById.mockRestore();
      rfqIngestionService.canonicalMajor.mockRestore();
      rfqIngestionService.isMinorUnderMajor.mockRestore();
      storeService.updateRFQDurably.mockRestore();
      storeService.triggerBatchChaser.mockRestore();
      storeService.approvePurchaseOrderDurably.mockRestore();
      storeService.addInquiryToRFQ.mockRestore();
      mailerService.sendVendorIssueAcknowledgementEmail.mockRestore();
    });

    test('getRFQs forces fresh DB sync with no-store Cache-Control and updateRFQ falls back to getRFQByIdAsync', async () => {
      const rfqClosed = {
        id: 'rfq-sync-1',
        rfqNumber: 'RFQ261611296521',
        buyerAccountId: 'buyer-sync-1',
        status: 'Closed',
      };
      const getByIdSpy = jest.spyOn(storeService, 'getRFQById').mockReturnValue(undefined);
      const getByIdAsyncSpy = jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue({
        ...rfqClosed,
        status: 'Quotes Pending',
      });
      const ensureBuyerSpy = jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({ id: 'buyer-sync-1' });
      const updateDurableSpy = jest.spyOn(storeService, 'updateRFQDurably').mockResolvedValue(rfqClosed);
      const syncSpy = jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue([rfqClosed]);
      const getRfqsSpy = jest.spyOn(storeService, 'getRFQs').mockReturnValue([rfqClosed]);
      const next = jest.fn();

      try {
        const updateRes = { ...mockRes(), setHeader: jest.fn() };
        await rfqController.updateRFQ(
          {
            params: { id: rfqClosed.id },
            body: { status: 'Closed' },
            user: { role: 'buyer', buyerAccountId: 'buyer-sync-1', email: 'buyer@sync.test' },
          },
          updateRes,
          next
        );
        expect(getByIdAsyncSpy).toHaveBeenCalledWith(rfqClosed.id);
        expect(updateRes.statusCode).toBe(200);
        expect(updateRes.data.data.status).toBe('Closed');

        const listRes = { ...mockRes(), setHeader: jest.fn() };
        await rfqController.getRFQs(
          {
            query: {},
            user: { role: 'buyer', buyerAccountId: 'buyer-sync-1', email: 'buyer@sync.test' },
          },
          listRes,
          next
        );
        expect(syncSpy).toHaveBeenCalledWith(true, 'buyer-sync-1', 50);
        expect(listRes.setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-cache, no-store, must-revalidate');
        expect(listRes.data.data[0].status).toBe('Closed');

        syncSpy.mockClear();
        const cappedRes = { ...mockRes(), setHeader: jest.fn() };
        await rfqController.getRFQs(
          {
            query: { limit: '25' },
            user: { role: 'buyer', buyerAccountId: 'buyer-sync-1', email: 'buyer@sync.test' },
          },
          cappedRes,
          next
        );
        expect(syncSpy).toHaveBeenCalledWith(true, 'buyer-sync-1', 25);
      } finally {
        getByIdSpy.mockRestore();
        getByIdAsyncSpy.mockRestore();
        ensureBuyerSpy.mockRestore();
        updateDurableSpy.mockRestore();
        syncSpy.mockRestore();
        getRfqsSpy.mockRestore();
      }
    });

    test('enforces comparison confidentiality before closing or 48h/extended-deadline expiration across all open statuses', async () => {
      const { parseRfqTimestampMs, isRfqConcluded, resolveRfqBiddingWindowEndMs } = require('../src/config/constants');
      expect(parseRfqTimestampMs(null)).toBe(0);
      expect(parseRfqTimestampMs('')).toBe(0);
      expect(parseRfqTimestampMs(1700000000000)).toBe(1700000000000);
      expect(parseRfqTimestampMs('2026-11-18 02:00 UTC')).toBeGreaterThan(0);
      expect(parseRfqTimestampMs('not-a-date')).toBe(0);
      expect(isRfqConcluded(null)).toBe(false);
      expect(resolveRfqBiddingWindowEndMs(null)).toBe(0);

      const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
      for (const openStatus of ['In Evaluation', 'AI Recommended', 'Quotes Received', 'Published']) {
        const masked = rfqController.applyQuotesVisibility(
          {
            id: `rfq-${openStatus}`,
            status: openStatus,
            sourcingMode: 'mode_2',
            createdAt: twoHoursAgo,
            quotes: [{ id: 'q1', unitPrice: 1000 }],
            aiRecommendation: { recommendedVendor: 'V1' },
          },
          'buyer'
        );
        expect(masked.quotesHidden).toBe(true);
        expect(masked.quotes).toEqual([]);
        expect(masked.aiRecommendation).toBeNull();
      }

      // Extended closingDeadline keeps quotes sealed even >48h after creation until extended deadline elapses
      const fiftyHoursAgo = new Date(Date.now() - 50 * 3600 * 1000).toISOString();
      const futureClosing = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      const extendedMasked = rfqController.applyQuotesVisibility(
        {
          id: 'rfq-extended',
          status: 'In Evaluation',
          sourcingMode: 'mode_1',
          createdAt: fiftyHoursAgo,
          closingDeadline: futureClosing,
          quotes: [{ id: 'q1', unitPrice: 500 }],
        },
        'buyer'
      );
      expect(extendedMasked.quotesHidden).toBe(true);
      expect(extendedMasked.quotes).toEqual([]);
      expect(extendedMasked.quotesHiddenUntil).toBe(futureClosing);

      // Unseals when explicitly closed even within 48h window
      const closedVisible = rfqController.applyQuotesVisibility(
        {
          id: 'rfq-closed-early',
          status: 'Closed',
          sourcingMode: 'mode_1',
          createdAt: twoHoursAgo,
          quotes: [{ id: 'q1', unitPrice: 500 }],
        },
        'buyer'
      );
      expect(closedVisible.quotesHidden).toBe(false);
      expect(closedVisible.quotes).toHaveLength(1);

      // Mode 0 stays sealed while open (even past 48h) and unseals on buyer side once closed
      const m0OpenPast48h = rfqController.applyQuotesVisibility(
        {
          id: 'rfq-m0-open',
          status: 'In Evaluation',
          sourcingMode: 'mode_0',
          createdAt: fiftyHoursAgo,
          quotes: [{ id: 'q1', vendorName: 'V0 Co', vendorEmail: 'v0@co.in', vendorPhone: '9876543210', unitPrice: 125 }],
        },
        'buyer',
        { role: 'buyer', email: 'buyer@external.com' }
      );
      expect(m0OpenPast48h.quotesHidden).toBe(true);
      expect(m0OpenPast48h.quotes).toEqual([]);

      const m0Closed = rfqController.applyQuotesVisibility(
        {
          id: 'rfq-m0-closed',
          status: 'Closed',
          sourcingMode: 'mode_0',
          createdAt: twoHoursAgo,
          quotes: [{ id: 'q1', vendorName: 'V0 Co', vendorEmail: 'v0@co.in', vendorPhone: '9876543210', unitPrice: 125 }],
        },
        'buyer',
        { role: 'buyer', email: 'buyer@external.com' }
      );
      expect(m0Closed.quotesHidden).toBe(false);
      expect(m0Closed.quotes).toHaveLength(1);
      expect(m0Closed.quotes[0]).toMatchObject({
        vendorName: 'Procucev Verified Vendor #1',
        vendorEmail: null,
        vendorPhone: null,
        unitPrice: 125,
      });

      // inviteVendors masks quotes in buyer response
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValueOnce({
        id: 'rfq-inv-mask',
        buyerAccountId: 'b-mask-1',
        status: 'In Evaluation',
        sourcingMode: 'mode_1',
        createdAt: twoHoursAgo,
      });
      jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({ id: 'b-mask-1' });
      jest.spyOn(storeService, 'inviteVendorsToRFQ').mockResolvedValueOnce({
        updatedRFQ: {
          id: 'rfq-inv-mask',
          status: 'In Evaluation',
          sourcingMode: 'mode_1',
          createdAt: twoHoursAgo,
          quotes: [{ id: 'q-secret', unitPrice: 999 }],
        },
        invitedCount: 1,
        excludedCount: 0,
        excludedVendors: [],
      });
      const invRes = mockRes();
      await rfqController.inviteVendors(
        {
          params: { id: 'rfq-inv-mask' },
          body: { vendorIds: ['v-1'] },
          user: { role: 'buyer', email: 'b@mask.test' },
        },
        invRes,
        jest.fn()
      );
      expect(invRes.data.data.quotesHidden).toBe(true);
      expect(invRes.data.data.quotes).toEqual([]);
    });

    test('getRFQById skips autoAssignVendorsFromDB and reuses resolved vendor for vendor role', async () => {
      const mockVendor = { id: 'v-test-role', email: 'v@test.com', name: 'Vendor Test Co' };
      const rfqUnassigned = {
        id: 'rfq-vendor-view-fast',
        rfqNumber: 'RFQ-FAST-001',
        title: 'Fast View Test',
        sourcingMode: 'mode_3',
        assignedVendors: [],
        quotes: [],
      };
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(rfqUnassigned);
      jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValue(mockVendor);
      jest.spyOn(storeService, 'vendorCoversRFQ').mockReturnValue(true);
      const autoAssignSpy = jest.spyOn(storeService, 'autoAssignVendorsFromDB');

      const req = {
        params: { id: 'rfq-vendor-view-fast' },
        user: { role: 'vendor', email: 'v@test.com' },
      };
      const res = mockRes();
      const next = jest.fn();

      await rfqController.getRFQById(req, res, next);

      expect(res.data.success).toBe(true);
      expect(res.data.data.rfqNumber).toBe('RFQ-FAST-001');
      expect(autoAssignSpy).not.toHaveBeenCalled();
      expect(req._resolvedVendor).toEqual(mockVendor);
      expect(req._resolvedRfqScope).toBeDefined();

      storeService.getRFQByIdAsync.mockRestore();
    });

    test('preserves custom currencyName in summary listings, createRFQ, and updateRFQ', async () => {
      const customRfq = {
        id: 'rfq-ctrl-jpy-1',
        rfqNumber: 'RFQ-CTRL-JPY-01',
        title: 'Custom Yen Precision Tooling',
        category: 'Engineering Spares - Mechanical',
        status: 'Open',
        sourcingMode: 'mode_0',
        budget: 500000,
        currency: 'JPY',
        currencyName: 'Japanese Yen',
        buyerEmail: 'admin@test.com',
        assignedVendors: [],
        quotes: [
          {
            id: 'q-jpy-1',
            vendorId: 'v-jpy',
            vendorName: 'Tokyo Works',
            currency: 'JPY',
            currencyName: 'Japanese Yen',
            unitPrice: 1000,
            totalPrice: 50000,
          },
        ],
        createdAt: new Date().toISOString(),
      };

      jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue();
      jest.spyOn(storeService, 'getRFQs').mockReturnValue([customRfq]);
      const summaryReq = { query: { summary: 'true' }, user: { role: 'admin', email: 'admin@test.com' } };
      const summaryRes = mockRes();
      await rfqController.getRFQs(summaryReq, summaryRes, jest.fn());
      expect(summaryRes.data.data[0].currency).toBe('JPY');
      expect(summaryRes.data.data[0].currencyName).toBe('Japanese Yen');

      jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({ rows: [customRfq], total: 1 });
      const allReq = { query: { summary: 'true' }, user: { role: 'admin', email: 'admin@test.com' } };
      const allRes = mockRes();
      await rfqController.getAllRFQs(allReq, allRes, jest.fn());
      expect(allRes.data.data[0].currencyName).toBe('Japanese Yen');
      expect(allRes.data.data[0].quotes[0].currencyName).toBe('Japanese Yen');

      const updateSpy = jest.spyOn(storeService, 'updateRFQDurably').mockResolvedValue({ ...customRfq, currency: 'INR' });
      jest.spyOn(storeService, 'getRFQByIdAsync').mockResolvedValue(customRfq);
      const updRes = mockRes();
      await rfqController.updateRFQ(
        {
          params: { id: customRfq.id },
          body: { currency: 'SGD', currencyName: '  Singapore   Dollar ' },
          user: { role: 'admin', email: 'admin@test.com' },
        },
        updRes,
        jest.fn()
      );
      expect(updateSpy).toHaveBeenCalledWith(
        customRfq.id,
        expect.objectContaining({ currency: 'SGD', currencyName: 'Singapore Dollar' })
      );
    });
  });
});
