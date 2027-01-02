const request = require('supertest');
const app = require('../src/app');
const pool = require('../src/db/pool');
const domainQueries = require('../src/db/domainQueries');
const evaluation360Queries = require('../src/db/evaluation360Queries');
const accountDocumentQueries = require('../src/db/accountDocumentQueries');
const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
const authSessionQueries = require('../src/db/authSessionQueries');
const storeService = require('../src/services/storeService');
const { authHeader } = require('./testHelpers');

describe('360 Vendor Evaluation Requests API (/api/evaluations/requests)', () => {
  const originalVendors = storeService.vendors;
  const originalEvaluations = storeService.evaluations;
  const originalBuyers = storeService.buyerAccounts;
  const originalHydrated = storeService.isHydratedFromDB;
  let originalPool;

  beforeEach(() => {
    originalPool = pool.pool;
    jest.spyOn(authSessionQueries, 'isTokenRevoked').mockResolvedValue(false);
    jest.spyOn(storeService, 'hydrateFromDB').mockResolvedValue({ hydrated: true });
    storeService.isHydratedFromDB = true;
  });

  afterEach(() => {
    pool.pool = originalPool;
    storeService.vendors = originalVendors;
    storeService.evaluations = originalEvaluations;
    storeService.buyerAccounts = originalBuyers;
    storeService.isHydratedFromDB = originalHydrated;
    jest.restoreAllMocks();
  });

  test('rejects unauthenticated and non-management roles', async () => {
    const unauthRes = await request(app).get('/api/evaluations/requests');
    expect(unauthRes.status).toBe(401);

    const buyerRes = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('buyer'));
    expect(buyerRes.status).toBe(403);

    const vendorRes = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('vendor'));
    expect(vendorRes.status).toBe(403);
  });

  test('validates query parameters via centralized schema', async () => {
    const badStatus = await request(app)
      .get('/api/evaluations/requests?status=invalid_status')
      .set(authHeader('category_manager'));
    expect(badStatus.status).toBe(400);
    expect(badStatus.body.success).toBe(false);
  });

  test('aggregates evaluation requests, completed evaluations, buyer details, and buyer-uploaded documents from DB for both category_manager and admin', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([
      {
        id: 'vnd-pending-1',
        vendorCode: 'VND-101',
        name: 'Apex Valves Pvt Ltd',
        email: 'sales@apexvalves.test',
        phone: '+919876543210',
        contactPerson: 'Rajesh Sharma',
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
        gstin: '27AABCU9603R1ZM',
        city: 'Pune',
        state: 'Maharashtra',
        pincode: '411001',
        location: 'Pune, Maharashtra',
        rating: 4.5,
        source: 'buyer_uploaded',
        status: 'PENDING EVALUATION',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-11-28T10:00:00.000Z',
        evaluationRequestedBy: 'Tata Procurement Corp',
        evaluationRequestedById: 'buyer-1',
        evaluationRequestedByName: 'Anita Desai',
        evaluationRequestedByEmail: 'anita@tata.test',
        evaluationRequestNotes: 'Urgent Q4 qualification',
        createdAt: '2026-11-20T08:00:00.000Z',
        documents: [
          {
            id: 'vdoc-1',
            name: 'ISO 9001 Certificate.pdf',
            fileUrl: 'https://cdn.test/iso-9001.pdf',
            mimeType: 'application/pdf',
            fileSize: 204800,
            uploadedAt: '2026-11-20T08:05:00.000Z',
          },
        ],
      },
      {
        id: 'vnd-completed-1',
        name: 'Sigma Electricals',
        email: 'contact@sigma.test',
        phone: '+919900112233',
        contactPerson: 'Vikram Nair',
        majorCategory: 'Electrical',
        source: 'procucev_network',
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-11-25T09:00:00.000Z',
        evaluationRequestedBy: 'Reliance Retail',
        buyerId: 'buyer-2',
      },
    ]);

    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([
      {
        id: 'eval-completed-1',
        vendorId: 'vnd-completed-1',
        vendorName: 'Sigma Electricals',
        contactPerson: 'Vikram Nair',
        email: 'contact@sigma.test',
        phone: '+919900112233',
        category: 'Electrical',
        submissionDate: '2026-11-29T12:00:00.000Z',
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        overallScore: 88,
        systemAction: 'Auto-Approved',
        moduleScores: {
          commercial: { weightedScore: 22, weight: 25, remarks: 'Competitive pricing' },
          technical: { weightedScore: 14, weight: 15, remarks: 'Strong engineering' },
        },
        documents: [
          {
            id: 'ed-1',
            name: 'GST Certificate.pdf',
            type: 'GST',
            uploadDate: '2026-11-29T12:00:00.000Z',
            verified: true,
            status: 'Verified',
          },
        ],
        questionBreakdown: [],
      },
      {
        id: 'eval-standalone-2',
        vendorId: 'vnd-extra-2',
        vendorName: 'Orbit Logistics',
        contactPerson: 'Meera Iyer',
        email: 'info@orbit.test',
        phone: '+919112233445',
        category: 'Logistics',
        submissionDate: '2026-11-26T15:30:00.000Z',
        status: 'CONDITIONAL / UNDER REVIEW',
        overallScore: 72,
        buyerCompanyName: 'Mahindra Supply',
        documents: [],
      },
    ]);

    jest.spyOn(domainQueries, 'getVendorsByIdsFromDB').mockResolvedValue([
      {
        id: 'vnd-extra-2',
        name: 'Orbit Logistics',
        email: 'info@orbit.test',
        phone: '+919112233445',
        city: 'Chennai',
        state: 'Tamil Nadu',
        buyerEmail: 'procurement@mahindra.test',
        addedByBuyerCompany: 'Mahindra Supply',
      },
    ]);

    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({
      accounts: [
        {
          id: 'buyer-1',
          organizationName: 'Tata Procurement Corp',
          contactPerson: 'Anita Desai',
          corporateEmail: 'anita@tata.test',
          mobileNumber: '+919811112222',
        },
        {
          id: 'buyer-2',
          organizationName: 'Reliance Retail',
          contactPerson: 'Suresh Menon',
          corporateEmail: 'suresh@reliance.test',
        },
      ],
    });

    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([
      {
        id: 'adoc-seller-1',
        accountType: 'seller',
        accountId: 'vnd-pending-1',
        documentName: 'Vendor Profile Deck',
        fileName: 'apex-profile.pdf',
        fileSize: 512000,
        mimeType: 'application/pdf',
        category: 'Company Profile',
        fileUrl: 'https://cdn.test/apex-profile.pdf',
        uploadedBy: 'Anita Desai',
        uploadDate: '2026-11-28T09:30:00.000Z',
      },
      {
        id: 'adoc-buyer-1',
        accountType: 'buyer',
        accountId: 'buyer-1',
        documentName: 'Apex Valves Due Diligence',
        fileName: 'apex-dd.xlsx',
        fileSize: 102400,
        mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        category: 'Vendor Evaluation',
        fileUrl: 'https://cdn.test/apex-dd.xlsx',
        description: 'Uploaded by buyer for Apex Valves Pvt Ltd',
        uploadedBy: 'anita@tata.test',
        uploadDate: '2026-11-28T09:45:00.000Z',
      },
    ]);

    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([
      {
        id: 'up-batch-1',
        buyerId: 'buyer-1',
        buyerEmail: 'anita@tata.test',
        fileName: 'q4-vendors.xlsx',
        total: 1,
        imported: 1,
        createdAt: '2026-11-20T07:55:00.000Z',
        records: [
          {
            name: 'Apex Valves Pvt Ltd',
            email: 'sales@apexvalves.test',
            vendorCode: 'VND-101',
          },
        ],
      },
    ]);

    const cmRes = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('category_manager'));

    expect(cmRes.status).toBe(200);
    expect(cmRes.body.success).toBe(true);
    expect(cmRes.body.source).toBe('persisted');
    expect(cmRes.body.summary).toEqual({
      total: 3,
      completed: 2,
      pending: 1,
      pendingReview: 2,
      withDocuments: 2,
      avgScore: 80,
    });
    expect(cmRes.body.data).toHaveLength(3);

    // Submitted evaluations appear FIRST (newest ISO submission DESC), unsubmitted requests below:
    // eval-completed-1 (Nov 29) -> eval-standalone-2 (Nov 26) -> vnd-pending-1 (Nov 28, unsubmitted)
    expect(cmRes.body.data[0].vendorName).toBe('Sigma Electricals');
    expect(cmRes.body.data[0].hasEvaluation).toBe(true);
    expect(cmRes.body.data[0].overallScore).toBe(88);
    expect(cmRes.body.data[0].buyerCompanyName).toBe('Reliance Retail');

    const apex = cmRes.body.data[2];
    expect(apex.vendorName).toBe('Apex Valves Pvt Ltd');
    expect(apex.hasEvaluation).toBe(false);
    expect(apex.evaluationStatus).toBe('PENDING');
    expect(apex.buyerName).toBe('Anita Desai');
    expect(apex.buyerEmail).toBe('anita@tata.test');
    expect(apex.documents).toHaveLength(4); // vdoc-1 + adoc-seller-1 + adoc-buyer-1 + batch_up-batch-1

    // Admin role receives exact same unfiltered dataset
    const adminRes = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('admin'));
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.data).toHaveLength(3);

    // Search, status, and date filters
    const pendingRes = await request(app)
      .get('/api/evaluations/requests?status=pending&search=Apex&startDate=2026-11-27&endDate=2026-11-29')
      .set(authHeader('admin'));
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.data).toHaveLength(1);
    expect(pendingRes.body.data[0].vendorId).toBe('vnd-pending-1');

    const completedRes = await request(app)
      .get('/api/evaluations/requests?status=completed')
      .set(authHeader('category_manager'));
    expect(completedRes.status).toBe(200);
    expect(completedRes.body.data).toHaveLength(2);

    const allRes = await request(app)
      .get('/api/evaluations/requests?status=all')
      .set(authHeader('admin'));
    expect(allRes.status).toBe(200);
    expect(allRes.body.data).toHaveLength(3);
  });

  test('falls back cleanly to in-memory store when storage is not configured', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.vendors = [
      {
        id: 'v-mem-1',
        name: 'Mem Supplier',
        email: 'mem@supplier.test',
        phone: '+919000000001',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-12-01T10:00:00.000Z',
        evaluationRequestedBy: 'Mem Buyer Co',
      },
    ];
    storeService.evaluations = [];
    storeService.buyerAccounts = [
      {
        id: 'b-mem-1',
        organizationName: 'Mem Buyer Co',
        contactPerson: 'Kiran Rao',
        corporateEmail: 'kiran@membuyer.test',
      },
    ];

    const res = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('category_manager'));

    expect(res.status).toBe(200);
    expect(res.body.source).toBe('in_memory');
    expect(res.body.data).toHaveLength(1);
    expect(res.body.data[0].buyerName).toBe('Kiran Rao');
    expect(res.body.data[0].buyerEmail).toBe('kiran@membuyer.test');
  });

  test('handles DB errors through Express error handler', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockRejectedValue(new Error('DB failure'));

    const res = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('admin'));
    expect(res.status).toBe(500);
  });

  test('evaluation360Queries.getEvaluationRequestedVendorsFromDB queries PG/D1 and vendorUploadHistoryQueries.listAllUploadHistory returns mapped batches', async () => {
    const queryMock = jest.fn().mockResolvedValue({
      rows: [
        {
          raw: JSON.stringify({
            id: 'v-db-1',
            name: 'DB Vendor',
            gstNumber: '27aabcu9603r1zm',
            tempPassword: 'secret',
            evaluationRequested: true,
          }),
        },
        { raw: '{invalid-json' },
        { raw: ['not-an-object'] },
        null,
      ],
    });
    pool.pool = { query: queryMock };

    const vendors = await evaluation360Queries.getEvaluationRequestedVendorsFromDB(50);
    expect(vendors).toHaveLength(1);
    expect(vendors[0].id).toBe('v-db-1');
    expect(vendors[0].gstin).toBe('27AABCU9603R1ZM');
    expect(vendors[0].tempPassword).toBeUndefined();
    expect(queryMock).toHaveBeenCalledWith(
      expect.stringContaining('FROM vendors'),
      [50]
    );

    const defaultedMock = jest.fn().mockResolvedValue({ rows: null });
    pool.pool = { query: defaultedMock };
    await expect(evaluation360Queries.getEvaluationRequestedVendorsFromDB('invalid')).resolves.toEqual([]);
    expect(defaultedMock).toHaveBeenCalledWith(expect.stringContaining('FROM vendors'), [500]);

    const historyQueryMock = jest.fn().mockResolvedValue({
      rows: [
        {
          id: 'up-1',
          file_name: 'vendors.xlsx',
          buyer_id: 'b-1',
          buyer_email: 'b@test.local',
          records_json: JSON.stringify([{ name: 'V1' }]),
          created_at: new Date('2026-12-01T00:00:00.000Z'),
        },
      ],
    });
    pool.pool = { query: historyQueryMock };
    const batches = await vendorUploadHistoryQueries.listAllUploadHistory(100);
    expect(batches).toHaveLength(1);
    expect(batches[0].fileName).toBe('vendors.xlsx');
    expect(batches[0].records).toEqual([{ name: 'V1' }]);
  });

  test('returns empty arrays when storage is unavailable for evaluation360Queries.getEvaluationRequestedVendorsFromDB and listAllUploadHistory', async () => {
    pool.pool = null;
    await expect(evaluation360Queries.getEvaluationRequestedVendorsFromDB()).resolves.toEqual([]);
    await expect(vendorUploadHistoryQueries.listAllUploadHistory()).resolves.toEqual([]);
  });

  test('covers createEvaluation, getEvaluations error/limit branches, and deduplicated/attachment/date edge cases', async () => {
    // 1. getEvaluations DB error branch
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockRejectedValueOnce(new Error('Eval read error'));
    const evalErrRes = await request(app)
      .get('/api/evaluations?limit=25')
      .set(authHeader('admin'));
    expect(evalErrRes.status).toBe(500);

    // 2. createEvaluation role, validation, success, and error branches
    const nonVendorCreate = await request(app)
      .post('/api/evaluations')
      .set(authHeader('buyer'))
      .send({ documents: [{ name: 'cert.pdf' }] });
    expect(nonVendorCreate.status).toBe(403);

    const missingEvidenceCreate = await request(app)
      .post('/api/evaluations')
      .set(authHeader('vendor'))
      .send({ documents: [] });
    expect(missingEvidenceCreate.status).toBe(400);

    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'ev-new-1', overallScore: 84 });
    const okCreate = await request(app)
      .post('/api/evaluations')
      .set(authHeader('vendor'))
      .send({ documents: [{ name: 'gst.pdf' }], overallScore: 84 });
    expect(okCreate.status).toBe(201);

    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({
      id: 'v-owned-1',
      name: 'Owned Supplier',
      contactPerson: 'Sam',
      phone: '+919988776655',
      majorCategory: 'Packaging',
    });
    jest.spyOn(storeService, 'createEvaluationDurably').mockRejectedValueOnce(new Error('Insert failed'));
    const errCreate = await request(app)
      .post('/api/evaluations')
      .set(authHeader('vendor'))
      .send({ documents: [{ name: 'pan.pdf' }] });
    expect(errCreate.status).toBe(500);

    // 3. getEvaluationRequests edge cases: attachments, duplicate docs, requestedAt newer than evaluatedAt, standalone eval with no vendor
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([
      {
        id: 'v-edge-1',
        name: 'Edge Supplier',
        email: 'edge@supplier.test',
        source: 'vendor_master_ingestion',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-12-01T10:00:00.000Z',
        evaluationRequestedBy: 'Unknown Org',
        attachments: [
          { name: 'AttachmentA.pdf', url: 'https://cdn.test/a.pdf', size: 1024, type: 'application/pdf' },
          { name: 'AttachmentA.pdf', url: 'https://cdn.test/a.pdf', size: 1024, type: 'application/pdf' },
        ],
      },
    ]);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([
      {
        id: 'ev-edge-1',
        vendorId: 'v-edge-1',
        vendorName: 'Edge Supplier',
        email: 'edge@supplier.test',
        submissionDate: '2026-11-20T10:00:00.000Z', // older than requestedAt
        overallScore: 76,
        documents: [{ name: 'EvalDoc.pdf', url: 'https://cdn.test/eval.pdf' }],
      },
      {
        id: 'ev-orphan-1',
        vendorName: 'Orphan Evaluated Supplier',
        overallScore: 'not-a-number',
        submissionDate: 'invalid-date',
        documents: [{ id: 'od-1', name: 'OrphanDoc.pdf', status: 'Pending Review' }],
      },
    ]);
    jest.spyOn(domainQueries, 'getVendorsByIdsFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [] });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([
      {
        id: 'up-edge-1',
        buyerId: 'other-buyer',
        fileName: 'edge-batch.csv',
        records: [{ email: 'edge@supplier.test' }],
      },
      {
        id: 'up-other-1',
        buyerId: 'unrelated',
        fileName: 'unrelated.csv',
        records: [{ email: 'someone@else.test' }],
      },
    ]);

    const edgeRes = await request(app)
      .get('/api/evaluations/requests?limit=10&startDate=not-a-date&endDate=not-a-date')
      .set(authHeader('category_manager'));
    expect(edgeRes.status).toBe(200);
    expect(edgeRes.body.data).toHaveLength(2);
    const edgeItem = edgeRes.body.data.find((r) => r.vendorId === 'v-edge-1');
    expect(edgeItem.latestActivityAt).toBe('2026-12-01T10:00:00.000Z');
    expect(edgeItem.documents.length).toBeGreaterThanOrEqual(3);

    // 4. Direct controller invocations for undefined req.query/req.body, !hasStorage getEvaluations, and null DB shapes
    const evaluationController = require('../src/controllers/evaluationController');
    const mockRes = () => {
      const r = { status: jest.fn(), json: jest.fn() };
      r.status.mockReturnValue(r);
      return r;
    };

    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.isHydratedFromDB = false;
    jest.spyOn(storeService, 'getEvaluations').mockReturnValueOnce([{ id: 'e-mem' }]);
    const resMem = mockRes();
    await evaluationController.getEvaluations({ user: { role: 'admin' } }, resMem, jest.fn());
    expect(resMem.json).toHaveBeenCalledWith(expect.objectContaining({ source: 'in_memory' }));

    const resNullBody = mockRes();
    await evaluationController.createEvaluation({ user: { role: 'vendor', email: 'v@test.local' } }, resNullBody, jest.fn());
    expect(resNullBody.status).toHaveBeenCalledWith(400);

    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
    jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({ id: 'e-min' });
    const resMinCreate = mockRes();
    await evaluationController.createEvaluation(
      { user: { role: 'vendor', email: 'v2@test.local' }, body: { documents: [{ name: 'doc.pdf' }] } },
      resMinCreate,
      jest.fn()
    );
    expect(resMinCreate.status).toHaveBeenCalledWith(201);

    // 5. Null DB shapes & no-completed avgScore=null branch
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValueOnce(null);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce(null);
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValueOnce([
      null,
      {
        accountType: 'buyer',
        accountId: 'b-empty',
        documentName: 'Buyer Eval',
        fileName: 'eval.pdf',
        category: 'Vendor Evaluation',
      },
    ]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValueOnce([
      null,
      { id: 'b-null', records: [null] },
    ]);
    const emptyDbRes = mockRes();
    await evaluationController.getEvaluationRequests({ user: { role: 'admin' } }, emptyDbRes, jest.fn());
    expect(emptyDbRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        summary: expect.objectContaining({ total: 0, avgScore: null }),
      })
    );

    // 6. Cover remaining fallback branches: rejected doc/upload promises, empty vendors/buyers in memory, missing getBuyerAccounts
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValueOnce([
      {
        id: 'v-doc-min',
        corporateEmail: 'corp@min.test',
        companyName: 'Minimal Corp',
        source: 'buyer_uploaded',
        evaluationRequested: true,
        documents: [{ fileName: 'only-file.pdf' }],
      },
    ]);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([
      {
        id: 'ev-doc-min',
        vendorId: 'v-doc-min',
        vendorName: 'Minimal Corp',
        overallScore: 80,
        documents: [{ documentName: 'Doc By DocumentName' }],
      },
      {
        id: 'ev-unmatched-extra',
        vendorId: 'v-missing-extra',
        vendorName: 'Extra Unmatched',
        overallScore: 70,
        documents: [],
      },
    ]);
    jest.spyOn(domainQueries, 'getVendorsByIdsFromDB').mockRejectedValueOnce(new Error('vendor ids error'));
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValueOnce({ accounts: null });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockRejectedValueOnce(new Error('docs err'));
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockRejectedValueOnce(new Error('hist err'));

    const resilientRes = mockRes();
    await evaluationController.getEvaluationRequests({ user: { role: 'category_manager' } }, resilientRes, jest.fn());
    expect(resilientRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        success: true,
        summary: expect.objectContaining({ total: 2 }),
      })
    );

    // 7. In-memory null collections & missing getBuyerAccounts
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const origGetBuyers = storeService.getBuyerAccounts;
    storeService.vendors = null;
    storeService.getBuyerAccounts = undefined;
    jest.spyOn(storeService, 'getEvaluations').mockReturnValueOnce(null);
    const memNullRes = mockRes();
    await evaluationController.getEvaluationRequests({ user: { role: 'admin' } }, memNullRes, jest.fn());
    storeService.getBuyerAccounts = origGetBuyers;
    expect(memNullRes.json).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'in_memory',
        summary: expect.objectContaining({ total: 0 }),
      })
    );
  });

  test('covers vendor-scoped getEvaluations, DB fallback error handling, and update id preservation', async () => {
    // 1. Vendor GET /api/evaluations with resolved vendorRecord queries strictly by vendorId
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
      id: 'v-self-1',
      name: 'Self Vendor',
      email: 'vendor@apexsupplies.com',
    });
    const selfVendorSpy = jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([
      { id: 'ev-1', vendorId: 'v-self-1', email: 'vendor@apexsupplies.com', overallScore: 88 },
    ]);
    const dbVendorRes = await request(app).get('/api/evaluations?limit=10').set(authHeader('vendor'));
    expect(dbVendorRes.status).toBe(200);
    expect(selfVendorSpy).toHaveBeenCalledWith('v-self-1', 10);
    expect(dbVendorRes.body.data).toHaveLength(1);
    expect(dbVendorRes.body.data[0].id).toBe('ev-1');

    // 2. Vendor GET /api/evaluations when DB fallback rejects & no vendor record exists -> matches only unlinked evaluations for exact email
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockRejectedValueOnce(new Error('DB down'));
    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce(null);
    jest.spyOn(storeService, 'getEvaluations').mockReturnValueOnce(null);
    const fallbackRes = await request(app).get('/api/evaluations').set(authHeader('vendor'));
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.body.data).toEqual([]);

    // 2b. Unlinked email fallback ignores evaluations belonging to another vendorId even if email matches
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([
      { id: 'ev-owned-other', vendorId: 'v-other', email: 'vendor@apexsupplies.com', overallScore: 50 },
      { id: 'ev-unlinked-self', email: 'vendor@apexsupplies.com', overallScore: 77 },
    ]);
    const unlinkedRes = await request(app).get('/api/evaluations?limit=10').set(authHeader('vendor'));
    expect(unlinkedRes.status).toBe(200);
    expect(unlinkedRes.body.data).toHaveLength(1);
    expect(unlinkedRes.body.data[0].id).toBe('ev-unlinked-self');

    // 3. POST /api/evaluations preserves explicit body.id when updating an existing submission
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce(null);
    const createSpy = jest.spyOn(storeService, 'createEvaluationDurably').mockResolvedValueOnce({
      id: 'ev-existing-99',
      overallScore: 91,
    });
    const updateRes = await request(app)
      .post('/api/evaluations')
      .set(authHeader('vendor'))
      .send({ id: 'ev-existing-99', documents: [{ name: 'iso.pdf' }], overallScore: 91 });
    expect(updateRes.status).toBe(201);
    expect(createSpy).toHaveBeenCalledWith(expect.objectContaining({ id: 'ev-existing-99' }));

    // 4. Non-vendor ?vendorId=... -> getVendorEvaluationsDurably, and empty email in resolveVendorRecordForUser
    const byVendorSpy = jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([{ id: 'ev-v-1' }]);
    const byVendorRes = await request(app).get('/api/evaluations?vendorId=v-specific').set(authHeader('admin'));
    expect(byVendorRes.status).toBe(200);
    expect(byVendorSpy).toHaveBeenCalledWith('v-specific', 100);

    const noEmailRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    const evalCtrl = require('../src/controllers/evaluationController');
    await evalCtrl.getEvaluations({ user: { role: 'vendor', email: '' }, query: {} }, noEmailRes, jest.fn());
    expect(noEmailRes.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [] }));

    const badVendorIdRes = await request(app).get(`/api/evaluations?vendorId=${'x'.repeat(130)}`).set(authHeader('admin'));
    expect(badVendorIdRes.status).toBe(400);

    // 5. Fallback when getVendorByIdWithDBFallback is unavailable
    const origFallback = storeService.getVendorByIdWithDBFallback;
    storeService.getVendorByIdWithDBFallback = undefined;
    jest.spyOn(storeService, 'getVendorById').mockReturnValueOnce({ id: 'v-fallback-1' });
    const fbVendorSpy = jest.spyOn(storeService, 'getVendorEvaluationsDurably').mockResolvedValueOnce([{ id: 'ev-fb-1', vendorId: 'v-fallback-1' }]);
    const fbRes = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await evalCtrl.getEvaluations({ user: { role: 'vendor', email: 'fb@v.com' }, query: {} }, fbRes, jest.fn());
    storeService.getVendorByIdWithDBFallback = origFallback;
    expect(fbVendorSpy).toHaveBeenCalledWith('v-fallback-1', 100);
    expect(fbRes.json).toHaveBeenCalledWith(expect.objectContaining({ success: true, data: [expect.objectContaining({ id: 'ev-fb-1', vendorId: 'v-fallback-1' })] }));
  });

  test('GET /api/evaluations/pending-review-count and requests sort submitted ISO newest first and exclude unsubmitted requests', async () => {
    const evalCtrl = require('../src/controllers/evaluationController');
    const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');

    // Non-admin/CM roles receive 403
    for (const forbiddenRole of ['vendor', 'buyer']) {
      const forbRes = await request(app)
        .get('/api/evaluations/pending-review-count')
        .set(authHeader(forbiddenRole));
      expect(forbRes.status).toBe(403);
    }

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const unsubmitted = Array.from({ length: 25 }, (_, i) => ({
      id: `v-pending-${i}`,
      name: `Pending Vendor ${i}`,
      email: `p${i}@vendor.test`,
      evaluationRequested: true,
      evaluationRequestedAt: '2026-12-31T23:00:00.000Z',
    }));
    const evalOld = {
      id: 'ev-sub-old',
      vendorId: 'v-sub-old',
      vendorName: 'Alpha Old Corp',
      email: 'old@vendor.test',
      overallScore: 60,
      submissionDate: '2026-12-30T10:00:00.000Z',
      updatedAt: '2026-12-31T23:59:59.000Z', // Reviewing an older vendor must NOT bump them ahead of a newer submission
      questionBreakdown: [{ refId: 'M1-Q1', pillarId: 'M1', remark_status: 'PENDING_REVIEW' }],
    };
    const evalNewest = {
      id: 'ev-sub-new',
      vendorId: 'v-sub-new',
      vendorName: 'Zeta New Corp',
      email: 'new@vendor.test',
      overallScore: 70,
      submissionDate: '2026-12-31T14:50:00.000Z',
      questionBreakdown: [{ refId: 'M1-Q1', pillarId: 'M1', remark_status: 'PENDING_REVIEW' }],
    };
    const evalReviewed = {
      id: 'ev-sub-done',
      vendorId: 'v-sub-done',
      vendorName: 'Beta Done Corp',
      email: 'done@vendor.test',
      overallScore: 90,
      submissionDate: '2026-12-31T12:00:00.000Z',
      questionBreakdown: [{ refId: 'M1-Q1', pillarId: 'M1', remark_status: 'APPROVED' }],
    };
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue(unsubmitted);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([evalOld, evalNewest, evalReviewed]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [] });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([]);
    jest.spyOn(evaluationEvidenceQueries, 'getLatestRunsByEvaluationIds').mockResolvedValue(new Map());
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(
      new Map([['ev-sub-done', { 'M1-Q1': { remark_status: 'APPROVED' } }]])
    );
    jest.spyOn(evaluationEvidenceQueries, 'getEvaluationDocumentsByEvaluationIds').mockResolvedValue(new Map());

    const badgeRes = await request(app)
      .get('/api/evaluations/pending-review-count')
      .set(authHeader('category_manager'));
    expect(badgeRes.status).toBe(200);
    expect(badgeRes.body.data.pendingReviewCount).toBe(2);

    const adminBadgeRes = await request(app)
      .get('/api/evaluations/pending-review-count')
      .set(authHeader('admin'));
    expect(adminBadgeRes.status).toBe(200);
    expect(adminBadgeRes.body.data.pendingReviewCount).toBe(2);

    const reqRes = await request(app)
      .get('/api/evaluations/requests')
      .set(authHeader('category_manager'));
    expect(reqRes.status).toBe(200);
    expect(reqRes.body.summary.pending).toBe(25);
    expect(reqRes.body.summary.pendingReview).toBe(2);
    // Submitted evaluations MUST appear ahead of unsubmitted requests, ordered by ISO timestamp DESC
    expect(reqRes.body.data[0].vendorId).toBe('v-sub-new');
    expect(reqRes.body.data[1].vendorId).toBe('v-sub-done');
    expect(reqRes.body.data[2].vendorId).toBe('v-sub-old');
    expect(reqRes.body.data[3].hasEvaluation).toBe(false);

    // Reviewing all criteria decrements count (2 -> 1 -> 0)
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValueOnce(
      new Map([
        ['ev-sub-done', { 'M1-Q1': { remark_status: 'APPROVED' } }],
        ['ev-sub-old', { 'M1-Q1': { remark_status: 'REJECTED' } }],
      ])
    );
    const dec1 = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(dec1.body.data.pendingReviewCount).toBe(1);

    // Helper direct checks: null/empty breakdown and in-memory fallback + error forwarding
    expect(evalCtrl.isEvaluationAwaitingReview(null)).toBe(false);
    expect(evalCtrl.isEvaluationAwaitingReview({ overallScore: 50, questionBreakdown: [] })).toBe(true);

    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
    storeService.evaluations = [evalOld, evalNewest];
    const memBadge = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(memBadge.status).toBe(200);
    expect(memBadge.body.data.pendingReviewCount).toBe(2);

    const nextErr = jest.fn();
    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(true);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockImplementationOnce(() => {
      throw new Error('sync fail');
    });
    await evalCtrl.getPendingEvaluationReviewCount({ user: { role: 'admin' } }, { status: jest.fn().mockReturnThis(), json: jest.fn() }, nextErr);
    expect(nextErr).toHaveBeenCalledWith(expect.any(Error));

    // Async DB rejection and null in-memory fallback return 0 gracefully
    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(true);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockRejectedValueOnce(new Error('async db err'));
    const rejRes = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(rejRes.status).toBe(200);
    expect(rejRes.body.data.pendingReviewCount).toBe(0);

    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
    jest.spyOn(storeService, 'getEvaluations').mockReturnValueOnce(null);
    const nullMemRes = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(nullMemRes.status).toBe(200);
    expect(nullMemRes.body.data.pendingReviewCount).toBe(0);
  });

  test('GET /api/evaluations/pending-review-count filters unseen pending submissions per user using user_preferences cursor and ignores updatedAt', async () => {
    const evalCtrl = require('../src/controllers/evaluationController');
    const evaluationEvidenceQueries = require('../src/db/evaluationEvidenceQueries');
    const userPreferencesQueries = require('../src/db/userPreferencesQueries');

    // Helper checks for submission timestamp resolution and cursor parsing
    expect(evalCtrl.resolveEvaluationSubmissionMs(null)).toBe(0);
    expect(evalCtrl.resolveEvaluationSubmissionMs({
      id: 'ev-iso',
      submissionDate: '2026-12-31T14:50:00.000Z',
      updatedAt: '2027-01-02T23:59:59.000Z',
    })).toBe(Date.parse('2026-12-31T14:50:00.000Z'));
    expect(evalCtrl.resolveEvaluationSubmissionMs({
      id: 'ev-created',
      submissionDate: '2026-12-31',
      createdAt: '2026-12-31T08:15:00.000Z',
    })).toBe(Date.parse('2026-12-31T08:15:00.000Z'));
    expect(evalCtrl.resolveEvaluationSubmissionMs({
      id: 'eval-1798800000000',
      submissionDate: '2027-01-01',
    })).toBe(1798800000000);
    expect(evalCtrl.resolveEvaluationSubmissionMs({
      id: 'ev-date-only',
      submissionDate: '2026-12-30',
    })).toBe(Date.parse('2026-12-30'));

    expect(evalCtrl.parseEvalReviewSeenCursor(null).lastSeenMs).toBe(0);
    expect(evalCtrl.parseEvalReviewSeenCursor('2026-12-31T14:50:00.000Z').lastSeenMs).toBe(Date.parse('2026-12-31T14:50:00.000Z'));
    expect(evalCtrl.parseEvalReviewSeenCursor({ lastSeenAt: '2026-12-31T14:50:00.000Z', seenIds: ['ev-1', '  ', 42] }).seenIds.has('ev-1')).toBe(true);
    expect(evalCtrl.parseEvalReviewSeenCursor({ lastSeenAt: 'not-a-date', seenIds: 'bad' }).seenIds.size).toBe(0);

    const evalOld = {
      id: 'ev-seen-1',
      vendorId: 'v-seen-1',
      vendorName: 'Seen Vendor',
      overallScore: 60,
      submissionDate: '2026-12-30T10:00:00.000Z',
      updatedAt: '2027-01-02T12:00:00.000Z', // Admin edit must NOT re-trigger badge
      questionBreakdown: [{ refId: 'M1-Q1', remark_status: 'PENDING_REVIEW' }],
    };
    const evalDone = {
      id: 'ev-done-1',
      vendorId: 'v-done-1',
      vendorName: 'Approved Vendor',
      overallScore: 95,
      submissionDate: '2027-01-01T10:00:00.000Z',
      questionBreakdown: [{ refId: 'M1-Q1', remark_status: 'APPROVED' }],
    };
    const evalNew = {
      id: 'ev-new-2',
      vendorId: 'v-new-2',
      vendorName: 'Fresh Vendor',
      overallScore: 70,
      submissionDate: '2027-01-02T07:00:00.000Z',
      questionBreakdown: [{ refId: 'M1-Q1', remark_status: 'PENDING_REVIEW' }],
    };

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(evaluationEvidenceQueries, 'getCriterionReviewsByEvaluationIds').mockResolvedValue(
      new Map([['ev-done-1', { 'M1-Q1': { remark_status: 'APPROVED' } }]])
    );
    const evalAncientUnseenId = {
      id: 'ev-older-other-id',
      vendorId: 'v-older-other',
      vendorName: 'Older Other Vendor',
      overallScore: 65,
      submissionDate: '2026-12-20T10:00:00.000Z',
      questionBreakdown: [{ refId: 'M1-Q1', remark_status: 'PENDING_REVIEW' }],
    };
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([evalOld, evalDone, evalAncientUnseenId]);

    // Admin has already seen up to 2026-12-30T10:00:00Z (with evalOld id), while CM has never opened Evaluations
    const prefsSpy = jest.spyOn(userPreferencesQueries, 'getPreferencesForUser').mockImplementation(async (userKey) => {
      if (userKey === 'admin@procucev.com') {
        return { eval_review_last_seen_at: { lastSeenAt: '2026-12-30T10:00:00.000Z', seenIds: ['ev-seen-1'] } };
      }
      return {};
    });

    const adminSeen = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(adminSeen.status).toBe(200);
    expect(adminSeen.body.data.pendingReviewCount).toBe(0);
    expect(adminSeen.body.data.totalPendingReviewCount).toBe(2);

    // Per-user isolation: CM still sees 2 unseen pending reviews (and NOT completed/approved evalDone)
    const cmUnseen = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('category_manager'));
    expect(cmUnseen.status).toBe(200);
    expect(cmUnseen.body.data.pendingReviewCount).toBe(2);

    // A new vendor submission after lastSeenAt makes Admin's badge reappear with count 1
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([evalOld, evalDone, evalNew]);
    const adminReappear = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(adminReappear.status).toBe(200);
    expect(adminReappear.body.data.pendingReviewCount).toBe(1);
    expect(adminReappear.body.data.latestSubmissionAt).toBe('2027-01-02T07:00:00.000Z');

    // seenIds-only cursor excludes seen eval and keeps unseen eval counted
    prefsSpy.mockResolvedValueOnce({ eval_review_last_seen_at: { seenIds: ['ev-seen-1'] } });
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([evalOld, evalDone, evalNew]);
    const idsOnly = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(idsOnly.body.data.pendingReviewCount).toBe(1);

    // Reused eval-<epochMs> ID present in seenIds with a strictly newer submissionDate MUST still reappear as 1
    prefsSpy.mockResolvedValueOnce({
      eval_review_last_seen_at: { lastSeenAt: '2026-12-30T10:00:00.000Z', seenIds: ['eval-1798624800000'] },
    });
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValueOnce([
      {
        id: 'eval-1798624800000',
        vendorId: 'v-resub-1',
        vendorName: 'Resub Vendor',
        overallScore: 72,
        submissionDate: '2027-01-02T09:00:00.000Z',
        questionBreakdown: [{ refId: 'M1-Q1', remark_status: 'PENDING_REVIEW' }],
      },
    ]);
    const resubRes = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(resubRes.status).toBe(200);
    expect(resubRes.body.data.pendingReviewCount).toBe(1);

    // Preference storage failure degrades gracefully without hiding pending count
    prefsSpy.mockRejectedValueOnce(new Error('prefs down'));
    const prefErr = await request(app).get('/api/evaluations/pending-review-count').set(authHeader('admin'));
    expect(prefErr.status).toBe(200);
    expect(prefErr.body.data.pendingReviewCount).toBe(2);
  });
});
