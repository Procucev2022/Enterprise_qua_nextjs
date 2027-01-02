/**
 * Shared pure helper for partial line-item quotation parsing, normalization,
 * completeness tracking, and ranking/partitioning across the frontend.
 *
 * Mirrors backend/src/services/partialQuoteHelper.js so Portal UI, Comparison Matrix,
 * Award Flow, and Excel Export follow identical business rules.
 */

import type { ExtractedEntity, LineItemQuote, QuoteComparison, RFQItem } from './types';

export const UNQUOTED_DISPLAY_TOKEN = 'NA';
export const NOT_MENTIONED_TOKEN = 'NM';
export const NOT_MENTIONED_LABEL = 'Not Mentioned';
export const NM_LEGEND_TEXT = 'NM = Not Mentioned (GST missing)';
export const NOT_RANKED_LABEL = 'Not Ranked';
export const GST_PENDING_RANK_LABEL = 'Not Ranked — GST Pending (NM)';
export const GST_PENDING_BADGE_TEXT = 'GST Pending (NM)';
export const LOWEST_ITEM_RATE_LABEL = 'Lowest Item Rate';

const NA_TOKEN_REGEX = /^n\/?a$/i;
const NUMERIC_TOKEN_REGEX = /^-?\d+(?:\.\d+)?$/;

export type UnitPriceParseResult =
  | { status: 'quoted'; value: number }
  | { status: 'unquoted'; value: null; explicitNa: boolean }
  | { status: 'invalid'; value: null; error: string };

export type OptionalNumberParseResult =
  | { status: 'value'; value: number }
  | { status: 'empty'; value: null; explicitNa: boolean }
  | { status: 'invalid'; value: null; error: string };

export interface QuoteCompleteness {
  totalLineItemCount: number;
  quotedLineItemCount: number;
  unquotedLineItemCount: number;
  isPartialQuote: boolean;
  isFullQuote: boolean;
  warningLabel: string | null;
}

export interface QuoteComparableTotals {
  basicAmount: number;
  discountAmount: number;
  gstAmount: number;
  totalAmount: number;
}

export interface PartitionedQuoteEntry {
  quote: QuoteComparison;
  completeness: QuoteCompleteness;
  totals: QuoteComparableTotals;
  hasMissingGst?: boolean;
  leadTime: number;
  rank: number | null;
  rankLabel: string;
  badgeText: string;
}

export interface PartitionedQuotesResult {
  fullQuotes: PartitionedQuoteEntry[];
  gstPendingQuotes: PartitionedQuoteEntry[];
  partialQuotes: PartitionedQuoteEntry[];
  orderedQuotes: PartitionedQuoteEntry[];
}

export function round2(value: number): number {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

export function normalizeItemName(name: string | null | undefined): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function isNaToken(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  return NA_TOKEN_REGEX.test(raw.trim());
}

/**
 * Parses a unit price input/token.
 * "", null, undefined, whitespace, 0, "0", "0.0", "NA", "N/A" -> unquoted.
 */
export function parseUnitPriceToken(raw: unknown): UnitPriceParseResult {
  if (raw === null || raw === undefined) {
    return { status: 'unquoted', value: null, explicitNa: false };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { status: 'invalid', value: null, error: 'Unit price must be a finite number.' };
    }
    if (raw < 0) {
      return { status: 'invalid', value: null, error: 'Unit price cannot be negative.' };
    }
    if (raw === 0) {
      return { status: 'unquoted', value: null, explicitNa: false };
    }
    return { status: 'quoted', value: raw };
  }
  if (typeof raw === 'boolean') {
    return { status: 'invalid', value: null, error: 'Unit price must be a number or NA.' };
  }
  const trimmed = String(raw).trim();
  if (trimmed === '') {
    return { status: 'unquoted', value: null, explicitNa: false };
  }
  if (NA_TOKEN_REGEX.test(trimmed)) {
    return { status: 'unquoted', value: null, explicitNa: true };
  }
  const cleaned = trimmed.replace(/[,₹$€£]/g, '').trim();
  if (!NUMERIC_TOKEN_REGEX.test(cleaned)) {
    return { status: 'invalid', value: null, error: `Invalid unit price "${trimmed}". Enter a positive number or NA.` };
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed)) {
    return { status: 'invalid', value: null, error: 'Unit price must be a finite number.' };
  }
  if (parsed < 0) {
    return { status: 'invalid', value: null, error: 'Unit price cannot be negative.' };
  }
  if (parsed === 0) {
    return { status: 'unquoted', value: null, explicitNa: false };
  }
  return { status: 'quoted', value: parsed };
}

