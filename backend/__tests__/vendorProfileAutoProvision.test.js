const request = require('supertest');
const app = require('../src/app');
const storeService = require('../src/services/storeService');
const identityQueries = require('../src/db/identityQueries');
const domainQueries = require('../src/db/domainQueries');
const pool = require('../src/db/pool');
const vendorController = require('../src/controllers/vendorController');
const authService = require('../src/services/authService');
const { authHeader, TEST_USERS } = require('./testHelpers');

// Vendors migrated straight into the identity `user` table (e.g. mumbai@japl.org)
// had no `vendors` row, so every vendor-scoped lookup resolved to null and their
// RFQ list came back empty. The profile is now created on first use.
describe('storeService.ensureVendorProfileForUser', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    storeService.vendors = storeService.vendors.filter((v) => !String(v.email || '').endsWith('@migrated.test'));
  });

  test('returns null for missing user, non-vendor role, or missing email', async () => {
    await expect(storeService.ensureVendorProfileForUser(null)).resolves.toBeNull();
    await expect(storeService.ensureVendorProfileForUser({ role: 'buyer', email: 'b@migrated.test' })).resolves.toBeNull();
    await expect(storeService.ensureVendorProfileForUser({ role: 'vendor' })).resolves.toBeNull();
  });

  test('returns an existing in-memory profile without creating one', async () => {
    storeService.vendors.unshift({ id: 'v-existing-mig', email: 'Existing@migrated.test', name: 'Existing' });
    const addSpy = jest.spyOn(storeService, 'addVendor');
    const vendor = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'Existing@migrated.test' });
    expect(vendor.id).toBe('v-existing-mig');
    expect(addSpy).not.toHaveBeenCalled();
  });

  test('returns a profile found only through the DB fallback', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({ id: 'v-db', email: 'db@migrated.test' });
    const addSpy = jest.spyOn(storeService, 'addVendorDurably');
    const vendor = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'db@migrated.test' });
    expect(vendor.id).toBe('v-db');
    expect(addSpy).not.toHaveBeenCalled();
  });

  test('creates a category-less profile from the identity record', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValueOnce({
      name: 'Mumbai Contact',
      orgName: 'JAPL Mumbai',
      mobile: '+919082848703',
    });
    const vendor = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'Mumbai@Migrated.test' });
    expect(vendor).toMatchObject({
      email: 'mumbai@migrated.test',
      name: 'JAPL Mumbai',
      contactPerson: 'Mumbai Contact',
      phone: '+919082848703',
      majorCategory: '',
      source: 'migrated_identity',
      subscriptionPlan: 'premium',
      freeQuotationCredits: 5,
      isCategoryAligned: false,
      onboardingEmailStatus: 'account_exists',
    });
    expect(storeService.getVendorById('mumbai@migrated.test', 'all').id).toBe(vendor.id);
  });

  test('falls back to token fields when the identity lookup fails', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockRejectedValueOnce(new Error('db down'));
    const vendor = await storeService.ensureVendorProfileForUser({
      role: 'vendor',
      email: 'token@migrated.test',
      name: 'Token Name',
      orgName: 'Token Org',
    });
    expect(vendor).toMatchObject({ name: 'Token Org', contactPerson: 'Token Name', phone: '' });
  });

  test('uses the contact name, then the email, when no organisation name exists', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
    const named = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'named@migrated.test', name: 'Only Name' });
    expect(named.name).toBe('Only Name');
    const bare = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'bare@migrated.test' });
    expect(bare).toMatchObject({ name: 'bare@migrated.test', contactPerson: '' });
  });

  test('concurrent calls share a single creation', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
    const addSpy = jest.spyOn(storeService, 'addVendorDurably');
    const user = { role: 'vendor', email: 'race@migrated.test' };
    const [a, b] = await Promise.all([
      storeService.ensureVendorProfileForUser(user),
      storeService.ensureVendorProfileForUser(user),
    ]);
    expect(a).toBe(b);
    expect(addSpy).toHaveBeenCalledTimes(1);
    expect(storeService._pendingVendorProfiles.size).toBe(0);
  });

  test('returns the winning row when another isolate created it first (409)', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'addVendorDurably').mockRejectedValueOnce(Object.assign(new Error('dup'), { statusCode: 409 }));
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue({ id: 'v-winner', email: 'conflict@migrated.test' });
    const vendor = await storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'conflict@migrated.test' });
    expect(vendor.id).toBe('v-winner');
  });

  test('returns null when the 409 winner cannot be re-read', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'addVendorDurably').mockRejectedValueOnce(Object.assign(new Error('dup'), { statusCode: 409 }));
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockResolvedValue(null);
    await expect(
      storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'gone@migrated.test' })
    ).resolves.toBeNull();
  });

  test('returns null when persisting fails for any other reason', async () => {
    jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValue(null);
    jest.spyOn(storeService, 'addVendorDurably').mockRejectedValueOnce(Object.assign(new Error('boom'), { statusCode: 503 }));
    await expect(
      storeService.ensureVendorProfileForUser({ role: 'vendor', email: 'fail@migrated.test' })
    ).resolves.toBeNull();
  });
});

