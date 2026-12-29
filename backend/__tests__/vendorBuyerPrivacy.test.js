const request = require('supertest');
const app = require('../src/app');
const storeService = require('../src/services/storeService');
const authService = require('../src/services/authService');

describe('Vendor Dashboard — Hide Buyer Details for 48 Hours', () => {
  const vendorUser = {
    id: 'user-vendor-privacy-1',
    email: 'privacy.vendor@test.com',
    role: 'vendor',
    name: 'Privacy Test Vendor',
  };
  const vendorToken = authService.generateSessionToken(vendorUser);

  const vendorRecord = {
    id: 'v-privacy-1',
    name: 'Privacy Test Vendor Co',
    email: 'privacy.vendor@test.com',
    phone: '+91 99999 88888',
    majorCategory: 'Industrial Machinery',
    minorCategories: ['Centrifugal Pumps'],
    source: 'procucev_network',
  };

  const sampleRfq = {
    id: 'rfq-privacy-test-100',
    rfqNumber: 'RFQ-PRIVACY-100',
    title: 'Precision Centrifugal Pumps Requirement',
    category: 'Industrial Machinery',
    buyerAccountId: 'buyer-acc-confidential',
    buyerAccountName: 'Confidential Global Corp',
    buyerName: 'Vikram Mehta (VP Procurement)',
    buyerCompany: 'Confidential Global Corp',
    buyerEmail: 'vikram.mehta@confidential.com',
    buyerContact: '+91 98111 22233',
    buyerPhone: '+91 98111 22233',
    status: 'Quotes Pending',
    sourcingMode: 'mode_0',
    budget: 500000,
    extractedEntities: [
      { itemName: 'Centrifugal Pump 150 m3/hr', quantity: 2, unit: 'Nos', minorCategory: 'Centrifugal Pumps' },
    ],
    quotes: [],
    assignedVendors: [
      { id: vendorRecord.id, name: vendorRecord.name, email: vendorRecord.email },
    ],
    createdAt: new Date().toISOString(),
  };

  beforeEach(() => {
    storeService.rfqs = [JSON.parse(JSON.stringify(sampleRfq))];
    storeService.vendors = [JSON.parse(JSON.stringify(vendorRecord))];
  });

  test('vendor who has NOT submitted a bid has buyer details hidden', async () => {
    const res = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.rfqNumber).toBe(sampleRfq.rfqNumber);
    // No bid submitted yet -> buyerDetailsHidden is true and buyer fields are stripped
    expect(res.body.data.buyerDetailsHidden).toBe(true);
    expect(res.body.data.buyerName).toBe('');
    expect(res.body.data.buyerCompany).toBe('');
    expect(res.body.data.buyerEmail).toBe('');
    expect(res.body.data.buyerPhone).toBe('');
  });

  test('vendor who submits a draft quote still has buyer details hidden', async () => {
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        status: 'draft',
        isDraft: true,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: new Date().toISOString(),
      },
    ];

    const res = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.buyerDetailsHidden).toBe(true);
    expect(res.body.data.buyerCompany).toBe('');
    expect(res.body.data.buyerEmail).toBe('');
    expect(res.body.data.buyerPhone).toBe('');
  });

  test('vendor who submits a bid sees buyer details for the first 50 hours', async () => {
    // Add quote submitted 2 hours ago (within 50 hours)
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: twoHoursAgo,
      },
    ];

    // 1. GET /api/rfqs (list)
    const listRes = await request(app)
      .get('/api/rfqs')
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(listRes.status).toBe(200);
    const rfqInList = listRes.body.data.find((r) => r.id === sampleRfq.id);
    expect(rfqInList).toBeDefined();
    expect(rfqInList.buyerDetailsHidden).toBe(false);
    expect(rfqInList.buyerCompany).toBe(sampleRfq.buyerCompany);
    expect(rfqInList.buyerEmail).toBe(sampleRfq.buyerEmail);
    expect(rfqInList.buyerPhone).toBe(sampleRfq.buyerPhone);
    expect(rfqInList.buyerDetailsVisibleUntil).toBeDefined();

    // 2. GET /api/rfqs/:id (single RFQ)
    const singleRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.buyerDetailsHidden).toBe(false);
    expect(singleRes.body.data.buyerName).toBe(sampleRfq.buyerName);
    expect(singleRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
    expect(singleRes.body.data.buyerEmail).toBe(sampleRfq.buyerEmail);
    expect(singleRes.body.data.buyerPhone).toBe(sampleRfq.buyerPhone);
  });

  test('after 48/50 hours from earliest bid submission, buyer name and company remain visible', async () => {
    // Add quote submitted 51 hours ago (> 48 hours)
    const fiftyOneHoursAgo = new Date(Date.now() - 51 * 60 * 60 * 1000).toISOString();
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: fiftyOneHoursAgo,
      },
    ];

    const singleRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.buyerDetailsHidden).toBe(false);
    expect(singleRes.body.data.buyerName).toBe(sampleRfq.buyerName);
    expect(singleRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
    expect(singleRes.body.data.buyerEmail).toBe(sampleRfq.buyerEmail);
    expect(singleRes.body.data.buyerPhone).toBe(sampleRfq.buyerPhone);
  });

  test('email-submitted quote matched by submittedByEmail exposes buyer details for 50 hours', async () => {
    const oneHourAgo = new Date(Date.now() - 1 * 60 * 60 * 1000).toISOString();
    storeService.rfqs[0].quotes = [
      {
        vendorId: 'legacy-email-vendor-id',
        vendorName: vendorRecord.name,
        submittedByEmail: vendorRecord.email,
        source: 'email',
        submissionMethod: 'Email Submission',
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: oneHourAgo,
      },
    ];

    const singleRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.buyerDetailsHidden).toBe(false);
    expect(singleRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
    expect(singleRes.body.data.buyerEmail).toBe(sampleRfq.buyerEmail);
    expect(singleRes.body.data.buyerPhone).toBe(sampleRfq.buyerPhone);
    expect(singleRes.body.data.buyerDetailsVisibleUntil).toBeDefined();
    expect(singleRes.body.data.quotes).toHaveLength(1);
    expect(singleRes.body.data.quotes[0].submissionMethod).toBe('Email Submission');
  });

  test('direct buyer-invited RFQs (Mode 1 or buyer-uploaded Mode 2) always expose buyer details', async () => {
    storeService.rfqs[0].sourcingMode = 'mode_1';
    storeService.rfqs[0].quotes = [];

    const singleRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.buyerDetailsHidden).toBe(false);
    expect(singleRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
  });

  test('mode_2 and mode_3 mask BOTH buyer name and email pre-award across Open and Bid Submitted, revealing only after formal award', async () => {
    for (const blindMode of ['mode_2', 'mode_3']) {
      storeService.rfqs[0] = {
        ...JSON.parse(JSON.stringify(sampleRfq)),
        sourcingMode: blindMode,
        isPublic: blindMode === 'mode_3',
        quotes: [],
      };

      const openRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(openRes.status).toBe(200);
      expect(openRes.body.data.buyerDetailsHidden).toBe(true);
      expect(openRes.body.data.buyerName).toBe('');
      expect(openRes.body.data.buyerCompany).toBe('');
      expect(openRes.body.data.buyerEmail).toBe('');

      // Bid Submitted pre-award remains masked in mode_2 and mode_3
      storeService.rfqs[0].quotes = [
        {
          vendorId: vendorRecord.id,
          vendorName: vendorRecord.name,
          vendorEmail: vendorRecord.email,
          status: 'submitted',
          unitPrice: 240000,
          totalPrice: 480000,
          submittedAt: new Date().toISOString(),
        },
      ];
      const bidRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(bidRes.status).toBe(200);
      expect(bidRes.body.data.buyerDetailsHidden).toBe(true);
      expect(bidRes.body.data.buyerName).toBe('');
      expect(bidRes.body.data.buyerCompany).toBe('');
      expect(bidRes.body.data.buyerEmail).toBe('');

      // Formal award via quote.awarded=true OR awardedVendor name match reveals buyer identity
      storeService.rfqs[0].awardedVendorId = undefined;
      storeService.rfqs[0].awardedVendor = vendorRecord.name;
      const awardNameRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(awardNameRes.status).toBe(200);
      expect(awardNameRes.body.data.buyerDetailsHidden).toBe(false);

      // Formal award via awardedVendorId reveals buyer identity
      storeService.rfqs[0].awardedVendor = undefined;
      storeService.rfqs[0].awardedVendorId = vendorRecord.id;
      storeService.rfqs[0].status = 'PO Generated';
      const awardRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(awardRes.status).toBe(200);
      expect(awardRes.body.data.buyerDetailsHidden).toBe(false);
      expect(awardRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
      expect(awardRes.body.data.buyerEmail).toBe(sampleRfq.buyerEmail);
    }
  });
});
