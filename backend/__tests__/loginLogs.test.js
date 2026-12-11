const request = require('supertest');
const express = require('express');
const loginLogsRoutes = require('../src/routes/loginLogs');
const loginLogsQueries = require('../src/db/loginLogsQueries');
const loginLogsController = require('../src/controllers/loginLogsController');
const pool = require('../src/db/pool');
const authService = require('../src/services/authService');

const adminToken = authService.generateSessionToken({
  id: 'cm-admin',
  uuid: 'cm-admin',
  email: 'admin@procucev.com',
  role: 'category_manager',
});

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  if (!req.headers.authorization && !req.headers['x-skip-auth']) {
    req.headers.authorization = `Bearer ${adminToken}`;
  }
  next();
});
app.use('/api/login-logs', loginLogsRoutes);

// Test-only fixture sessions. They are written directly into the process store so
// each test controls its own telemetry. Production code ships with an empty store.
function seedFixtureSessions() {
  loginLogsQueries.inMemoryLogs.clear();
  const now = Date.now();
  [
    { id: 'log_fixture_1', userId: 'buyer-fixture-1', userName: 'Tata Fixture Buyer', email: 'buyer1@test.local', phoneNumber: '+910000000001', companyName: 'Tata Fixture Co', userType: 'buyer', minutesAgo: 15, durationSeconds: 900, status: 'ACTIVE' },
    { id: 'log_fixture_2', userId: 'vendor-fixture-1', userName: 'Vendor Fixture', email: 'vendor1@test.local', phoneNumber: '+910000000002', companyName: 'Vendor Fixture Co', userType: 'vendor', minutesAgo: 45, durationSeconds: 2700, status: 'ACTIVE' },
    { id: 'log_fixture_3', userId: 'buyer-fixture-2', userName: 'Buyer Two', email: 'buyer2@test.local', phoneNumber: '+910000000003', companyName: 'Buyer Two Co', userType: 'buyer', minutesAgo: 180, durationSeconds: 3600, status: 'LOGGED_OUT' },
    { id: 'log_fixture_4', userId: 'vendor-fixture-2', userName: 'Vendor Two', email: 'vendor2@test.local', phoneNumber: '+910000000004', companyName: 'Vendor Two Co', userType: 'vendor', minutesAgo: 240, durationSeconds: 3600, status: 'LOGGED_OUT' },
    { id: 'log_fixture_5', userId: 'buyer-fixture-3', userName: 'Buyer Three', email: 'buyer3@test.local', phoneNumber: '+910000000005', companyName: 'Buyer Three Co', userType: 'buyer', minutesAgo: 360, durationSeconds: 1800, status: 'TIMED_OUT' },
  ].forEach((fixture) => {
    const loginAt = new Date(now - fixture.minutesAgo * 60 * 1000).toISOString();
    loginLogsQueries.inMemoryLogs.set(fixture.id, {
      ...fixture,
      loginAt,
      logoutAt: fixture.status === 'ACTIVE' ? null : new Date(new Date(loginAt).getTime() + fixture.durationSeconds * 1000).toISOString(),
      ipAddress: '203.0.113.10',
      deviceInfo: 'Test Browser',
      location: 'Test City',
      userAgent: 'test-agent',
      createdAt: loginAt,
      updatedAt: loginAt,
    });
  });
}

