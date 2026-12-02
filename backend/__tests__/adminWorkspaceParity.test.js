const request = require('supertest');
const app = require('../src/app');
const authSessionQueries = require('../src/db/authSessionQueries');
const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const ticketQueries = require('../src/db/ticketQueries');
const approvalQueries = require('../src/db/approvalQueries');
const enterpriseInquiryQueries = require('../src/db/enterpriseInquiryQueries');
const scorecardQueries = require('../src/db/scorecardQueries');
const paymentDuesQueries = require('../src/db/paymentDuesQueries');
const documentVaultQueries = require('../src/db/documentVaultQueries');
const evaluation360Queries = require('../src/db/evaluation360Queries');
const accountDocumentQueries = require('../src/db/accountDocumentQueries');
const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
const rootResolvers = require('../src/graphql/resolvers');
const { authHeader, getTestToken } = require('./testHelpers');

describe('Admin Workspace Parity & Unfiltered Oversight', () => {
  beforeEach(() => {
    jest.spyOn(authSessionQueries, 'isTokenRevoked').mockResolvedValue(false);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('admin sees all cross-buyer RFQs, vendors, and buyer accounts without ownership filtering', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'hydrateFromDB').mockResolvedValue({ hydrated: true });
    jest.spyOn(storeService, 'syncRFQsFromDB').mockResolvedValue();
    jest.spyOn(storeService, 'getRFQsPage').mockResolvedValue({
      rows: [
        { id: 'rfq-1', rfqNumber: 'RFQ-1', buyerAccountId: 'buyer-a', assignedVendors: [], quotes: [] },
        { id: 'rfq-2', rfqNumber: 'RFQ-2', buyerAccountId: 'buyer-b', assignedVendors: [], quotes: [] },
      ],
      total: 2,
      page: 1,
      limit: 100,
      totalPages: 1,
    });
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({
      accounts: [
        { id: 'buyer-a', organizationName: 'Org A' },
        { id: 'buyer-b', organizationName: 'Org B' },
      ],
      total: 2,
    });
    jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({
      rows: [
        { id: 'v-1', name: 'Public Vendor', buyerId: null },
        { id: 'v-2', name: 'Buyer Private Vendor', buyerId: 'buyer-b' },
      ],
      total: 2,
    });

    const [rfqRes, buyerRes, vendorRes] = await Promise.all([
      request(app).get('/api/rfqs/all').set(authHeader('admin')),
      request(app).get('/api/buyer-accounts').set(authHeader('admin')),
      request(app).get('/api/vendors?page=1&pageSize=20').set(authHeader('admin')),
    ]);

    expect(rfqRes.status).toBe(200);
    expect(rfqRes.body.data).toHaveLength(2);

    expect(buyerRes.status).toBe(200);
    expect(buyerRes.body.data).toHaveLength(2);

    expect(vendorRes.status).toBe(200);
    expect(vendorRes.body.data).toHaveLength(2);
  });

  test('admin sees all Action Center rows across assignees without req.user.id filtering', async () => {
    const taskSpy = jest.spyOn(internalTaskQueries, 'getInternalTasks').mockResolvedValue({
      rows: [
        { id: 't-1', assigned_to_user_id: 'usr-cm-1', assigned_to_name: 'Govardhan' },
        { id: 't-2', assigned_to_user_id: 'usr-cm-2', assigned_to_name: 'Chandan' },
      ],
      total: 2,
    });
    const ticketSpy = jest.spyOn(ticketQueries, 'getTickets').mockResolvedValue({
      rows: [
        { id: 'tk-1', assigned_to_user_id: 'usr-cm-1' },
        { id: 'tk-2', assigned_to_user_id: 'usr-cm-2' },
      ],
      total: 2,
    });
    const approvalSpy = jest.spyOn(approvalQueries, 'getApprovals').mockResolvedValue({
      rows: [{ id: 'ap-1', assigned_approver: 'Srinu Sir' }],
      total: 1,
    });
    jest.spyOn(enterpriseInquiryQueries, 'getEnterpriseInquiries').mockResolvedValue([
      { id: 'ei-1', companyName: 'Acme Corp' },
      { id: 'ei-2', companyName: 'Beta Ind' },
    ]);
    jest.spyOn(scorecardQueries, 'getScorecardData').mockResolvedValue({ executives: [], kpis: {} });
    jest.spyOn(paymentDuesQueries, 'getLowCreditAccounts').mockResolvedValue({
      accounts: [{ accountId: 'buyer-a' }, { accountId: 'vendor-b' }],
      total: 2,
      summary: {},
      page: 1,
      limit: 25,
    });
    jest.spyOn(documentVaultQueries, 'listDocuments').mockResolvedValue([{ id: 'doc-1' }, { id: 'doc-2' }]);
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'hydrateFromDB').mockResolvedValue({ hydrated: true });
    storeService.isHydratedFromDB = true;
    jest.spyOn(evaluation360Queries, 'getEvaluationRequestedVendorsFromDB').mockResolvedValue([
      {
        id: 'v-360-a',
        name: 'Alpha Forgings',
        email: 'alpha@forgings.test',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-12-01T10:00:00.000Z',
        evaluationRequestedBy: 'Org A',
        buyerId: 'buyer-a',
      },
      {
        id: 'v-360-b',
        name: 'Beta Castings',
        email: 'beta@castings.test',
        evaluationRequested: true,
        evaluationRequestedAt: '2026-12-01T09:00:00.000Z',
        evaluationRequestedBy: 'Org B',
        buyerId: 'buyer-b',
      },
    ]);
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({
      accounts: [
        { id: 'buyer-a', organizationName: 'Org A', corporateEmail: 'a@org.test', contactPerson: 'Buyer A' },
        { id: 'buyer-b', organizationName: 'Org B', corporateEmail: 'b@org.test', contactPerson: 'Buyer B' },
      ],
      total: 2,
    });
    jest.spyOn(accountDocumentQueries, 'getAllAccountDocuments').mockResolvedValue([]);
    jest.spyOn(vendorUploadHistoryQueries, 'listAllUploadHistory').mockResolvedValue([]);

    const [tasksRes, ticketsRes, approvalsRes, inquiriesRes, scorecardRes, duesRes, vaultRes, eval360Res] = await Promise.all([
      request(app).get('/api/internal-tasks').set(authHeader('admin')),
      request(app).get('/api/tickets').set(authHeader('admin')),
      request(app).get('/api/approvals').set(authHeader('admin')),
      request(app).get('/api/enterprise-inquiries').set(authHeader('admin')),
      request(app).get('/api/scorecard').set(authHeader('admin')),
      request(app).get('/api/payment-dues').set(authHeader('admin')),
      request(app).get('/api/document-vault').set(authHeader('admin')),
      request(app).get('/api/evaluations/requests').set(authHeader('admin')),
    ]);

    expect(tasksRes.status).toBe(200);
    expect(tasksRes.body.tasks).toHaveLength(2);
    expect(taskSpy).toHaveBeenCalledWith(expect.objectContaining({ assignedTo: '' }));

    expect(ticketsRes.status).toBe(200);
    expect(ticketsRes.body.data).toHaveLength(2);
    expect(ticketSpy).toHaveBeenCalledWith(expect.objectContaining({ assignedTo: undefined }));

    expect(approvalsRes.status).toBe(200);
    expect(approvalsRes.body.data).toHaveLength(1);
    expect(approvalSpy).toHaveBeenCalledWith(expect.objectContaining({ assigned_approver: undefined }));

    expect(inquiriesRes.status).toBe(200);
    expect(inquiriesRes.body.data).toHaveLength(2);

    expect(scorecardRes.status).toBe(200);
    expect(duesRes.status).toBe(200);
    expect(duesRes.body.accounts).toHaveLength(2);
    expect(vaultRes.status).toBe(200);
    expect(vaultRes.body.documents).toHaveLength(2);
    expect(eval360Res.status).toBe(200);
    expect(eval360Res.body.data).toHaveLength(2);
    expect(eval360Res.body.data.map((r) => r.buyerCompanyName)).toEqual(['Org A', 'Org B']);
  });

  test('admin can mutate tasks, enterprise inquiries, and GraphQL vendors without CM ownership blocks', async () => {
    jest.spyOn(internalTaskQueries, 'updateInternalTask').mockResolvedValue({
      id: 't-other',
      status: 'Pending',
      assigned_to_user_id: 'usr-cm-2',
    });
    jest.spyOn(enterpriseInquiryQueries, 'updateEnterpriseInquiry').mockResolvedValue({
      id: 'ei-1',
      status: 'CONTACTED',
    });

    const [taskPatch, inquiryPatch] = await Promise.all([
      request(app)
        .put('/api/internal-tasks/t-other')
        .set(authHeader('admin'))
        .send({ status: 'Pending' }),
      request(app)
        .patch('/api/enterprise-inquiries/ei-1')
        .set(authHeader('admin'))
        .send({ status: 'CONTACTED' }),
    ]);

    expect(taskPatch.status).toBe(200);
    expect(inquiryPatch.status).toBe(200);

    jest.spyOn(storeService, 'claimMigratedVendorProfile').mockResolvedValue(null);
    jest.spyOn(storeService, 'addVendorDurably').mockResolvedValue({
      id: 'v-gql-admin',
      name: 'Admin GQL Vendor',
      email: 'admin.gql@vendor.test',
      isCmCreated: true,
      createdByRole: 'admin',
    });
    const provisionSpy = jest.spyOn(storeService, 'provisionVendorOnboarding').mockResolvedValue({});

    const created = await rootResolvers.createVendor(
      {
        input: {
          name: 'Admin GQL Vendor',
          email: 'admin.gql@vendor.test',
          majorCategory: 'Mechanical',
        },
      },
      { req: { headers: { authorization: `Bearer ${getTestToken('admin')}` } } }
    );

    expect(created.id).toBe('v-gql-admin');
    expect(provisionSpy).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'v-gql-admin' }),
      'admin@procucev.com',
      { isCmCreated: true, mailboxChannel: 'direct' }
    );
  });
});