describe('Vendor without a profile', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    storeService.vendors = storeService.vendors.filter((v) => !String(v.email || '').endsWith('@migrated.test'));
  });

  function mockRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  }

  test('GET /api/rfqs sees V0/V2/V3 RFQs instead of an empty list', async () => {
    const rfq = { id: 'rfq-mig-v2', rfqNumber: 'RFQ-MIG-V2', title: 'Pumps', category: 'Pumps', sourcingMode: 'mode_2', status: 'Open', quotes: [] };
    storeService.rfqs.unshift(rfq);
    try {
      const res = await request(app)
        .get('/api/rfqs')
        .set({ Authorization: `Bearer ${authService.generateSessionToken({ ...TEST_USERS.vendor, email: 'list@migrated.test' })}` });
      expect(res.statusCode).toBe(200);
      expect(res.body.data.map((r) => r.rfqNumber)).toContain('RFQ-MIG-V2');
      expect(storeService.getVendorById('list@migrated.test', 'all')).toBeTruthy();
    } finally {
      storeService.rfqs = storeService.rfqs.filter((r) => r.id !== rfq.id);
    }
  });

  test('rfq-credits returns the auto-created profile credits for a vendor', async () => {
    const res = mockRes();
    await vendorController.getVendorRfqCredits(
      { params: {}, user: { role: 'vendor', email: 'credits@migrated.test' } },
      res,
      jest.fn()
    );
    const created = storeService.getVendorById('credits@migrated.test', 'all');
    expect(created).toBeTruthy();
    expect(res.json).toHaveBeenCalledWith({ success: true, data: storeService.getVendorRfqCredits(created.id) });
  });

  test('rfq-credits does not auto-create a profile for non-vendor roles', async () => {
    const ensureSpy = jest.spyOn(storeService, 'ensureVendorProfileForUser');
    const res = mockRes();
    await vendorController.getVendorRfqCredits(
      { params: {}, user: { role: 'admin', email: 'admin@migrated.test' } },
      res,
      jest.fn()
    );
    expect(ensureSpy).not.toHaveBeenCalled();
    expect(res.json.mock.calls[0][0].data.vendorId).toBe('admin@migrated.test');
  });
});

describe('RFQ extend/delete role guards', () => {
  test.each([
    ['post', '/api/rfqs/any-rfq/extend'],
    ['delete', '/api/rfqs/any-rfq'],
  ])('%s %s rejects vendors with 403', async (method, path) => {
    const res = await request(app)[method](path)
      .set(authHeader('vendor'))
      .send({ hours: 24 });
    expect(res.statusCode).toBe(403);
  });
});

