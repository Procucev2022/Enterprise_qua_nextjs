const express = require('express');
const request = require('supertest');

jest.mock('../src/db/pool', () => ({
  hasStorage: jest.fn(() => true),
  query: jest.fn(),
  rows: jest.fn(),
}));

jest.mock('../src/services/loggerService', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    audit: jest.fn(),
  },
}));

jest.mock('../src/services/storeService', () => ({
  getBuyerAccountByEmail: jest.fn(),
}));

jest.mock('../src/middleware/auth', () => ({
  authenticate: (req, res, next) => {
    if (req.headers['x-test-unauth'] === 'true') {
      req.user = null;
      return next();
    }
    req.user = {
      sub: req.headers['x-test-sub'] || 'usr-1',
      email: req.headers['x-test-email'] !== undefined ? req.headers['x-test-email'] : 'buyer@acme.com',
      role: req.headers['x-test-role'] || 'buyer',
      orgId: req.headers['x-test-org'] || 'org-1',
    };
    return next();
  },
  requireRole: () => (req, res, next) => next(),
  requireVendorDirectorySession: (req, res, next) => next(),
}));

jest.mock('../src/db/buyerDashboardQueries', () => ({
  resolveBuyerScope: jest.fn(),
}));

const pool = require('../src/db/pool');
const storeService = require('../src/services/storeService');
const buyerDashboardQueries = require('../src/db/buyerDashboardQueries');
const userPreferencesQueries = require('../src/db/userPreferencesQueries');
const vendorUploadHistoryQueries = require('../src/db/vendorUploadHistoryQueries');
const userPreferencesRoutes = require('../src/routes/userPreferences');
const vendorUploadHistoryController = require('../src/controllers/vendorUploadHistoryController');

function createTestApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/user-preferences', userPreferencesRoutes);
  app.get('/api/vendors/upload-history', (req, res, next) => {
    req.user = req.headers['x-test-unauth'] === 'true'
      ? null
      : {
          sub: req.headers['x-test-sub'] || 'usr-1',
          email: req.headers['x-test-email'] !== undefined ? req.headers['x-test-email'] : 'buyer@acme.com',
          role: req.headers['x-test-role'] || 'buyer',
          orgId: req.headers['x-test-org'] || 'org-1',
        };
    return vendorUploadHistoryController.getUploadHistory(req, res, next);
  });
  app.post('/api/vendors/upload-history', (req, res, next) => {
    req.user = req.headers['x-test-unauth'] === 'true'
      ? null
      : {
          sub: req.headers['x-test-sub'] || 'usr-1',
          email: req.headers['x-test-email'] !== undefined ? req.headers['x-test-email'] : 'buyer@acme.com',
          role: req.headers['x-test-role'] || 'buyer',
          orgId: req.headers['x-test-org'] || 'org-1',
        };
    return vendorUploadHistoryController.createUploadHistory(req, res, next);
  });
  app.delete('/api/vendors/upload-history/:id', (req, res, next) => {
    req.user = req.headers['x-test-unauth'] === 'true'
      ? null
      : {
          sub: req.headers['x-test-sub'] || 'usr-1',
          email: req.headers['x-test-email'] !== undefined ? req.headers['x-test-email'] : 'buyer@acme.com',
          role: req.headers['x-test-role'] || 'buyer',
          orgId: req.headers['x-test-org'] || 'org-1',
        };
    return vendorUploadHistoryController.deleteUploadHistory(req, res, next);
  });
  app.use((err, req, res, _next) => {
    res.status(500).json({ success: false, error: err.message });
  });
  return app;
}