/**
 * Parses an optional percentage field (Discount % or GST %), bounded 0-99.99 (max 2 decimals).
 */
export function parseOptionalPercentToken(raw: unknown, fieldLabel: string = 'Percentage'): OptionalNumberParseResult {
  if (raw === null || raw === undefined) {
    return { status: 'empty', value: null, explicitNa: false };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) {
      return { status: 'invalid', value: null, error: `${fieldLabel} must be a finite number.` };
    }
    if (raw < 0 || raw > 99.99) {
      return { status: 'invalid', value: null, error: `${fieldLabel} must be between 0 and 99.99.` };
    }
    return { status: 'value', value: round2(raw) };
  }
  if (typeof raw === 'boolean') {
    return { status: 'invalid', value: null, error: `${fieldLabel} must be a number or NA.` };
  }
  const trimmed = String(raw).trim();
  if (trimmed === '') {
    return { status: 'empty', value: null, explicitNa: false };
  }
  if (NA_TOKEN_REGEX.test(trimmed)) {
    return { status: 'empty', value: null, explicitNa: true };
  }
  const cleaned = trimmed.replace(/%$/, '').trim();
  if (!NUMERIC_TOKEN_REGEX.test(cleaned)) {
    return { status: 'invalid', value: null, error: `Invalid ${fieldLabel} "${trimmed}". Enter a number (0-99.99) or NA.` };
  }
  const parsed = Number(cleaned);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 99.99) {
    return { status: 'invalid', value: null, error: `${fieldLabel} must be between 0 and 99.99.` };
  }
  return { status: 'value', value: round2(parsed) };
}

/**
 * Parses an optional non-negative numeric field (lead time days or warranty years).
 */
export function parseOptionalNonNegativeToken(raw: unknown, fieldLabel: string = 'Value'): OptionalNumberParseResult {
  if (raw === null || raw === undefined) {
    return { status: 'empty', value: null, explicitNa: false };
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      return { status: 'invalid', value: null, error: `${fieldLabel} must be a non-negative number.` };
    }
    return { status: 'value', value: raw };
  }
  if (typeof raw === 'boolean') {
    return { status: 'invalid', value: null, error: `${fieldLabel} must be a number or NA.` };
  }
  const trimmed = String(raw).trim();
  if (trimmed === '') {
    return { status: 'empty', value: null, explicitNa: false };
  }
  if (NA_TOKEN_REGEX.test(trimmed)) {
    return { status: 'empty', value: null, explicitNa: true };
  }
  if (!NUMERIC_TOKEN_REGEX.test(trimmed)) {
    return { status: 'invalid', value: null, error: `Invalid ${fieldLabel} "${trimmed}".` };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { status: 'invalid', value: null, error: `${fieldLabel} must be a non-negative number.` };
  }
  return { status: 'value', value: parsed };
}