describe('Login Logs API & Controller', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    seedFixtureSessions();
  });

  describe('Authentication & Authorization Gate', () => {
    test('rejects unauthenticated requests with 401', async () => {
      const res = await request(app).get('/api/login-logs').set('x-skip-auth', 'true');
      expect(res.status).toBe(401);
    });

    test('rejects unauthorized roles with 403 on summary and logs', async () => {
      const buyerToken = authService.generateSessionToken({
        id: 'buyer-user',
        email: 'buyer@example.com',
        role: 'buyer',
      });
      const resLogs = await request(app).get('/api/login-logs').set('Authorization', `Bearer ${buyerToken}`);
      expect(resLogs.status).toBe(403);

      const resSummary = await request(app).get('/api/login-logs/summary').set('Authorization', `Bearer ${buyerToken}`);
      expect(resSummary.status).toBe(403);
    });
  });

  describe('GET /api/login-logs (HTTP Endpoint)', () => {
    test('returns list of logs with total count and pagination', async () => {
      const res = await request(app).get('/api/login-logs');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(Array.isArray(res.body.logs)).toBe(true);
      expect(res.body.logs.length).toBeGreaterThan(0);
      expect(res.body.page).toBe(1);
      expect(res.body.totalPages).toBeGreaterThanOrEqual(1);
    });

    test('filters logs by userType = buyer', async () => {
      const res = await request(app).get('/api/login-logs?userType=buyer');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logs.every((l) => l.userType === 'buyer')).toBe(true);
    });

    test('filters logs by userType = vendor', async () => {
      const res = await request(app).get('/api/login-logs?userType=vendor');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logs.every((l) => l.userType === 'vendor')).toBe(true);
    });

    test('filters logs by status = ACTIVE', async () => {
      const res = await request(app).get('/api/login-logs?status=ACTIVE');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logs.every((l) => l.status === 'ACTIVE')).toBe(true);
    });

    test('filters logs by search query matching company or name', async () => {
      const res = await request(app).get('/api/login-logs?search=Tata');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.logs.length).toBeGreaterThan(0);
      expect(res.body.logs[0].companyName).toContain('Tata');
    });

    test('filters logs by dateRangePreset presets (today, yesterday, last7, last30, startDate)', async () => {
      const resToday = await request(app).get('/api/login-logs?dateRangePreset=today');
      expect(resToday.status).toBe(200);
      expect(resToday.body.success).toBe(true);

      const resYesterday = await request(app).get('/api/login-logs?dateRangePreset=yesterday');
      expect(resYesterday.status).toBe(200);

      const resLast7 = await request(app).get('/api/login-logs?dateRangePreset=last7');
      expect(resLast7.status).toBe(200);

      const resLast30 = await request(app).get('/api/login-logs?dateRangePreset=last30');
      expect(resLast30.status).toBe(200);

      const resCustom = await request(app).get('/api/login-logs?startDate=2026-01-01');
      expect(resCustom.status).toBe(200);

      const resInvalidDate = await request(app).get('/api/login-logs?startDate=invalid-date&endDate=also-invalid');
      expect(resInvalidDate.status).toBe(200);
      expect(resInvalidDate.body.success).toBe(true);
    });

    test('handles controller failure gracefully with 500 status', async () => {
      jest.spyOn(loginLogsQueries, 'listLoginLogs').mockRejectedValueOnce(new Error('DB failure'));

      const res = await request(app).get('/api/login-logs');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Failed to retrieve login session logs');
    });
  });

  describe('GET /api/login-logs/summary', () => {
    test('returns real-time KPI metrics summary', async () => {
      const res = await request(app).get('/api/login-logs/summary');
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.summary).toHaveProperty('totalToday');
      expect(res.body.summary).toHaveProperty('activeNow');
      expect(res.body.summary).toHaveProperty('buyerLogins');
      expect(res.body.summary).toHaveProperty('sellerLogins');
      expect(res.body.summary).toHaveProperty('avgDurationMinutes');
    });

    test('handles summary retrieval failure with 500 status', async () => {
      jest.spyOn(loginLogsQueries, 'getLoginLogsSummary').mockRejectedValueOnce(new Error('Summary error'));

      const res = await request(app).get('/api/login-logs/summary');
      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Failed to retrieve login logs summary');
    });
  });

  describe('POST /api/login-logs/event', () => {
    test('records a new login event', async () => {
      const payload = {
        userName: 'Vikram Malhotra',
        email: 'vikram.m@jsw.in',
        companyName: 'JSW Steel Ltd',
        phoneNumber: '+91 98200 11223',
        userType: 'buyer',
        ipAddress: '103.20.10.5',
      };

      const sessionToken = authService.generateSessionToken({
        id: 'buyer-vikram',
        email: 'vikram.m@jsw.in',
        name: 'Vikram Malhotra',
        role: 'buyer',
      });
      const res = await request(app)
        .post('/api/login-logs/event')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send(payload);
      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.entry.email).toBe('vikram.m@jsw.in');
      expect(res.body.entry.userType).toBe('buyer');
      expect(res.body.entry.status).toBe('ACTIVE');
    });

    test('ignores identity sent in the body and records the session user', async () => {
      const sessionToken = authService.generateSessionToken({
        id: 'buyer-session',
        email: 'session-user@test.local',
        role: 'buyer',
      });
      const res = await request(app)
        .post('/api/login-logs/event')
        .set('Authorization', `Bearer ${sessionToken}`)
        .send({ email: 'spoofed@test.local', userName: 'Spoofed Name', userType: 'vendor' });
      expect(res.status).toBe(201);
      expect(res.body.entry.email).toBe('session-user@test.local');
      expect(res.body.entry.userName).toBeNull();
      expect(res.body.entry.userType).toBe('buyer');
    });

    test('records a logout event and sets status to LOGGED_OUT', async () => {
      // First ensure an active session exists
      await request(app).post('/api/login-logs/event').send({
        userName: 'Logout Test User',
        email: 'logout.test@enterprise.com',
        companyName: 'Logout Corp',
        phoneNumber: '+91 99999 12345',
        userType: 'vendor',
      });

      // Now logout
      const res = await request(app).post('/api/login-logs/event').send({
        type: 'logout',
        email: 'logout.test@enterprise.com',
        logoutReason: 'MANUAL',
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.entry.status).toBe('LOGGED_OUT');
      expect(res.body.entry.logoutAt).toBeDefined();
    });

    test('handles logout event with TIMEOUT reason', async () => {
      await request(app).post('/api/login-logs/event').send({
        userName: 'Timeout User',
        email: 'timeout.user@enterprise.com',
        companyName: 'Timeout Corp',
        phoneNumber: '+91 99999 54321',
        userType: 'buyer',
      });

      const res = await request(app).post('/api/login-logs/event').send({
        type: 'logout',
        email: 'timeout.user@enterprise.com',
        logoutReason: 'TIMEOUT',
      });

      expect(res.status).toBe(200);
      expect(res.body.entry.status).toBe('TIMED_OUT');
    });

    test('handles recordEvent failure with 500 status', async () => {
      jest.spyOn(loginLogsQueries, 'recordLoginLog').mockRejectedValueOnce(new Error('Event write error'));

      const res = await request(app).post('/api/login-logs/event').send({
        userName: 'Fail User',
        email: 'fail@test.com',
      });

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe('Failed to record session log event');
    });
  });

  describe('PostgreSQL Database Pool Branch Coverage', () => {
    const rawSqlRow = {
      id: 'log_sql_1',
      user_id: 'USER-SQL-1',
      user_name: 'SQL User',
      email: 'sql.user@example.com',
      phone_number: '+91 99887 76655',
      company_name: 'SQL Technologies',
      user_type: 'buyer',
      login_at: new Date().toISOString(),
      logout_at: null,
      duration_seconds: 0,
      status: 'ACTIVE',
      ip_address: '10.0.0.1',
      device_info: 'Chrome / Windows',
      location: 'Bangalore, IN',
      user_agent: 'Mozilla/5.0',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };

    beforeEach(() => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    test('listLoginLogs returns filtered logs from in-memory repository', async () => {
      const result = await loginLogsQueries.listLoginLogs({
        userType: 'buyer',
        status: 'ACTIVE',
        search: 'Enterprise',
        startDate: '2026-01-01',
        endDate: '2026-12-31',
        page: 1,
        limit: 10,
      });

      expect(Array.isArray(result.logs)).toBe(true);
      expect(typeof result.total).toBe('number');
    });

    test('listLoginLogs returns logs with default parameters', async () => {
      const result = await loginLogsQueries.listLoginLogs();
      expect(result.logs.length).toBeGreaterThan(0);
    });

    test('recordLoginLog records new login log in memory and logs info', async () => {
      const entry = await loginLogsQueries.recordLoginLog({
        userId: 'USER-MEM-2',
        userName: 'Memory Vendor',
        email: 'memory.vendor@example.com',
        companyName: 'Memory Industrial',
        userType: 'vendor',
      });

      expect(entry).toBeDefined();
      expect(entry.userType).toBe('vendor');
      expect(entry.userName).toBe('Memory Vendor');
    });

    test('recordLoginLog preserves entry in memory even with partial payload', async () => {
      const entry = await loginLogsQueries.recordLoginLog({
        userId: 'USER-MEM-PARTIAL',
        userName: 'Partial Vendor',
        email: 'partial.vendor@example.com',
      });

      expect(entry.userName).toBe('Partial Vendor');
    });

    test('recordLogoutLog updates session when active session found', async () => {
      await loginLogsQueries.recordLoginLog({
        userId: 'USER-LOGOUT-MEM',
        userName: 'Logout Target',
        email: 'logout.target@example.com',
      });

      const entry = await loginLogsQueries.recordLogoutLog({
        email: 'logout.target@example.com',
        logoutReason: 'MANUAL',
      });

      expect(entry).not.toBeNull();
      expect(entry.status).toBe('LOGGED_OUT');
    });

    test('recordLogoutLog updates session status to TIMEOUT', async () => {
      await loginLogsQueries.recordLoginLog({
        userId: 'USER-LOGOUT-TO',
        userName: 'Logout Timeout',
        email: 'logout.timeout@example.com',
      });

      const entry = await loginLogsQueries.recordLogoutLog({
        email: 'logout.timeout@example.com',
        logoutReason: 'TIMEOUT',
      });

      expect(entry.status).toBe('TIMED_OUT');
    });

    test('recordLogoutLog returns null when user session is not found', async () => {
      const entry = await loginLogsQueries.recordLogoutLog({
        email: 'non.existent.session@example.com',
      });
      expect(entry).toBeNull();
    });

    test('getLoginLogsSummary calculates summary from in-memory telemetry', async () => {
      await loginLogsQueries.recordLoginLog({
        userUuid: 'user-summary-today-1',
        userType: 'buyer',
        userName: 'Today Buyer',
        email: 'today.buyer@example.com',
        company: 'Today Corp',
        status: 'ACTIVE',
        durationSeconds: 120,
        loginAt: new Date().toISOString(),
      });
      const summary = await loginLogsQueries.getLoginLogsSummary();
      expect(typeof summary.totalToday).toBe('number');
      expect(summary.totalToday).toBeGreaterThan(0);
      expect(typeof summary.activeNow).toBe('number');
      expect(typeof summary.buyerLogins).toBe('number');
      expect(typeof summary.sellerLogins).toBe('number');
      expect(typeof summary.avgDurationMinutes).toBe('number');
      expect(typeof summary.todayPeakHour).toBe('string');
    });
  });

  describe('Direct Controller Method Coverage', () => {
    test('listLogs handles empty query object defaults', async () => {
      const req = {};
      const res = {
        json: jest.fn(),
        status: jest.fn().mockReturnThis(),
      };

      await loginLogsController.listLogs(req, res);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          page: 1,
        })
      );
    });

    test('listLogs handles explicit page and limit query params', async () => {
      const req = {
        query: { page: '2', limit: '20' },
      };
      const res = {
        json: jest.fn(),
        status: jest.fn().mockReturnThis(),
      };

      await loginLogsController.listLogs(req, res);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          page: 2,
        })
      );
    });

    test('recordEvent handles empty body object defaults', async () => {
      const req = { body: {} };
      const res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn(),
      };

      await loginLogsController.recordEvent(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: false,
        })
      );
    });
  });

  describe('Helper Functions & Edge Cases', () => {
    test('escapeLikeWildcards escapes wildcards properly', () => {
      expect(loginLogsQueries.escapeLikeWildcards('test%_\\str')).toBe('test\\%\\_\\\\str');
      expect(loginLogsQueries.escapeLikeWildcards(null)).toBe('');
      expect(loginLogsQueries.escapeLikeWildcards(123)).toBe('');
    });

    test('safeIsoDate parses valid dates and safely returns null on invalid dates', () => {
      expect(loginLogsQueries.safeIsoDate('2026-11-05T10:00:00Z')).toBe('2026-11-05T10:00:00.000Z');
      expect(loginLogsQueries.safeIsoDate('invalid-date-string')).toBeNull();
      expect(loginLogsQueries.safeIsoDate(null)).toBeNull();
      expect(loginLogsQueries.safeIsoDate('')).toBeNull();
    });

    test('mapRow returns null on null/undefined input', () => {
      expect(loginLogsQueries.mapRow(null)).toBeNull();
      expect(loginLogsQueries.mapRow(undefined)).toBeNull();
    });

    test('mapRow maps row and defaults safely with snake_case and camelCase fields', () => {
      const row1 = loginLogsQueries.mapRow({
        id: 'r1',
        user_name: 'Name 1',
        email: 'email@test.com',
        logout_at: '2026-11-05T12:00:00Z',
        duration_seconds: 180,
      });
      expect(row1.userName).toBe('Name 1');
      expect(row1.userType).toBeNull();
      expect(row1.status).toBeNull();
      expect(row1.durationSeconds).toBe(180);
      expect(row1.logoutAt).toBe('2026-11-05T12:00:00.000Z');

      const row2 = loginLogsQueries.mapRow({
        id: 'r2',
        userId: 'U-2',
        userName: 'Name 2',
        companyName: 'Company 2',
        phoneNumber: '+91 99999 88888',
        userType: 'vendor',
        ipAddress: '1.2.3.4',
        deviceInfo: 'Safari / macOS',
        location: 'Delhi',
        userAgent: 'Safari',
        createdAt: '2026-11-05T10:00:00Z',
        updatedAt: '2026-11-05T11:00:00Z',
        logoutAt: '2026-11-05T11:00:00Z',
      });
      expect(row2.userId).toBe('U-2');
      expect(row2.userType).toBe('vendor');
      expect(row2.ipAddress).toBe('1.2.3.4');

      const row3 = loginLogsQueries.mapRow({});
      expect(row3.id).toBeNull();
      expect(row3.userId).toBeNull();
      expect(row3.userName).toBeNull();
      expect(row3.email).toBeNull();
      expect(row3.logoutAt).toBeNull();
      expect(row3.ipAddress).toBeNull();
      expect(row3.loginAt).toBeNull();
    });

    test('recordLogoutLog finds and updates session matching userUuid', async () => {
      await loginLogsQueries.recordLoginLog({
        userId: 'USER-UUID-MATCH',
        userName: 'UUID User',
        email: 'uuid.user@example.com',
      });

      const entry = await loginLogsQueries.recordLogoutLog({
        userUuid: 'USER-UUID-MATCH',
        logoutReason: 'TIMEOUT',
      });

      expect(entry).not.toBeNull();
      expect(entry.status).toBe('TIMED_OUT');
    });

    describe('Category Manager Separation & Exclusion Standard', () => {
      test('normalizes category_manager, admin, staff, buyer, and vendor roles dynamically with zero conflation', () => {
        const cmRow = loginLogsQueries.mapRow({ user_type: 'category_manager' });
        expect(cmRow.userType).toBe('category_manager');
        expect(cmRow.role).toBe('category_manager');

        const adminRow = loginLogsQueries.mapRow({ user_type: 'admin' });
        expect(adminRow.userType).toBe('admin');
        expect(adminRow.role).toBe('admin');

        const staffRow = loginLogsQueries.mapRow({ user_type: 'staff' });
        expect(staffRow.userType).toBe('category_manager');

        const vendorRow = loginLogsQueries.mapRow({ user_type: 'vendor' });
        expect(vendorRow.userType).toBe('vendor');

        const buyerRow = loginLogsQueries.mapRow({ user_type: 'buyer' });
        expect(buyerRow.userType).toBe('buyer');

        const unknownRow = loginLogsQueries.mapRow({ user_type: 'unknown_role' });
        expect(unknownRow.userType).toBeNull();
      });

      test('excludes category manager from buyerLogins and sellerLogins in summary', async () => {
        loginLogsQueries.inMemoryLogs.clear();

        // 1 buyer
        await loginLogsQueries.recordLoginLog({
          email: 'buyer@test.local',
          userType: 'buyer',
          companyName: 'Buyer Co',
        });
        // 1 vendor
        await loginLogsQueries.recordLoginLog({
          email: 'vendor@test.local',
          userType: 'vendor',
          companyName: 'Vendor Co',
        });
        // 1 category manager
        await loginLogsQueries.recordLoginLog({
          email: 'categorymanager@procucev.com',
          userType: 'category_manager',
          companyName: 'Procucev Platform Staff',
        });

        const summary = await loginLogsQueries.getLoginLogsSummary();
        expect(summary.totalToday).toBe(3);
        expect(summary.buyerLogins).toBe(1);
        expect(summary.sellerLogins).toBe(1);
      });

      test('excludes category manager when filtering by userType=buyer or userType=vendor', async () => {
        loginLogsQueries.inMemoryLogs.clear();
        await loginLogsQueries.recordLoginLog({
          email: 'buyer@test.local',
          userType: 'buyer',
          userName: 'Buyer User',
          companyName: 'Buyer Co',
        });
        await loginLogsQueries.recordLoginLog({
          email: 'vendor@test.local',
          userType: 'vendor',
          userName: 'Vendor User',
          companyName: 'Vendor Co',
        });
        await loginLogsQueries.recordLoginLog({
          email: 'cm@procucev.com',
          userType: 'category_manager',
          userName: 'CM User',
          companyName: 'Internal Staff',
        });

        const buyersOnly = await loginLogsQueries.listLoginLogs({ userType: 'buyer' });
        expect(buyersOnly.logs.length).toBe(1);
        expect(buyersOnly.logs[0].userType).toBe('buyer');

        const vendorsOnly = await loginLogsQueries.listLoginLogs({ userType: 'vendor' });
        expect(vendorsOnly.logs.length).toBe(1);
        expect(vendorsOnly.logs[0].userType).toBe('vendor');

        const allUsers = await loginLogsQueries.listLoginLogs({ userType: 'all' });
        expect(allUsers.logs.length).toBe(3);
      });

      test('syncDatabaseLogs loads buyer, vendor and CM records from database', async () => {
        loginLogsQueries.inMemoryLogs.clear();

        jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
          if (sql.includes('vendor_directory_sessions')) {
            return {
              rows: [
                {
                  id: 'cm-session-1',
                  user_uuid: 'cm-uuid-1',
                  email: 'cm@procucev.com',
                  role: 'category_manager',
                  login_at: new Date().toISOString(),
                  last_activity_at: new Date().toISOString(),
                  logout_at: null,
                  duration_seconds: 120,
                  status: 'ACTIVE',
                  ip_address: '1.1.1.1',
                  user_agent: 'TestAgent',
                  created_at: new Date().toISOString(),
                },
                {
                  id: 'cm-session-2',
                  user_uuid: 'cm-uuid-2',
                  email: 'cm2@procucev.com',
                  role: 'category_manager',
                  login_at: new Date().toISOString(),
                  last_activity_at: null,
                  logout_at: new Date().toISOString(),
                  duration_seconds: null,
                  status: 'CLOSED',
                  ip_address: null,
                  user_agent: null,
                  created_at: null,
                },
              ],
            };
          }
          if (sql.includes('vendor_presence')) {
            return {
              rows: [
                {
                  identifier: 'seller@test.local',
                  vendor_id: 'v-100',
                  status: 'online',
                  last_active_at: Date.now(),
                  updated_at: Date.now(),
                },
                {
                  identifier: 'staff@procucev.com',
                  vendor_id: null,
                  status: 'online',
                  last_active_at: null,
                  updated_at: null,
                },
              ],
            };
          }
          if (sql.includes('buyer_accounts')) {
            return {
              rows: [
                {
                  id: 'b-100',
                  corporate_email: 'buyer_db@test.local',
                  status: 'ACTIVE_VERIFIED',
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  raw: JSON.stringify({
                    organizationName: 'Database Buyer Corp',
                    contactPerson: 'David Buyer',
                    mobileNumber: '+919876543210',
                    city: 'Mumbai',
                    state: 'Maharashtra',
                  }),
                },
                {
                  id: 'b-fallback',
                  corporate_email: 'fallback_buyer@test.local',
                  status: 'ACTIVE_VERIFIED',
                  created_at: new Date().toISOString(),
                  updated_at: null,
                  raw: '{}',
                },
              ],
            };
          }
          if (sql.includes('vendors')) {
            return {
              rows: [
                {
                  id: 'v-200',
                  email: 'vendor_db@test.local',
                  major_category: 'Industrial',
                  status: 'ACTIVE',
                  created_at: new Date().toISOString(),
                  updated_at: new Date().toISOString(),
                  raw: JSON.stringify({
                    name: 'Database Vendor LLC',
                    contactPerson: 'Victor Vendor',
                    phone: '+919123456789',
                    location: 'Bangalore',
                  }),
                },
                {
                  id: 'v-fallback',
                  email: 'staff_vendor@procucev.com',
                  major_category: 'General',
                  status: 'ACTIVE',
                  created_at: new Date().toISOString(),
                  updated_at: null,
                  raw: '{}',
                },
              ],
            };
          }
          return { rows: [] };
        });

        await loginLogsQueries.syncDatabaseLogs(true);

        const logs = await loginLogsQueries.listLoginLogs({ userType: 'all' });
        expect(logs.total).toBe(8);

        const cm = logs.logs.find((l) => l.id === 'cm-session-1');
        expect(cm).toBeDefined();
        expect(cm.email).toBe('cm@procucev.com');
        expect(cm.userType).toBe('category_manager');

        const buyer = logs.logs.find((l) => l.id === 'buyer_sess_b-100');
        expect(buyer).toBeDefined();
        expect(buyer.companyName).toBe('Database Buyer Corp');
        expect(buyer.userType).toBe('buyer');

        const vendor = logs.logs.find((l) => l.id === 'vendor_sess_v-200');
        expect(vendor).toBeDefined();
        expect(vendor.companyName).toBe('Database Vendor LLC');
        expect(vendor.userType).toBe('vendor');
      });

      test('syncDatabaseLogs respects cooldown, scopes queries by userType, and handles errors gracefully', async () => {
        // Cooldown branch (called twice in quick succession)
        await loginLogsQueries.syncDatabaseLogs(false);

        const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [] });

        // Scoped category_manager sync only reads vendor_directory_sessions + vendor_presence (skips buyers/vendors)
        querySpy.mockClear();
        await loginLogsQueries.syncDatabaseLogs(true, { userType: 'category_manager' });
        expect(querySpy.mock.calls.some(([sql]) => sql.includes('buyer_accounts'))).toBe(false);
        expect(querySpy.mock.calls.some(([sql]) => sql.includes('FROM vendors'))).toBe(false);

        // Scoped buyer sync only reads buyer_accounts
        querySpy.mockClear();
        await loginLogsQueries.syncDatabaseLogs(true, { userType: 'buyer' });
        expect(querySpy.mock.calls.every(([sql]) => sql.includes('buyer_accounts'))).toBe(true);

        // Scoped vendor sync reads vendor_presence + vendors (skips vendor_directory_sessions & buyer_accounts)
        querySpy.mockClear();
        await loginLogsQueries.syncDatabaseLogs(true, { userType: 'vendor' });
        expect(querySpy.mock.calls.some(([sql]) => sql.includes('vendor_directory_sessions'))).toBe(false);
        expect(querySpy.mock.calls.some(([sql]) => sql.includes('buyer_accounts'))).toBe(false);

        // Top level catch block
        querySpy.mockRejectedValueOnce(new Error('Fatal pool error'));
        await expect(loginLogsQueries.syncDatabaseLogs(true)).resolves.not.toThrow();
      });

      test('parseSafeJson handles null, invalid json and object input', () => {
        expect(loginLogsQueries.parseSafeJson(null)).toEqual({});
        expect(loginLogsQueries.parseSafeJson('{bad json')).toEqual({});
        expect(loginLogsQueries.parseSafeJson({ key: 'val' })).toEqual({ key: 'val' });
      });

      test('recordLoginLog rejects missing or empty email with VALIDATION_FAILED', async () => {
        await expect(loginLogsQueries.recordLoginLog({})).rejects.toThrow('An email address is required');
        await expect(loginLogsQueries.recordLoginLog({ email: '   ' })).rejects.toThrow('An email address is required');
      });

      test('recordEvent returns 400 when validation fails', async () => {
        const valError = new Error('Validation rule failed');
        valError.code = 'VALIDATION_FAILED';
        jest.spyOn(loginLogsQueries, 'recordLoginLog').mockRejectedValueOnce(valError);

        const res = await request(app).post('/api/login-logs/event').send({
          email: 'valid@example.com',
        });
        expect(res.status).toBe(400);
        expect(res.body.success).toBe(false);
        expect(res.body.error).toBe('Validation rule failed');
      });

      test('separates admin from category_manager logins dynamically via DB role and ?role= filter', async () => {
        loginLogsQueries.inMemoryLogs.clear();

        // Category manager with non-procucev domain (proves zero email hardcoding)
        await loginLogsQueries.recordLoginLog({
          userId: 'cm-dyn-1',
          userName: 'Dynamic CM',
          email: 'cm.ops@enterprise.in',
          userType: 'category_manager',
          role: 'category_manager',
          portal: 'category_manager',
        });
        // Platform Admin with non-procucev domain
        await loginLogsQueries.recordLoginLog({
          userId: 'adm-dyn-1',
          userName: 'Dynamic Admin',
          email: 'sysadmin@enterprise.in',
          userType: 'admin',
          role: 'admin',
          portal: 'admin',
        });
        await loginLogsQueries.recordLoginLog({
          userId: 'buy-dyn-1',
          userName: 'Buyer User',
          email: 'buyer@client.in',
          userType: 'buyer',
        });

        const cmOnly = await request(app).get('/api/login-logs?role=category_manager');
        expect(cmOnly.status).toBe(200);
        expect(cmOnly.body.logs).toHaveLength(1);
        expect(cmOnly.body.logs[0].email).toBe('cm.ops@enterprise.in');
        expect(cmOnly.body.logs[0].userType).toBe('category_manager');

        // Default CM query excludes admin logs automatically
        const cmDefault = await request(app).get('/api/login-logs');
        expect(cmDefault.status).toBe(200);
        expect(cmDefault.body.logs.some((l) => l.userType === 'admin')).toBe(false);

        // Admin token querying ?role=admin sees only admin logs
        const realAdminToken = authService.generateSessionToken({
          id: 'adm-dyn-1',
          uuid: 'adm-dyn-1',
          email: 'sysadmin@enterprise.in',
          role: 'admin',
        });
        const adminOnly = await request(app)
          .get('/api/login-logs?role=admin')
          .set('Authorization', `Bearer ${realAdminToken}`);
        expect(adminOnly.status).toBe(200);
        expect(adminOnly.body.logs).toHaveLength(1);
        expect(adminOnly.body.logs[0].email).toBe('sysadmin@enterprise.in');

        // Rejects invalid limit query with 400
        const invalidQuery = await request(app).get('/api/login-logs?limit=999999');
        expect(invalidQuery.status).toBe(400);
      });

      test('persists and syncs user_login_logs across SQLite storage and records admin audit on auth login/logout', async () => {
        const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
        const storeService = require('../src/services/storeService');
        const db = createD1SqliteDatabase();
        installD1Binding(db);
        const origNodeEnv = process.env.NODE_ENV;
        jest.restoreAllMocks();
        try {
          loginLogsQueries.inMemoryLogs.clear();
          const recorded = await loginLogsQueries.recordLoginLog({
            userId: 'cm-persisted-1',
            fullName: 'Persisted CM',
            email: 'persisted.cm@customdomain.org',
            role: 'category_manager',
            portal: 'category_manager',
            ipAddress: '10.0.0.2',
            userAgent: 'JestAgent/1.0',
          });
          await loginLogsQueries.recordLogoutLog({ email: 'persisted.cm@customdomain.org', logoutReason: 'MANUAL' });

          loginLogsQueries.inMemoryLogs.clear();
          await loginLogsQueries.syncDatabaseLogs(true, { role: 'category_manager' });
          const synced = await loginLogsQueries.listLoginLogs({ role: 'category_manager', syncDb: true });
          expect(synced.logs.some((l) => l.id === recorded.id && l.userType === 'category_manager')).toBe(true);

          // Test authController dynamic login & logout audit trail for admin vs category_manager
          const authController = require('../src/controllers/authController');
          const auditSpy = jest.spyOn(storeService, 'addAuditLogDurably').mockResolvedValue({ id: 'aud-1' });
          jest.spyOn(authService, 'authenticateWithPassword').mockResolvedValue({
            success: true,
            token: authService.generateSessionToken({ id: 'adm-1', email: 'lead.admin@custom.org', role: 'admin' }),
            user: { id: 'adm-1', email: 'lead.admin@custom.org', name: 'Lead Admin', role: 'admin', mobile: '+919999900001' },
          });

          const loginReq = {
            body: { email: 'lead.admin@custom.org', password: 'Password123!' },
            headers: { 'user-agent': 'AdminBrowser/2.0' },
            ip: '10.1.1.1',
          };
          const loginRes = { json: jest.fn(), status: jest.fn().mockReturnThis() };
          await authController.login(loginReq, loginRes, jest.fn());
          expect(auditSpy).toHaveBeenCalledWith(expect.objectContaining({
            userEmail: 'lead.admin@custom.org',
            userRole: 'admin',
          }));

          const admToken = authService.generateSessionToken({ id: 'adm-1', email: 'lead.admin@custom.org', name: 'Lead Admin', role: 'admin' });
          jest.spyOn(authService, 'revokeSessionToken').mockResolvedValue(true);
          const logoutReq = { headers: { authorization: `Bearer ${admToken}` }, body: { logoutReason: 'MANUAL' }, ip: '10.1.1.1' };
          const logoutRes = { json: jest.fn(), status: jest.fn().mockReturnThis() };
          await authController.logout(logoutReq, logoutRes, jest.fn());
          expect(auditSpy).toHaveBeenCalledTimes(2);

          // Non-crashing logout when audit persistence throws
          auditSpy.mockRejectedValueOnce(new Error('audit unavailable'));
          await expect(authController.logout(logoutReq, logoutRes, jest.fn())).resolves.not.toThrow();
        } finally {
          delete globalThis.__CF_ENV__;
          jest.restoreAllMocks();
          process.env.NODE_ENV = origNodeEnv;
        }
      });
    });
  });
});
