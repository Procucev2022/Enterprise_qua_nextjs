// A vendor must never receive other vendors' data with an RFQ. The vendor RFQ list and detail
// responses used to carry the whole roster: assignedVendors and followUpData.vendors (each invited
// supplier's name, email, phone, GSTIN, PAN, turnover and bid status), vendorInvitationTargets,
// every vendor's inquiries and the award to a competitor.
const request = require('supertest');
const app = require('../src/app');
const storeService = require('../src/services/storeService');
const authService = require('../src/services/authService');
const mailerService = require('../src/services/mailerService');
const rfqController = require('../src/controllers/rfqController');
const { VENDOR_RFQ_HIDDEN_FIELDS, VENDOR_RFQ_AWARD_FIELDS, RFQ_INQUIRY_MESSAGES } = require('../src/config/constants');

const VIEWER = {
  id: 'v-viewer-1',
  name: 'Viewer Pumps Pvt Ltd',
  email: 'sales@viewerpumps.test',
  phone: '+91 90000 11111',
  majorCategory: 'Industrial Machinery',
  minorCategories: ['Centrifugal Pumps'],
  source: 'procucev_network',
};
const COMPETITOR = {
  id: 'v-rival-2',
  name: 'Rival Flow Systems',
  email: 'bids@rivalflow.test',
  phone: '+91 98888 77777',
  gstin: '27AAACR1234M1Z5',
  pan: 'AAACR1234M',
  annualTurnover: '45 Cr',
};
const RIVAL_INQUIRY = {
  id: 'inq-rival',
  vendorId: COMPETITOR.id,
  vendorName: COMPETITOR.name,
  vendorEmail: COMPETITOR.email,
  message: 'Our price assumes 30 day credit.',
};
const BROADCASTS = [
  { id: 'b-buyer', authorRole: 'buyer', authorName: 'Rahul Buyer', authorEmail: 'rahul@buyercorp.test', message: 'Drawing revision C attached.' },
  { id: 'b-cm', authorRole: 'category_manager', authorName: 'Priya CM', authorEmail: 'priya@procucev.com', message: 'Deadline unchanged.' },
];

function buildRfq(overrides = {}) {
  return {
    id: 'rfq-competitor-privacy-1',
    rfqNumber: 'RFQ-PRIV-200',
    title: 'Centrifugal pumps for the cooling tower',
    category: 'Industrial Machinery',
    buyerAccountId: 'buyer-acc-1',
    buyerAccountName: 'Buyer Corp',
    status: 'Quotes Pending',
    sourcingMode: 'mode_2',
    extractedEntities: [{ itemName: 'Centrifugal pump 150 m3/hr', quantity: 2, unit: 'Nos', minorCategory: 'Centrifugal Pumps' }],
    assignedVendors: [
      { id: VIEWER.id, name: VIEWER.name, email: VIEWER.email, phone: VIEWER.phone },
      { id: COMPETITOR.id, name: COMPETITOR.name, email: COMPETITOR.email, phone: COMPETITOR.phone },
    ],
    followUpData: {
      totalInvited: 2,
      vendors: [
        { id: VIEWER.id, name: VIEWER.name, email: VIEWER.email, bidStatus: 'Pending' },
        { ...COMPETITOR, bidStatus: 'Submitted', freeQuotationCredits: 3 },
      ],
    },
    vendorInvitationTargets: [{ vendorId: COMPETITOR.id, recipientEmail: COMPETITOR.email, recipientName: COMPETITOR.name }],
    inquiries: [
      { id: 'inq-own', vendorId: VIEWER.id, vendorName: VIEWER.name, vendorEmail: VIEWER.email, message: 'Is a spare impeller included?' },
      { ...RIVAL_INQUIRY },
    ],
    quotes: [
      { id: 'q-rival', vendorId: COMPETITOR.id, vendorName: COMPETITOR.name, vendorEmail: COMPETITOR.email, totalPrice: 410000, submittedAt: new Date().toISOString() },
    ],
    sharedBuyerEmails: ['second.buyer@buyercorp.test'],
    sharedBuyerAccountIds: ['buyer-acc-2'],
    closedByEmail: 'cm.one@procucev.com',
    extendedByEmail: 'cm.two@procucev.com',
    createdAt: new Date().toISOString(),
    ...overrides,
  };
}

const competitorTraces = [COMPETITOR.email, COMPETITOR.phone, COMPETITOR.gstin, COMPETITOR.pan, RIVAL_INQUIRY.message, '410000'];

