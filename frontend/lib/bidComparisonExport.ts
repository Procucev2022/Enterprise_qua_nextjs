import * as XLSX from 'xlsx';
import XLSXStyle from 'xlsx-js-style';
import type {
  BidComparisonLineItemPricing,
  BidComparisonQuoteSummary,
  BidComparisonVendorRank,
  CurrencyCode,
  ExtractedEntity,
  LineItemBid,
  LineItemQuote,
  QuoteComparison,
  RFQItem,
} from './types';
import {
  BID_COMPARISON_DEFAULT_UOM,
  BID_COMPARISON_PLACEHOLDER_SPECS,
  DEFAULT_CURRENCY,
  formatCurrency,
  formatIndianSlashDate,
  getCurrencyHeaderTag,
  normalizeCurrencyCode,
} from './constants';
import { UI_STRINGS, formatString } from './uiStrings';
import {
  GST_PENDING_BADGE_TEXT,
  GST_PENDING_RANK_LABEL,
  NM_LEGEND_TEXT,
  NOT_MENTIONED_TOKEN,
  NOT_RANKED_LABEL,
  UNQUOTED_DISPLAY_TOKEN,
  findQuoteLineItemForRfqItem,
  isLineItemQuoted,
  partitionAndRankQuotes,
} from './partialQuoteHelper';

/** A quote that may carry extended tax fields from portal or email ingestion. */
type QuoteWithTaxFields = QuoteComparison & {
  taxRate?: number;
  gstPercent?: number;
  taxAmount?: number;
  gstAmount?: number;
  warranty?: number;
};

/** A line item quote that may carry extended tax, discount, warranty, or lead-time fields. */
type LineItemWithTaxFields = LineItemQuote & {
  tax?: number;
  gstRate?: number;
  taxPercent?: number;
  discount?: number;
  warranty?: number;
  leadTime?: number;
};

/** Cell shown where the quote does not record a value. Never a substitute number or label. */
const EMPTY_CELL = UI_STRINGS.dataLoad.emptyCell;
const QM = UI_STRINGS.screens.quoteMatrix;
const DESCRIPTION_COL_CHAR_WIDTH = 48;
const VENDOR_BLOCK_COL_COUNT = 8;

const RANK_HEADER_FILL_RGB: Record<number, string> = {
  1: 'DCFCE7', // L1: soft pastel green
  2: 'DBEAFE', // L2: soft pastel blue
  3: 'FEF3C7', // L3: soft pastel amber
};
const RANK_DEFAULT_FILL_RGB = 'F1F5F9'; // L4+: neutral light gray
const VENDOR_DIVIDER_BORDER = { style: 'medium', color: { rgb: '1E293B' } } as const;