describe('userPreferencesQueries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.hasStorage.mockReturnValue(true);
  });

  test('returns empty/null/false when storage is unconfigured or keys missing', async () => {
    pool.hasStorage.mockReturnValue(false);
    expect(await userPreferencesQueries.getPreferencesForUser('a@b.com')).toEqual({});
    expect(await userPreferencesQueries.upsertPreferenceForUser('a@b.com', 'theme', 'dark')).toBeNull();
    expect(await userPreferencesQueries.deletePreferenceForUser('a@b.com', 'theme')).toBe(false);

    pool.hasStorage.mockReturnValue(true);
    expect(await userPreferencesQueries.getPreferencesForUser('')).toEqual({});
    expect(await userPreferencesQueries.upsertPreferenceForUser('', 'theme', 'dark')).toBeNull();
    expect(await userPreferencesQueries.deletePreferenceForUser('a@b.com', '')).toBe(false);
  });

  test('reads, parses JSON and raw string values, and auto-creates table on missing-table error', async () => {
    pool.query
      .mockRejectedValueOnce(Object.assign(new Error('no such table: user_preferences'), { code: 'SQLITE_ERROR' }))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          { pref_key: 'theme', pref_value: '"dark"' },
          { pref_key: 'cols', pref_value: [{ key: 'name', visible: true }] },
          { pref_key: 'raw_invalid', pref_value: '{not-json' },
          { pref_key: '', pref_value: 'ignored' },
        ],
      });

    const prefs = await userPreferencesQueries.getPreferencesForUser('User@Example.com');
    expect(prefs).toEqual({
      theme: 'dark',
      cols: [{ key: 'name', visible: true }],
      raw_invalid: '{not-json',
    });
    expect(pool.query).toHaveBeenCalledTimes(3);
  });

  test('rethrows non-missing-table errors and supports upsert & delete', async () => {
    pool.query.mockRejectedValueOnce(new Error('connection reset'));
    await expect(userPreferencesQueries.getPreferencesForUser('a@b.com')).rejects.toThrow('connection reset');

    pool.query.mockResolvedValueOnce({ rows: [] });
    const saved = await userPreferencesQueries.upsertPreferenceForUser('A@B.COM', 'theme', 'dark');
    expect(saved).toEqual({ key: 'theme', value: 'dark' });

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    expect(await userPreferencesQueries.deletePreferenceForUser('A@B.COM', 'theme')).toBe(true);
  });
});