// A migrated vendor who signed in before being added has an auto-created,
// unowned profile; the next add (single or bulk) takes it over instead of 409ing.
describe('claiming an auto-created migrated profile', () => {
  const pool = require('../src/db/pool');

  function seedMigrated(email, extra = {}) {
    const vendor = {
      id: `v-mig-${email}`,
      email,
      name: email,
      source: 'migrated_identity',
      majorCategory: '',
      buyerId: null,
      buyerAccountId: null,
      freeQuotationCredits: 3,
      quotedRfqIds: ['rfq-a'],
      unlockedRfqIds: ['rfq-b'],
      rfqDownloadsUsed: 2,
      subscriptionPlan: 'select',
      onboardingEmailStatus: 'account_exists',
      ...extra,
    };
    storeService.vendors.unshift(vendor);
    return vendor;
  }

  function mockRes() {
    const res = {};
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    return res;
  }

  beforeEach(() => {
    jest.spyOn(storeService, 'updateVendorDurably').mockImplementation(async (id, updates) => {
      const existing = storeService.vendors.find((vendor) => vendor.id === id);
      if (!existing) return null;
      const saved = { ...existing, ...updates };
      const index = storeService.vendors.findIndex((vendor) => vendor.id === id);
      storeService.vendors[index] = saved;
      return saved;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    storeService.vendors = storeService.vendors.filter((v) => !String(v.email || '').endsWith('@migrated.test'));
  });

  test('returns null without an email or a matching profile', async () => {
    await expect(storeService.claimMigratedVendorProfile('', {})).resolves.toBeNull();
    await expect(storeService.claimMigratedVendorProfile('nobody@migrated.test', {})).resolves.toBeNull();
  });

  test('returns null for profiles that are not unowned migrated ones', async () => {
    seedMigrated('regular@migrated.test', { source: 'self_registration' });
    seedMigrated('owned@migrated.test', { buyerId: 'buyer-x' });
    seedMigrated('owned2@migrated.test', { buyerAccountId: 'buyer-y' });
    for (const email of ['regular@migrated.test', 'owned@migrated.test', 'owned2@migrated.test']) {
      // eslint-disable-next-line no-await-in-loop
      await expect(storeService.claimMigratedVendorProfile(email, { name: 'X' }, 'buyer-1')).resolves.toBeNull();
    }
  });

  test('returns null when the lookup matched a different email (corporateEmail)', async () => {
    jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValueOnce({
      id: 'v-corp', email: 'other@migrated.test', source: 'migrated_identity',
    });
    await expect(storeService.claimMigratedVendorProfile('corp@migrated.test', {})).resolves.toBeNull();
  });

  test('links the profile to the buyer and keeps the vendor usage', async () => {
    seedMigrated('claim@migrated.test');
    const claimed = await storeService.claimMigratedVendorProfile(
      'Claim@Migrated.test',
      {
        id: 'ignored', email: 'ignored@x.test', name: 'Claimed Co', majorCategory: 'Pumps',
        freeQuotationCredits: 99, quotedRfqIds: [], unlockedRfqIds: [], rfqDownloadsUsed: 0,
        subscriptionPlan: 'premium', onboardingEmailStatus: 'pending', createdAt: 'x', created_at: 'x',
      },
      'buyer-1',
      'buyer@procucev.com'
    );
    expect(claimed).toMatchObject({
      id: 'v-mig-claim@migrated.test',
      email: 'claim@migrated.test',
      name: 'Claimed Co',
      majorCategory: 'Pumps',
      buyerId: 'buyer-1',
      buyerAccountId: 'buyer-1',
      source: 'buyer_manual',
      isCategoryAligned: true,
      onboardingEmailStatus: 'account_exists',
      freeQuotationCredits: 3,
      quotedRfqIds: ['rfq-a'],
      unlockedRfqIds: ['rfq-b'],
      rfqDownloadsUsed: 2,
      subscriptionPlan: 'select',
    });
    expect(storeService.updateVendorDurably).toHaveBeenCalledWith(claimed.id, expect.objectContaining({ buyerId: 'buyer-1' }));
  });

  test('derives the source when none is given and keeps an explicit one', async () => {
    seedMigrated('network@migrated.test');
    seedMigrated('company@migrated.test');
    seedMigrated('explicit@migrated.test');
    seedMigrated('nodetails@migrated.test');
    const network = await storeService.claimMigratedVendorProfile('network@migrated.test', { isCategoryAligned: false });
    expect(network).toMatchObject({ source: 'procucev_network', buyerId: null, isCategoryAligned: false });
    const company = await storeService.claimMigratedVendorProfile('company@migrated.test', { addedByBuyerCompany: 'Acme' });
    expect(company.source).toBe('buyer_manual');
    const explicit = await storeService.claimMigratedVendorProfile('explicit@migrated.test', { source: 'excel' });
    expect(explicit.source).toBe('excel');
    const noDetails = await storeService.claimMigratedVendorProfile('nodetails@migrated.test');
    expect(noDetails.source).toBe('procucev_network');
  });

  test('createVendor takes over the migrated profile with 201', async () => {
    seedMigrated('add@migrated.test');
    const provisionSpy = jest.spyOn(storeService, 'provisionVendorOnboarding');
    const res = mockRes();
    await vendorController.createVendor(
      {
        body: { name: 'Added Co', email: 'add@migrated.test', majorCategory: 'Pumps' },
        query: { buyerId: 'buyer-2' },
        user: { role: 'admin', email: 'admin@procucev.com' },
      },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json.mock.calls[0][0].data).toMatchObject({ id: 'v-mig-add@migrated.test', buyerId: 'buyer-2', name: 'Added Co' });
    expect(provisionSpy).not.toHaveBeenCalled();
  });

  test('createVendor still returns 409 for a non-migrated duplicate', async () => {
    seedMigrated('dup@migrated.test', { source: 'self_registration' });
    const res = mockRes();
    await vendorController.createVendor(
      { body: { name: 'Dup', email: 'dup@migrated.test', majorCategory: 'Pumps' }, query: {}, user: { role: 'admin', email: 'admin@procucev.com' } },
      res,
      jest.fn()
    );
    expect(res.status).toHaveBeenCalledWith(409);
  });

  test('bulk import claims migrated duplicates from memory and from the DB', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'bulkInsertVendorsInDB').mockResolvedValue([]);
    jest.spyOn(identityQueries, 'findExistingUsernames').mockResolvedValue(new Set());
    jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue(null);
    const memVendor = seedMigrated('mem@migrated.test');
    const boomVendor = seedMigrated('boom@migrated.test');
    const dbVendor = { id: 'v-dbonly', email: 'dbonly@migrated.test', name: 'Db Only', source: 'migrated_identity' };
    const dbVendorsByEmail = new Map([
      [memVendor.email, memVendor],
      [boomVendor.email, boomVendor],
      [dbVendor.email, dbVendor],
    ]);
    const dbVendorsById = new Map([...dbVendorsByEmail.values()].map((vendor) => [vendor.id, vendor]));
    jest.spyOn(domainQueries, 'getVendorByEmailFromDB').mockImplementation(async (email) => dbVendorsByEmail.get(email) || null);
    jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockImplementation(async (id) => dbVendorsById.get(id) || null);
    const realClaim = storeService.claimMigratedVendorProfile.bind(storeService);
    jest.spyOn(storeService, 'claimMigratedVendorProfile').mockImplementation(async (email, ...rest) => {
      if (email === 'boom@migrated.test') throw new Error('claim failed');
      return realClaim(email, ...rest);
    });

    const row = (rowNumber, email) => ({
      rowNumber, email, name: `Row ${rowNumber}`, phone: '9000000000', majorCategory: 'Pumps', buyerId: 'buyer-3',
    });
    const { results, importedCount, duplicateCount } = await storeService.bulkAddVendors([
      row(2, 'mem@migrated.test'),
      row(3, 'dbonly@migrated.test'),
      row(4, 'boom@migrated.test'),
      row(5, 'fresh@migrated.test'),
    ]);

    const byRow = Object.fromEntries(results.map((r) => [r.rowNumber, r]));
    expect(byRow[2]).toMatchObject({ status: 'imported', onboardingEmailStatus: 'account_exists' });
    expect(byRow[2].vendor).toMatchObject({ id: 'v-mig-mem@migrated.test', buyerId: 'buyer-3', name: 'Row 2' });
    expect(byRow[2].reason).toBeUndefined();
    expect(byRow[3]).toMatchObject({ status: 'imported' });
    expect(byRow[3].vendor).toMatchObject({ id: 'v-dbonly', buyerId: 'buyer-3' });
    expect(byRow[4]).toMatchObject({ status: 'duplicate', reason: 'A vendor with this email already exists.' });
    expect(byRow[5]).toMatchObject({ status: 'duplicate' });
    expect(importedCount).toBe(2);
    expect(duplicateCount).toBe(2);
  });
});

