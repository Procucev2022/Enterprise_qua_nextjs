const request = require('supertest');
const app = require('../src/app');
const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const identityQueries = require('../src/db/identityQueries');
const authSessionQueries = require('../src/db/authSessionQueries');
const authService = require('../src/services/authService');
const storeService = require('../src/services/storeService');
const mailerService = require('../src/services/mailerService');
const adminAccountsQueries = require('../src/db/adminAccountsQueries');
const { ADMIN_ACCOUNT_MESSAGES, IDENTITY_MASTER_DATA } = require('../src/config/constants');
const { getTestToken } = require('./testHelpers');

describe('Admin Accounts Control Plane (/api/admin/accounts)', () => {
  const adminToken = getTestToken('admin', { id: 'admin-self-01', email: 'admin@procucev.com' });
  const buyerToken = getTestToken('buyer', { id: 'buyer-usr-01', email: 'buyer@client.com' });
  const vendorToken = getTestToken('vendor', { id: 'vendor-usr-01', email: 'vendor@supplier.com' });
  const cmToken = getTestToken('category_manager', { id: 'cm-usr-01', email: 'cm@procucev.com' });

  let isTokenRevokedSpy;

  beforeEach(() => {
    jest.restoreAllMocks();
    authSessionQueries.clearMemoryRevocations();
    isTokenRevokedSpy = jest.spyOn(authSessionQueries, 'isTokenRevoked').mockResolvedValue(false);
    jest.spyOn(storeService, 'addAuditLogDurably').mockResolvedValue({ id: 'audit-1' });
    jest.spyOn(mailerService, 'sendBuyerCredentialsEmail').mockResolvedValue({ sent: true, provider: 'gmail' });
    jest.spyOn(mailerService, 'sendVendorCredentialsEmail').mockResolvedValue({ sent: true, provider: 'gmail' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    authSessionQueries.clearMemoryRevocations();
  });

  describe('RBAC & No-Store Cache Enforcement', () => {
    test('rejects unauthenticated requests with 401 and non-admin roles with 403', async () => {
      const noAuth = await request(app).get('/api/admin/accounts');
      expect(noAuth.status).toBe(401);

      for (const token of [buyerToken, vendorToken, cmToken]) {
        const res = await request(app)
          .get('/api/admin/accounts')
          .set('Authorization', `Bearer ${token}`);
        expect(res.status).toBe(403);
      }
    });

    test('sets Cache-Control: no-store and rejects invalid query params', async () => {
      const res = await request(app)
        .get('/api/admin/accounts?role=invalid_role')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(res.status).toBe(400);
      expect(res.headers['cache-control']).toContain('no-store');
    });
  });

  describe('GET /api/admin/accounts (Single Source of Truth Parity)', () => {
    test('returns 503 when database storage is unconfigured across GET, POST, PATCH, DELETE', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      const getRes = await request(app).get('/api/admin/accounts').set('Authorization', `Bearer ${adminToken}`);
      const postRes = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'dbdown@co.com', phone: '9876543210' });
      const patchRes = await request(app)
        .patch('/api/admin/accounts/u-1/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      const delRes = await request(app)
        .delete('/api/admin/accounts/u-1')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(getRes.status).toBe(503);
      expect(postRes.status).toBe(503);
      expect(patchRes.status).toBe(503);
      expect(delRes.status).toBe(503);
    });

    test('forwards unexpected database errors on GET, POST, PATCH, and DELETE', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'query').mockRejectedValue(new Error('DB failure'));
      jest.spyOn(pool, 'rows').mockRejectedValue(new Error('DB rows failure'));

      const g = await request(app).get('/api/admin/accounts').set('Authorization', `Bearer ${adminToken}`);
      const p = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'err@co.com', phone: '9876543210' });
      const pt = await request(app)
        .patch('/api/admin/accounts/u-err/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetRole: 'vendor' });
      const dl = await request(app)
        .delete('/api/admin/accounts/u-err')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(g.status).toBe(500);
      expect(p.status).toBe(500);
      expect(pt.status).toBe(500);
      expect(dl.status).toBe(500);
    });

    test('queries live DB directly ensuring 1:1 count and normalized field parity', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const dbRows = [
        {
          id: 'u-buyer-1',
          username: 'buyer1@acme.com',
          email: 'buyer1@acme.com',
          full_name: 'Rohan Mehta',
          phone: '+919876543210',
          password: 'BuyerSecret#1',
          organization_name: 'Acme Industrial Ltd',
          org_uuid: 'org-1',
          created_ts: '2026-10-15T10:00:00.000Z',
          is_active: 1,
          role_name: 'ClientInitiator',
          address1: 'Plot 12, MIDC',
          city: 'Pune',
          state: 'Maharashtra',
        },
        {
          id: 'u-vendor-1',
          username: 'vendor1@bharat.com',
          email: 'vendor1@bharat.com',
          full_name: 'Kavita Rao',
          phone: '+919876543211',
          organization_name: 'Bharat Precision Components',
          org_uuid: 'org-2',
          created_ts: '2026-10-16T11:30:00.000Z',
          is_active: true,
          role_name: 'Vendor',
          address1: 'Peenya Industrial Area, Bengaluru, Karnataka',
          city: 'Bengaluru',
          state: 'Karnataka',
        },
      ];

      jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('AS buyers_count')) {
          return { rows: [{ buyers_count: 1, vendors_count: 1, rfqs_count: 7 }] };
        }
        if (sql.includes('SELECT COUNT(*) AS cnt')) {
          return { rows: [{ cnt: 2 }] };
        }
        return { rows: dbRows };
      });

      const res = await request(app)
        .get('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.headers['cache-control']).toContain('no-store');
      expect(res.body.counts).toEqual({
        buyersCount: 1,
        vendorsCount: 1,
        allAccountsCount: 2,
        rfqsCount: 7,
      });
      expect(res.body.counts.allAccountsCount).toBe(
        res.body.counts.buyersCount + res.body.counts.vendorsCount
      );
      expect(res.body.accounts).toHaveLength(res.body.counts.allAccountsCount);
      expect(res.body.accounts[0]).toEqual({
        id: 'u-buyer-1',
        companyName: 'Acme Industrial Ltd',
        name: 'Rohan Mehta',
        email: 'buyer1@acme.com',
        phone: '+919876543210',
        password: 'BuyerSecret#1',
        address: 'Plot 12, MIDC, Pune, Maharashtra',
        registerDate: '2026-10-15T10:00:00.000Z',
        role: 'buyer',
        status: 'Active',
        organizationId: 'org-1',
      });
      expect(res.body.accounts[1].role).toBe('vendor');
      expect(res.body.accounts[1].password).toBe('');
      expect(res.body.accounts[1].address).toBe('Peenya Industrial Area, Bengaluru, Karnataka');
    });

    test('supports sorting by exact password and returns password on create and role conversion', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('AS buyers_count')) {
          return { rows: [{ buyers_count: 1, vendors_count: 0, rfqs_count: 0 }] };
        }
        expect(sql).toContain("coalesce(u.password, '') ASC");
        return {
          rows: [
            {
              id: 'u-pass-1',
              email: 'pass@acme.com',
              password: 'Exact#Password99',
              role_name: 'ClientInitiator',
              is_active: 1,
            },
          ],
        };
      });

      const listRes = await request(app)
        .get('/api/admin/accounts?sortBy=password&sortOrder=asc')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.accounts[0].password).toBe('Exact#Password99');
      expect(querySpy).toHaveBeenCalled();

      jest.spyOn(adminAccountsQueries, 'checkDuplicateEmailOrPhone').mockResolvedValue({
        emailConflict: false,
        phoneConflict: false,
      });
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-uuid');
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(pool, 'withTransaction').mockImplementation(async (cb) =>
        cb({ query: jest.fn().mockResolvedValue({ rows: [] }) })
      );
      const created = await adminAccountsQueries.createAdminAccount(
        {
          role: 'buyer',
          email: 'livepass@acme.com',
          phone: '9876500011',
          password: 'LiveExactPass#1',
        },
        'admin@procucev.com'
      );
      expect(created.account.password).toBe('LiveExactPass#1');
    });

    test('supports SQL search, role filter, sort column, and large-DB pagination', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const querySpy = jest.spyOn(pool, 'query').mockImplementation(async (sql, params, options) => {
        if (sql.includes('AS buyers_count')) {
          expect(options).toEqual(expect.objectContaining({ useCache: true, tag: 'user' }));
          return { rows: [{ buyers_count: 1000, vendors_count: 3000, rfqs_count: 42 }] };
        }
        expect(sql).toContain('COUNT(*) OVER() AS total_count');
        expect(params).toEqual(expect.arrayContaining(['acme', 'acme\uffff']));
        return {
          rows: [
            {
              id: 'u-b-9',
              username: 'ops@acme.com',
              email: 'ops@acme.com',
              full_name: 'Ops Team',
              phone: '+919000000001',
              organization_name: 'Acme Motors',
              created_ts: '2026-11-01T00:00:00.000Z',
              is_active: 0,
              role_name: 'ClientInitiator',
              total_count: 15,
            },
          ],
        };
      });

      const res = await request(app)
        .get('/api/admin/accounts?role=buyer&search=Acme&sortBy=companyName&sortOrder=asc&limit=10&offset=5')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.totalMatching).toBe(15);
      expect(res.body.hasMore).toBe(true);
      expect(res.body.accounts[0].status).toBe('Inactive');
      expect(querySpy).toHaveBeenCalled();
    });
  });

  describe('POST /api/admin/accounts (Create Buyer or Vendor)', () => {
    test('rejects missing required fields via centralized schema validation', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const res = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'not-an-email', phone: '123' });

      expect(res.status).toBe(400);
      expect(res.body.details).toHaveProperty('email');
      expect(res.body.details).toHaveProperty('phone');
    });

    test('enforces composite (email + phone) uniqueness while allowing same email with different phone or same phone with different email', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const existingUsers = [
        { uuid: 'dup-1', username: 'dup@company.com', email: 'dup@company.com', phone: '+919876500000' },
      ];
      jest.spyOn(pool, 'rows').mockImplementation(async (_sql, params) => {
        const [lookupEmail, lookupPhone] = params || [];
        return existingUsers.filter(
          (u) => u.username.toLowerCase() === String(lookupEmail).toLowerCase() && u.phone === lookupPhone
        );
      });

      // Same email + same phone -> 409 Conflict (only one buyer or vendor account allowed)
      const bothRes = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'dup@company.com', phone: '9876500000' });
      expect(bothRes.status).toBe(409);
      expect(bothRes.body.error).toBe(ADMIN_ACCOUNT_MESSAGES.EMAIL_AND_PHONE_EXIST);

      jest.spyOn(identityQueries, 'resolveMasterUuid').mockImplementation(async (table) => {
        if (table === 'role') return 'role-id';
        if (table === 'org_types') return 'orgtype-id';
        return 'status-id';
      });
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 2, vendors_count: 2, rfqs_count: 5 }],
      });

      // Same email + different phone -> 201 Created (separate account + vendor credentials email)
      const sameEmailDiffPhoneRes = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'vendor', email: 'dup@company.com', phone: '9381877777', password: 'InitPass@123' });
      expect(sameEmailDiffPhoneRes.status).toBe(201);
      expect(sameEmailDiffPhoneRes.body.credentialsEmailSent).toBe(true);
      expect(mailerService.sendVendorCredentialsEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'dup@company.com',
          contactPhone: '+919381877777',
          tempPassword: 'InitPass@123',
          mailboxChannel: 'notifications',
        })
      );

      // Same phone + different email -> 201 Created (separate account + buyer credentials email)
      const samePhoneDiffEmailRes = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'fresh@company.com', phone: '+919876500000' });
      expect(samePhoneDiffEmailRes.status).toBe(201);
      expect(samePhoneDiffEmailRes.body.credentialsEmailSent).toBe(true);
      expect(mailerService.sendBuyerCredentialsEmail).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'fresh@company.com',
          contactPhone: '+919876500000',
          mobileNumber: '+919876500000',
          mailboxChannel: 'notifications',
        })
      );
    });

    test('dispatches credentials email gracefully when mailer fails without failing account creation', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-id');
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 1, vendors_count: 0, rfqs_count: 0 }],
      });
      mailerService.sendBuyerCredentialsEmail.mockRejectedValueOnce(new Error('SMTP down'));

      const res = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'buyer', email: 'mailfail@company.com', phone: '9876501111' });

      expect(res.status).toBe(201);
      expect(res.body.credentialsEmailSent).toBe(false);
    });

    test('mailerService.sendVendorCredentialsEmail and sendBuyerCredentialsEmail route through configured notification sender without hardcoding', async () => {
      mailerService.sendVendorCredentialsEmail.mockRestore();
      mailerService.sendBuyerCredentialsEmail.mockRestore();
      const origSmtpFrom = process.env.SMTP_FROM;
      const origNotifEmail = process.env.NOTIFICATIONS_EMAIL_ADDRESS;
      process.env.SMTP_FROM = 'rfq@procucev.com';
      process.env.NOTIFICATIONS_EMAIL_ADDRESS = 'notificationsprocucev@gmail.com';
      try {
        const vendorMsg = mailerService.buildVendorOnboardingEmail({
          to: 'vendor@acme.com',
          recipientName: 'Acme Vendor',
          buyerOrganizationName: 'Procucev Enterprise',
          vendorCode: 'v-123',
          tempPassword: 'Temp@123456',
          contactPhone: '+919381877777',
          mailboxChannel: 'notifications',
        });
        expect(vendorMsg.from).toBe('"Procucev Enterprise" <notificationsprocucev@gmail.com>');
        expect(vendorMsg.replyTo).toBe('notificationsprocucev@gmail.com');

        const buyerMsg = mailerService.buildBuyerCredentialsEmail({
          to: 'buyer@acme.com',
          recipientName: 'Acme Buyer',
          tempPassword: 'Temp@123456',
          contactPhone: '+919381877777',
          mailboxChannel: 'notifications',
        });
        expect(buyerMsg.from).toBe('"Procucev Enterprise" <notificationsprocucev@gmail.com>');
        expect(buyerMsg.replyTo).toBe('notificationsprocucev@gmail.com');

        const result = await mailerService.sendVendorCredentialsEmail({
          to: 'vendor@acme.com',
          recipientName: 'Acme Vendor',
          buyerOrganizationName: 'Procucev Enterprise',
          vendorCode: 'v-123',
          tempPassword: 'Temp@123456',
          contactPhone: '+919381877777',
          mailboxChannel: 'notifications',
        });
        expect(result).toEqual(expect.objectContaining({ sent: false }));
      } finally {
        if (origSmtpFrom === undefined) delete process.env.SMTP_FROM;
        else process.env.SMTP_FROM = origSmtpFrom;
        if (origNotifEmail === undefined) delete process.env.NOTIFICATIONS_EMAIL_ADDRESS;
        else process.env.NOTIFICATIONS_EMAIL_ADDRESS = origNotifEmail;
      }
    });

    test('creates buyer via D1 db.batch without BEGIN TRANSACTION and records audit entry', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockImplementation(async (table) => {
        if (table === 'role') return 'role-client-initiator';
        if (table === 'org_types') return 'orgtype-client';
        return 'status-client-new';
      });

      const fakeD1 = { prepare: jest.fn(), batch: jest.fn() };
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(fakeD1);
      const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 2, vendors_count: 1, rfqs_count: 5 }],
      });

      storeService.buyerAccounts = [];
      const res = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          role: 'buyer',
          email: 'newbuyer@tata.com',
          phone: '9876543219',
          address: 'Worli, Mumbai, Maharashtra',
        });

      expect(res.status).toBe(201);
      expect(batchSpy).toHaveBeenCalledTimes(1);
      const [, stmts] = batchSpy.mock.calls[0];
      expect(stmts.map((s) => s.text).join('\n')).not.toMatch(/BEGIN TRANSACTION/i);
      expect(stmts.some((s) => s.text.includes('INSERT INTO buyer_accounts'))).toBe(true);
      expect(res.body.account.role).toBe('buyer');
      expect(res.body.account.companyName).toBe('Tata');
      expect(res.body.counts).toEqual({
        buyersCount: 2,
        vendorsCount: 1,
        allAccountsCount: 3,
        rfqsCount: 5,
      });
      expect(storeService.addAuditLogDurably).toHaveBeenCalledWith(
        expect.objectContaining({ category: 'ADMIN_ACCOUNT_CONTROL' })
      );
      expect(storeService.buyerAccounts.some((b) => b.corporateEmail === 'newbuyer@tata.com')).toBe(true);
    });

    test('creates vendor via PostgreSQL transaction when D1 is absent', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
      jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockImplementation(async (table, _c, val) => {
        expect(val).toBe(
          table === 'role'
            ? IDENTITY_MASTER_DATA.VENDOR_ROLE_NAME
            : table === 'org_types'
              ? IDENTITY_MASTER_DATA.VENDOR_ORG_TYPE
              : IDENTITY_MASTER_DATA.VENDOR_STATUS
        );
        return `uuid-${table}`;
      });

      const txQueries = [];
      jest.spyOn(pool, 'withTransaction').mockImplementation(async (fn) => {
        const client = {
          query: async (sql, params) => {
            txQueries.push({ sql, params });
            return { rows: [], rowCount: 1 };
          },
        };
        return fn(client);
      });
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 1, vendors_count: 2, rfqs_count: 5 }],
      });

      storeService.vendors = [];
      storeService.vendorsTotal = 1;
      const res = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          role: 'vendor',
          email: 'newvendor@gmail.com',
          phone: '+919876543222',
          companyName: 'Zenith Valves',
          name: 'Suresh',
          address: 'Rajkot',
          password: 'Password@123',
        });

      expect(res.status).toBe(201);
      expect(txQueries.some((q) => q.sql.includes('INSERT INTO vendors'))).toBe(true);
      expect(res.body.account.role).toBe('vendor');
      expect(storeService.vendorsTotal).toBe(2);
      expect(storeService.vendors.some((v) => v.email === 'newvendor@gmail.com')).toBe(true);
    });
  });

  describe('PATCH /api/admin/accounts/:id/convert-role (Atomic Buyer <-> Vendor Switch + Session Revocation)', () => {
    test('returns 404 for unknown account and 403 for staff account', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([]);
      const missingRes = await request(app)
        .patch('/api/admin/accounts/missing-id/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(missingRes.status).toBe(404);

      jest.spyOn(pool, 'rows').mockResolvedValueOnce([
        {
          id: 'staff-1',
          username: 'cm@procucev.com',
          role_name: 'CategoryManager',
          is_active: 1,
        },
      ]);
      const staffRes = await request(app)
        .patch('/api/admin/accounts/staff-1/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(staffRes.status).toBe(403);
    });

    test('atomically switches buyer -> vendor via D1 batch without BEGIN TRANSACTION and revokes prior JWTs', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const userId = 'usr-conv-buyer-1';
      const oldUserJwt = authService.generateSessionToken({
        id: userId,
        email: 'switch@acme.com',
        name: 'Switch User',
        role: 'buyer',
        orgId: 'org-switch-1',
      });

      jest.spyOn(pool, 'rows').mockImplementation(async (sql) => {
        if (sql.includes('FROM "user" u')) {
          return [{
            id: userId,
            username: 'switch@acme.com',
            email: 'switch@acme.com',
            full_name: 'Switch User',
            phone: '+919988776655',
            password: 'SwitchUser#Exact1',
            organization_name: 'Switch Corp',
            org_uuid: 'org-switch-1',
            created_ts: '2026-10-01T00:00:00.000Z',
            is_active: 1,
            role_name: 'ClientInitiator',
          }];
        }
        if (sql.includes('FROM buyer_accounts')) {
          return [{ raw: JSON.stringify({ id: userId, companyName: 'Switch Corp', address: 'Delhi' }) }];
        }
        return [];
      });

      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-uuid');
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 4, vendors_count: 6, rfqs_count: 10 }],
      });

      storeService.buyerAccounts = [
        { id: userId, corporateEmail: 'switch@acme.com' },
        { id: 'keep-buyer-2', corporateEmail: 'other@buyer.com' },
      ];
      storeService.vendors = [{ id: 'keep-vendor-9', email: 'other@vendor.com' }];
      storeService.vendorsTotal = 5;

      const res = await request(app)
        .patch(`/api/admin/accounts/${userId}/convert-role`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetRole: 'vendor' });

      expect(res.status).toBe(200);
      expect(res.body.account.role).toBe('vendor');
      expect(res.body.account.password).toBe('SwitchUser#Exact1');
      expect(res.body.counts).toEqual({
        buyersCount: 4,
        vendorsCount: 6,
        allAccountsCount: 10,
        rfqsCount: 10,
      });

      const [, stmts] = batchSpy.mock.calls[0];
      const joinedSql = stmts.map((s) => s.text).join('\n');
      expect(joinedSql).not.toMatch(/BEGIN TRANSACTION/i);
      expect(joinedSql).toContain('UPDATE "user"');
      expect(joinedSql).toContain('UPDATE organization');
      expect(joinedSql).toContain('DELETE FROM buyer_accounts');
      expect(joinedSql).toContain('INSERT INTO vendors');
      expect(joinedSql).toContain('INSERT INTO auth_revoked_tokens');

      expect(storeService.buyerAccounts).toHaveLength(1);
      expect(storeService.vendors).toHaveLength(2);
      expect(storeService.vendorsTotal).toBe(6);

      // Verify pre-conversion JWT is revoked by the harness barrier immediately
      isTokenRevokedSpy.mockRestore();
      const checkOld = await authService.assertSessionActive(oldUserJwt);
      expect(checkOld.valid).toBe(false);

      const newPostConversionJwt = authService.generateSessionToken({
        id: userId,
        email: 'switch@acme.com',
        name: 'Switch User',
        role: 'vendor',
        orgId: 'org-switch-1',
      });
      const checkNew = await authService.assertSessionActive(newPostConversionJwt);
      expect(checkNew.valid).toBe(true);
    });

    test('atomically switches vendor -> buyer and rejects matching targetRole', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const userId = 'usr-conv-vendor-2';
      jest.spyOn(pool, 'rows').mockImplementation(async (sql) => {
        if (sql.includes('FROM "user" u')) {
          return [{
            id: userId,
            username: 'v2b@acme.com',
            email: 'v2b@acme.com',
            full_name: 'Vendor Two',
            phone: '+919988776600',
            organization_name: 'V2B Supplies',
            org_uuid: 'org-v2b-1',
            created_ts: '2026-10-02T00:00:00.000Z',
            is_active: 1,
            role_name: 'Vendor',
          }];
        }
        if (sql.includes('FROM vendors')) {
          return [{ raw: JSON.stringify({ id: userId, companyName: 'V2B Supplies', location: 'Surat' }) }];
        }
        return [];
      });

      const sameRoleRes = await request(app)
        .patch(`/api/admin/accounts/${userId}/convert-role`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetRole: 'vendor' });
      expect(sameRoleRes.status).toBe(400);

      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-uuid');
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 5, vendors_count: 5, rfqs_count: 10 }],
      });

      storeService.vendors = [{ id: userId, email: 'v2b@acme.com' }];
      storeService.vendorsTotal = 6;
      storeService.buyerAccounts = [];

      const okRes = await request(app)
        .patch(`/api/admin/accounts/${userId}/convert-role`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(okRes.status).toBe(200);
      expect(okRes.body.account.role).toBe('buyer');
      const [, stmts] = batchSpy.mock.calls[0];
      expect(stmts.some((s) => s.text.includes('DELETE FROM vendors'))).toBe(true);
      expect(stmts.some((s) => s.text.includes('INSERT INTO buyer_accounts'))).toBe(true);
      expect(storeService.buyerAccounts).toHaveLength(1);
      expect(storeService.vendorsTotal).toBe(5);
    });
  });

  describe('DELETE /api/admin/accounts/:id', () => {
    test('blocks self-deletion of the signed-in admin account with 403', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const res = await request(app)
        .delete('/api/admin/accounts/usr-admin-001')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error).toBe(ADMIN_ACCOUNT_MESSAGES.CANNOT_DELETE_SELF);
    });

    test('deletes buyer/vendor atomically, revokes active sessions, syncs memory, and logs audit', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValue([
        {
          id: 'usr-del-1',
          username: 'todelete@corp.com',
          email: 'todelete@corp.com',
          full_name: 'Delete Me',
          phone: '+919111222333',
          organization_name: 'Delete Corp',
          org_uuid: 'org-del-1',
          created_ts: '2026-10-03T00:00:00.000Z',
          is_active: 1,
          role_name: 'ClientInitiator',
        },
      ]);

      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      const batchSpy = jest.spyOn(d1Bridge, 'batchD1').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 3, vendors_count: 5, rfqs_count: 10 }],
      });

      storeService.buyerAccounts = [{ id: 'usr-del-1', corporateEmail: 'todelete@corp.com' }];
      const deletedToken = authService.generateSessionToken({
        id: 'usr-del-1',
        email: 'todelete@corp.com',
        name: 'Delete Me',
        role: 'buyer',
        orgId: 'org-del-1',
      });

      const res = await request(app)
        .delete('/api/admin/accounts/usr-del-1')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.removedId).toBe('usr-del-1');
      expect(res.body.counts).toEqual({
        buyersCount: 3,
        vendorsCount: 5,
        allAccountsCount: 8,
        rfqsCount: 10,
      });
      const [, stmts] = batchSpy.mock.calls[0];
      expect(stmts.some((s) => s.text.includes('DELETE FROM "user" WHERE uuid = $1'))).toBe(true);
      expect(storeService.buyerAccounts).toHaveLength(0);
      expect(storeService.addAuditLogDurably).toHaveBeenCalled();

      isTokenRevokedSpy.mockRestore();
      await expect(authService.assertSessionActive(deletedToken)).resolves.toMatchObject({
        valid: false,
      });
    });

    test('returns 404 when deleting nonexistent account and 403 for staff account', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([]);
      const missing = await request(app)
        .delete('/api/admin/accounts/nonexistent')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(missing.status).toBe(404);

      jest.spyOn(pool, 'rows').mockResolvedValueOnce([
        { id: 'cm-staff-9', username: 'cm@procucev.com', role_name: 'CategoryManager', is_active: 1 },
      ]);
      const staff = await request(app)
        .delete('/api/admin/accounts/cm-staff-9')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(staff.status).toBe(403);

      // Self-email match when id differs from req.user.sub
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([
        { id: 'other-id-with-admin-email', username: 'admin@procucev.com', role_name: 'ClientInitiator', is_active: 1 },
      ]);
      const selfEmail = await request(app)
        .delete('/api/admin/accounts/other-id-with-admin-email')
        .set('Authorization', `Bearer ${adminToken}`)
        .set('cf-connecting-ip', '10.1.2.3');
      expect(selfEmail.status).toBe(403);
    });
  });

  describe('User Revocation Persistence & Query Edge Cases', () => {
    test('handles blank/invalid params, PG transactions on convert/delete, and empty fallback paths', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

      const emptyPatch = await request(app)
        .patch('/api/admin/accounts/%20/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({});
      expect(emptyPatch.status).toBe(400);

      const badRolePatch = await request(app)
        .patch('/api/admin/accounts/usr-1/convert-role')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ targetRole: 'admin' });
      expect(badRolePatch.status).toBe(400);

      const emptyDel = await request(app)
        .delete('/api/admin/accounts/%20')
        .set('Authorization', `Bearer ${adminToken}`);
      expect(emptyDel.status).toBe(400);

      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue(null);
      jest.spyOn(d1Bridge, 'getD1HttpClient').mockReturnValue(null);
      const pgQueries = [];
      jest.spyOn(pool, 'withTransaction').mockImplementation(async (fn) => {
        const client = {
          query: async (sql, params) => {
            pgQueries.push({ sql, params });
            return { rows: [], rowCount: 1 };
          },
        };
        return fn(client);
      });
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('pg-master-uuid');
      jest.spyOn(pool, 'rows').mockResolvedValue([]);

      const pgConv = await adminAccountsQueries.convertAdminAccountRole({
        account: {
          id: 'pg-u-1',
          email: 'pgbuyer@corp.com',
          companyName: '',
          name: '',
          phone: '',
          address: 'Noida, UP, 201301',
          registerDate: '2026-09-01',
          role: 'buyer',
          organizationId: null,
        },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(pgConv.account.role).toBe('vendor');
      expect(pgQueries.some((q) => q.sql.includes('INSERT INTO vendors'))).toBe(true);

      // Invalid JSON raw + pre-seeded object raw on convertAdminAccountRole + convert PATCH without explicit targetRole
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([{ raw: '{bad-json' }]);
      await adminAccountsQueries.convertAdminAccountRole({
        account: { id: 'pg-u-2', email: 'u2@corp.com', companyName: '', name: '', phone: '', address: '', registerDate: '', role: 'buyer', organizationId: null },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });

      jest.spyOn(pool, 'rows').mockResolvedValueOnce([{ raw: { companyName: 'Parsed Co', contactPerson: 'Sam' } }]);
      await adminAccountsQueries.convertAdminAccountRole({
        account: { id: 'pg-u-3', email: 'u3@corp.com', companyName: '', name: '', phone: '', address: '', registerDate: '', role: 'vendor', organizationId: 'org-3' },
        targetRole: 'buyer',
        actorEmail: 'admin@procucev.com',
      });

      const autoToggleToken = authService.generateSessionToken({ id: 'adm-noname', email: 'admin-noname@procucev.com', role: 'admin' });
      jest.spyOn(pool, 'query').mockResolvedValue({
        rows: [{ buyers_count: 1, vendors_count: 2, rfqs_count: 3 }],
      });
      jest.spyOn(pool, 'rows')
        .mockResolvedValueOnce([{ id: 'u-auto-1', username: 'auto@corp.com', role_name: 'ClientInitiator', is_active: 1 }])
        .mockResolvedValueOnce([]);
      storeService.buyerAccounts = [{ id: 'keep-buyer', corporateEmail: 'keep@corp.com' }];
      storeService.vendors = [{ id: 'keep-vendor', email: 'vkeep@corp.com' }];
      storeService.vendorsTotal = 1;
      const autoPatch = await request(app)
        .patch('/api/admin/accounts/u-auto-1/convert-role')
        .set('Authorization', `Bearer ${autoToggleToken}`)
        .send({});
      expect(autoPatch.status).toBe(200);
      expect(autoPatch.body.account.role).toBe('vendor');
      expect(storeService.vendorsTotal).toBe(2);

      // Non-array storeService fallback on delete
      storeService.buyerAccounts = null;
      storeService.vendors = null;
      storeService.vendorsTotal = null;
      jest.spyOn(pool, 'rows').mockResolvedValueOnce([{ id: 'u-auto-1', username: 'auto@corp.com', role_name: 'Vendor', is_active: 1 }]);
      const delNoArray = await request(app)
        .delete('/api/admin/accounts/u-auto-1')
        .set('Authorization', `Bearer ${autoToggleToken}`);
      expect(delNoArray.status).toBe(200);

      const pgDel = await adminAccountsQueries.deleteAdminAccount({
        account: { id: 'pg-u-1', email: 'pgbuyer@corp.com', role: 'vendor' },
      });
      expect(pgDel.removedId).toBe('pg-u-1');
    });

    test('query helpers handle role vendor filter, large DB default cap, invalid JSON, duplicate check without phone, and master data errors', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
      expect(await adminAccountsQueries.getLiveAdminCounts()).toEqual({
        buyersCount: 0,
        vendorsCount: 0,
        allAccountsCount: 0,
        rfqsCount: 0,
      });
      expect(await adminAccountsQueries.findAccountById('')).toBeNull();
      expect(await adminAccountsQueries.checkDuplicateEmailOrPhone('x@y.com', '')).toEqual({
        emailConflict: false,
        phoneConflict: false,
        existingUser: null,
      });
      jest.spyOn(pool, 'hasStorage').mockReturnValueOnce(true).mockReturnValueOnce(true);
      jest.spyOn(identityQueries, 'findUserByEmailAndPhone').mockResolvedValueOnce({
        uuid: 'u-same-pair',
        email: 'x@y.com',
        mobile: '+919000000001',
      });
      expect(await adminAccountsQueries.checkDuplicateEmailOrPhone('x@y.com', '+919000000001')).toEqual({
        emailConflict: true,
        phoneConflict: true,
        existingUser: expect.objectContaining({ uuid: 'u-same-pair' }),
      });
      jest.spyOn(identityQueries, 'findUserByEmail').mockResolvedValueOnce({
        uuid: 'u-email-only',
        email: 'x@y.com',
      });
      expect(await adminAccountsQueries.checkDuplicateEmailOrPhone('x@y.com', '')).toEqual({
        emailConflict: true,
        phoneConflict: false,
        existingUser: expect.objectContaining({ uuid: 'u-email-only' }),
      });

      expect(adminAccountsQueries.parseAddressParts('')).toEqual({ address1: '', city: '', state: '' });
      expect(adminAccountsQueries.parseAddressParts('Jaipur')).toEqual({ address1: 'Jaipur', city: 'Jaipur', state: '' });
      expect(adminAccountsQueries.parseAddressParts('A, Jaipur, Rajasthan')).toEqual({
        address1: 'A, Jaipur, Rajasthan',
        city: 'Jaipur',
        state: 'Rajasthan',
      });
      expect(adminAccountsQueries.deriveCompanyName('ops@gmail.com')).toBe('ops Enterprises');
      expect(adminAccountsQueries.deriveCompanyName('plain-local', '')).toBe('plain-local Enterprises');
      expect(adminAccountsQueries.mapAccountRow(null)).toBeNull();
      expect(adminAccountsQueries.mapAccountRow({
        id: 'u-legacy',
        username: 'Legacy@Corp.com',
        role_name: 'Vendor',
        org_phone: '9988776655',
        is_active: 0,
      })).toMatchObject({
        email: 'legacy@corp.com',
        phone: '9988776655',
        status: 'Inactive',
        role: 'vendor',
      });
      expect(adminAccountsQueries.mapRoleToPortalSlug(null)).toBeNull();
      expect(adminAccountsQueries.formatAccountAddress(null)).toBe('');

      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('AS buyers_count')) {
          return { rows: [{ buyers_count: 1500, vendors_count: 1500, rfqs_count: 3 }] };
        }
        return { rows: [] };
      });
      const buyerList = await adminAccountsQueries.listAdminAccounts({ role: 'buyer', sortBy: 'unknownField', sortOrder: 'asc' });
      expect(buyerList.counts.buyersCount).toBe(1500);
      const vendorList = await adminAccountsQueries.listAdminAccounts({ role: 'vendor', sortBy: 'email', sortOrder: 'asc' });
      expect(vendorList.counts.vendorsCount).toBe(1500);
      const largeAll = await adminAccountsQueries.listAdminAccounts({ role: 'all' });
      expect(largeAll.counts.allAccountsCount).toBe(3000);

      jest.spyOn(pool, 'query').mockResolvedValueOnce({ rows: [] });
      expect(await adminAccountsQueries.getLiveAdminCounts()).toEqual({
        buyersCount: 0,
        vendorsCount: 0,
        allAccountsCount: 0,
        rfqsCount: 0,
      });

      jest.spyOn(pool, 'rows').mockResolvedValue([{ uuid: 'u-dup-u', username: 'clean@acme.com', email: null, phone: null }]);
      const dupUsername = await adminAccountsQueries.checkDuplicateEmailOrPhone('clean@acme.com', '');
      expect(dupUsername.emailConflict).toBe(true);
      expect(dupUsername.phoneConflict).toBe(false);

      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue(null);
      await expect(
        adminAccountsQueries.createAdminAccount({ role: 'buyer', email: 'fail@acme.com', phone: '9876543210' })
      ).rejects.toThrow(/Required master data/);
    });

    test('real revokeUserSessions & isTokenRevoked enforce timestamp barrier via SQL', async () => {
      if (isTokenRevokedSpy) isTokenRevokedSpy.mockRestore();
      const realSessionQueries = authSessionQueries.__real || authSessionQueries;
      const nowMs = Date.now();
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({ rows: [], rowCount: 1 });
      await expect(realSessionQueries.revokeUserSessions('u-rev-1', nowMs, 60000)).resolves.toBe(true);
      expect(querySpy).toHaveBeenCalledTimes(2);

      realSessionQueries.clearMemoryRevocations();
      jest.spyOn(pool, 'rows').mockResolvedValue([
        {
          signature: 'USER_REVOKE:u-rev-1',
          revoked_at: new Date(nowMs).toISOString(),
          expires_at: new Date(nowMs + 60000).toISOString(),
        },
      ]);

      await expect(
        realSessionQueries.isTokenRevoked('sig-old', { userId: 'u-rev-1', issuedAtMs: nowMs - 500 })
      ).resolves.toBe(true);
      await expect(
        realSessionQueries.isTokenRevoked('sig-new', { userId: 'u-rev-1', issuedAtMs: nowMs + 1000 })
      ).resolves.toBe(false);
    });

    test('uses indexed fast-path filters for phone digits, +91/non-+91, @domain, middle-word, and short searches', async () => {
      const userSearchTextQueries = require('../src/db/userSearchTextQueries');
      jest.spyOn(userSearchTextQueries, 'isUserSearchTextReady').mockResolvedValue(false);
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const calls = [];
      jest.spyOn(pool, 'query').mockImplementation(async (sql, params, options) => {
        calls.push({ sql, params, options });
        if (sql.includes('AS buyers_count')) {
          return { rows: [{ buyers_count: 1000, vendors_count: 3000, rfqs_count: 10 }] };
        }
        return { rows: [] };
      });

      const phoneRes = await adminAccountsQueries.listAdminAccounts({ search: '9391877013' });
      expect(phoneRes.totalMatching).toBe(0);
      expect(calls[1].params).toEqual([
        '9391877013',
        '9391877013\uffff',
        '+9391877013',
        '+9391877013\uffff',
        '+919391877013',
        '+919391877013\uffff',
        '%9391877013%',
        250,
        0,
      ]);
      expect(calls[1].options.d1Text).toContain('u.phone >= $1 AND u.phone < $2');
      expect(calls[1].options.d1Text).toContain('u.phone >= $5 AND u.phone < $6');

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: '+9876543234567' });
      expect(calls[1].params).toEqual(
        expect.arrayContaining(['9876543234567', '+9876543234567', '6543234567'])
      );

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: 'buyer@acme.com' });
      expect(calls[1].params).toEqual(['buyer@acme.com', 'buyer@acme.com\uffff', '%buyer@acme.com%', 250, 0]);
      expect(calls[1].options.d1Text).toContain('u.email >= $1 COLLATE NOCASE AND u.email < $2 COLLATE NOCASE');

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: '@procucev.com' });
      expect(calls[1].params).toEqual(['@procucev.com', '@procucev.com\uffff', '%@procucev.com%', 250, 0]);
      expect(calls[1].options.d1Text).toContain("lower(coalesce(u.email, '')) LIKE $3");

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: 'solutions' });
      expect(calls[1].params).toEqual(['solutions', 'solutions\uffff', '%solutions%', 250, 0]);
      expect(calls[1].options.d1Text).toContain("lower(coalesce(o.organization_name, '')) LIKE $3");

      // When user_search_text backfill is ready on D1, search uses user_search_text + phone_last10/phone_digits
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      jest.spyOn(userSearchTextQueries, 'isUserSearchTextReady').mockResolvedValue(true);
      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: 'solutions' });
      expect(calls[1].options.d1Text).toContain('user_search_text AS s CROSS JOIN "user" u');
      expect(calls[1].options.d1Text).toContain('instr(s.search_text, $1) > 0');

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: '+919808494950' });
      expect(calls[1].options.d1Text).toContain('u.phone_last10 =');
      expect(calls[1].options.d1Text).toContain('u.phone_digits >=');

      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: 'a' });
      expect(calls[1].params).toEqual([250, 0]);
      expect(calls[1].options.d1Text).not.toContain('COUNT(*) OVER()');

      // Non-blocking readiness check fallback when isUserSearchTextReady rejects
      jest.spyOn(userSearchTextQueries, 'isUserSearchTextReady').mockRejectedValueOnce(new Error('probe failed'));
      calls.length = 0;
      await adminAccountsQueries.listAdminAccounts({ search: 'solutions' });
      expect(calls[1].options.d1Text).toContain("lower(coalesce(o.organization_name, '')) LIKE $3");
    });

    test('D1 EXPLAIN QUERY PLAN uses user/org indexes for phone, email, and default listing', () => {
      let DatabaseSync;
      try {
        ({ DatabaseSync } = require('node:sqlite'));
      } catch {
        return;
      }
      const fs = require('fs');
      const path = require('path');
      const migration0057 = fs.readFileSync(
        path.resolve(__dirname, '../src/db/migrations/0057_d1_admin_accounts_access_paths.d1.sql'),
        'utf8'
      );
      const db = new DatabaseSync(':memory:');
      db.exec(`
        CREATE TABLE role (uuid TEXT PRIMARY KEY, role_name TEXT NOT NULL);
        CREATE TABLE organization (uuid TEXT PRIMARY KEY, organization_name TEXT, organization_phonenumber TEXT, address1 TEXT, city TEXT, state TEXT, pincode TEXT, zip_code TEXT, country TEXT);
        CREATE TABLE "user" (uuid TEXT PRIMARY KEY, username TEXT, email TEXT, full_name TEXT, first_name TEXT, phone TEXT, organization_name TEXT, org_uuid TEXT, role_uuid TEXT, created_ts TEXT, is_active INTEGER DEFAULT 1);
        CREATE INDEX idx_user_phone ON "user" (phone);
        CREATE INDEX idx_user_email_nocase ON "user" (email COLLATE NOCASE);
        CREATE INDEX idx_organization_name_nocase ON organization (organization_name COLLATE NOCASE);
        ${migration0057}
      `);
      const phonePlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u WHERE u.phone >= ? AND u.phone < ? LIMIT 250'
      ).all('9391877013', '9391877013\uffff').map((r) => r.detail).join(' | ');
      expect(phonePlan).toContain('idx_user_phone');
      expect(phonePlan).not.toContain('SCAN u');

      const emailPlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u WHERE u.email >= ? COLLATE NOCASE AND u.email < ? COLLATE NOCASE LIMIT 250'
      ).all('ops@acme.com', 'ops@acme.com\uffff').map((r) => r.detail).join(' | ');
      expect(emailPlan).toContain('idx_user_email_nocase');
      expect(emailPlan).not.toContain('SCAN u');

      const fullNamePlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u WHERE u.full_name >= ? COLLATE NOCASE AND u.full_name < ? COLLATE NOCASE LIMIT 250'
      ).all('ops', 'ops\uffff').map((r) => r.detail).join(' | ');
      expect(fullNamePlan).toContain('idx_user_full_name_nocase');
      expect(fullNamePlan).not.toContain('SCAN u');

      const listPlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u ORDER BY u.created_ts DESC, u.uuid ASC LIMIT 250'
      ).all().map((r) => r.detail).join(' | ');
      expect(listPlan).toContain('idx_user_created_ts');
      expect(listPlan).not.toContain('USE TEMP B-TREE FOR ORDER BY');
    });

    test('normalizes canonical 10-digit phone variants, deduplicates cross-role buyer/vendor rows, and invalidates KPI caches', async () => {
      expect(identityQueries.normalizeEmail('  Business@PrabhatPaints.COM ')).toBe('business@prabhatpaints.com');
      expect(identityQueries.canonicalPhoneDigits10('9773750485')).toBe('9773750485');
      expect(identityQueries.canonicalPhoneDigits10('+919773750485')).toBe('9773750485');
      expect(identityQueries.canonicalPhoneDigits10('+91919773750485')).toBe('9773750485');
      expect(identityQueries.canonicalPhoneDigits10(null)).toBe('');
      expect(identityQueries.buildPhoneMatchVariants('+919773750485')).toEqual(
        expect.arrayContaining(['9773750485', '+919773750485', '919773750485', '+91919773750485'])
      );

      // Composite dedup in domainQueries preserves diff-phone siblings while collapsing same-email + same-10-digit duplicates
      const domainQueries = require('../src/db/domainQueries');
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'query').mockResolvedValueOnce({
        rows: [
          {
            id: 'b-stale',
            is_active: 0,
            raw: JSON.stringify({ id: 'b-stale', corporateEmail: 'business@prabhatpaints.com', mobileNumber: '9773750485', status: 'INACTIVE' }),
          },
          {
            id: 'b-active',
            is_active: 1,
            raw: JSON.stringify({ id: 'b-active', corporateEmail: 'business@prabhatpaints.com', mobileNumber: '+919773750485', status: 'ACTIVE_VERIFIED' }),
          },
          {
            id: 'b-sibling',
            is_active: 0,
            raw: JSON.stringify({ id: 'b-sibling', corporateEmail: 'business@prabhatpaints.com', mobileNumber: '9888877777', status: 'ACTIVE' }),
          },
        ],
      });
      const buyersResult = await domainQueries.getBuyerAccountsFromDB(50);
      expect(buyersResult.accounts).toHaveLength(2);
      expect(buyersResult.accounts.map((a) => a.id)).toEqual(expect.arrayContaining(['b-active', 'b-sibling']));

      // Real SQLite convertAdminAccountRole removes mismatched-ID buyer_accounts row matching (email + 10-digit phone) while preserving diff-phone sibling
      const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
      const db = createD1SqliteDatabase();
      installD1Binding(db);
      jest.restoreAllMocks();
      const nowIso = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-buyer', 'ClientInitiator');
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-vendor', 'Vendor');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-buyer', 'Client');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-vendor', 'Vendor');
      db.prepare('INSERT OR IGNORE INTO master_status (uuid, status) VALUES (?, ?)').run('st-active', 'Active');
      db.prepare('INSERT INTO organization (uuid, organization_name, email, organization_phonenumber) VALUES (?, ?, ?, ?)').run(
        'org-prabhat', 'Prabhat Paint Industries', 'business@prabhatpaints.com', '+919773750485'
      );
      db.prepare(
        'INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)'
      ).run('usr-prabhat', 'business@prabhatpaints.com', 'business@prabhatpaints.com', 'Pass123!', 'Parth', 'Parth', '+919773750485', 'Prabhat Paint Industries', 'org-prabhat', 'role-buyer', 'st-active');
      db.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, ?, 0, ?, ?, ?)').run(
        'legacy-buyer-prabhat', 'business@prabhatpaints.com', 'INACTIVE', nowIso, nowIso,
        JSON.stringify({ id: 'legacy-buyer-prabhat', corporateEmail: 'business@prabhatpaints.com', mobileNumber: '9773750485', status: 'INACTIVE' })
      );
      db.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, ?, 1, ?, ?, ?)').run(
        'sibling-buyer-prabhat', 'business@prabhatpaints.com', 'ACTIVE', nowIso, nowIso,
        JSON.stringify({ id: 'sibling-buyer-prabhat', corporateEmail: 'business@prabhatpaints.com', mobileNumber: '9111122222', status: 'ACTIVE' })
      );

      await adminAccountsQueries.convertAdminAccountRole({
        account: {
          id: 'usr-prabhat',
          email: 'business@prabhatpaints.com',
          phone: '+919773750485',
          companyName: 'Prabhat Paint Industries',
          name: 'Parth',
          organizationId: 'org-prabhat',
          role: 'buyer',
        },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      const remainingBuyers = db.prepare('SELECT id FROM buyer_accounts WHERE lower(corporate_email) = ?').all('business@prabhatpaints.com');
      expect(remainingBuyers.map((r) => r.id)).toEqual(['sibling-buyer-prabhat']);

      // KPI R2 cache invalidation coverage
      const directoryKPIQueries = require('../src/db/directoryKPIQueries');
      const r2Client = require('../src/services/r2Client');
      const delSpy = jest.fn().mockResolvedValue(undefined);
      jest.spyOn(r2Client, 'getBinding').mockReturnValue({ delete: delSpy });
      await directoryKPIQueries.invalidateDirectoryKpiCache();
      expect(delSpy).toHaveBeenCalledTimes(2);
    });

    test('D1 EXPLAIN QUERY PLAN verifies 0062 phone_last10/phone_digits indexes and round-trip Buyer <-> Vendor conversion keeps shared-phone siblings and shared orgs intact', async () => {
      const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
      const db = createD1SqliteDatabase();
      installD1Binding(db);
      jest.restoreAllMocks();

      const phoneLast10Plan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u WHERE u.phone_last10 = ? LIMIT 250'
      ).all('9808494950').map((r) => r.detail).join(' | ');
      expect(phoneLast10Plan).toContain('idx_user_phone_last10');
      expect(phoneLast10Plan).not.toContain('SCAN u');

      const phoneDigitsPlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT u.uuid FROM "user" u WHERE u.phone_digits >= ? AND u.phone_digits < ? LIMIT 250'
      ).all('9876543234567', '9876543234567\uffff').map((r) => r.detail).join(' | ');
      expect(phoneDigitsPlan).toContain('idx_user_phone_digits');
      expect(phoneDigitsPlan).not.toContain('SCAN u');

      const nowIso = new Date().toISOString();
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-buyer', 'ClientInitiator');
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-vendor', 'Vendor');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-buyer', 'Client');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-vendor', 'Vendor');
      db.prepare('INSERT OR IGNORE INTO master_status (uuid, status) VALUES (?, ?)').run('st-active', 'Active');

      db.prepare('INSERT INTO organization (uuid, organization_name, email, organization_phonenumber, org_type_uuid) VALUES (?, ?, ?, ?, ?)').run(
        'org-shared', 'Shared Co', 'test1@procucev.com', '+919808494950', 'orgtype-buyer'
      );
      db.prepare('INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)').run(
        'usr-t1', 'test1@procucev.com', 'test1@procucev.com', 'Pass123!', 'Test 1', 'Test', '+919808494950', 'Shared Co', 'org-shared', 'role-buyer', 'st-active'
      );
      db.prepare('INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)').run(
        'usr-t2', 'test2@procucev.com', 'test2@procucev.com', 'Pass123!', 'Test 2', 'Test', '+919808494950', 'Shared Co', 'org-shared', 'role-buyer', 'st-active'
      );
      db.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, ?, 1, ?, ?, ?)').run(
        'usr-t1', 'test1@procucev.com', 'ACTIVE_VERIFIED', nowIso, nowIso,
        JSON.stringify({ id: 'usr-t1', corporateEmail: 'test1@procucev.com', mobileNumber: '+919808494950' })
      );
      db.prepare('INSERT INTO buyer_accounts (id, corporate_email, status, is_active, created_at, updated_at, raw) VALUES (?, ?, ?, 1, ?, ?, ?)').run(
        'usr-t2', 'test2@procucev.com', 'ACTIVE_VERIFIED', nowIso, nowIso,
        JSON.stringify({ id: 'usr-t2', corporateEmail: 'test2@procucev.com', mobileNumber: '+919808494950' })
      );

      // Convert usr-t1 Buyer -> Vendor
      await adminAccountsQueries.convertAdminAccountRole({
        account: {
          id: 'usr-t1',
          email: 'test1@procucev.com',
          phone: '+919808494950',
          companyName: 'Shared Co',
          name: 'Test 1',
          organizationId: 'org-shared',
          role: 'buyer',
        },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      // Sibling test2@procucev.com sharing +919808494950 and shared organization org_type_uuid remain untouched
      expect(db.prepare('SELECT id FROM buyer_accounts WHERE id IN (?, ?)').all('usr-t1', 'usr-t2').map((r) => r.id)).toEqual(['usr-t2']);
      expect(db.prepare('SELECT org_type_uuid FROM organization WHERE uuid = ?').get('org-shared').org_type_uuid).toBe('orgtype-buyer');
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('usr-t1')).toBeTruthy();

      db.prepare('INSERT INTO vendor_categories_indexed (vendor_id, category_name) VALUES (?, ?)').run('usr-t1', 'Steel');

      // Round-trip Vendor -> Buyer cleans vendors + vendor_categories_indexed
      await adminAccountsQueries.convertAdminAccountRole({
        account: {
          id: 'usr-t1',
          email: 'test1@procucev.com',
          phone: '+919808494950',
          companyName: 'Shared Co',
          name: 'Test 1',
          organizationId: 'org-shared',
          role: 'vendor',
        },
        targetRole: 'buyer',
        actorEmail: 'admin@procucev.com',
      });
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('usr-t1')).toBeUndefined();
      expect(db.prepare('SELECT vendor_id FROM vendor_categories_indexed WHERE vendor_id = ?').get('usr-t1')).toBeUndefined();
      expect(db.prepare('SELECT id FROM buyer_accounts WHERE id = ?').get('usr-t1')).toBeTruthy();
      expect(db.prepare('SELECT id FROM buyer_accounts WHERE id = ?').get('usr-t2')).toBeTruthy();

      // Preserves vendor rows owned by another user UUID and cleans unowned legacy vendor duplicate
      db.prepare('INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)').run(
        'usr-other-v', 'otherv@co.com', 'otherv@co.com', 'Pass123!', 'Other', 'Other', '+919808494950', 'Other Co', 'org-shared', 'role-vendor', 'st-active'
      );
      db.prepare('INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'usr-other-v', 'otherv@co.com', 'Steel', 'ACTIVE', 'procucev_network', nowIso, nowIso,
        JSON.stringify({ id: 'usr-other-v', email: 'otherv@co.com', phone: '+919808494950' })
      );
      db.prepare('INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        'legacy-vendor-t1', 'test1@procucev.com', 'Steel', 'INACTIVE', 'procucev_network', nowIso, nowIso,
        JSON.stringify({ id: 'legacy-vendor-t1', email: 'test1@procucev.com', phone: '9808494950' })
      );
      await adminAccountsQueries.convertAdminAccountRole({
        account: {
          id: 'usr-t1',
          email: 'test1@procucev.com',
          phone: '+919808494950',
          companyName: 'Shared Co',
          name: 'Test 1',
          organizationId: 'org-shared',
          role: 'buyer',
        },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('legacy-vendor-t1')).toBeUndefined();
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('usr-other-v')).toBeTruthy();

      const directoryKPIQueries = require('../src/db/directoryKPIQueries');
      jest.spyOn(directoryKPIQueries, 'invalidateDirectoryKpiCache').mockRejectedValueOnce(new Error('R2 delete down'));
      await adminAccountsQueries.deleteAdminAccount({ account: { id: 'usr-noemail', email: '', phone: '' } });

      // Line 474 fallback + deleteAdminAccount snapshot delta for vendor row cleanup
      await adminAccountsQueries.checkDuplicateEmailOrPhone('nonexistent-dup@procucev.com', '9808494950');
      const pastCutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      const todayCutoff = new Date().toISOString().slice(0, 10);
      db.prepare(`
        INSERT OR REPLACE INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload)
        VALUES ('vendor_totals_v1', ?, ?, ?)
      `).run(todayCutoff, nowIso, JSON.stringify({
        totalVendors: 5,
        subscriptionVendors: 2,
        networkSuppliers: 3,
        buyerUploaded: 2,
        verifiedActive: 3,
        publicActive: 3,
        monthly: {},
      }));
      db.prepare(`
        INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved)
        VALUES ('usr-del-v', 'delv@co.com', 'delv@co.com', 'Pass123!', 'Del V', 'Del', '+919800001122', 'Del V Co', 'org-shared', 'role-vendor', 'st-active', 1, 1)
      `).run();
      db.prepare(`
        INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
        VALUES ('usr-del-v', 'delv@co.com', 'Steel', '', 'buyer_uploaded', '', ?, ?)
      `).run(pastCutoff, JSON.stringify({
        id: 'usr-del-v',
        email: 'delv@co.com',
        source: 'buyer_uploaded',
        buyerId: 'buyer-1',
        status: 'VERIFIED',
        subscriptionPlan: 'select',
        createdAt: pastCutoff,
      }));
      await adminAccountsQueries.deleteAdminAccount({
        account: { id: 'usr-del-v', email: 'delv@co.com', phone: '+919800001122', role: 'vendor' },
      });
      const updatedSnap = JSON.parse(
        db.prepare(`SELECT payload FROM vendor_stat_snapshots WHERE snapshot_key = 'vendor_totals_v1'`).get().payload
      );
      expect(updatedSnap.totalVendors).toBe(4);
      expect(updatedSnap.subscriptionVendors).toBe(1);
      expect(updatedSnap.buyerUploaded).toBe(1);
      expect(updatedSnap.verifiedActive).toBe(2);
    });

    test('D1 EXPLAIN QUERY PLAN avoids SCAN vendors on cleanup/conversion and handles catalog/sibling vendors.email collisions cleanly', async () => {
      const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
      const db = createD1SqliteDatabase();
      const recordedStatements = installD1Binding(db);
      jest.restoreAllMocks();

      const nowIso = new Date().toISOString();
      const pastCutoff = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-buyer', 'ClientInitiator');
      db.prepare('INSERT OR IGNORE INTO role (uuid, role_name, is_active) VALUES (?, ?, 1)').run('role-vendor', 'Vendor');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-buyer', 'CLIENT');
      db.prepare('INSERT OR IGNORE INTO org_types (uuid, type_name) VALUES (?, ?)').run('orgtype-vendor', 'VENDOR');
      db.prepare('INSERT OR IGNORE INTO master_status (uuid, status) VALUES (?, ?)').run('st-buyer', 'CLIENT_NEW');
      db.prepare('INSERT OR IGNORE INTO master_status (uuid, status) VALUES (?, ?)').run('st-vendor', 'VENDOR_NEW');

      // Verify EXPLAIN QUERY PLAN for vendors COLLATE NOCASE UNION lookup never full-scans vendors
      const vendorLookupPlan = db.prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, status, created_at, raw FROM vendors WHERE id = ?
         UNION
         SELECT id, status, created_at, raw FROM vendors WHERE email = ? COLLATE NOCASE`
      ).all('u-1', 'shared@co.com').map((r) => r.detail).join(' | ');
      expect(vendorLookupPlan).toContain('idx_vendors_email_nocase');
      expect(vendorLookupPlan).not.toContain('SCAN vendors');

      const buyerLookupPlan = db.prepare(
        `EXPLAIN QUERY PLAN
         SELECT id, raw FROM buyer_accounts WHERE id = ?
         UNION
         SELECT id, raw FROM buyer_accounts WHERE lower(corporate_email) = lower(?)`
      ).all('u-1', 'shared@co.com').map((r) => r.detail).join(' | ');
      expect(buyerLookupPlan).toContain('idx_buyer_accounts_corporate_email_lower');
      expect(buyerLookupPlan).not.toContain('SCAN buyer_accounts');

      const userEmailPlan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT uuid, phone FROM "user" WHERE email = ? COLLATE NOCASE AND uuid <> ? LIMIT 50'
      ).all('shared@co.com', 'u-1').map((r) => r.detail).join(' | ');
      expect(userEmailPlan).toContain('idx_user_email_nocase');
      expect(userEmailPlan).not.toContain('SCAN user');

      // 1) Unowned catalog vendor with same email & different phone is replaced cleanly when creating a vendor account
      db.prepare(`
        INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
        VALUES ('cat-unowned-1', 'catalog-replace@co.com', 'Engineering', 'ACTIVE', 'procucev_network', ?, ?, ?)
      `).run(pastCutoff, pastCutoff, JSON.stringify({
        id: 'cat-unowned-1',
        email: 'catalog-replace@co.com',
        phone: '9111111111',
        createdAt: pastCutoff,
      }));

      const createdVendor = await adminAccountsQueries.createAdminAccount(
        { role: 'vendor', email: 'catalog-replace@co.com', phone: '9876543210', companyName: 'Catalog Replace Co' },
        'admin@procucev.com'
      );
      expect(createdVendor.account.role).toBe('vendor');
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('cat-unowned-1')).toBeUndefined();
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get(createdVendor.account.id)).toBeTruthy();

      // 2) Switching a Buyer -> Vendor when an unowned catalog vendor shares the email (with different phone) succeeds
      const buyerForSwitch = await adminAccountsQueries.createAdminAccount(
        { role: 'buyer', email: 'switch-catalog@co.com', phone: '9876543211', companyName: 'Switch Catalog Co' },
        'admin@procucev.com'
      );
      db.prepare(`
        INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
        VALUES ('cat-unowned-2', 'switch-catalog@co.com', 'Engineering', 'ACTIVE', 'procucev_network', ?, ?, ?)
      `).run(nowIso, nowIso, JSON.stringify({
        id: 'cat-unowned-2',
        email: 'switch-catalog@co.com',
        phone: '9222222222',
      }));

      const switchedToVendor = await adminAccountsQueries.convertAdminAccountRole({
        account: { ...buyerForSwitch.account, rawRole: 'buyer' },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(switchedToVendor.account.role).toBe('vendor');
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('cat-unowned-2')).toBeUndefined();
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get(buyerForSwitch.account.id)).toBeTruthy();

      // 3) Same email + different phone where sibling user ALREADY owns the vendors row:
      //    createAdminAccount(role='vendor') and convertAdminAccountRole(targetRole='vendor') both succeed via ON CONFLICT (email) DO NOTHING
      const siblingVendor = await adminAccountsQueries.createAdminAccount(
        { role: 'vendor', email: 'multi-phone@co.com', phone: '9811111111', companyName: 'Multi Phone One' },
        'admin@procucev.com'
      );
      const secondVendor = await adminAccountsQueries.createAdminAccount(
        { role: 'vendor', email: 'multi-phone@co.com', phone: '9822222222', companyName: 'Multi Phone Two' },
        'admin@procucev.com'
      );
      expect(secondVendor.account.role).toBe('vendor');
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get(siblingVendor.account.id)).toBeTruthy();

      const thirdBuyer = await adminAccountsQueries.createAdminAccount(
        { role: 'buyer', email: 'multi-phone@co.com', phone: '9833333333', companyName: 'Multi Phone Three' },
        'admin@procucev.com'
      );
      const thirdConverted = await adminAccountsQueries.convertAdminAccountRole({
        account: { ...thirdBuyer.account, rawRole: 'buyer' },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(thirdConverted.account.role).toBe('vendor');
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get(siblingVendor.account.id)).toBeTruthy();

      // 4) Legacy vendor row with non-matching UUID whose raw.phone matches another user sharing the email is preserved
      db.prepare(`
        INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved)
        VALUES ('u-leg-own', 'legacy-shared@co.com', 'legacy-shared@co.com', 'Pass123!', 'Leg Own', 'Leg', '+919844444444', 'Leg Co', 'org-leg', 'role-vendor', 'st-vendor', 1, 1)
      `).run();
      db.prepare(`
        INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
        VALUES ('v-leg-own', 'legacy-shared@co.com', 'Engineering', 'ACTIVE', 'procucev_network', ?, ?, ?)
      `).run(nowIso, nowIso, JSON.stringify({ id: 'v-leg-own', email: 'legacy-shared@co.com', phone: '9844444444' }));

      const buyerLegSibling = await adminAccountsQueries.createAdminAccount(
        { role: 'buyer', email: 'legacy-shared@co.com', phone: '9855555555', companyName: 'Leg Two' },
        'admin@procucev.com'
      );
      await adminAccountsQueries.convertAdminAccountRole({
        account: { ...buyerLegSibling.account, rawRole: 'buyer' },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(db.prepare('SELECT id FROM vendors WHERE id = ?').get('v-leg-own')).toBeTruthy();

      // 5) Deleting a subscribed buyer-uploaded VERIFIED vendor adjusts all snapshot counters & cleans orphan rows cleanly
      const todayCutoff = new Date().toISOString().slice(0, 10);
      db.prepare(`
        INSERT OR REPLACE INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload)
        VALUES ('vendor_totals_v1', ?, ?, ?)
      `).run(
        todayCutoff,
        nowIso,
        JSON.stringify({ totalVendors: 10, subscriptionVendors: 5, networkSuppliers: 8, buyerUploaded: 2, verifiedActive: 6, publicActive: 6, monthly: {} })
      );
      db.prepare(`
        INSERT INTO "user" (uuid, username, email, password, full_name, first_name, phone, organization_name, org_uuid, role_uuid, client_status_uuid, is_active, is_approved)
        VALUES ('u-sub-del', 'sub-del@co.com', 'sub-del@co.com', 'Pass123!', 'Sub Del', 'Sub', '+919866666666', 'Sub Del Co', 'org-sub-del', 'role-vendor', 'st-vendor', 1, 1)
      `).run();
      db.prepare(`
        INSERT INTO vendors (id, email, major_category, status, source, created_at, updated_at, raw)
        VALUES ('u-sub-del', 'sub-del@co.com', 'Engineering', 'VERIFIED', 'buyer_uploaded', ?, ?, ?)
      `).run(
        pastCutoff,
        pastCutoff,
        JSON.stringify({
          id: 'u-sub-del',
          email: 'sub-del@co.com',
          subscriptionPlan: 'connect',
          source: 'buyer_uploaded',
          buyerId: 'b-1',
          mobile: '9866666666',
        })
      );
      await adminAccountsQueries.deleteAdminAccount({
        account: { id: 'u-sub-del', email: 'sub-del@co.com', phone: '9866666666', role: 'vendor', organizationId: 'org-sub-del' },
        actorEmail: 'admin@procucev.com',
      });
      const afterSubDelSnap = JSON.parse(
        db.prepare(`SELECT payload FROM vendor_stat_snapshots WHERE snapshot_key = 'vendor_totals_v1'`).get().payload
      );
      expect(afterSubDelSnap.totalVendors).toBe(9);
      expect(afterSubDelSnap.subscriptionVendors).toBe(4);
      expect(afterSubDelSnap.buyerUploaded).toBe(1);
      expect(afterSubDelSnap.verifiedActive).toBe(5);

      // Verify none of the executed plans scanned vendors
      const vendorScans = recordedStatements.filter(
        (s) => /FROM vendors\b/i.test(s.sql) && s.plan.some((line) => /\bSCAN vendors\b/i.test(line))
      );
      expect(vendorScans).toEqual([]);
    });

    test('covers edge branches in collectProfileIdsToClean, convertAdminAccountRole, and cache invalidation', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      const directoryKPIQueries = require('../src/db/directoryKPIQueries');
      jest.spyOn(directoryKPIQueries, 'invalidateDirectoryKpiCache').mockRejectedValueOnce(new Error('r2 down'));

      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-id');
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('FROM buyer_accounts')) {
          return {
            rows: [
              null,
              { id: 'b-bad-json', raw: '{not-json' },
              { id: 'b-owned-other', raw: JSON.stringify({ mobileNumber: '9999999999' }) },
              { id: 'b-diff-phone', raw: JSON.stringify({ phone: '9111111111' }) },
            ],
          };
        }
        if (sql.includes('FROM vendors')) {
          return {
            rows: [
              null,
              { id: 'v-owned-other', status: 'PENDING', raw: JSON.stringify({ phone: '9999999999' }) },
              { id: 'v-sibling-no-phone', status: 'PENDING', raw: '{bad-json' },
              { id: 'v-sibling-phone', status: 'PENDING', raw: JSON.stringify({ mobile: '9222222222' }) },
            ],
          };
        }
        if (sql.includes('SELECT uuid FROM "user"')) {
          return { rows: [{ uuid: 'b-owned-other' }, { uuid: 'v-owned-other' }] };
        }
        if (sql.includes('SELECT uuid, phone FROM "user"')) {
          return { rows: [{ uuid: 'u-other', phone: '9222222222' }] };
        }
        return { rows: [] };
      });
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({
        prepare: jest.fn(() => ({ bind: jest.fn(() => ({})) })),
        batch: jest.fn(async (stmts) => stmts.map(() => ({ results: [], success: true }))),
      });

      const converted = await adminAccountsQueries.convertAdminAccountRole({
        account: { id: 'u-conv-edge', email: 'edge@co.com', phone: '9999999999', role: 'buyer', organizationId: 'org-edge' },
        targetRole: 'vendor',
        actorEmail: 'admin@procucev.com',
      });
      expect(converted.account.role).toBe('vendor');

      // When targetRole === 'buyer', mismatched-phone vendors are skipped rather than treated as catalog collisions
      const convertedToBuyer = await adminAccountsQueries.convertAdminAccountRole({
        account: { id: 'u-conv-edge', email: 'edge@co.com', phone: '9999999999', role: 'vendor', organizationId: '' },
        targetRole: 'buyer',
        actorEmail: 'admin@procucev.com',
      });
      expect(convertedToBuyer.account.role).toBe('buyer');
    });

    test('createAccount returns 409 on unique composite race error and logs warning if cleanup lookup fails', async () => {
      jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
      jest.spyOn(pool, 'rows').mockResolvedValue([]);
      jest.spyOn(identityQueries, 'resolveMasterUuid').mockResolvedValue('master-id');
      jest.spyOn(pool, 'query').mockRejectedValueOnce(new Error('transient cleanup read failure'));
      jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({ prepare: jest.fn(), batch: jest.fn() });
      jest.spyOn(d1Bridge, 'batchD1').mockRejectedValueOnce(
        new Error("UNIQUE constraint failed: index 'idx_user_email_phone_unique'")
      );

      const res = await request(app)
        .post('/api/admin/accounts')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ role: 'vendor', email: 'race@co.com', phone: '9876543210' });

      expect(res.status).toBe(409);
      expect(res.body.error).toBe(ADMIN_ACCOUNT_MESSAGES.EMAIL_AND_PHONE_EXIST);
    });
  });
});
