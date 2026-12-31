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

  test('after 50 hours from earliest bid submission, buyer details revert to Protected (stripped server-side)', async () => {
    // Add quote submitted 50h 01m ago (> 50 hours)
    const fiftyHoursOneMinAgo = new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString();
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: fiftyHoursOneMinAgo,
      },
    ];

    const singleRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${vendorToken}`);

    expect(singleRes.status).toBe(200);
    expect(singleRes.body.data.buyerDetailsHidden).toBe(true);
    expect(singleRes.body.data.buyerName).toBe('');
    expect(singleRes.body.data.buyerCompany).toBe('');
    expect(singleRes.body.data.buyerEmail).toBe('');
    expect(singleRes.body.data.buyerPhone).toBe('');
    // Another vendor whose addedByBuyerCompany is a substring ("Apex" vs "Apex Industrial Pvt Ltd")
    // does NOT cross-match as own vendor and stays masked past 50h
    const apexSubVendor = {
      id: 'v-apex-sub',
      name: 'Apex Sub Vendor',
      email: 'apex.sub@test.com',
      buyerId: 'buyer-apex-1',
      addedByBuyerCompany: 'Apex',
      majorCategory: 'Industrial Machinery',
      minorCategories: ['Centrifugal Pumps'],
      source: 'buyer_uploaded',
    };
    const apexSubToken = authService.generateSessionToken({
      id: 'user-apex-sub',
      email: apexSubVendor.email,
      role: 'vendor',
      name: apexSubVendor.name,
    });
    storeService.rfqs[0].buyerAccountId = 'buyer-apex-ind-2';
    storeService.rfqs[0].buyerAccountName = 'Apex Industrial Pvt Ltd';
    storeService.rfqs[0].buyerCompany = 'Apex Industrial Pvt Ltd';
    storeService.rfqs[0].sourcingMode = 'mode_2';
    storeService.rfqs[0].assignedVendors = [];
    storeService.rfqs[0].quotes = [
      {
        vendorId: apexSubVendor.id,
        vendorName: apexSubVendor.name,
        vendorEmail: apexSubVendor.email,
        unitPrice: 100000,
        totalPrice: 100000,
        submittedAt: new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString(),
      },
    ];
    storeService.vendors.push(apexSubVendor);
    const apexExpiredRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${apexSubToken}`);
    expect(apexExpiredRes.status).toBe(200);
    expect(apexExpiredRes.body.data.buyerDetailsHidden).toBe(true);
    expect(apexExpiredRes.body.data.buyerCompany).toBe('');
    expect(apexExpiredRes.body.data.buyerEmail).toBe('');
    expect(apexExpiredRes.body.data.buyerPhone).toBe('');
  });

  test('reveals buyer details at +49h 59m (including D1 space-separated UTC timestamps) and keeps unquoted vendors masked', async () => {
    const fortyNineHoursFiftyNineMinAgo = new Date(Date.now() - (49 * 60 + 59) * 60 * 1000);
    const d1UtcTimestamp = fortyNineHoursFiftyNineMinAgo.toISOString().replace('T', ' ').slice(0, 19);
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: d1UtcTimestamp,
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

    // Another vendor who has NOT submitted a quote stays masked
    const otherVendor = {
      id: 'v-other-privacy-2',
      name: 'Other Privacy Vendor',
      email: 'other.privacy@test.com',
      majorCategory: 'Industrial Machinery',
      minorCategories: ['Centrifugal Pumps'],
      source: 'procucev_network',
    };
    const otherToken = authService.generateSessionToken({
      id: 'user-vendor-privacy-2',
      email: otherVendor.email,
      role: 'vendor',
      name: otherVendor.name,
    });
    storeService.vendors.push(otherVendor);
    const otherRes = await request(app)
      .get(`/api/rfqs/${sampleRfq.id}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(otherRes.status).toBe(200);
    expect(otherRes.body.data.buyerDetailsHidden).toBe(true);
    expect(otherRes.body.data.buyerCompany).toBe('');
    expect(otherRes.body.data.buyerEmail).toBe('');
    expect(otherRes.body.data.buyerPhone).toBe('');
  });

  test('batch-hydrates buyerPhone and buyerCompany from buyer_accounts in one query and skips expired RFQs', async () => {
    const domainQueries = require('../src/db/domainQueries');
    storeService.buyerAccounts = [];
    storeService.rfqs[0].buyerCompany = undefined;
    storeService.rfqs[0].buyerPhone = undefined;
    storeService.rfqs[0].buyerContact = undefined;
    storeService.rfqs[0].sourcingMode = 'mode_3';
    storeService.rfqs[0].quotes = [
      {
        vendorId: vendorRecord.id,
        vendorName: vendorRecord.name,
        vendorEmail: vendorRecord.email,
        unitPrice: 240000,
        totalPrice: 480000,
        submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
      },
    ];
    const expiredRfq = {
      ...JSON.parse(JSON.stringify(sampleRfq)),
      id: 'rfq-privacy-expired-101',
      rfqNumber: 'RFQ-PRIVACY-101',
      buyerAccountId: 'buyer-acc-expired',
      buyerPhone: undefined,
      buyerContact: undefined,
      sourcingMode: 'mode_3',
      quotes: [
        {
          vendorId: vendorRecord.id,
          vendorName: vendorRecord.name,
          vendorEmail: vendorRecord.email,
          unitPrice: 240000,
          totalPrice: 480000,
          submittedAt: new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString(),
        },
      ],
    };
    storeService.rfqs.push(expiredRfq);
    const buyerBatchSpy = jest
      .spyOn(domainQueries, 'getBuyerAccountsByIdsFromDB')
      .mockResolvedValue([
        {
          id: sampleRfq.buyerAccountId,
          organizationName: 'Cold Isolate Buyer Pvt Ltd',
          corporateEmail: 'cold@buyer.test',
          mobileNumber: '+919381877013',
        },
      ]);

    try {
      const listRes = await request(app)
        .get('/api/rfqs')
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(listRes.status).toBe(200);
      expect(buyerBatchSpy).toHaveBeenCalledTimes(1);
      expect(buyerBatchSpy).toHaveBeenCalledWith([sampleRfq.buyerAccountId]);
      const activeItem = listRes.body.data.find((r) => r.id === sampleRfq.id);
      const expiredItem = listRes.body.data.find((r) => r.id === expiredRfq.id);
      expect(activeItem.buyerDetailsHidden).toBe(false);
      expect(activeItem.buyerPhone).toBe('+919381877013');
      expect(expiredItem.buyerDetailsHidden).toBe(true);
      expect(expiredItem.buyerPhone).toBe('');

      // Batch error is logged and handled gracefully without failing the request
      buyerBatchSpy.mockRejectedValueOnce(new Error('D1 read timeout'));
      const fallbackRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(fallbackRes.status).toBe(200);
      expect(fallbackRes.body.data.buyerDetailsHidden).toBe(false);

    } finally {
      buyerBatchSpy.mockRestore();
    }

    // Direct domainQueries.getBuyerAccountsByIdsFromDB handles empty/dedupe/chunked IDs
    const pool = require('../src/db/pool');
    const prevPool = pool.pool;
    pool.pool = {};
    const querySpy = jest.spyOn(pool, 'query').mockResolvedValue({
      rows: [{ raw: JSON.stringify({ id: 'b-1', organizationName: 'One', mobileNumber: '+911111111111' }) }],
    });
    try {
      await expect(domainQueries.getBuyerAccountsByIdsFromDB([])).resolves.toEqual([]);
      await expect(domainQueries.getBuyerAccountsByIdsFromDB([' ', ''])).resolves.toEqual([]);
      const batched = await domainQueries.getBuyerAccountsByIdsFromDB(['b-1', 'b-1', 'b-2']);
      expect(batched).toHaveLength(1);
      expect(querySpy).toHaveBeenCalledTimes(1);
    } finally {
      querySpy.mockRestore();
      pool.pool = prevPool;
    }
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

  test('mode_2 and mode_3 mask buyer details before submission, reveal for 50h after submission, and re-mask after 50h unless awarded', async () => {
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
      expect(openRes.body.data.buyerPhone).toBe('');

      // Bid Submitted reveals buyer details for 50h in mode_2 and mode_3
      storeService.rfqs[0].quotes = [
        {
          vendorId: vendorRecord.id,
          vendorName: vendorRecord.name,
          vendorEmail: vendorRecord.email,
          status: 'submitted',
          unitPrice: 240000,
          totalPrice: 480000,
          submittedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString(),
        },
      ];
      const bidRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(bidRes.status).toBe(200);
      expect(bidRes.body.data.buyerDetailsHidden).toBe(false);
      expect(bidRes.body.data.buyerCompany).toBe(sampleRfq.buyerCompany);
      expect(bidRes.body.data.buyerEmail).toBe(sampleRfq.buyerEmail);
      expect(bidRes.body.data.buyerPhone).toBe(sampleRfq.buyerPhone);

      // Resubmit after 50h from FIRST submission remains masked (anchored to earliest submission)
      storeService.rfqs[0].quotes = [
        {
          vendorId: vendorRecord.id,
          vendorName: vendorRecord.name,
          vendorEmail: vendorRecord.email,
          status: 'submitted',
          unitPrice: 240000,
          totalPrice: 480000,
          submittedAt: new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString(),
        },
        {
          vendorId: vendorRecord.id,
          vendorName: vendorRecord.name,
          vendorEmail: vendorRecord.email,
          status: 'submitted',
          unitPrice: 230000,
          totalPrice: 460000,
          submittedAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
        },
      ];
      const expiredRes = await request(app)
        .get(`/api/rfqs/${sampleRfq.id}`)
        .set('Authorization', `Bearer ${vendorToken}`);
      expect(expiredRes.status).toBe(200);
      expect(expiredRes.body.data.buyerDetailsHidden).toBe(true);
      expect(expiredRes.body.data.buyerCompany).toBe('');
      expect(expiredRes.body.data.buyerEmail).toBe('');
      expect(expiredRes.body.data.buyerPhone).toBe('');

      // Formal award via quote.awarded=true OR awardedVendor name match reveals buyer identity even after 50h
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
