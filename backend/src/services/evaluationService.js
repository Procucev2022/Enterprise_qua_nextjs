/**
 * Parametric Quote Evaluation & 360° Vendor Scoring Service
 */

/**
 * Normalize and compare quotes for an RFQ
 * @param {Array} quotes - Array of vendor quotes
 * @returns {Array} - Ranked and enriched quotes
 */
function evaluateQuotes(quotes = [], rfq = null) {
  if (!Array.isArray(quotes) || quotes.length === 0) return [];
  const { partitionAndRankQuotes, hasMissingGstOnQuotedRows, computeQuoteCompleteness, computeComparableTotals } = require('./partialQuoteHelper');

  const safeNumber = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };

  // GST-inclusive comparable total without double-counting taxes.
  // For legacy quotes that provide subtotal + taxes (and no totalPrice), add taxes to subtotal.
  const getComparableAmount = (q) => {
    if (rfq) {
      const totals = computeComparableTotals(q, rfq);
      if (totals.totalAmount > 0) return totals.totalAmount;
    }
    const total = safeNumber(q?.totalPrice ?? q?.totalAmount);
    const delivery = safeNumber(q?.deliveryCharges);
    if (total > 0) {
      const subtotal = safeNumber(q?.subtotal ?? q?.taxableAmount);
      const taxes = safeNumber(q?.taxes ?? q?.gstAmount ?? q?.taxAmount);
      // Only add taxes if total clearly equals pre-tax subtotal (legacy GST-exclusive quote).
      const isLegacyExclusive = subtotal > 0 && taxes > 0 && Math.abs(total - subtotal) <= 0.05;
      return isLegacyExclusive ? total + taxes + delivery : total + delivery;
    }
    const base = safeNumber(q?.subtotal ?? q?.unitPrice);
    const taxes = safeNumber(q?.taxes ?? q?.gstAmount ?? q?.taxAmount);
    return base + taxes + delivery;
  };

  // Partition full quotes ahead of NM / partial quotes when RFQ context is available.
  const rankByIndex = new Map();
  let minRankedPrice = 0;
  if (rfq) {
    const { orderedQuotes } = partitionAndRankQuotes(rfq, quotes);
    orderedQuotes.forEach((entry) => {
      const origIdx = quotes.indexOf(entry.quote);
      if (origIdx >= 0) {
        rankByIndex.set(origIdx, {
          rank: entry.rank,
          rankLabel: entry.completeness?.isPartialQuote
            ? 'Not Ranked'
            : entry.hasMissingGst
            ? 'Not Ranked — GST Pending (NM)'
            : entry.rank ? `L${entry.rank}` : 'Not Ranked',
          isPartialQuote: Boolean(entry.completeness?.isPartialQuote),
          hasMissingGst: Boolean(entry.hasMissingGst),
          totalAmount: entry.totals?.totalAmount || getComparableAmount(entry.quote),
        });
      }
    });
    const rankedTotals = orderedQuotes
      .filter((e) => !e.completeness?.isPartialQuote && !e.hasMissingGst && e.rank === 1)
      .map((e) => e.totals?.totalAmount || 0)
      .filter((v) => v > 0);
    minRankedPrice = rankedTotals.length > 0 ? Math.min(...rankedTotals) : 0;
  } else {
    const rankedCandidates = quotes
      .map((q, idx) => ({
        q,
        idx,
        price: getComparableAmount(q),
        missingGst: Boolean(q && q.gstPercent === null && !safeNumber(q.taxRate ?? q.gstAmount ?? q.taxAmount ?? q.taxes)),
        partial: computeQuoteCompleteness(q, null).isPartialQuote,
      }))
      .filter((item) => item.price > 0 && !item.missingGst && !item.partial)
      .sort((a, b) => {
        if (a.price !== b.price) return a.price - b.price;
        return (Number(a.q?.leadTimeDays) || 0) - (Number(b.q?.leadTimeDays) || 0);
      });
    minRankedPrice = rankedCandidates.length > 0 ? rankedCandidates[0].price : 0;
    rankedCandidates.forEach((item, rIdx) => {
      rankByIndex.set(item.idx, {
        rank: rIdx + 1,
        rankLabel: `L${rIdx + 1}`,
        isPartialQuote: false,
        hasMissingGst: false,
        totalAmount: item.price,
      });
    });
  }

  return quotes.map((q, idx) => {
    const rankInfo = rankByIndex.get(idx);
    const currentPrice = rankInfo ? rankInfo.totalAmount : getComparableAmount(q);
    const isEligible = Boolean(rankInfo && rankInfo.rank !== null && !rankInfo.isPartialQuote && !rankInfo.hasMissingGst && currentPrice > 0);
    const isBestPrice = isEligible && rankInfo.rank === 1 && minRankedPrice > 0;
    const rank = isEligible ? rankInfo.rank : null;
    const rankLabel = rankInfo
      ? rankInfo.rankLabel
      : (hasMissingGstOnQuotedRows(q, rfq) ? 'Not Ranked — GST Pending (NM)' : 'Not Ranked');

    // Price Score: Inverse ratio to minimum eligible price
    const priceScore = isEligible && minRankedPrice > 0 ? Math.min(100, Math.round((minRankedPrice / currentPrice) * 100)) : 0;

    // Lead time score (faster is better; decays to 0 for excessive delays)
    const leadTime = Number(q.leadTimeDays !== undefined && q.leadTimeDays !== null ? q.leadTimeDays : 14);
    const leadTimeScore = Number.isFinite(leadTime) ? Math.max(0, Math.min(100, Math.round(100 - leadTime * 2))) : 0;

    // Warranty score (more years of coverage yields higher score; missing warranty gets baseline score)
    const hasWarranty = q.warrantyYears !== undefined && q.warrantyYears !== null && q.warrantyYears !== '' && Number.isFinite(Number(q.warrantyYears));
    const warranty = hasWarranty ? Math.max(0, Number(q.warrantyYears)) : 0;
    const warrantyScore = hasWarranty ? Math.min(100, Math.max(0, 50 + warranty * 10)) : 50;

    // Weighted composite AI Match Score
    const priceWeight = Math.round(priceScore * 0.45);
    const leadTimeWeight = Math.round(leadTimeScore * 0.3);
    const warrantyWeight = Math.round(warrantyScore * 0.25);
    const aiMatchScore = Math.min(100, Math.max(0, priceWeight + leadTimeWeight + warrantyWeight));

    return {
      ...q,
      isBestPrice,
      rank,
      rankLabel,
      comparableTotal: currentPrice,
      aiMatchScore,
      scoreBreakdown: {
        price: { score: priceScore, weighted: priceWeight, maxWeight: 45 },
        leadTime: { score: leadTimeScore, weighted: leadTimeWeight, maxWeight: 30 },
        warranty: { score: warrantyScore, weighted: warrantyWeight, maxWeight: 25 },
      },
      complianceStatus: q.complianceStatus || 'Pending Review',
      warrantyYears: hasWarranty ? Number(q.warrantyYears) : null,
    };
  });
}

