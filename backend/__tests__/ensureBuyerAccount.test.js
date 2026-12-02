// A buyer inserted straight into the identity `user` table (bulk import) can
// sign in but has no buyer_accounts row. Their RFQs used to be saved with no
// buyerAccountId, so GET /api/rfqs always came back empty for them.
const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const storeService = require('../src/services/storeService');
const domainQueries = require('../src/db/domainQueries');
const buyerProfileQueries = require('../src/db/buyerProfileQueries');
const pool = require('../src/db/pool');
const { logger } = require('../src/services/loggerService');

const A_FUTURE_DATE = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

function headerFor(user) {
  return { Authorization: `Bearer ${authService.generateSessionToken(user)}` };
}

describe('storeService.ensureBuyerAccountForUser', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('returns null for a missing user, a non-buyer, or a buyer without an email', async () => {
    expect(await storeService.ensureBuyerAccountForUser(null)).toBeNull();
    expect(await storeService.ensureBuyerAccountForUser({ role: 'admin', email: 'a@ex.com', sub: 'x' })).toBeNull();
    expect(await storeService.ensureBuyerAccountForUser({ role: 'buyer', sub: 'x' })).toBeNull();
  });

  test('returns null when the buyer has no id to key the account on', async () => {
    expect(await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'no-id@ex.com' })).toBeNull();
  });

  test('returns the existing account without creating another', async () => {
    const existing = storeService.addBuyerAccount({ organizationName: 'Has Account', corporateEmail: 'has-account@ex.com' });
    const spy = jest.spyOn(storeService, 'addBuyerAccount');
    const got = await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'HAS-ACCOUNT@ex.com', sub: 'u-has' });
    expect(got.id).toBe(existing.id);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('creates a free_trial account keyed on the user uuid, then reuses it', async () => {
    const user = { role: 'buyer', email: 'Imported@Ex.com', sub: 'u-imported-1', name: 'Imp', orgName: 'Imp Org', orgId: 'org-1' };
    const created = await storeService.ensureBuyerAccountForUser(user);
    expect(created).toMatchObject({
      id: 'u-imported-1',
      corporateEmail: 'imported@ex.com',
      organizationName: 'Imp Org',
      contactPerson: 'Imp',
      organizationId: 'org-1',
      subscriptionPlan: 'free_trial',
      remainingFreeRFQs: 5,
    });
    const again = await storeService.ensureBuyerAccountForUser(user);
    expect(again.id).toBe('u-imported-1');
    expect(storeService.getBuyerAccounts().filter((a) => a.id === 'u-imported-1')).toHaveLength(1);
  });

  test('falls back to email/blank names and user.id when optional claims are absent', async () => {
    const created = await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'bare@ex.com', id: 'u-bare' });
    expect(created).toMatchObject({ id: 'u-bare', organizationName: 'bare@ex.com', contactPerson: '', organizationId: null });
  });

  test('configured storage creates a first-login account durably before caching it', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getBuyerAccountByEmailFromDB').mockResolvedValue(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([]);
    const byId = jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValue(null);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({ found: false, profile: null });
    const upsert = jest.spyOn(domainQueries, 'upsertBuyerAccountInDB').mockImplementation(async (account) => account);

    const account = await storeService.ensureBuyerAccountForUser({
      id: 'u-durable-first-login',
      email: 'durable-first-login@ex.com',
      role: 'buyer',
      name: 'Durable Buyer',
    });

    expect(byId).toHaveBeenCalledWith('u-durable-first-login', { fresh: true });
    expect(upsert).toHaveBeenCalledWith(expect.objectContaining({ id: 'u-durable-first-login' }));
    expect(storeService.buyerAccounts).toContain(account);
  });

  test('does not cache a first-login buyer account when configured persistence fails', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getBuyerAccountByEmailFromDB').mockResolvedValue(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValue(null);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({ found: false, profile: null });
    jest.spyOn(domainQueries, 'upsertBuyerAccountInDB').mockRejectedValue(new Error('D1 unavailable'));

    await expect(storeService.ensureBuyerAccountForUser({
      id: 'u-durable-failure',
      email: 'durable-failure@ex.com',
      role: 'buyer',
    })).rejects.toMatchObject({ statusCode: 503, code: 'PERSISTENCE_UNAVAILABLE' });
    expect(storeService.buyerAccounts).toHaveLength(0);
  });

  test('reuses an in-memory account with the same id when the email lookup misses (persist still in flight)', async () => {
    const cached = { id: 'u-inflight', corporateEmail: 'other@ex.com' };
    storeService.buyerAccounts.unshift(cached);
    const spy = jest.spyOn(storeService, 'addBuyerAccount');
    const got = await storeService.ensureBuyerAccountForUser({ role: 'buyer', email: 'inflight@ex.com', sub: 'u-inflight' });
    expect(got).toBe(cached);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  test('enriches an existing account from DB profile when statutory details are missing', async () => {
    const buyerProfileQueries = require('../src/db/buyerProfileQueries');
    const existing = storeService.addBuyerAccount({
      organizationName: 'Basic Account',
      corporateEmail: 'enrich-me@ex.com',
    });

    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
      found: true,
      profile: {
        companyName: 'Enriched Entity Ltd',
        gstNumber: '27AABCE1234F1Z5',
        panNumber: 'AABCE1234F',
        contactPhone: '+919999988888',
        city: 'Pune',
      },
    });

    const got = await storeService.ensureBuyerAccountForUser({
      role: 'buyer',
      email: 'enrich-me@ex.com',
      sub: existing.id,
    });

    expect(got.organizationName).toBe('Enriched Entity Ltd');
    expect(got.gstin).toBe('27AABCE1234F1Z5');
    expect(got.city).toBe('Pune');
  });

  test('refreshes an existing durable account by id and skips complete profiles', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    const existing = {
      id: 'db-buyer-profile',
      organizationName: 'Basic Durable Account',
      corporateEmail: 'db-profile@ex.com',
    };
    const enriched = {
      ...existing,
      gstin: '27AABCE1234F1Z5',
      mobileNumber: '+919999988888',
      city: 'Pune',
    };
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB')
      .mockResolvedValueOnce(existing)
      .mockResolvedValueOnce(enriched);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
      found: true,
      profile: { gstNumber: enriched.gstin, contactPhone: enriched.mobileNumber, city: enriched.city },
    });
    const update = jest.spyOn(storeService, 'updateBuyerAccountDurably').mockResolvedValue(enriched);

    const first = await storeService.ensureBuyerAccountForUser({
      role: 'buyer', email: existing.corporateEmail, sub: existing.id,
    });
    expect(first).toMatchObject({ id: existing.id, gstin: enriched.gstin });
    expect(update).toHaveBeenCalledTimes(1);

    const second = await storeService.ensureBuyerAccountForUser({
      role: 'buyer', email: existing.corporateEmail, sub: existing.id,
    });
    expect(second).toMatchObject({ id: existing.id, city: 'Pune' });
    expect(update).toHaveBeenCalledTimes(1);
  });

  test('fails when profile enrichment cannot update the durable buyer account', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(null);
    const existing = { id: 'db-buyer-no-update', corporateEmail: 'no-update@ex.com' };
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValue(existing);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
      found: true,
      profile: { gstNumber: '27AABCE1234F1Z5' },
    });
    jest.spyOn(storeService, 'updateBuyerAccountDurably').mockResolvedValue(null);

    await expect(storeService.ensureBuyerAccountForUser({
      role: 'buyer', email: existing.corporateEmail, sub: existing.id,
    })).rejects.toThrow('Buyer profile enrichment did not find a durable account row.');
  });

  test('logs profile lookup errors and returns the existing account unchanged', async () => {
    const buyerProfileQueries = require('../src/db/buyerProfileQueries');
    const existing = storeService.addBuyerAccount({
      organizationName: 'Existing Account',
      corporateEmail: 'profile-error@ex.com',
    });
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockRejectedValue(new Error('profile database unavailable'));
    const warnSpy = jest.spyOn(logger, 'warn');

    const result = await storeService.ensureBuyerAccountForUser({
      role: 'buyer',
      email: 'profile-error@ex.com',
      sub: existing.id,
    });

    expect(result).toEqual(existing);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Buyer profile lookup failed'),
      expect.objectContaining({ operation: 'ensure-buyer-account-profile-enrichment', userId: existing.id }),
      'STORE_SERVICE'
    );
  });

  test('skips updateBuyerAccountDurably when profile adds no new non-empty fields', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const existing = {
      id: 'db-buyer-noop',
      organizationName: 'Veera solutions pvt ltd',
      corporateEmail: 'noop@ex.com',
      gstin: '',
      mobileNumber: '',
      city: '',
    };
    jest.spyOn(storeService, 'getBuyerAccountByEmail').mockResolvedValue(existing);
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValue(existing);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({
      found: true,
      profile: {
        companyName: 'Veera solutions pvt ltd',
        contactEmail: 'noop@ex.com',
        gstNumber: '',
        contactPhone: '',
        city: '',
      },
    });
    const updateSpy = jest.spyOn(storeService, 'updateBuyerAccountDurably');

    const result = await storeService.ensureBuyerAccountForUser({
      role: 'buyer',
      email: 'noop@ex.com',
      sub: existing.id,
    });

    expect(result).toEqual(existing);
    expect(updateSpy).not.toHaveBeenCalled();
  });
});

