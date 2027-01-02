const request = require('supertest');

const app = require('../src/app');
const storeService = require('../src/services/storeService');
const { queryCache } = require('../src/db/queryCache');
const { handleGraphQL } = require('../src/controllers/graphqlController');
const { logger } = require('../src/services/loggerService');
const authService = require('../src/services/authService');
const { authHeader, TEST_USERS } = require('./testHelpers');

describe('GraphQL API & Controller Integration Tests', () => {
  beforeAll(async () => {
    await request(app).post('/graphql').send({ query: '{ __typename }' });
  });
  // RFQ resolvers are buyer-scoped, so a fixture owned by the test buyer's
  // own account has to exist for the read queries to return anything.
  let seededRfq;

  beforeEach(() => {
    queryCache.clear();
    const account = storeService.addBuyerAccount({
      organizationName: 'GraphQL Fixture Org',
      corporateEmail: TEST_USERS.buyer.email,
    });
    seededRfq = storeService.createRFQ(
      {
        title: 'GraphQL Fixture RFQ',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_2',
        status: 'Quotes Pending',
        budget: 145000,
      },
      account
    );
  });

  test('POST /graphql executes rfqs, vendors, and buyerAccounts queries', async () => {
    const query = `
      query {
        rfqs(limit: 5) {
          id
          rfqNumber
          title
          category
          sourcingMode
          budget
        }
        vendors(limit: 5) {
          id
          name
          email
          majorCategory
          rating
        }
        buyerAccounts(limit: 3) {
          id
          organizationName
          corporateEmail
        }
        activeBuyerAccount {
          id
          organizationName
        }
      }
    `;

    const res = await request(app)
      .post('/graphql')
      .set(authHeader('buyer'))
      .send({ query })
      .expect(200);

    expect(res.body.data).toBeDefined();
    expect(Array.isArray(res.body.data.rfqs)).toBe(true);
    expect(Array.isArray(res.body.data.vendors)).toBe(true);
    expect(Array.isArray(res.body.data.buyerAccounts)).toBe(true);
    expect(res.body.data.activeBuyerAccount).toBeDefined();
  });

  test('POST /graphql supports filtered queries for RFQ and Vendor by id/rfqNumber/email', async () => {
    const testRFQ = seededRfq;
    // Created here rather than taken from the vendor roster: nothing is seeded, so
    // getVendors() is empty until something is actually registered.
    const testVendor = storeService.addVendor({
      name: 'GraphQL Filter Vendor',
      email: 'filter@graphql-vendor.test',
      majorCategory: 'Engineering Spares - Mechanical',
    });

    const query = `
      query GetSingleEntities($rfqId: String, $rfqNum: String, $vId: String, $vEmail: String) {
        rfqById: rfq(id: $rfqId) {
          id
          title
        }
        rfqByNum: rfq(rfqNumber: $rfqNum) {
          id
          rfqNumber
        }
        vendorById: vendor(id: $vId) {
          id
          name
        }
        vendorByEmail: vendor(email: $vEmail) {
          id
          email
        }
      }
    `;

    const variables = {
      rfqId: testRFQ.id,
      rfqNum: testRFQ.rfqNumber,
      vId: testVendor.id,
      vEmail: testVendor.email,
    };

    const res = await request(app)
      .post('/graphql')
      .set(authHeader('buyer'))
      .send({ query, variables })
      .expect(200);

    expect(res.body.data.rfqById.id).toBe(testRFQ.id);
    expect(res.body.data.rfqByNum.rfqNumber).toBe(testRFQ.rfqNumber);
    expect(res.body.data.vendorById.id).toBe(testVendor.id);
    expect(res.body.data.vendorByEmail.email.toLowerCase()).toBe('filter@graphql-vendor.test');

    // External non-@procucev.com buyers must still receive masked vendor emails in GraphQL
    const externalToken = authService.generateSessionToken({
      id: 'usr-ext-graphql',
      email: 'external@clientcorp.com',
      name: 'External Buyer',
      role: 'buyer',
    });
    const extRes = await request(app)
      .post('/graphql')
      .set({ Authorization: `Bearer ${externalToken}` })
      .send({ query, variables })
      .expect(200);
    expect(extRes.body.data.vendorByEmail.email.toLowerCase()).toBe('fxxxx@graphql-vendor.test');
  });

  test('POST /graphql queries evaluations, auditLogs, catalogue, aiFeed, config, dbHealth, and optimizationMetrics', async () => {
    const query = `
      query {
        evaluations {
          id
          vendorName
          overallScore
        }
        auditLogs(limit: 5, search: "RFQ") {
          id
          action
          userEmail
        }
        catalogue(category: "Electrical") {
          id
          name
          category
          unitPrice
        }
        aiFeed(limit: 5) {
          id
          agent
          action
        }
        systemConfig {
          aiModel
          aiTemperature
        }
        dbHealth {
          isConfigured
          provider
        }
        optimizationMetrics {
          cache {
            activeEntries
            cacheHitRatio
          }
          auditing {
            totalQueriesExecuted
          }
        }
      }
    `;

    const res = await request(app)
      .post('/graphql')
      .set(authHeader('admin'))
      .send({ query })
      .expect(200);

    expect(res.body.data.evaluations).toBeDefined();
    expect(res.body.data.auditLogs).toBeDefined();
    expect(res.body.data.catalogue).toBeDefined();
    expect(res.body.data.aiFeed).toBeDefined();
    expect(res.body.data.systemConfig).toBeDefined();
    expect(res.body.data.dbHealth).toBeDefined();
    expect(res.body.data.optimizationMetrics).toBeDefined();
  });

  test('POST /graphql executes mutations: createRFQ, updateRFQ, createVendor, updateVendor, deleteVendor, createBuyerAccount, clearQueryCache, purgeLogs', async () => {
    // 1. Create RFQ
    const createRFQMutation = `
      mutation {
        createRFQ(input: {
          title: "GraphQL Sourcing RFQ Test"
          category: "Specialized Alloys"
          budget: 250000
          sourcingMode: "mode_3"
        }) {
          id
          rfqNumber
          title
          status
        }
      }
    `;
    const resCreateRFQ = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: createRFQMutation }).expect(200);
    const createdRFQ = resCreateRFQ.body.data.createRFQ;
    expect(createdRFQ.title).toBe('GraphQL Sourcing RFQ Test');

    // The server allocates the RFQ number, never the client.
    expect(createdRFQ.rfqNumber).toMatch(/^RFQ\d{12}$/);

    // 2. Update RFQ.
    const updateRFQMutation = `
      mutation {
        updateRFQ(id: "${createdRFQ.id}", input: {
          status: "awarded"
          budget: 280000
        }) {
          id
          status
          budget
        }
      }
    `;
    const resUpdateRFQ = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: updateRFQMutation }).expect(200);
    expect(resUpdateRFQ.body.data.updateRFQ.status).toBe('awarded');

    // 3. Create Vendor
    const createVendorMutation = `
      mutation {
        createVendor(input: {
          name: "Apex Precision Castings"
          email: "sales@apexprecision.com"
          majorCategory: "Industrial Valves"
          rating: 4.8
          score: 91.5
        }) {
          id
          name
          email
        }
      }
    `;
    const resCreateVendor = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: createVendorMutation }).expect(200);
    const createdVendor = resCreateVendor.body.data.createVendor;
    expect(createdVendor.name).toBe('Apex Precision Castings');

    // 4. Update Vendor
    const updateVendorMutation = `
      mutation {
        updateVendor(id: "${createdVendor.id}", input: {
          rating: 4.9
          score: 94.0
        }) {
          id
          rating
          score
        }
      }
    `;
    const resUpdateVendor = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: updateVendorMutation }).expect(200);
    // G-06: Buyers cannot tamper rating/score via GraphQL updateVendor.
    expect(resUpdateVendor.body.data.updateVendor.rating).toBeNull();
    expect(resUpdateVendor.body.data.updateVendor.score).toBeNull();

    // 5. Delete Vendor
    const deleteVendorMutation = `
      mutation {
        deleteVendor(id: "${createdVendor.id}")
      }
    `;
    const resDeleteVendor = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: deleteVendorMutation }).expect(200);
    expect(resDeleteVendor.body.data.deleteVendor).toBe(true);

    // 6. Create Buyer Account
    const createBuyerMutation = `
      mutation {
        createBuyerAccount(input: {
          organizationName: "JSW Energy Limited"
          corporateEmail: "procurement@jswenergy.in"
          contactPerson: "Rajesh Kumar"
          sourcingMode: "mode_2"
        }) {
          id
          organizationName
          corporateEmail
        }
      }
    `;
    // G-06: Non-admin buyers cannot create buyer accounts for another organization.
    const resCreateBuyerDenied = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: createBuyerMutation }).expect(200);
    expect(resCreateBuyerDenied.body.data.createBuyerAccount).toBeNull();
    expect(resCreateBuyerDenied.body.errors?.[0]?.message).toMatch(/Only administrators/i);

    const resCreateBuyer = await request(app).post('/graphql').set(authHeader('admin')).send({ query: createBuyerMutation }).expect(200);
    expect(resCreateBuyer.body.data.createBuyerAccount.organizationName).toBe('JSW Energy Limited');

    // 7. Clear Query Cache
    const clearCacheMutation = `
      mutation {
        clearQueryCache
      }
    `;
    const resClearCache = await request(app).post('/graphql').set(authHeader('admin')).send({ query: clearCacheMutation }).expect(200);
    expect(resClearCache.body.data.clearQueryCache).toBe(true);

    // 8. Purge Logs (admin-only)
    const purgeLogsMutation = `
      mutation {
        purgeLogs(maxAgeDays: 14) {
          success
        }
      }
    `;
    const resPurgeLogs = await request(app).post('/graphql').set(authHeader('admin')).send({ query: purgeLogsMutation }).expect(200);
    expect(resPurgeLogs.body.data.purgeLogs.success).toBe(true);
  });

  test('mutations reject unauthenticated requests, and admin-only mutations reject non-admin roles', async () => {
    const createRFQMutation = `
      mutation {
        createRFQ(input: { title: "Unauthenticated RFQ", category: "X", budget: 1 }) {
          id
        }
      }
    `;
    const resUnauth = await request(app).post('/graphql').send({ query: createRFQMutation }).expect(200);
    expect(resUnauth.body.errors).toBeDefined();
    expect(resUnauth.body.data.createRFQ).toBeNull();

    const purgeLogsMutation = `
      mutation {
        purgeLogs(maxAgeDays: 14) {
          success
        }
      }
    `;
    const resNonAdmin = await request(app).post('/graphql').set(authHeader('buyer')).send({ query: purgeLogsMutation }).expect(200);
    expect(resNonAdmin.body.errors).toBeDefined();
    expect(resNonAdmin.body.data.purgeLogs).toBeNull();
  });

  test('GET /graphql supports query execution and rejects malformed variables', async () => {
    const query = 'query { systemConfig { aiModel } }';
    const res = await request(app)
      .get(`/graphql?query=${encodeURIComponent(query)}&variables=${encodeURIComponent('{}')}`)
      .set(authHeader('admin'))
      .expect(200);

    expect(res.body.data.systemConfig).toBeDefined();

    // Invalid JSON string in variables
    const resInvalidJson = await request(app)
      .get(`/graphql?query=${encodeURIComponent(query)}&variables=INVALID_JSON`)
      .set(authHeader('admin'))
      .expect(400);
    expect(resInvalidJson.body.errors[0].message).toMatch(/valid JSON object/i);
  });

  test('GraphQL request complexity, batch count, and body size are bounded', async () => {
    const tooManyFields = `query { ${Array.from({ length: 51 }, (_, index) => `field${index}: systemConfig { aiModel }`).join(' ')} }`;
    const complexQuery = await request(app)
      .post('/graphql')
      .send({ query: tooManyFields })
      .expect(413);
    expect(complexQuery.body.errors[0].message).toMatch(/complexity limit/i);

    const oversizedBatch = Array.from({ length: 6 }, () => ({ query: 'query { systemConfig { aiModel } }' }));
    const batchResponse = await request(app).post('/graphql').send(oversizedBatch).expect(413);
    expect(batchResponse.body.errors[0].message).toMatch(/at most 5 operations/i);

    const malformedVariables = await request(app)
      .post('/graphql')
      .send({ query: 'query { systemConfig { aiModel } }', variables: 'not-json' })
      .expect(400);
    expect(malformedVariables.body.errors[0].message).toMatch(/valid JSON object/i);

    const nonObjectVariables = await request(app)
      .post('/graphql')
      .send({ query: 'query { __typename }', variables: 12 })
      .expect(400);
    expect(nonObjectVariables.body.errors[0].message).toMatch(/valid JSON object/i);

    const oversizedBody = JSON.stringify({ query: 'x'.repeat(1024 * 1024 + 1) });
    await request(app)
      .post('/graphql')
      .set('Content-Type', 'application/json')
      .send(oversizedBody)
      .expect(413);

    const oversizedQueryText = await request(app)
      .post('/graphql')
      .send({ query: ' '.repeat(20001) })
      .expect(413);
    expect(oversizedQueryText.body.errors[0].message).toMatch(/complexity limit/i);

    const deepQuery = `query { ${'a { '.repeat(11)}__typename${' }'.repeat(11)} }`;
    const deepResponse = await request(app).post('/graphql').send({ query: deepQuery }).expect(413);
    expect(deepResponse.body.errors[0].message).toMatch(/complexity limit/i);

    const batchWithInvalidVariables = await request(app)
      .post('/graphql')
      .send([{ query: 'query { __typename }', variables: 'not-json' }])
      .expect(400);
    expect(batchWithInvalidVariables.body.errors[0].message).toMatch(/valid JSON object/i);

    const batchWithInvalidOperation = await request(app).post('/graphql').send([null]).expect(400);
    expect(batchWithInvalidOperation.body.errors[0].message).toMatch(/include a query string/i);

    const batchWithComplexOperation = await request(app)
      .post('/graphql')
      .send([{ query: tooManyFields }])
      .expect(413);
    expect(batchWithComplexOperation.body.errors[0].message).toMatch(/complexity limit/i);
  });

  test('GraphQL execution warnings log query metadata without the source text', async () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    const source = 'query { unknownGraphField } # PRIVATE_QUERY_MARKER';
    await request(app).post('/graphql').send({ query: source }).expect(200);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('GraphQL Execution had'),
      expect.objectContaining({ queryLength: source.length }),
      'GRAPHQL_API'
    );
    expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('PRIVATE_QUERY_MARKER');
    warnSpy.mockRestore();
  });

  test('POST /graphql returns 400 when query string is missing', async () => {
    const res = await request(app).post('/graphql').send({}).expect(400);
    expect(res.body.errors[0].message).toMatch(/Must provide query string/i);
  });

  test('POST /graphql returns GraphQL execution errors on invalid syntax', async () => {
    const res = await request(app)
      .post('/graphql')
      .send({ query: 'query { nonExistentField }' })
      .expect(200);

    expect(res.body.errors).toBeDefined();
    expect(res.body.errors.length).toBeGreaterThan(0);
  });

  test('filters queries with parameters: category, sourcingMode, status, search, limit, offset', async () => {
    const query = `
      query {
        rfqsFiltered: rfqs(category: "Raw", sourcingMode: "mode_1", status: "In Evaluation", limit: 2, offset: 0) {
          id
        }
        vendorsFiltered: vendors(majorCategory: "Engineering", search: "Steel", limit: 2, offset: 0) {
          id
        }
        catalogueFiltered: catalogue(search: "Valve") {
          id
        }
        evaluationsFiltered: evaluations(vendorName: "Steel") {
          id
        }
        emptyRfq: rfq {
          id
        }
        emptyVendor: vendor {
          id
        }
      }
    `;
    const res = await request(app).post('/graphql').set(authHeader('buyer')).send({ query }).expect(200);
    expect(res.body.data.rfqsFiltered).toBeDefined();
    expect(res.body.data.vendorsFiltered).toBeDefined();
    expect(res.body.data.catalogueFiltered).toBeDefined();
    expect(res.body.data.evaluationsFiltered).toBeDefined();
    expect(res.body.data.emptyRfq).toBeNull();
    expect(res.body.data.emptyVendor).toBeNull();
  });

  test('POST /graphql queries and mutations for AES cryptography', async () => {
    const statusQuery = `
      query {
        cryptoStatus {
          status
          algorithm
          keyLengthBits
          roundtripVerified
          tamperDetectionVerified
        }
      }
    `;
    const statusRes = await request(app).post('/graphql').set(authHeader('admin')).send({ query: statusQuery }).expect(200);
    expect(statusRes.body.data.cryptoStatus.status).toBe('HEALTHY');
    expect(statusRes.body.data.cryptoStatus.algorithm).toBe('aes-256-gcm');

    const encMutation = `
      mutation Encrypt($input: EncryptDataInput!) {
        encryptData(input: $input) {
          ciphertext
          iv
          authTag
          salt
          algorithm
          encoded
        }
      }
    `;

    const encRes = await request(app)
      .post('/graphql')
      .set(authHeader('buyer'))
      .send({
        query: encMutation,
        variables: { input: { plaintext: 'Confidential ERP Quote' } },
      })
      .expect(200);

    expect(encRes.body.data.encryptData.ciphertext).toBeDefined();
    expect(encRes.body.data.encryptData.encoded).toMatch(/^enc:v1:aes-256-gcm:/);

    const decQuery = `
      query Decrypt($input: DecryptDataInput!) {
        decryptData(input: $input) {
          plaintext
        }
      }
    `;
    const decRes = await request(app)
      .post('/graphql')
      .set(authHeader('admin'))
      .send({
        query: decQuery,
        variables: { input: { token: encRes.body.data.encryptData.encoded } },
      })
      .expect(200);

    expect(decRes.body.data.decryptData.plaintext).toBe('Confidential ERP Quote');

    const deniedDecrypt = await request(app)
      .post('/graphql')
      .set(authHeader('buyer'))
      .send({
        query: decQuery,
        variables: { input: { token: encRes.body.data.encryptData.encoded } },
      })
      .expect(200);
    expect(deniedDecrypt.body.errors[0].message).toContain('permission');

    // Decrypt with structured input
    const decStructRes = await request(app)
      .post('/graphql')
      .set(authHeader('admin'))
      .send({
        query: decQuery,
        variables: {
          input: {
            ciphertext: encRes.body.data.encryptData.ciphertext,
            iv: encRes.body.data.encryptData.iv,
            authTag: encRes.body.data.encryptData.authTag,
            salt: encRes.body.data.encryptData.salt,
          },
        },
      })
      .expect(200);

    expect(decStructRes.body.data.decryptData.plaintext).toBe('Confidential ERP Quote');

  });

  test('POST /graphql supports batched queries array and handles empty batch validation', async () => {
    // 1. Valid batched queries
    const batchOperations = [
      { query: 'query { systemConfig { aiModel } }', variables: '{}' },
      { query: 'query { dbHealth { isConfigured provider } }' },
      { query: 'query { optimizationMetrics { cache { hits misses } } }' },
    ];

    const res = await request(app)
      .post('/graphql')
      .set(authHeader('admin'))
      .send(batchOperations)
      .expect(200);

    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(3);
    expect(res.body[0].data.systemConfig).toBeDefined();
    expect(res.body[1].data.dbHealth).toBeDefined();
    expect(res.body[2].data.optimizationMetrics).toBeDefined();

    // 2. Empty batch returns 400
    const emptyRes = await request(app)
      .post('/graphql')
      .send([])
      .expect(400);

    expect(emptyRes.body.errors[0].message).toMatch(/Batched query array must not be empty/i);

    const batchWithExecutionError = await request(app)
      .post('/graphql')
      .send([{ query: 'query { unknownBatchField }' }])
      .expect(200);
    expect(batchWithExecutionError[0]?.errors || batchWithExecutionError.body[0].errors).toBeDefined();
  });

  test('POST /graphql executes composite multi-entity query in a single roundtrip', async () => {
    const compositeQuery = `
      query CompositeDashboard {
        rfqs(limit: 5) { id rfqNumber title }
        buyerAccounts(limit: 3) { id organizationName }
        systemConfig { aiModel }
        optimizationMetrics {
          cache { activeEntries cacheHitRatio }
          auditing { totalQueriesExecuted }
        }
      }
    `;

    const res = await request(app)
      .post('/graphql')
      .set(authHeader('category_manager'))
      .send({ query: compositeQuery })
      .expect(200);

    expect(res.body.data).toBeDefined();
    expect(res.body.data.rfqs).toBeDefined();
    expect(res.body.data.buyerAccounts).toBeDefined();
    expect(res.body.data.systemConfig).toBeDefined();
    expect(res.body.data.optimizationMetrics).toBeDefined();
  });

  test('handleGraphQL controller catches unhandled errors via next', async () => {
    const req = {
      method: 'POST',
      get body() {
        throw new Error('Malformed Request Stream');
      },
    };
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();

    await handleGraphQL(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.any(Error));
  });
});

