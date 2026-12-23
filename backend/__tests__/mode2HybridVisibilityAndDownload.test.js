jest.mock('pdf-lib', () => ({ PDFDocument: { load: jest.fn() } }), { virtual: true });

const request = require('supertest');
const app = require('../src/app');
const storeService = require('../src/services/storeService');
const authService = require('../src/services/authService');

const BUYER_USER = {
  id: 'usr-buyer-m2',
  email: 'buyer@externalcorp.test',
  name: 'External Buyer',
  role: 'buyer',
  orgId: 'buyer-acc-m2',
  orgName: 'External Corp',
};

const OWN_VENDOR = {
  id: 'v-m2-own',
  name: 'Own Roster Supplier',
  email: 'own@rostersupplier.test',
  phone: '+91 90000 00001',
  buyerId: 'buyer-acc-m2',
  buyerAccountId: 'buyer-acc-m2',
  addedByBuyerCompany: 'External Corp',
  source: 'buyer_uploaded',
  majorCategory: 'Automotive Spares',
  minorCategories: ['Brake Pads'],
  pincode: '757001',
  subscriptionPlan: 'premium',
  freeQuotationCredits: 5,
  unlockedRfqIds: [],
};

const NETWORK_VENDOR = {
  id: 'v-m2-net',
  name: 'Chandan Behera',
  email: 'beherachandan38@gmail.com',
  phone: '+91 90000 00002',
  source: 'procucev_network',
  majorCategory: 'Automotive Spares',
  minorCategories: ['Brake Pads'],
  pincode: '757001',
  subscriptionPlan: 'premium',
  freeQuotationCredits: 5,
  unlockedRfqIds: [],
};

