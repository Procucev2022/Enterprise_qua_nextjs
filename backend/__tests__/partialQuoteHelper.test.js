const {
  UNQUOTED_DISPLAY_TOKEN,
  NOT_RANKED_LABEL,
  isNaToken,
  parseUnitPriceToken,
  parseOptionalPercentToken,
  parseOptionalNonNegativeToken,
  getCanonicalRfqLineItems,
  computeQuotedLineMath,
  computeQuoteCompleteness,
  computeComparableTotals,
  partitionAndRankQuotes,
  hasMissingGstOnQuotedRows,
  mergeEmailLineItemQuotes,
  matchCanonicalRfqItem,
  findQuoteLineItemForRfqItem,
} = require('../src/services/partialQuoteHelper');

describe('partialQuoteHelper (backend)', () => {
  describe('token parsing', () => {
    test('treats empty, null, undefined, zero, and NA/N/A as unquoted', () => {
      for (const token of ['', '   ', null, undefined, 0, '0', '0.0', 'NA', 'na', 'N/A', 'n/a']) {
        const res = parseUnitPriceToken(token);
        expect(res.status).toBe('unquoted');
        expect(res.value).toBeNull();
      }
      expect(parseUnitPriceToken('NA').explicitNa).toBe(true);
      expect(parseUnitPriceToken('N/A').explicitNa).toBe(true);
      expect(parseUnitPriceToken('0').explicitNa).toBe(false);
    });

    test('accepts positive numeric prices including commas and currency symbols', () => {
      expect(parseUnitPriceToken(1000)).toEqual({ status: 'quoted', value: 1000 });
      expect(parseUnitPriceToken('1,250.50')).toEqual({ status: 'quoted', value: 1250.5 });
      expect(parseUnitPriceToken('₹500')).toEqual({ status: 'quoted', value: 500 });
    });

    test('rejects negative and invalid non-numeric prices', () => {
      expect(parseUnitPriceToken(-10).status).toBe('invalid');
      expect(parseUnitPriceToken('-10').status).toBe('invalid');
      expect(parseUnitPriceToken('9'.repeat(309)).status).toBe('invalid');
      expect(parseUnitPriceToken('abc').status).toBe('invalid');
      expect(parseUnitPriceToken('12x').status).toBe('invalid');
      expect(parseUnitPriceToken(true).status).toBe('invalid');
      expect(parseUnitPriceToken(Infinity).status).toBe('invalid');
    });

    test('parses optional percent tokens bounded 0-99.99', () => {
      expect(parseOptionalPercentToken('')).toEqual({ status: 'empty', value: null, explicitNa: false });
      expect(parseOptionalPercentToken('NA')).toEqual({ status: 'empty', value: null, explicitNa: true });
      expect(parseOptionalPercentToken('6')).toEqual({ status: 'value', value: 6 });
      expect(parseOptionalPercentToken('9.5%')).toEqual({ status: 'value', value: 9.5 });
      expect(parseOptionalPercentToken('100').status).toBe('invalid');
      expect(parseOptionalPercentToken('-1').status).toBe('invalid');
      expect(parseOptionalPercentToken('bad').status).toBe('invalid');
    });

    test('parses optional non-negative tokens', () => {
      expect(parseOptionalNonNegativeToken('NA').explicitNa).toBe(true);
      expect(parseOptionalNonNegativeToken('14')).toEqual({ status: 'value', value: 14 });
      expect(parseOptionalNonNegativeToken(-2).status).toBe('invalid');
      expect(parseOptionalNonNegativeToken('xyz').status).toBe('invalid');
    });
  });

  describe('line math (RFQ262912563859 scenario)', () => {
    test('computes Row 1: 20 x 1000, -6% discount, +9% GST = 20492', () => {
      const math = computeQuotedLineMath(20, 1000, 6, 9);
      expect(math.lineBase).toBe(20000);
      expect(math.lineDiscount).toBe(1200);
      expect(math.taxableBase).toBe(18800);
      expect(math.lineGst).toBe(1692);
      expect(math.lineTotal).toBe(20492);
    });

    test('optional null discount/GST calculates as 0% math', () => {
      const math = computeQuotedLineMath(10, 500, null, null);
      expect(math.lineBase).toBe(5000);
      expect(math.lineDiscount).toBe(0);
      expect(math.taxableBase).toBe(5000);
      expect(math.lineGst).toBe(0);
      expect(math.lineTotal).toBe(5000);
    });
  });

  describe('strict line-item matching (no positional shift)', () => {
    const rfqItems = [
      { id: 'id-a', itemName: 'Item A', quantity: 10 },
      { id: 'id-b', itemName: 'Item B', quantity: 5 },
      { id: 'id-c', itemName: 'Item C', quantity: 2 },
    ];

    test('matches Item B and Item C to correct canonical rows, leaving Item A unmatched', () => {
      const partialQuote = {
        vendorId: 'v-partial',
        lineItemQuotes: [
          { itemName: 'Item B', unitPrice: 500, quantity: 5, totalPrice: 2500 },
          { itemName: 'Item C', unitPrice: 20, quantity: 2, totalPrice: 40 },
        ],
      };
      expect(findQuoteLineItemForRfqItem(partialQuote, rfqItems[0], rfqItems)).toBeNull();
      expect(findQuoteLineItemForRfqItem(partialQuote, rfqItems[1], rfqItems).unitPrice).toBe(500);
      expect(findQuoteLineItemForRfqItem(partialQuote, rfqItems[2], rfqItems).unitPrice).toBe(20);
    });

    test('does not match by name when RFQ has duplicate item names', () => {
      const dupRfq = [
        { id: 'd1', itemName: 'Bolt', quantity: 10 },
        { id: 'd2', itemName: 'Bolt', quantity: 20 },
      ];
      expect(matchCanonicalRfqItem({ itemName: 'Bolt' }, dupRfq)).toBeNull();
      expect(matchCanonicalRfqItem({ lineItemId: 'd2', itemName: 'Bolt' }, dupRfq).id).toBe('d2');
    });
  });

  describe('partitionAndRankQuotes (Full first L1/L2/L3, Partial Not Ranked 7/8 -> 3/8 -> 1/8)', () => {
    const rfq8 = {
      extractedEntities: Array.from({ length: 8 }, (_, idx) => ({
        id: `li-${idx + 1}`,
        itemName: `Item ${idx + 1}`,
        quantity: 1,
      })),
    };

    const makeFull = (id, name, total) => ({
      vendorId: id,
      vendorName: name,
      lineItemQuotes: rfq8.extractedEntities.map((item) => ({
        lineItemId: item.id,
        itemName: item.itemName,
        quantity: 1,
        unitPrice: total / 8,
        gstPercent: 0,
        totalPrice: total / 8,
        isQuoted: true,
      })),
    });

    const makePartial = (id, name, count, total) => ({
      vendorId: id,
      vendorName: name,
      lineItemQuotes: rfq8.extractedEntities.map((item, idx) =>
        idx < count
          ? {
              lineItemId: item.id,
              itemName: item.itemName,
              quantity: 1,
              unitPrice: total / count,
              totalPrice: total / count,
              isQuoted: true,
            }
          : {
              lineItemId: item.id,
              itemName: item.itemName,
              quantity: 1,
              unitPrice: null,
              totalPrice: null,
              isQuoted: false,
            }
      ),
    });

    test('orders A/B/C as L1/L2/L3 and partials E(7/8) -> F(3/8) -> D(1/8) as Not Ranked', () => {
      const quotes = [
        makePartial('d', 'Vendor D', 1, 20492),
        makeFull('c', 'Vendor C', 1500000),
        makePartial('f', 'Vendor F', 3, 400000),
        makeFull('a', 'Vendor A', 1000000),
        makePartial('e', 'Vendor E', 7, 950000),
        makeFull('b', 'Vendor B', 1200000),
      ];

      const result = partitionAndRankQuotes(rfq8, quotes);
      expect(result.fullQuotes.map((q) => [q.quote.vendorId, q.rank, q.rankLabel])).toEqual([
        ['a', 1, 'L1'],
        ['b', 2, 'L2'],
        ['c', 3, 'L3'],
      ]);
      expect(result.partialQuotes.map((q) => [q.quote.vendorId, q.completeness.quotedLineItemCount, q.rank, q.rankLabel])).toEqual([
        ['e', 7, null, NOT_RANKED_LABEL],
        ['f', 3, null, NOT_RANKED_LABEL],
        ['d', 1, null, NOT_RANKED_LABEL],
      ]);
      expect(result.partialQuotes[0].completeness.warningLabel).toBe('Did not submit all line items (7/8 quoted)');
      expect(UNQUOTED_DISPLAY_TOKEN).toBe('NA');
    });

    test('handles 10 full + 3 partial without pushing any full quote out', () => {
      const full = Array.from({ length: 10 }, (_, idx) => makeFull(`f-${idx}`, `Full ${idx}`, 100000 + idx * 1000));
      const partial = Array.from({ length: 3 }, (_, idx) => makePartial(`p-${idx}`, `Partial ${idx}`, idx + 1, 5000));
      const result = partitionAndRankQuotes(rfq8, [...partial, ...full]);
      expect(result.fullQuotes).toHaveLength(10);
      expect(result.partialQuotes).toHaveLength(3);
      expect(result.fullQuotes[9].rankLabel).toBe('L10');
      expect(result.partialQuotes.every((p) => p.rank === null && p.rankLabel === NOT_RANKED_LABEL)).toBe(true);
    });
  });

  describe('mergeEmailLineItemQuotes (6A)', () => {
    const rfqItems = [
      { id: 'id-a', itemName: 'Item A', quantity: 10 },
      { id: 'id-b', itemName: 'Item B', quantity: 5 },
      { id: 'id-c', itemName: 'Item C', quantity: 2 },
    ];

    test('merges updated Item B while keeping A & C, and clears Item C when marked NA', () => {
      const existing = [
        { lineItemId: 'id-a', itemName: 'Item A', quantity: 10, unitPrice: 100, totalPrice: 1000, isQuoted: true },
        { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 500, totalPrice: 2500, isQuoted: true },
        { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: 20, totalPrice: 40, isQuoted: true },
      ];
      const incoming = [
        { lineItemId: 'id-b', itemName: 'Item B', quantity: 5, unitPrice: 450, totalPrice: 2250, isQuoted: true },
        { lineItemId: 'id-c', itemName: 'Item C', quantity: 2, unitPrice: null, totalPrice: null, isQuoted: false },
      ];
      const merged = mergeEmailLineItemQuotes(existing, incoming, rfqItems);
      expect(merged.find((m) => m.lineItemId === 'id-a').unitPrice).toBe(100);
      expect(merged.find((m) => m.lineItemId === 'id-b').unitPrice).toBe(450);
      expect(merged.find((m) => m.lineItemId === 'id-c').unitPrice).toBeNull();
      expect(merged.find((m) => m.lineItemId === 'id-c').isQuoted).toBe(false);
    });
  });

  describe('computeQuoteCompleteness', () => {
    test('treats 0-line-item RFQ with blanket price as full quote', () => {
      const comp = computeQuoteCompleteness({ unitPrice: 2500, totalPrice: 2500 }, { lineItems: [] });
      expect(comp.isFullQuote).toBe(true);
      expect(comp.isPartialQuote).toBe(false);
    });
  });

  describe('edge cases for >=90% coverage', () => {
    test('covers isNaToken, non-finite/boolean/string-zero/invalid branches in parsers', () => {
      expect(isNaToken('NA')).toBe(true);
      expect(isNaToken('n/a')).toBe(true);
      expect(isNaToken(123)).toBe(false);
      expect(isNaToken('hello')).toBe(false);

      expect(parseUnitPriceToken('0.0').status).toBe('unquoted');
      expect(parseUnitPriceToken('0').status).toBe('unquoted');
      expect(parseUnitPriceToken('999999999999999999999999999').status).toBe('quoted');
      expect(parseUnitPriceToken(NaN).status).toBe('invalid');
      expect(parseUnitPriceToken('1e999').status).toBe('invalid');

      expect(parseOptionalPercentToken(null).status).toBe('empty');
      expect(parseOptionalPercentToken(undefined).status).toBe('empty');
      expect(parseOptionalPercentToken('   ').status).toBe('empty');
      expect(parseOptionalPercentToken(Infinity).status).toBe('invalid');
      expect(parseOptionalPercentToken(-5).status).toBe('invalid');
      expect(parseOptionalPercentToken(105).status).toBe('invalid');
      expect(parseOptionalPercentToken(false).status).toBe('invalid');
      expect(parseOptionalPercentToken(12.345).value).toBe(12.35);

      expect(parseOptionalNonNegativeToken(null).status).toBe('empty');
      expect(parseOptionalNonNegativeToken(undefined).status).toBe('empty');
      expect(parseOptionalNonNegativeToken('').status).toBe('empty');
      expect(parseOptionalNonNegativeToken('  ').status).toBe('empty');
      expect(parseOptionalNonNegativeToken(0).value).toBe(0);
      expect(parseOptionalNonNegativeToken(NaN).status).toBe('invalid');
      expect(parseOptionalNonNegativeToken(-1).status).toBe('invalid');
      expect(parseOptionalNonNegativeToken('-1').status).toBe('invalid');
      expect(parseOptionalNonNegativeToken('9'.repeat(309)).status).toBe('invalid');
      expect(parseOptionalNonNegativeToken(true).status).toBe('invalid');
      expect(parseOptionalNonNegativeToken('1e999').status).toBe('invalid');
    });

    test('covers getCanonicalRfqLineItems, matchCanonicalRfqItem, findQuoteLineItemForRfqItem edge cases', () => {
      expect(getCanonicalRfqLineItems(null)).toEqual([]);
      expect(getCanonicalRfqLineItems({})).toEqual([]);
      expect(getCanonicalRfqLineItems({ lineItems: [{ id: 'x', itemName: 'X', quantity: 1 }] })).toHaveLength(1);
      expect(getCanonicalRfqLineItems({ extractedEntities: [{ id: 'e', itemName: 'E', quantity: 2 }] })).toHaveLength(1);

      expect(matchCanonicalRfqItem(null, [])).toBeNull();
      expect(matchCanonicalRfqItem({ itemName: '' }, [{ id: 'a', itemName: 'A', quantity: 1 }])).toBeNull();

      expect(findQuoteLineItemForRfqItem({ lineItemQuotes: [] }, { id: 'a', itemName: 'A' })).toBeNull();
      expect(findQuoteLineItemForRfqItem({ lineItemQuotes: [{ itemName: 'A', unitPrice: 10 }] }, { itemName: '' })).toBeNull();
      expect(
        findQuoteLineItemForRfqItem(
          { lineItemQuotes: [{ itemName: 'A', unitPrice: 10 }, { itemName: 'A', unitPrice: 20 }] },
          { itemName: 'A' }
        )
      ).toBeNull();
    });

    test('covers computeQuoteCompleteness & computeComparableTotals legacy and 0-line-item branches', () => {
      expect(computeQuoteCompleteness(null, null)).toMatchObject({
        totalLineItemCount: 0,
        quotedLineItemCount: 0,
        isPartialQuote: false,
        isFullQuote: false,
      });

      const singleRfq = { extractedEntities: [{ id: 's1', itemName: 'Single', quantity: 2 }] };
      expect(computeQuoteCompleteness({ unitPrice: 50, lineItemQuotes: [] }, singleRfq).isFullQuote).toBe(true);

      const multiRfq = {
        extractedEntities: [
          { id: 'm1', itemName: 'M1', quantity: 2 },
          { id: 'm2', itemName: 'M2', quantity: 3 },
        ],
      };
      expect(computeQuoteCompleteness({ unitPrice: 50, lineItemQuotes: [] }, multiRfq).isFullQuote).toBe(true);

      expect(computeComparableTotals({ unitPrice: 500, discountAmount: 50, gstAmount: 81 }, { lineItems: [] })).toEqual({
        basicAmount: 500,
        discountAmount: 50,
        gstAmount: 81,
        totalAmount: 500,
      });
      expect(computeComparableTotals({ unitPrice: 0, totalPrice: 0 }, { lineItems: [] }).totalAmount).toBe(0);
      expect(computeComparableTotals({ totalPrice: 777, deliveryCharges: 50, lineItemQuotes: [] }, multiRfq).totalAmount).toBe(827);
      expect(computeComparableTotals({ totalPrice: 0, lineItemQuotes: [] }, multiRfq).totalAmount).toBe(0);
      expect(computeComparableTotals({ unitPrice: 100, discountPercent: 10, gstPercent: 18, lineItemQuotes: [] }, multiRfq).totalAmount).toBeGreaterThan(0);
      // G-84: when lineItemQuotes is non-empty but no rows match/are quoted, do not fall back to stale totalPrice.
      expect(computeComparableTotals({ totalPrice: 777, lineItemQuotes: [{ itemName: 'Unmatched', unitPrice: 10, isQuoted: true }] }, multiRfq).totalAmount).toBe(0);
    });

    test('covers partitionAndRankQuotes tie-breaks and mergeEmailLineItemQuotes edge cases', () => {
      const rfq = {
        extractedEntities: [
          { id: 'i1', itemName: 'I1', quantity: 1 },
          { id: 'i2', itemName: 'I2', quantity: 1 },
        ],
      };
      const fullTie = [
        { vendorId: 'v1', leadTimeDays: 14, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 50, gstPercent: 0, isQuoted: true }, { lineItemId: 'i2', unitPrice: 50, gstPercent: 0, isQuoted: true }] },
        { vendorId: 'v2', leadTimeDays: 7, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 50, gstPercent: 0, isQuoted: true }, { lineItemId: 'i2', unitPrice: 50, gstPercent: 0, isQuoted: true }] },
        { vendorId: 'v3', totalPrice: 0, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 0, isQuoted: false }, { lineItemId: 'i2', unitPrice: 0, isQuoted: false }] },
      ];
      const partTie = [
        { vendorId: 'p1', leadTimeDays: 5, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 200, isQuoted: true }] },
        { vendorId: 'p2', leadTimeDays: 3, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 100, isQuoted: true }] },
        { vendorId: 'p3', leadTimeDays: 1, lineItemQuotes: [{ lineItemId: 'i1', unitPrice: 100, isQuoted: true }] },
      ];
      const ranked = partitionAndRankQuotes(rfq, [...fullTie, ...partTie]);
      expect(ranked.fullQuotes[0].quote.vendorId).toBe('v2');
      expect(ranked.partialQuotes.map((p) => p.quote.vendorId)).toEqual(['p3', 'p2', 'p1', 'v3']);

      // mergeEmailLineItemQuotes ignores null/nameless entries and preserves name-keyed lines
      const merged = mergeEmailLineItemQuotes(
        [null, { itemName: '' }, { itemName: 'Alpha', unitPrice: 10, isQuoted: true }],
        [null, { itemName: '' }, { itemName: 'Beta', unitPrice: 20, isQuoted: true }, { itemName: 'Alpha', unitPrice: 0 }],
        []
      );
      expect(merged.find((m) => m.itemName === 'Alpha').isQuoted).toBe(false);
      expect(merged.find((m) => m.itemName === 'Beta').unitPrice).toBe(20);
    });

    test('covers hasMissingGstOnQuotedRows and gstPendingEntries sorting branches', () => {
      expect(hasMissingGstOnQuotedRows(null, {})).toBe(false);
      expect(hasMissingGstOnQuotedRows({ unitPrice: 0 }, { lineItems: [] })).toBe(false);
      expect(hasMissingGstOnQuotedRows({ unitPrice: 100 }, { lineItems: [] })).toBe(true);
      expect(hasMissingGstOnQuotedRows({ unitPrice: 100, gstAmount: 18 }, { lineItems: [] })).toBe(false);
      expect(hasMissingGstOnQuotedRows({ unitPrice: 100, gstPercent: 0 }, { lineItems: [] })).toBe(false);

      const rfq2 = {
        extractedEntities: [
          { id: 'g1', itemName: 'G1', quantity: 1 },
          { id: 'g2', itemName: 'G2', quantity: 1 },
        ],
      };
      expect(hasMissingGstOnQuotedRows({ unitPrice: 50, lineItemQuotes: [] }, rfq2)).toBe(true);
      expect(hasMissingGstOnQuotedRows({ unitPrice: 50, gstPercent: 18, lineItemQuotes: [] }, rfq2)).toBe(false);
      expect(
        hasMissingGstOnQuotedRows(
          {
            lineItemQuotes: [
              { lineItemId: 'g1', unitPrice: 50, gstPercent: null, isQuoted: true },
              { lineItemId: 'g2', unitPrice: 50, gstPercent: 18, isQuoted: true },
            ],
          },
          rfq2
        )
      ).toBe(true);

      const gstPendingQuotes = [
        {
          vendorId: 'gp-1',
          leadTimeDays: 14,
          lineItemQuotes: [
            { lineItemId: 'g1', unitPrice: 100, gstPercent: null, isQuoted: true },
            { lineItemId: 'g2', unitPrice: 100, gstPercent: null, isQuoted: true },
          ],
        },
        {
          vendorId: 'gp-2',
          leadTimeDays: 5,
          lineItemQuotes: [
            { lineItemId: 'g1', unitPrice: 100, gstPercent: null, isQuoted: true },
            { lineItemId: 'g2', unitPrice: 100, gstPercent: null, isQuoted: true },
          ],
        },
        {
          vendorId: 'gp-3',
          leadTimeDays: 2,
          lineItemQuotes: [
            { lineItemId: 'g1', unitPrice: 50, gstPercent: null, isQuoted: true },
            { lineItemId: 'g2', unitPrice: 50, gstPercent: null, isQuoted: true },
          ],
        },
      ];
      const res = partitionAndRankQuotes(rfq2, gstPendingQuotes);
      expect(res.gstPendingQuotes.map((q) => q.quote.vendorId)).toEqual(['gp-3', 'gp-2', 'gp-1']);
      expect(res.gstPendingQuotes.every((q) => q.rank === null)).toBe(true);
    });
  });
});
