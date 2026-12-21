const bootstrapController = require('../src/controllers/bootstrapController');
const storeService = require('../src/services/storeService');
const vendorIngestionQueries = require('../src/db/vendorIngestionQueries');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');

function mockRes() {
  const res = {
    statusCode: 200,
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
  };
  return res;
}

describe('bootstrapController 100% Branch Coverage', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('buyer role with full buyerAccount and user properties', async () => {
    const buyerAccount = {
      id: 'acc-full-1',
      corporateEmail: 'buyer@full.com',
      organizationId: 'org-full-1',
    };
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(buyerAccount);
    const evaluation = { id: 'eval-buyer-view', email: 'vendor@company.test', buyerAccountId: 'acc-full-1' };
    const foreignEval = { id: 'eval-unassociated', email: 'other@company.test', vendorName: 'Other Vendor' };
    const getBootSpy = jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ rfqs: [], evaluations: [evaluation, foreignEval] });

    const req = {
      user: {
        role: 'buyer',
        sub: 'sub-1',
        id: 'user-id-1',
        email: 'buyer@full.com',
        orgId: 'org-full-1',
      },
    };
    const res = mockRes();
    const next = jest.fn();

    await bootstrapController.getBootstrap(req, res, next);

    expect(res.statusCode).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.data.evaluations).toEqual([evaluation]);
    expect(getBootSpy).toHaveBeenCalledWith(
      ['acc-full-1', 'org-full-1', 'sub-1', 'user-id-1', 'org-full-1'],
      null,
      { includeManagementCollections: false, sessionVendorOnly: false }
    );

    // Partial buyerAccount (only corporateEmail)
    storeService.ensureBuyerAccountForUser.mockResolvedValue({ corporateEmail: 'only@email.com' });
    await bootstrapController.getBootstrap({ user: { role: 'buyer' } }, mockRes(), next);
  });

  test('buyer role with null buyerAccount falling back to sub and email', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(null);
    const getBootSpy = jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ rfqs: [] });

    // With sub
    const reqSub = {
      user: {
        role: 'buyer',
        sub: 'sub-only',
      },
    };
    const resSub = mockRes();
    await bootstrapController.getBootstrap(reqSub, resSub, jest.fn());
    expect(resSub.statusCode).toBe(200);
    expect(getBootSpy).toHaveBeenCalledWith(['sub-only'], null, { includeManagementCollections: false, sessionVendorOnly: false });

    // Without sub, with email
    const reqEmail = {
      user: {
        role: 'buyer',
        email: 'fallback@buyer.com',
      },
    };
    const resEmail = mockRes();
    await bootstrapController.getBootstrap(reqEmail, resEmail, jest.fn());
    expect(resEmail.statusCode).toBe(200);
    expect(getBootSpy).toHaveBeenCalledWith(['fallback@buyer.com'], 'fallback@buyer.com', { includeManagementCollections: false, sessionVendorOnly: false });
  });

  test('non-buyer user with query buyerId and refresh = true with persisted source', async () => {
    const hydrateSpy = jest.spyOn(storeService, 'hydrateFromDB').mockResolvedValue(undefined);
    const ownEvaluation = { id: 'eval-own', email: 'v@corp.com' };
    const otherEvaluation = { id: 'eval-other', email: 'other@corp.com' };
    const getBootSpy = jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({
      rfqs: [],
      evaluations: [ownEvaluation, otherEvaluation, { id: 'eval-no-email' }],
    });
    storeService.isHydratedFromDB = true;

    const req = {
      user: { role: 'vendor', email: 'v@corp.com' },
      query: { buyerId: 'query-buyer-1', refresh: 'true' },
    };
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(hydrateSpy).toHaveBeenCalled();
    expect(res.data.source).toBe('persisted');
    expect(res.data.data.evaluations).toEqual([ownEvaluation]);
    expect(getBootSpy).toHaveBeenCalledWith(['query-buyer-1'], 'v@corp.com', { includeManagementCollections: false, sessionVendorOnly: true });

    storeService.isHydratedFromDB = false;
  });

  test('admin bootstrap includes all evaluations while a vendor without email gets none', async () => {
    const evaluations = [
      { id: 'eval-1', email: 'vendor-one@corp.test' },
      { id: 'eval-2', email: 'vendor-two@corp.test' },
    ];
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ evaluations });

    const adminRes = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'admin' } }, adminRes, jest.fn());
    expect(adminRes.data.data.evaluations).toEqual(evaluations);

    const vendorRes = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'vendor' } }, vendorRes, jest.fn());
    expect(vendorRes.data.data.evaluations).toEqual([]);
  });

