const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const vendorDirectorySessionQueries = require('../src/db/vendorDirectorySessionQueries');
const domainQueries = require('../src/db/domainQueries');
const authSessionQueries = require('../src/db/authSessionQueries');
const pool = require('../src/db/pool');
const { AUTH_MESSAGES } = require('../src/config/constants');
const { getTestToken } = require('./testHelpers');

describe('Protected Vendor Directory Routes (/api/vendors/public*)', () => {
  const validEmail = 'cm.lead@procucev.com';
  let activeSessionId;
  let validDirectoryToken;

  beforeEach(async () => {
    // This route suite intentionally uses the no-database test mode and the
    // session module's in-memory adapter. Configured-database failures are
    // covered by vendorDirectorySessionQueries/auth middleware tests.
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    vendorDirectorySessionQueries.clearMemoryStoreForTesting();
    jest.spyOn(authSessionQueries, 'isTokenRevoked').mockResolvedValue(false);

    const session = await vendorDirectorySessionQueries.createSession({
      userUuid: 'cm-user-123',
      email: validEmail,
      role: 'category_manager',
    });
    activeSessionId = session.id;

    validDirectoryToken = authService.generateVendorDirectoryToken(
      { id: 'cm-user-123', email: validEmail, role: 'category_manager' },
      activeSessionId
    );
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('Route: GET /api/vendors/public', () => {
    test('rejects anonymous unauthenticated request with 401', async () => {
      const res = await request(app).get('/api/vendors/public');
      expect(res.status).toBe(401);
      expect(res.body.error).toBe(AUTH_MESSAGES.NO_SESSION_TOKEN);
    });

    test('rejects authenticated buyer request with 403', async () => {
      const buyerToken = getTestToken('buyer');
      const res = await request(app)
        .get('/api/vendors/public')
        .set('Authorization', `Bearer ${buyerToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error).toContain('permission');
    });

    test('requires dedicated vendor_directory session for admin main-app token and serves data with admin directory session (200)', async () => {
      const adminToken = getTestToken('admin');
      const mainAppRes = await request(app)
        .get('/api/vendors/public')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(mainAppRes.status).toBe(403);
      expect(mainAppRes.body.error).toContain('Vendor Directory session');

      const adminDirSession = await vendorDirectorySessionQueries.createSession({
        userUuid: 'adm-user-123',
        email: 'admin.lead@procucev.com',
        role: 'admin',
      });
      const adminDirectoryToken = authService.generateVendorDirectoryToken(
        { id: 'adm-user-123', email: 'admin.lead@procucev.com', role: 'admin' },
        adminDirSession.id
      );

      jest.spyOn(domainQueries, 'getPublicVendorsPageFromDB').mockResolvedValue({
        rows: [
          {
            id: 'v-102',
            name: 'Admin Visible Vendor',
            major_category: 'Electrical',
            status: 'VERIFIED SUPPLIER',
            created_at: '2024-01-01T00:00:00Z',
            raw: { id: 'v-102', rating: 4.9 },
          },
        ],
        total: 1,
      });

      const dirRes = await request(app)
        .get('/api/vendors/public?page=1&pageSize=24')
        .set('Authorization', `Bearer ${adminDirectoryToken}`);

      expect(dirRes.status).toBe(200);
      expect(dirRes.body.success).toBe(true);
      expect(dirRes.body.data[0].name).toBe('Admin Visible Vendor');
    });

    test('rejects Category Manager main-app token without vendor_directory scope (403)', async () => {
      const cmMainToken = authService.generateSessionToken({
        id: 'cm-user-123',
        email: validEmail,
        role: 'category_manager',
      });

      const res = await request(app)
        .get('/api/vendors/public')
        .set('Authorization', `Bearer ${cmMainToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error).toContain('Vendor Directory session');
    });

    test('rejects Category Manager token with closed or non-existent session (401)', async () => {
      const orphanToken = authService.generateVendorDirectoryToken(
        { id: 'cm-user-123', email: validEmail, role: 'category_manager' },
        'non-existent-session-uuid'
      );

      const res = await request(app)
        .get('/api/vendors/public')
        .set('Authorization', `Bearer ${orphanToken}`);

      expect(res.status).toBe(401);
      expect(res.body.sessionExpired).toBe(true);
    });

    test('rejects Category Manager session after 5-minute inactivity timeout (401)', async () => {
      // Create session whose last activity was 6 minutes ago
      const expiredSession = await vendorDirectorySessionQueries.createSession({
        userUuid: 'cm-user-123',
        email: validEmail,
        role: 'category_manager',
      });
      const mem = vendorDirectorySessionQueries.getMemoryStoreForTesting();
      if (mem && mem.has(expiredSession.id)) {
        const stored = mem.get(expiredSession.id);
        stored.lastActivityAt = new Date(Date.now() - 360000).toISOString();
        stored.last_activity_at = stored.lastActivityAt;
      }

      const expiredToken = authService.generateVendorDirectoryToken(
        { id: 'cm-user-123', email: validEmail, role: 'category_manager' },
        expiredSession.id
      );

      const res = await request(app)
        .get('/api/vendors/public')
        .set('Authorization', `Bearer ${expiredToken}`);

      expect(res.status).toBe(401);
      expect(res.body.sessionExpired).toBe(true);
      expect(res.body.inactivityTimeout).toBe(true);

      const sessionAfter = await vendorDirectorySessionQueries.findSessionById(expiredSession.id);
      expect(sessionAfter.status).toBe('CLOSED');
      expect(sessionAfter.logoutReason).toBe('INACTIVITY');
    });

    test('serves directory data with private cache headers for valid Category Manager directory session (200)', async () => {
      jest.spyOn(domainQueries, 'getPublicVendorsPageFromDB').mockResolvedValue({
        rows: [
          {
            id: 'v-101',
            name: 'Apex Industrial Piping',
            major_category: 'Mechanical',
            status: 'VERIFIED SUPPLIER',
            created_at: '2024-01-01T00:00:00Z',
            raw: { id: 'v-101', pan: 'ABCDE1234F', rating: 4.8 },
          },
        ],
        total: 1,
      });

      const res = await request(app)
        .get('/api/vendors/public?page=1&pageSize=24')
        .set('Authorization', `Bearer ${validDirectoryToken}`);

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].name).toBe('Apex Industrial Piping');
      expect(res.headers['cache-control']).toContain('private');
      expect(res.headers['cache-control']).toContain('no-store');
    });
  });

  describe('Route: GET /api/vendors/public/filters', () => {
    test('enforces category_manager and directory session protection (401 anonymous, 200 authenticated)', async () => {
      const anonRes = await request(app).get('/api/vendors/public/filters');
      expect(anonRes.status).toBe(401);

      jest.spyOn(domainQueries, 'getPublicVendorFiltersFromDB').mockResolvedValue({
        categories: ['Mechanical', 'Electrical'],
        states: ['Maharashtra', 'Gujarat'],
      });

      const authRes = await request(app)
        .get('/api/vendors/public/filters')
        .set('Authorization', `Bearer ${validDirectoryToken}`);

      expect(authRes.status).toBe(200);
      expect(authRes.body.success).toBe(true);
      expect(authRes.body.data.categories).toContain('Mechanical');
      expect(authRes.headers['cache-control']).toContain('private');
      expect(authRes.headers['cache-control']).toContain('no-store');

      const adminDirSession = await vendorDirectorySessionQueries.createSession({
        userUuid: 'adm-filter-1',
        email: 'admin.filters@procucev.com',
        role: 'admin',
      });
      const adminDirectoryToken = authService.generateVendorDirectoryToken(
        { id: 'adm-filter-1', email: 'admin.filters@procucev.com', role: 'admin' },
        adminDirSession.id
      );
      const adminFilterRes = await request(app)
        .get('/api/vendors/public/filters')
        .set('Authorization', `Bearer ${adminDirectoryToken}`);

      expect(adminFilterRes.status).toBe(200);
      expect(adminFilterRes.body.success).toBe(true);
    });
  });

  describe('Route: GET /api/vendors/public/:id', () => {
    test('enforces category_manager and directory session protection (401 anonymous, 200 authenticated)', async () => {
      const anonRes = await request(app).get('/api/vendors/public/v-101');
      expect(anonRes.status).toBe(401);

      jest.spyOn(domainQueries, 'getVendorByIdFromDB').mockResolvedValue({
        id: 'v-101',
        name: 'Apex Industrial Piping',
        major_category: 'Mechanical',
        status: 'VERIFIED SUPPLIER',
        created_at: '2024-01-01T00:00:00Z',
        raw: { id: 'v-101', pan: 'ABCDE1234F', rating: 4.8 },
      });

      const authRes = await request(app)
        .get('/api/vendors/public/v-101')
        .set('Authorization', `Bearer ${validDirectoryToken}`);

      expect(authRes.status).toBe(200);
      expect(authRes.body.success).toBe(true);
      expect(authRes.body.data.name).toBe('Apex Industrial Piping');
      expect(authRes.headers['cache-control']).toContain('private');
      expect(authRes.headers['cache-control']).toContain('no-store');

      const adminDirSession = await vendorDirectorySessionQueries.createSession({
        userUuid: 'adm-detail-1',
        email: 'admin.detail@procucev.com',
        role: 'admin',
      });
      const adminDirectoryToken = authService.generateVendorDirectoryToken(
        { id: 'adm-detail-1', email: 'admin.detail@procucev.com', role: 'admin' },
        adminDirSession.id
      );
      const adminDetailRes = await request(app)
        .get('/api/vendors/public/v-101')
        .set('Authorization', `Bearer ${adminDirectoryToken}`);

      expect(adminDetailRes.status).toBe(200);
      expect(adminDetailRes.body.data.name).toBe('Apex Industrial Piping');
    });
  });

  describe('Obsolete passkey endpoint removal (/api/vendors/directory-auth)', () => {
    test('returns 404 since /directory-auth is retired', async () => {
      const res = await request(app)
        .post('/api/vendors/directory-auth')
        .send({ passcode: 'retired-passkey-probe' });

      expect(res.status).toBe(404);
    });
  });

  describe('Route: POST /api/vendors email validation', () => {
    test('rejects invalid email format when category_manager adds a vendor', async () => {
      const cmToken = getTestToken('category_manager');
      const res = await request(app)
        .post('/api/vendors')
        .set('Authorization', `Bearer ${cmToken}`)
        .send({
          name: 'Test Vendor',
          email: 'chandan solutions',
          majorCategory: 'Mechanical',
          minorCategories: ['Valves'],
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Enter a valid vendor email address.');
    });

    test('rejects invalid or empty email and accepts valid email when updating a vendor', async () => {
      const storeService = require('../src/services/storeService');
      const adminToken = getTestToken('admin');
      jest.spyOn(storeService, 'getVendorByIdWithDBFallback').mockResolvedValue({
        id: 'v-email-upd-1',
        name: 'Email Update Vendor',
        email: 'old@example.com',
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
      });
      const updateSpy = jest.spyOn(storeService, 'updateVendorDurably').mockResolvedValue({
        id: 'v-email-upd-1',
        name: 'Email Update Vendor',
        email: 'valid.new@example.com',
      });

      const invalidRes = await request(app)
        .put('/api/vendors/v-email-upd-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: 'chandan solutions' });
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body.error).toBe('Enter a valid vendor email address.');

      const emptyRes = await request(app)
        .put('/api/vendors/v-email-upd-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: '' });
      expect(emptyRes.status).toBe(400);
      expect(emptyRes.body.error).toBe('Enter a valid vendor email address.');

      const validRes = await request(app)
        .put('/api/vendors/v-email-upd-1')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ email: '  Valid.New@Example.com  ' });
      expect(validRes.status).toBe(200);
      expect(updateSpy).toHaveBeenCalledWith(
        'v-email-upd-1',
        expect.objectContaining({ email: 'valid.new@example.com' })
      );
    });
  });
});
