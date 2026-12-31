const {
  matchQuoteLineItem,
  buildComparisonWorksheetRows,
  buildRankedQuotes,
} = require('../src/services/bidComparisonExcelService');
const storeService = require('../src/services/storeService');
const geminiService = require('../src/services/geminiService');
const emailGatewayService = require('../src/services/emailGatewayService');
const rfqController = require('../src/controllers/rfqController');
const { GEMINI_CONFIG } = require('../src/config/constants');

describe('partial quote integration (backend services)', () => {
  const rfq3 = {
    rfqNumber: 'RFQ-INT-003',
    title: 'Integration 3-Item RFQ',
    currency: 'INR',
    extractedEntities: [
      { id: 'id-a', itemName: 'Item A', quantity: 10, unit: 'Nos' },
      { id: 'id-b', itemName: 'Item B', quantity: 5, unit: 'Nos' },
      { id: 'id-c', itemName: 'Item C', quantity: 2, unit: 'Nos' },
    ],
  };

  test('bidComparisonExcelService.matchQuoteLineItem returns null for unquoted Item A (NO positional fallback to lines[0])', () => {
    const partialQuote = {
      vendorId: 'v-p',
      vendorName: 'Partial Supplier',
      lineItemQuotes: [
        { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 500, totalPrice: 2500, isQuoted: true },
      ],
    };
    expect(matchQuoteLineItem(partialQuote, rfq3.extractedEntities[0], 0, 3, rfq3.extractedEntities)).toBeNull();
    expect(matchQuoteLineItem(partialQuote, rfq3.extractedEntities[1], 1, 3, rfq3.extractedEntities).unitPrice).toBe(500);
    expect(matchQuoteLineItem(partialQuote, rfq3.extractedEntities[2], 2, 3, rfq3.extractedEntities)).toBeNull();
  });

  test('bidComparisonExcelService orders 3 full quotes first (L1/L2/L3) and 3 partial quotes below (7/8 -> 3/8 -> 1/8) with Not Ranked + warning + NA cells', () => {
    const rfq8 = {
      rfqNumber: 'RFQ262912563859',
      title: 'Mode 3 Test RFQ - 8 Line Items',
      currency: 'INR',
      extractedEntities: Array.from({ length: 8 }, (_, idx) => ({
        id: `li-${idx + 1}`,
        itemName: `Item ${idx + 1}`,
        quantity: idx === 0 ? 20 : 1,
        unit: 'Units',
      })),
    };

    const full = (id, name, total) => ({
      vendorId: id,
      vendorName: name,
      lineItemQuotes: rfq8.extractedEntities.map((item) => ({
        lineItemId: item.id,
        itemName: item.itemName,
        quantity: item.quantity,
        unitPrice: total / 8 / item.quantity,
        totalPrice: total / 8,
        discountPercent: 0,
        gstPercent: 18,
        isQuoted: true,
      })),
    });

    const partial = (id, name, count, total) => ({
      vendorId: id,
      vendorName: name,
      lineItemQuotes: rfq8.extractedEntities.map((item, idx) =>
        idx < count
          ? {
              lineItemId: item.id,
              itemName: item.itemName,
              quantity: item.quantity,
              unitPrice: total / count / item.quantity,
              totalPrice: total / count,
              discountPercent: idx === 0 ? 6 : null,
              gstPercent: idx === 0 ? 9 : null,
              isQuoted: true,
            }
          : {
              lineItemId: item.id,
              itemName: item.itemName,
              quantity: item.quantity,
              unitPrice: null,
              totalPrice: null,
              discountPercent: null,
              gstPercent: null,
              isQuoted: false,
            }
      ),
    });

    const quotes = [
      partial('d', 'Vendor D', 1, 20492),
      full('c', 'Vendor C', 1500000),
      partial('f', 'Vendor F', 3, 400000),
      full('a', 'Vendor A', 1000000),
      partial('e', 'Vendor E', 7, 950000),
      full('b', 'Vendor B', 1200000),
    ];

    const ranked = buildRankedQuotes(quotes, rfq8.extractedEntities);
    expect(ranked.map((r) => r.quote.vendorId)).toEqual(['a', 'b', 'c', 'e', 'f', 'd']);
    expect(ranked[0].rankLabel).toContain('L1');
    expect(ranked[1].rankLabel).toContain('L2');
    expect(ranked[2].rankLabel).toContain('L3');
    expect(ranked[3].rankLabel).toContain('Not Ranked');
    expect(ranked[3].rankLabel).toContain('Did not submit all line items (7/8 quoted)');
    expect(ranked[4].rankLabel).toContain('Did not submit all line items (3/8 quoted)');
    expect(ranked[5].rankLabel).toContain('Did not submit all line items (1/8 quoted)');

    const built = buildComparisonWorksheetRows(rfq8, quotes, { includeItemWiseWarrantyLeadTime: false });
    const headerTexts = built.rows[0].map((c) => c.value).filter(Boolean);
    expect(headerTexts.some((t) => String(t).includes('Vendor A') && String(t).includes('L1'))).toBe(true);
    expect(headerTexts.some((t) => String(t).includes('Vendor D') && String(t).includes('Not Ranked'))).toBe(true);
    expect(headerTexts.some((t) => String(t).includes('L4') || String(t).includes('L5') || String(t).includes('L6'))).toBe(false);

    const item8RowValues = built.rows[9].map((c) => c.value);
    expect(item8RowValues.slice(-6)).toEqual(['NA', 'NA', 'NA', 'NA', 'NA', 'NA']);
  });

  test('storeService.applyQuoteBidPriceHistory merges email resubmission, clears explicit NA, and stays idempotent on duplicate sourceMessageId', () => {
    const existingQuote = {
      id: 'q-1',
      vendorId: 'v-1',
      vendorName: 'Vendor One',
      unitPrice: 100,
      totalPrice: 3540,
      submissionCount: 1,
      hasResubmitted: false,
      sourceMessageId: '<msg-1@example.com>',
      lineItemQuotes: [
        { lineItemId: 'id-a', itemName: 'Item A', quantity: 10, unitPrice: 100, totalPrice: 1000, isQuoted: true },
        { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 500, totalPrice: 2500, isQuoted: true },
        { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: 20, totalPrice: 40, isQuoted: true },
      ],
    };

    // Duplicate sourceMessageId -> idempotent
    const dup = storeService.applyQuoteBidPriceHistory(
      {
        vendorId: 'v-1',
        sourceMessageId: '<msg-1@example.com>',
        submissionChannel: 'email',
        lineItemQuotes: [{ lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 999, totalPrice: 4995, isQuoted: true }],
      },
      [existingQuote],
      'INR'
    );
    expect(dup.submissionCount).toBe(1);
    expect(dup.hasResubmitted).toBe(false);
    expect(dup.lineItemQuotes.find((li) => li.lineItemId === 'id-b').unitPrice).toBe(500);

    // Follow-up email merges B and clears C with explicit NA while preserving A
    const merged = storeService.applyQuoteBidPriceHistory(
      {
        vendorId: 'v-1',
        sourceMessageId: '<msg-2@example.com>',
        submissionChannel: 'email',
        lineItemQuotes: [
          { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 450, totalPrice: 2250, isQuoted: true },
          { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: null, totalPrice: null, isQuoted: false },
        ],
      },
      [existingQuote],
      'INR'
    );
    expect(merged.submissionCount).toBe(2);
    expect(merged.hasResubmitted).toBe(true);
    expect(merged.lineItemQuotes.find((li) => li.lineItemId === 'id-a').unitPrice).toBe(100);
    expect(merged.lineItemQuotes.find((li) => li.lineItemId === 'id-b').unitPrice).toBe(450);
    expect(merged.lineItemQuotes.find((li) => li.lineItemId === 'id-c').unitPrice).toBeNull();
    expect(merged.lineItemQuotes.find((li) => li.lineItemId === 'id-c').isQuoted).toBe(false);
  });

  test('storeService.applyQuoteBidPriceHistory replaces portal resubmission so cleared Item C becomes null / isQuoted: false', () => {
    const existingQuote = {
      id: 'q-portal-1',
      vendorId: 'v-portal-1',
      vendorName: 'Portal Vendor',
      unitPrice: 100,
      totalPrice: 3540,
      submissionCount: 1,
      hasResubmitted: false,
      lineItemQuotes: [
        { lineItemId: 'id-a', itemName: 'Item A', quantity: 10, unitPrice: 100, totalPrice: 1000, isQuoted: true },
        { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 500, totalPrice: 2500, isQuoted: true },
        { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: 20, totalPrice: 40, isQuoted: true },
      ],
    };

    const resubmitted = storeService.applyQuoteBidPriceHistory(
      {
        vendorId: 'v-portal-1',
        submissionChannel: 'portal',
        lineItemQuotes: [
          { lineItemId: 'id-a', itemName: 'Item A', quantity: 10, unitPrice: 100, totalPrice: 1000, isQuoted: true },
          { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 500, totalPrice: 2500, isQuoted: true },
          { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: null, totalPrice: null, isQuoted: false },
        ],
      },
      [existingQuote],
      'INR'
    );
    expect(resubmitted.submissionCount).toBe(2);
    expect(resubmitted.lineItemQuotes.find((li) => li.lineItemId === 'id-c').unitPrice).toBeNull();
    expect(resubmitted.lineItemQuotes.find((li) => li.lineItemId === 'id-c').isQuoted).toBe(false);
  });

  test('geminiService.extractQuotationFromEmail parses Template A partial table without shifting Item B/C onto Item A', async () => {
    const emailBody = [
      '| S.No | Item | Qty | UOM | Unit Rate | Discount (%) | GST (%) | Amount |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      '| 1 | Item A | 10 | Nos | NA | NA | NA | NA |',
      '| 2 | Item B | 5 | Nos | 500 | 0 | 18 | 2950 |',
      '| 3 | Item C | 2 | Nos | 20 | NA | NA | 40 |',
    ].join('\n');

    const extracted = await geminiService.extractQuotationFromEmail(
      { subject: 'Quote for RFQ-INT-003', bodyText: emailBody },
      rfq3
    );
    expect(extracted.success).toBe(true);
    expect(extracted.extractionMethod).toBe('template_a_table');
    const itemA = extracted.lineItemQuotes.find((li) => li.lineItemId === 'id-a');
    const itemB = extracted.lineItemQuotes.find((li) => li.lineItemId === 'id-b');
    const itemC = extracted.lineItemQuotes.find((li) => li.lineItemId === 'id-c');
    expect(itemA.isQuoted).toBe(false);
    expect(itemA.unitPrice).toBeNull();
    expect(itemB.unitPrice).toBe(500);
    expect(itemC.unitPrice).toBe(20);
    expect(itemC.discountPercent).toBeNull();
    expect(itemC.gstPercent).toBeNull();
  });

  test('rfqController.addQuote validates partial quotes, rejects invalid tokens/0-quoted, and computes RFQ262912563859 Row 1 math', async () => {
    const mockRes = () => {
      const res = { statusCode: 200 };
      res.status = jest.fn((code) => { res.statusCode = code; return res; });
      res.json = jest.fn((body) => { res.body = body; return res; });
      return res;
    };
    const next = jest.fn();
    const vendorEmail = 'pq-ctrl-vendor@test.com';
    const vendor = storeService.addVendor({ name: 'PQ Ctrl Vendor', email: vendorEmail, majorCategory: 'IT' });
    const rfq = storeService.createRFQ({
      title: 'RFQ262912563859 Partial Test',
      category: 'IT',
      sourcingMode: 'mode_1',
      targetDeliveryDate: '2028-12-31',
      extractedEntities: [
        { id: 'r1', itemName: 'Cisco Phone', quantity: 20, unit: 'Units' },
        { id: 'r2', itemName: 'ThinkPad', quantity: 15, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq.id, {
      assignedVendors: [
        { id: vendor.id, email: vendorEmail, name: vendor.name },
        { id: 'v-other-edge', email: 'other-edge@example.com', name: 'Other Edge Vendor' },
      ],
    });
    const reqBase = { params: { id: rfq.id }, user: { role: 'vendor', email: vendorEmail } };

    // 1. Invalid top-level unitPrice
    const rBadUnit = mockRes();
    await rfqController.addQuote({ ...reqBase, body: { unitPrice: 'abc' } }, rBadUnit, next);
    expect(rBadUnit.statusCode).toBe(400);

    // 2. Missing top-level unitPrice without lineItemQuotes
    const rMissingUnit = mockRes();
    await rfqController.addQuote({ ...reqBase, body: { unitPrice: 0 } }, rMissingUnit, next);
    expect(rMissingUnit.statusCode).toBe(400);

    // 3. Invalid line-item rate, discount, gst, leadTime, warranty
    for (const badLine of [
      { lineItemId: 'r1', unitPrice: -5 },
      { lineItemId: 'r1', unitPrice: 1000, discountPercent: 120 },
      { lineItemId: 'r1', unitPrice: 1000, gstPercent: 'bad' },
      { lineItemId: 'r1', unitPrice: 1000, leadTimeDays: -3 },
      { lineItemId: 'r1', unitPrice: 1000, warrantyYears: 'x' },
    ]) {
      const r = mockRes();
      await rfqController.addQuote({ ...reqBase, body: { unitPrice: 1000, lineItemQuotes: [badLine] } }, r, next);
      expect(r.statusCode).toBe(400);
    }

    // 4. 0 quoted line items (all NA / 0)
    const rZeroQuoted = mockRes();
    await rfqController.addQuote({
      ...reqBase,
      body: {
        unitPrice: 1000,
        lineItemQuotes: [
          { lineItemId: 'r1', unitPrice: 0 },
          { lineItemId: 'r2', unitPrice: 'NA', isQuoted: false },
        ],
      },
    }, rZeroQuoted, next);
    expect(rZeroQuoted.statusCode).toBe(400);

    // 5. Valid 1/2 partial quote matching RFQ262912563859 Row 1 math: 20 x 1000, -6%, +9% GST = 20492
    const rPartial = mockRes();
    await rfqController.addQuote({
      ...reqBase,
      body: {
        unitPrice: 1000,
        submissionChannel: 'portal',
        lineItemQuotes: [
          { lineItemId: 'r1', itemName: 'Cisco Phone', quantity: 20, unitPrice: 1000, discountPercent: 6, gstPercent: 9, leadTimeDays: 7, warrantyYears: 2, isQuoted: true },
          { lineItemId: 'r2', itemName: 'ThinkPad', quantity: 15, unitPrice: null, isQuoted: false },
        ],
      },
    }, rPartial, next);
    expect(rPartial.statusCode).toBe(200);
    const savedQuote = rPartial.body.data.quotes[0];
    expect(savedQuote.isPartialQuote).toBe(true);
    expect(savedQuote.quotedLineItemCount).toBe(1);
    expect(savedQuote.totalLineItemCount).toBe(2);
    expect(savedQuote.totalPrice).toBe(20492);
    expect(savedQuote.lineItemQuotes[1].isQuoted).toBe(false);
    expect(savedQuote.lineItemQuotes[1].unitPrice).toBeNull();

    // 6. Quoted line with omitted optional discount/gst/leadTime/warranty + non-object entry + email channel (on fresh RFQ so auto-closure doesn't block)
    const rfq2 = storeService.createRFQ({
      rfqNumber: `RFQ-CTRL-OMIT-${Date.now()}`,
      title: 'Controller Omitted Terms RFQ',
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      sourcingMode: 'mode_1',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'r1', itemName: 'Cisco Phone', quantity: 20, unit: 'Units' },
        { id: 'r2', itemName: 'ThinkPad', quantity: 15, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq2.id, {
      assignedVendors: [{ id: vendor.id, email: vendorEmail, name: vendor.name }],
    });
    const reqBase2 = { params: { id: rfq2.id }, user: { role: 'vendor', email: vendorEmail } };
    const rOmitted = mockRes();
    await rfqController.addQuote({
      ...reqBase2,
      body: {
        unitPrice: 500,
        submissionChannel: 'email',
        lineItemQuotes: [
          null,
          { lineItemId: 'r1', unitPrice: 500 },
          { lineItemId: 'unmatched-x', unitPrice: 100, quantity: 0 },
          { lineItemId: 'r2', unitPrice: 200, discountPercent: 10, gstPercent: 18, leadTimeDays: 5, warrantyYears: 1 },
        ],
      },
    }, rOmitted, next);
    expect(rOmitted.body).toMatchObject({ success: true });
    expect(rOmitted.statusCode).toBe(200);
    const savedOmitted = rOmitted.body.data.quotes[0];
    expect(savedOmitted.submissionChannel).toBe('email');
    expect(savedOmitted.lineItemQuotes[0].discountPercent).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].gstPercent).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].leadTimeDays).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].warrantyYears).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].discountAmount).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].taxAmount).toBeNull();
    expect(savedOmitted.lineItemQuotes[0].totalPrice).toBe(10000); // 20 canonical qty * 500

    // 7. Single-item RFQ without lineItemQuotes uses totalPrice fallback and explicit totalPrice
    const rfq3Solo = storeService.createRFQ({
      rfqNumber: `RFQ-CTRL-SOLO-${Date.now()}`,
      title: 'Controller Solo RFQ',
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      sourcingMode: 'mode_1',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [],
    });
    storeService.updateRFQ(rfq3Solo.id, {
      assignedVendors: [{ id: vendor.id, email: vendorEmail, name: vendor.name }],
    });
    const rNoLines = mockRes();
    await rfqController.addQuote({
      params: { id: rfq3Solo.id },
      user: { role: 'vendor', email: vendorEmail },
      body: { unitPrice: 750, totalPrice: 0 },
    }, rNoLines, next);
    expect(rNoLines.statusCode).toBe(200);
    expect(rNoLines.body.data.quotes[0].totalPrice).toBe(750);

    const rfq4Solo = storeService.createRFQ({
      rfqNumber: `RFQ-CTRL-SOLO2-${Date.now()}`,
      title: 'Controller Solo Explicit Total RFQ',
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      sourcingMode: 'mode_1',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [],
    });
    storeService.updateRFQ(rfq4Solo.id, {
      assignedVendors: [{ id: vendor.id, email: vendorEmail, name: vendor.name }],
    });
    const rExplicitTotal = mockRes();
    await rfqController.addQuote({
      params: { id: rfq4Solo.id },
      user: { role: 'vendor', email: vendorEmail },
      body: { unitPrice: 750, totalPrice: 1500, currency: 'JPY', currencyName: 'Japanese Yen' },
    }, rExplicitTotal, next);
    expect(rExplicitTotal.statusCode).toBe(200);
    expect(rExplicitTotal.body.data.quotes[0].totalPrice).toBe(1500);
    expect(rExplicitTotal.body.data.quotes[0].currencyName).toBe('Japanese Yen');

    // 8. Top-level unitPrice omitted (null) with valid lineItemQuotes + unmatched NA line item
    const rfq5NullTop = storeService.createRFQ({
      rfqNumber: `RFQ-CTRL-NULLTOP-${Date.now()}`,
      title: 'Controller Null Top UnitPrice RFQ',
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      sourcingMode: 'mode_1',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'n1', itemName: 'Cisco Phone', quantity: 5, unit: 'Units' },
        { id: 'n2', itemName: 'ThinkPad', quantity: 2, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq5NullTop.id, {
      assignedVendors: [{ id: vendor.id, email: vendorEmail, name: vendor.name }],
    });
    // 8a. Portal quoted row missing GST % is rejected with 400
    const rMissingGst = mockRes();
    await rfqController.addQuote({
      params: { id: rfq5NullTop.id },
      user: { role: 'vendor', email: vendorEmail },
      body: {
        unitPrice: null,
        lineItemQuotes: [
          { lineItemId: 'n1', unitPrice: 100, leadTimeDays: 3, warrantyYears: 1 },
        ],
      },
    }, rMissingGst, next);
    expect(rMissingGst.statusCode).toBe(400);
    expect(rMissingGst.body.error).toMatch(/GST required/i);

    // 8b. Explicit GST 0% with omitted top-level unitPrice and unmatched NA row succeeds
    const rNullTop = mockRes();
    await rfqController.addQuote({
      params: { id: rfq5NullTop.id },
      user: { role: 'vendor', email: vendorEmail },
      body: {
        unitPrice: null,
        lineItemQuotes: [
          { lineItemId: 'n1', unitPrice: 100, gstPercent: 0, leadTimeDays: 3, warrantyYears: 1 },
          { itemName: 'Unmatched Unquoted Item', unitPrice: 'NA' },
        ],
      },
    }, rNullTop, next);
    expect(rNullTop.statusCode).toBe(200);
    expect(rNullTop.body.data.quotes[0].totalPrice).toBe(500);
    expect(rNullTop.body.data.quotes[0].lineItemQuotes[1].isQuoted).toBe(false);
  });

  it('geminiService.extractQuotationFromEmail covers single-item blanket mapping and partial/NA/invalid AI lines', async () => {
    const origFetch = global.fetch;
    const origKey = GEMINI_CONFIG.API_KEY;
    GEMINI_CONFIG.API_KEY = 'test-key-for-partial-quote';
    try {
      const rfqItems = [
        { id: 'item-1', itemName: 'Item Alpha', quantity: 2 },
        { id: 'item-2', itemName: 'Item Beta', quantity: 5 },
      ];

      // Multi-line AI output with null, explicit NA, blank/0, invalid, and quoted row with omitted discount/gst
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  unitPrice: null,
                  totalPrice: null,
                  lineItemQuotes: [
                    null,
                    { lineItemId: 'item-1', itemName: 'Item Alpha', unitPrice: 'NA' },
                    { itemName: 'Item Beta', unitPrice: 0 },
                    { itemName: 'Unknown', unitPrice: 'abc' },
                    { lineItemId: 'item-2', itemName: 'Item Beta', unitPrice: 200, discountPercent: null, gstPercent: null },
                  ],
                }),
              }],
            },
          }],
        }),
      });
      const resMulti = await geminiService.extractQuotationFromEmail(
        { subject: 'Quote', bodyText: 'See rates' },
        { rfqNumber: 'RFQ-AI-MULTI', extractedEntities: rfqItems }
      );
      expect(resMulti.success).toBe(true);
      expect(resMulti.lineItemQuotes.some((l) => l.isQuoted === false && l.lineItemId === 'item-1')).toBe(true);
      const quotedBeta = resMulti.lineItemQuotes.find((l) => l.isQuoted === true && l.lineItemId === 'item-2');
      expect(quotedBeta).toBeDefined();
      expect(quotedBeta.unitPrice).toBe(200);
      expect(quotedBeta.quantity).toBe(5);
      expect(quotedBeta.totalPrice).toBe(1000);
      expect(quotedBeta.discountPercent).toBeNull();
      expect(quotedBeta.gstPercent).toBeNull();

      // Single-item RFQ with blanket unitPrice > 0 maps to single canonical item
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({ unitPrice: 300, totalPrice: null, lineItemQuotes: [] }),
              }],
            },
          }],
        }),
      });
      const resSingle = await geminiService.extractQuotationFromEmail(
        { subject: 'Quote', bodyText: 'Rate 300 per unit' },
        { rfqNumber: 'RFQ-AI-SOLO', extractedEntities: [{ id: 'solo-1', itemName: 'Solo Pump', quantity: 4 }] }
      );
      expect(resSingle.success).toBe(true);
      expect(resSingle.lineItemQuotes).toHaveLength(1);
      expect(resSingle.lineItemQuotes[0].lineItemId).toBe('solo-1');
      expect(resSingle.lineItemQuotes[0].totalPrice).toBe(1200);
    } finally {
      global.fetch = origFetch;
      GEMINI_CONFIG.API_KEY = origKey;
    }
  });

  it('emailGatewayService.processVendorQuoteMessage logs inquiry on multi-line blanket price and skips unmatched lines', async () => {
    const vendorEmail = 'partial-gateway-vendor@example.com';
    const vendor = storeService.addVendor({
      name: 'Partial Gateway Vendor',
      contactEmail: vendorEmail,
      category: 'IT',
      status: 'active',
    });
    const rfq = storeService.createRFQ({
      rfqNumber: `RFQ-GW-PART-${Date.now()}`,
      title: 'Partial Gateway Test RFQ',
      status: 'Sent to Vendors',
      category: 'IT',
      currency: 'INR',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'gw-1', itemName: 'Cisco Phone', quantity: 10, unit: 'Units' },
        { id: 'gw-2', itemName: 'ThinkPad Laptop', quantity: 5, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq.id, {
      assignedVendors: [
        { id: vendor.id, email: vendorEmail, name: vendor.name },
        { id: 'v-other-edge', email: 'other-edge@example.com', name: 'Other Edge Vendor' },
      ],
    });

    const extractSpy = jest.spyOn(geminiService, 'extractQuotationFromEmail');
    try {
      // 1. Blanket unitPrice with no lineItemQuotes on multi-line RFQ -> INQUIRY_LOGGED
      extractSpy.mockResolvedValueOnce({
        success: true,
        unitPrice: 500,
        totalPrice: null,
        lineItemQuotes: [],
      });
      const resBlanket = await emailGatewayService.processVendorQuoteMessage(
        {
          messageId: `msg-blanket-${Date.now()}`,
          fromAddress: vendorEmail,
          subject: `Re: ${rfq.rfqNumber}`,
          bodyText: 'Our unit price is 500',
        },
        rfq,
        vendor,
        {}
      );
      expect(resBlanket.status).toBe('INQUIRY_LOGGED');

      // 2. Partial lineItemQuotes with null entry, unmatched row, explicit NA, and quoted row
      extractSpy.mockResolvedValueOnce({
        success: true,
        unitPrice: 1200,
        totalPrice: null,
        lineItemQuotes: [
          null,
          { itemName: 'Nonexistent Phantom Item', unitPrice: 999 },
          { lineItemId: 'gw-1', itemName: 'Cisco Phone', unitPrice: 'NA' },
          { lineItemId: 'gw-2', itemName: 'ThinkPad Laptop', unitPrice: 1200, quantity: 5 },
        ],
      });
      const resPartial = await emailGatewayService.processVendorQuoteMessage(
        {
          messageId: `msg-partial-${Date.now()}`,
          fromAddress: vendorEmail,
          subject: `Re: ${rfq.rfqNumber}`,
          bodyText: 'Cisco Phone: NA, ThinkPad Laptop: 1200',
        },
        rfq,
        vendor,
        {}
      );
      expect(resPartial.status).toBe('QUOTE_INGESTED');
    } finally {
      extractSpy.mockRestore();
    }
  });

  test('rfqController.addQuote rejects missing portal GST, invalid leadTimeDays, and invalid warrantyYears', async () => {
    const vendorEmail = `portal-gst-edge-${Date.now()}@example.com`;
    const vendor = storeService.addVendor({
      name: 'Portal GST Edge Vendor',
      contactEmail: vendorEmail,
      category: 'IT',
      status: 'active',
    });
    const rfq = storeService.createRFQ({
      rfqNumber: `RFQ-GST-EDGE-${Date.now()}`,
      title: 'GST Edge Validation RFQ',
      category: 'IT',
      sourcingMode: 'mode_1',
      status: 'Quotes Pending',
      currency: 'INR',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'ge-1', itemName: 'Edge Router', quantity: 2, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfq.id, {
      assignedVendors: [
        { id: vendor.id, email: vendorEmail, name: vendor.name },
        { id: 'v-other-edge', email: 'other-edge@example.com', name: 'Other Edge Vendor' },
      ],
    });
    const user = { id: `u-${Date.now()}`, email: vendorEmail, role: 'vendor', vendorId: vendor.id, companyName: vendor.name };
    const makeRes = () => {
      const r = {};
      r.status = jest.fn(() => r);
      r.json = jest.fn(() => r);
      return r;
    };

    const resMissingGst = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', quantity: 2, unitPrice: 1000 }],
        },
      },
      resMissingGst,
      jest.fn()
    );
    expect(resMissingGst.status).toHaveBeenCalledWith(400);
    expect(resMissingGst.json).toHaveBeenCalledWith(
      expect.objectContaining({ success: false, error: expect.stringMatching(/GST required/i) })
    );

    const resBadLead = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', itemName: 'Edge Router', quantity: 2, unitPrice: 1000, gstPercent: 18, leadTimeDays: -3 }],
        },
      },
      resBadLead,
      jest.fn()
    );
    expect(resBadLead.status).toHaveBeenCalledWith(400);

    const resBadWarranty = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', itemName: 'Edge Router', quantity: 2, unitPrice: 1000, gstPercent: 18, warrantyYears: -1 }],
        },
      },
      resBadWarranty,
      jest.fn()
    );
    expect(resBadWarranty.status).toHaveBeenCalledWith(400);

    const resBadDiscount = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', itemName: 'Edge Router', quantity: 2, unitPrice: 1000, discountPercent: 120, gstPercent: 18 }],
        },
      },
      resBadDiscount,
      jest.fn()
    );
    expect(resBadDiscount.status).toHaveBeenCalledWith(400);

    const resBadGst = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', itemName: 'Edge Router', quantity: 2, unitPrice: 1000, gstPercent: 120 }],
        },
      },
      resBadGst,
      jest.fn()
    );
    expect(resBadGst.status).toHaveBeenCalledWith(400);

    const resEmailNoGst = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          submissionChannel: 'email',
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'ge-1', itemName: 'Edge Router', quantity: 2, unitPrice: 1000 }],
        },
      },
      resEmailNoGst,
      jest.fn()
    );
    expect(resEmailNoGst.status).not.toHaveBeenCalledWith(400);

    // Covers null line entry, unitRate alias, isQuoted:false, missing itemName fallback,
    // non-positive quantity fallback, valid leadTime/warranty, and unmatched lineItemId
    const resNoLabelGst = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 500,
          lineItemQuotes: [
            null,
            { itemName: 'Phantom Unmatched', quantity: 0, unitRate: 500 },
          ],
        },
      },
      resNoLabelGst,
      jest.fn()
    );
    expect(resNoLabelGst.status).toHaveBeenCalledWith(400);

    const resUnmatchedNoName = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 500,
          lineItemQuotes: [
            { quantity: 0, unitRate: 500 },
          ],
        },
      },
      resUnmatchedNoName,
      jest.fn()
    );
    expect(resUnmatchedNoName.status).toHaveBeenCalledWith(400);
    expect(resUnmatchedNoName.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('"line item"') })
    );

    const resLeadWarranty = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 500,
          lineItemQuotes: [
            null,
            { lineItemId: 'ge-1', isQuoted: false, unitPrice: 999 },
            { quantity: 0, unitRate: 500, discountPercent: 5, gstPercent: 18, leadTime: 10, warranty: 2 },
          ],
        },
      },
      resLeadWarranty,
      jest.fn()
    );
    expect(resLeadWarranty.status).not.toHaveBeenCalledWith(400);

    const resAllUnquoted = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfq.id },
        user,
        body: {
          unitPrice: 0,
          lineItemQuotes: [{ lineItemId: 'ge-1', isQuoted: false, unitPrice: 100 }],
        },
      },
      resAllUnquoted,
      jest.fn()
    );
    expect(resAllUnquoted.status).toHaveBeenCalledWith(400);

    // Covers discount/taxRate/gstRate/taxPercent aliases, matchedCanonical.description fallback,
    // and quote-level lead/warranty/taxRate fallbacks to clear the 90% rfqController branch gate.
    const rfqDescOnly = storeService.createRFQ({
      rfqNumber: `RFQ-DESC-${Date.now()}`,
      title: 'Description Fallback RFQ',
      category: 'IT',
      sourcingMode: 'mode_1',
      status: 'Quotes Pending',
      currency: 'INR',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'd-1', description: 'Rack Server 2U', quantity: 2, unit: 'Units' },
      ],
    });
    storeService.updateRFQ(rfqDescOnly.id, {
      assignedVendors: [
        { id: vendor.id, email: vendorEmail, name: vendor.name },
        { id: 'v-other-desc', email: 'other-desc@example.com', name: 'Other Desc Vendor' },
      ],
    });

    const resAliasMissingGst = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfqDescOnly.id },
        user,
        body: {
          unitPrice: 1000,
          lineItemQuotes: [{ lineItemId: 'd-1', unitPrice: 1000, discount: 5 }],
        },
      },
      resAliasMissingGst,
      jest.fn()
    );
    expect(resAliasMissingGst.status).toHaveBeenCalledWith(400);
    expect(resAliasMissingGst.json).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.stringContaining('Rack Server 2U') })
    );

    const resAliasesValid = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfqDescOnly.id },
        user,
        body: {
          unitPrice: 1000,
          taxRate: 18,
          lineItemQuotes: [
            { lineItemId: 'd-1', unitPrice: 1000, discount: 5, taxRate: 18 },
            { quantity: 1, unitPrice: 200, gstRate: 12 },
            { quantity: 1, unitPrice: 300, taxPercent: 5 },
          ],
        },
      },
      resAliasesValid,
      jest.fn()
    );
    expect(resAliasesValid.status).not.toHaveBeenCalledWith(400);

    const resQuoteNoLines = makeRes();
    await rfqController.addQuote(
      {
        params: { id: rfqDescOnly.id },
        user,
        body: {
          unitPrice: 1500,
          totalPrice: 0,
          gstPercent: 18,
          taxAmount: 270,
        },
      },
      resQuoteNoLines,
      jest.fn()
    );
    expect(resQuoteNoLines.status).not.toHaveBeenCalledWith(400);
  });

  test('rfqController.getRFQById normalizes legacy quote-level commercial fallbacks on lineItemQuotes', async () => {
    const rfq = storeService.createRFQ({
      rfqNumber: `RFQ-NORM-${Date.now()}`,
      title: 'Legacy Normalization RFQ',
      category: 'IT',
      sourcingMode: 'mode_1',
      status: 'In Evaluation',
      currency: 'INR',
      deadline: new Date(Date.now() + 86400000 * 7).toISOString(),
      extractedEntities: [
        { id: 'n-1', itemName: 'Norm Item 1', quantity: 2, unit: 'Units' },
        { id: 'n-2', itemName: 'Norm Item 2', quantity: 1, unit: 'Units' },
      ],
      quotes: [
        {
          id: 'nq-1',
          vendorId: 'nv-1',
          vendorName: 'Legacy Vendor 1',
          unitPrice: 100,
          discountPercent: 5,
          taxRate: 18,
          warranty: 2,
          leadTimeDays: 10,
          lineItemQuotes: [null, { lineItemId: 'n-1', itemName: 'Norm Item 1', unitPrice: 100, isQuoted: true }],
        },
        {
          id: 'nq-2',
          vendorId: 'nv-2',
          vendorName: 'Mixed Vendor 2',
          unitPrice: 200,
          lineItemQuotes: [
            { lineItemId: 'n-1', itemName: 'Norm Item 1', unitPrice: 100, discount: 3, gstRate: 12, warrantyYears: 1, leadTime: 7 },
            { lineItemId: 'n-2', itemName: 'Norm Item 2', unitPrice: 200 },
          ],
        },
        {
          id: 'nq-3',
          vendorId: 'nv-3',
          vendorName: 'Amt Vendor 3',
          unitPrice: 150,
          lineItemQuotes: [
            { lineItemId: 'n-1', itemName: 'Norm Item 1', unitPrice: 150, discountAmount: 10, taxAmount: 18 },
            { lineItemId: 'n-2', itemName: 'Norm Item 2', unitPrice: 150, taxPercent: 5 },
          ],
        },
      ],
    });
    const res = {
      status: jest.fn(function () { return this; }),
      json: jest.fn(function () { return this; }),
    };
    await rfqController.getRFQById(
      {
        params: { id: rfq.id },
        user: { id: 'cm-norm', role: 'category_manager', email: 'cm-norm@example.com' },
      },
      res,
      jest.fn()
    );
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
    const quotes = res.json.mock.calls[0][0].data.quotes;
    expect(quotes).toHaveLength(3);
    expect(quotes[0].lineItemQuotes[1]).toMatchObject({ discountPercent: 5, gstPercent: 18, warrantyYears: 2, leadTimeDays: 10 });
    expect(quotes[1].lineItemQuotes[0]).toMatchObject({ discountPercent: 3, gstPercent: 12, warrantyYears: 1, leadTimeDays: 7 });
    expect(quotes[1].lineItemQuotes[1].discountPercent).toBeUndefined();
    expect(quotes[1].lineItemQuotes[1].gstPercent).toBeUndefined();
  });
});