function parsePositiveFiniteNumber(value: unknown): number | null {
  const parsed = parseOptionalFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function parseNonNegativeFiniteNumber(value: unknown): number | null {
  const parsed = parseOptionalFiniteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function roundToTwoDecimals(value: number): number {
  return Number(value.toFixed(2));
}

/** Returns the RFQ's normalized line items array (`extractedEntities` with `lineItems` fallback). */
export function getRfqLineItems(rfq?: RFQItem | null): ExtractedEntity[] {
  if (!rfq) return [];
  if (Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 0) {
    return rfq.extractedEntities;
  }
  const legacyItems = (rfq as { lineItems?: ExtractedEntity[] }).lineItems;
  return Array.isArray(legacyItems) ? legacyItems : [];
}

/** Extracts a non-placeholder technical specification subtitle for an RFQ line item, or null. */
export function getDistinctItemSubtitle(item: Partial<ExtractedEntity>): string | null {
  const rawSpecs = (item.technicalSpecs || item.itemDescription || '').trim();
  if (!rawSpecs) return null;
  const lowerSpecs = rawSpecs.toLowerCase();
  if (BID_COMPARISON_PLACEHOLDER_SPECS.includes(lowerSpecs)) return null;
  const itemName = (item.itemName || '').trim().toLowerCase();
  if (itemName && lowerSpecs === itemName) return null;
  return rawSpecs;
}

/** Shared build-workbook-and-download-it tail for single-sheet exports. */
function downloadWorkbook(sheetName: string, rows: Record<string, string | number>[], header: string[], fileName: string): void {
  const worksheet = XLSX.utils.json_to_sheet(rows, { header });
  const workbook: XLSX.WorkBook = { Sheets: { [sheetName]: worksheet }, SheetNames: [sheetName] };
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/** Multi-sheet workbook downloader for full RFQ quote packages. */
export function downloadMultiSheetWorkbook(
  sheets: Array<{ name: string; rows?: Record<string, unknown>[]; header?: string[]; worksheet?: XLSX.WorkSheet }>,
  fileName: string
): void {
  const sheetsObj: Record<string, XLSX.WorkSheet> = {};
  const sheetNames: string[] = [];

  sheets.forEach(({ name, rows, header, worksheet }) => {
    const safeName = name.replace(/[:\\/?*[\]]/g, '_').slice(0, 31);
    const ws = worksheet || (rows ? (header ? XLSX.utils.json_to_sheet(rows, { header }) : XLSX.utils.json_to_sheet(rows)) : XLSX.utils.aoa_to_sheet([]));
    sheetsObj[safeName] = ws;
    sheetNames.push(safeName);
  });

  const workbook: XLSX.WorkBook = { Sheets: sheetsObj, SheetNames: sheetNames };
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Finds a vendor's priced line item matching an RFQ line item strictly by
 * lineItemId first, then unique normalized itemName. NEVER by positional index.
 */
export function findVendorLineItemPrice(
  quote: QuoteComparison,
  rfqItem: ExtractedEntity,
  rfqItems?: ExtractedEntity[]
): LineItemQuote | undefined {
  return findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
}

function parseOptionalFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function hasPositiveLinePricing(pricing: BidComparisonLineItemPricing): boolean {
  return (
    (typeof pricing.rate === 'number' && pricing.rate > 0) ||
    (typeof pricing.amount === 'number' && pricing.amount > 0)
  );
}

/**
 * Resolves a vendor's pre-tax unit rate and line amount for one RFQ line item.
 * Keeps UI grid cells and Excel export calculations strictly identical.
 */
export function resolveLineItemPricing(
  quote: QuoteComparison,
  item: ExtractedEntity,
  lineItemsCount: number,
  rfqItems?: ExtractedEntity[]
): BidComparisonLineItemPricing {
  const matched = findVendorLineItemPrice(quote, item, rfqItems);
  const rawQty = parseOptionalFiniteNumber(item.quantity);
  const qty = rawQty !== null && rawQty > 0 ? rawQty : 0;

  if (matched) {
    if (!isLineItemQuoted(matched)) {
      return { rate: null, amount: null, matched };
    }
    const rate = parseOptionalFiniteNumber(matched.unitPrice);
    const lineTax = parseOptionalFiniteNumber(matched.taxAmount ?? matched.gstAmount);
    const taxableAmt = parseOptionalFiniteNumber(matched.taxableAmount);
    const totalPrice = parseOptionalFiniteNumber(matched.totalPrice);

    let amount: number | null = null;
    if (lineTax !== null && lineTax > 0) {
      amount = taxableAmt !== null ? taxableAmt : rate !== null && qty > 0 ? rate * qty : totalPrice;
    } else if (totalPrice !== null) {
      amount = totalPrice;
    } else if (rate !== null && qty > 0) {
      amount = rate * qty;
    }

    return { rate, amount, matched };
  }

  const lineQuotes = quote.lineItemQuotes || [];
  const hasNamedItem = Boolean((item.itemName || '').trim());
  if (lineQuotes.length > 0 && hasNamedItem) {
    return { rate: null, amount: null, matched: undefined };
  }

  const quoteUnit = parseOptionalFiniteNumber(quote.unitPrice);
  const quoteTotal = parseOptionalFiniteNumber(quote.totalPrice);
  if (quoteUnit !== null && quoteUnit > 0) {
    const amount = qty > 0 ? quoteUnit * qty : quoteTotal;
    return { rate: quoteUnit, amount, matched: undefined };
  }
  if (quoteTotal !== null && quoteTotal > 0 && lineItemsCount === 1) {
    const derivedRate = qty > 0 ? Math.round(quoteTotal / qty) : quoteTotal;
    return { rate: derivedRate, amount: quoteTotal, matched: undefined };
  }

  return { rate: null, amount: null, matched: undefined };
}

/**
 * Resolves the discount percentage (up to 2 decimal places) for one supplier's line item,
 * reading per-line discount fields first and falling back to quote-level discount for older quotes.
 */
export function resolveLineItemDiscountPercent(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  quoteSummary?: BidComparisonQuoteSummary
): number | null {
  if (!hasPositiveLinePricing(pricing)) {
    return null;
  }

  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  if (matched) {
    const explicitLineDisc = parsePositiveFiniteNumber(matched.discountPercent ?? matched.discount);
    if (explicitLineDisc !== null) {
      return roundToTwoDecimals(explicitLineDisc);
    }

    const lineDiscAmt = parsePositiveFiniteNumber(matched.discountAmount);
    const qty = parsePositiveFiniteNumber(matched.quantity);
    const grossBase =
      typeof pricing.rate === 'number' && pricing.rate > 0 && qty !== null
        ? pricing.rate * qty
        : lineDiscAmt !== null && typeof pricing.amount === 'number'
        ? pricing.amount + lineDiscAmt
        : null;
    if (lineDiscAmt !== null && grossBase !== null && grossBase > 0) {
      return roundToTwoDecimals((lineDiscAmt / grossBase) * 100);
    }
  }

  const lineItems = quote.lineItemQuotes || [];
  const hasAnyPerLineDiscount = lineItems.some((li) => {
    const extLi = li as LineItemWithTaxFields;
    return (
      parsePositiveFiniteNumber(extLi.discountPercent ?? extLi.discount) !== null ||
      parsePositiveFiniteNumber(extLi.discountAmount) !== null
    );
  });

  if (!hasAnyPerLineDiscount) {
    const explicitQuoteDisc = parsePositiveFiniteNumber(quote.discountPercent);
    if (explicitQuoteDisc !== null) {
      return roundToTwoDecimals(explicitQuoteDisc);
    }
    if (
      quoteSummary &&
      quoteSummary.discountAmount !== null &&
      quoteSummary.discountAmount > 0 &&
      quoteSummary.basicAmount !== null &&
      quoteSummary.basicAmount > 0
    ) {
      return roundToTwoDecimals((quoteSummary.discountAmount / quoteSummary.basicAmount) * 100);
    }
  }

  return null;
}

/** Formats a discount percentage up to 2 decimal places without trailing zeros, or returns the empty fallback. */
export function formatDiscountPercentLabel(
  discountPercent: number | null | undefined,
  emptyFallback: string = EMPTY_CELL
): string {
  if (typeof discountPercent !== 'number' || !Number.isFinite(discountPercent) || discountPercent <= 0) {
    return emptyFallback;
  }
  return `${roundToTwoDecimals(discountPercent)}%`;
}

/**
 * Resolves the GST percentage (up to 2 decimal places) for one supplier's line item,
 * reusing existing line-item tax fields first and falling back to quote-level tax rate
 * or quote GST/Basic ratio when per-line GST is not specified individually.
 */
export function resolveLineItemGstPercent(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  quoteSummary?: BidComparisonQuoteSummary
): number | null {
  if (!hasPositiveLinePricing(pricing)) {
    return null;
  }

  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  if (matched) {
    const explicitLineRate = parseNonNegativeFiniteNumber(
      matched.taxRate ?? matched.gstPercent ?? matched.gstRate ?? matched.taxPercent
    );
    if (explicitLineRate !== null) {
      return roundToTwoDecimals(explicitLineRate);
    }

    const lineTax = parsePositiveFiniteNumber(matched.taxAmount ?? matched.gstAmount ?? matched.tax);
    const taxableBase =
      parsePositiveFiniteNumber(matched.taxableAmount) ??
      (typeof pricing.amount === 'number' && pricing.amount > 0 ? pricing.amount : null);
    if (lineTax !== null && taxableBase !== null) {
      return roundToTwoDecimals((lineTax / taxableBase) * 100);
    }
  }

  const extQuote = quote as QuoteWithTaxFields & { gstRate?: number; taxPercent?: number };
  const explicitQuoteRate = parseNonNegativeFiniteNumber(
    extQuote.taxRate ?? extQuote.gstPercent ?? extQuote.gstRate ?? extQuote.taxPercent
  );
  if (explicitQuoteRate !== null) {
    return roundToTwoDecimals(explicitQuoteRate);
  }

  const lineItems = quote.lineItemQuotes || [];
  const hasAnyPerLineGst = lineItems.some((li) => {
    const extLi = li as LineItemWithTaxFields;
    return (
      parseNonNegativeFiniteNumber(extLi.taxRate ?? extLi.gstPercent ?? extLi.gstRate ?? extLi.taxPercent) !== null ||
      parsePositiveFiniteNumber(extLi.taxAmount ?? extLi.gstAmount ?? extLi.tax) !== null
    );
  });

  if (
    !hasAnyPerLineGst &&
    quoteSummary &&
    quoteSummary.gstAmount !== null &&
    quoteSummary.gstAmount > 0 &&
    quoteSummary.basicAmount !== null &&
    quoteSummary.basicAmount > 0
  ) {
    const netTaxable = Math.max(0, quoteSummary.basicAmount - (quoteSummary.discountAmount ?? 0));
    if (netTaxable > 0) {
      return roundToTwoDecimals((quoteSummary.gstAmount / netTaxable) * 100);
    }
  }

  return null;
}

/** Formats a GST percentage up to 2 decimal places without trailing zeros, or returns the empty fallback. */
export function formatGstPercentLabel(
  gstPercent: number | null | undefined,
  emptyFallback: string = EMPTY_CELL
): string {
  if (typeof gstPercent !== 'number' || !Number.isFinite(gstPercent) || gstPercent < 0) {
    return emptyFallback;
  }
  return `${roundToTwoDecimals(gstPercent)}%`;
}

/** Resolves a line item's warranty label, falling back to quote-level warranty for legacy quotes. */
export function resolveLineItemWarrantyLabel(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  emptyFallback: string = EMPTY_CELL
): string {
  if (!hasPositiveLinePricing(pricing)) {
    return emptyFallback;
  }
  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  const lineWarranty = matched ? parseOptionalFiniteNumber(matched.warrantyYears ?? matched.warranty) : null;
  if (lineWarranty !== null && lineWarranty >= 0) {
    return formatWarrantyLabel(lineWarranty, emptyFallback);
  }
  const hasAnyPerLineWarranty = (quote.lineItemQuotes || []).some((li) => {
    const extLi = li as LineItemWithTaxFields;
    const val = parseOptionalFiniteNumber(extLi.warrantyYears ?? extLi.warranty);
    return val !== null && val >= 0;
  });
  const quoteWarranty = parseOptionalFiniteNumber((quote as QuoteWithTaxFields).warrantyYears ?? (quote as QuoteWithTaxFields).warranty);
  if (!hasAnyPerLineWarranty && quoteWarranty !== null && quoteWarranty >= 0) {
    return formatWarrantyLabel(quoteWarranty, emptyFallback);
  }
  return emptyFallback;
}

/** Resolves a line item's lead time label, falling back to quote-level leadTimeDays for legacy quotes. */
export function resolveLineItemLeadTimeLabel(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  emptyFallback: string = EMPTY_CELL
): string {
  if (!hasPositiveLinePricing(pricing)) {
    return emptyFallback;
  }
  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  const lineLead = matched ? parseOptionalFiniteNumber(matched.leadTimeDays ?? matched.leadTime) : null;
  if (lineLead !== null && lineLead >= 0) {
    return formatString(QM.leadTimeDaysFormat, { count: lineLead });
  }
  const hasAnyPerLineLead = (quote.lineItemQuotes || []).some((li) => {
    const extLi = li as LineItemWithTaxFields;
    const val = parseOptionalFiniteNumber(extLi.leadTimeDays ?? extLi.leadTime);
    return val !== null && val >= 0;
  });
  const quoteLead = parseOptionalFiniteNumber(quote.leadTimeDays);
  if (!hasAnyPerLineLead && quoteLead !== null && quoteLead > 0) {
    return formatString(QM.leadTimeDaysFormat, { count: quoteLead });
  }
  return emptyFallback;
}

/** Resolves aggregated Warranty summary text across line items (or quote-level fallback). */
export function resolveQuoteWarrantyLabel(
  quote: QuoteComparison,
  emptyFallback: string = QM.warrantyNotSpecified
): string {
  const lineWarranties = (quote.lineItemQuotes || [])
    .map((li) => {
      const extLi = li as LineItemWithTaxFields;
      return parseOptionalFiniteNumber(extLi.warrantyYears ?? extLi.warranty);
    })
    .filter((val): val is number => val !== null && val >= 0);

  if (lineWarranties.length > 0) {
    const min = Math.min(...lineWarranties);
    const max = Math.max(...lineWarranties);
    if (min === max) {
      return formatWarrantyLabel(min, emptyFallback);
    }
    return formatString(QM.itemWiseWarrantyRangeFormat, { min, max });
  }

  const extQuote = quote as QuoteWithTaxFields;
  return formatWarrantyLabel(quote.warrantyYears ?? extQuote.warranty, emptyFallback);
}

/** Resolves aggregated Lead Time summary text across line items (or quote-level fallback). */
export function resolveQuoteLeadTimeLabel(
  quote: QuoteComparison,
  emptyFallback: string = EMPTY_CELL
): string {
  const lineLeads = (quote.lineItemQuotes || [])
    .map((li) => {
      const extLi = li as LineItemWithTaxFields;
      return parseOptionalFiniteNumber(extLi.leadTimeDays ?? extLi.leadTime);
    })
    .filter((val): val is number => val !== null && val >= 0);

  if (lineLeads.length > 0) {
    const min = Math.min(...lineLeads);
    const max = Math.max(...lineLeads);
    if (min === max) {
      return formatString(QM.leadTimeDaysFormat, { count: min });
    }
    return formatString(QM.itemWiseLeadTimeRangeFormat, { min, max });
  }

  const quoteLead = parseOptionalFiniteNumber(quote.leadTimeDays);
  if (quoteLead !== null && quoteLead > 0) {
    return formatString(QM.leadTimeDaysFormat, { count: quoteLead });
  }
  return emptyFallback;
}

/** Returns true when a quote has at least one resubmission (2+ total submissions). */
export function hasQuoteResubmitted(quote: QuoteComparison): boolean {
  if (!quote || typeof quote !== 'object') return false;
  if (typeof quote.hasResubmitted === 'boolean') return quote.hasResubmitted;
  if (Number.isFinite(Number(quote.submissionCount))) {
    return Number(quote.submissionCount) >= 2;
  }
  const qInitUnit = parseOptionalFiniteNumber(quote.initialUnitPrice);
  const qFinalUnit = parseOptionalFiniteNumber(quote.finalUnitPrice);
  if (qInitUnit !== null && qFinalUnit !== null && roundToTwoDecimals(qInitUnit) !== roundToTwoDecimals(qFinalUnit)) {
    return true;
  }
  const qInitTotal = parseOptionalFiniteNumber(quote.initialQuotedPrice);
  const qFinalTotal = parseOptionalFiniteNumber(quote.finalNegotiatedPrice);
  if (qInitTotal !== null && qFinalTotal !== null && roundToTwoDecimals(qInitTotal) !== roundToTwoDecimals(qFinalTotal)) {
    return true;
  }
  if (Array.isArray(quote.lineItemQuotes)) {
    return quote.lineItemQuotes.some((li) => {
      if (!li || typeof li !== 'object') return false;
      const itemRec = li as unknown as Record<string, unknown>;
      const liInitUnit = parseOptionalFiniteNumber(itemRec.initialUnitPrice);
      const liFinalUnit = parseOptionalFiniteNumber(itemRec.finalUnitPrice);
      if (liInitUnit !== null && liFinalUnit !== null && roundToTwoDecimals(liInitUnit) !== roundToTwoDecimals(liFinalUnit)) {
        return true;
      }
      const liInitTotal = parseOptionalFiniteNumber(itemRec.initialQuotedPrice);
      const liFinalTotal = parseOptionalFiniteNumber(itemRec.finalNegotiatedPrice);
      return liInitTotal !== null && liFinalTotal !== null && roundToTwoDecimals(liInitTotal) !== roundToTwoDecimals(liFinalTotal);
    });
  }
  return false;
}

/** Resolves a line item's locked initial unit price, falling back to active rate for legacy/single bids. */
export function resolveLineItemInitialUnitPrice(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing
): number | null {
  if (!hasPositiveLinePricing(pricing)) {
    return null;
  }
  const matched = pricing.matched as (LineItemWithTaxFields & { initialUnitPrice?: number }) | undefined;
  const lineInitial = matched ? parseOptionalFiniteNumber(matched.initialUnitPrice) : null;
  if (lineInitial !== null) {
    return roundToTwoDecimals(lineInitial);
  }
  if (!matched) {
    const quoteInitial = parseOptionalFiniteNumber(quote.initialUnitPrice);
    if (quoteInitial !== null && (quote.lineItemQuotes || []).length === 0) {
      return roundToTwoDecimals(quoteInitial);
    }
  }
  return pricing.rate !== null ? roundToTwoDecimals(pricing.rate) : null;
}

/** Resolves a line item's latest resubmitted unit price, returning null on 1st-time single bids (rendered as NA). */
export function resolveLineItemFinalUnitPrice(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing
): number | null {
  if (!hasPositiveLinePricing(pricing) || !hasQuoteResubmitted(quote)) {
    return null;
  }
  const matched = pricing.matched as (LineItemWithTaxFields & { finalUnitPrice?: number }) | undefined;
  const lineFinal = matched ? parseOptionalFiniteNumber(matched.finalUnitPrice) : null;
  if (lineFinal !== null) {
    return roundToTwoDecimals(lineFinal);
  }
  if (!matched) {
    const quoteFinal = parseOptionalFiniteNumber(quote.finalUnitPrice);
    if (quoteFinal !== null && (quote.lineItemQuotes || []).length === 0) {
      return roundToTwoDecimals(quoteFinal);
    }
  }
  return pricing.rate !== null ? roundToTwoDecimals(pricing.rate) : null;
}

/** Resolves a line item's locked initial quoted total amount, falling back to active line amount for legacy/single-submission bids. */
export function resolveLineItemInitialQuotedPrice(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing
): number | null {
  if (!hasPositiveLinePricing(pricing)) {
    return null;
  }
  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  const lineInitial = matched ? parseOptionalFiniteNumber(matched.initialQuotedPrice) : null;
  if (lineInitial !== null) {
    return roundToTwoDecimals(lineInitial);
  }
  if (!matched) {
    const quoteInitial = parseOptionalFiniteNumber(quote.initialQuotedPrice);
    if (quoteInitial !== null && (quote.lineItemQuotes || []).length === 0) {
      return roundToTwoDecimals(quoteInitial);
    }
  }
  return pricing.amount !== null ? roundToTwoDecimals(pricing.amount) : null;
}

/** Resolves a line item's latest resubmitted total amount, returning null on 1st-time single bids (rendered as NA). */
export function resolveLineItemFinalNegotiatedPrice(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  _initialFallback?: number | null
): number | null {
  if (!hasPositiveLinePricing(pricing) || !hasQuoteResubmitted(quote)) {
    return null;
  }
  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  const lineFinal = matched ? parseOptionalFiniteNumber(matched.finalNegotiatedPrice) : null;
  if (lineFinal !== null) {
    return roundToTwoDecimals(lineFinal);
  }
  if (!matched) {
    const quoteFinal = parseOptionalFiniteNumber(quote.finalNegotiatedPrice);
    if (quoteFinal !== null && (quote.lineItemQuotes || []).length === 0) {
      return roundToTwoDecimals(quoteFinal);
    }
  }
  return pricing.amount !== null ? roundToTwoDecimals(pricing.amount) : null;
}

/**
 * Computes Basic Amount (subtotal before discount), Discount Amount, GST Amount,
 * and Total Amount for one supplier quote without double-counting GST.
 */
export function computeQuoteSummary(
  rfq: RFQItem | null | undefined,
  quote: QuoteComparison,
  precomputedLineTotal?: number
): BidComparisonQuoteSummary {
  const lineItems = getRfqLineItems(rfq);
  let computedNetLineTotal = 0;
  let computedGrossLineTotal = 0;
  let computedLineDiscount = 0;

  lineItems.forEach((item) => {
    const pricing = resolveLineItemPricing(quote, item, lineItems.length);
    if (typeof pricing.amount === 'number') {
      computedNetLineTotal += pricing.amount;
    }
    const rawQty = parseOptionalFiniteNumber(item.quantity);
    const qty = rawQty !== null && rawQty > 0 ? rawQty : 0;
    const grossLine =
      typeof pricing.rate === 'number' && pricing.rate > 0 && qty > 0
        ? pricing.rate * qty
        : typeof pricing.amount === 'number'
        ? pricing.amount
        : 0;
    computedGrossLineTotal += grossLine;

    const matched = pricing.matched as LineItemWithTaxFields | undefined;
    if (matched) {
      const explicitDiscAmt = parsePositiveFiniteNumber(matched.discountAmount);
      const explicitDiscPct = parsePositiveFiniteNumber(matched.discountPercent ?? matched.discount);
      if (explicitDiscAmt !== null) {
        computedLineDiscount += explicitDiscAmt;
      } else if (explicitDiscPct !== null && grossLine > 0) {
        computedLineDiscount += (grossLine * explicitDiscPct) / 100;
      } else if (typeof pricing.amount === 'number' && grossLine > pricing.amount) {
        computedLineDiscount += grossLine - pricing.amount;
      }
    }
  });

  const effectiveNetLineTotal = typeof precomputedLineTotal === 'number' ? precomputedLineTotal : computedNetLineTotal;

  const totalQty =
    lineItems.reduce((acc, it) => acc + (parseOptionalFiniteNumber(it.quantity) || 0), 0) ||
    parseOptionalFiniteNumber((rfq as { quantity?: unknown } | null)?.quantity) ||
    parseOptionalFiniteNumber((rfq as { totalQuantity?: unknown } | null)?.totalQuantity) ||
    parseOptionalFiniteNumber(rfq?.aiSummary?.totalQuantity) ||
    0;

  const quoteTaxable = parseOptionalFiniteNumber(quote.taxableAmount);
  const quoteSubtotal = parseOptionalFiniteNumber(quote.subtotal);
  const quoteDiscount = parseOptionalFiniteNumber(quote.discountAmount);
  const quoteDiscountPct = parsePositiveFiniteNumber(quote.discountPercent);
  const quoteTotal = parseOptionalFiniteNumber(quote.totalPrice);
  const quoteUnit = parseOptionalFiniteNumber(quote.unitPrice);

  let discountAmount: number | null = null;
  if (quoteDiscount !== null && quoteDiscount > 0) {
    discountAmount = roundToTwoDecimals(quoteDiscount);
  } else if (computedLineDiscount > 0) {
    discountAmount = roundToTwoDecimals(computedLineDiscount);
  } else if (quoteDiscountPct !== null) {
    const baseForDisc =
      quoteSubtotal !== null && quoteSubtotal > 0
        ? quoteSubtotal
        : computedGrossLineTotal > 0
        ? computedGrossLineTotal
        : null;
    if (baseForDisc !== null) {
      discountAmount = roundToTwoDecimals((baseForDisc * quoteDiscountPct) / 100);
    }
  }

  let basicAmount: number | null = null;
  if (quoteSubtotal !== null && quoteSubtotal > 0) {
    basicAmount = quoteSubtotal;
  } else if (computedGrossLineTotal > 0) {
    basicAmount = roundToTwoDecimals(computedGrossLineTotal);
  } else if (effectiveNetLineTotal > 0) {
    basicAmount =
      discountAmount !== null
        ? roundToTwoDecimals(effectiveNetLineTotal + discountAmount)
        : effectiveNetLineTotal;
  } else if (quoteTaxable !== null && quoteTaxable > 0) {
    basicAmount =
      discountAmount !== null
        ? roundToTwoDecimals(quoteTaxable + discountAmount)
        : quoteTaxable;
  } else if (quoteTotal !== null) {
    basicAmount = quoteTotal;
  } else if (quoteUnit !== null && quoteUnit > 0) {
    basicAmount = quoteUnit * (totalQty > 0 ? totalQty : 1);
  }

  const extQuote = quote as QuoteWithTaxFields;
  const explicitTax = parseOptionalFiniteNumber(extQuote.taxes ?? extQuote.taxAmount ?? extQuote.gstAmount);
  const taxRate = parseOptionalFiniteNumber(extQuote.taxRate ?? extQuote.gstPercent);
  const lineItemTaxSum = (quote.lineItemQuotes || []).reduce((acc, li) => {
    const liTax = parseOptionalFiniteNumber(li.taxAmount ?? li.gstAmount);
    return liTax !== null && liTax > 0 ? acc + liTax : acc;
  }, 0);

  const netTaxableBase =
    basicAmount !== null ? Math.max(0, basicAmount - (discountAmount ?? 0)) : null;

  let gstAmount: number | null = null;
  if (explicitTax !== null && explicitTax > 0) {
    gstAmount = explicitTax;
  } else if (taxRate !== null && taxRate > 0 && netTaxableBase !== null && netTaxableBase > 0) {
    gstAmount = roundToTwoDecimals((netTaxableBase * taxRate) / 100);
  } else if (lineItemTaxSum > 0) {
    gstAmount = lineItemTaxSum;
  }

  const deliveryCharges = Math.max(0, parseOptionalFiniteNumber(quote.deliveryCharges) || 0);
  let totalAmount: number | null = null;
  if (netTaxableBase !== null) {
    if (
      quoteTotal !== null &&
      gstAmount !== null &&
      (quoteTaxable !== null || quoteSubtotal !== null) &&
      Math.abs(quoteTotal - (netTaxableBase + gstAmount)) <= 2
    ) {
      totalAmount = quoteTotal + deliveryCharges;
    } else {
      totalAmount = roundToTwoDecimals(netTaxableBase + (gstAmount ?? 0) + deliveryCharges);
    }
  }

  return {
    basicAmount,
    discountAmount,
    gstAmount,
    totalAmount,
    deliveryCharges,
  };
}

/**
 * Ranks supplier quotes using the shared partition & ranking helper:
 * - Full quotes first: L1, L2, L3, ... sorted ascending by totalAmount.
 * - Partial quotes after/below: sorted descending by quotedLineItemCount (7/8 -> 3/8 -> 1/8),
 *   tie-break ascending by totalAmount, labeled "Not Ranked" (NO L4/L5/L6).
 */
export function rankComparisonQuotes(
  rfq: RFQItem | null | undefined,
  quotes: QuoteComparison[]
): Map<string, BidComparisonVendorRank> {
  const { fullQuotes, gstPendingQuotes, partialQuotes } = partitionAndRankQuotes(rfq, quotes);
  const rankMap = new Map<string, BidComparisonVendorRank>();

  fullQuotes.forEach((entry) => {
    const originalIdx = (quotes || []).indexOf(entry.quote);
    const key = entry.quote.vendorId || `idx-${originalIdx}`;
    const rank = entry.rank as number;
    const badgeText = rank === 1 ? QM.rankL1Badge : `L${rank}`;
    rankMap.set(key, {
      rank,
      label: `L${rank}`,
      badgeText,
      comparableTotal: entry.totals.totalAmount,
      isPartialQuote: false,
      hasMissingGst: false,
      quotedLineItemCount: entry.completeness.quotedLineItemCount,
      totalLineItemCount: entry.completeness.totalLineItemCount,
      warningLabel: null,
    });
  });

  gstPendingQuotes.forEach((entry) => {
    const originalIdx = (quotes || []).indexOf(entry.quote);
    const key = entry.quote.vendorId || `idx-${originalIdx}`;
    rankMap.set(key, {
      rank: null,
      label: GST_PENDING_RANK_LABEL,
      badgeText: GST_PENDING_BADGE_TEXT,
      comparableTotal: entry.totals.totalAmount,
      isPartialQuote: false,
      hasMissingGst: true,
      quotedLineItemCount: entry.completeness.quotedLineItemCount,
      totalLineItemCount: entry.completeness.totalLineItemCount,
      warningLabel: GST_PENDING_RANK_LABEL,
    });
  });

  partialQuotes.forEach((entry) => {
    const originalIdx = (quotes || []).indexOf(entry.quote);
    const key = entry.quote.vendorId || `idx-${originalIdx}`;
    rankMap.set(key, {
      rank: null,
      label: NOT_RANKED_LABEL,
      badgeText: NOT_RANKED_LABEL,
      comparableTotal: entry.totals.totalAmount,
      isPartialQuote: true,
      hasMissingGst: Boolean(entry.hasMissingGst),
      quotedLineItemCount: entry.completeness.quotedLineItemCount,
      totalLineItemCount: entry.completeness.totalLineItemCount,
      warningLabel: entry.completeness.warningLabel,
    });
  });

  return rankMap;
}

export { NOT_RANKED_LABEL, UNQUOTED_DISPLAY_TOKEN, partitionAndRankQuotes };

/** Resolves formatted warranty text for both the UI table and Excel export. */
export function formatWarrantyLabel(warrantyYears: unknown, emptyFallback: string = QM.warrantyNotSpecified): string {
  const num = parseOptionalFiniteNumber(warrantyYears);
  if (num !== null && num > 0) {
    return formatString(QM.warrantyYearsFormat, { count: num });
  }
  if (num === 0) return QM.warrantyNone;
  return emptyFallback;
}

function estimateWrappedRowHeight(cellText: string, colWidthChars: number = DESCRIPTION_COL_CHAR_WIDTH): number {
  const lines = String(cellText || '').split(/\r?\n/);
  let totalVisualLines = 0;
  lines.forEach((line) => {
    totalVisualLines += Math.max(1, Math.ceil(line.length / colWidthChars));
  });
  return Math.max(20, totalVisualLines * 15 + 6);
}

/**
 * Builds a styled 2D bid comparison worksheet matching the Full Quotes Excel layout:
 * - Header Row 1: S.No, Item / Vendor Description, Qty, UOM, merged vendor names (colSpan=8) with L1/L2/L3/L4+ header fill
 * - Header Row 2: Rate (₹), Discount (%), GST %, Warranty, Lead Time, Amount (₹), Initial Quoted Price (₹), Final Negotiated Price (₹)
 * - Line item rows: Full untruncated Item Description & multi-line Spec, with wrapText and auto-calculated row heights
 * - Bottom summary & commercial rows (NO Best Price row, NO blank rows):
 *   Basic Amount, Discount Amount, GST Amount, Total Amount, Payment Terms, Submitted, Remarks
 * - Continuous medium vertical borders separating each 8-column vendor block from Row 1 to the last row.
 */
export function buildBidComparisonWorksheet(
  rfq: RFQItem,
  quotes: QuoteComparison[],
  options?: { includeWarrantyAndLeadTime?: boolean }
): XLSX.WorkSheet {
  const partitioned = partitionAndRankQuotes(rfq, quotes || []);
  const safeQuotes = partitioned.orderedQuotes.map((entry) => entry.quote);
  const lineItems = getRfqLineItems(rfq);
  const rankMap = rankComparisonQuotes(rfq, safeQuotes);
  const includeWarrantyAndLeadTime = options?.includeWarrantyAndLeadTime !== false;
  const perVendorCols = includeWarrantyAndLeadTime ? VENDOR_BLOCK_COL_COUNT : 6;
  const currencyCode = normalizeCurrencyCode(rfq?.currency);
  const currencyTag = getCurrencyHeaderTag(currencyCode, rfq?.currencyName);
  const colInitialUnitPrice = formatString(QM.colInitialUnitPrice, { tag: currencyTag });
  const colFinalUnitPrice = formatString(QM.colFinalUnitPrice, { tag: currencyTag });
  const colInitialTotalAmount = formatString(QM.colInitialTotalAmount, { tag: currencyTag });
  const colFinalTotalAmount = formatString(QM.colFinalTotalAmount, { tag: currencyTag });

  const headerRow1: (string | number)[] = [
    QM.colSno,
    QM.colItemDescription,
    QM.colQty,
    QM.colUom,
  ];
  const headerRow2: (string | number)[] = ['', '', '', ''];

  const merges: XLSX.Range[] = [
    { s: { r: 0, c: 0 }, e: { r: 1, c: 0 } },
    { s: { r: 0, c: 1 }, e: { r: 1, c: 1 } },
    { s: { r: 0, c: 2 }, e: { r: 1, c: 2 } },
    { s: { r: 0, c: 3 }, e: { r: 1, c: 3 } },
  ];

  safeQuotes.forEach((quote, qIdx) => {
    const startCol = 4 + qIdx * perVendorCols;
    const rankInfo = rankMap.get(quote.vendorId || `idx-${qIdx}`);
    const vendorName = quote.vendorName || EMPTY_CELL;
    const headerTitle =
      quote.vendorName && rankInfo
        ? rankInfo.isPartialQuote && rankInfo.warningLabel
          ? `${vendorName} (${NOT_RANKED_LABEL} — ${rankInfo.warningLabel})`
          : `${vendorName} (${rankInfo.badgeText})`
        : vendorName;
    headerRow1.push(headerTitle, ...new Array<string>(perVendorCols - 1).fill(''));
    if (includeWarrantyAndLeadTime) {
      headerRow2.push(
        colInitialUnitPrice,
        colFinalUnitPrice,
        QM.colDiscountPercent,
        QM.colGstPercent,
        QM.rowWarranty,
        QM.colLeadTime,
        colInitialTotalAmount,
        colFinalTotalAmount
      );
    } else {
      headerRow2.push(
        colInitialUnitPrice,
        colFinalUnitPrice,
        QM.colDiscountPercent,
        QM.colGstPercent,
        colInitialTotalAmount,
        colFinalTotalAmount
      );
    }
    merges.push({
      s: { r: 0, c: startCol },
      e: { r: 0, c: startCol + perVendorCols - 1 },
    });
  });

  const resolvedPricingsByItem = lineItems.map((item) =>
    safeQuotes.map((quote) => resolveLineItemPricing(quote, item, lineItems.length))
  );
  const vendorTotals: number[] = new Array(safeQuotes.length).fill(0);
  resolvedPricingsByItem.forEach((rowPricings) => {
    rowPricings.forEach((pricing, qIdx) => {
      if (typeof pricing.amount === 'number') {
        vendorTotals[qIdx] += pricing.amount;
      }
    });
  });
  const quoteSummaries = safeQuotes.map((quote, qIdx) =>
    computeQuoteSummary(rfq, quote, vendorTotals[qIdx])
  );

  const aoa: (string | number)[][] = [headerRow1, headerRow2];

  lineItems.forEach((item, itemIdx) => {
    const sNo = itemIdx + 1;
    const itemTitle = item.itemName || '';
    const subtitle = getDistinctItemSubtitle(item);
    const fullItemCell = subtitle ? `${itemTitle}\n${QM.specPrefix} ${subtitle}` : itemTitle;
    const quantity = typeof item.quantity === 'number' ? item.quantity : Number(item.quantity);
    const hasQuantity = Number.isFinite(quantity);
    const uom = item.unit || BID_COMPARISON_DEFAULT_UOM;

    const row: (string | number)[] = [sNo, fullItemCell, hasQuantity ? quantity : '', uom];

    safeQuotes.forEach((quote, qIdx) => {
      const rankInfo = rankMap.get(quote.vendorId || `idx-${qIdx}`);
      const isPartialCol = Boolean(rankInfo?.isPartialQuote);
      const pricing = resolvedPricingsByItem[itemIdx][qIdx];
      const hasPricedItem = hasPositiveLinePricing(pricing);
      const discountPercent = resolveLineItemDiscountPercent(quote, pricing, quoteSummaries[qIdx]);
      const gstPercent = resolveLineItemGstPercent(quote, pricing, quoteSummaries[qIdx]);
      const warrantyLabel = resolveLineItemWarrantyLabel(quote, pricing, isPartialCol ? UNQUOTED_DISPLAY_TOKEN : '');
      const leadTimeLabel = resolveLineItemLeadTimeLabel(quote, pricing, isPartialCol ? UNQUOTED_DISPLAY_TOKEN : '');
      const initialUnitPrice = resolveLineItemInitialUnitPrice(quote, pricing);
      const finalUnitPrice = resolveLineItemFinalUnitPrice(quote, pricing);
      const initialQuotedPrice = resolveLineItemInitialQuotedPrice(quote, pricing);
      const finalNegotiatedPrice = resolveLineItemFinalNegotiatedPrice(quote, pricing);
      const unquotedCell = isPartialCol ? UNQUOTED_DISPLAY_TOKEN : '';

      row.push(
        initialUnitPrice !== null ? initialUnitPrice : unquotedCell,
        finalUnitPrice !== null ? finalUnitPrice : (hasPricedItem ? QM.naValue : unquotedCell),
        hasPricedItem ? formatDiscountPercentLabel(discountPercent, UNQUOTED_DISPLAY_TOKEN) : unquotedCell,
        hasPricedItem ? formatGstPercentLabel(gstPercent, NOT_MENTIONED_TOKEN) : unquotedCell
      );
      if (includeWarrantyAndLeadTime) {
        row.push(warrantyLabel, leadTimeLabel);
      }
      row.push(
        initialQuotedPrice !== null ? initialQuotedPrice : unquotedCell,
        finalNegotiatedPrice !== null ? finalNegotiatedPrice : (hasPricedItem ? QM.naValue : unquotedCell)
      );
    });

    aoa.push(row);
  });

  const rightAlignedRowIndices = new Set<number>();
  const addMergedVendorRow = (label: string, getValue: (q: QuoteComparison, qIdx: number) => string | number, alignRight = false) => {
    const row: (string | number)[] = ['', label, '', ''];
    const rowIdx = aoa.length;
    if (alignRight) rightAlignedRowIndices.add(rowIdx);
    safeQuotes.forEach((quote, qIdx) => {
      const startCol = 4 + qIdx * perVendorCols;
      row.push(getValue(quote, qIdx), ...new Array<string>(perVendorCols - 1).fill(''));
      merges.push({
        s: { r: rowIdx, c: startCol },
        e: { r: rowIdx, c: startCol + perVendorCols - 1 },
      });
    });
    aoa.push(row);
  };

  addMergedVendorRow(
    QM.rowBasicAmount,
    (_q, qIdx) => (quoteSummaries[qIdx].basicAmount !== null ? formatCurrency(quoteSummaries[qIdx].basicAmount as number, currencyCode) : ''),
    true
  );
  addMergedVendorRow(
    QM.rowDiscountAmount,
    (_q, qIdx) => {
      const d = quoteSummaries[qIdx].discountAmount;
      return d !== null && d > 0 ? formatCurrency(d, currencyCode) : '';
    },
    true
  );
  addMergedVendorRow(
    QM.rowGstAmount,
    (_q, qIdx) => (quoteSummaries[qIdx].gstAmount !== null ? formatCurrency(quoteSummaries[qIdx].gstAmount as number, currencyCode) : ''),
    true
  );
  addMergedVendorRow(
    QM.rowTotalAmount,
    (q, qIdx) => {
      const total = quoteSummaries[qIdx].totalAmount;
      if (total === null) return '';
      const formatted = formatCurrency(total, currencyCode);
      const rInfo = rankMap.get(q.vendorId || `idx-${qIdx}`);
      return rInfo?.hasMissingGst ? `${formatted} (Excl. GST — ${NOT_MENTIONED_TOKEN})` : formatted;
    },
    true
  );
  if (!includeWarrantyAndLeadTime) {
    addMergedVendorRow(QM.rfqLevelWarrantySummaryLabel, (q) => resolveQuoteWarrantyLabel(q, EMPTY_CELL));
    addMergedVendorRow(QM.rfqLevelLeadTimeSummaryLabel, (q) => resolveQuoteLeadTimeLabel(q, EMPTY_CELL));
  }

  addMergedVendorRow(QM.rowPaymentTerms, (q) => q.paymentTerms || EMPTY_CELL);
  addMergedVendorRow(QM.rowSubmitted, (q) => formatIndianSlashDate(q.submittedAt) || EMPTY_CELL);
  addMergedVendorRow(QM.rowRemarks, (q) => q.remarks || EMPTY_CELL);

  if (partitioned.gstPendingQuotes.length > 0 || safeQuotes.some((q, idx) => Boolean(rankMap.get(q.vendorId || `idx-${idx}`)?.hasMissingGst))) {
    aoa.push(['', NM_LEGEND_TEXT, '', '']);
  }

  const worksheet = XLSX.utils.aoa_to_sheet(aoa);
  worksheet['!merges'] = merges;

  const cols: { wch: number }[] = [
    { wch: 8 },
    { wch: 52 },
    { wch: 10 },
    { wch: 10 },
  ];
  safeQuotes.forEach((quote) => {
    const nameLen = (quote.vendorName || '').length;
    cols.push({ wch: Math.max(18, Math.floor(nameLen / 3)) });
    cols.push({ wch: 18 });
    cols.push({ wch: 13 });
    cols.push({ wch: 10 });
    if (includeWarrantyAndLeadTime) {
      cols.push({ wch: 14 });
      cols.push({ wch: 14 });
    }
    cols.push({ wch: 22 });
    cols.push({ wch: 22 });
  });
  worksheet['!cols'] = cols;

  const ensureCell = (r: number, c: number): (XLSX.CellObject & { s?: Record<string, unknown> }) | null => {
    const ref = XLSX.utils.encode_cell?.({ r, c });
    if (!ref) return null;
    if (!worksheet[ref]) {
      worksheet[ref] = { t: 's', v: String(aoa[r]?.[c] ?? '') };
    }
    return worksheet[ref] as XLSX.CellObject & { s?: Record<string, unknown> };
  };

  // Apply Row 1 L1/L2/L3/L4+ header fills (top-row-only) and Row 2 header alignment
  safeQuotes.forEach((quote, qIdx) => {
    const startCol = 4 + qIdx * perVendorCols;
    const rankInfo = rankMap.get(quote.vendorId || `idx-${qIdx}`);
    const rank = rankInfo?.rank ?? 0;
    const fillRgb = RANK_HEADER_FILL_RGB[rank] || RANK_DEFAULT_FILL_RGB;

    for (let offset = 0; offset < perVendorCols; offset++) {
      const topCell = ensureCell(0, startCol + offset);
      if (topCell) {
        topCell.s = {
          ...(topCell.s || {}),
          fill: { patternType: 'solid', fgColor: { rgb: fillRgb } },
          font: { bold: true, color: { rgb: '0F172A' } },
          alignment: { horizontal: 'center', vertical: 'center' },
        };
      }
      const subCell = ensureCell(1, startCol + offset);
      if (subCell) {
        subCell.s = {
          ...(subCell.s || {}),
          font: { bold: true, color: { rgb: '0F172A' } },
          alignment: { wrapText: true, horizontal: 'center', vertical: 'center' },
        };
      }
    }
  });

  // Apply continuous medium vertical divider borders separating every vendor block
  const lastVendorEndCol = safeQuotes.length > 0 ? 4 + safeQuotes.length * perVendorCols - 1 : -1;
  for (let rIdx = 0; rIdx < aoa.length; rIdx++) {
    safeQuotes.forEach((_, qIdx) => {
      const startCol = 4 + qIdx * perVendorCols;
      const leftCell = ensureCell(rIdx, startCol);
      if (leftCell) {
        const prevBorder = (leftCell.s?.border as Record<string, unknown> | undefined) || {};
        leftCell.s = {
          ...(leftCell.s || {}),
          border: { ...prevBorder, left: VENDOR_DIVIDER_BORDER },
          ...(rightAlignedRowIndices.has(rIdx)
            ? {
                alignment: { horizontal: 'right', vertical: 'center' },
                font: { bold: true, color: { rgb: '0F172A' } },
              }
            : {}),
        };
      }
    });
    if (lastVendorEndCol >= 4) {
      const rightCell = ensureCell(rIdx, lastVendorEndCol);
      if (rightCell) {
        const prevBorder = (rightCell.s?.border as Record<string, unknown> | undefined) || {};
        rightCell.s = {
          ...(rightCell.s || {}),
          border: { ...prevBorder, right: VENDOR_DIVIDER_BORDER },
        };
      }
    }
  }

  const rowHeights: { hpt: number }[] = aoa.map((row, rIdx) => {
    if (rIdx === 0) return { hpt: 24 };
    if (rIdx === 1) return { hpt: 30 };
    const descCellRef = XLSX.utils.encode_cell?.({ r: rIdx, c: 1 });
    if (descCellRef && worksheet[descCellRef]) {
      const cell = worksheet[descCellRef] as XLSX.CellObject & { s?: Record<string, unknown> };
      cell.s = {
        ...(cell.s || {}),
        alignment: { wrapText: true, vertical: 'top' },
      };
    }
    return { hpt: estimateWrappedRowHeight(String(row[1] ?? '')) };
  });
  worksheet['!rows'] = rowHeights;

  return worksheet;
}

function downloadComparisonWorkbook(
  rfq: RFQItem,
  quotes: QuoteComparison[],
  filePrefix: string,
  options?: { includeWarrantyAndLeadTime?: boolean }
): void {
  const worksheet = buildBidComparisonWorksheet(rfq, quotes, options);
  const sheetName = 'Sheet1';
  const workbook: XLSX.WorkBook = { Sheets: { [sheetName]: worksheet }, SheetNames: [sheetName] };
  const buffer = XLSXStyle.write(workbook, { bookType: 'xlsx', type: 'array' });
  const blob = new Blob([buffer], { type: 'application/octet-stream' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `${filePrefix}_${rfq?.rfqNumber || 'RFQ'}.xlsx`;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

/**
 * Builds and downloads a line-item-by-vendor bid comparison workbook
 * matching the Bid Comparison Matrix spreadsheet layout.
 */
export function downloadBidComparisonExcel(rfq: RFQItem, quotes: QuoteComparison[]): void {
  downloadComparisonWorkbook(rfq, quotes, 'Bid_Comparison');
}

/**
 * Single-sheet full quotes Excel export with complete untruncated specs,
 * all 6 vendor columns, and summary rows without Best Price or blank rows.
 */
export function downloadFullQuotesExcel(
  rfq: RFQItem,
  quotes: QuoteComparison[],
  includeWarrantyAndLeadTime: boolean = true
): void {
  downloadComparisonWorkbook(
    rfq,
    quotes || [],
    includeWarrantyAndLeadTime ? 'Full_Quotes' : 'Full_Quotes_RFQLevel',
    { includeWarrantyAndLeadTime }
  );
}

/**
 * Downloads a single vendor's quotation in Excel format.
 *
 * When the quote has no line-item prices, each RFQ line is listed with blank price cells.
 * The quote total is shown only in the summary row. It is not copied onto every line.
 */
export function downloadSingleVendorQuoteExcel(rfq: RFQItem, quote: QuoteComparison): void {
  const currencyCode = normalizeCurrencyCode(rfq?.currency || quote?.currency);
  const currencyTag = getCurrencyHeaderTag(currencyCode, rfq?.currencyName || quote?.currencyName);
  const unitPriceHeader = formatString(UI_STRINGS.vendorQuotationPage.colRate, { tag: currencyTag });
  const totalPriceHeader = formatString(UI_STRINGS.vendorQuotationPage.colAmount, { tag: currencyTag });
  const lineItemQuotes = Array.isArray(quote.lineItemQuotes) ? quote.lineItemQuotes : [];
  const rows: Record<string, string | number>[] = lineItemQuotes.length > 0
    ? lineItemQuotes.map((item, idx) => ({
        'S.No': idx + 1,
        'Item ID': item.lineItemId || '',
        'Item Name': item.itemName,
        'Quantity': item.quantity,
        'Unit': item.unit || '',
        [unitPriceHeader]: item.unitPrice ?? '',
        [totalPriceHeader]: item.totalPrice ?? '',
        'Lead Time (Days)': (item as { leadTimeDays?: number }).leadTimeDays ?? '',
        'Warranty (Years)': (item as { warrantyYears?: number }).warrantyYears ?? '',
      }))
    : (rfq.extractedEntities || []).map((entity, idx) => ({
        'S.No': idx + 1,
        'Item ID': entity.id || '',
        'Item Name': entity.itemName,
        'Quantity': entity.quantity,
        'Unit': entity.unit || '',
        [unitPriceHeader]: '',
        [totalPriceHeader]: '',
        'Lead Time (Days)': '',
        'Warranty (Years)': '',
      }));

  rows.push({
    'S.No': '',
    'Item ID': '',
    'Item Name': 'TOTAL BID AMOUNT',
    'Quantity': '',
    'Unit': '',
    [unitPriceHeader]: '',
    [totalPriceHeader]: quote.totalPrice,
    'Lead Time (Days)': quote.leadTimeDays || '',
    'Warranty (Years)': quote.warrantyYears || '',
  });

  const vendorSafeName = quote.vendorName.replace(/[^a-zA-Z0-9_-]/g, '_');
  downloadWorkbook(
    'Quotation',
    rows,
    [
      'S.No',
      'Item ID',
      'Item Name',
      'Quantity',
      'Unit',
      unitPriceHeader,
      totalPriceHeader,
      'Lead Time (Days)',
      'Warranty (Years)',
    ],
    `Quote_${vendorSafeName}_${rfq.rfqNumber}.xlsx`
  );
}

/**
 * Builds and downloads the vendor's own line-item quotation as it currently
 * stands in the bid form.
 * - Default (7 columns): Item, Quantity, UOM, Rate (<CODE>), Discount (%), GST (%), Amount (<CODE>)
 * - Item-wise mode (9 columns): adds Warranty (Years) and Lead Time (Days) before Amount (<CODE>)
 */
export function downloadVendorQuotationExcel(
  rfqNumber: string,
  lineItems: LineItemBid[],
  rates: Record<string, string>,
  discounts: Record<string, string> = {},
  gstRates: Record<string, string> = {},
  warranties: Record<string, string> = {},
  leadTimes: Record<string, string> = {},
  includeWarrantyAndLeadTime: boolean = false,
  currency: CurrencyCode | string = DEFAULT_CURRENCY,
  currencyName?: string,
  overallLeadTime?: string | number,
  overallWarranty?: string | number
): void {
  const currencyCode = normalizeCurrencyCode(currency);
  const currencyTag = getCurrencyHeaderTag(currencyCode, currencyName);
  const rateHeader = formatString(UI_STRINGS.vendorQuotationPage.colRate, { tag: currencyTag });
  const amountHeader = formatString(UI_STRINGS.vendorQuotationPage.colAmount, { tag: currencyTag });
  const rows = lineItems.map((item) => {
    const rate = Number(rates[item.id]) || 0;
    const disc = parseOptionalFiniteNumber(discounts[item.id]);
    const gst = parseOptionalFiniteNumber(gstRates[item.id]);
    const warranty = parseOptionalFiniteNumber(warranties[item.id]);
    const leadTime = parseOptionalFiniteNumber(leadTimes[item.id]);

    let amount: number | '' = '';
    if (rate > 0) {
      const baseAmt = rate * item.quantity;
      const discAmt = baseAmt * ((disc ?? 0) / 100);
      const taxableAmt = baseAmt - discAmt;
      const gstAmt = taxableAmt * ((gst ?? 0) / 100);
      amount = roundToTwoDecimals(taxableAmt + gstAmt);
    }

    const baseRow: Record<string, string | number> = {
      Item: item.description,
      Quantity: item.quantity,
      UOM: item.unit || '',
      [rateHeader]: rate > 0 ? rate : '',
      'Discount (%)': disc !== null && disc >= 0 ? disc : '',
      'GST (%)': gst !== null && gst >= 0 ? gst : '',
    };

    if (includeWarrantyAndLeadTime) {
      baseRow['Warranty (Years)'] = warranty !== null && warranty >= 0 ? warranty : '';
      baseRow['Lead Time (Days)'] = leadTime !== null && leadTime >= 0 ? leadTime : '';
    }

    baseRow[amountHeader] = amount;
    return baseRow;
  });

  const headers = includeWarrantyAndLeadTime
    ? [
        'Item',
        'Quantity',
        'UOM',
        rateHeader,
        'Discount (%)',
        'GST (%)',
        'Warranty (Years)',
        'Lead Time (Days)',
        amountHeader,
      ]
    : ['Item', 'Quantity', 'UOM', rateHeader, 'Discount (%)', 'GST (%)', amountHeader];

  if (!includeWarrantyAndLeadTime) {
    rows.push({
      Item: 'Overall Lead Time (Days)',
      Quantity: overallLeadTime !== undefined && overallLeadTime !== null && String(overallLeadTime).trim() !== '' ? String(overallLeadTime).trim() : '',
      UOM: '',
      [rateHeader]: '',
      'Discount (%)': '',
      'GST (%)': '',
      [amountHeader]: '',
    });
    rows.push({
      Item: 'Overall Warranty (Years)',
      Quantity: overallWarranty !== undefined && overallWarranty !== null && String(overallWarranty).trim() !== '' ? String(overallWarranty).trim() : '',
      UOM: '',
      [rateHeader]: '',
      'Discount (%)': '',
      'GST (%)': '',
      [amountHeader]: '',
    });
  }

  downloadWorkbook('Quotation', rows, headers, `Quotation_${rfqNumber}.xlsx`);
}