describe('vendor RFQ responses carry no other vendor data', () => {
  const viewerToken = authService.generateSessionToken({ id: 'usr-viewer-1', email: VIEWER.email, role: 'vendor', name: VIEWER.name });
  const managerToken = authService.generateSessionToken({ id: 'usr-cm-1', email: 'cm.lead@procucev.com', role: 'category_manager', name: 'CM Lead' });

  beforeEach(() => {
    storeService.rfqs = [buildRfq()];
    storeService.vendors = [{ ...VIEWER }, { ...COMPETITOR }];
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('the RFQ list and the RFQ detail hold only the viewer\'s own entries', async () => {
    const listRes = await request(app).get('/api/rfqs').set('Authorization', `Bearer ${viewerToken}`);
    const detailRes = await request(app).get('/api/rfqs/rfq-competitor-privacy-1').set('Authorization', `Bearer ${viewerToken}`);

    expect(listRes.status).toBe(200);
    expect(detailRes.status).toBe(200);
    const fromList = listRes.body.data.find((rfq) => rfq.id === 'rfq-competitor-privacy-1');
    for (const rfq of [fromList, detailRes.body.data]) {
      expect(rfq.assignedVendors).toEqual([{ id: VIEWER.id, name: VIEWER.name, email: VIEWER.email, phone: VIEWER.phone }]);
      expect(rfq.inquiries.map((inquiry) => inquiry.id)).toEqual(['inq-own']);
      expect(rfq.quotes).toEqual([]);
      expect(rfq.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: true, isAssigned: true }));
      for (const field of VENDOR_RFQ_HIDDEN_FIELDS) expect(rfq).not.toHaveProperty(field);
      const serialized = JSON.stringify(rfq);
      for (const trace of competitorTraces) expect(serialized).not.toContain(trace);
    }
  });

  test('a posted question joins the viewer\'s own thread under its signed-in email and profile name', async () => {
    const acknowledge = jest.spyOn(mailerService, 'sendVendorIssueAcknowledgementEmail').mockResolvedValue({ sent: true });

    const res = await request(app)
      .post('/api/rfqs/rfq-competitor-privacy-1/inquiries')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ message: 'Can you share the pump curve?', vendorEmail: COMPETITOR.email, vendorName: COMPETITOR.name });
    await new Promise((resolve) => setImmediate(resolve));

    expect(res.status).toBe(201);
    expect(res.body.data).toEqual(expect.objectContaining({ id: 'inq-own', vendorEmail: VIEWER.email, vendorName: VIEWER.name }));
    expect(res.body.data.messages.map((entry) => entry.message)).toEqual(['Is a spare impeller included?', 'Can you share the pump curve?']);
    expect(res.body.rfq.inquiries.map((inquiry) => inquiry.id)).toEqual(['inq-own']);
    expect(res.body.rfq.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: true, isAssigned: true }));
    const serialized = JSON.stringify(res.body);
    for (const trace of competitorTraces) expect(serialized).not.toContain(trace);
    // The acknowledgement, which copies the buyer, goes to the address the question was filed under.
    expect(acknowledge).toHaveBeenCalledWith(VIEWER.email, expect.objectContaining({ vendorName: VIEWER.name }));
    expect(storeService.getRFQById('rfq-competitor-privacy-1').inquiries.find((inquiry) => inquiry.id === 'inq-rival'))
      .toEqual(RIVAL_INQUIRY);
  });

  test('a vendor cannot post a question on an RFQ it may not open, nor reply to one', async () => {
    storeService.rfqs = [buildRfq({
      sourcingMode: 'mode_1',
      assignedVendors: [{ id: COMPETITOR.id, email: COMPETITOR.email }],
      followUpData: { vendors: [{ ...COMPETITOR }] },
      category: 'Office Furniture',
      extractedEntities: [],
    })];
    const addInquiry = jest.spyOn(storeService, 'addInquiryToRFQ');
    const reply = jest.spyOn(storeService, 'replyToRFQInquiry');

    const post = await request(app)
      .post('/api/rfqs/rfq-competitor-privacy-1/inquiries')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ message: 'Question' });
    const answer = await request(app)
      .post('/api/rfqs/rfq-competitor-privacy-1/inquiries/inq-rival/reply')
      .set('Authorization', `Bearer ${viewerToken}`)
      .send({ reply: 'Pretending to be the buyer' });

    expect(post.status).toBe(404);
    expect(post.body.rfq).toBeUndefined();
    expect(answer.status).toBe(403);
    expect(answer.body.error).toBe(RFQ_INQUIRY_MESSAGES.VENDOR_REPLY_FORBIDDEN);
    expect(addInquiry).not.toHaveBeenCalled();
    expect(reply).not.toHaveBeenCalled();
  });

  test('a buyer cannot reply on another buyer\'s RFQ', async () => {
    const reply = jest.spyOn(storeService, 'replyToRFQInquiry');
    const otherBuyerToken = authService.generateSessionToken({ id: 'usr-buyer-x', email: 'buyer.x@another.test', role: 'buyer', name: 'Other Buyer' });

    const res = await request(app)
      .post('/api/rfqs/rfq-competitor-privacy-1/inquiries/inq-rival/reply')
      .set('Authorization', `Bearer ${otherBuyerToken}`)
      .send({ reply: 'Not my RFQ' });

    expect(res.status).toBe(404);
    expect(reply).not.toHaveBeenCalled();
  });

  test('a vendor outside an explicit invite list learns only that it is not on it', async () => {
    storeService.rfqs = [buildRfq({ assignedVendors: [{ id: COMPETITOR.id, name: COMPETITOR.name, email: COMPETITOR.email }], sourcingMode: 'mode_0' })];

    const res = await request(app).get('/api/rfqs/rfq-competitor-privacy-1').set('Authorization', `Bearer ${viewerToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.assignedVendors).toEqual([]);
    expect(res.body.data.viewerAssignment).toEqual({ hasAssignedVendors: true, isAssigned: false });
    expect(JSON.stringify(res.body.data)).not.toContain(COMPETITOR.email);
  });

  test('broadcasts reach a vendor without author emails, and without the buyer\'s name while buyer details are hidden', async () => {
    storeService.rfqs = [buildRfq({ broadcasts: BROADCASTS.map((broadcast) => ({ ...broadcast })) })];
    const expected = [
      { id: 'b-buyer', authorRole: 'buyer', authorName: '', message: 'Drawing revision C attached.' },
      { id: 'b-cm', authorRole: 'category_manager', authorName: 'Priya CM', message: 'Deadline unchanged.' },
    ];

    const detail = await request(app).get('/api/rfqs/rfq-competitor-privacy-1').set('Authorization', `Bearer ${viewerToken}`);
    const forVendor = await request(app).get('/api/rfqs/rfq-competitor-privacy-1/broadcasts').set('Authorization', `Bearer ${viewerToken}`);
    const forManager = await request(app).get('/api/rfqs/rfq-competitor-privacy-1/broadcasts').set('Authorization', `Bearer ${managerToken}`);

    expect(detail.body.data.buyerDetailsHidden).toBe(true);
    expect(detail.body.data.broadcasts).toEqual(expected);
    expect(forVendor.status).toBe(200);
    expect(forVendor.body.data).toEqual(expected);
    expect(forManager.body.data).toEqual(BROADCASTS);
  });

  test('the email preview a vendor downloads is never addressed to another supplier', async () => {
    jest.spyOn(storeService, 'unlockRFQForVendor').mockResolvedValue({ success: true, alreadyUnlocked: true });

    const byId = await request(app)
      .get(`/api/rfqs/rfq-competitor-privacy-1/email-preview?vendorId=${COMPETITOR.id}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    const byEmail = await request(app)
      .get(`/api/rfqs/rfq-competitor-privacy-1/email-preview?vendorId=${encodeURIComponent(COMPETITOR.email)}`)
      .set('Authorization', `Bearer ${viewerToken}`);
    const forManager = await request(app)
      .get(`/api/rfqs/rfq-competitor-privacy-1/email-preview?vendorId=${COMPETITOR.id}`)
      .set('Authorization', `Bearer ${managerToken}`);

    for (const res of [byId, byEmail]) {
      expect(res.status).toBe(200);
      expect(res.body.data.to).toBeNull();
      expect(JSON.stringify(res.body)).not.toContain(COMPETITOR.name);
    }
    expect(forManager.body.data).toEqual(expect.objectContaining({ to: COMPETITOR.email, vendorName: COMPETITOR.name }));
  });
});