export function getCanonicalRfqLineItems(rfq: RFQItem | null | undefined): ExtractedEntity[] {
  if (!rfq || typeof rfq !== 'object') return [];
  if (Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 0) {
    return rfq.extractedEntities;
  }
  if (Array.isArray(rfq.lineItems) && rfq.lineItems.length > 0) {
    return (rfq.lineItems as Array<Record<string, unknown>>).map((li, idx) => ({
      id: typeof li.id === 'string' ? li.id : `item-${idx}`,
      itemName: String(li.itemName || li.description || rfq.title || `Item ${idx + 1}`),
      quantity: Number(li.quantity) || 0,
      unit: typeof li.unit === 'string' ? li.unit : '',
      technicalSpecs: typeof li.technicalSpecs === 'string' ? li.technicalSpecs : '',
      targetDate: typeof li.targetDate === 'string' ? li.targetDate : '',
      confidence: typeof li.confidence === 'number' ? li.confidence : 0,
      category: typeof li.category === 'string' ? li.category : '',
      majorCategory: typeof li.majorCategory === 'string' ? li.majorCategory : '',
      minorCategory: typeof li.minorCategory === 'string' ? li.minorCategory : '',
    }));
  }
  return [];
}

export function isLineItemQuoted(lineItem: LineItemQuote | Record<string, unknown> | null | undefined): boolean {
  if (!lineItem || typeof lineItem !== 'object') return false;
  const rec = lineItem as Record<string, unknown>;
  if (rec.isQuoted === false) return false;
  const parsed = parseUnitPriceToken(rec.unitPrice ?? rec.unitRate);
  return parsed.status === 'quoted';
}

/**
 * Matches a quote's lineItemQuotes entry for a given canonical RFQ line item
 * strictly by lineItemId first, then unique normalized itemName. NEVER by position.
 */
export function findQuoteLineItemForRfqItem(
  quote: QuoteComparison | null | undefined,
  rfqItem: ExtractedEntity | null | undefined,
  rfqItems?: ExtractedEntity[]
): LineItemQuote | undefined {
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  if (lines.length === 0 || !rfqItem) return undefined;
  if (rfqItem.id) {
    const byId = lines.find((li) => li && li.lineItemId && String(li.lineItemId) === String(rfqItem.id));
    if (byId) return byId;
  }
  const targetName = normalizeItemName(rfqItem.itemName);
  if (!targetName) return undefined;
  if (Array.isArray(rfqItems) && rfqItems.length > 0) {
    const targetOccurrences = rfqItems.filter((it) => normalizeItemName(it?.itemName) === targetName).length;
    if (targetOccurrences > 1) return undefined;
  }
  const matches = lines.filter((li) => normalizeItemName(li?.itemName) === targetName);
  return matches.length === 1 ? matches[0] : undefined;
}

export function computeQuotedLineMath(
  quantity: number,
  unitPrice: number,
  discountPercent: number | null = null,
  gstPercent: number | null = null
): { lineBase: number; lineDiscount: number; taxableBase: number; lineGst: number; lineTotal: number } {
  const safeQty = Number.isFinite(quantity) && quantity > 0 ? quantity : 1;
  const discNum = discountPercent !== null && Number.isFinite(discountPercent) ? discountPercent : 0;
  const gstNum = gstPercent !== null && Number.isFinite(gstPercent) ? gstPercent : 0;
  const lineBase = round2(safeQty * unitPrice);
  const lineDiscount = round2(lineBase * (discNum / 100));
  const taxableBase = round2(lineBase - lineDiscount);
  const lineGst = round2(taxableBase * (gstNum / 100));
  const lineTotal = round2(taxableBase + lineGst);
  return { lineBase, lineDiscount, taxableBase, lineGst, lineTotal };
}

export function formatPartialWarningLabel(quotedCount: number, totalCount: number): string {
  return `Did not submit all line items (${quotedCount}/${totalCount} quoted)`;
}