/**
 * Calculate 360° 6-Pillar Evaluation for Mode 3 Sourcing
 * @param {object} moduleScores - Raw module scores (0-100)
 * @returns {object} - Weighted evaluation breakdown & overall score
 */
function calculate360Evaluation(moduleScores = {}) {
  const { getRubric, computeRubricMeta } = require('../config/evaluationRubricRegistry');
  const meta = computeRubricMeta(getRubric());
  const modWeights = {};
  for (const mod of meta.modules) {
    modWeights[mod.key] = mod.weight;
  }
  const overallMax = meta.overall_max_weight > 0 ? meta.overall_max_weight : 100;
  const fallbackWeight = (key) => Number(modWeights[key] ?? 0);

  const clampScore = (val) => {
    const num = Number(val);
    return Number.isFinite(num) ? Math.max(0, Math.min(100, num)) : 0;
  };
  const commercial = clampScore(moduleScores.commercial?.score ?? 0);
  const technical = clampScore(moduleScores.technical?.score ?? 0);
  const quality = clampScore(moduleScores.quality?.score ?? 0);
  const delivery = clampScore(moduleScores.delivery?.score ?? 0);
  const financial = clampScore(moduleScores.financial?.score ?? 0);
  const governance = clampScore(moduleScores.governance?.score ?? 0);

  const breakdown = {
    commercial: { score: commercial, maxScore: 100, weight: fallbackWeight('commercial'), weightedScore: commercial * (fallbackWeight('commercial') / overallMax) },
    technical: { score: technical, maxScore: 100, weight: fallbackWeight('technical'), weightedScore: technical * (fallbackWeight('technical') / overallMax) },
    quality: { score: quality, maxScore: 100, weight: fallbackWeight('quality'), weightedScore: quality * (fallbackWeight('quality') / overallMax) },
    delivery: { score: delivery, maxScore: 100, weight: fallbackWeight('delivery'), weightedScore: delivery * (fallbackWeight('delivery') / overallMax) },
    financial: { score: financial, maxScore: 100, weight: fallbackWeight('financial'), weightedScore: financial * (fallbackWeight('financial') / overallMax) },
    governance: { score: governance, maxScore: 100, weight: fallbackWeight('governance'), weightedScore: governance * (fallbackWeight('governance') / overallMax) },
  };

  const overallScore = parseFloat(
    (
      breakdown.commercial.weightedScore +
      breakdown.technical.weightedScore +
      breakdown.quality.weightedScore +
      breakdown.delivery.weightedScore +
      breakdown.financial.weightedScore +
      breakdown.governance.weightedScore
    ).toFixed(2)
  );

  let status = 'PREFERRED ENTERPRISE SUPPLIER';
  let systemAction = 'Full Qualification Approved - Circulate High-Value RFQs with Automated PO Issuance';

  if (overallScore < 60) {
    status = 'NON-COMPLIANT / REJECTED';
    systemAction = 'Qualification Rejected - Remediation plan required';
  } else if (overallScore < 75) {
    status = 'PROBATIONARY / CONDITIONAL';
    systemAction = 'Conditional Qualification - Require Category Manager Approval for RFQs';
  }

  return {
    overallScore,
    status,
    systemAction,
    moduleScores: breakdown,
  };
}