describe('applyVendorBuyerPrivacy', () => {
  const { applyVendorBuyerPrivacy } = rfqController;

  test('keeps the award and purchase order only for the vendor the RFQ was awarded to', () => {
    const awarded = { awardedVendorId: COMPETITOR.id, awardedVendor: COMPETITOR.name, awardedAmount: 410000, poNumber: 'PO-77', poShaSignature: 'sig', poIssueDate: '2026-12-01', poFinalised: true };

    const forViewer = applyVendorBuyerPrivacy(buildRfq(awarded), VIEWER);
    for (const field of VENDOR_RFQ_AWARD_FIELDS) expect(forViewer).not.toHaveProperty(field);
    expect(forViewer.poFinalised).toBe(true);

    const forWinner = applyVendorBuyerPrivacy(buildRfq(awarded), COMPETITOR);
    expect(forWinner).toEqual(expect.objectContaining({ awardedVendorId: COMPETITOR.id, awardedAmount: 410000, poNumber: 'PO-77' }));

    // The winner is also recognised from its own awarded quote when the id was stored as an email.
    const byQuote = applyVendorBuyerPrivacy(
      buildRfq({ ...awarded, awardedVendorId: 'unknown-id', quotes: [{ vendorId: COMPETITOR.id, awarded: true, totalPrice: 1 }] }),
      COMPETITOR
    );
    expect(byQuote.poNumber).toBe('PO-77');
    const byEmail = applyVendorBuyerPrivacy(buildRfq({ ...awarded, awardedVendorId: COMPETITOR.email }), COMPETITOR);
    expect(byEmail.awardedAmount).toBe(410000);
  });

  test('takes the roster from followUpData when there is no assignedVendors list, and removes it', () => {
    const rfq = buildRfq({ assignedVendors: undefined });

    const visible = applyVendorBuyerPrivacy(rfq, VIEWER);

    expect(visible.assignedVendors).toBeUndefined();
    expect(visible).not.toHaveProperty('followUpData');
    expect(visible.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: true, isAssigned: true }));
    expect(applyVendorBuyerPrivacy(buildRfq({ assignedVendors: [], followUpData: {} }), VIEWER).viewerAssignment)
      .toEqual(expect.objectContaining({ hasAssignedVendors: false, isAssigned: false }));
  });

  test('an empty assignedVendors list is the roster, as it was in the portal, even when followUpData lists vendors', () => {
    const visible = applyVendorBuyerPrivacy(buildRfq({ assignedVendors: [] }), VIEWER);

    expect(visible.assignedVendors).toEqual([]);
    expect(visible.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: false, isAssigned: false }));
  });

  test('a name match counts as invited, as the portal did, but hands over no entry', () => {
    const rfq = buildRfq({ assignedVendors: [{ name: 'viewer pumps pvt ltd ', phone: '+91 90000 22222' }, 'V-VIEWER-1', 'someone@else.test', null, 42] });

    const visible = applyVendorBuyerPrivacy(rfq, VIEWER);

    expect(visible.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: true, isAssigned: true }));
    expect(visible.assignedVendors).toEqual(['V-VIEWER-1']);
  });

  test('a same-named competitor\'s quote is not the viewer\'s; a legacy quote with only a name still is', () => {
    const rfq = buildRfq({
      quotes: [
        { id: 'q-same-name', vendorId: 'v-other', vendorName: VIEWER.name, totalPrice: 1 },
        { id: 'q-legacy', vendorName: VIEWER.name, totalPrice: 2, submittedAt: new Date().toISOString() },
        { id: 'q-own-email', vendorEmail: VIEWER.email.toUpperCase(), totalPrice: 3 },
        null,
      ],
    });

    const visible = applyVendorBuyerPrivacy(rfq, VIEWER);

    expect(visible.quotes.map((quote) => quote.id)).toEqual(['q-legacy', 'q-own-email']);
  });

  test('a buyer author keeps its name once the vendor may see buyer details; the email never shows', () => {
    const rfq = buildRfq({
      sourcingMode: 'mode_0',
      quotes: [{ id: 'q-own', vendorId: VIEWER.id, status: 'submitted', submittedAt: new Date().toISOString(), totalPrice: 5 }],
      broadcasts: [{ ...BROADCASTS[0] }, { id: 'b-legacy', authorName: 'Legacy Buyer', authorEmail: 'legacy@buyercorp.test' }, null],
    });

    const visible = applyVendorBuyerPrivacy(rfq, VIEWER);

    expect(visible.buyerDetailsHidden).toBe(false);
    expect(visible.broadcasts).toEqual([
      { id: 'b-buyer', authorRole: 'buyer', authorName: 'Rahul Buyer', message: 'Drawing revision C attached.' },
      { id: 'b-legacy', authorName: 'Legacy Buyer' },
      null,
    ]);
    // A broadcast with no recorded role was written by a buyer (addBroadcast's default).
    const hidden = applyVendorBuyerPrivacy(buildRfq({ broadcasts: [{ id: 'b-legacy', authorName: 'Legacy Buyer' }] }), VIEWER);
    expect(hidden.broadcasts).toEqual([{ id: 'b-legacy', authorName: '' }]);

    // Mode 2 / Mode 3 reveal buyer details for 50h after quote submission, then re-mask after 50h.
    const mode2Quoted = applyVendorBuyerPrivacy(
      buildRfq({
        sourcingMode: 'mode_2',
        buyerEmail: 'buyer@buyercorp.test',
        quotes: [{ id: 'q-own', vendorId: VIEWER.id, status: 'submitted', submittedAt: new Date().toISOString(), totalPrice: 5 }],
        broadcasts: [{ ...BROADCASTS[0] }],
      }),
      VIEWER
    );
    expect(mode2Quoted.buyerDetailsHidden).toBe(false);
    expect(mode2Quoted.buyerEmail).toBe('buyer@buyercorp.test');
    expect(mode2Quoted.broadcasts).toEqual([{ id: 'b-buyer', authorRole: 'buyer', authorName: 'Rahul Buyer', message: 'Drawing revision C attached.' }]);

    const mode2Expired = applyVendorBuyerPrivacy(
      buildRfq({
        sourcingMode: 'mode_2',
        buyerEmail: 'buyer@buyercorp.test',
        quotes: [{ id: 'q-own', vendorId: VIEWER.id, status: 'submitted', submittedAt: new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString(), totalPrice: 5 }],
        broadcasts: [{ ...BROADCASTS[0] }],
      }),
      VIEWER
    );
    expect(mode2Expired.buyerDetailsHidden).toBe(true);
    expect(mode2Expired.buyerEmail).toBe('');
    expect(mode2Expired.broadcasts).toEqual([{ id: 'b-buyer', authorRole: 'buyer', authorName: '', message: 'Drawing revision C attached.' }]);
  });

  test('with no vendor record nothing is the viewer\'s: no quote, buyer detail or other vendor', () => {
    const visible = applyVendorBuyerPrivacy(buildRfq({ buyerEmail: 'buyer@buyercorp.test' }), null);

    expect(visible.quotes).toEqual([]);
    expect(visible.assignedVendors).toEqual([]);
    expect(visible.inquiries).toEqual([]);
    expect(visible.buyerDetailsHidden).toBe(true);
    expect(visible.buyerEmail).toBe('');
    expect(visible.viewerAssignment).toEqual(expect.objectContaining({ hasAssignedVendors: true, isAssigned: false }));
    expect(applyVendorBuyerPrivacy(null, VIEWER)).toBeNull();
  });
});