export function computeQuoteCompleteness(
  quote: QuoteComparison | null | undefined,
  rfq: RFQItem | null | undefined
): QuoteCompleteness {
  const rfqItems = getCanonicalRfqLineItems(rfq);
  const totalLineItemCount = rfqItems.length;

  if (totalLineItemCount === 0) {
    const parsedUnit = parseUnitPriceToken(quote?.unitPrice);
    const hasPrice = parsedUnit.status === 'quoted' || Number(quote?.totalPrice) > 0;
    return {
      totalLineItemCount: 0,
      quotedLineItemCount: hasPrice ? 1 : 0,
      unquotedLineItemCount: 0,
      isPartialQuote: false,
      isFullQuote: hasPrice,
      warningLabel: null,
    };
  }

  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  let quotedLineItemCount = 0;

  if (lines.length === 0) {
    const parsedUnit = parseUnitPriceToken(quote?.unitPrice);
    if (totalLineItemCount === 1 && parsedUnit.status === 'quoted') {
      quotedLineItemCount = 1;
    } else if (parsedUnit.status === 'quoted') {
      quotedLineItemCount = totalLineItemCount;
    }
  } else {
    rfqItems.forEach((rfqItem) => {
      const matched = findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
      if (matched && isLineItemQuoted(matched)) {
        quotedLineItemCount += 1;
      }
    });
  }

  const unquotedLineItemCount = Math.max(0, totalLineItemCount - quotedLineItemCount);
  const isPartialQuote = totalLineItemCount > 0 && quotedLineItemCount < totalLineItemCount;
  const isFullQuote = totalLineItemCount > 0 && quotedLineItemCount === totalLineItemCount;
  return {
    totalLineItemCount,
    quotedLineItemCount,
    unquotedLineItemCount,
    isPartialQuote,
    isFullQuote,
    warningLabel: isPartialQuote ? formatPartialWarningLabel(quotedLineItemCount, totalLineItemCount) : null,
  };
}

export function computeComparableTotals(
  quote: QuoteComparison | null | undefined,
  rfq: RFQItem | null | undefined
): QuoteComparableTotals {
  const rfqItems = getCanonicalRfqLineItems(rfq);
  if (rfqItems.length === 0) {
    const unit = parseUnitPriceToken(quote?.unitPrice);
    const total = Number(quote?.totalPrice);
    return {
      basicAmount: unit.status === 'quoted' ? round2(unit.value) : 0,
      discountAmount: round2(Number(quote?.discountAmount) || 0),
      gstAmount: round2(Number(quote?.gstAmount ?? quote?.taxAmount ?? quote?.taxes) || 0),
      totalAmount: Number.isFinite(total) && total > 0 ? round2(total) : (unit.status === 'quoted' ? round2(unit.value) : 0),
    };
  }

  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  let basicAmount = 0;
  let discountAmount = 0;
  let gstAmount = 0;
  let totalAmount = 0;
  let matchedAny = false;

  rfqItems.forEach((rfqItem) => {
    const matched = findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
    if (matched) {
      if (!isLineItemQuoted(matched)) return;
      matchedAny = true;
      const rate = Number(matched.unitPrice);
      const qty = Number(rfqItem.quantity ?? matched.quantity) || 1;
      const extLi = matched as LineItemQuote & { discount?: number; gstRate?: number };
      const disc = parseOptionalPercentToken(extLi.discountPercent ?? extLi.discount).value;
      const gst = parseOptionalPercentToken(extLi.gstPercent ?? extLi.taxRate ?? extLi.gstRate).value;
      const math = computeQuotedLineMath(qty, rate, disc, gst);
      basicAmount += math.lineBase;
      discountAmount += math.lineDiscount;
      gstAmount += math.lineGst;
      totalAmount += math.lineTotal;
    } else if (lines.length === 0) {
      const unit = parseUnitPriceToken(quote?.unitPrice);
      if (unit.status === 'quoted') {
        matchedAny = true;
        const qty = Number(rfqItem.quantity) || 1;
        const disc = parseOptionalPercentToken(quote?.discountPercent).value;
        const gst = parseOptionalPercentToken(quote?.gstPercent ?? quote?.taxRate).value;
        const math = computeQuotedLineMath(qty, unit.value, disc, gst);
        basicAmount += math.lineBase;
        discountAmount += math.lineDiscount;
        gstAmount += math.lineGst;
        totalAmount += math.lineTotal;
      }
    }
  });

  if (!matchedAny && lines.length === 0) {
    const explicitTotal = Number(quote?.totalPrice);
    totalAmount = Number.isFinite(explicitTotal) && explicitTotal > 0 ? explicitTotal : 0;
  }

  const rawDelivery = Number((quote as { deliveryCharges?: unknown })?.deliveryCharges);
  const deliveryCharges = Number.isFinite(rawDelivery) && rawDelivery > 0 ? round2(rawDelivery) : 0;
  if (matchedAny || totalAmount > 0) {
    totalAmount += deliveryCharges;
  }

  return {
    basicAmount: round2(basicAmount),
    discountAmount: round2(discountAmount),
    gstAmount: round2(gstAmount),
    totalAmount: round2(totalAmount),
  };
}

