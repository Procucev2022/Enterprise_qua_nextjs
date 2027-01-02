const {
  evaluateQuotes,
  calculate360Evaluation,
  calculateRevisedRating,
} = require('../src/services/evaluationService');

describe('Evaluation Service & Scoring Math', () => {
  describe('evaluateQuotes', () => {
    test('identifies lowest price and assigns isBestPrice', () => {
      const quotes = [
        { vendorName: 'Vendor A', totalPrice: 50000, leadTimeDays: 14 },
        { vendorName: 'Vendor B', totalPrice: 42000, leadTimeDays: 10 },
        { vendorName: 'Vendor C', totalPrice: 60000, leadTimeDays: 21 },
      ];

      const ranked = evaluateQuotes(quotes);
      expect(ranked[1].isBestPrice).toBe(true);
      expect(ranked[0].isBestPrice).toBe(false);
      expect(ranked[1].rankLabel).toBe('L1');
      expect(ranked[0].rankLabel).toBe('L2');
      expect(ranked[2].rankLabel).toBe('L3');
      expect(ranked[1].aiMatchScore).toBeGreaterThan(ranked[2].aiMatchScore);
    });

    test('assigns L1, L2 ranking in ascending order based on comparable total including taxes and charges', () => {
      const quotes = [
        { vendorName: 'Vendor A', unitPrice: 50000, totalPrice: 50000000, taxes: 9000000, deliveryCharges: 0 },
        { vendorName: 'Vendor B', unitPrice: 1000, totalPrice: 1000000, taxes: 0, deliveryCharges: 0 },
      ];
      const ranked = evaluateQuotes(quotes);
      expect(ranked[1].rankLabel).toBe('L1');
      expect(ranked[1].isBestPrice).toBe(true);
      expect(ranked[0].rankLabel).toBe('L2');
      expect(ranked[0].isBestPrice).toBe(false);
    });

    test('handles empty quotes array gracefully', () => {
      expect(evaluateQuotes([])).toEqual([]);
      expect(evaluateQuotes(null)).toEqual([]);
    });

    test('preserves null warrantyYears when not specified by vendor instead of defaulting to 2 years', () => {
      const quotes = [
        { vendorName: 'Vendor Without Warranty', totalPrice: 22500, leadTimeDays: 7 },
        { vendorName: 'Vendor Zero Warranty', totalPrice: 25000, leadTimeDays: 7, warrantyYears: 0 },
        { vendorName: 'Vendor With 3y Warranty', totalPrice: 26000, leadTimeDays: 7, warrantyYears: 3 },
      ];
      const evaluated = evaluateQuotes(quotes);
      expect(evaluated[0].warrantyYears).toBeNull();
      expect(evaluated[0].scoreBreakdown.warranty.score).toBe(50);
      expect(evaluated[1].warrantyYears).toBe(0);
      expect(evaluated[1].scoreBreakdown.warranty.score).toBe(50);
      expect(evaluated[2].warrantyYears).toBe(3);
      expect(evaluated[2].scoreBreakdown.warranty.score).toBe(80);
    });

    test('handles RFQ-scoped full, partial, and GST-pending ranking plus legacy GST-exclusive and subtotal fallback totals', () => {
      const rfq = {
        extractedEntities: [
          { id: 'li-1', itemName: 'Pump', quantity: 1 },
          { id: 'li-2', itemName: 'Valve', quantity: 1 },
        ],
      };
      const quotes = [
        {
          vendorName: 'Full Low',
          leadTimeDays: 10,
          lineItemQuotes: [
            { lineItemId: 'li-1', unitPrice: 100, gstPercent: 18, isQuoted: true },
            { lineItemId: 'li-2', unitPrice: 100, gstPercent: 18, isQuoted: true },
          ],
        },
        {
          vendorName: 'Partial Quote',
          leadTimeDays: 5,
          lineItemQuotes: [
            { lineItemId: 'li-1', unitPrice: 50, gstPercent: 18, isQuoted: true },
          ],
        },
        {
          vendorName: 'Missing GST Full',
          leadTimeDays: 5,
          lineItemQuotes: [
            { lineItemId: 'li-1', unitPrice: 90, gstPercent: null, isQuoted: true },
            { lineItemId: 'li-2', unitPrice: 90, gstPercent: null, isQuoted: true },
          ],
        },
        {
          vendorName: 'Zero Price Full',
          totalPrice: 0,
          lineItemQuotes: [
            { lineItemId: 'li-1', unitPrice: 0, gstPercent: 0, isQuoted: false },
            { lineItemId: 'li-2', unitPrice: 0, gstPercent: 0, isQuoted: false },
          ],
        },
      ];
      const rankedWithRfq = evaluateQuotes(quotes, rfq);
      expect(rankedWithRfq[0]).toMatchObject({ rank: 1, rankLabel: 'L1', isBestPrice: true });
      expect(rankedWithRfq[1]).toMatchObject({ rank: null, rankLabel: 'Not Ranked', isBestPrice: false });
      expect(rankedWithRfq[2]).toMatchObject({ rank: null, rankLabel: 'Not Ranked — GST Pending (NM)', isBestPrice: false });
      expect(rankedWithRfq[3]).toMatchObject({ rank: null, rankLabel: 'Not Ranked', isBestPrice: false });

      // Without RFQ: legacy GST-exclusive total === subtotal adds taxes + delivery; subtotal/unitPrice fallback; tie-break on leadTimeDays
      const noRfqQuotes = [
        { vendorName: 'Legacy Excl', subtotal: 1000, totalPrice: 1000, taxes: 180, deliveryCharges: 20, leadTimeDays: 14 },
        { vendorName: 'Unit Only Fast', unitPrice: 1200, taxes: 0, deliveryCharges: 0, leadTimeDays: 5 },
        { vendorName: 'No Total Subtotal', subtotal: 1000, taxes: 180, deliveryCharges: 50, leadTimeDays: 10 },
      ];
      const rankedNoRfq = evaluateQuotes(noRfqQuotes);
      expect(rankedNoRfq[0].comparableTotal).toBe(1200);
      expect(rankedNoRfq[1].comparableTotal).toBe(1200);
      expect(rankedNoRfq[1].rank).toBe(1);
      expect(rankedNoRfq[0].rank).toBe(2);
      expect(rankedNoRfq[2].comparableTotal).toBe(1230);
      expect(rankedNoRfq[2].rank).toBe(3);
    });
  });

  describe('calculate360Evaluation', () => {
    test('calculates weighted 6-pillar score for Mode 3 qualification', () => {
      const modules = {
        commercial: { score: 95 },
        technical: { score: 90 },
        quality: { score: 92 },
        delivery: { score: 88 },
        financial: { score: 85 },
        governance: { score: 90 },
      };

      const result = calculate360Evaluation(modules);
      expect(result.overallScore).toBeGreaterThan(85);
      expect(result.status).toBe('PREFERRED ENTERPRISE SUPPLIER');
      expect(result.moduleScores.commercial.weight).toBe(25);
    });

    test('marks status conditional when score is below 75', () => {
      const lowModules = {
        commercial: { score: 65 },
        technical: { score: 60 },
        quality: { score: 70 },
        delivery: { score: 65 },
        financial: { score: 60 },
        governance: { score: 65 },
      };

      const result = calculate360Evaluation(lowModules);
      expect(result.overallScore).toBeLessThan(75);
      expect(result.status).toBe('PROBATIONARY / CONDITIONAL');
    });

    test('marks status rejected when score is below 60', () => {
      const failModules = {
        commercial: { score: 40 },
        technical: { score: 50 },
        quality: { score: 40 },
        delivery: { score: 50 },
        financial: { score: 40 },
        governance: { score: 40 },
      };

      const result = calculate360Evaluation(failModules);
      expect(result.overallScore).toBeLessThan(60);
      expect(result.status).toBe('NON-COMPLIANT / REJECTED');
    });

    test('returns 0 overall score (no fabricated defaults) when moduleScores is omitted', () => {
      const result = calculate360Evaluation();
      expect(result.overallScore).toBe(0);
      expect(result.moduleScores.commercial.weight).toBe(25);
    });
  });

  describe('calculateRevisedRating', () => {
    test('calculates composite score blending historical and buyer audit scores', () => {
      const res = calculateRevisedRating({
        qualityScore: 90,
        costScore: 90,
        deliveryScore: 90,
        previousScore: 80,
      });

      expect(res.buyerAverage).toBe(90.0);
      // 80 * 0.6 + 90 * 0.4 = 48 + 36 = 84.0
      expect(res.newCompositeScore).toBe(84.0);
      expect(res.newRating).toBe(4.2);
    });

    test('throws when any input score is non-finite', () => {
      expect(() =>
        calculateRevisedRating({ qualityScore: NaN, costScore: 80, deliveryScore: 80 })
      ).toThrow('qualityScore must be a finite number between 0 and 100.');
    });
  });
});
