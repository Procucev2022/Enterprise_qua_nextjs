const request = require('supertest');
const app = require('../src/app');
const authService = require('../src/services/authService');
const storeService = require('../src/services/storeService');
const { authHeader } = require('./testHelpers');

// Category updates are now ownership-scoped to the vendor matching the
// record's own email (see vendorController.assertVendorOwnership), so v-001
// must be edited as its actual owner (rajesh@apexindustrial.in), not the
// generic 'vendor' test user.
function v001AuthHeader(email = 'rajesh-cat@apexindustrial.in') {
  const token = authService.generateSessionToken({
    id: 'usr-vendor-v001',
    email,
    name: 'Rajesh Nair',
    role: 'vendor',
    orgId: 'org-vendor-v001',
    orgName: 'Apex Industrial Dynamics Pvt Ltd',
  });
  return { Authorization: `Bearer ${token}` };
}

function buyerAuthHeader(email = 'buyer@example.com') {
  const token = authService.generateSessionToken({
    id: 'usr-buyer-test',
    email,
    name: 'Test Buyer',
    role: 'buyer',
    orgId: 'org-buyer-test',
    orgName: 'Test Buyer Company',
  });
  return { Authorization: `Bearer ${token}` };
}

describe('Vendor Category Dual-Stream Reconciliation API', () => {
  jest.setTimeout(20000);
  let ownedVendorId;
  let vendorMasterIngestionVendorId;

  beforeAll(async () => {
    storeService.vendors = storeService.vendors.filter((v) => v.email !== 'rajesh-cat@apexindustrial.in');
    storeService.vendors = storeService.vendors.filter((v) => v.id !== 'v-master-test-vendor-123');
    
    const created = await request(app).post('/api/vendors').set(v001AuthHeader()).send({
      name: 'Apex Industrial Dynamics Pvt Ltd',
      email: 'rajesh-cat@apexindustrial.in',
      majorCategory: 'Engineering Spares - Mechanical',
    });
    ownedVendorId = created.body.data.id;

    // Create a vendor with vendor_master_ingestion source
    const vendorMasterIngestionVendor = {
      id: 'v-master-test-vendor-123',
      name: 'Veera Solutions Pvt LTD',
      email: 'veerababu.v@procucev.com',
      source: 'vendor_master_ingestion',
      masterRecordId: 'vmr-c9323ff8-d457-4cb1-bd3a-ea8bad931c87',
      majorCategory: 'IT',
      minorCategories: ['Software'],
    };
    storeService.vendors.push(vendorMasterIngestionVendor);
    vendorMasterIngestionVendorId = vendorMasterIngestionVendor.id;
  }, 20000);

  test('PUT /api/vendors/:id/categories reconciles categories', async () => {
    const res = await request(app)
      .put(`/api/vendors/${ownedVendorId}/categories`)
      .set(v001AuthHeader())
      .send({
        clientMappedCategories: ['Pumps & Accessories'],
        vendorSelectedCategories: ['Pumps & Accessories', 'Compressors & Accessories'],
      });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.isCategoryAligned).toBe(true);
    expect(res.body.data.vendorSelectedCategories).toContain('Pumps & Accessories');
  });

  test('PUT /api/vendors/:id/categories returns 404 for invalid vendor', async () => {
    const res = await request(app)
      .put('/api/vendors/invalid-vendor-id/categories')
      .set(authHeader('vendor'))
      .send({
        clientMappedCategories: [],
        vendorSelectedCategories: [],
      });

    expect(res.statusCode).toBe(404);
  });

  test('PUT /api/vendors/:id/categories requires authentication', async () => {
    const res = await request(app).put('/api/vendors/v-001/categories').send({});
    expect(res.statusCode).toBe(401);
  });

  test('PUT /api/vendors/:id allows buyer to update categories on vendor_master_ingestion vendor (200 OK)', async () => {
    const res = await request(app)
      .put(`/api/vendors/${vendorMasterIngestionVendorId}`)
      .set(buyerAuthHeader())
      .send({
        majorCategory: 'IT',
        minorCategories: ['Laptop'],
      });

    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.majorCategory).toBe('IT');
    expect(res.body.data.minorCategories).toContain('Laptop');
  });

  test('PUT /api/vendors/:id denies buyer from updating unowned vendor with ONLY non-category fields (403)', async () => {
    const res = await request(app)
      .put(`/api/vendors/${vendorMasterIngestionVendorId}`)
      .set(buyerAuthHeader())
      .send({
        name: 'Hacked Name',
        email: 'hacked@example.com',
      });

    // Should get 403 because buyer is trying to update non-category fields only
    // on a vendor they don't own (no category fields in request)
    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('permission');
  });

  test('PUT /api/vendors/:id buyer category update ignores non-category fields (200 OK)', async () => {
    const res = await request(app)
      .put(`/api/vendors/${vendorMasterIngestionVendorId}`)
      .set(buyerAuthHeader())
      .send({
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
        name: 'Should Be Ignored',
        email: 'ignored@example.com',
      });

    // Should succeed because buyer is updating categories (even though other fields are present)
    // The name and email should be ignored (not updated)
    expect(res.statusCode).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.majorCategory).toBe('Mechanical');
    expect(res.body.data.minorCategories).toContain('Valves');
    // Name should NOT be updated (stays as original)
    expect(res.body.data.name).toBe('Veera Solutions Pvt LTD');
  });

  test('PUT /api/vendors/:id denies buyer from updating categories on tenant-owned vendor_master_ingestion vendor (403)', async () => {
    const storeService = require('../src/services/storeService');
    const foreignTenantVendor = storeService.addVendor({
      name: 'Foreign Tenant Master Vendor',
      email: 'foreign-master@example.com',
      source: 'vendor_master_ingestion',
      organizationId: 'org-other-tenant-999',
      majorCategory: 'IT',
      minorCategories: ['Networking'],
    });

    const res = await request(app)
      .put(`/api/vendors/${foreignTenantVendor.id}`)
      .set(buyerAuthHeader())
      .send({
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
      });

    expect(res.statusCode).toBe(403);
    expect(res.body.success).toBe(false);
  });

  test('PUT /api/vendors/v-master-* updates caller org master record even when a foreign vendors row shares the master id', async () => {
    const storeService = require('../src/services/storeService');
    const vendorIngestionQueries = require('../src/db/vendorIngestionQueries');
    const foreignMasterVendor = storeService.addVendor({
      name: 'Veera Solutions Pvt LTD',
      email: 'veerababu.v@procucev.com',
      masterRecordId: 'vmr-c9323ff8-d457-4cb1-bd3a-ea8bad931c87',
      buyerId: 'ba-other-buyer-999',
      source: 'vendor_master_ingestion',
    });

    const findSpy = jest.spyOn(vendorIngestionQueries, 'findVendorMasterRecord').mockResolvedValue({
      id: 'vmr-c9323ff8-d457-4cb1-bd3a-ea8bad931c87',
      organizationId: 'org-test',
      companyName: 'Veera Solutions Pvt LTD',
      email: 'veerababu.v@procucev.com',
      source: 'vendor_master_ingestion',
    });
    const updateMasterSpy = jest.spyOn(vendorIngestionQueries, 'updateVendorMasterRecordActiveStatus').mockResolvedValue({
      id: 'vmr-c9323ff8-d457-4cb1-bd3a-ea8bad931c87',
      organizationId: 'org-test',
      majorCategory: 'IT',
      minorCategories: ['Laptop'],
    });

    try {
      const res = await request(app)
        .put(`/api/vendors/v-master-${foreignMasterVendor.masterRecordId}`)
        .set(buyerAuthHeader())
        .send({
          majorCategory: 'IT',
          minorCategories: ['Laptop'],
          vendorEmail: 'veerababu.v@procucev.com',
        });

      expect(res.statusCode).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.majorCategory).toBe('IT');
      expect(res.body.data.minorCategories).toContain('Laptop');
      expect(updateMasterSpy).toHaveBeenCalledWith(
        'vmr-c9323ff8-d457-4cb1-bd3a-ea8bad931c87',
        'org-test',
        expect.objectContaining({ majorCategory: 'IT', minorCategories: ['Laptop'] })
      );
    } finally {
      findSpy.mockRestore();
      updateMasterSpy.mockRestore();
    }
  });
});