describe('identityQueries.findVendorUsersByEmailSearch & Invite Vendors auto-provision fallback', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('findVendorUsersByEmailSearch returns empty for blank/non-@/no-storage and filters active vendor roles on prefix & @domain queries', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(false);
    await expect(identityQueries.findVendorUsersByEmailSearch('veerababu.v@procucev.com')).resolves.toEqual([]);

    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    await expect(identityQueries.findVendorUsersByEmailSearch('')).resolves.toEqual([]);
    await expect(identityQueries.findVendorUsersByEmailSearch('veerababu')).resolves.toEqual([]);

    const poolRowsSpy = jest.spyOn(pool, 'rows').mockResolvedValueOnce([
      { uuid: 'u-v', username: 'veerababu.v@procucev.com', full_name: 'veerababu', role_name: 'vendor', is_active: 1 },
      { uuid: 'u-b', username: 'veerababu.v@procucev.com', full_name: 'veerababu', role_name: 'buyer', is_active: 1 },
      { uuid: 'u-i', username: 'inactive@procucev.com', full_name: 'inactive', role_name: 'vendor', is_active: 0 },
    ]);

    const prefixMatches = await identityQueries.findVendorUsersByEmailSearch('veerababu.v@pro', 5);
    expect(prefixMatches).toHaveLength(1);
    expect(prefixMatches[0]).toMatchObject({ id: 'u-v', email: 'veerababu.v@procucev.com', role: 'vendor' });
    expect(poolRowsSpy).toHaveBeenCalledWith(
      expect.stringContaining('lower(u.username) like lower($1)'),
      ['veerababu.v@pro%', 5],
      expect.objectContaining({
        d1: true,
        d1Text: expect.stringContaining('u.username COLLATE NOCASE >= $1 and u.username COLLATE NOCASE < $2'),
        d1Params: ['veerababu.v@pro', 'veerababu.v@prp', 5],
      })
    );

    poolRowsSpy.mockResolvedValueOnce([
      { uuid: 'u-dom', username: 'user@procucev.com', full_name: 'Domain User', role_name: 'vendor', is_active: true },
    ]);
    const domainMatches = await identityQueries.findVendorUsersByEmailSearch('@procucev.com', 10);
    expect(domainMatches).toHaveLength(1);
    expect(poolRowsSpy).toHaveBeenLastCalledWith(
      expect.any(String),
      ['%@procucev.com%', 10],
      expect.objectContaining({
        d1Text: expect.stringContaining('u.username COLLATE NOCASE LIKE $1'),
        d1Params: ['%@procucev.com%', 10],
      })
    );
  });

  test('getVendors auto-provisions and returns missing vendor identity on unfiltered page-1 @ search', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });
    jest.spyOn(identityQueries, 'findVendorUsersByEmailSearch').mockResolvedValueOnce([
      { id: 'u-veera', email: 'veerababu.v@procucev.com', name: 'veerababu', orgName: 'Veera Solutions', role: 'vendor', isActive: true },
    ]);
    const ensureSpy = jest.spyOn(storeService, 'ensureVendorProfileForUser').mockResolvedValueOnce({
      id: 'v-veera-auto',
      name: 'Veera Solutions',
      email: 'veerababu.v@procucev.com',
      status: 'PENDING EVALUATION',
      source: 'migrated_identity',
    });

    const res = { status: jest.fn(() => res), json: jest.fn(() => res) };
    const next = jest.fn();
    await vendorController.getVendors(
      {
        query: { buyerId: 'all', page: '1', pageSize: '50', search: 'veerababu.v@pro' },
        user: { id: 'cm-1', role: 'category_manager', email: 'cm@procucev.com' },
      },
      res,
      next
    );

    expect(next).not.toHaveBeenCalled();
    expect(ensureSpy).toHaveBeenCalledTimes(1);
    const payload = res.json.mock.calls[0][0];
    expect(payload.success).toBe(true);
    expect(payload.data).toHaveLength(1);
    expect(payload.data[0]).toMatchObject({ id: 'v-veera-auto', email: 'veerababu.v@procucev.com' });
    expect(payload.pagination.total).toBe(1);
  });

  test('getVendors skips identity fallback when narrowing filters are active and handles fallback errors cleanly', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });
    const findSpy = jest.spyOn(identityQueries, 'findVendorUsersByEmailSearch').mockRejectedValueOnce(new Error('identity timeout'));

    const res1 = { status: jest.fn(() => res1), json: jest.fn(() => res1) };
    await vendorController.getVendors(
      { query: { buyerId: 'all', page: '1', pageSize: '50', search: 'veerababu.v@pro', category: 'IT' }, user: TEST_USERS.categoryManager },
      res1,
      jest.fn()
    );
    expect(res1.json.mock.calls[0][0].data).toEqual([]);
    expect(findSpy).not.toHaveBeenCalled();

    const res2 = { status: jest.fn(() => res2), json: jest.fn(() => res2) };
    await vendorController.getVendors(
      { query: { buyerId: 'all', page: '1', pageSize: '50', search: 'veerababu.v@procucev.com' }, user: TEST_USERS.categoryManager },
      res2,
      jest.fn()
    );
    expect(res2.json.mock.calls[0][0].data).toEqual([]);
  });
});
