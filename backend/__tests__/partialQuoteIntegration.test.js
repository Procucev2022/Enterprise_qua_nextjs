const {
  matchQuoteLineItem,
  buildComparisonWorksheetRows,
  buildRankedQuotes,
} = require('../src/services/bidComparisonExcelService');
const storeService = require('../src/services/storeService');
const geminiService = require('../src/services/geminiService');
const rfqController = require('../src/controllers/rfqController');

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
      assignedVendors: [{ id: vendor.id, email: vendorEmail, name: vendor.name }],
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
  });
});
