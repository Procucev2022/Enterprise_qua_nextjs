const express = require('express');
const request = require('supertest');
const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
const domainQueries = require('../src/db/domainQueries');
const vendorController = require('../src/controllers/vendorController');
const d1Bridge = require('../src/db/d1Bridge');
const { queryCache } = require('../src/db/queryCache');

describe('Vendors Directory accountFilter parity (with_login vs catalog_only)', () => {
  let db;

  beforeEach(() => {
    queryCache.clear();
    db = createD1SqliteDatabase();
    installD1Binding(db);

    db.prepare(`INSERT INTO role (uuid, role_name) VALUES ('r-vendor', 'vendor'), ('r-buyer', 'buyer')`).run();
    db.prepare(`
      INSERT INTO "user" (uuid, username, email, password, full_name, phone, is_active, role_uuid, created_ts)
      VALUES
        ('u-vend-id', 'byid@vendor.test', 'byid@vendor.test', 'h', 'By ID', '+919800000011', 1, 'r-vendor', '2026-12-01T10:00:00Z'),
        ('u-vend-email', 'byemail@vendor.test', 'byemail@vendor.test', 'h', 'By Email', '+919800000012', 1, 'r-vendor', '2026-12-02T10:00:00Z'),
        ('u-buyer', 'buyer@vendor.test', 'buyer@vendor.test', 'h', 'Not Vendor', '+919800000013', 1, 'r-buyer', '2026-12-03T10:00:00Z')
    `).run();

    db.prepare(`
      INSERT INTO vendors (id, email, source, status, created_at, updated_at, raw)
      VALUES
        ('u-vend-id', 'byid@vendor.test', 'admin_control', 'ACTIVE_VERIFIED', '2026-12-05T10:00:00Z', '2026-12-05T10:00:00Z', '{"id":"u-vend-id","name":"Vendor Linked By ID","email":"byid@vendor.test"}'),
        ('v-legacy-email', 'BYEMAIL@VENDOR.TEST', 'procucev_network', 'ACTIVE_VERIFIED', '2026-12-04T10:00:00Z', '2026-12-04T10:00:00Z', '{"id":"v-legacy-email","name":"Vendor Linked By Email","email":"BYEMAIL@VENDOR.TEST"}'),
        ('v-catalog-only', 'catalog@vendor.test', 'procucev_network', 'PENDING', '2026-12-03T10:00:00Z', '2026-12-03T10:00:00Z', '{"id":"v-catalog-only","name":"Catalog Only Co","email":"catalog@vendor.test"}'),
        ('v-buyer-email', 'buyer@vendor.test', 'procucev_network', 'ACTIVE', '2026-12-02T10:00:00Z', '2026-12-02T10:00:00Z', '{"id":"v-buyer-email","name":"Buyer Email Co","email":"buyer@vendor.test"}')
    `).run();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('filters with_login and catalog_only accurately using indexed SQLite D1 queries', async () => {
    const withLogin = await domainQueries.getVendorsPageFromDB({
      limit: 20,
      offset: 0,
      accountFilter: 'with_login',
    });
    expect(withLogin.rows.map((r) => r.id)).toEqual(['u-vend-id', 'v-legacy-email']);

    const catalogOnly = await domainQueries.getVendorsPageFromDB({
      limit: 20,
      offset: 0,
      accountFilter: 'catalog_only',
    });
    expect(catalogOnly.rows.map((r) => r.id)).toEqual(['v-catalog-only', 'v-buyer-email']);
    expect(d1Bridge.getD1Binding()).toBeTruthy();

    // Verify EXPLAIN QUERY PLAN never full-scans "user" inside the email EXISTS branch
    const emailPlan = db.prepare(`
      EXPLAIN QUERY PLAN
      SELECT 1 FROM "user" u
      JOIN role r ON r.uuid = u.role_uuid
      WHERE u.email = trim('byemail@vendor.test') COLLATE NOCASE
        AND lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
    `).all();
    expect(emailPlan.map((p) => p.detail).join('\n')).toContain('idx_user_email_nocase');
  });

  test('GET /api/vendors forwards accountFilter through validation and returns matching rows', async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.user = { id: 'cm-1', role: 'category_manager', email: 'cm@procucev.com' };
      next();
    });
    app.get('/api/vendors', vendorController.getVendors);

    const resLogin = await request(app).get('/api/vendors?page=1&pageSize=20&accountFilter=with_login');
    expect(resLogin.status).toBe(200);
    expect(resLogin.body.data.map((r) => r.id)).toEqual(['u-vend-id', 'v-legacy-email']);

    const resBad = await request(app).get('/api/vendors?page=1&pageSize=20&accountFilter=invalid_mode');
    expect(resBad.status).toBe(400);
  });
});