test('non-buyer user with query refresh = true handles hydration failure gracefully without crashing', async () => {
    jest.spyOn(storeService, 'hydrateFromDB').mockRejectedValue(new Error('D1_ERROR: D1 DB is overloaded'));
    const getBootSpy = jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ rfqs: [] });
    storeService.isHydratedFromDB = true;

    const req = {
      user: { role: 'vendor', email: 'v@corp.com' },
      query: { refresh: 'true' },
    };
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.data.source).toBe('persisted');
    expect(getBootSpy).toHaveBeenCalled();

    storeService.isHydratedFromDB = false;
  });

  test('anonymous user without query params with in_memory source', async () => {
    const getBootSpy = jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ rfqs: [] });
    storeService.isHydratedFromDB = false;

    const req = {};
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.data.source).toBe('in_memory');
    expect(res.data.data.evaluations).toEqual([]);
    expect(getBootSpy).toHaveBeenCalledWith(null, undefined, { includeManagementCollections: false, sessionVendorOnly: false });
  });

  test('catch block forwards error to next middleware', async () => {
    jest.spyOn(storeService, 'getBootstrapData').mockRejectedValue(new Error('bootstrap failure'));
    const next = jest.fn();

    await bootstrapController.getBootstrap({}, mockRes(), next);

    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });

  test('gracefully handles D1 overload error during getBootstrapData by serving degraded payload', async () => {
    jest.spyOn(storeService, 'getBootstrapData').mockRejectedValue(new Error('D1 DB is overloaded. Too many resources consumed within a 10 second window'));
    const next = jest.fn();
    const res = mockRes();

    await bootstrapController.getBootstrap({}, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
    expect(res.data.success).toBe(true);
    expect(res.data.data.vendors).toBeDefined();
    expect(res.data.data.buyerAccounts).toBeDefined();
  });

  test('gracefully handles failure in ensureBuyerAccountForUser without crashing', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockRejectedValue(new Error('DB failure in buyer account'));
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ rfqs: [] });
    const next = jest.fn();
    const res = mockRes();

    await bootstrapController.getBootstrap({ user: { role: 'buyer', email: 'test@buyer.com' } }, res, next);

    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(200);
  });

  test('gracefully handles D1 overload error when storeService has null collection fields', async () => {
    jest.spyOn(storeService, 'getBootstrapData').mockRejectedValue(new Error('D1 DB is overloaded'));
    const origAccounts = storeService.buyerAccounts;
    const origVendors = storeService.vendors;
    const origEvals = storeService.evaluations;
    const origLogs = storeService.auditLogs;
    storeService.buyerAccounts = null;
    storeService.vendors = null;
    storeService.evaluations = null;
    storeService.auditLogs = null;

    try {
      const res = mockRes();
      await bootstrapController.getBootstrap({}, res, jest.fn());
      expect(res.statusCode).toBe(200);
      expect(res.data.data.buyerAccounts).toEqual([]);
      expect(res.data.data.vendors).toEqual([]);
      expect(res.data.data.evaluations).toEqual([]);
      expect(res.data.data.auditLogs).toEqual([]);
    } finally {
      storeService.buyerAccounts = origAccounts;
      storeService.vendors = origVendors;
      storeService.evaluations = origEvals;
      storeService.auditLogs = origLogs;
    }
  });

  test('covers user.orgId branch for buyer', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(null);
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({});
    const res = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-123' } }, res, jest.fn());
    expect(res.statusCode).toBe(200);
  });

  test('buyer evaluation and vendor scoping filters unassociated vendors and evaluations', async () => {
    const buyerAccount = {
      id: 'buyer-acc-123',
      corporateEmail: 'buyer@enterprise.com',
    };
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue(buyerAccount);

    const ownedVendor1 = {
      id: 'v-owned-1',
      buyerAccountId: 'buyer-acc-123',
      email: 'vendor1@owned.com',
      name: 'Owned Vendor 1',
    };
    const ownedVendor2 = {
      id: 'v-owned-2',
      buyerEmail: 'buyer@enterprise.com',
      email: 'vendor2@owned.com',
      name: 'Owned Vendor 2',
    };
    const foreignVendor = {
      id: 'v-foreign-99',
      buyerAccountId: 'buyer-acc-other',
      email: 'foreign@other.com',
      name: 'Foreign Vendor',
    };

    const evalOwnedByBuyerId = {
      id: 'eval-1',
      buyerAccountId: 'buyer-acc-123',
      vendorId: 'v-unknown',
      vendorName: 'Direct Buyer Eval',
    };
    const evalOwnedByVendorId = {
      id: 'eval-2',
      vendorId: 'v-owned-1',
      vendorName: 'Owned Vendor 1 Eval',
    };
    const evalOwnedByVendorEmail = {
      id: 'eval-3',
      vendorId: 'v-diff',
      email: 'vendor2@owned.com',
      vendorName: 'Owned Vendor 2 Eval',
    };
    const evalForeign = {
      id: 'eval-foreign',
      vendorId: 'v-foreign-99',
      email: 'foreign@other.com',
      vendorName: 'Veera Solutions Pvt LTD',
    };
    const evalOtherBuyerSameEmail = {
      id: 'eval-other-buyer',
      buyerAccountId: 'buyer-acc-other',
      vendorId: 'v-diff-2',
      email: 'vendor1@owned.com',
      vendorName: 'Owned Vendor 1',
    };

    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({
      vendors: [ownedVendor1, ownedVendor2, foreignVendor],
      evaluations: [evalOwnedByBuyerId, evalOwnedByVendorId, evalOwnedByVendorEmail, evalForeign, evalOtherBuyerSameEmail],
    });

    const req = {
      user: {
        role: 'buyer',
        email: 'buyer@enterprise.com',
        id: 'user-buyer-1',
      },
    };
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    // Foreign evaluation must be filtered out for the buyer!
    expect(res.data.data.evaluations).toHaveLength(3);
    expect(res.data.data.evaluations.map((e) => e.id)).toEqual(['eval-1', 'eval-2', 'eval-3']);
    expect(res.data.data.evaluations.find((e) => e.vendorName === 'Veera Solutions Pvt LTD')).toBeUndefined();
    expect(res.data.data.evaluations.find((e) => e.id === 'eval-other-buyer')).toBeUndefined();

    // Foreign vendor must be sanitized
    const returnedForeignVendor = res.data.data.vendors.find((v) => v.id === 'v-foreign-99');
    expect(returnedForeignVendor).toBeDefined();
    expect(returnedForeignVendor.contactEmail).toBeUndefined();

    // Buyer with zero owned vendors must not inherit unassociated DB evaluations
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({
      vendors: [foreignVendor],
      evaluations: [evalForeign, evalOwnedByBuyerId],
    });
    const emptyOwnedRes = mockRes();
    await bootstrapController.getBootstrap(req, emptyOwnedRes, jest.fn());
    expect(emptyOwnedRes.data.data.evaluations.map((e) => e.id)).toEqual(['eval-1']);
  });

  test('vendor role scopes vendors and recognizes isOwnVendor', async () => {
    const ownVendor = {
      id: 'v-vendor-own',
      email: 'supplier@own.com',
      name: 'My Own Vendor Profile',
    };
    const otherVendor = {
      id: 'v-other',
      email: 'other@vendor.com',
      name: 'Other Vendor',
    };

    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({
      vendors: [ownVendor, otherVendor],
      evaluations: [],
    });

    const req = {
      user: {
        role: 'vendor',
        email: 'supplier@own.com',
      },
    };
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    const returnedOwn = res.data.data.vendors.find((v) => v.id === 'v-vendor-own');
    expect(returnedOwn.email).toBe('supplier@own.com');
  });

  test('merges buyer vendor_master_records fallback when uploaded suppliers are not yet in vendors table', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
      id: 'ba-org-1',
      corporateEmail: 'veera@procucev.com',
      organizationName: 'Veera solutions pvt ltd',
    });
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: { organizationId: 'org-master-1' },
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValue({ id: 'sess-master-1' });
    jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecords').mockResolvedValue([
      { id: 'rec-existing-email', vendorCode: 'V-EX1', companyName: 'Existing Email Co', email: 'existing@co.test' },
      { id: 'rec-existing-code', vendorCode: 'VC-DUP', companyName: 'Existing Code Co', email: 'newemail@co.test' },
      { id: 'rec-empty', vendorCode: '', companyName: '', email: '' },
      { id: 'rec-new-1', vendorCode: 'VC-10', companyName: 'Testing CSV Co', email: 'csv@co.test', contactPerson: 'Veera', phone: '9999999999', address: 'Hyderabad', gstin: '36ABCDE1234F1Z5', rating: 4.6 },
      { id: 'rec-new-pin', vendorCode: 'VC-11', companyName: 'Veera Solutions Pvt LTD', email: 'veerababu@procucev.com', contactPerson: 'Veera', phone: '9381877013', address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037', gstin: '27AAACK3921P1Z9', rating: null },
      { id: 'rec-new-2', vendorCode: '', companyName: '', email: 'emailonly@co.test', rating: null },
    ]);
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({
      vendors: [
        { id: 'v-ex-1', email: 'existing@co.test', vendorCode: 'VC-EX', buyerId: 'ba-org-1', name: 'Existing Email Co' },
        { id: 'v-ex-2', email: 'other@co.test', vendorCode: 'VC-DUP', buyerId: 'ba-org-1', name: 'Existing Code Co' },
      ],
      vendorsTotal: 2,
      evaluations: [{ id: 'ev-1', email: 'csv@co.test' }, { id: 'ev-foreign', email: 'stranger@x.test' }],
    });

    const req = { user: { role: 'buyer', sub: 'u-veera-1', email: 'veera@procucev.com' } };
    const res = mockRes();
    await bootstrapController.getBootstrap(req, res, jest.fn());

    expect(res.statusCode).toBe(200);
    expect(res.data.data.vendorsTotal).toBe(5);
    const csvVendor = res.data.data.vendors.find((v) => v.id === 'v-master-rec-new-1');
    const pinVendor = res.data.data.vendors.find((v) => v.id === 'v-master-rec-new-pin');
    const emailOnlyVendor = res.data.data.vendors.find((v) => v.id === 'v-master-rec-new-2');
    expect(csvVendor).toMatchObject({
      name: 'Testing CSV Co',
      city: 'Hyderabad',
      state: 'Telangana',
      pincode: null,
      rating: 4.6,
      source: 'vendor_master_ingestion',
      addedByBuyerCompany: 'Veera solutions pvt ltd',
    });
    expect(pinVendor).toMatchObject({
      name: 'Veera Solutions Pvt LTD',
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(emailOnlyVendor).toMatchObject({ name: 'emailonly@co.test', rating: null });
    expect(res.data.data.evaluations.map((e) => e.id)).toEqual(['ev-1']);
  });

  test('handles missing orgId, missing session, empty records, and query errors gracefully in master fallback', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
      id: 'ba-no-org',
      corporateEmail: 'noorg@test.com',
    });
    const profileSpy = jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({ found: false });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ vendors: [], evaluations: [] });

    // Case 1: no orgId resolved
    const resNoOrg = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', sub: 'u-no-org', email: 'noorg@test.com' } }, resNoOrg, jest.fn());
    expect(resNoOrg.data.data.vendors).toEqual([]);

    // Case 2: orgId from user.orgId, findLatestSession returns null
    const sessSpy = jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValue(null);
    const resNoSess = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-2', email: 'noorg@test.com' } }, resNoSess, jest.fn());
    expect(resNoSess.data.data.vendors).toEqual([]);

    // Case 3: findLatestSession throws error (caught and warns)
    profileSpy.mockRestore();
    sessSpy.mockRejectedValueOnce(new Error('D1 table missing'));
    const resErr = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-3', email: 'noorg@test.com' } }, resErr, jest.fn());
    expect(resErr.statusCode).toBe(200);
    expect(resErr.data.data.vendors).toEqual([]);
  });

  test('enriches master fallback vendors with approved category mappings and never emits Vendor Master placeholder', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
      id: 'ba-cat-1',
      corporateEmail: 'catbuyer@procucev.com',
      organizationName: 'Cat Buyer Ltd',
    });
    jest.spyOn(buyerProfileQueries, 'findProfileByUserId').mockResolvedValue({
      found: true,
      profile: { organizationId: 'org-cat-1' },
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValue({ id: 'sess-cat-1' });
    jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecords').mockResolvedValue([
      { id: 'rec-mapped', vendorCode: 'VC-M1', companyName: 'Mapped Vendor', email: 'mapped@co.test' },
      { id: 'rec-placeholder', vendorCode: 'VC-M2', companyName: 'Placeholder Map Vendor', email: 'ph@co.test' },
      { id: 'rec-rejected', vendorCode: 'VC-M3', companyName: 'Rejected Map Vendor', email: 'rej@co.test' },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findCategoryMappings').mockResolvedValue([
      {
        vendorRecordId: 'rec-mapped',
        buyerMajorCategory: 'Mechanical',
        buyerMinorCategories: ['Industrial Valves', 'Gate Valves'],
        aiSuggestion: { majorCategory: 'Mechanical', minorCategories: ['Ball Valves'] },
        reviewAction: 'APPROVED',
      },
      {
        vendorRecordId: 'rec-placeholder',
        aiSuggestion: { majorCategory: 'Vendor Master', minorCategories: ['Uncategorized'] },
        status: 'PENDING',
      },
      {
        vendorRecordId: 'rec-rejected',
        aiSuggestion: { majorCategory: 'IT Infrastructure', minorCategories: ['Laptops'] },
        reviewAction: 'REJECTED',
      },
    ]);
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ vendors: [], evaluations: [] });

    const res = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', sub: 'u-cat-1', email: 'catbuyer@procucev.com' } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    const mapped = res.data.data.vendors.find((v) => v.id === 'v-master-rec-mapped');
    const placeholder = res.data.data.vendors.find((v) => v.id === 'v-master-rec-placeholder');
    const rejected = res.data.data.vendors.find((v) => v.id === 'v-master-rec-rejected');

    expect(mapped).toMatchObject({
      majorCategory: 'Mechanical',
      minorCategories: ['Industrial Valves', 'Gate Valves'],
    });
    expect(placeholder.majorCategory).toBe('');
    expect(placeholder.minorCategories).toEqual([]);
    expect(rejected.majorCategory).toBe('');
    expect(rejected.minorCategories).toEqual([]);
  });

  test('derives minor categories from relevantProducts and itemsSupplied in master fallback and ignores empty candidates', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValue({
      id: 'ba-derive-1',
      corporateEmail: 'derive@procucev.com',
      organizationId: 'org-derive-1',
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValue({ id: 'sess-derive-1' });
    jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecords').mockResolvedValue([
      {
        id: 'rec-derive-products',
        vendorCode: 'VC-D1',
        companyName: 'Civil Supply Co',
        email: 'civil@co.test',
        majorCategory: 'Civil Works',
        minorCategories: [],
        itemsSupplied: ['', 'Plumbing Kit', 'Paints'],
      },
      {
        id: 'rec-derive-items-only',
        vendorCode: 'VC-D2',
        companyName: 'Roofing Supply Co',
        email: 'roof@co.test',
        majorCategory: 'Civil Works',
        minorCategories: [],
        itemsSupplied: ['Brick', 'Bricks', ''],
      },
      {
        id: 'rec-unknown-major',
        vendorCode: 'VC-D3',
        companyName: 'Custom Co',
        email: 'custom@co.test',
        majorCategory: 'NonExistent Division',
        minorCategories: [],
        itemsSupplied: ['Widgets'],
      },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findCategoryMappings').mockRejectedValue(new Error('mappings table offline'));
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValue({ vendors: [], evaluations: [] });

    const res = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-derive-1', email: 'derive@procucev.com' } }, res, jest.fn());

    expect(res.statusCode).toBe(200);
    const civil = res.data.data.vendors.find((v) => v.id === 'v-master-rec-derive-products');
    const roof = res.data.data.vendors.find((v) => v.id === 'v-master-rec-derive-items-only');
    const custom = res.data.data.vendors.find((v) => v.id === 'v-master-rec-unknown-major');
    expect(civil.minorCategories).toEqual(['Plumbing', 'Paints']);
    expect(roof.minorCategories).toEqual(['Bricks']);
    expect(custom.minorCategories).toEqual([]);

    // Also cover relevantProducts path when category mappings resolve and empty masterRecords branch
    vendorIngestionQueries.findCategoryMappings.mockResolvedValueOnce([
      {
        vendorRecordId: 'rec-derive-products',
        aiSuggestion: { majorCategory: 'Civil Works', minorCategories: [], relevantProducts: ['TMT BARS', 'tmt bars', ''] },
      },
    ]);
    const resMapped = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-derive-1', email: 'derive@procucev.com' } }, resMapped, jest.fn());
    const civilMapped = resMapped.data.data.vendors.find((v) => v.id === 'v-master-rec-derive-products');
    expect(civilMapped.minorCategories).toEqual(expect.arrayContaining(['TMT BARS', 'Plumbing', 'Paints']));

    vendorIngestionQueries.findVendorMasterRecords.mockResolvedValueOnce([]);
    const resEmpty = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-derive-1', email: 'derive@procucev.com' } }, resEmpty, jest.fn());
    expect(resEmpty.data.data.vendors).toEqual([]);

    // Also cover findOrganizationVendorMasterRecords returning cross-session org records when findLatestSession is null
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce(null);
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([
      {
        id: 'rec-org-wide-1',
        sessionId: 'sess-prev-1',
        vendorCode: 'VC-ORG-1',
        companyName: 'Cross PC Org Supplier',
        email: 'crosspc@org.test',
      },
    ]);
    const resOrgWide = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-derive-1', email: 'derive@procucev.com' } }, resOrgWide, jest.fn());
    expect(resOrgWide.data.data.vendors.map((v) => v.id)).toEqual(['v-master-rec-org-wide-1']);
  });

  test('returns empty fallback vendors when latest session status is DRAFT or VENDOR_MASTER_STORED', async () => {
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce({
      id: 'sess-draft-1',
      status: 'VENDOR_MASTER_STORED',
    });
    const resDraft = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-draft-1', email: 'draft@procucev.com' } }, resDraft, jest.fn());
    expect(resDraft.data.data.vendors).toEqual([]);

    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce({
      id: 'sess-draft-2',
      status: 'DRAFT',
    });
    const resDraft2 = mockRes();
    await bootstrapController.getBootstrap({ user: { role: 'buyer', orgId: 'org-draft-1', email: 'draft@procucev.com' } }, resDraft2, jest.fn());
    expect(resDraft2.data.data.vendors).toEqual([]);
  });

  test('recognizes buyer-owned vendors matching organizationName, addedByBuyerCompany, or buyer source', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-org-match',
      organizationId: 'org-123',
      organizationName: 'Procucev Solutions',
      corporateEmail: 'sudheer@procucev.com',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [
        {
          id: 'v-comp-match',
          name: 'Company Match Vendor',
          addedByBuyerCompany: 'Procucev Solutions',
          source: 'vendor_master_ingestion',
        },
        {
          id: 'v-source-match',
          name: 'Source Match Vendor',
          source: 'buyer_uploaded',
        },
      ],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce(null);
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([]);
    const res = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-buyer-org', email: 'sudheer@procucev.com', orgName: 'Procucev Solutions' } },
      res,
      jest.fn()
    );
    expect(res.data.data.vendors).toHaveLength(2);
    expect(res.data.data.vendors.map((v) => v.id)).toEqual(['v-comp-match', 'v-source-match']);
  });

  test('excludes vendors whose addedByBuyerCompany belongs to another org and keeps prior completed fallback records when a new DRAFT session exists', async () => {
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-veera',
      organizationId: 'org-veera',
      organizationName: 'Veera solutions pvt ltd',
      corporateEmail: 'navin.procucev@gmail.com',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [
        {
          id: 'v-veera-1',
          name: 'Veera Vendor',
          buyerId: 'ba-veera',
          addedByBuyerCompany: 'Veera solutions pvt ltd',
          source: 'vendor_master_ingestion',
        },
        {
          id: 'v-chinna-misattributed',
          name: 'Chinna Vendor',
          buyerId: 'ba-veera',
          addedByBuyerCompany: 'chinna solution',
          source: 'vendor_master_ingestion',
        },
      ],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce({
      id: 'sess-new-draft',
      status: 'DRAFT',
    });
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([
      {
        id: 'vmr-prior-completed',
        sessionId: 'sess-prev-completed',
        companyName: 'Prior Completed Vendor',
        email: 'prior@veera.com',
        majorCategory: 'Packaging',
        minorCategories: ['Boxes'],
      },
      {
        id: 'vmr-current-draft',
        sessionId: 'sess-new-draft',
        companyName: 'Unconfirmed Draft Vendor',
        email: 'draft@veera.com',
      },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findCategoryMappings').mockResolvedValueOnce([]);

    const res = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-veera', orgId: 'org-veera', email: 'navin.procucev@gmail.com', orgName: 'Veera solutions pvt ltd' } },
      res,
      jest.fn()
    );
    const ids = res.data.data.vendors.map((v) => v.id);
    expect(ids).toContain('v-veera-1');
    expect(ids).toContain('v-master-vmr-prior-completed');
    expect(ids).not.toContain('v-chinna-misattributed');
    expect(ids).not.toContain('v-master-vmr-current-draft');
  });

  test('scopes buyer directory cleanly without resurrecting stale vendor_upload_history rows or leaking other org uploads', async () => {
    const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-veera',
      organizationId: 'org-veera',
      organizationName: 'Veera solutions pvt ltd',
      corporateEmail: 'veerababuv2002@gmail.com',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [
        {
          id: 'v-veera-own',
          name: 'Veera Own Vendor',
          email: 'own@veera.test',
          buyerId: 'ba-veera',
          addedByBuyerCompany: 'Veera solutions pvt ltd',
          source: 'buyer_excel',
        },
        {
          id: 'v-chinna-leaked',
          name: 'Chinna Leaked Vendor',
          email: 'leaked@chinna.test',
          buyerId: 'ba-veera',
          addedByBuyerCompany: 'Veera solutions pvt ltd',
          source: 'buyer_excel',
        },
      ],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce(null);
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([]);
    const listHistorySpy = jest.spyOn(vendorUploadHistoryQueries, 'listUploadHistory');
    const allHistorySpy = jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory');
    jest.spyOn(vendorUploadHistoryQueries, 'listRecentUploadRecordEmails').mockResolvedValueOnce([
      { role: 'category_manager', ownerKey: 'cm@procucev.com', buyerId: '', emails: ['cm@network.test'] },
      { role: 'buyer', ownerKey: 'ba-veera', buyerId: 'ba-veera', emails: ['own@veera.test'] },
      { role: 'buyer', ownerKey: 'org-chinna', buyerId: 'ba-chinna', emails: ['leaked@chinna.test', 'own@veera.test'] },
    ]);

    const res = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-veera', orgId: 'org-veera', email: 'veerababuv2002@gmail.com', orgName: 'Veera solutions pvt ltd' } },
      res,
      jest.fn()
    );
    const ids = res.data.data.vendors.map((v) => v.id);
    expect(ids).toContain('v-veera-own');
    expect(ids).not.toContain('v-hist-up-veera-1-1');
    expect(ids).not.toContain('v-chinna-leaked');
    // Other buyers' batches are read as email lists, never as full records, and history batches are never resurrected into vendor counts.
    expect(allHistorySpy).not.toHaveBeenCalled();
    expect(listHistorySpy).not.toHaveBeenCalled();

    // Also covers email list exclusion error fallback gracefully
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce(null);
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({ buyerAccounts: [], vendors: [], evaluations: [], auditLogs: [] });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce(null);
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listRecentUploadRecordEmails').mockRejectedValueOnce(new Error('history db down'));
    const errRes = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-err', orgId: 'org-err', email: 'err@test.com' } },
      errRes,
      jest.fn()
    );
    expect(errRes.statusCode).toBe(200);
  });

  test('covers findSessionsByOrganization rejection, matchedExisting GSTIN/code backfill, and canonical DB error fallback', async () => {
    const pool = require('../src/db/pool');
    const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');

    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-enrich',
      organizationId: 'org-enrich',
      organizationName: 'Enrich Buyer Ltd',
      corporateEmail: 'enrich@buyer.test',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [
        { id: 'v-enrich-1', name: 'Existing Missing Meta', email: 'meta@sup.test', buyerId: 'ba-enrich' },
      ],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce({ id: 'sess-e', status: 'CONFIRMED' });
    jest.spyOn(vendorIngestionQueries, 'findSessionsByOrganization').mockRejectedValueOnce(new Error('sessions err'));
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([
      {
        id: 'vmr-e1',
        sessionId: 'sess-e',
        companyName: 'Existing Missing Meta',
        email: 'meta@sup.test',
        gstin: '29AABCT1234F1Z5',
        vendorCode: 'VC-99',
      },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findCategoryMappings').mockResolvedValueOnce([]);

    const resEnrich = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-enrich', orgId: 'org-enrich', email: 'enrich@buyer.test' } },
      resEnrich,
      jest.fn()
    );
    expect(resEnrich.data.data.vendors[0].gstin).toBe('29AABCT1234F1Z5');
    expect(resEnrich.data.data.vendors[0].vendorCode).toBe('VC-99');

    // Pool hasStorage true with canonical error fallback
    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(true);
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-cfall',
      organizationId: 'org-cfall',
      organizationName: 'Fallback Org',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [{ id: 'v-cf-1', buyerId: 'ba-cfall', name: 'Fallback Row' }],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(buyerDashboardQueries, 'resolveBuyerScope').mockRejectedValueOnce(new Error('canonical down'));
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce(null);
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([]);

    const resFallback = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-cfall', orgId: 'org-cfall', email: 'cfall@test.com' } },
      resFallback,
      jest.fn()
    );
    expect(resFallback.statusCode).toBe(200);
    expect(resFallback.data.data.vendors).toHaveLength(1);

    // Covers findSessionsByOrganization returning confirmed + draft sessions (lines 63, 69) and network-flagged/other-org unmasking branches (line 429)
    jest.spyOn(storeService, 'ensureBuyerAccountForUser').mockResolvedValueOnce({
      id: 'ba-sess',
      organizationId: 'org-sess',
      organizationName: 'Session Co',
    });
    jest.spyOn(storeService, 'getBootstrapData').mockResolvedValueOnce({
      buyerAccounts: [],
      vendors: [
        { id: 'v-net-explicit', name: 'Net Vendor', buyerId: 'ba-sess', isProcucevNetwork: true },
        { id: 'v-other-org', name: 'Other Org Vendor', buyerId: 'ba-other', addedByBuyerCompany: 'Other Co' },
      ],
      evaluations: [],
      auditLogs: [],
    });
    jest.spyOn(vendorIngestionQueries, 'findLatestSession').mockResolvedValueOnce({ id: 'sess-draft-2', status: 'DRAFT' });
    jest.spyOn(vendorIngestionQueries, 'findOrganizationVendorMasterRecords').mockResolvedValueOnce([
      { id: 'vmr-ok', sessionId: 'sess-confirmed-2', companyName: 'Confirmed Co', email: 'ok@sess.test' },
      { id: 'vmr-draft', sessionId: 'sess-draft-2', companyName: 'Draft Co', email: 'draft@sess.test' },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findSessionsByOrganization').mockResolvedValueOnce([
      { id: 'sess-confirmed-2', status: 'CONFIRMED' },
      { id: 'sess-draft-2', status: 'DRAFT' },
    ]);
    jest.spyOn(vendorIngestionQueries, 'findCategoryMappings').mockResolvedValueOnce([]);

    const resSess = mockRes();
    await bootstrapController.getBootstrap(
      { user: { role: 'buyer', sub: 'usr-sess', orgId: 'org-sess', email: 'sess@buyer.test', orgName: 'Session Co' } },
      resSess,
      jest.fn()
    );
    const sessIds = resSess.data.data.vendors.map((v) => v.id);
    expect(sessIds).toContain('v-master-vmr-ok');
    expect(sessIds).not.toContain('v-master-vmr-draft');
    expect(sessIds).not.toContain('v-other-org');
  });
});