describe('an imported buyer (no buyer_accounts row) can see the RFQ they create', () => {
  const user = { id: 'u-imported-rfq', email: 'imported-rfq@ex.com', name: 'Imported', role: 'buyer', orgId: 'o', orgName: 'Imported Org' };

  test('POST then GET /api/rfqs returns the new RFQ', async () => {
    expect(await storeService.getBuyerAccountByEmail(user.email)).toBeNull();

    const created = await request(app).post('/api/rfqs').set(headerFor(user)).send({
      title: 'Imported Buyer RFQ',
      category: 'Engineering Spares - Mechanical',
      budget: 5000,
      targetDeliveryDate: A_FUTURE_DATE,
      deadline: A_FUTURE_DATE,
      sourcingMode: 'mode_0',
      deliveryLocation: 'Plant A',
      deliveryPincode: '400001',
      extractedEntities: [
        {
          itemName: 'Centrifugal pump bearing',
          technicalSpecs: 'Deep groove ball bearing, 6205 2RS',
          quantity: 2,
          unit: 'Nos',
          majorCategory: 'Engineering Spares - Mechanical',
          minorCategory: 'Bearings & Accessories',
        },
      ],
    });
    expect(created.statusCode).toBe(201);
    expect(created.body.data.buyerAccountId).toBe('u-imported-rfq');

    const list = await request(app).get('/api/rfqs').set(headerFor(user));
    expect(list.statusCode).toBe(200);
    expect(list.body.data.map((r) => r.id)).toContain(created.body.data.id);
  });

  test('GET /api/bootstrap also provisions the account', async () => {
    const other = { ...user, id: 'u-imported-boot', email: 'imported-boot@ex.com' };
    const res = await request(app).get('/api/bootstrap').set(headerFor(other));
    expect(res.statusCode).toBe(200);
    expect((await storeService.getBuyerAccountByEmail(other.email)).id).toBe('u-imported-boot');
  });
});

