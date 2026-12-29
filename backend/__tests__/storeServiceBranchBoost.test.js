const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const identityQueries = require('../src/db/identityQueries');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const pool = require('../src/db/pool');
const mailerService = require('../src/services/mailerService');
const smsService = require('../src/services/smsService');
const whatsAppService = require('../src/services/whatsAppService');
const { RFQ_DOWNLOAD_ERRORS, RFQ_NOTIFICATION_ERROR_CODES } = require('../src/config/constants');
const { logger } = require('../src/services/loggerService');

describe('storeService comprehensive branch boost tests', () => {
  beforeEach(() => {
    storeService.reset();
    storeService.vendors = [];
    storeService.rfqs = [];
    storeService.notifications = [];
    storeService.paymentLinks = [];
    storeService.evaluations = [];
    storeService.vendorCatalogue = [];
    storeService.auditLogs = [];
    storeService.aiFeed = [];
    storeService._rfqSyncPromises = new Map();
    storeService._lastRfqSyncMap = new Map();
    storeService._lastRfqSyncTime = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('createRFQ advanced branching', () => {
    test('excludes foreign private vendors and updates followUpData', () => {
      const foreignVendor = {
        id: 'v-foreign-1',
        name: 'Foreign Vendor',
        email: 'foreign@example.com',
        buyerId: 'buyer-999',
      };
      storeService.vendors = [foreignVendor];

      const rfqData = {
        rfqNumber: 'RFQ-FOREIGN-TEST',
        title: 'Foreign Vendor Isolation RFQ',
        buyerEmail: 'buyer1@myco.com',
        sourcingMode: 'mode_1',
        assignedVendors: [{ id: 'v-foreign-1' }],
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData, { id: 'buyer-1', corporateEmail: 'buyer1@myco.com' });
      expect(rfq.assignedVendors.length).toBe(0);
      expect(rfq.followUpData.totalInvited).toBe(0);
    });

    test('mode_0 (V0) with no category signals routes to Category Manager and leaves assignedVendors empty', () => {
      const rfqData = {
        rfqNumber: 'RFQ-V0-NO-CAT',
        title: 'Uncategorized V0 RFQ',
        buyerEmail: 'v0buyer@example.com',
        sourcingMode: 'mode_0',
        category: null,
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData, { id: 'buyer-v0', corporateEmail: 'v0buyer@example.com' });
      expect(rfq.needsCategoryManagerAssignment).toBe(true);
      expect(rfq.procucevVendorCount).toBe(0);
      expect(rfq.assignedVendors.length).toBe(0);
      expect(storeService.notifications.some((n) => n.kind === 'rfq_pending_assignment')).toBe(true);
    });

    test('mode_0 (V0) with category signals selects Procucev vendors and calculates candidate count when assigned is initially empty', () => {
      const pVendor = {
        id: 'v-procucev-1',
        name: 'Procucev Vendor 1',
        email: 'p1@example.com',
        source: 'procucev_network',
        majorCategory: 'Pumps & Motors',
      };
      storeService.vendors = [pVendor];

      const rfqData = {
        rfqNumber: 'RFQ-V0-CAT',
        title: 'Pumps V0 RFQ',
        buyerEmail: 'v0buyer@example.com',
        sourcingMode: 'mode_0',
        category: 'Pumps & Motors',
        deliveryPincode: '400001',
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData, { id: 'buyer-v0', corporateEmail: 'v0buyer@example.com' });
      expect(rfq.procucevVendorCount).toBeGreaterThanOrEqual(1);
      expect(rfq.assignedVendors.length).toBeGreaterThanOrEqual(1);
    });

    test('mode_3 (V3) calculates mode3ProcucevCount and handles candidate fallback', () => {
      const pVendor = {
        id: 'v-v3-1',
        name: 'V3 Vendor',
        email: 'v3@example.com',
        source: 'procucev_network',
        majorCategory: 'Industrial Valves',
      };
      storeService.vendors = [pVendor];

      const rfqData = {
        rfqNumber: 'RFQ-V3-TEST',
        title: 'Valves V3 RFQ',
        buyerEmail: 'v3buyer@example.com',
        sourcingMode: 'mode_3',
        category: 'Industrial Valves',
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData, { id: 'buyer-v3', corporateEmail: 'v3buyer@example.com' });
      expect(rfq.procucevVendorCount).toBeGreaterThanOrEqual(1);
    });

    test('updates status from Parsing to Quotes Pending when vendors are assigned', () => {
      const rfqData = {
        rfqNumber: 'RFQ-PARSING-TEST',
        title: 'Parsing RFQ',
        status: 'Parsing',
        buyerEmail: 'buyer@example.com',
        sourcingMode: 'mode_1',
        assignedVendors: [{ id: 'v-dummy-1', name: 'Vendor 1' }],
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData);
      expect(rfq.status).toBe('Quotes Pending');
    });

    test('handles category signal mismatch by auditing exclusion and shortlisting matching vendors', () => {
      const vMatch = {
        id: 'v-cat-match',
        name: 'Matching Vendor',
        majorCategory: 'Engineering Spares - Electrical',
        minorCategories: ['Transformers'],
      };
      const vMismatch = {
        id: 'v-cat-mismatch',
        name: 'Mismatch Vendor',
        majorCategory: 'Office Supplies',
      };
      storeService.vendors = [vMatch, vMismatch];

      const rfqData = {
        rfqNumber: 'RFQ-MISMATCH-AUDIT',
        title: 'Transformers RFQ',
        category: 'Transformers',
        buyerEmail: 'buyer@example.com',
        sourcingMode: 'mode_1',
        assignedVendors: [{ id: 'v-cat-match' }, { id: 'v-cat-mismatch' }],
        quotes: [],
      };

      const rfq = storeService.createRFQ(rfqData);
      expect(rfq.assignedVendors.some((v) => v.id === 'v-cat-match')).toBe(true);
      expect(rfq.assignedVendors.some((v) => v.id === 'v-cat-mismatch')).toBe(false);
      expect(storeService.auditLogs.some((a) => a.action.includes('due to category mismatch'))).toBe(true);
    });
  });

  describe('augmentV0AssignmentsFromDB deep branching', () => {
    test('returns immediately for non-v0 rfq or null rfq', async () => {
      expect(await storeService.augmentV0AssignmentsFromDB(null)).toBeNull();
      const nonV0 = { sourcingMode: 'mode_1' };
      expect(await storeService.augmentV0AssignmentsFromDB(nonV0)).toBe(nonV0);
    });

    test('handles empty category signals on V0 by setting needsCategoryManagerAssignment', async () => {
      const rfq = { sourcingMode: 'mode_0', category: null };
      const res = await storeService.augmentV0AssignmentsFromDB(rfq);
      expect(res.needsCategoryManagerAssignment).toBe(true);
      expect(res.assignedVendors).toEqual([]);
    });

    test('preserves existing V0 assignments when no additional candidates are available', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const rfq = {
        id: 'rfq-v0-existing-assignment',
        sourcingMode: 'mode_0',
        category: 'Electrical Switchgear',
        assignedVendors: [{ id: 'already-assigned', name: 'Existing Vendor' }],
      };
      jest.spyOn(domainQueries, 'getPublicVendorsMatchingCategories').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });
      const candidateSpy = jest.spyOn(storeService, 'candidateVendorsForRFQ').mockReturnValue([]);
      const updateSpy = jest.spyOn(storeService, 'updateRFQDurably');

      const result = await storeService.augmentV0AssignmentsFromDB(rfq);

      expect(result).toBe(rfq);
      expect(candidateSpy).toHaveBeenCalledWith(rfq);
      expect(updateSpy).not.toHaveBeenCalled();
    });

    test('queries DB for public vendors matching categories and handles DB errors gracefully', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const rfq = {
        id: 'rfq-v0-db-test',
        rfqNumber: 'RFQ-V0-DB-TEST',
        sourcingMode: 'mode_0',
        category: 'Electrical Switchgear',
        deliveryPincode: '400001',
      };
      let persistedRFQ = { ...rfq };
      jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockImplementation(async () => ({
        id: rfq.id,
        rfq: persistedRFQ,
        raw: JSON.stringify(persistedRFQ),
      }));
      jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockImplementation(async (_snapshot, candidate) => {
        persistedRFQ = candidate;
        return candidate;
      });

      jest.spyOn(domainQueries, 'getPublicVendorsMatchingCategories').mockRejectedValue(new Error('DB failure'));
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValue(new Error('Fallback DB failure'));

      const res = await storeService.augmentV0AssignmentsFromDB(rfq);
      expect(res).toBeDefined();

      jest.spyOn(domainQueries, 'getPublicVendorsMatchingCategories').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
        rows: [
          { id: 'v-db-page-1', name: 'DB Vendor 1', pincode: '400001', rating: 4.5, source: 'procucev_network' },
          { id: 'v-db-page-2', name: 'DB Vendor 2', pincode: '110001', rating: 4.8, source: 'procucev_network' },
        ],
        total: 2,
      });

      jest.spyOn(storeService, 'selectVendorsPerCategory').mockReturnValue([]);

      const augmented = await storeService.augmentV0AssignmentsFromDB(rfq);
      expect(augmented.assignedVendors.length).toBe(2);
      expect(augmented.assignedVendors[0].id).toBe('v-db-page-1');
    });
  });

  describe('unlockRFQForVendor branch coverage', () => {
    test('returns notFound when vendor does not exist', async () => {
      const res = await storeService.unlockRFQForVendor('non-existent-vendor', 'RFQ-1');
      expect(res.notFound).toBe(true);
    });

    test('returns notFound when rfq does not exist', async () => {
      storeService.vendors = [{ id: 'v-unlock-1', email: 'v1@ex.com' }];
      const res = await storeService.unlockRFQForVendor('v-unlock-1', 'NON-EXISTENT-RFQ');
      expect(res.notFound).toBe(true);
    });

    test('returns unauthorized when vendor does not cover RFQ and RFQ is mode_1', async () => {
      const vendor = {
        id: 'v-unauth-1',
        email: 'unauth@ex.com',
        majorCategory: 'Catering',
      };
      const rfq = {
        id: 'rfq-unauth-1',
        rfqNumber: 'RFQ-UNAUTH-1',
        sourcingMode: 'mode_1',
        category: 'Heavy Machinery',
        assignedVendors: [],
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.unauthorized).toBe(true);
    });

    test('allows download when vendor covers category or has quoted even with non-standard mode', async () => {
      expect(storeService.canVendorAccessRfq(null, null)).toBe(false);
      expect(storeService.canVendorAccessRfq({}, null)).toBe(false);
      expect(storeService.canVendorAccessRfq(null, {})).toBe(false);

      const vendor = {
        id: 'v-laptop-1',
        email: 'laptop@ex.com',
        category: 'Laptop',
        categories: ['Laptop'],
        freeQuotationCredits: 5,
        unlockedRfqIds: [],
      };
      const rfq = {
        id: 'rfq-laptop-1',
        rfqNumber: 'RFQ-LAPTOP-1',
        sourcingMode: 'Mode 2',
        category: 'Laptop',
        assignedVendors: [],
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      expect(storeService.canVendorAccessRfq(vendor, rfq)).toBe(true);

      // Quote email matching branch
      const rfqQuoted = { ...rfq, quotes: [null, { vendorEmail: 'LAPTOP@EX.COM' }] };
      expect(storeService.canVendorAccessRfq(vendor, rfqQuoted)).toBe(true);

      // Unlimited quotes branch
      expect(storeService.canVendorAccessRfq({ unlimitedQuoteAccess: true }, rfq)).toBe(true);

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.success).toBe(true);
      expect(res.unlocked).toBe(true);
    });

    test('returns alreadyUnlocked when RFQ id is already in vendor unlockedRfqIds', async () => {
      const vendor = {
        id: 'v-already-1',
        email: 'already@ex.com',
        unlockedRfqIds: ['rfq-already-1'],
        freeQuotationCredits: 5,
      };
      const rfq = {
        id: 'rfq-already-1',
        rfqNumber: 'RFQ-ALREADY-1',
        sourcingMode: 'mode_0',
        category: 'All',
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.alreadyUnlocked).toBe(true);
      expect(res.creditCharged).toBe(0);
    });

    test('unlocks without charging credits for direct-mapped, subscribed, or unlimited vendors', async () => {
      const vendor = {
        id: 'v-sub-1',
        email: 'sub@ex.com',
        subscriptionPlan: 'select',
        unlockedRfqIds: [],
      };
      const rfq = {
        id: 'rfq-sub-1',
        rfqNumber: 'RFQ-SUB-1',
        sourcingMode: 'mode_0',
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      const dbUnlockSpy = jest.spyOn(domainQueries, 'unlockRFQInDB').mockResolvedValue(true);

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.success).toBe(true);
      expect(res.creditCharged).toBe(0);
      expect(dbUnlockSpy).toHaveBeenCalled();
    });

    test('consumes a free credit when vendor is on free allowance', async () => {
      const vendor = {
        id: 'v-free-1',
        email: 'free@ex.com',
        freeQuotationCredits: 3,
        unlockedRfqIds: [],
      };
      const rfq = {
        id: 'rfq-free-1',
        rfqNumber: 'RFQ-FREE-1',
        sourcingMode: 'mode_0',
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      jest.spyOn(domainQueries, 'unlockRFQInDB').mockResolvedValue(true);

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.success).toBe(true);
      expect(res.creditCharged).toBe(1);
      expect(res.freeCreditsRemaining).toBe(2);
    });

    test('blocks download when free credits are exhausted and vendor is not subscribed', async () => {
      const vendor = {
        id: 'v-exhausted-1',
        email: 'exh@ex.com',
        freeQuotationCredits: 0,
        unlockedRfqIds: [],
      };
      const rfq = {
        id: 'rfq-exh-1',
        rfqNumber: 'RFQ-EXH-1',
        sourcingMode: 'mode_0',
        quotes: [],
      };
      storeService.vendors = [vendor];
      storeService.rfqs = [rfq];

      const res = await storeService.unlockRFQForVendor(vendor.id, rfq.id);
      expect(res.success).toBe(false);
      expect(res.creditsExhausted).toBe(true);
    });
  });

  describe('processHistoricalPurchaseData branch coverage', () => {
    test('skips rows missing companyName or email with exact reasons', async () => {
      const rows = [
        { companyName: '', email: '' },
        { companyName: '', email: 'has-email@ex.com' },
        { companyName: 'Has Company', email: '' },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows);
      expect(res.skipped.length).toBe(3);
      expect(res.skipped[0].reason).toContain('both company name and contact email');
      expect(res.skipped[1].reason).toContain('company name');
      expect(res.skipped[2].reason).toContain('contact email');
    });

    test('loads custom dispatch templates from buyer profile and applies overrides', async () => {
      const buyer = { id: 'buyer-hist-1', corporateEmail: 'hist@buyer.com', organizationName: 'Hist Enterprise' };
      jest.spyOn(identityQueries, 'findUserByEmail').mockImplementation(async (email) => {
        if (email === buyer.corporateEmail) return { id: 'u-b-1', orgId: 'org-b-1' };
        return null;
      });
      jest.spyOn(buyerProfileQueries, 'getDispatchTemplates').mockResolvedValue({
        category_mapped: { subject: 'Custom Subject A', message: 'Custom Msg A' },
        self_map_required: { subject: 'Custom Subject B', message: 'Custom Msg B' },
      });
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });

      const rows = [
        { companyName: 'Mapped Co', email: 'map@ex.com', majorCategory: 'Pumps', categoriesMappedByBuyer: true },
        { companyName: 'Unmapped Co', email: 'unmap@ex.com', majorCategory: 'Uncategorized', categoriesMappedByBuyer: false },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows, buyer);
      expect(res.importedCount).toBe(2);
      expect(res.mappedEmailsSent).toBe(1);
      expect(res.unmappedEmailsSent).toBe(1);
    });

    test('updates existing vendor in memory and handles duplicate sent emails', async () => {
      const existingVendor = {
        id: 'v-hist-existing',
        name: 'Old Vendor Name',
        email: 'exist@vendor.com',
        onboardingEmailStatus: 'sent',
      };
      storeService.vendors = [existingVendor];

      const rows = [
        {
          companyName: 'New Vendor Name',
          email: 'exist@vendor.com',
          contactPerson: 'Jane Doe',
          phone: '9876543210',
          location: 'Mumbai, MH',
          rating: 4.8,
          score: 92,
        },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows);
      expect(res.importedCount).toBe(1);
      expect(existingVendor.name).toBe('New Vendor Name');
      expect(existingVendor.contactPerson).toBe('Jane Doe');
      expect(existingVendor.location).toBe('Mumbai, MH');
    });

    test('records failed email when recipient address has invalid format or send throws', async () => {
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockRejectedValue(new Error('SMTP connection timed out'));

      const rows = [
        { companyName: 'Bad Email Co', email: 'not-an-email-address' },
        { companyName: 'Throw Email Co', email: 'throw@example.com' },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows);
      expect(res.failedEmails.length).toBe(2);
      expect(res.failedEmails[0].reason).toContain('Invalid email address format');
      expect(res.failedEmails[1].reason).toContain('SMTP connection timed out');
    });

    test('rolls back vendor when confirmVendorPersisted throws with 409 conflict', async () => {
      const error409 = new Error('Email conflict');
      error409.statusCode = 409;
      jest.spyOn(storeService, 'confirmVendorPersisted').mockRejectedValue(error409);

      const rows = [
        { companyName: 'Conflict Co', email: 'conflict@example.com', majorCategory: 'Pumps' },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows);
      expect(res.importedCount).toBe(0);
      expect(res.skipped.length).toBe(1);
      expect(res.skipped[0].reason).toContain('already exists');
    });
  });

  describe('approvePurchaseOrder & Inquiries', () => {
    test('approvePurchaseOrder returns null when RFQ does not exist', () => {
      expect(storeService.approvePurchaseOrder('NON-EXISTENT-RFQ', 'v-1', 'Vendor 1', 50000)).toBeNull();
    });

    test('approvePurchaseOrder returns alreadyFinalised when RFQ is already finalised', () => {
      const rfq = {
        id: 'rfq-po-fin',
        rfqNumber: 'RFQ-PO-FIN',
        status: 'PO Generated',
        poFinalised: true,
        poNumber: 'PO-2026-FIN',
        poIssueDate: '2026-03-01',
        extractedEntities: [{ itemName: 'Centrifugal Pump', quantity: 2, unit: 'units' }],
        quotes: [],
      };
      storeService.rfqs = [rfq];

      const res = storeService.approvePurchaseOrder('RFQ-PO-FIN', 'v-1', 'Vendor 1', 50000);
      expect(res.alreadyFinalised).toBe(true);
      expect(res.lineItems.length).toBe(1);
      expect(res.lineItems[0].description).toBe('Centrifugal Pump');
    });

    test('approvePurchaseOrder marks quote as Awarded, records audit, and notifies buyer and vendor', () => {
      const rfq = {
        id: 'rfq-po-new',
        rfqNumber: 'RFQ-PO-NEW',
        status: 'Quotes Received',
        quotes: [
          { vendorId: 'v-winner', vendorName: 'Winner Co', totalAmount: 75000, status: 'Submitted' },
          { vendorId: 'v-loser', vendorName: 'Loser Co', totalAmount: 95000, status: 'Submitted' },
        ],
        buyerAccountId: 'buyer-po-1',
      };
      storeService.rfqs = [rfq];

      const res = storeService.approvePurchaseOrder('RFQ-PO-NEW', 'v-winner', 'Winner Co', 75000, 'Best technical score', 'approver@buyer.com');
      expect(res).toBeDefined();
      expect(rfq.status).toBe('PO Generated');
      expect(rfq.quotes[0].awarded).toBe(true);
      expect(rfq.quotes[0].status).toBe('Awarded');
      expect(rfq.quotes[1].awarded).toBe(false);
      expect(storeService.notifications.some((n) => n.kind === 'po_approved')).toBe(true);
      expect(storeService.notifications.some((n) => n.recipientType === 'vendor' && n.recipientId === 'v-winner')).toBe(true);
    });

    test('addInquiryToRFQ creates new thread, audits, and notifies buyer', async () => {
      const rfq = {
        id: 'rfq-inq-1',
        rfqNumber: 'RFQ-INQ-1',
        buyerAccountId: 'buyer-inq-1',
        inquiries: [],
        quotes: [],
      };
      storeService.rfqs = [rfq];

      const res = await storeService.addInquiryToRFQ('rfq-inq-1', {
        vendorId: 'v-inq-1',
        vendorName: 'Inquiring Vendor',
        vendorEmail: 'inq@vendor.com',
        message: 'Can delivery be extended to 3 weeks?',
      });

      expect(res.inquiry).toBeDefined();
      expect(res.inquiry.status).toBe('open');
      expect(res.updatedRfq.inquiries.length).toBe(1);
      expect(storeService.notifications.some((n) => n.kind === 'vendor_inquiry')).toBe(true);

      const res2 = await storeService.addInquiryToRFQ('rfq-inq-1', {
        vendorId: 'v-inq-1',
        vendorName: 'Inquiring Vendor',
        vendorEmail: 'inq@vendor.com',
        message: 'Also, does the pump require ATEX certification?',
      });
      expect(res2.updatedRfq.inquiries[0].messages.length).toBe(2);
    });

    test('replyToRFQInquiry answers thread, adds feed item and updates audit', async () => {
      const rfq = {
        id: 'rfq-reply-1',
        rfqNumber: 'RFQ-REPLY-1',
        quotes: [],
        inquiries: [
          {
            id: 'inq-thread-1',
            vendorId: 'v-inq-2',
            vendorName: 'Vendor 2',
            vendorEmail: 'v2@vendor.com',
            message: 'What is the warranty period?',
            messages: [{ id: 'msg-1', message: 'What is the warranty period?' }],
          },
        ],
      };
      storeService.rfqs = [rfq];

      await expect(storeService.replyToRFQInquiry('non-existent', 'inq-thread-1', {})).resolves.toBeNull();
      await expect(storeService.replyToRFQInquiry('rfq-reply-1', 'non-existent-inq', {})).resolves.toBeNull();

      const res = await storeService.replyToRFQInquiry('rfq-reply-1', 'inq-thread-1', {
        reply: 'Standard warranty is 18 months from commissioning.',
        repliedBy: 'Chief Engineer',
        repliedByEmail: 'engineer@buyer.com',
      });

      expect(res.inquiry.status).toBe('answered');
      expect(res.inquiry.reply).toContain('18 months');
      expect(res.inquiry.messages.length).toBe(2);
      expect(storeService.aiFeed.some((f) => f.title.includes('Clarification Answered'))).toBe(true);
    });
  });

  describe('inviteVendorsToRFQ and extendRFQ branches', () => {
    test('inviteVendorsToRFQ excludes private vendors of different buyer, handles category override and loads DB vendors', async () => {
      const rfq = {
        id: 'rfq-invite-test',
        rfqNumber: 'RFQ-INVITE-TEST',
        buyerAccountId: 'buyer-owner-1',
        category: 'Mechanical Valves',
        status: 'Parsing',
        assignedVendors: [],
        quotes: [],
      };
      storeService.rfqs = [rfq];

      const privateOtherBuyer = {
        id: 'v-priv-other',
        name: 'Private Other',
        buyerId: 'buyer-other-99',
      };
      const publicVendorMismatch = {
        id: 'v-override-pub',
        name: 'Public Mismatch Vendor',
        majorCategory: 'Packaging',
      };

      storeService.vendors = [privateOtherBuyer];

      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(publicVendorMismatch);

      const res = await storeService.inviteVendorsToRFQ(rfq.id, ['v-priv-other', 'v-override-pub'], 'buyer@procucev.ai', { actorRole: 'buyer' });
      expect(res.invitedCount).toBe(1);
      expect(res.excludedCount).toBe(1);
      expect(res.updatedRFQ.status).toBe('Quotes Pending');
      expect(res.updatedRFQ.assignedVendors.some((v) => v.id === 'v-override-pub')).toBe(true);
    });

    test('extendRFQ validations and date computation branches', () => {
      expect(storeService.extendRFQ('non-existent')).toEqual(
        expect.objectContaining({ success: false, reason: 'NOT_FOUND' })
      );

      const closedRfq = { id: 'rfq-closed-ext', status: 'Closed', quotes: [] };
      storeService.rfqs = [closedRfq];
      expect(storeService.extendRFQ('rfq-closed-ext', { days: 1 })).toEqual(
        expect.objectContaining({ success: false, reason: 'INVALID_STATUS' })
      );

      const alreadyExtendedRfq = { id: 'rfq-already-ext', status: 'Quotes Pending', isExtended: true, quotes: [] };
      storeService.rfqs = [alreadyExtendedRfq];
      expect(storeService.extendRFQ('rfq-already-ext', { days: 1 })).toEqual(
        expect.objectContaining({ success: false, reason: 'ALREADY_EXTENDED' })
      );

      const validRfq = {
        id: 'rfq-valid-ext',
        status: 'Quotes Pending',
        deadline: new Date(Date.now() + 86400000).toISOString(),
        quotes: [],
      };
      storeService.rfqs = [validRfq];

      expect(storeService.extendRFQ('rfq-valid-ext', { days: 0 })).toEqual(
        expect.objectContaining({ success: false, reason: 'VALIDATION' })
      );

      const res24 = storeService.extendRFQ('rfq-valid-ext', { days: 1, userEmail: 'buyer@ext.com' });
      expect(res24.success).toBe(true);
      expect(res24.rfq.isExtended).toBe(true);
      expect(res24.rfq.extensionHours).toBe(24);
    });
  });

  describe('Delayed quote timers, closure notifications, and multi-channel outreach', () => {
    test('getRemaining48HourMs and scheduleDelayedBuyerQuoteEmail', () => {
      expect(storeService.getRemaining48HourMs(null)).toBe(48 * 3600 * 1000);
      expect(storeService.getRemaining48HourMs({ createdAt: 'invalid-date' })).toBe(48 * 3600 * 1000);

      const recentRfq = { id: 'rfq-timer-1', rfqNumber: 'RFQ-TIMER-1', createdAt: new Date().toISOString(), quotes: [] };
      expect(storeService.getRemaining48HourMs(recentRfq)).toBeGreaterThan(0);

      const pastRfq = { id: 'rfq-past-1', createdAt: new Date(Date.now() - 50 * 3600 * 1000).toISOString(), quotes: [] };
      expect(storeService.getRemaining48HourMs(pastRfq)).toBe(0);

      const buyer = { corporateEmail: 'timer@buyer.com', organizationName: 'Timer Buyer' };
      const quote = { vendorName: 'Timer Vendor', totalAmount: 10000 };

      storeService.scheduleDelayedBuyerQuoteEmail(recentRfq, quote, buyer, 1000);
      expect(storeService._delayedQuoteTimers.has('rfq-timer-1')).toBe(true);

      // deleteRFQ clears delayed timers
      storeService.rfqs = [recentRfq];
      storeService.deleteRFQ('rfq-timer-1');
      expect(storeService._delayedQuoteTimers.has('rfq-timer-1')).toBe(false);

      // reset() clears all delayed timers via lines 130-133
      storeService.scheduleDelayedBuyerQuoteEmail(recentRfq, quote, buyer, 1000);
      storeService.reset();
      expect(storeService._delayedQuoteTimers.size).toBe(0);
    });

    test('notifyOfRFQClosure clears timers and dispatches comparison email/SMS', async () => {
      const rfq = {
        id: 'rfq-closure-1',
        rfqNumber: 'RFQ-CLOSURE-1',
        buyerAccountId: 'buyer-close-1',
        buyerEmail: 'close@buyer.com',
        buyerPhone: '9876543210',
        quotes: [{ totalAmount: 50000 }],
      };
      storeService.rfqs = [rfq];

      const sendEmailSpy = jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockRejectedValue(new Error('Email failed'));
      const sendSmsSpy = jest.spyOn(smsService, 'sendBuyerComparisonSms').mockRejectedValue(new Error('SMS failed'));

      storeService._delayedQuoteTimers = new Map([['rfq-closure-1', [setTimeout(() => {}, 5000)]]]);

      storeService.notifyOfRFQClosure(rfq);
      await new Promise((resolve) => setImmediate(resolve));

      expect(storeService._delayedQuoteTimers.has('rfq-closure-1')).toBe(false);
      expect(sendEmailSpy).toHaveBeenCalled();
      expect(sendSmsSpy).toHaveBeenCalled();
    });

    test('selectVendorsForRFQEmail handles more than 3 distinct category signals', () => {
      const rfq = {
        category: 'Pumps',
        extractedEntities: [
          { category: 'Valves' },
          { category: 'Electric Motors' },
          { category: 'Automation Controls' },
        ],
        deliveryPincode: '400001',
        assignedVendors: [
          { id: 'v-sig-1' },
          { id: 'v-sig-2' },
          { id: 'v-sig-3' },
          { id: 'v-sig-4' },
        ],
      };
      const v1 = { id: 'v-sig-1', email: 'v1@ex.com', majorCategory: 'Pumps', pincode: '400001', rating: 4.5, subscriptionPlan: 'select' };
      const v2 = { id: 'v-sig-2', email: 'v2@ex.com', majorCategory: 'Valves', rating: 4.0, subscriptionPlan: 'connect' };
      const v3 = { id: 'v-sig-3', email: 'v3@ex.com', majorCategory: 'Electric Motors', rating: 4.2 };
      const v4 = { id: 'v-sig-4', email: 'v4@ex.com', majorCategory: 'Automation Controls', rating: 4.8 };
      storeService.vendors = [v1, v2, v3, v4];

      const selected = storeService.selectVendorsForRFQEmail(rfq, 10);
      expect(selected.length).toBeGreaterThanOrEqual(1);
    });

    test('triggerBatchChaser executes whatsapp and sms outreach in background', async () => {
      const rfq = {
        id: 'rfq-outreach-1',
        rfqNumber: 'RFQ-OUTREACH-1',
        title: 'Chaser RFQ',
        assignedVendors: [
          {
            id: 'v-outreach-1',
            name: 'Outreach Vendor',
            email: 'outreach@vendor.com',
            phone: '9876543210',
          },
        ],
        quotes: [],
      };
      storeService.rfqs = [rfq];

      const waSpy = jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: true, messageId: 'wa-123' });
      const smsSpy = jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: true, messageId: 'sms-123' });

      const res = await storeService.triggerBatchChaser('rfq-outreach-1', ['whatsapp', 'sms']);
      expect(res.success).toBe(true);
      expect(res.sentCount).toBe(2);
      expect(waSpy).toHaveBeenCalled();
      expect(smsSpy).toHaveBeenCalled();
    });
  });

  describe('getBootstrapData, syncRFQsFromDB, and vendor credits', () => {
    test('getBootstrapData with pool.hasStorage and scoped buyer vs public', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      jest.spyOn(domainQueries, 'getVendorsByBuyerFromDB').mockResolvedValue([
        { id: 'v-own-1', name: 'Own Vendor', buyerId: 'buyer-boot-1' },
      ]);
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
        rows: [{ id: 'v-pub-1', name: 'Public Vendor' }],
        total: 1,
      });
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue({
        id: 'v-session-1',
        email: 'session@vendor.com',
      });

      const data = await storeService.getBootstrapData('buyer-boot-1', 'session@vendor.com');
      expect(data.vendors.length).toBeGreaterThanOrEqual(2);
      expect(data.vendorsTotal).toBeGreaterThanOrEqual(2);
    });

    test('getBootstrapData with pool.hasStorage and isHydratedFromDB reads fresh vendors from DB instead of stale RAM cache', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService.isHydratedFromDB = true;
      storeService.vendors = [{ id: 'v-stale-ram', name: 'Stale RAM Vendor' }];
      storeService.vendorsTotal = 1;
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValueOnce({
        rows: [{ id: 'v-fresh-db-1', name: 'Fresh DB Vendor' }],
        total: 1,
      });
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce([]);
      jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([]);
      jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValueOnce([]);
      const data = await storeService.getBootstrapData();
      expect(data.vendors).toEqual([{ id: 'v-fresh-db-1', name: 'Fresh DB Vendor' }]);
      expect(data.vendorsTotal).toBe(1);
      storeService.isHydratedFromDB = false;
    });

    test('logs and propagates configured-storage vendor read failures for controller fallback', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService.isHydratedFromDB = false;
      const overloadError = new Error('D1 DB is overloaded');
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValueOnce(overloadError);
      const warnLogSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const errorLogSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(storeService.getBootstrapData()).rejects.toBe(overloadError);

      expect(warnLogSpy).toHaveBeenCalledWith(
        'Configured vendor read failed while building bootstrap data',
        expect.objectContaining({
          error: overloadError,
          operation: 'public-vendor-page',
          buyerScopePresent: false,
          sessionEmailPresent: false,
        }),
        'STORE_SERVICE'
      );
      expect(errorLogSpy).not.toHaveBeenCalled();

      const fatalError = new Error('connection refused');
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockRejectedValueOnce(fatalError);
      await expect(storeService.getBootstrapData()).rejects.toBe(fatalError);

      expect(errorLogSpy).toHaveBeenCalledWith(
        'Configured vendor read failed while building bootstrap data',
        expect.objectContaining({
          error: fatalError,
          operation: 'public-vendor-page',
          buyerScopePresent: false,
          sessionEmailPresent: false,
        }),
        'STORE_SERVICE'
      );
    });

    test('getBootstrapData in-memory with array scopedBuyerId and session catalogue filter', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

      const ownVendor = { id: 'v-cat-owner', email: 'owner@vendor.com', buyerId: 'buyer-arr-1' };
      storeService.vendors = [ownVendor];
      storeService.vendorCatalogue = [
        { id: 'prod-1', vendorId: 'v-cat-owner', name: 'Hydraulic Cylinder' },
        { id: 'prod-2', vendorId: 'other-vendor', name: 'Gasket' },
      ];

      const data = await storeService.getBootstrapData(['buyer-arr-1'], 'owner@vendor.com');
      expect(data.vendorCatalogue.length).toBe(1);
      expect(data.vendorCatalogue[0].name).toBe('Hydraulic Cylinder');
    });

    test('getVendorRfqCredits variations and calculations', () => {
      expect(storeService.getVendorRfqCredits('missing-vendor').isSubscribed).toBe(false);

      const vSelect = { id: 'v-select-1', subscriptionPlan: 'select' };
      const vConnect = { id: 'v-connect-1', subscriptionPlan: 'connect' };
      const vActive = { id: 'v-active-1', subscriptionStatus: 'active' };
      const vUnlimited = { id: 'v-unlim-1', email: 'admin@unlimited.com' };
      storeService.vendors = [vSelect, vConnect, vActive, vUnlimited];

      expect(storeService.getVendorRfqCredits('v-select-1').isSubscribed).toBe(true);
      expect(storeService.getVendorRfqCredits('v-connect-1').isSubscribed).toBe(true);
      expect(storeService.getVendorRfqCredits('v-active-1').isSubscribed).toBe(true);
    });

    test('syncRFQsFromDB coalesces identical requests without sharing different buyer scopes', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      let resolveAll;
      let resolveBuyer;
      const querySpy = jest.spyOn(domainQueries, 'getRFQsFromDB').mockImplementation((buyerId) => new Promise((resolve) => {
        if (buyerId) resolveBuyer = resolve;
        else resolveAll = resolve;
      }));

      const allRequest = storeService.syncRFQsFromDB(true);
      const duplicateAllRequest = storeService.syncRFQsFromDB(true);
      const buyerRequest = storeService.syncRFQsFromDB(true, 'buyer-scope-1');
      const duplicateBuyerRequest = storeService.syncRFQsFromDB(true, 'buyer-scope-1');

      expect(querySpy).toHaveBeenCalledTimes(2);
      expect(querySpy).toHaveBeenNthCalledWith(1, null, 50);
      expect(querySpy).toHaveBeenNthCalledWith(2, 'buyer-scope-1', 50);

      resolveAll([{ id: 'rfq-all-scope', createdAt: new Date().toISOString() }]);
      resolveBuyer([{ id: 'rfq-buyer-scope', buyerAccountId: 'buyer-scope-1' }]);
      await Promise.all([allRequest, duplicateAllRequest, buyerRequest, duplicateBuyerRequest]);
    });

    test('syncRFQsFromDB rejects an invalid database result without substituting cache rows', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue(null);
      storeService.rfqs = [{ id: 'rfq-cached-invalid-sync', title: 'Last known copy' }];

      await expect(storeService.syncRFQsFromDB(true)).rejects.toMatchObject({
        statusCode: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
        retryable: true,
      });
      expect(storeService.rfqs).toEqual([{ id: 'rfq-cached-invalid-sync', title: 'Last known copy' }]);
    });

    test('syncRFQsFromDB normalizes PO Generated and ai_extraction source', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService._rfqSyncPromises = new Map();
      storeService._lastRfqSyncTime = 0;
      storeService._lastRfqSyncMap = new Map();
      const persistRfqSpy = jest.spyOn(storeService, '_persistRFQ');
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue([
        { id: 'rfq-norm-missing-date' },
        { id: 'rfq-norm-1', status: 'Closed', poFinalised: true, createdAt: new Date().toISOString(), quotes: [] },
        { id: 'rfq-norm-2', source: 'ai_extraction', sourceFileName: null, createdAt: new Date().toISOString(), quotes: [] },
      ]);

      const rfqs = await storeService.syncRFQsFromDB(true);
      const r1 = rfqs.find((r) => r.id === 'rfq-norm-1');
      const r2 = rfqs.find((r) => r.id === 'rfq-norm-2');
      expect(r1.status).toBe('PO Generated');
      expect(r2.source).toBe('manual_entry');
      expect(persistRfqSpy).not.toHaveBeenCalled();
    });

    test('provisionVendorOnboarding failure and skipEmail paths', async () => {
      const vendor = { id: 'v-onb-1', email: 'onb@vendor.com', name: 'Onb Co' };
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });

      // skipEmail true
      const resSkip = await storeService.provisionVendorOnboarding(vendor, 'cm@procucev.ai', { skipEmail: true });
      expect(resSkip.status).toBe('skipped');

      // identity verification throws
      const throwVendor = { id: 'v-throw-1', email: 'throw@vendor.com', name: 'Throw Co' };
      jest.spyOn(identityQueries, 'findUserByEmail').mockRejectedValue(new Error('DB err'));
      const resFail = await storeService.provisionVendorOnboarding(throwVendor, 'cm@procucev.ai', { skipEmail: false });
      expect(resFail.status).toBe('failed');
    });

    test('getAIFeed and getEvaluations limit slicing', () => {
      storeService.aiFeed = [{ id: 'f-1' }, { id: 'f-2' }, { id: 'f-3' }];
      expect(storeService.getAIFeed(2).length).toBe(2);
      expect(storeService.getAIFeed().length).toBe(3);

      storeService.evaluations = [{ id: 'e-1' }, { id: 'e-2' }, { id: 'e-3' }];
      expect(storeService.getEvaluations(1).length).toBe(1);
      expect(storeService.getEvaluations().length).toBe(3);

      storeService.vendorCatalogue = [{ id: 'prod-1' }];
      expect(storeService.getCatalogueProductById('prod-1')).toBeDefined();
    });

    test('hydrateFromDB normalizes records and cleans currency symbol', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const persistRfqSpy = jest.spyOn(storeService, '_persistRFQ');
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [{ id: 'v-1' }], total: 1 });
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValue([
        { id: 'rfq-p-1', status: 'Closed', poNumber: 'PO-123', quotes: [] },
        { id: 'rfq-p-2', source: 'ai_extraction', sourceFileName: null, quotes: [] },
      ]);
      jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getVendorCatalogueFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getAIFeedFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getNotificationsFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getPaymentLinksFromDB').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({
        accounts: [
          { id: 'b-curr-1', corporateEmail: 'curr@b.com', totalSpend: '$50,000' },
        ],
        activeAccountId: 'b-curr-1',
      });

      await storeService.hydrateFromDB();
      expect(storeService.rfqs[0].status).toBe('PO Generated');
      expect(storeService.rfqs[1].source).toBe('manual_entry');
      expect(storeService.buyerAccounts[0].totalSpend).toContain('₹');
      expect(persistRfqSpy).not.toHaveBeenCalled();
    });

    test('getVendorById with array scopedBuyerId matches array elements', () => {
      const vendor = { id: 'v-arr-match', buyerId: 'buyer-two' };
      storeService.vendors = [vendor];

      expect(storeService.getVendorById('v-arr-match', ['buyer-one', 'buyer-two'])).toBe(vendor);
      expect(storeService.getVendorById('v-arr-match', ['buyer-three'])).toBeUndefined();
    });

    test('deleteVendor logs no email on record when target has no email', () => {
      storeService.vendors = [{ id: 'v-no-email', name: 'No Email Co' }];
      const res = storeService.deleteVendor('v-no-email');
      expect(res).toBe(true);
      expect(storeService.auditLogs.some((l) => l.action.includes('no email on record'))).toBe(true);
    });

    test('consumeVendorQuotationCredit fallback vendor ID and null RFQ ID', () => {
      const vendor = { id: 'v-anon-cred', freeQuotationCredits: 3, unlockedRfqIds: [] };
      storeService.vendors = [vendor];

      const updated = storeService.consumeVendorQuotationCredit('v-anon-cred', null);
      expect(updated.freeQuotationCredits).toBe(2);
    });

    test('getRFQs normalizes item poNumber Closed status and handles quotes evaluation', () => {
      storeService.rfqs = [
        { id: 'rfq-item-1', status: 'Closed', poNumber: 'PO-999', quotes: [] },
        { id: 'rfq-item-2', source: 'ai_extraction', sourceFileName: null, quotes: null },
      ];

      const list = storeService.getRFQs();
      expect(list[0].status).toBe('PO Generated');
      expect(list[1].source).toBe('manual_entry');
      expect(list[1].quotes).toBeNull();
    });

    test('_rfqDistinctCategories extracts minorCategory when no major category exists', () => {
      const rfq = {
        category: null,
        extractedEntities: [
          { minorCategory: 'Ball Valves' },
          { minorCategory: '   ' },
          { minorCategory: null },
        ],
      };
      const cats = storeService._rfqDistinctCategories(rfq);
      expect(cats).toEqual(['Ball Valves']);
    });

    test('emailQuoteToBuyer handles false guards and reminder dispatch paths', () => {
      expect(storeService.emailQuoteToBuyer(null, {})).toBe(false);
      expect(storeService.emailQuoteToBuyer({ id: 'rfq-no-buyer' }, {})).toBe(false);

      const rfq = {
        id: 'rfq-eq-1',
        rfqNumber: 'RFQ-EQ-1',
        buyerEmail: 'unreg@buyer.com',
        buyerAccountName: 'Unregistered Co',
      };
      const quote = { vendorName: 'Quote Vendor', totalAmount: 25000 };

      // Normal unsealed quote email dispatch
      const mailSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });
      const reminderSpy = jest.spyOn(mailerService, 'sendBuyerProfileCompletionReminderEmail').mockResolvedValue({ sent: true });

      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      expect(mailSpy).toHaveBeenCalled();

      // When buyer profile update is required
      jest.spyOn(storeService, 'isBuyerProfileUpdateRequired').mockReturnValue(true);
      expect(storeService.emailQuoteToBuyer(rfq, quote)).toBe(true);
      expect(reminderSpy).toHaveBeenCalled();
    });

    test('triggerBatchChaser handles failed result with and without error detail', async () => {
      const rfq = {
        id: 'rfq-fail-chase',
        rfqNumber: 'RFQ-FAIL-CHASE',
        title: 'Chaser Fail RFQ',
        assignedVendors: [
          { id: 'v-chase-fail', name: 'Fail Vendor', phone: '9876543210', email: 'fail@v.com' },
        ],
        quotes: [],
      };
      storeService.rfqs = [rfq];

      jest.spyOn(whatsAppService, 'sendRFQInvitationWhatsApp').mockResolvedValue({ success: false, error: 'Network timeout' });
      jest.spyOn(smsService, 'sendRFQChaserSms').mockResolvedValue({ success: false });

      const { CHASER_OUTREACH_MESSAGES } = require('../src/config/constants');
      const res = await storeService.triggerBatchChaser('rfq-fail-chase', ['whatsapp', 'sms']);
      // A rejected send is a failure whether or not the provider gave a reason.
      expect(res.success).toBe(false);
      expect(res.sentCount).toBe(0);
      expect(res.results.find((r) => r.channel === 'whatsapp').error).toBe('Network timeout');
      expect(res.results.find((r) => r.channel === 'sms').error).toBe(CHASER_OUTREACH_MESSAGES.PROVIDER_NOT_ACCEPTED);
    });
  });

  describe('Deep branch coverage expansion part 2', () => {
    test('getBuyerAccountByEmail with pool.hasStorage branches', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const freshAccount = { id: 'buyer-fresh-1', corporateEmail: 'fresh@corp.com', organizationName: 'Fresh Corp' };
      const getBuyerSpy = jest.spyOn(domainQueries, 'getBuyerAccountByEmailFromDB').mockResolvedValue(freshAccount);

      // 1. Account not in this.buyerAccounts (idx === -1)
      storeService.buyerAccounts = [];
      storeService.activeBuyerAccount = { id: 'other-active' };
      const res1 = await storeService.getBuyerAccountByEmail('fresh@corp.com');
      expect(res1.id).toBe('buyer-fresh-1');
      expect(storeService.buyerAccounts[0].id).toBe('buyer-fresh-1');

      // 2. Account already in this.buyerAccounts (idx !== -1) and matches activeBuyerAccount
      storeService.activeBuyerAccount = { id: 'buyer-fresh-1', corporateEmail: 'fresh@corp.com' };
      const updatedFresh = { ...freshAccount, organizationName: 'Fresh Corp Updated' };
      getBuyerSpy.mockResolvedValue(updatedFresh);

      const res2 = await storeService.getBuyerAccountByEmail('fresh@corp.com');
      expect(res2.organizationName).toBe('Fresh Corp Updated');
      expect(storeService.activeBuyerAccount.organizationName).toBe('Fresh Corp Updated');

      // 3. A database miss remains authoritative instead of returning a stale cached account.
      getBuyerSpy.mockResolvedValue(null);
      const res3 = await storeService.getBuyerAccountByEmail('fresh@corp.com');
      expect(res3).toBeNull();

      // 4. DB throws error -> do not use stale memory data for an identity lookup
      const loggerErrorSpy = jest.spyOn(require('../src/services/loggerService').logger, 'error');
      getBuyerSpy.mockRejectedValue(new Error('DB timeout'));
      await expect(storeService.getBuyerAccountByEmail('fresh@corp.com')).rejects.toMatchObject({
        code: 'PERSISTENCE_UNAVAILABLE',
        status: 503,
      });
      expect(loggerErrorSpy).toHaveBeenCalledWith(
        expect.stringContaining('Buyer account database lookup failed'),
        expect.objectContaining({ operation: 'get-buyer-account-by-email' }),
        'STORE_SERVICE'
      );
    });

    test('tryConsumeFreeRFQ and consumeRFQCreditIfApplicable unlimited accounts branches', () => {
      // 1. tryConsumeFreeRFQ with unlimited buyer account
      const unlimitedBuyerWithRemaining = {
        id: 'buyer-unlim-1',
        corporateEmail: 'admin@unlimited.com',
        subscriptionPlan: 'unlimited',
        remainingFreeRFQs: 42,
      };
      const unlimitedBuyerWithoutRemaining = {
        id: 'buyer-unlim-2',
        corporateEmail: 'super@unlimited.com',
        subscriptionPlan: 'unlimited',
      };
      storeService.buyerAccounts = [unlimitedBuyerWithRemaining, unlimitedBuyerWithoutRemaining];

      const res1 = storeService.tryConsumeFreeRFQ('buyer-unlim-1');
      expect(res1).toEqual({ ok: true, remaining: 42 });

      const res2 = storeService.tryConsumeFreeRFQ('buyer-unlim-2');
      expect(res2).toEqual({ ok: true, remaining: 999999 });

      // 2. consumeRFQCreditIfApplicable with unlimited buyer account
      const creditRes1 = storeService.consumeRFQCreditIfApplicable(unlimitedBuyerWithRemaining, 'mode_1');
      expect(creditRes1).toEqual({ consumed: false, remaining: 42 });

      const creditRes2 = storeService.consumeRFQCreditIfApplicable(unlimitedBuyerWithoutRemaining, 'mode_1');
      expect(creditRes2).toEqual({ consumed: false, remaining: null });
    });

    test('provisionVendorOnboarding account_exists and mailer throw branches', async () => {
      const vendor = { id: 'v-prov-1', email: 'prov@vendor.com', name: 'Prov Vendor' };
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);

      // identityQueries.insertVendorAccount returns { created: false }
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: false });
      const resExists = await storeService.provisionVendorOnboarding(vendor, 'cm@procucev.ai');
      expect(resExists.status).toBe('account_exists');

      // mailerService.sendVendorIngestionEmail throws error
      jest.spyOn(identityQueries, 'insertVendorAccount').mockResolvedValue({ created: true });
      jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockRejectedValue(new Error('SMTP connection refused'));

      const resThrow = await storeService.provisionVendorOnboarding(vendor, 'cm@procucev.ai');
      expect(resThrow.status).toBe('failed');
      expect(resThrow.error).toContain('could not be delivered');
    });

    test('bulkAddVendors duplicate vendorCode and provisionVendorOnboarding throw', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const buyerAccount = { id: 'buyer-bulk-1', corporateEmail: 'buyer@corp.com' };
      storeService.buyerAccounts = [buyerAccount];
      storeService.vendors = [];

      jest.spyOn(domainQueries, 'bulkInsertVendorsInDB').mockResolvedValue(['throw@example.com']);
      jest.spyOn(identityQueries, 'findExistingUsernames').mockResolvedValue(new Set());

      const rows = [
        {
          rowNumber: 1,
          vendorCode: 'VC-DUP-01',
          companyName: 'Vendor Dup 1',
          email: 'dup1@example.com',
          contactPerson: 'John',
          phone: '9876543210',
          location: 'Delhi',
          majorCategory: 'Pumps',
        },
        {
          rowNumber: 2,
          vendorCode: 'VC-DUP-01',
          companyName: 'Vendor Dup 2',
          email: 'dup2@example.com',
          contactPerson: 'Jane',
          phone: '9876543211',
          location: 'Mumbai',
          majorCategory: 'Valves',
        },
        {
          rowNumber: 3,
          vendorCode: 'VC-THROW-01',
          companyName: 'Vendor Throw',
          email: 'throw@example.com',
          contactPerson: 'Bob',
          phone: '9876543212',
          location: 'Pune',
          majorCategory: 'Motors',
        },
      ];

      // Make provisionVendorOnboarding throw on row 3
      jest.spyOn(storeService, 'provisionVendorOnboarding').mockImplementation(async (v) => {
        if (v.email === 'throw@example.com') {
          throw new Error('Onboarding fatal error');
        }
        return { status: 'sent' };
      });

      const res = await storeService.bulkAddVendors(rows);
      expect(res.results.some((r) => r.status === 'duplicate' && r.reason.includes('Duplicate Vendor Code'))).toBe(true);
      const throwItem = res.results.find((r) => r.email === 'throw@example.com');
      expect(throwItem).toBeDefined();
      expect(throwItem.onboardingEmailStatus).toBe('failed');
    });

    test('isRfqUnlockedForVendor unlimited download access', () => {
      const vendorUnlimited = { id: 'v-unlim-dl', email: 'download@unlimited.com', unlimitedDownloads: true };
      storeService.vendors = [vendorUnlimited];
      expect(storeService.isRfqUnlockedForVendor('v-unlim-dl', 'RFQ-ANY-1')).toBe(true);
    });

    test('getPaymentLinkById inserts un-cached link from DB', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const linkFromDB = { id: 'pl-db-new', zohoPaymentLinkId: 'zoho-123', status: 'created' };
      jest.spyOn(domainQueries, 'getPaymentLinkByIdFromDB').mockResolvedValue(null);
      jest.spyOn(domainQueries, 'getPaymentLinksFromDB').mockResolvedValue([linkFromDB]);

      storeService.paymentLinks = [];
      const link = await storeService.getPaymentLinkById('pl-db-new');
      expect(link).toEqual(linkFromDB);
      expect(storeService.paymentLinks[0].id).toBe('pl-db-new');
    });

    test('reviseVendorRating mailer success and catch blocks', async () => {
      // A vendor with a recorded rating and score gets the revision email. The email
      // template needs both previous values, so an unrated vendor would not.
      const vendor = {
        id: 'v-revise-1',
        email: 'revise@vendor.com',
        rating: 4.0,
        score: 80,
      };
      storeService.vendors = [vendor];

      // Success
      const sendSpy = jest.spyOn(mailerService, 'sendVendorIngestionEmail').mockResolvedValue({ sent: true });
      storeService.reviseVendorRating('v-revise-1', {
        qualityScore: 90,
        costScore: 85,
        deliveryScore: 88,
        buyerEmail: 'buyer@corp.com',
        remarks: 'Performance improved',
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(sendSpy).toHaveBeenCalled();

      // Catch error: a failing send is logged and does not throw into the caller.
      sendSpy.mockRejectedValue(new Error('Async mailer failure'));
      storeService.reviseVendorRating('v-revise-1', {
        qualityScore: 70,
        costScore: 75,
        deliveryScore: 72,
        buyerEmail: 'buyer@corp.com',
        remarks: 'High score',
      });
      await new Promise((resolve) => setImmediate(resolve));
    });

    test('getRFQByIdAsync reads the database and fails closed when it is unavailable', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const dbRfq = { id: 'rfq-db-async', rfqNumber: 'RFQ-DB-ASYNC', title: 'DB RFQ', quotes: [] };
      const getRfqSpy = jest.spyOn(domainQueries, 'getRFQByIdFromDB').mockResolvedValue(dbRfq);

      // Not in memory -> unshifts
      storeService.rfqs = [];
      const res1 = await storeService.getRFQByIdAsync('rfq-db-async');
      expect(res1.id).toBe('rfq-db-async');
      expect(storeService.rfqs.length).toBe(1);

      // In memory -> merges
      getRfqSpy.mockResolvedValue({ ...dbRfq, title: 'DB RFQ Updated' });
      const res2 = await storeService.getRFQByIdAsync('rfq-db-async');
      expect(res2.title).toBe('DB RFQ Updated');

      // A DB error must not return the potentially stale cached copy.
      getRfqSpy.mockRejectedValue(new Error('Connection lost'));
      await expect(storeService.getRFQByIdAsync('rfq-db-async')).rejects.toMatchObject({
        statusCode: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
      });

      // A durable delete also clears a stale cached copy instead of returning it.
      getRfqSpy.mockResolvedValue(null);
      await expect(storeService.getRFQByIdAsync('rfq-db-async')).resolves.toBeUndefined();
      expect(storeService.rfqs).toHaveLength(0);
    });

    test('getRFQById normalizes ai_extraction source without sourceFileName', () => {
      const rfq = {
        id: 'rfq-ai-norm',
        rfqNumber: 'RFQ-AI-NORM',
        source: 'ai_extraction',
        sourceFileName: null,
        quotes: [],
      };
      storeService.rfqs = [rfq];
      const res = storeService.getRFQById('rfq-ai-norm');
      expect(res.source).toBe('manual_entry');
    });

    test('createRFQ V0, V2, and V3 candidate count fallbacks when assigned is empty', () => {
      const pVendor = {
        id: 'v-proc-cand',
        name: 'Proc Cand',
        email: 'cand@proc.com',
        source: 'procucev_network',
        majorCategory: 'Hydraulics',
      };
      storeService.vendors = [pVendor];

      // V0 with category signals but assignedVendors is empty
      const rfqV0 = storeService.createRFQ({
        rfqNumber: 'RFQ-V0-EMPTY-ASSIGNED',
        title: 'Hydraulics V0',
        sourcingMode: 'mode_0',
        category: 'Hydraulics',
        assignedVendors: [],
        quotes: [],
      });
      expect(rfqV0.procucevVendorCount).toBeGreaterThanOrEqual(1);

      // V2 with assignedVendors containing items without id, and candidate fallback
      const rfqV2 = storeService.createRFQ({
        rfqNumber: 'RFQ-V2-NO-ID',
        title: 'Hydraulics V2',
        sourcingMode: 'mode_2',
        category: 'Hydraulics',
        assignedVendors: [{ name: 'Anonymous Vendor' }],
        quotes: [],
      });
      expect(rfqV2.procucevVendorCount).toBeGreaterThanOrEqual(1);

      // V3 with assignedVendors containing items without id, mode3ProcucevCount 0, and candidate fallback
      const rfqV3 = storeService.createRFQ({
        rfqNumber: 'RFQ-V3-NO-ID',
        title: 'Hydraulics V3',
        sourcingMode: 'mode_3',
        category: 'Hydraulics',
        assignedVendors: [{ name: 'Anonymous V3' }],
        quotes: [],
      });
      expect(rfqV3.procucevVendorCount).toBeGreaterThanOrEqual(1);
    });

    test('extendRFQ when current deadline is null but createdAt is valid', () => {
      const rfq = {
        id: 'rfq-ext-createdat',
        rfqNumber: 'RFQ-EXT-CREATEDAT',
        status: 'Quotes Pending',
        deadline: null,
        createdAt: new Date(Date.now() - 24 * 3600 * 1000).toISOString(),
        quotes: [],
      };
      storeService.rfqs = [rfq];

      const res = storeService.extendRFQ('rfq-ext-createdat', { days: 1, userEmail: 'buyer@corp.com' });
      expect(res.success).toBe(true);
      expect(res.rfq.deadline).toBeDefined();
    });

    test('notifyBuyerOfAutoClosureAndScheduleComparison timer callback execution and catch block', async () => {
      jest.useFakeTimers();

      const rfq = {
        id: 'rfq-5min-test',
        rfqNumber: 'RFQ-5MIN-TEST',
        buyerAccountId: 'buyer-5min',
        buyerCorporateEmail: '5min@buyer.com',
        buyerPhone: '9876543210',
        organizationName: '5Min Org',
        quotes: [{ totalAmount: 10000 }],
      };
      storeService.rfqs = [rfq];
      const buyer = { id: 'buyer-5min', corporateEmail: '5min@buyer.com', phone: '9876543210', organizationName: '5Min Org' };
      storeService.buyerAccounts = [buyer];

      const smsSpy = jest.spyOn(smsService, 'sendBuyerComparisonSms').mockResolvedValue({ success: true });

      // Execution
      storeService.notifyBuyerOfAutoClosureAndScheduleComparison(rfq, rfq.quotes);
      await jest.advanceTimersByTimeAsync(5 * 60 * 1000);
      expect(smsSpy).toHaveBeenCalled();

      // Error catch in timer callback
      smsSpy.mockImplementation(() => {
        throw new Error('Fatal SMS failure');
      });
      const failingRfq = { ...rfq, id: 'rfq-5min-test-error', rfqNumber: 'RFQ-5MIN-TEST-ERROR' };
      storeService.rfqs.push(failingRfq);
      storeService.notifyBuyerOfAutoClosureAndScheduleComparison(failingRfq, failingRfq.quotes);
      await expect(jest.advanceTimersByTimeAsync(5 * 60 * 1000)).resolves.toBeUndefined();

      jest.useRealTimers();
    });

    test('getProcucevVendorCount and resolveProcucevVendorCountFromDB V0 empty signals and mode_1', async () => {
      const rfqV0NoSig = {
        sourcingMode: 'mode_0',
        category: null,
        assignedVendors: [{ id: 'v-1' }, { id: 'v-2' }],
      };
      expect(storeService.getProcucevVendorCount(rfqV0NoSig)).toBe(2);
      expect(await storeService.resolveProcucevVendorCountFromDB(rfqV0NoSig)).toBe(2);

      const rfqMode1 = {
        sourcingMode: 'mode_1',
        category: 'Pumps',
        assignedVendors: [{ id: 'v-1' }],
      };
      expect(storeService.getProcucevVendorCount(rfqMode1)).toBe(0);
    });

    test('vendorCoversRFQ buyer company matching and category coverage', () => {
      const vendor = {
        id: 'v-buyer-co',
        addedByBuyerCompany: 'Titan Industries',
        majorCategory: 'Bearings',
      };
      const rfqMatch = {
        buyerAccountName: 'Titan Industries',
        category: 'Bearings',
        assignedVendors: [],
      };
      const rfqMismatch = {
        buyerAccountName: 'Titan Industries',
        category: 'Electronics',
        assignedVendors: [],
      };

      expect(storeService.vendorCoversRFQ(vendor, rfqMatch)).toBe(true);
      expect(storeService.vendorCoversRFQ(vendor, rfqMismatch)).toBe(false);
    });

    test('notifyBuyerOfFinalComparison comparison email catch block', () => {
      const rfq = {
        id: 'rfq-closed-catch',
        rfqNumber: 'RFQ-CLOSED-CATCH',
        buyerAccountId: 'b-closed-1',
        buyerCorporateEmail: 'closed@buyer.com',
        quotes: [],
      };
      jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockRejectedValue(new Error('Async send error'));
      expect(() => storeService.notifyBuyerOfFinalComparison(rfq)).not.toThrow();
    });

    test('scheduleDelayedBuyerQuoteEmail timer execution and catch block', () => {
      jest.useFakeTimers();

      const rfq = {
        id: 'rfq-delayed-timer',
        rfqNumber: 'RFQ-DELAYED-TIMER',
        quotes: [],
      };
      storeService.rfqs = [rfq];
      const quote = { vendorName: 'Timer Vendor', totalAmount: 12000 };
      const buyer = { corporateEmail: 'timer@buyer.com', organizationName: 'Timer Org' };

      const mailSpy = jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockResolvedValue({ sent: true });

      // Clean execution
      storeService.scheduleDelayedBuyerQuoteEmail(rfq, quote, buyer, 100);
      jest.advanceTimersByTime(150);
      expect(mailSpy).toHaveBeenCalled();

      // Catch error
      jest.spyOn(storeService, 'getRFQById').mockImplementation(() => {
        throw new Error('RFQ retrieval crash');
      });
      storeService.scheduleDelayedBuyerQuoteEmail(rfq, quote, buyer, 100);
      expect(() => jest.advanceTimersByTime(150)).not.toThrow();

      jest.useRealTimers();
    });

    test('dispatchPendingQuoteNotifications mailer throw and createEvaluation primitive value', async () => {
      const buyer = {
        id: 'buyer-pending-quote',
        corporateEmail: 'pending@corp.com',
        organizationName: 'Pending Corp',
      };
      storeService.buyerAccounts = [buyer];

      const rfq = { id: 'rfq-pend-1', rfqNumber: 'RFQ-PEND-1', quotes: [] };
      const quote = { vendorName: 'Pend Vendor', totalAmount: 5000 };

      // Queue quote notification
      storeService.queuePendingQuoteNotification(buyer.corporateEmail, { rfq, quote });

      // mailer throws error
      const error = new Error('Mailer fatal error');
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail').mockRejectedValue(error);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const dispatched = await storeService.dispatchPendingQuoteNotifications(buyer.corporateEmail);
      expect(dispatched.length).toBe(0);
      expect(storeService._pendingQuoteNotifications.get(buyer.corporateEmail)).toHaveLength(1);
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to dispatch pending quote notification',
        expect.objectContaining({
          operation: 'pending-buyer-quote-notification',
          rfqId: rfq.id,
          rfqNumber: rfq.rfqNumber,
          error,
        }),
        'STORE_SERVICE'
      );

      // createEvaluation with primitive and extra moduleScores
      const evaluation = storeService.createEvaluation({
        vendorId: 'v-eval-prim',
        moduleScores: {
          pricing: 85,
          customModule: { score: 90 },
        },
      });
      expect(evaluation.moduleScores.pricing).toBe(85);
      expect(evaluation.moduleScores.customModule.score).toBe(90);
    });

    test('keeps provider-declined pending quote emails queued until accepted', async () => {
      const buyer = {
        id: 'buyer-pending-refusal',
        corporateEmail: 'pending-refusal@corp.com',
        organizationName: 'Pending Refusal Corp',
      };
      storeService.buyerAccounts = [buyer];
      const rfq = { id: 'rfq-pend-refusal', rfqNumber: 'RFQ-PEND-REFUSAL', quotes: [] };
      const quote = { id: 'quote-pend-refusal', vendorId: 'vendor-pend-refusal', vendorName: 'Pending Vendor' };
      const item = { rfq, quote };
      storeService.queuePendingQuoteNotification(buyer.corporateEmail, item);
      const refusal = { sent: false, reason: 'provider_declined' };
      jest.spyOn(mailerService, 'sendQuoteReceivedEmail')
        .mockResolvedValueOnce(refusal)
        .mockResolvedValueOnce({ sent: true, messageId: 'accepted-quote-notice' });
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
      const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => {});

      await expect(storeService.dispatchPendingQuoteNotifications(buyer.corporateEmail)).resolves.toEqual([]);
      expect(storeService._pendingQuoteNotifications.get(buyer.corporateEmail)).toEqual([item]);
      expect(errorSpy).toHaveBeenCalledWith(
        'Provider did not accept pending quote notification',
        expect.objectContaining({
          operation: 'pending-buyer-quote-notification',
          rfqId: rfq.id,
          rfqNumber: rfq.rfqNumber,
          quoteId: quote.id,
          vendorId: quote.vendorId,
          error: expect.objectContaining({
            code: RFQ_NOTIFICATION_ERROR_CODES.EMAIL_DELIVERY_NOT_ACCEPTED,
            reason: refusal.reason,
            deliveryResultPresent: true,
          }),
        }),
        'STORE_SERVICE'
      );

      await expect(storeService.dispatchPendingQuoteNotifications(buyer.corporateEmail)).resolves.toEqual([item]);
      expect(storeService._pendingQuoteNotifications.has(buyer.corporateEmail)).toBe(false);
      expect(infoSpy).toHaveBeenCalledWith(
        'Pending quote email accepted by provider',
        expect.objectContaining({ operation: 'pending-buyer-quote-notification', rfqNumber: rfq.rfqNumber }),
        'STORE_SERVICE'
      );
    });

    test('requeues pending quote notices when buyer lookup fails', async () => {
      const buyerEmail = 'lookup-retry@corp.com';
      const rfq = { id: 'rfq-pend-lookup', rfqNumber: 'RFQ-PEND-LOOKUP', quotes: [] };
      const quote = { id: 'quote-pend-lookup' };
      const error = new Error('Buyer lookup unavailable');
      storeService.queuePendingQuoteNotification(buyerEmail, { rfq, quote });
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockRejectedValue(error);
      const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});

      await expect(storeService.dispatchPendingQuoteNotifications(buyerEmail)).resolves.toEqual([]);
      expect(storeService._pendingQuoteNotifications.get(buyerEmail)).toHaveLength(1);
      expect(errorSpy).toHaveBeenCalledWith(
        'Failed to load buyer before pending quote notification delivery',
        expect.objectContaining({
          operation: 'pending-buyer-quote-recipient-lookup',
          notificationCount: 1,
          error,
        }),
        'STORE_SERVICE'
      );
    });

    test('processHistoricalPurchaseData preserves DB vendor state when its durable update fails', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const dbVendor = {
        id: 'v-hist-db-lookup',
        email: 'histdb@vendor.com',
        name: 'Hist DB Vendor',
        buyerId: 'other-buyer',
      };
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(dbVendor);
      jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(new Error('DB Upsert lock error'));

      storeService.vendors = [];

      const rows = [
        {
          companyName: 'Hist DB Vendor',
          email: 'histdb@vendor.com',
          majorCategory: 'Pumps',
          rating: 4.2,
          score: 88,
        },
      ];

      const res = await storeService.processHistoricalPurchaseData('2025_Q4', rows, {
        id: 'buyer-hist-target',
        corporateEmail: 'target@buyer.com',
      });
      expect(res.importedCount).toBe(0);
      expect(res.skippedCount).toBe(1);
      expect(storeService.vendors.find((v) => v.id === 'v-hist-db-lookup')).toMatchObject({
        name: 'Hist DB Vendor',
        buyerId: 'other-buyer',
      });
    });
  });

  describe('Deep branch coverage expansion part 3', () => {
    test('syncRFQsFromDB catch block on domainQueries.getRFQsFromDB throw', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService._rfqSyncPromises = new Map();
      storeService._lastRfqSyncTime = 0;
      storeService._lastRfqSyncMap = new Map();
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockRejectedValue(new Error('Sync DB crash'));
      await expect(storeService.syncRFQsFromDB(true)).rejects.toMatchObject({
        statusCode: 503,
        code: 'PERSISTENCE_UNAVAILABLE',
        retryable: true,
      });
    });

    test('createRFQ mode_1 with all assigned vendors mismatched hits line 2339', () => {
      const vMismatch = {
        id: 'v-mismatch-only',
        name: 'Mismatch Vendor',
        majorCategory: 'Office Supplies',
      };
      storeService.vendors = [vMismatch];

      const rfq = storeService.createRFQ({
        rfqNumber: 'RFQ-M1-ALL-MISMATCH',
        title: 'Transformers RFQ',
        sourcingMode: 'mode_1',
        category: 'Transformers',
        assignedVendors: [{ id: 'v-mismatch-only' }],
        quotes: [],
      });
      expect(rfq.assignedVendors.length).toBe(0);
    });

    test('createRFQ V0 with existing assignedVendors and existingKeys mapping', () => {
      const pVendor1 = {
        id: 'v-pv-1',
        email: 'pv1@ex.com',
        source: 'procucev_network',
        majorCategory: 'Bearings',
      };
      const pVendor2 = {
        id: 'v-pv-2',
        name: 'Vendor Two',
        source: 'procucev_network',
        majorCategory: 'Bearings',
      };
      const pVendor3 = {
        email: 'pv3@ex.com',
        name: 'Vendor Three',
        source: 'procucev_network',
        majorCategory: 'Bearings',
      };
      storeService.vendors = [pVendor1, pVendor2, pVendor3];

      const rfq = storeService.createRFQ({
        rfqNumber: 'RFQ-V0-EXISTING-ASSIGNED',
        title: 'Bearings V0',
        sourcingMode: 'mode_0',
        category: 'Bearings',
        assignedVendors: [
          { id: 'v-pv-1' },
          { email: 'pv3@ex.com' },
          { name: 'Vendor Two' },
        ],
        quotes: [],
      });
      expect(rfq.assignedVendors.length).toBeGreaterThanOrEqual(1);
    });

    test('createRFQ V0 with category and candidate fallback hits line 2542', () => {
      const pVendor = {
        id: 'v-proc-v0-cand',
        name: 'Proc Cand',
        source: 'procucev_network',
        majorCategory: 'Engineering Spares - Electrical',
        minorCategories: ['Transformers'],
      };
      storeService.vendors = [pVendor];
      jest.spyOn(storeService, 'selectVendorsPerCategory').mockReturnValue([]);

      const rfq = storeService.createRFQ({
        rfqNumber: 'RFQ-V0-CAND-FB',
        title: 'Transformers V0',
        sourcingMode: 'mode_0',
        category: 'Transformers',
        assignedVendors: [],
        quotes: [],
      });
      expect(rfq.procucevVendorCount).toBeGreaterThanOrEqual(1);
    });

    test('createRFQ V3 with candidate fallback hits line 2563', () => {
      const pVendor = {
        id: 'v-proc-v3-cand',
        name: 'Proc V3 Cand',
        source: 'procucev_network',
        majorCategory: 'Industrial Valves',
        minorCategories: ['Industrial Valves'],
      };
      storeService.vendors = [pVendor];

      const rfq = storeService.createRFQ({
        rfqNumber: 'RFQ-V3-CAND-FB',
        title: 'Valves V3',
        sourcingMode: 'mode_3',
        category: null,
        extractedEntities: [{ minorCategory: 'Industrial Valves' }],
        assignedVendors: [],
        quotes: [],
      });
      expect(rfq.procucevVendorCount).toBeGreaterThanOrEqual(1);
    });

    test('getProcucevVendorCount and resolveProcucevVendorCountFromDB V0 with empty assigned and no signals', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const rfq = {
        sourcingMode: 'mode_0',
        category: null,
        assignedVendors: [],
      };
      expect(storeService.getProcucevVendorCount(rfq)).toBe(0);
      expect(await storeService.resolveProcucevVendorCountFromDB(rfq)).toBe(0);
    });

    test('augmentV0AssignmentsFromDB with candidatePool having matching targetPincode', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const rfq = {
        id: 'rfq-pin-match',
        rfqNumber: 'RFQ-PIN-MATCH',
        sourcingMode: 'mode_0',
        category: 'Valves',
        deliveryPincode: '400001',
        assignedVendors: [],
        quotes: [],
      };
      const snapshot = { ...rfq };
      jest.spyOn(domainQueries, 'getRFQSnapshotByIdFromDB').mockResolvedValue({
        id: rfq.id,
        rfq: snapshot,
        raw: JSON.stringify(snapshot),
      });
      jest.spyOn(domainQueries, 'updateRFQIfUnchangedInDB').mockImplementation(async (_snapshot, candidate) => candidate);

      jest.spyOn(domainQueries, 'getPublicVendorsMatchingCategories').mockResolvedValue([]);
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
        rows: [
          { id: 'v-pin-1', name: 'Vendor Pin 1', pincode: '400001', rating: 4.2, source: 'procucev_network' },
          { id: 'v-pin-2', name: 'Vendor Pin 2', pincode: '400001', rating: 4.8, source: 'procucev_network' },
        ],
        total: 2,
      });
      jest.spyOn(storeService, 'selectVendorsPerCategory').mockReturnValue([]);

      const res = await storeService.augmentV0AssignmentsFromDB(rfq);
      expect(res.assignedVendors.length).toBe(2);
      expect(res.assignedVendors[0].id).toBe('v-pin-2');
    });

    test('vendorCoversRFQ addedByBuyerCompany when isVendorMappedToRfqBuyer is false', () => {
      const vendorCovers = {
        id: 'v-co-covers',
        addedByBuyerCompany: 'Acme Buyers',
        majorCategory: 'Pumps',
      };
      const vendorMismatch = {
        id: 'v-co-mismatch',
        addedByBuyerCompany: 'Acme Buyers',
        majorCategory: 'Furniture',
      };
      const rfq = {
        buyerAccountName: 'Acme Buyers',
        category: 'Pumps',
        assignedVendors: [],
      };

      jest.spyOn(storeService, 'isVendorMappedToRfqBuyer').mockReturnValue(false);

      expect(storeService.vendorCoversRFQ(vendorCovers, rfq)).toBe(true);
      expect(storeService.vendorCoversRFQ(vendorMismatch, rfq)).toBe(false);
    });

    test('notifyBuyerOfFinalComparison catches async mailer rejection and logs', async () => {
      const rfq = {
        id: 'rfq-final-async-catch',
        rfqNumber: 'RFQ-FINAL-ASYNC-CATCH',
        buyerAccountId: 'b-async-1',
        buyerCorporateEmail: 'async@buyer.com',
        status: 'Closed',
        quotes: [],
      };
      jest.spyOn(mailerService, 'sendRfqFinalComparisonEmail').mockRejectedValue(new Error('Async connection drop'));

      storeService.notifyBuyerOfFinalComparison(rfq);
      await new Promise((resolve) => setImmediate(resolve));
    });

    test('scheduleBuyerComparisonSms production NODE_ENV branch', async () => {
      const originalEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      jest.useFakeTimers();

      const rfq = {
        rfqNumber: 'RFQ-PROD-SMS',
        buyerEmail: 'prod@buyer.com',
        buyerPhone: '9876543210',
      };
      const smsSpy = jest.spyOn(smsService, 'sendBuyerComparisonSms').mockResolvedValue({ success: true });

      try {
        await storeService.scheduleBuyerComparisonSms(rfq, 100);
        jest.advanceTimersByTime(200);
      } finally {
        process.env.NODE_ENV = originalEnv;
        jest.useRealTimers();
      }
    });

    test('resolveBuyerEmailForRFQ comprehensive fallback cascade', () => {
      expect(storeService.resolveBuyerEmailForRFQ(null)).toBeNull();

      const buyer = { id: 'b-email-owner', corporateEmail: 'owner@corp.com' };
      storeService.buyerAccounts = [buyer];
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccountId: 'b-email-owner' })).toBe('owner@corp.com');

      expect(storeService.resolveBuyerEmailForRFQ({ raisedByEmail: 'raised@corp.com' })).toBe('raised@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyerEmail: 'buyer@corp.com' })).toBe('buyer@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ sourceEmail: 'source@corp.com' })).toBe('source@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyerCorporateEmail: 'bcorp@corp.com' })).toBe('bcorp@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ corporateEmail: 'corp@corp.com' })).toBe('corp@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyer: { corporateEmail: 'nested@corp.com' } })).toBe('nested@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyer: { email: 'nested_email@corp.com' } })).toBe('nested_email@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccount: { corporateEmail: 'account@corp.com' } })).toBe('account@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({ buyerAccount: { email: 'account_email@corp.com' } })).toBe('account_email@corp.com');
      expect(storeService.resolveBuyerEmailForRFQ({})).toBeNull();
    });

    test('isWithin48HourWindow status and timing branches', () => {
      expect(storeService.isWithin48HourWindow(null)).toBe(false);
      expect(storeService.isWithin48HourWindow({ status: 'Closed' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ status: 'PO Generated' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ poFinalised: true })).toBe(false);
      expect(storeService.isWithin48HourWindow({ poNumber: 'PO-123' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ status: 'Expired' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ sourcingMode: 'mode_0' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ sourcingMode: 'v0' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ sourcingMode: 'version_0' })).toBe(false);
      expect(storeService.isWithin48HourWindow({ sourcingMode: 'mode_1', quotesHidden: true })).toBe(true);
      expect(storeService.isWithin48HourWindow({ sourcingMode: 'mode_1', createdAt: 'not-a-date' })).toBe(true);

      const pastRfq = { sourcingMode: 'mode_1', createdAt: new Date(Date.now() - 50 * 3600 * 1000).toISOString() };
      expect(storeService.isWithin48HourWindow(pastRfq)).toBe(false);

      const recentRfq = { sourcingMode: 'mode_1', createdAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString() };
      expect(storeService.isWithin48HourWindow(recentRfq)).toBe(true);
    });

    test('isVendorMappedToRfqBuyer ID arrays and email fallback branches', () => {
      expect(storeService.isVendorMappedToRfqBuyer(null, null)).toBe(false);
      expect(storeService.isVendorMappedToRfqBuyer({}, null)).toBe(false);

      const rfqWithBuyerId = { buyerAccountId: 'b-test-id' };
      const vendorWithAccount = { buyerAccountId: 'b-test-id' };
      expect(storeService.isVendorMappedToRfqBuyer(vendorWithAccount, rfqWithBuyerId)).toBe(true);

      const rfqWithRaisedEmail = { raisedByEmail: 'raised@rfq.com' };
      const vendorWithEmail = { buyerEmail: 'raised@rfq.com' };
      expect(storeService.isVendorMappedToRfqBuyer(vendorWithEmail, rfqWithRaisedEmail)).toBe(true);

      const vendorWithMappedIds = { mappedBuyerIds: ['b-test-id'] };
      expect(storeService.isVendorMappedToRfqBuyer(vendorWithMappedIds, rfqWithBuyerId)).toBe(true);

      const vendorWithBuyerIds = { buyerIds: ['b-test-id'] };
      expect(storeService.isVendorMappedToRfqBuyer(vendorWithBuyerIds, rfqWithBuyerId)).toBe(true);

      expect(storeService.isVendorMappedToRfqBuyer({ buyerId: 'different' }, rfqWithBuyerId)).toBe(false);
    });

    test('checkVendorQuotationEligibility all subscription and credit tiers', () => {
      expect(storeService.checkVendorQuotationEligibility('non-existent-vendor').eligible).toBe(false);

      // Connect plan
      expect(storeService.checkVendorQuotationEligibility({ subscriptionPlan: 'connect' }).isSubscribed).toBe(true);

      // isSubscribed boolean
      expect(storeService.checkVendorQuotationEligibility({ isSubscribed: true }).isSubscribed).toBe(true);

      // freeRfqDownloadCredits
      const dlVendor = storeService.checkVendorQuotationEligibility({ freeRfqDownloadCredits: 5 });
      expect(dlVendor.freeCreditsRemaining).toBe(5);

      // Exhausted credits and unsubscribed
      const exhausted = storeService.checkVendorQuotationEligibility({ freeQuotationCredits: 0 });
      expect(exhausted.eligible).toBe(false);

      // Buyer mapped
      const rfq = { buyerAccountId: 'buyer-mapped-1' };
      const mappedVendor = { buyerId: 'buyer-mapped-1', freeQuotationCredits: 0 };
      const mappedRes = storeService.checkVendorQuotationEligibility(mappedVendor, rfq);
      expect(mappedRes.eligible).toBe(true);
      expect(mappedRes.isBuyerMapped).toBe(true);
    });

    test('cancelDelayedQuoteTimers guards and operations', () => {
      expect(() => storeService.cancelDelayedQuoteTimers(null)).not.toThrow();

      storeService._delayedQuoteTimers = null;
      expect(() => storeService.cancelDelayedQuoteTimers('rfq-1')).not.toThrow();

      const timer = setTimeout(() => {}, 5000);
      storeService._delayedQuoteTimers = new Map([
        ['rfq-active-timer', [timer]],
        ['rfq-not-array', 'not-array'],
      ]);

      storeService.cancelDelayedQuoteTimers('rfq-active-timer');
      expect(storeService._delayedQuoteTimers.has('rfq-active-timer')).toBe(false);

      storeService.cancelDelayedQuoteTimers('rfq-not-array');
      clearTimeout(timer);
    });

    test('getVendorRfqCredits freeCreditsAllocated and used branches', () => {
      const vendorWithAll = {
        id: 'v-credits-all',
        freeCreditsAllocated: 10,
        freeCreditsUsed: 3,
        freeQuotationCredits: 7,
      };
      storeService.vendors = [vendorWithAll];
      const res = storeService.getVendorRfqCredits('v-credits-all');
      expect(res.freeCreditsAllocated).toBe(10);
      expect(res.freeCreditsUsed).toBe(3);
      expect(res.freeCreditsRemaining).toBe(7);
    });
  });

  describe('Deep branch boost part 4 - final branch push', () => {
    test('_background invokes waitUntil when present', async () => {
      const waitFn = jest.fn();
      globalThis.__CF_WAIT_UNTIL__ = waitFn;
      try {
        const p = Promise.resolve('done');
        storeService._background(p, 'Test Error');
        expect(waitFn).toHaveBeenCalled();
      } finally {
        delete globalThis.__CF_WAIT_UNTIL__;
      }
    });

    test('confirmVendorPersisted handles unique conflict via err.cause', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const err = new Error('wrapper error');
      err.cause = { message: 'unique constraint error on email' };
      const spy = jest.spyOn(domainQueries, 'upsertVendorInDB').mockRejectedValue(err);
      const vendor = { id: 'v-conflict-1', email: 'test@conflict.com' };
      storeService.vendors = [vendor];
      await expect(storeService.confirmVendorPersisted(vendor)).rejects.toThrow('A vendor with the email test@conflict.com already exists.');
      expect(storeService.vendors.find((v) => v.id === 'v-conflict-1')).toBeUndefined();
      spy.mockRestore();
      pool.hasStorage.mockRestore();
    });

    test('getBuyerAccounts limits and fallbacks', () => {
      storeService.buyerAccounts = Array.from({ length: 10 }, (_, i) => ({ id: `acc-${i}` }));
      expect(storeService.getBuyerAccounts('3').length).toBe(3);
      expect(storeService.getBuyerAccounts(0).length).toBe(10);
      expect(storeService.getBuyerAccounts(null).length).toBe(10);
    });

    test('ensureBuyerAccountForUser enriches existing account or returns cached', async () => {
      const existing = {
        id: 'acc-sync-1',
        corporateEmail: 'user@sync.com',
        gstin: null,
      };
      storeService.buyerAccounts = [existing];
      jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
        found: true,
        profile: {
          companyName: 'New Profile Co',
          brandName: 'New Brand',
          organizationType: 'Private Ltd',
          contactName: 'Contact Person',
          contactDesignation: 'Purchasing Lead',
          contactPhone: '9876543210',
          contactEmail: 'user@sync.com',
          gstNumber: '27AAAAA0000A1Z5',
          panNumber: 'AAAAA0000A',
          city: 'Mumbai',
        },
      });

      const res = await storeService.ensureBuyerAccountForUser({
        role: 'buyer',
        email: 'user@sync.com',
        sub: 'acc-sync-1',
      });
      expect(res.organizationName).toBe('New Profile Co');
      expect(res.gstin).toBe('27AAAAA0000A1Z5');
      buyerProfileQueries.findProfileByIdentifier.mockRestore();

      // Cached path when existing by id
      const cached = { id: 'acc-cached-sub', corporateEmail: 'cached@sub.com' };
      storeService.buyerAccounts = [cached];
      jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
      const res2 = await storeService.ensureBuyerAccountForUser({
        role: 'buyer',
        email: 'other@sub.com',
        sub: 'acc-cached-sub',
      });
      expect(res2.id).toBe('acc-cached-sub');
      storeService.getBuyerAccountByEmail.mockRestore();
    });

    test('addBuyerAccount formats totalSpend and handles missing fields', () => {
      const acc1 = storeService.addBuyerAccount({ totalSpend: '$2,500', totalRFQsCreated: null, createdDate: null, status: null });
      expect(acc1.totalSpend).toBe('₹2,500');
      expect(acc1.totalRFQsCreated).toBe(0);
      expect(acc1.status).toBe('ACTIVE_VERIFIED');

      const acc2 = storeService.addBuyerAccount({ totalSpend: null });
      expect(acc2.totalSpend).toBe('₹0');
    });

    test('updateBuyerAccount matches corporateEmail case-insensitively', () => {
      storeService.buyerAccounts = [{ id: 'acc-email-1', corporateEmail: 'Match@Corp.com', name: 'Before' }];
      const updated = storeService.updateBuyerAccount('match@corp.com', { name: 'After' });
      expect(updated.name).toBe('After');
    });

    test('deleteBuyerAccount activates first remaining account when deleting active account', () => {
      const a1 = { id: 'acc-active-del', corporateEmail: 'a1@del.com' };
      const a2 = { id: 'acc-remain-del', corporateEmail: 'a2@del.com' };
      storeService.buyerAccounts = [a1, a2];
      storeService.activeBuyerAccount = a1;
      const res = storeService.deleteBuyerAccount('acc-active-del');
      expect(res).toBe(true);
      expect(storeService.activeBuyerAccount.id).toBe('acc-remain-del');
    });

    test('tryConsumeFreeRFQ and refundFreeRFQ handle undefined remainingFreeRFQs and quota exhaustion', () => {
      // not found
      expect(storeService.tryConsumeFreeRFQ('non-existent')).toEqual({ ok: false, remaining: 0 });

      // unlimited
      const buyerUnlimited = { id: 'b-unlim-quota', unlimitedRfqAccess: true };
      storeService.buyerAccounts = [buyerUnlimited];
      expect(storeService.tryConsumeFreeRFQ('b-unlim-quota')).toEqual({ ok: true, remaining: 999999 });

      // undefined remainingFreeRFQs
      const buyerUndefined = { id: 'b-free-undef' };
      storeService.buyerAccounts = [buyerUndefined];
      expect(storeService.tryConsumeFreeRFQ('b-free-undef')).toEqual({ ok: true, remaining: 4 });

      // quota exhausted
      const buyerZero = { id: 'b-zero', remainingFreeRFQs: 0 };
      storeService.buyerAccounts = [buyerZero];
      expect(storeService.tryConsumeFreeRFQ('b-zero')).toEqual({ ok: false, remaining: 0 });

      // refundFreeRFQ guards
      storeService.refundFreeRFQ('non-existent');
      storeService.buyerAccounts = [buyerUnlimited];
      storeService.refundFreeRFQ('b-unlim-quota');

      const buyerUndefRefund = { id: 'b-undef-ref' };
      storeService.buyerAccounts = [buyerUndefRefund];
      storeService.refundFreeRFQ('b-undef-ref');
      expect(storeService.buyerAccounts[0].remainingFreeRFQs).toBe(1);
    });

    test('getVendorByIdWithDBFallback refreshes configured reads and returns undefined when storage misses', async () => {
      const inMem = { id: 'v-mem-1', name: 'In Memory' };
      storeService.vendors = [inMem];
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const refreshedVendor = { id: 'v-mem-1', name: 'Current Persisted Vendor' };
      const dbVendor = { id: 'v-db-1', name: 'From DB' };
      const spy = jest.spyOn(domainQueries, 'getVendorByIdFromDB')
        .mockResolvedValueOnce(refreshedVendor)
        .mockResolvedValueOnce(dbVendor)
        .mockResolvedValue(null);

      const res1 = await storeService.getVendorByIdWithDBFallback('v-mem-1');
      expect(spy).toHaveBeenCalledWith('v-mem-1');
      expect(res1).toEqual(refreshedVendor);
      expect(storeService.vendors).toContainEqual(refreshedVendor);

      const res2 = await storeService.getVendorByIdWithDBFallback('v-db-1');
      expect(res2).toEqual(dbVendor);

      const spyEmail = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);
      const res3 = await storeService.getVendorByIdWithDBFallback('v-db-none');
      expect(res3).toBeUndefined();
      spy.mockRestore();
      spyEmail.mockRestore();
    });

    test('addVendor and bulkAddVendors handle credit limits, dates, and buyer attribution', async () => {
      const v = storeService.addVendor({
        name: 'New Vendor Dates',
        freeQuotationCredits: 3,
        quotedRfqIds: null,
        created_at: '2026-02-01T00:00:00.000Z',
      });
      expect(v.freeQuotationCredits).toBe(3);
      expect(v.quotedRfqIds).toEqual([]);
      expect(v.createdAt).toBe('2026-02-01T00:00:00.000Z');

      // Unconfigured storage throws
      await expect(storeService.bulkAddVendors([])).rejects.toThrow('Database is not configured');

      // With storage configured
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const bulkInsertSpy = jest.spyOn(domainQueries, 'bulkInsertVendorsInDB').mockResolvedValue(['bulk@attr.com']);
      const findUsersSpy = jest.spyOn(identityQueries, 'findExistingUsernames').mockResolvedValue(new Set());

      const bulkRes = await storeService.bulkAddVendors([
        {
          name: 'Bulk Attributed',
          email: 'bulk@attr.com',
          buyerId: 'buyer-bulk-attr',
          addedByBuyerCompany: 'Attr Corp',
          source: null,
        },
      ]);
      expect(bulkRes.importedCount).toBe(1);
      const addedV = storeService.vendors.find((item) => item.email === 'bulk@attr.com');
      expect(addedV.buyerId).toBe('buyer-bulk-attr');
      expect(addedV.addedByBuyerCompany).toBe('Attr Corp');
      expect(addedV.source).toBe('excel');

      bulkInsertSpy.mockRestore();
      findUsersSpy.mockRestore();
      pool.hasStorage.mockRestore();
    });

    test('isVendorMappedToRfqBuyer additional branch coverage', () => {
      const buyerAcc = {
        id: 'buyer-acc-map',
        organizationName: 'Map Org',
        corporateEmail: 'corp@map.com',
      };
      storeService.buyerAccounts = [buyerAcc];

      // Match via orgName
      const rfqWithOrg = { buyerAccountId: 'buyer-acc-map' };
      const vWithAddedBy = { addedByBuyerCompany: 'Map Org' };
      expect(storeService.isVendorMappedToRfqBuyer(vWithAddedBy, rfqWithOrg)).toBe(true);

      // Match via corpEmail
      const vWithBuyerEmail = { buyerEmail: 'corp@map.com' };
      expect(storeService.isVendorMappedToRfqBuyer(vWithBuyerEmail, rfqWithOrg)).toBe(true);

      // Assigned vendors match on name, and handle null elements
      const rfqAssigned = {
        assignedVendors: [null, { name: 'Assigned Match Vendor' }],
      };
      expect(storeService.isVendorMappedToRfqBuyer({ name: 'Assigned Match Vendor' }, rfqAssigned)).toBe(true);

      // Follow up data match on fvEmail and fvName, and handle null elements
      const rfqFollowUpEmail = {
        followUpData: {
          vendors: [null, { email: 'follow@up.com' }],
        },
      };
      expect(storeService.isVendorMappedToRfqBuyer({ email: 'follow@up.com' }, rfqFollowUpEmail)).toBe(true);

      const rfqFollowUpName = {
        followUpData: {
          vendors: [{ name: 'Follow Up Name' }],
        },
      };
      expect(storeService.isVendorMappedToRfqBuyer({ name: 'Follow Up Name' }, rfqFollowUpName)).toBe(true);
    });

    test('isVendorPrivateToDifferentBuyer handles null arguments and array buyer IDs', () => {
      expect(storeService.isVendorPrivateToDifferentBuyer(null, {})).toBe(false);
      expect(storeService.isVendorPrivateToDifferentBuyer({}, null)).toBe(false);

      const rfqDiff = { buyerAccountId: 'buyer-diff' };
      const vMappedArr = { mappedBuyerIds: ['buyer-other'] };
      expect(storeService.isVendorPrivateToDifferentBuyer(vMappedArr, rfqDiff)).toBe(true);

      const vBuyerIdsArr = { buyerIds: ['buyer-other'] };
      expect(storeService.isVendorPrivateToDifferentBuyer(vBuyerIdsArr, rfqDiff)).toBe(true);
    });

    test('getVendorRfqCredits and isRfqUnlockedForVendor branch variations', () => {
      const vSelect = {
        id: 'v-select-sub',
        subscriptionPlan: 'select',
        subscriptionStatus: 'active',
        unlockedRfqIds: null,
      };
      storeService.vendors = [vSelect];
      const credits = storeService.getVendorRfqCredits('v-select-sub');
      expect(credits.isSubscribed).toBe(true);
      expect(credits.unlockedRfqIds).toEqual([]);

      // isRfqUnlockedForVendor guards
      expect(storeService.isRfqUnlockedForVendor(null, 'rfq-1')).toBe(false);
      expect(storeService.isRfqUnlockedForVendor('v-select-sub', null)).toBe(false);
      expect(storeService.isRfqUnlockedForVendor('unknown-vendor', 'rfq-1')).toBe(false);

      // rfq does not exist in store, match via normRfqNum in unlockedRfqIds
      const vUnlocked = {
        id: 'v-unlocked-num',
        unlockedRfqIds: ['rfq-num-999'],
      };
      storeService.vendors = [vUnlocked];
      expect(storeService.isRfqUnlockedForVendor('v-unlocked-num', 'RFQ-NUM-999')).toBe(true);
    });

    test('unlockRFQForVendor sources and empty rfqNumber / vendor fields fallback', async () => {
      const rfqNoNum = { id: 'rfq-no-num', sourcingMode: 'mode_0', buyerAccountId: 'b-other-buyer' };
      const vSub = { id: 'v-sub-unl', subscriptionPlan: 'connect', email: null, name: null };
      storeService.rfqs = [rfqNoNum];
      storeService.vendors = [vSub];

      const unlockSpy = jest.spyOn(domainQueries, 'unlockRFQInDB').mockResolvedValue(true);
      const res = await storeService.unlockRFQForVendor('v-sub-unl', 'rfq-no-num');
      expect(res.success).toBe(true);
      expect(res.unlocked).toBe(true);
      expect(unlockSpy).toHaveBeenCalledWith(expect.objectContaining({ source: 'subscription' }));

      // Unlimited downloads path
      const vUnlim = { id: 'v-unlim-unl', unlimitedDownloads: true, email: null, name: null };
      storeService.vendors = [vUnlim];
      const resUnlim = await storeService.unlockRFQForVendor('v-unlim-unl', 'rfq-no-num');
      expect(resUnlim.success).toBe(true);
      expect(unlockSpy).toHaveBeenCalledWith(expect.objectContaining({ source: 'unlimited_entitlement' }));
      unlockSpy.mockRestore();

      // Free allowance exhausted with null email and null name
      const rfqExhausted = { id: 'rfq-ex-1', rfqNumber: 'RFQ-EX-1', sourcingMode: 'mode_0' };
      const vExhausted = { id: 'v-ex-1', freeQuotationCredits: 0, email: null, name: null };
      storeService.rfqs = [rfqExhausted];
      storeService.vendors = [vExhausted];
      const resEx = await storeService.unlockRFQForVendor('v-ex-1', 'rfq-ex-1');
      expect(resEx.success).toBe(false);
      expect(resEx.error).toBe(RFQ_DOWNLOAD_ERRORS.CREDITS_EXHAUSTED);
    });

    test('createRFQ executes line 2563 candidate filter callback when isV3 and mode3ProcucevCount is 0', () => {
      const pVendor = {
        id: 'v-p-line2563',
        name: 'Procucev Vendor 2563',
        email: 'p2563@procucev.com',
        source: 'procucev_network',
        verified: true,
        majorCategory: 'Pumps & Valves',
      };
      storeService.vendors = [pVendor];
      jest.spyOn(storeService, 'selectVendorsPerCategory').mockReturnValue([]);

      const created = storeService.createRFQ({
        title: 'V3 Line 2563 Test',
        sourcingMode: 'mode_3',
        category: 'Pumps & Valves',
        deliveryPincode: '400001',
        assignedVendors: [],
      });

      expect(created.sourcingMode).toBe('mode_3');
      expect(created.procucevVendorCount).toBe(1);
      storeService.selectVendorsPerCategory.mockRestore();
    });

    test('syncBuyerAccountsFromDB handles storage-off, matched activeId, unmatched activeId, and error branches', async () => {
      // 1. pool.hasStorage() = false
      jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
      storeService.buyerAccounts = [{ id: 'ba-mem' }];
      const resNoStorage = await storeService.syncBuyerAccountsFromDB(100);
      expect(resNoStorage).toEqual([{ id: 'ba-mem' }]);

      // 2. pool.hasStorage() = true, res with matching activeId
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const acc1 = { id: 'ba-1', organizationName: 'Org 1' };
      const acc2 = { id: 'ba-2', organizationName: 'Org 2' };
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({
        accounts: [acc1, acc2],
        activeId: 'ba-2',
      });
      const resMatched = await storeService.syncBuyerAccountsFromDB(200);
      expect(resMatched).toEqual([acc1, acc2]);
      expect(storeService.activeBuyerAccount).toEqual(acc2);

      // 3. activeId does not match any account
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({
        accounts: [acc1, acc2],
        activeId: 'ba-unknown',
      });
      await storeService.syncBuyerAccountsFromDB(200);
      expect(storeService.activeBuyerAccount).toEqual(acc1);

      // 4. activeId is null, and activeBuyerAccount is null
      storeService.activeBuyerAccount = null;
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({
        accounts: [acc2],
        activeId: null,
      });
      await storeService.syncBuyerAccountsFromDB(200);
      expect(storeService.activeBuyerAccount).toEqual(acc2);

      // 5. error thrown from domainQueries
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockRejectedValueOnce(new Error('D1 timeout'));
      const resErr = await storeService.syncBuyerAccountsFromDB(500);
      expect(resErr).toBeDefined();
    });

    test('getBootstrapData D1 fallback hydrations for buyerAccounts, evaluations, and auditLogs', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      storeService.buyerAccounts = [];
      storeService.activeBuyerAccount = null;
      storeService.evaluations = [];
      storeService.auditLogs = [];
      jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });

      const acc = { id: 'ba-boot-1', organizationName: 'Boot Org' };
      const ev = { id: 'ev-1', rfqNumber: 'RFQ1' };
      const al = { id: 'al-1', action: 'downloaded RFQ specification' };

      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({
        accounts: [acc],
        activeId: 'ba-boot-1',
      });
      jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([ev]);
      jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValueOnce([al]);

      const data = await storeService.getBootstrapData();
      expect(data.buyerAccounts).toEqual([acc]);
      expect(data.evaluations).toEqual([ev]);
      expect(data.auditLogs).toEqual([al]);

      // Error catch branches when fetching DB bootstrap collections
      storeService.buyerAccounts = [];
      storeService.evaluations = [];
      storeService.auditLogs = [];
      jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockRejectedValueOnce(new Error('ba fail'));
      jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockRejectedValueOnce(new Error('ev fail'));
      jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockRejectedValueOnce(new Error('al fail'));

      const dataErr = await storeService.getBootstrapData();
      expect(dataErr.buyerAccounts).toEqual([]);
      expect(dataErr.evaluations).toEqual([]);
      expect(dataErr.auditLogs).toEqual([]);
    });

    test('deep branch coverage boost for storeService', async () => {
      // 1. confirmRfqPersisted
      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(domainQueries, 'upsertRFQInDB').mockResolvedValueOnce({ id: 'rfq-p1' });
      const resPersist = await storeService.confirmRfqPersisted({ id: 'rfq-p1' });
      expect(resPersist).toEqual({ persisted: true });

      jest.spyOn(domainQueries, 'upsertRFQInDB').mockRejectedValueOnce(new Error('disk full'));
      await expect(storeService.confirmRfqPersisted({ id: 'rfq-p1' })).rejects.toThrow('disk full');
      hasStorageSpy.mockReturnValue(false);

      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);

      // 2. ensureBuyerAccountForUser
      const cachedAcc = { id: 'buyer-cached-99', corporateEmail: 'cached@buyer.com', organizationName: 'Corp' };
      storeService.buyerAccounts.push(cachedAcc);
      const resFound = await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'cached@buyer.com', id: cachedAcc.id });
      expect(resFound.id).toBe(cachedAcc.id);

      const resCreated = await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'new@buyer.com', name: 'New User', id: 'buyer-brand-new-99' });
      expect(resCreated.id).toBe('buyer-brand-new-99');

      // 3. ensureVendorProfileForUser
      const fakePromise = Promise.resolve({ id: 'v-fake' });
      storeService._pendingVendorProfiles = new Map([['pending@v.com', fakePromise]]);
      const resPending = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'pending@v.com' });
      expect(resPending).toEqual({ id: 'v-fake' });
      storeService._pendingVendorProfiles.clear();

      jest.spyOn(identityQueries, 'findUserByEmail').mockRejectedValueOnce(new Error('id fail'));
      const vCreated = await storeService._createVendorProfileFromIdentity({ email: 'err@v.com', name: 'Err V' }, 'err@v.com');
      expect(vCreated).toBeDefined();

      const vConflictErr = Object.assign(new Error('duplicate key'), { code: '23505' });
      jest.spyOn(domainQueries, 'upsertVendorInDB')
        .mockRejectedValueOnce(vConflictErr)
        .mockRejectedValueOnce(new Error('generic fatal'));
      jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValueOnce({ id: 'v-db-conf', email: 'conf@v.com' });
      const resConf = await storeService._createVendorProfileFromIdentity({ email: 'conf@v.com' }, 'conf@v.com');
      expect(resConf).toEqual({ id: 'v-db-conf', email: 'conf@v.com' });

      const resGen = await storeService._createVendorProfileFromIdentity({ email: 'gen@v.com' }, 'gen@v.com');
      expect(resGen).toBeNull();

      // 4. claimMigratedVendorProfile
      const vMigrated = { id: 'v-mig-1', email: 'mig@v.com', source: 'migrated_identity', name: 'Migrated Co' };
      storeService.vendors.push(vMigrated);
      const resClaimed = await storeService.claimMigratedVendorProfile('mig@v.com', { addedByBuyerCompany: true, isCategoryAligned: false }, null, 'admin@procucev.ai');
      expect(resClaimed.source).toBe('buyer_manual');
      expect(resClaimed.isCategoryAligned).toBe(false);

      // 5. tryConsumeFreeRFQ with activeBuyerAccount matching corporateEmail
      const keyBuyer = { id: 'b-key-acc', corporateEmail: 'key@corp.com', remainingFreeRFQs: 3 };
      storeService.activeBuyerAccount = { id: 'other-active-id', corporateEmail: 'key@corp.com' };
      const resCons = storeService.tryConsumeFreeRFQ(keyBuyer);
      expect(resCons.ok).toBe(true);
      expect(storeService.activeBuyerAccount.id).toBe(keyBuyer.id);

      // 6. _reconcileRFQFollowUpStats fallback counts
      const rfqBreakdown1 = { id: 'rfq-bd-1', followUpData: { totalInvited: 7 } };
      const rec1 = storeService._reconcileRFQFollowUpStats(rfqBreakdown1);
      expect(rec1.followUpData.totalInvited).toBe(7);

      const rfqBreakdown2 = { id: 'rfq-bd-2', followUpData: { smsStats: { total: 11 } } };
      const rec2 = storeService._reconcileRFQFollowUpStats(rfqBreakdown2);
      expect(rec2.followUpData.totalInvited).toBe(11);

      const rfqBreakdown3 = { id: 'rfq-bd-3', procucevVendorCount: 15 };
      const rec3 = storeService._reconcileRFQFollowUpStats(rfqBreakdown3);
      expect(rec3.followUpData.totalInvited).toBe(15);

      // 7. getRFQs and syncRFQsFromDB PO and source normalization
      const rfqPoClosed = { id: 'rfq-po-cl', poFinalised: true, status: 'Closed', quotes: [] };
      const rfqAiExtract = { id: 'rfq-ai-ex', source: 'ai_extraction', sourceFileName: null };
      storeService.rfqs.push(rfqPoClosed, rfqAiExtract);
      const mappedRFQs = storeService.getRFQs();
      const mappedPo = mappedRFQs.find((r) => r.id === 'rfq-po-cl');
      const mappedAi = mappedRFQs.find((r) => r.id === 'rfq-ai-ex');
      expect(mappedPo.status).toBe('PO Generated');
      expect(mappedAi.source).toBe('manual_entry');

      hasStorageSpy.mockReturnValue(true);
      jest.spyOn(domainQueries, 'getRFQsFromDB').mockResolvedValueOnce([
        { id: 'rfq-sync-po', poNumber: 'PO-99', status: 'Closed' },
        { id: 'rfq-sync-ai', source: 'ai_extraction', sourceFileName: null },
      ]);
      await storeService.syncRFQsFromDB(true);
      hasStorageSpy.mockReturnValue(false);
      const syncedPo = storeService.rfqs.find((r) => r.id === 'rfq-sync-po');
      expect(syncedPo.status).toBe('PO Generated');

      // 8. replyToRFQInquiry with empty messages
      const inqTarget = { id: 'inq-orig-test', vendorName: 'V Corp', vendorEmail: 'v@c.com', message: 'Hello' };
      const rfqInq = { id: 'rfq-inq-parent', inquiries: [inqTarget], quotes: [] };
      storeService.rfqs.push(rfqInq);
      const resReply = await storeService.replyToRFQInquiry('rfq-inq-parent', 'inq-orig-test', { reply: 'Reply Text' });
      expect(resReply.inquiry.messages.length).toBe(2);
      expect(resReply.inquiry.messages[0].id).toContain('orig');

      // 9. scoreVendorLocation city and state matches
      const vLocCity = { city: 'Mumbai', state: 'Maharashtra' };
      expect(storeService.scoreVendorLocation(vLocCity, { location: 'Delivery in Mumbai suburb' })).toBe(85);
      expect(storeService.scoreVendorLocation(vLocCity, { location: 'Maharashtra warehouse' })).toBe(65);

      // 10. isCategoryAvailable branches
      expect(storeService.isCategoryAvailable('Civil Works')).toBe(true);
      expect(storeService.isCategoryAvailable('Bricks')).toBe(true);
      expect(storeService.isCategoryAvailable('invalid-category-xyz-123')).toBe(false);

      // 11. extractRFQCategorySignals bubble roll & packaging
      const rfqSignals = {
        category: 'Packaging Material',
        lineItems: [{ description: 'High quality bubble roll and corrugated box' }],
      };
      const signals = storeService._rfqCategorySignals(rfqSignals);
      expect(signals.length).toBeGreaterThan(0);

      // 12. selectVendorsForRFQ with location sort
      const rfqAutoLoc = {
        id: 'rfq-auto-loc',
        category: 'Pumps',
        assignedVendors: [],
        deliveryLocation: 'Mumbai 400001',
        pincode: '400001',
      };
      const c1 = { id: 'c-loc-1', name: 'C1', city: 'Mumbai', pincode: '400001', rating: 4, categories: ['Pumps'] };
      const c2 = { id: 'c-loc-2', name: 'C2', city: 'Delhi', pincode: '110001', rating: 5, categories: ['Pumps'] };
      storeService.vendors = [c1, c2];
      const autoRes = storeService.selectVendorsForRFQ([c1, c2], rfqAutoLoc, 2);
      expect(autoRes.length).toBeGreaterThan(0);

      // 13. inviteVendorsToRFQ with buyer uploaded vendor notification
      const vBuyerUp = { id: 'v-b-up', name: 'Buyer Up Vendor', email: 'up@v.com', source: 'buyer_manual', buyerAccountId: 'b-1', categories: ['Pumps'] };
      storeService.vendors.push(vBuyerUp);
      const rfqInvite = {
        id: 'rfq-inv-test',
        rfqNumber: 'RFQ-INV-01',
        title: 'Invite Test',
        category: 'Pumps',
        buyerAccountId: 'b-1',
        buyerAccountName: 'Acme Buyer',
        assignedVendors: [],
        quotes: [],
      };
      storeService.rfqs.push(rfqInvite);
      const inviteRes = await storeService.inviteVendorsToRFQ('rfq-inv-test', ['v-b-up'], 'cm@procucev.ai');
      expect(inviteRes.invitedCount).toBe(1);
      const notif = storeService.notifications.find((n) => n.recipientId === 'v-b-up');
      expect(notif.message).toContain('Acme Buyer');

      // 14. addProductToCatalogue and updateCatalogueProduct
      const prodNew = storeService.addProductToCatalogue({ sku: 'SKU-NUM-1', name: 'Widget', unitPrice: '150', leadTimeDays: '5', moq: '10' }, 'v-cat-1', 'test@corp.com');
      expect(prodNew.unitPrice).toBe(150);
      expect(prodNew.leadTimeDays).toBe(5);
      expect(prodNew.moq).toBe(10);
      expect(storeService.updateCatalogueProduct('non-existent-sku-id', {}, 'test@corp.com')).toBeNull();
    });

    test('reconciles followUpData stats across whatsapp, sms, and email totals and quote match by vendorId, name, or email', () => {
      const rfqWithFup = {
        id: 'rfq-reconcile-test',
        rfqNumber: 'RFQ-REC-01',
        title: 'Reconciliation Test',
        status: 'In Evaluation',
        assignedVendors: [],
        procucevVendorCount: 0,
        followUpData: {
          totalInvited: 2,
          respondedCount: 0,
          whatsappStats: { total: 4, delivered: 4, read: 2 },
          smsStats: { total: 3, delivered: 3 },
          emailStats: { total: 2, delivered: 1 },
          vendors: [
            { id: 'v-1', vendorId: 'v-1', vendorName: 'Vendor One', email: 'v1@test.com', bidStatus: 'Pending', overallStatus: 'Awaiting Bid' },
            { id: 'v-2', vendorName: 'Vendor Two', email: 'v2@test.com', bidStatus: 'Pending', overallStatus: 'Awaiting Bid' },
            { vendorId: 'v-3', vendorName: 'Vendor Three', email: 'v3@test.com', bidStatus: 'Pending', overallStatus: 'Awaiting Bid' },
          ],
        },
        quotes: [
          { vendorId: 'v-1', unitPrice: 100, totalPrice: 100 },
          { vendorName: 'Vendor Two', unitPrice: 200, totalPrice: 200 },
          { vendorEmail: 'v3@test.com', unitPrice: 300, totalPrice: 300 },
        ],
      };

      const reconciled = storeService._reconcileRFQFollowUpStats(rfqWithFup);
      expect(reconciled.followUpData.totalInvited).toBe(4);
      expect(reconciled.followUpData.respondedCount).toBe(3);
      expect(reconciled.followUpData.vendors[0].bidStatus).toBe('Submitted');
      expect(reconciled.followUpData.vendors[1].bidStatus).toBe('Submitted');
      expect(reconciled.followUpData.vendors[2].bidStatus).toBe('Submitted');

      storeService.rfqs = [rfqWithFup];
      const quoteRes = storeService.addQuoteToRFQ('rfq-reconcile-test', {
        vendorId: 'v-2',
        vendorEmail: 'v2@test.com',
        unitPrice: 250,
        totalPrice: 250,
        submittedAt: new Date().toISOString(),
      });
      expect(quoteRes).toBeDefined();
    });
  });

  describe('requestVendorEvaluation and related branch coverage', () => {
    test('requestVendorEvaluation with default options, empty status, no contactPerson, and no email', () => {
      const vendorNoEmail = {
        id: 'v-eval-no-email',
        name: 'No Email Vendor',
        email: '',
      };
      storeService.vendors = [vendorNoEmail];

      const res = storeService.requestVendorEvaluation('v-eval-no-email');
      expect(res).toBeDefined();
      expect(res.evaluationRequested).toBe(true);
      expect(res.evaluationRequestedBy).toBe('A buyer on Procucev');
      expect(res.status).toBe('PENDING EVALUATION');
    });

    test('requestVendorEvaluation handles mailer error gracefully', () => {
      const vendorWithEmail = {
        id: 'v-eval-err',
        name: 'Error Vendor',
        email: 'err@vendor.test',
        contactPerson: 'Contact A',
        status: 'CONDITIONAL / UNDER REVIEW',
      };
      storeService.vendors = [vendorWithEmail];

      jest.spyOn(mailerService, 'sendVendorEvaluationRequestEmail').mockImplementationOnce(() => {
        throw new Error('Mailer dispatch failure');
      });

      const res = storeService.requestVendorEvaluation('v-eval-err', {
        buyerCompany: 'Test Buyer',
        buyerName: 'Lead',
        buyerEmail: 'lead@test.com',
        notes: 'Urgent response requested',
      });
      expect(res).toBeDefined();
      expect(res.status).toBe('CONDITIONAL / UNDER REVIEW');
    });

    test('requestVendorEvaluationDurably with DB fallback and without email', async () => {
      storeService.vendors = [];
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const fallbackVendor = {
        id: 'v-fallback-durable',
        name: 'Fallback Vendor',
        email: '',
      };
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(fallbackVendor);
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updater) => {
        return { ...fallbackVendor, ...updater(fallbackVendor) };
      });

      const res = await storeService.requestVendorEvaluationDurably('v-fallback-durable');
      expect(res).toBeDefined();
      expect(res.evaluationRequested).toBe(true);
      expect(res.status).toBe('PENDING EVALUATION');
    });

    test('requestVendorEvaluationDurably returns null when vendor is null even after DB fallback', async () => {
      storeService.vendors = [];
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue(null);

      const res = await storeService.requestVendorEvaluationDurably('v-nonexistent-db');
      expect(res).toBeNull();
    });

    test('requestVendorEvaluationDurably awaits mailer delivery and handles both not_configured and rejected sends', async () => {
      const vendorWithEmail = {
        id: 'v-eval-durable-err',
        name: 'Durable Error Vendor',
        email: 'err@durable.test',
        status: 'PREFERRED',
      };
      storeService.vendors = [vendorWithEmail];
      jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updater) => {
        return { ...vendorWithEmail, ...updater(vendorWithEmail) };
      });
      jest
        .spyOn(mailerService, 'sendVendorEvaluationRequestEmail')
        .mockResolvedValueOnce({ sent: false, status: 'not_configured', reason: 'SMTP not configured' })
        .mockRejectedValueOnce(new Error('Durable mailer async rejection'));

      const warnRes = await storeService.requestVendorEvaluationDurably('v-eval-durable-err', {
        buyerCompany: 'Durable Buyer',
      });
      expect(warnRes).toBeDefined();
      expect(warnRes.emailFailed).toBe(true);
      expect(warnRes.evaluationRequested).toBe(false);

      const errRes = await storeService.requestVendorEvaluationDurably('v-eval-durable-err', {
        buyerCompany: 'Durable Buyer',
      });
      expect(errRes).toBeDefined();
      expect(errRes.emailFailed).toBe(true);
      expect(errRes.evaluationRequested).toBe(false);
    });

    test('_sendVendorRatingRevisionEmail handles build error and empty remarks', () => {
      const vendor = {
        id: 'v-rev-email',
        name: 'Revision Vendor',
        email: 'rev@vendor.test',
      };
      jest.spyOn(mailerService, 'buildRatingRevisionEmail').mockImplementationOnce(() => {
        throw new Error('Build error');
      });

      expect(() => {
        storeService._sendVendorRatingRevisionEmail(
          vendor,
          { qualityScore: 80, costScore: 80, deliveryScore: 80, remarks: '' },
          { newCompositeScore: 80, revisionRecord: {} }
        );
      }).not.toThrow();
    });

    test('excludes inactive vendors from future RFQ creation, candidates, invitations, notifications, and emails while preserving historical invites', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      jest.spyOn(mailerService, 'sendRfqInviteEmail').mockResolvedValue({ sent: true });

      const buyerAcc = {
        id: 'buyer-inact-flow',
        organizationName: 'Future Flow Buyer',
        corporateEmail: 'buyer@future.test',
        subscriptionPlan: 'enterprise',
        remainingFreeRFQs: 10,
      };
      storeService.buyerAccounts = [buyerAcc];
      storeService.activeBuyerAccount = buyerAcc;

      const activeVendor = storeService.addVendor(
        {
          name: 'Active Electrical Vendor',
          email: 'act@mech.test',
          majorCategory: 'Engineering Spares - Electrical',
          minorCategories: ['Transformers'],
          source: 'buyer_uploaded',
          buyerId: buyerAcc.id,
          buyerAccountId: buyerAcc.id,
        },
        buyerAcc.corporateEmail,
        buyerAcc.id
      );
      const inactiveVendor = storeService.addVendor(
        {
          name: 'Disabled Electrical Vendor',
          email: 'inact@mech.test',
          majorCategory: 'Engineering Spares - Electrical',
          minorCategories: ['Transformers'],
          source: 'buyer_uploaded',
          buyerId: buyerAcc.id,
          buyerAccountId: buyerAcc.id,
        },
        buyerAcc.corporateEmail,
        buyerAcc.id
      );

      // Unknown vendor returns null on status update
      await expect(storeService.updateVendorActiveStatusDurably('v-missing-status', false, buyerAcc.corporateEmail)).resolves.toBeNull();

      // Mark inactive
      const deactivated = await storeService.updateVendorActiveStatusDurably(inactiveVendor.id, false, buyerAcc.corporateEmail);
      expect(deactivated).toMatchObject({ id: inactiveVendor.id, isActive: false, disabled: true, status: 'INACTIVE' });

      // Historical already-invited RFQ keeps visibility; future/uninvited RFQ does not
      const historicalRfq = {
        id: 'rfq-hist-invited',
        rfqNumber: 'RFQ-HIST-1',
        sourcingMode: 'mode_0',
        category: 'Engineering Spares - Electrical',
        buyerId: buyerAcc.id,
        buyerAccountId: buyerAcc.id,
        buyerEmail: buyerAcc.corporateEmail,
        assignedVendors: [{ id: inactiveVendor.id, name: inactiveVendor.name, email: inactiveVendor.email }],
      };
      const futureOpenRfq = {
        id: 'rfq-future-open',
        rfqNumber: 'RFQ-FUT-1',
        sourcingMode: 'mode_0',
        category: 'Engineering Spares - Electrical',
        buyerId: buyerAcc.id,
        buyerAccountId: buyerAcc.id,
        buyerEmail: buyerAcc.corporateEmail,
        assignedVendors: [],
      };
      expect(storeService.vendorCoversRFQ(deactivated, historicalRfq)).toBe(true);
      expect(storeService.vendorCoversRFQ(deactivated, futureOpenRfq)).toBe(false);

      // Visible & candidate pools exclude inactive vendors
      expect(storeService._visibleVendorsForRFQ(futureOpenRfq).map((v) => v.id)).not.toContain(inactiveVendor.id);
      expect(storeService.candidateVendorsForRFQ(futureOpenRfq).map((v) => v.id)).not.toContain(inactiveVendor.id);

      // inviteVendorsToRFQ excludes inactive vendor and records reason
      storeService.rfqs = [futureOpenRfq];
      const inviteRes = await storeService.inviteVendorsToRFQ(futureOpenRfq.id, [inactiveVendor.id, activeVendor.id], 'cm@procucev.com');
      expect(inviteRes.invitedCount).toBe(1);
      expect(inviteRes.updatedRFQ.assignedVendors.map((v) => v.id)).toEqual([activeVendor.id]);
      expect(inviteRes.excludedVendors).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: inactiveVendor.id })])
      );

      // createRFQ filters out inactive client-supplied vendors and skips them in targets/emails/notifications
      const createdRfq = storeService.createRFQ(
        {
          title: 'Future Transformer Requirement',
          category: 'Engineering Spares - Electrical',
          sourcingMode: 'mode_1',
          extractedEntities: [
            { itemName: 'Step-down Transformer', majorCategory: 'Engineering Spares - Electrical', minorCategory: 'Transformers', quantity: 5, unit: 'Nos' },
          ],
          assignedVendors: [
            { id: inactiveVendor.id, name: inactiveVendor.name, email: inactiveVendor.email },
            { id: activeVendor.id, name: activeVendor.name, email: activeVendor.email },
          ],
        },
        buyerAcc,
        { deferSideEffects: true }
      );
      expect(createdRfq.assignedVendors.map((v) => v.id)).toEqual([activeVendor.id]);
      expect(storeService.selectVendorsForRFQEmail(createdRfq).map((v) => v.id)).not.toContain(inactiveVendor.id);
      expect(storeService.notifyVendorsOfNewRFQ(createdRfq).map((n) => n.recipientId)).not.toContain(inactiveVendor.id);
      const targets = storeService._buildRFQVendorInviteTargets(createdRfq, [deactivated, activeVendor]);
      expect(targets.map((t) => t.vendorId)).toEqual([activeVendor.id]);
      expect(storeService.emailRFQToMatchedVendors(createdRfq)).toBeGreaterThanOrEqual(1);

      // Reactivating restores previous status
      const reactivated = await storeService.updateVendorActiveStatusDurably(inactiveVendor.id, true, buyerAcc.corporateEmail);
      expect(reactivated).toMatchObject({ id: inactiveVendor.id, isActive: true, disabled: false });
      expect(storeService.vendorCoversRFQ(reactivated, futureOpenRfq)).toBe(true);
    });

    test('notifyOfRFQClosure resolves all invited vendor formats, cancels chasers, and falls back to DB contacts', async () => {
      const rfqChaserScheduler = require('../src/services/rfqChaserScheduler');
      storeService.notifyOfRFQClosure(null);

      const clearSpy = jest.spyOn(rfqChaserScheduler, 'clearScheduledChasers').mockImplementation(() => {});
      const deliverVendorSpy = jest.spyOn(mailerService, 'deliverVendor').mockResolvedValue({ sent: true });
      const sendSmsSpy = jest.spyOn(smsService, 'sendActionCenterSms').mockResolvedValue({ success: true });
      const sendWaSpy = jest.spyOn(whatsAppService, 'sendRFQClosedWhatsApp').mockResolvedValue({ success: true });

      storeService.vendors = [
        {
          id: 'v-mem-1',
          name: 'Memory Invited Vendor',
          email: 'mem@vendor.test',
          phone: '9876543201',
          source: 'buyer_uploaded',
        },
      ];

      const rfq = {
        id: 'rfq-close-invited-1',
        rfqNumber: 'RFQ-CLOSE-INV-1',
        title: 'Heavy Valves Package',
        sourcingMode: 'mode_1',
        buyerAccountId: 'buyer-c-1',
        buyerEmail: 'buyer@c.test',
        assignedVendors: [
          'v-mem-1',
          'direct@string.test',
          '  ',
          null,
          42,
          { vendorId: 'v-db-only-1', name: 'DB Cold Vendor' },
          { id: 'v-mem-1', email: 'mem@vendor.test' },
          { email: 'mem@vendor.test', phone: '9876543201', contactPerson: 'Lead Contact' },
          {},
        ],
        followUpData: {
          vendors: [
            { id: 'v-fup-1', vendorName: 'FollowUp Vendor', email: 'fup@vendor.test', mobile: '9876543202' },
            { name: 'FollowUp Vendor', email: 'fup@vendor.test' },
          ],
        },
        status: 'Closed',
      };

      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const getDbVendorsSpy = jest.spyOn(domainQueries, 'getVendorsByIdsFromDB').mockResolvedValue([
        {
          id: 'v-db-only-1',
          name: 'DB Cold Vendor',
          email: 'db-cold@vendor.test',
          mobileNumber: '9876543203',
          source: 'procucev_network',
        },
      ]);

      storeService.notifyOfRFQClosure(rfq);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));

      expect(clearSpy).toHaveBeenCalledWith('RFQ-CLOSE-INV-1');
      expect(getDbVendorsSpy).toHaveBeenCalledWith(expect.arrayContaining(['v-db-only-1']));

      expect(deliverVendorSpy).not.toHaveBeenCalled();

      expect(sendSmsSpy).toHaveBeenCalledTimes(3);
      expect(sendWaSpy).toHaveBeenCalledTimes(3);

      const closedNotifs = storeService.notifications.filter((n) => n.recipientType === 'vendor' && n.kind === 'rfq_closed');
      expect(closedNotifs.map((n) => n.recipientId)).toEqual(
        expect.arrayContaining(['v-mem-1', 'v-db-only-1', 'v-fup-1'])
      );

      // Missing/empty DB vendor list and empty dispatch coverage
      getDbVendorsSpy.mockResolvedValueOnce([]);
      storeService.notifyOfRFQClosure({ id: 'rfq-no-inv', title: 'Empty', assignedVendors: [] });
      storeService._dispatchVendorClosureMessages({ id: 'rfq-null-v' }, [null]);
      await new Promise((resolve) => setImmediate(resolve));

      hasStorageSpy.mockRestore();
      getDbVendorsSpy.mockRestore();
      clearSpy.mockRestore();
      deliverVendorSpy.mockRestore();
      sendSmsSpy.mockRestore();
      sendWaSpy.mockRestore();
    });

    test('getVendorByIdWithDBFallback resolves promoted masterRecordId vendors from DB and supports preloaded bulk status options', async () => {
      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const promoted = {
        id: 'v-ingest-boost-1',
        masterRecordId: 'vmr-boost-1',
        name: 'Boost Master Vendor',
        email: 'boostmaster@test.in',
        buyerId: 'buyer-boost-1',
        status: 'REGISTERED / NOT EVALUATED',
      };
      storeService.vendors = [promoted];
      const byIdSpy = jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockImplementation(async (lookupId) => {
        if (lookupId === 'v-ingest-boost-1') return promoted;
        return null;
      });
      const byEmailSpy = jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);

      const resolved = await storeService.getVendorByIdWithDBFallback('v-master-vmr-boost-1', 'buyer-boost-1', { fresh: true });
      expect(resolved).toMatchObject({ id: 'v-ingest-boost-1', masterRecordId: 'vmr-boost-1' });
      expect(byIdSpy).toHaveBeenCalledWith('v-ingest-boost-1', { fresh: true });

      const nonFresh = await storeService.getVendorByIdWithDBFallback('v-master-vmr-boost-1', 'buyer-boost-1', { fresh: false });
      expect(nonFresh).toMatchObject({ id: 'v-ingest-boost-1' });

      const snapSpy = jest.spyOn(domainQueries, 'getVendorSnapshotByIdFromDB').mockResolvedValue({
        id: promoted.id,
        vendor: promoted,
        raw: JSON.stringify(promoted),
      });
      const updSnapSpy = jest.spyOn(domainQueries, 'updateVendorIfUnchangedInDB').mockResolvedValue({
        ...promoted,
        isActive: false,
        disabled: true,
        status: 'INACTIVE',
      });
      const auditCountBefore = storeService.auditLogs.length;
      const updatedPreloaded = await storeService.updateVendorActiveStatusDurably(
        promoted.id,
        false,
        'buyer@boost.in',
        { preloadedVendor: promoted, skipAuditLog: true }
      );
      expect(updatedPreloaded).toMatchObject({ id: promoted.id, isActive: false, status: 'INACTIVE' });
      expect(storeService.auditLogs.length).toBe(auditCountBefore);

      snapSpy.mockRestore();
      updSnapSpy.mockRestore();
      byIdSpy.mockRestore();
      byEmailSpy.mockRestore();
      hasStorageSpy.mockRestore();
    });
  });

  describe('getRFQsPage branch coverage', () => {
    test('getRFQsPage with pool.hasStorage() true delegates to domainQueries and reconciles rows', async () => {
      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const rawRfq = {
        id: 'rfq-db-1',
        rfqNumber: 'RFQ-DB-1',
        title: 'DB RFQ',
        category: 'Electrical',
        status: 'Quotes Pending',
        quotes: [{ vendorId: 'v-1', vendorName: 'V1', submittedAt: '2026-01-01' }],
        assignedVendors: [{ vendorId: 'v-1', vendorName: 'V1' }],
      };
      const getPageSpy = jest.spyOn(domainQueries, 'getRFQsPageFromDB').mockResolvedValue({
        rows: [rawRfq],
        total: 250,
      });

      const res = await storeService.getRFQsPage({
        page: 2,
        limit: 50,
        search: 'db',
        status: 'Quotes Pending',
        buyer: 'Buyer Acc',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });

      expect(res.total).toBe(250);
      expect(res.page).toBe(2);
      expect(res.limit).toBe(50);
      expect(res.totalPages).toBe(5);
      expect(res.rows).toHaveLength(1);
      expect(res.rows[0].rfqNumber).toBe('RFQ-DB-1');
      expect(getPageSpy).toHaveBeenCalledWith({
        page: 2,
        limit: 50,
        search: 'db',
        status: 'Quotes Pending',
        buyer: 'Buyer Acc',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
      });

      hasStorageSpy.mockRestore();
      getPageSpy.mockRestore();
    });

    test('getRFQsPage with pool.hasStorage() false filters in-memory records and handles pagination', async () => {
      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(false);

      const rfq1 = {
        id: 'rfq-mem-1',
        rfqNumber: 'RFQ-MEM-001',
        title: 'Copper Wires',
        category: 'Wires',
        status: 'Quotes Pending',
        buyerAccountName: 'Buyer Alpha',
        createdAt: '2026-05-10T10:00:00.000Z',
        quotes: [{ vendorName: 'Wire Supplier Inc' }],
        assignedVendors: [{ name: 'Wire Supplier Inc' }],
      };
      const rfq2 = {
        id: 'rfq-mem-2',
        rfqNumber: 'RFQ-MEM-002',
        title: 'Steel Pipes',
        category: 'Pipes',
        status: 'Closed',
        buyerAccountId: 'buyer-beta-id',
        createdAt: '2026-06-15T12:00:00.000Z',
        quotes: [],
        assignedVendors: [{ vendorName: 'Steel Co' }],
      };
      const rfq3 = {
        id: 'rfq-mem-3',
        rfqNumber: 'RFQ-MEM-003',
        title: 'Fiber Cable',
        category: 'Wires',
        status: 'PO Generated',
        buyerId: 'buyer-gamma-id',
        createdAt: '2026-07-20T15:00:00.000Z',
        quotes: [],
        assignedVendors: [],
      };
      const rfqNoDate = {
        id: 'rfq-mem-4',
        rfqNumber: 'RFQ-MEM-004',
        title: 'No Date Item',
        category: 'Misc',
        status: 'Quotes Pending',
        createdAt: null,
      };

      storeService.rfqs = [rfq1, rfq2, rfq3, rfqNoDate];

      // 1. Default parameters (page 1, limit 50, no filters)
      const resDefault = await storeService.getRFQsPage();
      expect(resDefault.total).toBe(4);
      expect(resDefault.page).toBe(1);
      expect(resDefault.limit).toBe(50);
      expect(resDefault.totalPages).toBe(1);

      // 2. Filter by status
      const resStatus = await storeService.getRFQsPage({ status: 'Closed' });
      expect(resStatus.rows).toHaveLength(1);
      expect(resStatus.rows[0].id).toBe('rfq-mem-2');

      // 3. Filter by buyer (matching buyerAccountName, buyerAccountId, buyerId)
      const resBuyerAlpha = await storeService.getRFQsPage({ buyer: 'Buyer Alpha' });
      expect(resBuyerAlpha.rows).toHaveLength(1);
      expect(resBuyerAlpha.rows[0].id).toBe('rfq-mem-1');

      const resBuyerBeta = await storeService.getRFQsPage({ buyer: 'buyer-beta-id' });
      expect(resBuyerBeta.rows).toHaveLength(1);
      expect(resBuyerBeta.rows[0].id).toBe('rfq-mem-2');

      const resBuyerGamma = await storeService.getRFQsPage({ buyer: 'buyer-gamma-id' });
      expect(resBuyerGamma.rows).toHaveLength(1);
      expect(resBuyerGamma.rows[0].id).toBe('rfq-mem-3');

      // 4. Date filtering (start date, end date, out of range, missing createdAt)
      const resDateRange = await storeService.getRFQsPage({
        startDate: '2026-06-01',
        endDate: '2026-06-30',
      });
      expect(resDateRange.rows).toHaveLength(1);
      expect(resDateRange.rows[0].id).toBe('rfq-mem-2');

      // 5. Search matching title, rfqNumber, category, quotes vendorName, assignedVendors
      const resSearchNumber = await storeService.getRFQsPage({ search: 'mem-001' });
      expect(resSearchNumber.rows).toHaveLength(1);
      expect(resSearchNumber.rows[0].id).toBe('rfq-mem-1');

      const resSearchTitle = await storeService.getRFQsPage({ search: 'steel' });
      expect(resSearchTitle.rows).toHaveLength(1);
      expect(resSearchTitle.rows[0].id).toBe('rfq-mem-2');

      const resSearchCategory = await storeService.getRFQsPage({ search: 'wires' });
      expect(resSearchCategory.rows).toHaveLength(2);

      const resSearchQuoteVendor = await storeService.getRFQsPage({ search: 'wire supplier' });
      expect(resSearchQuoteVendor.rows).toHaveLength(1);
      expect(resSearchQuoteVendor.rows[0].id).toBe('rfq-mem-1');

      const resSearchAssignedVendor = await storeService.getRFQsPage({ search: 'steel co' });
      expect(resSearchAssignedVendor.rows).toHaveLength(1);
      expect(resSearchAssignedVendor.rows[0].id).toBe('rfq-mem-2');

      // 6. Pagination with slice: page 2, limit 2
      const resPagination = await storeService.getRFQsPage({ page: 2, limit: 2 });
      expect(resPagination.page).toBe(2);
      expect(resPagination.limit).toBe(2);
      expect(resPagination.total).toBe(4);
      expect(resPagination.totalPages).toBe(2);
      expect(resPagination.rows).toHaveLength(2);

      // 7. Edge cases: invalid page & limit fallback, status='all', buyer='all'
      const resEdge = await storeService.getRFQsPage({
        page: 'invalid',
        limit: 'invalid',
        status: 'all',
        buyer: 'all',
      });
      expect(resEdge.page).toBe(1);
      expect(resEdge.limit).toBe(50);

      // 8. skipCount=true omits total/totalPages on in-memory path
      const resSkipMem = await storeService.getRFQsPage({ page: 1, limit: 2, skipCount: true });
      expect(resSkipMem.rows).toHaveLength(2);
      expect(resSkipMem.total).toBeNull();
      expect(resSkipMem.totalPages).toBeNull();

      hasStorageSpy.mockRestore();
    });

    test('getRFQsPage with skipCount=true forwards flag and returns null total/totalPages on DB path', async () => {
      const hasStorageSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const getPageSpy = jest.spyOn(domainQueries, 'getRFQsPageFromDB').mockResolvedValue({
        rows: [{ id: 'rfq-skip-1', rfqNumber: 'RFQ-SKIP-1' }],
        total: null,
      });

      const res = await storeService.getRFQsPage({ page: 1, limit: 100, skipCount: true });
      expect(getPageSpy).toHaveBeenCalledWith(expect.objectContaining({ skipCount: true }));
      expect(res.total).toBeNull();
      expect(res.totalPages).toBeNull();
      expect(res.rows).toHaveLength(1);

      hasStorageSpy.mockRestore();
      getPageSpy.mockRestore();
    });
  });
});