describe('vendorUploadHistoryQueries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.hasStorage.mockReturnValue(true);
  });

  test('guards against missing storage or empty scope/inputs', async () => {
    pool.hasStorage.mockReturnValue(false);
    expect(await vendorUploadHistoryQueries.listUploadHistory({ ownerKeys: ['org-1'] })).toEqual([]);
    expect(await vendorUploadHistoryQueries.upsertUploadHistory({ ownerKey: 'org-1', fileName: 'a.xlsx' })).toBeNull();
    expect(await vendorUploadHistoryQueries.deleteUploadHistory({ id: 'up-1', ownerKeys: ['org-1'] })).toBe(0);

    pool.hasStorage.mockReturnValue(true);
    expect(await vendorUploadHistoryQueries.listUploadHistory({})).toEqual([]);
    expect(await vendorUploadHistoryQueries.upsertUploadHistory({ ownerKey: '' })).toBeNull();
    expect(await vendorUploadHistoryQueries.deleteUploadHistory({ id: '', ownerKeys: ['org-1'] })).toBe(0);
    expect(await vendorUploadHistoryQueries.deleteUploadHistory({ id: 'up-1', ownerKeys: [], buyerIds: [] })).toBe(0);
  });

  test('lists batches, auto-creates table on 42P01, and parses record payloads safely', async () => {
    pool.query
      .mockRejectedValueOnce(Object.assign(new Error('relation "vendor_upload_history" does not exist'), { code: '42P01' }))
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'up-1',
            file_name: 'vendors.xlsx',
            created_at: new Date('2026-11-25T10:00:00.000Z'),
            total_count: 10,
            imported_count: 8,
            duplicate_count: 2,
            failed_count: 0,
            onboarding_failed_count: 0,
            onboarding_skipped_count: 1,
            status: 'COMPLETED',
            buyer_id: 'buyer-1',
            buyer_email: 'buyer@acme.com',
            role: 'buyer',
            records_json: JSON.stringify([{ name: 'Alpha' }]),
          },
          {
            id: 'up-2',
            file_name: 'bad-json.xlsx',
            created_at: '2026-11-24T10:00:00.000Z',
            total_count: 1,
            imported_count: 1,
            duplicate_count: 0,
            failed_count: 0,
            records_json: '{bad',
          },
          {
            id: 'up-3',
            file_name: 'array-records.xlsx',
            created_at: '2026-11-23T10:00:00.000Z',
            records_json: [{ name: 'Beta' }],
          },
        ],
      });

    const list = await vendorUploadHistoryQueries.listUploadHistory({
      ownerKeys: ['org-1'],
      buyerIds: ['buyer-1'],
      limit: 20,
    });
    expect(list).toHaveLength(3);
    expect(list[0]).toMatchObject({
      id: 'up-1',
      fileName: 'vendors.xlsx',
      imported: 8,
      duplicates: 2,
      records: [{ name: 'Alpha' }],
    });
    expect(list[1].records).toEqual([]);
    expect(list[2].records).toEqual([{ name: 'Beta' }]);

    // Owner-only and buyerId-only scope predicates + non-array JSON payload
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'up-4', file_name: 'obj.xlsx', records_json: '{"a":1}' }] });
    const ownerOnly = await vendorUploadHistoryQueries.listUploadHistory({ ownerKeys: ['org-1'] });
    expect(ownerOnly[0].records).toEqual([]);
    pool.query.mockResolvedValueOnce({ rows: [] });
    expect(await vendorUploadHistoryQueries.listUploadHistory({ buyerIds: ['buyer-1'] })).toEqual([]);
  });

  test('upserts with DB returning row and fallback return, and deletes by id/fileName', async () => {
    pool.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'up-10',
          file_name: 'batch.xlsx',
          created_at: '2026-11-25T12:00:00.000Z',
          total_count: 5,
          imported_count: 5,
          duplicate_count: 0,
          failed_count: 0,
          records_json: '[]',
        },
      ],
    });
    const saved = await vendorUploadHistoryQueries.upsertUploadHistory({
      id: 'up-10',
      ownerKey: 'org-1',
      buyerId: 'buyer-1',
      buyerEmail: 'buyer@acme.com',
      fileName: 'batch.xlsx',
      total: 5,
      imported: 5,
      records: [{ name: 'A' }],
    });
    expect(saved.id).toBe('up-10');

    pool.query.mockResolvedValueOnce({ rows: [] });
    const fallbackSaved = await vendorUploadHistoryQueries.upsertUploadHistory({
      ownerKey: 'org-1',
      buyerId: 'buyer-2',
      buyerEmail: 'buyer2@acme.com',
      fileName: 'fallback.xlsx',
      total: 2,
      imported: 2,
      duplicates: 1,
      failed: 0,
      onboardingFailed: 1,
      onboardingSkipped: 1,
    });
    expect(fallbackSaved.fileName).toBe('fallback.xlsx');
    expect(fallbackSaved.buyerId).toBe('buyer-2');

    pool.query.mockResolvedValueOnce({ rows: [] });
    const minimalSaved = await vendorUploadHistoryQueries.upsertUploadHistory({
      ownerKey: 'org-1',
      fileName: 'minimal.xlsx',
    });
    expect(minimalSaved.total).toBe(0);

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    const deleted = await vendorUploadHistoryQueries.deleteUploadHistory({
      id: 'up-10',
      fileName: 'batch.xlsx',
      ownerKeys: ['org-1'],
      buyerIds: ['buyer-1'],
    });
    expect(deleted).toBe(1);

    pool.query.mockResolvedValueOnce({ rowCount: 0 });
    expect(
      await vendorUploadHistoryQueries.deleteUploadHistory({ fileName: 'only-file.xlsx', buyerIds: ['buyer-1'] })
    ).toBe(0);
    pool.query.mockResolvedValueOnce({});
    expect(
      await vendorUploadHistoryQueries.deleteUploadHistory({ id: 'up-11', ownerKeys: ['org-1'] })
    ).toBe(0);

    pool.query.mockRejectedValueOnce(new Error('db timeout'));
    await expect(
      vendorUploadHistoryQueries.deleteUploadHistory({ id: 'up-10', ownerKeys: ['org-1'] })
    ).rejects.toThrow('db timeout');
  });

  test('stores each batch with its distinct lower-cased record emails', async () => {
    pool.query.mockResolvedValueOnce({ rows: [] });

    await vendorUploadHistoryQueries.upsertUploadHistory({
      ownerKey: 'org-1',
      fileName: 'emails.xlsx',
      records: [
        { email: ' Alpha@Supplier.com ' },
        { email: 'alpha@supplier.com' },
        { email: 'beta@supplier.com' },
        { name: 'no email' },
        { email: 42 },
        null,
        'not-a-record',
      ],
    });

    const [sql, params, options] = pool.query.mock.calls[0];
    expect(sql).toContain('record_emails = EXCLUDED.record_emails');
    expect(options.d1Text).toContain('record_emails = excluded.record_emails');
    expect(params).toHaveLength(15);
    expect(JSON.parse(params[14])).toEqual(['alpha@supplier.com', 'beta@supplier.com']);
  });

  test('saves the batch without record_emails while migration 0050 has not reached the database', async () => {
    pool.query
      .mockRejectedValueOnce(new Error('D1_ERROR: table vendor_upload_history has no column named record_emails'))
      .mockResolvedValueOnce({ rows: [{ id: 'up-legacy', file_name: 'legacy.xlsx', records_json: '[]' }] });

    const saved = await vendorUploadHistoryQueries.upsertUploadHistory({ ownerKey: 'org-1', fileName: 'legacy.xlsx' });

    expect(saved.id).toBe('up-legacy');
    const [legacySql, legacyParams, legacyOptions] = pool.query.mock.calls[1];
    expect(legacySql).not.toContain('record_emails');
    expect(legacyOptions.d1Text).not.toContain('record_emails');
    expect(legacyParams).toHaveLength(14);

    pool.query.mockRejectedValueOnce(new Error('db timeout'));
    await expect(
      vendorUploadHistoryQueries.upsertUploadHistory({ ownerKey: 'org-1', fileName: 'broken.xlsx' })
    ).rejects.toThrow('db timeout');
  });

  test('lists recent upload emails per batch, deriving them for batches saved before migration 0050', async () => {
    pool.hasStorage.mockReturnValue(false);
    await expect(vendorUploadHistoryQueries.listRecentUploadRecordEmails()).resolves.toEqual([]);
    pool.hasStorage.mockReturnValue(true);

    pool.query.mockResolvedValueOnce({
      rows: [
        { owner_key: ' ORG-2 ', buyer_id: 'Buyer-2', role: 'buyer', record_emails: '["one@x.com"]' },
        { owner_key: 'org-3', buyer_id: null, role: null, record_emails: ['two@x.com'] },
        { owner_key: 'org-4', buyer_id: null, role: 'buyer', record_emails: null, records_json: JSON.stringify([{ email: 'Three@X.com' }]) },
        { owner_key: 'org-5', buyer_id: null, role: 'buyer', record_emails: '{not json' },
        { owner_key: 'org-6', buyer_id: null, role: 'buyer', record_emails: '{"a":1}' },
      ],
    });

    const entries = await vendorUploadHistoryQueries.listRecentUploadRecordEmails(500);

    expect(entries).toEqual([
      { ownerKey: 'org-2', buyerId: 'buyer-2', role: 'buyer', emails: ['one@x.com'] },
      { ownerKey: 'org-3', buyerId: '', role: 'buyer', emails: ['two@x.com'] },
      { ownerKey: 'org-4', buyerId: '', role: 'buyer', emails: ['three@x.com'] },
      { ownerKey: 'org-5', buyerId: '', role: 'buyer', emails: [] },
      { ownerKey: 'org-6', buyerId: '', role: 'buyer', emails: [] },
    ]);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toContain('record_emails');
    expect(params).toEqual([500]);
  });

  test('reads whole batches while the record_emails column does not exist yet', async () => {
    pool.query
      .mockRejectedValueOnce(new Error('column "record_emails" does not exist'))
      .mockResolvedValueOnce({ rows: [{ owner_key: 'org-7', buyer_id: 'b-7', role: 'buyer', records_json: [{ email: 'four@x.com' }] }] });

    const entries = await vendorUploadHistoryQueries.listRecentUploadRecordEmails();

    expect(entries).toEqual([{ ownerKey: 'org-7', buyerId: 'b-7', role: 'buyer', emails: ['four@x.com'] }]);
    expect(pool.query.mock.calls[1][0]).not.toContain('record_emails');
    expect(pool.query.mock.calls[1][1]).toEqual([200]);

    pool.query.mockResolvedValueOnce({});
    await expect(vendorUploadHistoryQueries.listRecentUploadRecordEmails(0)).resolves.toEqual([]);

    pool.query.mockRejectedValueOnce(new Error('db timeout'));
    await expect(vendorUploadHistoryQueries.listRecentUploadRecordEmails()).rejects.toThrow('db timeout');
  });
});

