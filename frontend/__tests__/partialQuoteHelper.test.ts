import {
  LOWEST_ITEM_RATE_LABEL,
  NOT_RANKED_LABEL,
  UNQUOTED_DISPLAY_TOKEN,
  computeComparableTotals,
  computeQuoteCompleteness,
  computeQuotedLineMath,
  findLowestItemRate,
  findQuoteLineItemForRfqItem,
  getCanonicalRfqLineItems,
  isLineItemQuoted,
  isNaToken,
  parseOptionalNonNegativeToken,
  parseOptionalPercentToken,
  parseUnitPriceToken,
  partitionAndRankQuotes,
} from '@/lib/partialQuoteHelper';
import { rankComparisonQuotes } from '@/lib/bidComparisonExport';
import type { QuoteComparison, RFQItem } from '@/lib/types';

describe('partialQuoteHelper (frontend)', () => {
  const rfq8 = {
    id: 'rfq-8',
    rfqNumber: 'RFQ262912563859',
    title: 'Mode 3 Test RFQ - 8 Line Items',
    extractedEntities: Array.from({ length: 8 }, (_, idx) => ({
      id: `item-${idx + 1}`,
      itemName: `Item ${idx + 1}`,
      quantity: idx === 0 ? 20 : 1,
      unit: 'Units',
    })),
  } as unknown as RFQItem;

  const makeFull = (id: string, name: string, total: number): QuoteComparison => ({
    vendorId: id,
    vendorName: name,
    vendorCategory: 'Client List',
    unitPrice: total / 8,
    totalPrice: total,
    leadTimeDays: 10,
    aiMatchScore: 90,
    warrantyYears: 1,
    complianceStatus: 'Fully Compliant',
    paymentTerms: 'Net 30',
    remarks: '',
    lineItemQuotes: rfq8.extractedEntities.map((item) => ({
      lineItemId: item.id,
      itemName: item.itemName,
      quantity: item.quantity,
      unitPrice: total / 8 / item.quantity,
      gstPercent: 0,
      totalPrice: total / 8,
      isQuoted: true,
    })),
  });

  const makePartial = (id: string, name: string, count: number, total: number, firstItemRate?: number): QuoteComparison => ({
    vendorId: id,
    vendorName: name,
    vendorCategory: 'Client List',
    unitPrice: total / count,
    totalPrice: total,
    leadTimeDays: 7,
    aiMatchScore: 80,
    warrantyYears: 1,
    complianceStatus: 'Pending Review',
    paymentTerms: 'Net 30',
    remarks: '',
    lineItemQuotes: rfq8.extractedEntities.map((item, idx) =>
      idx < count
        ? {
            lineItemId: item.id,
            itemName: item.itemName,
            quantity: item.quantity,
            unitPrice: idx === 0 && firstItemRate !== undefined ? firstItemRate : total / count / item.quantity,
            totalPrice: idx === 0 && firstItemRate !== undefined ? firstItemRate * item.quantity : total / count,
            isQuoted: true,
          }
        : {
            lineItemId: item.id,
            itemName: item.itemName,
            quantity: item.quantity,
            unitPrice: null,
            totalPrice: null,
            isQuoted: false,
          }
    ),
  });

  test('parses tokens and calculates RFQ262912563859 Row 1 math', () => {
    expect(parseUnitPriceToken('').status).toBe('unquoted');
    expect(parseUnitPriceToken('0').status).toBe('unquoted');
    expect(parseUnitPriceToken('NA')).toEqual({ status: 'unquoted', value: null, explicitNa: true });
    expect(parseUnitPriceToken('abc').status).toBe('invalid');
    expect(parseUnitPriceToken(-5).status).toBe('invalid');
    expect(parseOptionalPercentToken('NA')).toEqual({ status: 'empty', value: null, explicitNa: true });

    const math = computeQuotedLineMath(20, 1000, 6, 9);
    expect(math.lineTotal).toBe(20492);
    expect(UNQUOTED_DISPLAY_TOKEN).toBe('NA');
  });

  test('orders full quotes first (L1/L2/L3) and partial quotes below (7/8 -> 3/8 -> 1/8) as Not Ranked', () => {
    const quotes = [
      makePartial('d', 'Vendor D', 1, 20492, 1000),
      makeFull('c', 'Vendor C', 1500000),
      makePartial('f', 'Vendor F', 3, 400000),
      makeFull('a', 'Vendor A', 1000000),
      makePartial('e', 'Vendor E', 7, 950000),
      makeFull('b', 'Vendor B', 1200000),
    ];

    const partitioned = partitionAndRankQuotes(rfq8, quotes);
    expect(partitioned.fullQuotes.map((q) => [q.quote.vendorId, q.rankLabel])).toEqual([
      ['a', 'L1'],
      ['b', 'L2'],
      ['c', 'L3'],
    ]);
    expect(partitioned.partialQuotes.map((q) => [q.quote.vendorId, q.completeness.quotedLineItemCount, q.rankLabel])).toEqual([
      ['e', 7, NOT_RANKED_LABEL],
      ['f', 3, NOT_RANKED_LABEL],
      ['d', 1, NOT_RANKED_LABEL],
    ]);

    const rankMap = rankComparisonQuotes(rfq8, quotes);
    expect(rankMap.get('a')?.rank).toBe(1);
    expect(rankMap.get('d')?.rank).toBeNull();
    expect(rankMap.get('d')?.label).toBe(NOT_RANKED_LABEL);
    expect(rankMap.get('d')?.warningLabel).toBe('Did not submit all line items (1/8 quoted)');
  });

  test('findLowestItemRate highlights cheapest rate on item row even when offered by partial quote', () => {
    const quotes = [
      makeFull('a', 'Vendor A', 160000), // item-1 rate = 160000/8/20 = 1000
      makePartial('d', 'Vendor D', 1, 15000, 750), // item-1 rate = 750 (lowest!)
    ];
    expect(findLowestItemRate(rfq8.extractedEntities[0], quotes, rfq8.extractedEntities)).toBe(750);
    expect(LOWEST_ITEM_RATE_LABEL).toBe('Lowest Item Rate');

    const comp = computeQuoteCompleteness(quotes[1], rfq8);
    expect(comp.isPartialQuote).toBe(true);
    expect(comp.quotedLineItemCount).toBe(1);
    expect(comp.totalLineItemCount).toBe(8);
  });

  test('covers token parser, canonical line items, totals, and tie-break edge cases for >=90% coverage', () => {
    expect(isNaToken('NA')).toBe(true);
    expect(isNaToken('n/a')).toBe(true);
    expect(isNaToken(123)).toBe(false);
    expect(isNaToken('text')).toBe(false);

    expect(parseUnitPriceToken(null).status).toBe('unquoted');
    expect(parseUnitPriceToken(undefined).status).toBe('unquoted');
    expect(parseUnitPriceToken(0).status).toBe('unquoted');
    expect(parseUnitPriceToken('0.0').status).toBe('unquoted');
    expect(parseUnitPriceToken(500)).toEqual({ status: 'quoted', value: 500 });
    expect(parseUnitPriceToken('₹1,250.50')).toEqual({ status: 'quoted', value: 1250.5 });
    expect(parseUnitPriceToken(Infinity).status).toBe('invalid');
    expect(parseUnitPriceToken(NaN).status).toBe('invalid');
    expect(parseUnitPriceToken(-10).status).toBe('invalid');
    expect(parseUnitPriceToken(false).status).toBe('invalid');
    expect(parseUnitPriceToken('1e999').status).toBe('invalid');

    expect(parseOptionalPercentToken(null).status).toBe('empty');
    expect(parseOptionalPercentToken(undefined).status).toBe('empty');
    expect(parseOptionalPercentToken('   ').status).toBe('empty');
    expect(parseOptionalPercentToken(12.5).value).toBe(12.5);
    expect(parseOptionalPercentToken('9.5%').value).toBe(9.5);
    expect(parseOptionalPercentToken(NaN).status).toBe('invalid');
    expect(parseOptionalPercentToken(-1).status).toBe('invalid');
    expect(parseOptionalPercentToken(100).status).toBe('invalid');
    expect(parseOptionalPercentToken(true).status).toBe('invalid');
    expect(parseOptionalPercentToken('bad').status).toBe('invalid');
    expect(parseOptionalPercentToken('120').status).toBe('invalid');

    expect(parseOptionalNonNegativeToken(null).status).toBe('empty');
    expect(parseOptionalNonNegativeToken(undefined).status).toBe('empty');
    expect(parseOptionalNonNegativeToken('').status).toBe('empty');
    expect(parseOptionalNonNegativeToken('NA').status).toBe('empty');
    expect(parseOptionalNonNegativeToken(0).value).toBe(0);
    expect(parseOptionalNonNegativeToken('14').value).toBe(14);
    expect(parseOptionalNonNegativeToken(-1).status).toBe('invalid');
    expect(parseOptionalNonNegativeToken(NaN).status).toBe('invalid');
    expect(parseOptionalNonNegativeToken(true).status).toBe('invalid');
    expect(parseOptionalNonNegativeToken('xyz').status).toBe('invalid');
    expect(parseOptionalNonNegativeToken('-5').status).toBe('invalid');

    expect(getCanonicalRfqLineItems(null)).toEqual([]);
    expect(getCanonicalRfqLineItems({} as RFQItem)).toEqual([]);
    expect(
      getCanonicalRfqLineItems({
        lineItems: [{ id: 'li-1', itemName: 'Item', quantity: 2, unit: 'Nos', technicalSpecs: 'Spec' }],
      } as unknown as RFQItem)
    ).toHaveLength(1);

    expect(isLineItemQuoted(null)).toBe(false);
    expect(isLineItemQuoted({ itemName: 'A', quantity: 1, unitPrice: null, totalPrice: null, isQuoted: false })).toBe(false);
    expect(isLineItemQuoted({ itemName: 'A', quantity: 1, unitPrice: 100, totalPrice: 100, isQuoted: true })).toBe(true);

    expect(findQuoteLineItemForRfqItem(null, null)).toBeUndefined();
    expect(findQuoteLineItemForRfqItem(makeFull('a', 'A', 100), { ...rfq8.extractedEntities[0], id: '', itemName: '' })).toBeUndefined();

    expect(computeQuoteCompleteness(null, null).isFullQuote).toBe(false);
    expect(computeQuoteCompleteness({ unitPrice: 2500, totalPrice: 2500 } as QuoteComparison, { lineItems: [] } as unknown as RFQItem).isFullQuote).toBe(true);
    const singleRfq = { extractedEntities: [rfq8.extractedEntities[0]] } as unknown as RFQItem;
    expect(computeQuoteCompleteness({ unitPrice: 100, lineItemQuotes: [] } as unknown as QuoteComparison, singleRfq).isFullQuote).toBe(true);
    expect(computeQuoteCompleteness({ unitPrice: 100, lineItemQuotes: [] } as unknown as QuoteComparison, rfq8).isFullQuote).toBe(true);

    expect(computeComparableTotals({ unitPrice: 1000, discountAmount: 100, gstAmount: 162 } as QuoteComparison, { lineItems: [] } as unknown as RFQItem).totalAmount).toBe(1000);
    expect(computeComparableTotals({ unitPrice: 0, totalPrice: 0 } as QuoteComparison, { lineItems: [] } as unknown as RFQItem).totalAmount).toBe(0);
    expect(computeComparableTotals({ unitPrice: 100, discountPercent: 5, gstPercent: 18, lineItemQuotes: [] } as unknown as QuoteComparison, singleRfq).totalAmount).toBeGreaterThan(0);
    // G-84: when lineItemQuotes is non-empty but no rows match/are quoted, do not fall back to stale totalPrice.
    expect(computeComparableTotals({ totalPrice: 777, lineItemQuotes: [{ itemName: 'Other', quantity: 1, unitPrice: 10, totalPrice: 10 }] } as QuoteComparison, singleRfq).totalAmount).toBe(0);

    // Tie-breaks in full and partial rankings
    const fullTie1 = { ...makeFull('ft1', 'FT1', 100000), leadTimeDays: 14 };
    const fullTie2 = { ...makeFull('ft2', 'FT2', 100000), leadTimeDays: 7 };
    const partTie1 = { ...makePartial('pt1', 'PT1', 1, 50000), leadTimeDays: 10 };
    const partTie2 = { ...makePartial('pt2', 'PT2', 1, 50000), leadTimeDays: 3 };
    const res = partitionAndRankQuotes(rfq8, [fullTie1, fullTie2, partTie1, partTie2]);
    expect(res.fullQuotes[0].quote.vendorId).toBe('ft2');
    expect(res.partialQuotes[0].quote.vendorId).toBe('pt2');

    // Lowest item rate when no quote matches
    expect(findLowestItemRate(rfq8.extractedEntities[7], [makePartial('p', 'P', 1, 1000)], rfq8.extractedEntities)).toBeNull();
  });
});