describe('storeService.addInquiryToRFQ thread matching', () => {
  beforeEach(() => {
    storeService.rfqs = [buildRfq({ inquiries: [{ ...RIVAL_INQUIRY }] })];
  });

  test('a message with a vendor id or email never joins a same-named supplier\'s thread', async () => {
    const result = await storeService.addInquiryToRFQ('rfq-competitor-privacy-1', {
      message: 'Second supplier with the same trading name.',
      vendorName: COMPETITOR.name,
      vendorEmail: VIEWER.email,
      vendorId: 'usr-viewer-1',
    });

    expect(result.inquiry.id).not.toBe('inq-rival');
    expect(result.inquiry.messages).toHaveLength(1);
    expect(result.updatedRfq.inquiries.find((inquiry) => inquiry.id === 'inq-rival')).toEqual(RIVAL_INQUIRY);
  });

  test('a message with neither joins the thread that carries its vendor name', async () => {
    const result = await storeService.addInquiryToRFQ('rfq-competitor-privacy-1', {
      message: 'Following up by name only.',
      vendorName: COMPETITOR.name.toUpperCase(),
    });

    expect(result.inquiry.id).toBe('inq-rival');
    expect(result.inquiry.messages.map((entry) => entry.message)).toEqual([RIVAL_INQUIRY.message, 'Following up by name only.']);
  });
});