function buildMode2Rfq(overrides = {}) {
  return {
    id: 'rfq-mode2-hybrid-1',
    rfqNumber: 'RFQ-M2-100',
    title: 'Mode 2 Hybrid Automotive Spares',
    category: 'Automotive Spares',
    buyerAccountId: 'buyer-acc-m2',
    buyerAccountName: 'External Corp',
    status: 'Quotes Pending',
    sourcingMode: 'mode_2',
    deliveryPincode: '757001',
    deliveryLocation: 'Mayurbhanj, Odisha',
    extractedEntities: [{ itemName: 'Brake Pads', quantity: 100, unit: 'Nos', minorCategory: 'Brake Pads' }],
    assignedVendors: [
      { id: OWN_VENDOR.id, name: OWN_VENDOR.name, email: OWN_VENDOR.email, phone: OWN_VENDOR.phone, source: 'buyer_uploaded', vendorCategory: 'Client List' },
      { id: NETWORK_VENDOR.id, name: NETWORK_VENDOR.name, email: NETWORK_VENDOR.email, phone: NETWORK_VENDOR.phone, source: 'procucev_network', vendorCategory: 'Procucev Network' },
    ],
    followUpData: {
      totalInvited: 2,
      vendors: [
        { id: OWN_VENDOR.id, vendorName: OWN_VENDOR.name, email: OWN_VENDOR.email, source: 'buyer_uploaded', vendorCategory: 'Client List' },
        { id: NETWORK_VENDOR.id, vendorName: NETWORK_VENDOR.name, email: NETWORK_VENDOR.email, source: 'procucev_network', vendorCategory: 'Procucev Network' },
      ],
    },
    quotes: [],
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

describe('Mode 2 (Hybrid Sourcing) buyer hiding, vendor provenance, and download guard', () => {
  let buyerToken;
  let ownVendorToken;
  let netVendorToken;

  beforeEach(() => {
    buyerToken = authService.generateSessionToken(BUYER_USER);
    ownVendorToken = authService.generateSessionToken({
      id: 'usr-v-own',
      email: OWN_VENDOR.email,
      name: OWN_VENDOR.name,
      role: 'vendor',
      orgId: OWN_VENDOR.id,
      orgName: OWN_VENDOR.name,
    });
    netVendorToken = authService.generateSessionToken({
      id: 'usr-v-net',
      email: NETWORK_VENDOR.email,
      name: NETWORK_VENDOR.name,
      role: 'vendor',
      orgId: NETWORK_VENDOR.id,
      orgName: NETWORK_VENDOR.name,
    });

    storeService.rfqs = [buildMode2Rfq()];
    storeService.vendors = [{ ...OWN_VENDOR }, { ...NETWORK_VENDOR }];
    storeService.buyerAccounts = [
      { id: 'buyer-acc-m2', organizationName: 'External Corp', corporateEmail: BUYER_USER.email, sourcingMode: 'mode_2' },
    ];
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('buyer-facing Mode 2 RFQ omits procucev_network vendor details from assignedVendors and masks them in followUpData.vendors', async () => {
    const res = await request(app)
      .get('/api/rfqs/rfq-mode2-hybrid-1')
      .set('Authorization', `Bearer ${buyerToken}`);

    expect(res.status).toBe(200);
    const rfq = res.body.data;
    expect(rfq.assignedVendors).toHaveLength(1);
    expect(rfq.assignedVendors[0].id).toBe(OWN_VENDOR.id);
    expect(rfq.followUpData.vendors).toHaveLength(2);
    expect(rfq.followUpData.vendors[0].id).toBe(OWN_VENDOR.id);
    expect(rfq.followUpData.vendors[1]).toEqual(
      expect.objectContaining({
        id: NETWORK_VENDOR.id,
        vendorName: 'Procucev Verified Vendor #1',
        companyName: 'Procucev Verified Vendor #1',
        vendorCategory: 'Procucev Network',
        isProcucevNetwork: true,
        email: null,
        vendorEmail: null,
        phone: null,
        vendorPhone: null,
      })
    );

    const serialized = JSON.stringify(rfq);
    expect(serialized).not.toContain(NETWORK_VENDOR.email);
    expect(serialized).not.toContain(NETWORK_VENDOR.name);
    expect(serialized).not.toContain('Confidential Vendor');
  });

  test('procucev_network vendor on Mode 2 gets isDirectClient: false and must download before quoting', async () => {
    const detailRes = await request(app)
      .get('/api/rfqs/rfq-mode2-hybrid-1')
      .set('Authorization', `Bearer ${netVendorToken}`);

    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.viewerAssignment).toEqual({
      hasAssignedVendors: true,
      isAssigned: true,
      isDirectClient: false,
      source: 'procucev_network',
    });

    // Direct quote submission before download is blocked with 403 downloadRequired
    const blockedQuoteRes = await request(app)
      .post('/api/rfqs/rfq-mode2-hybrid-1/quotes')
      .set('Authorization', `Bearer ${netVendorToken}`)
      .send({ unitPrice: 1200, totalPrice: 120000, leadTimeDays: 7 });

    expect(blockedQuoteRes.status).toBe(403);
    expect(blockedQuoteRes.body.downloadRequired).toBe(true);

    // Download/unlock the RFQ first
    const downloadRes = await request(app)
      .post('/api/rfqs/rfq-mode2-hybrid-1/download')
      .set('Authorization', `Bearer ${netVendorToken}`);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.body.unlocked).toBe(true);

    // Now quote submission succeeds
    const allowedQuoteRes = await request(app)
      .post('/api/rfqs/rfq-mode2-hybrid-1/quotes')
      .set('Authorization', `Bearer ${netVendorToken}`)
      .send({ unitPrice: 1200, totalPrice: 120000, leadTimeDays: 7 });

    expect(allowedQuoteRes.status).toBe(200);
  });

  test('buyer_uploaded vendor on Mode 2 gets isDirectClient: true and can quote without downloading', async () => {
    const detailRes = await request(app)
      .get('/api/rfqs/rfq-mode2-hybrid-1')
      .set('Authorization', `Bearer ${ownVendorToken}`);

    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.viewerAssignment).toEqual({
      hasAssignedVendors: true,
      isAssigned: true,
      isDirectClient: true,
      source: 'buyer_uploaded',
    });

    const quoteRes = await request(app)
      .post('/api/rfqs/rfq-mode2-hybrid-1/quotes')
      .set('Authorization', `Bearer ${ownVendorToken}`)
      .send({ unitPrice: 1100, totalPrice: 110000, leadTimeDays: 5 });

    expect(quoteRes.status).toBe(200);
  });

  test('Mode 0, Mode 2, and Mode 3 RFQs are visible to unrelated vendors, while Mode 1 is visible only to own buyer-uploaded/invited vendors', async () => {
    const unrelatedVendor = {
      id: 'v-unrelated-1',
      name: 'Unrelated Textiles Co',
      email: 'unrelated@textiles.test',
      source: 'procucev_network',
      majorCategory: 'Textiles & Apparel',
      minorCategories: ['Cotton Yarn'],
      pincode: '110001',
    };
    const unrelatedToken = authService.generateSessionToken({
      id: 'usr-v-unrel',
      email: unrelatedVendor.email,
      name: unrelatedVendor.name,
      role: 'vendor',
      orgId: unrelatedVendor.id,
      orgName: unrelatedVendor.name,
    });
    storeService.vendors = [{ ...OWN_VENDOR }, { ...NETWORK_VENDOR }, unrelatedVendor];
    storeService.rfqs = [
      buildMode2Rfq({ id: 'rfq-vis-m0', rfqNumber: 'RFQ-VIS-M0', sourcingMode: 'mode_0' }),
      buildMode2Rfq({ id: 'rfq-vis-m1', rfqNumber: 'RFQ-VIS-M1', sourcingMode: 'mode_1', assignedVendors: [{ id: OWN_VENDOR.id, email: OWN_VENDOR.email, source: 'buyer_uploaded' }] }),
      buildMode2Rfq({ id: 'rfq-vis-m2', rfqNumber: 'RFQ-VIS-M2', sourcingMode: 'mode_2' }),
      buildMode2Rfq({ id: 'rfq-vis-m3', rfqNumber: 'RFQ-VIS-M3', sourcingMode: 'mode_3' }),
    ];

    for (const id of ['rfq-vis-m0', 'rfq-vis-m2', 'rfq-vis-m3']) {
      const res = await request(app)
        .get(`/api/rfqs/${id}`)
        .set('Authorization', `Bearer ${unrelatedToken}`);
      expect(res.status).toBe(200);
    }

    const m1Unrelated = await request(app)
      .get('/api/rfqs/rfq-vis-m1')
      .set('Authorization', `Bearer ${unrelatedToken}`);
    expect(m1Unrelated.status).toBe(404);

    const m1Own = await request(app)
      .get('/api/rfqs/rfq-vis-m1')
      .set('Authorization', `Bearer ${ownVendorToken}`);
    expect(m1Own.status).toBe(200);
  });
});