/**
 * Calculate revised composite vendor score and rating
 * @param {object} params
 * @param {number} params.qualityScore
 * @param {number} params.costScore
 * @param {number} params.deliveryScore
 * @param {number} params.previousScore
 * @returns {object} - Revised score and rating
 */
function calculateRevisedRating({ qualityScore, costScore, deliveryScore, previousScore = 85.0 }) {
  const clampScore = (val, label) => {
    const num = Number(val);
    if (!Number.isFinite(num)) {
      throw new Error(`${label} must be a finite number between 0 and 100.`);
    }
    return Math.max(0, Math.min(100, num));
  };
  const q = clampScore(qualityScore, 'qualityScore');
  const c = clampScore(costScore, 'costScore');
  const d = clampScore(deliveryScore, 'deliveryScore');
  const prev = clampScore(previousScore, 'previousScore');
  const buyerAverage = parseFloat(((q + c + d) / 3).toFixed(2));
  // 60% historical platform weight + 40% latest buyer audit weight
  const newCompositeScore = parseFloat((prev * 0.6 + buyerAverage * 0.4).toFixed(2));
  const newRating = parseFloat((Math.min(5.0, Math.max(0, (newCompositeScore / 100) * 5))).toFixed(1));

  return {
    buyerAverage,
    newCompositeScore,
    newRating,
  };
}

const {
  scoreEvaluationRun,
  runEvaluationPipeline,
  runIdentityGate,
} = require('./vendorEvaluationPipeline');

module.exports = {
  evaluateQuotes,
  calculate360Evaluation,
  calculateRevisedRating,
  scoreEvaluationRun,
  runEvaluationPipeline,
  runIdentityGate,
};