describe('updateBuyerAccountDurably PK preservation & ensureBuyerAccountForUser enrichment', () => {
  const domainQueries = require('../src/db/domainQueries');
  const pool = require('../src/db/pool');
  const buyerProfileQueries = require('../src/db/buyerProfileQueries');

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('preserves canonical PK id in memory mode and records mismatched requested id as userId', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    const created = await storeService.addBuyerAccountDurably({
      id: 'buyer-acc-legacy-mem-1',
      organizationName: 'Legacy Mem Corp',
      corporateEmail: 'legacy-mem@example.com',
    });

    const updated = await storeService.updateBuyerAccountDurably('legacy-mem@example.com', {
      id: 'u-auth-mem-1',
      gstin: '27AAACK3921P1Z9',
      street: '302 Sharada, AECS Layout',
    });

    expect(updated.id).toBe(created.id);
    expect(updated.userId).toBe('u-auth-mem-1');
    expect(updated.gstin).toBe('27AAACK3921P1Z9');
  });

  test('preserves SQL snapshot PK id in DB mode and falls back to email snapshot when ID misses', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const snapshot = {
      id: 'buyer-acc-db-1',
      account: {
        id: 'buyer-acc-db-1',
        organizationName: 'DB Corp',
        corporateEmail: 'db-buyer@example.com',
      },
      rawJson: '{}',
    };
    jest.spyOn(domainQueries, 'getBuyerAccountSnapshotByIdFromDB').mockResolvedValueOnce(null);
    const byEmailSpy = jest.spyOn(domainQueries, 'getBuyerAccountSnapshotByEmailFromDB').mockResolvedValueOnce(snapshot);
    const casSpy = jest.spyOn(domainQueries, 'updateBuyerAccountIfUnchangedInDB').mockImplementationOnce(async (_snap, nextAcc) => nextAcc);

    const saved = await storeService.updateBuyerAccountDurably('u-mismatch-1', {
      id: 'u-mismatch-1',
      corporateEmail: 'db-buyer@example.com',
      gstin: '27AAACK3921P1Z9',
      street: '302 Sharada, AECS Layout',
      pincode: '560037',
    });

    expect(byEmailSpy).toHaveBeenCalledWith('db-buyer@example.com');
    expect(casSpy).toHaveBeenCalledWith(snapshot, expect.objectContaining({
      id: 'buyer-acc-db-1',
      userId: 'u-mismatch-1',
      gstin: '27AAACK3921P1Z9',
      street: '302 Sharada, AECS Layout',
      pincode: '560037',
    }));
    expect(saved.id).toBe('buyer-acc-db-1');
    expect(saved.userId).toBe('u-mismatch-1');
  });

  test('ensureBuyerAccountForUser enriches an existing mirror missing pan, pincode, or organizationId from canonical profile', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    await storeService.addBuyerAccountDurably({
      id: 'u-enrich-1',
      organizationName: 'Enrich Corp',
      corporateEmail: 'enrich-pan@example.com',
      gstin: '27AAACK3921P1Z9',
      street: '302 Sharada',
      city: 'Bengaluru',
      state: 'Karnataka',
    });
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValueOnce({
      found: true,
      profile: {
        organizationId: 'org-enrich-1',
        companyName: 'Enrich Corp',
        gstNumber: '27AAACK3921P1Z9',
        panNumber: 'AAACK3921P',
        street: '302 Sharada',
        city: 'Bengaluru',
        state: 'Karnataka',
        pincode: '560037',
        contactPhone: '+919381877013',
      },
    });

    const enriched = await storeService.ensureBuyerAccountForUser({
      id: 'u-enrich-1',
      email: 'enrich-pan@example.com',
      role: 'buyer',
      orgName: 'Enrich Corp',
    });

    expect(enriched.organizationId).toBe('org-enrich-1');
    expect(enriched.pan).toBe('AAACK3921P');
    expect(enriched.pincode).toBe('560037');
  });

  test('isolates buyer accounts and RFQs when two accounts share an email with different mobile numbers', async () => {
    const userA = {
      id: 'u-shared-a',
      email: 'shared-buyer@example.com',
      phone: '9381877013',
      orgId: 'org-shared-a',
      orgName: 'Org A',
      role: 'buyer',
    };
    const userB = {
      id: 'u-shared-b',
      email: 'shared-buyer@example.com',
      phone: '9966766905',
      orgId: 'org-shared-b',
      orgName: 'Org B',
      role: 'buyer',
    };

    const accA = await storeService.ensureBuyerAccountForUser(userA);
    const accB = await storeService.ensureBuyerAccountForUser(userB);

    expect(accA.id).toBe('u-shared-a');
    expect(accB.id).toBe('u-shared-b');
    expect(accA.id).not.toBe(accB.id);

    const createA = await request(app)
      .post('/api/rfqs')
      .set(headerFor(userA))
      .send({
        title: 'Account A Pump RFQ',
        category: 'Engineering Spares - Mechanical',
        targetDeliveryDate: A_FUTURE_DATE,
        sourcingMode: 'mode_1',
        deliveryLocation: 'Pune Plant',
        deliveryPincode: '411001',
        extractedEntities: [
          { itemName: 'Pump A', quantity: 2, unit: 'Nos', technicalSpecs: 'SS316', majorCategory: 'Engineering Spares - Mechanical', minorCategory: 'Pumps & Accessories' },
        ],
      });
    expect(createA.statusCode).toBe(201);

    const listB = await request(app).get('/api/rfqs').set(headerFor(userB));
    expect(listB.statusCode).toBe(200);
    expect(listB.body.data.map((r) => r.title)).not.toContain('Account A Pump RFQ');

    // Also verify isolation when the session uses `mobile` (JWT shape) and the legacy account lacks `organizationId`
    storeService.buyerAccounts.unshift({
      id: 'c30347d4-ee9c-4025-a309-b9bee8978a1a',
      corporateEmail: 'navin.procucev@gmail.com',
      organizationName: 'procucev',
      mobileNumber: '+919157154504',
    });
    const newSessionUser = {
      id: 'a100551b-20ac-4caa-823e-b0a8b426e40d',
      email: 'navin.procucev@gmail.com',
      mobile: '+919381877013',
      name: 'refhvdj',
      orgId: 'ffdf2b20-306a-43a8-82de-2931d3dc4311',
      orgName: 'ewjd',
      role: 'buyer',
    };
    const newAcc = await storeService.ensureBuyerAccountForUser(newSessionUser);
    expect(newAcc.id).toBe('a100551b-20ac-4caa-823e-b0a8b426e40d');
    expect(newAcc.mobileNumber).toBe('+919381877013');
    expect(newAcc.organizationName).toBe('ewjd');

    // Notifications and buyer-uploaded vendors of the old account must not leak to the new account
    storeService.notifications.push({
      id: 'notif-old-navin-1',
      recipientId: 'c30347d4-ee9c-4025-a309-b9bee8978a1a',
      recipientEmail: 'navin.procucev@gmail.com',
      title: 'Old account notification',
      message: 'Should not appear in new account',
      createdAt: new Date().toISOString(),
    });
    storeService.vendors.push({
      id: 'vendor-old-navin-1',
      companyName: 'ur3ewfrdh',
      vendorName: 'ur3ewfrdh',
      email: 'gotaja66@example.com',
      buyerId: 'c30347d4-ee9c-4025-a309-b9bee8978a1a',
      buyerAccountId: 'c30347d4-ee9c-4025-a309-b9bee8978a1a',
      buyerEmail: 'navin.procucev@gmail.com',
      source: 'buyer_upload',
      status: 'inactive',
    });

    const notifRes = await request(app).get('/api/notifications').set(headerFor(newSessionUser));
    expect(notifRes.statusCode).toBe(200);
    expect((notifRes.body.data || []).map((n) => n.id)).not.toContain('notif-old-navin-1');

    const vendorRes = await request(app).get('/api/vendors?scope=buyer').set(headerFor(newSessionUser));
    expect(vendorRes.statusCode).toBe(200);
    expect((vendorRes.body.data || []).map((v) => v.id)).not.toContain('vendor-old-navin-1');

    // Also cover storeService.getBuyerAccountByEmail({ fresh: true, user }) with storage enabled
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const byIdSpy = jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValueOnce({ id: 'u-by-id', corporateEmail: 'a@b.com' });
    const foundById = await storeService.getBuyerAccountByEmail('a@b.com', { fresh: true, user: { id: 'u-by-id' } });
    expect(foundById.id).toBe('u-by-id');
    expect(byIdSpy).toHaveBeenCalledWith('u-by-id', { fresh: true });

    byIdSpy.mockResolvedValueOnce(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValueOnce([
      { id: 'c30347d4-ee9c-4025-a309-b9bee8978a1a', corporateEmail: 'a@b.com', organizationId: 'other-org', mobileNumber: '+911111111111' },
      { id: 'u-matched-org', corporateEmail: 'a@b.com', organizationId: 'target-org', mobileNumber: '+912222222222' },
    ]);
    const foundByOrg = await storeService.getBuyerAccountByEmail('a@b.com', { fresh: true, user: { id: 'u-miss', orgId: 'target-org', phone: '9999999999' } });
    expect(foundByOrg.id).toBe('u-matched-org');

    byIdSpy.mockResolvedValueOnce(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValueOnce([
      { id: 'legacy-1', corporateEmail: 'a@b.com', organizationId: null, mobileNumber: null },
    ]);
    const foundLegacy = await storeService.getBuyerAccountByEmail('a@b.com', { user: { id: 'u-miss', orgId: 'target-org' } });
    expect(foundLegacy.id).toBe('legacy-1');
  });

  test('vendorController ownership filter ignores null/foreign accounts and explicit foreign buyerId', async () => {
    const user = {
      id: 'a100551b-20ac-4caa-823e-b0a8b426e40d',
      email: 'navin.procucev@gmail.com',
      mobile: '+919381877013',
      orgId: 'ffdf2b20-306a-43a8-82de-2931d3dc4311',
      orgName: 'ewjd',
      role: 'buyer',
    };
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([
      null,
      { id: 'other-org-acc', organizationId: 'different-org', mobileNumber: '+919381877013' },
      { id: 'other-phone-acc', organizationId: 'ffdf2b20-306a-43a8-82de-2931d3dc4311', mobileNumber: '+919157154504' },
      { id: 'a100551b-20ac-4caa-823e-b0a8b426e40d', organizationId: 'ffdf2b20-306a-43a8-82de-2931d3dc4311', mobileNumber: '+919381877013' },
    ]);
    storeService.vendors.push({
      id: 'vendor-foreign-explicit-id',
      companyName: 'Foreign Explicit',
      buyerId: 'someone-else-id',
      buyerEmail: 'navin.procucev@gmail.com',
      source: 'buyer_upload',
    });
    const res = await request(app).get('/api/vendors?scope=buyer').set(headerFor(user));
    expect(res.statusCode).toBe(200);
    expect((res.body.data || []).map((v) => v.id)).not.toContain('vendor-foreign-explicit-id');
  });

  test('ensureBuyerAccountForUser retries with nullableEmailColumn when DB has legacy unique corporate_email constraint', async () => {
    storeService.buyerAccounts = [];
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValue(null);
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getBuyerAccountByEmailFromDB').mockResolvedValue(null);
    jest.spyOn(buyerProfileQueries, 'findProfileByIdentifier').mockResolvedValue({ found: false, profile: null });
    const upsertSpy = jest.spyOn(domainQueries, 'upsertBuyerAccountInDB')
      .mockRejectedValueOnce(Object.assign(new Error('UNIQUE constraint failed: buyer_accounts.corporate_email'), { code: '23505' }))
      .mockImplementationOnce(async (account) => account);

    const acc = await storeService.ensureBuyerAccountForUser({
      id: 'a100551b-20ac-4caa-823e-b0a8b426e40d',
      email: 'navin.procucev@gmail.com',
      mobile: '+919381877013',
      orgId: 'ffdf2b20-306a-43a8-82de-2931d3dc4311',
      orgName: 'ewjd',
      role: 'buyer',
    });

    expect(acc.id).toBe('a100551b-20ac-4caa-823e-b0a8b426e40d');
    expect(acc.corporateEmail).toBe('navin.procucev@gmail.com');
    expect(upsertSpy).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ id: 'a100551b-20ac-4caa-823e-b0a8b426e40d', corporateEmail: null })
    );
  });
});