describe('userPreferences & vendorUploadHistory routes/controllers', () => {
  const app = createTestApp();

  beforeEach(() => {
    jest.clearAllMocks();
    pool.hasStorage.mockReturnValue(true);
    storeService.getBuyerAccountByEmail.mockResolvedValue({
      id: 'buyer-acc-1',
      corporateEmail: 'buyer@acme.com',
    });
  });

  test('GET/PUT/DELETE /api/user-preferences cover auth, validation, storage, and errors', async () => {
    const unauthRes = await request(app).get('/api/user-preferences').set('x-test-unauth', 'true');
    expect(unauthRes.status).toBe(401);

    pool.query.mockResolvedValueOnce({ rows: [{ pref_key: 'theme', pref_value: '"dark"' }] });
    const getRes = await request(app).get('/api/user-preferences');
    expect(getRes.status).toBe(200);
    expect(getRes.body).toEqual({ success: true, data: { theme: 'dark' } });

    pool.hasStorage.mockReturnValue(false);
    const noDbGet = await request(app).get('/api/user-preferences');
    expect(noDbGet.body).toEqual({ success: true, data: {} });
    const noDbPut = await request(app).put('/api/user-preferences/theme').send({ value: 'light' });
    expect(noDbPut.status).toBe(200);
    const noDbDel = await request(app).delete('/api/user-preferences/theme');
    expect(noDbDel.status).toBe(200);

    pool.hasStorage.mockReturnValue(true);
    const badKeyPut = await request(app).put('/api/user-preferences/invalid key!').send({ value: 'dark' });
    expect(badKeyPut.status).toBe(400);

    const missingValPut = await request(app).put('/api/user-preferences/theme').send({});
    expect(missingValPut.status).toBe(400);

    const hugeValPut = await request(app)
      .put('/api/user-preferences/theme')
      .send({ value: 'x'.repeat(40000) });
    expect(hugeValPut.status).toBe(400);

    pool.query.mockResolvedValueOnce({ rows: [] });
    const okPut = await request(app).put('/api/user-preferences/theme').send({ value: 'dark' });
    expect(okPut.status).toBe(200);
    expect(okPut.body.data).toEqual({ key: 'theme', value: 'dark' });

    const unauthPut = await request(app)
      .put('/api/user-preferences/theme')
      .set('x-test-unauth', 'true')
      .send({ value: 'dark' });
    expect(unauthPut.status).toBe(401);

    const unauthDel = await request(app)
      .delete('/api/user-preferences/theme')
      .set('x-test-unauth', 'true');
    expect(unauthDel.status).toBe(401);

    const badKeyDel = await request(app).delete('/api/user-preferences/bad key!');
    expect(badKeyDel.status).toBe(400);

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    const okDel = await request(app).delete('/api/user-preferences/theme');
    expect(okDel.status).toBe(200);

    pool.query.mockRejectedValueOnce(new Error('get boom'));
    expect((await request(app).get('/api/user-preferences')).status).toBe(500);
    pool.query.mockRejectedValueOnce(new Error('put boom'));
    expect((await request(app).put('/api/user-preferences/theme').send({ value: 'dark' })).status).toBe(500);
    pool.query.mockRejectedValueOnce(new Error('del boom'));
    expect((await request(app).delete('/api/user-preferences/theme')).status).toBe(500);

    // Fallback user key from sub when email is blank
    pool.query.mockResolvedValueOnce({ rows: [] });
    const subOnlyRes = await request(app).get('/api/user-preferences').set('x-test-email', '').set('x-test-sub', 'sub-only-user');
    expect(subOnlyRes.status).toBe(200);
  });

  test('GET/POST/DELETE /api/vendors/upload-history cover buyer, CM, validation, no-DB, and errors', async () => {
    expect((await request(app).get('/api/vendors/upload-history').set('x-test-unauth', 'true')).status).toBe(401);
    expect((await request(app).post('/api/vendors/upload-history').set('x-test-unauth', 'true').send({ fileName: 'a.xlsx' })).status).toBe(401);
    expect((await request(app).delete('/api/vendors/upload-history/up-1').set('x-test-unauth', 'true')).status).toBe(401);

    // Direct controller call with blank id and no fileName returns 400
    const mockRes400 = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorUploadHistoryController.deleteUploadHistory(
      { user: { sub: 'u1', email: 'buyer@acme.com', role: 'buyer' }, params: { id: '  ' }, query: {} },
      mockRes400,
      jest.fn()
    );
    expect(mockRes400.status).toHaveBeenCalledWith(400);

    // Buyer account lookup rejection falls back cleanly to org/email scope
    storeService.getBuyerAccountByEmail.mockRejectedValueOnce(new Error('lookup failed'));
    pool.query.mockResolvedValueOnce({ rows: [] });
    const buyerFallbackRes = await request(app).get('/api/vendors/upload-history');
    expect(buyerFallbackRes.status).toBe(200);

    pool.query.mockResolvedValueOnce({ rows: [] });
    const cmGet = await request(app)
      .get('/api/vendors/upload-history?limit=10')
      .set('x-test-role', 'category_manager')
      .set('x-test-email', 'cm@procucev.com');
    expect(cmGet.status).toBe(200);
    expect(cmGet.body.data).toEqual([]);

    const badPost = await request(app).post('/api/vendors/upload-history').send({});
    expect(badPost.status).toBe(400);

    pool.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'up-99',
          file_name: 'sheet.xlsx',
          created_at: '2026-11-25T15:00:00.000Z',
          total_count: 3,
          imported_count: 3,
          duplicate_count: 0,
          failed_count: 0,
          records_json: '[{"name":"V1"}]',
        },
      ],
    });
    const okPost = await request(app)
      .post('/api/vendors/upload-history')
      .send({
        id: 'up-99',
        fileName: 'sheet.xlsx',
        total: 3,
        imported: 3,
        records: [{ name: 'V1' }],
      });
    expect(okPost.status).toBe(201);
    expect(okPost.body.data.id).toBe('up-99');

    pool.query.mockResolvedValueOnce({ rowCount: 1 });
    const okDel = await request(app).delete('/api/vendors/upload-history/up-99?fileName=sheet.xlsx');
    expect(okDel.status).toBe(200);
    expect(okDel.body.data.deletedCount).toBe(1);

    pool.hasStorage.mockReturnValue(false);
    expect((await request(app).get('/api/vendors/upload-history')).body.data).toEqual([]);
    expect((await request(app).post('/api/vendors/upload-history').send({ fileName: 'nodb.xlsx' })).status).toBe(201);
    expect((await request(app).delete('/api/vendors/upload-history/up-99')).body.data.deletedCount).toBe(0);

    pool.hasStorage.mockReturnValue(true);
    pool.query.mockRejectedValueOnce(new Error('list err'));
    expect((await request(app).get('/api/vendors/upload-history')).status).toBe(500);
    pool.query.mockRejectedValueOnce(new Error('save err'));
    expect((await request(app).post('/api/vendors/upload-history').send({ fileName: 'a.xlsx' })).status).toBe(500);
    pool.query.mockRejectedValueOnce(new Error('del err'));
    expect((await request(app).delete('/api/vendors/upload-history/up-1')).status).toBe(500);

    // Buyer email + missing buyerAccount fallback + expanded buyerDashboardQueries sibling resolution
    storeService.getBuyerAccountByEmail.mockResolvedValueOnce(null);
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    const emailOnlyBuyer = await request(app)
      .get('/api/vendors/upload-history')
      .set('x-test-sub', '')
      .set('x-test-org', '');
    expect(emailOnlyBuyer.status).toBe(200);

    // Covers listAllUploadHistory + PG object raw/Date mapping + empty fallback branches
    pool.hasStorage.mockReturnValueOnce(false);
    expect(await vendorUploadHistoryQueries.listAllUploadHistory()).toEqual([]);
    pool.hasStorage.mockReturnValue(true);
    pool.query.mockResolvedValueOnce({ rows: [{ id: 'up-all-1', file_name: 'all.xlsx', created_at: '2026-12-01' }] });
    expect((await vendorUploadHistoryQueries.listAllUploadHistory(0)).map((b) => b.id)).toEqual(['up-all-1']);

    pool.query
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'up-dup-file',
            file_name: 'dup.xlsx',
            created_at: new Date('2026-12-05T10:00:00.000Z'),
            total_count: 1,
            imported_count: 1,
            duplicate_count: 0,
            failed_count: 0,
            records_json: '[]',
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            id: 'vis-pg-1',
            organization_id: 'org-1',
            created_by_email: '',
            vendor_master_file_name: 'dup.xlsx',
            vendor_master_row_count: 0,
            po_file_name: 'po_pg.xlsx',
            po_row_count: 0,
            matched_vendor_count: 0,
            unmatched_vendor_count: 0,
            created_at: new Date('2026-12-04T10:00:00.000Z'),
          },
          {
            id: 'vis-pg-2',
            organization_id: 'org-1',
            created_by_email: 'pg@buyer.test',
            vendor_master_file_name: 'master_pg.xlsx',
            vendor_master_row_count: 2,
            po_file_name: '',
            po_row_count: 0,
            created_at: null,
          },
        ],
      })
      .mockResolvedValueOnce({
        rows: [
          {
            vendor_code: 'PG-1',
            company_name: 'PG Object Co',
            contact_person: 'PG',
            email: 'pg@co.test',
            phone: '9999999999',
            address: 'BLR',
            gstin: '',
            rating: 4,
            raw: { minorCategories: ['Panels'], city: 'Bengaluru', status: 'ACTIVE' },
          },
        ],
      });
    const pgList = await vendorUploadHistoryQueries.listUploadHistory({
      ownerKeys: ['u-1'],
      buyerIds: ['buyer-1'],
      orgIds: ['org-1'],
      limit: null,
    });
    expect(pgList.map((b) => b.fileName)).toEqual(['dup.xlsx', 'po_pg.xlsx', 'master_pg.xlsx']);

    // Expanded buyerDashboardQueries scope path (sibling orgIds + corporateEmail) and unauthenticated sub/org/email edge
    storeService.getBuyerAccountByEmail.mockResolvedValueOnce({
      id: 'b-expanded',
      organizationId: 'org-exp',
      corporateEmail: 'corp@exp.test',
    });
    buyerDashboardQueries.resolveBuyerScope.mockImplementationOnce(async (_u, _p, opts) => {
      if (opts && typeof opts.resolveBuyerAccount === 'function') {
        await opts.resolveBuyerAccount();
      }
      return {
        buyerAccount: { id: 'b-expanded', organizationId: 'org-exp', corporateEmail: 'corp@exp.test' },
        ownerIds: ['b-expanded', 'legacy@exp.test'],
        rfqBuyerIds: ['b-expanded'],
        orgIds: ['org-exp'],
      };
    });
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    const expRes = await request(app).get('/api/vendors/upload-history');
    expect(expRes.status).toBe(200);

    buyerDashboardQueries.resolveBuyerScope.mockRejectedValueOnce(new Error('scope err'));
    pool.query.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    const rejectedScopeRes = await request(app).get('/api/vendors/upload-history');
    expect(rejectedScopeRes.status).toBe(200);

    storeService.getBuyerAccountByEmail.mockResolvedValueOnce(null);
    buyerDashboardQueries.resolveBuyerScope.mockResolvedValueOnce(null);
    const mockResEmptyBuyer = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    await vendorUploadHistoryController.getUploadHistory(
      { user: { email: '', sub: '', orgId: '', role: 'buyer' }, query: {} },
      mockResEmptyBuyer,
      jest.fn()
    );
    expect(mockResEmptyBuyer.status).toHaveBeenCalledWith(401);
  });
});