/**
 * Returns true if any quoted line item (or quote-level rate when no line items exist)
 * is missing a valid GST percentage (0–99.99). Explicit 0 is VALID and returns false.
 */
export function hasMissingGstOnQuotedRows(
  quote: QuoteComparison | null | undefined,
  rfq: RFQItem | null | undefined
): boolean {
  if (!quote) return false;
  const rfqItems = getCanonicalRfqLineItems(rfq);
  const lines = Array.isArray(quote.lineItemQuotes) ? quote.lineItemQuotes : [];
  const qExt = quote as { gstPercent?: unknown; taxRate?: unknown; gstAmount?: unknown; taxAmount?: unknown; taxes?: unknown };
  const quoteHasGstPct = parseOptionalPercentToken(qExt.gstPercent ?? qExt.taxRate).status === 'value';
  const quoteHasTaxAmount =
    (qExt.gstAmount !== null && qExt.gstAmount !== undefined && Number.isFinite(Number(qExt.gstAmount)) && Number(qExt.gstAmount) > 0) ||
    (qExt.taxAmount !== null && qExt.taxAmount !== undefined && Number.isFinite(Number(qExt.taxAmount)) && Number(qExt.taxAmount) > 0) ||
    (qExt.taxes !== null && qExt.taxes !== undefined && Number.isFinite(Number(qExt.taxes)) && Number(qExt.taxes) > 0);

  if (rfqItems.length === 0) {
    const unit = parseUnitPriceToken(quote.unitPrice);
    if (unit.status !== 'quoted') return false;
    return !quoteHasGstPct && !quoteHasTaxAmount;
  }

  for (const rfqItem of rfqItems) {
    const matched = findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
    if (matched && isLineItemQuoted(matched)) {
      const m = matched as LineItemQuote & {
        taxRate?: unknown;
        gstRate?: unknown;
        taxPercent?: unknown;
        gstAmount?: unknown;
        taxAmount?: unknown;
        tax?: unknown;
      };
      const explicitNull = m.gstPercent === null && m.taxRate == null && m.gstRate == null && m.taxPercent == null;
      const gstRaw = m.gstPercent ?? m.taxRate ?? m.gstRate ?? m.taxPercent;
      const lineHasGstPct = parseOptionalPercentToken(gstRaw).status === 'value';
      const lineTaxRaw = m.gstAmount ?? m.taxAmount ?? m.tax;
      const lineHasTaxAmt = lineTaxRaw !== null && lineTaxRaw !== undefined && Number.isFinite(Number(lineTaxRaw)) && Number(lineTaxRaw) > 0;
      if (explicitNull && !lineHasTaxAmt) return true;
      // When multiple lineItemQuotes are present, require per-row GST so Item 1 / quote-level
      // aggregates never mask missing GST on Item 2+. Single-line quotes may carry quote-level taxes.
      if (!lineHasGstPct && !lineHasTaxAmt && (lines.length > 1 || (!quoteHasGstPct && !quoteHasTaxAmount))) {
        return true;
      }
    } else if (lines.length === 0) {
      const unit = parseUnitPriceToken(quote.unitPrice);
      if (unit.status === 'quoted' && !quoteHasGstPct && !quoteHasTaxAmount) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Partitions and ranks quotes:
 * - Complete full quotes first: L1, L2, L3, ... sorted by totalAmount asc
 * - Full quotes with missing GST (NM) next: held OUT of L-ranking so omitted-GST quotes
 *   never undercut GST-inclusive vendors for L1; labeled "Not Ranked — GST Pending (NM)"
 * - Partial quotes below/after: sorted by quotedLineItemCount desc (7/8 -> 3/8 -> 1/8),
 *   tie-break totalAmount asc, labeled "Not Ranked" (NO L4/L5/L6).
 */
export function partitionAndRankQuotes(
  rfq: RFQItem | null | undefined,
  quotes: QuoteComparison[]
): PartitionedQuotesResult {
  const list = Array.isArray(quotes) ? quotes.filter(Boolean) : [];
  const enriched = list.map((quote) => {
    const completeness = computeQuoteCompleteness(quote, rfq);
    const totals = computeComparableTotals(quote, rfq);
    const hasMissingGst = hasMissingGstOnQuotedRows(quote, rfq);
    const leadTime = Number(quote?.leadTimeDays);
    return {
      quote,
      completeness,
      totals,
      hasMissingGst,
      leadTime: Number.isFinite(leadTime) && leadTime >= 0 ? leadTime : Number.MAX_SAFE_INTEGER,
    };
  });

  const fullQuotes: PartitionedQuoteEntry[] = enriched
    .filter((entry) => !entry.completeness.isPartialQuote && !entry.hasMissingGst)
    .sort((a, b) => {
      const av = a.totals.totalAmount > 0 ? a.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      const bv = b.totals.totalAmount > 0 ? b.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      if (av !== bv) return av - bv;
      return a.leadTime - b.leadTime;
    })
    .map((entry, idx) => ({
      ...entry,
      rank: idx + 1,
      rankLabel: `L${idx + 1}`,
      badgeText: `L${idx + 1}`,
    }));

  const gstPendingQuotes: PartitionedQuoteEntry[] = enriched
    .filter((entry) => !entry.completeness.isPartialQuote && entry.hasMissingGst)
    .sort((a, b) => {
      const av = a.totals.totalAmount > 0 ? a.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      const bv = b.totals.totalAmount > 0 ? b.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      if (av !== bv) return av - bv;
      return a.leadTime - b.leadTime;
    })
    .map((entry) => ({
      ...entry,
      rank: null,
      rankLabel: GST_PENDING_RANK_LABEL,
      badgeText: GST_PENDING_BADGE_TEXT,
    }));

  const partialQuotes: PartitionedQuoteEntry[] = enriched
    .filter((entry) => entry.completeness.isPartialQuote)
    .sort((a, b) => {
      if (b.completeness.quotedLineItemCount !== a.completeness.quotedLineItemCount) {
        return b.completeness.quotedLineItemCount - a.completeness.quotedLineItemCount;
      }
      const av = a.totals.totalAmount > 0 ? a.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      const bv = b.totals.totalAmount > 0 ? b.totals.totalAmount : Number.MAX_SAFE_INTEGER;
      if (av !== bv) return av - bv;
      return a.leadTime - b.leadTime;
    })
    .map((entry) => ({
      ...entry,
      rank: null,
      rankLabel: NOT_RANKED_LABEL,
      badgeText: NOT_RANKED_LABEL,
    }));

  return {
    fullQuotes,
    gstPendingQuotes,
    partialQuotes,
    orderedQuotes: [...fullQuotes, ...gstPendingQuotes, ...partialQuotes],
  };
}

/**
 * Returns the lowest positive unit rate offered for a single line item row across ALL quotes
 * (including partial quotes), so the matrix can highlight "Lowest Item Rate" (NOT overall L1).
 */
export function findLowestItemRate(
  rfqItem: ExtractedEntity,
  quotes: QuoteComparison[],
  rfqItems?: ExtractedEntity[]
): number | null {
  let lowest: number | null = null;
  for (const quote of quotes || []) {
    const matched = findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
    if (!matched || !isLineItemQuoted(matched)) continue;
    const rate = Number(matched.unitPrice);
    if (!Number.isFinite(rate) || rate <= 0) continue;
    if (lowest === null || rate < lowest) {
      lowest = rate;
    }
  }
  return lowest;
}
