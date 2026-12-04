import * as XLSX from 'xlsx';
import type {
  BidComparisonLineItemPricing,
  BidComparisonQuoteSummary,
  BidComparisonVendorRank,
  ExtractedEntity,
  LineItemBid,
  LineItemQuote,
  QuoteComparison,
  RFQItem,
} from './types';
import {
  BID_COMPARISON_DEFAULT_UOM,
  BID_COMPARISON_PLACEHOLDER_SPECS,
  formatIndianSlashDate,
} from './constants';
import { UI_STRINGS, formatString } from './uiStrings';

/** A quote that may carry extended tax fields from portal or email ingestion. */
type QuoteWithTaxFields = QuoteComparison & {
  taxRate?: number;
  gstPercent?: number;
  taxAmount?: number;
  gstAmount?: number;
};

/** A line item quote that may carry extended tax percentage/amount fields. */
type LineItemWithTaxFields = LineItemQuote & {
  tax?: number;
  gstRate?: number;
  taxPercent?: number;
};

/** Cell shown where the quote does not record a value. Never a substitute number or label. */
const EMPTY_CELL = UI_STRINGS.dataLoad.emptyCell;
const QM = UI_STRINGS.screens.quoteMatrix;

function parsePositiveFiniteNumber(value: unknown): number | null {
  const parsed = parseOptionalFiniteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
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
    const safeName = name.slice(0, 31);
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
 * Finds a vendor's priced line item matching an RFQ line item — by
 * lineItemId first, falling back to a case-insensitive itemName match.
 */
export function findVendorLineItemPrice(quote: QuoteComparison, rfqItem: ExtractedEntity): LineItemQuote | undefined {
  const items = quote.lineItemQuotes || [];
  const byId = rfqItem.id ? items.find((li) => li.lineItemId === rfqItem.id) : undefined;
  if (byId) return byId;
  const name = (rfqItem.itemName || '').trim().toLowerCase();
  if (!name) return undefined;
  return items.find((li) => (li.itemName || '').trim().toLowerCase() === name);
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

/**
 * Resolves a vendor's pre-tax unit rate and line amount for one RFQ line item.
 * Keeps UI grid cells and Excel export calculations strictly identical.
 */
export function resolveLineItemPricing(
  quote: QuoteComparison,
  item: ExtractedEntity,
  lineItemsCount: number
): BidComparisonLineItemPricing {
  const matched = findVendorLineItemPrice(quote, item);
  const rawQty = parseOptionalFiniteNumber(item.quantity);
  const qty = rawQty !== null && rawQty > 0 ? rawQty : 0;

  if (matched) {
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
 * Resolves the GST percentage (up to 2 decimal places) for one supplier's line item,
 * reusing existing line-item tax fields first and falling back to quote-level tax rate
 * or quote GST/Basic ratio when per-line GST is not specified individually.
 */
export function resolveLineItemGstPercent(
  quote: QuoteComparison,
  pricing: BidComparisonLineItemPricing,
  quoteSummary?: BidComparisonQuoteSummary
): number | null {
  const hasPositivePrice =
    (typeof pricing.rate === 'number' && pricing.rate > 0) ||
    (typeof pricing.amount === 'number' && pricing.amount > 0);
  if (!hasPositivePrice) {
    return null;
  }

  const matched = pricing.matched as LineItemWithTaxFields | undefined;
  if (matched) {
    const explicitLineRate = parsePositiveFiniteNumber(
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
  const explicitQuoteRate = parsePositiveFiniteNumber(
    extQuote.taxRate ?? extQuote.gstPercent ?? extQuote.gstRate ?? extQuote.taxPercent
  );
  if (explicitQuoteRate !== null) {
    return roundToTwoDecimals(explicitQuoteRate);
  }

  const lineItems = quote.lineItemQuotes || [];
  const hasAnyPerLineGst = lineItems.some((li) => {
    const extLi = li as LineItemWithTaxFields;
    return (
      parsePositiveFiniteNumber(extLi.taxRate ?? extLi.gstPercent ?? extLi.gstRate ?? extLi.taxPercent) !== null ||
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
    return roundToTwoDecimals((quoteSummary.gstAmount / quoteSummary.basicAmount) * 100);
  }

  return null;
}

/** Formats a GST percentage up to 2 decimal places without trailing zeros, or returns the empty fallback. */
export function formatGstPercentLabel(
  gstPercent: number | null | undefined,
  emptyFallback: string = EMPTY_CELL
): string {
  if (typeof gstPercent !== 'number' || !Number.isFinite(gstPercent) || gstPercent <= 0) {
    return emptyFallback;
  }
  return `${roundToTwoDecimals(gstPercent)}%`;
}

/**
 * Computes Basic Amount, GST Amount, and Total Amount for one supplier quote
 * without double-counting GST when `totalPrice` already includes tax.
 */
export function computeQuoteSummary(
  rfq: RFQItem | null | undefined,
  quote: QuoteComparison,
  precomputedLineTotal?: number
): BidComparisonQuoteSummary {
  const lineItems = getRfqLineItems(rfq);
  const computedLineTotal =
    typeof precomputedLineTotal === 'number'
      ? precomputedLineTotal
      : lineItems.reduce((sum, item) => {
          const { amount } = resolveLineItemPricing(quote, item, lineItems.length);
          return typeof amount === 'number' ? sum + amount : sum;
        }, 0);

  const totalQty =
    lineItems.reduce((acc, it) => acc + (parseOptionalFiniteNumber(it.quantity) || 0), 0) ||
    parseOptionalFiniteNumber((rfq as { quantity?: unknown } | null)?.quantity) ||
    parseOptionalFiniteNumber((rfq as { totalQuantity?: unknown } | null)?.totalQuantity) ||
    parseOptionalFiniteNumber(rfq?.aiSummary?.totalQuantity) ||
    0;

  const quoteTaxable = parseOptionalFiniteNumber(quote.taxableAmount);
  const quoteSubtotal = parseOptionalFiniteNumber(quote.subtotal);
  const quoteTotal = parseOptionalFiniteNumber(quote.totalPrice);
  const quoteUnit = parseOptionalFiniteNumber(quote.unitPrice);

  let basicAmount: number | null = null;
  if (computedLineTotal > 0) {
    basicAmount = computedLineTotal;
  } else if (quoteTaxable !== null && quoteTaxable > 0) {
    basicAmount = quoteTaxable;
  } else if (quoteSubtotal !== null && quoteSubtotal > 0) {
    basicAmount = quoteSubtotal;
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

  let gstAmount: number | null = null;
  if (explicitTax !== null && explicitTax > 0) {
    gstAmount = explicitTax;
  } else if (taxRate !== null && taxRate > 0 && basicAmount !== null && basicAmount > 0) {
    gstAmount = Math.round((basicAmount * taxRate) / 100);
  } else if (lineItemTaxSum > 0) {
    gstAmount = lineItemTaxSum;
  }

  const deliveryCharges = Math.max(0, parseOptionalFiniteNumber(quote.deliveryCharges) || 0);
  let totalAmount: number | null = null;
  if (basicAmount !== null) {
    if (
      quoteTotal !== null &&
      gstAmount !== null &&
      (quoteTaxable !== null || quoteSubtotal !== null) &&
      Math.abs(quoteTotal - (basicAmount + gstAmount)) <= 2
    ) {
      totalAmount = quoteTotal + deliveryCharges;
    } else {
      totalAmount = basicAmount + (gstAmount ?? 0) + deliveryCharges;
    }
  }

  return {
    basicAmount,
    gstAmount,
    totalAmount,
    deliveryCharges,
  };
}

/**
 * Ranks supplier quotes in ascending order of comparable total quotation amount
 * (L1 - Best Price, L2, L3, ...), breaking ties by shorter lead time.
 */
export function rankComparisonQuotes(
  rfq: RFQItem | null | undefined,
  quotes: QuoteComparison[]
): Map<string, BidComparisonVendorRank> {
  const entries = (quotes || []).map((quote, idx) => {
    const summary = computeQuoteSummary(rfq, quote);
    const comparableTotal = summary.totalAmount ?? parseOptionalFiniteNumber(quote.totalPrice) ?? 0;
    return {
      key: quote.vendorId || `idx-${idx}`,
      quote,
      comparableTotal,
      leadTime: parseOptionalFiniteNumber(quote.leadTimeDays) ?? 0,
    };
  });

  entries.sort((a, b) => {
    const diff = a.comparableTotal - b.comparableTotal;
    if (diff !== 0) return diff;
    return a.leadTime - b.leadTime;
  });

  const rankMap = new Map<string, BidComparisonVendorRank>();
  entries.forEach((entry, idx) => {
    const rank = idx + 1;
    const label = `L${rank}`;
    const badgeText = rank === 1 ? QM.rankL1Badge : label;
    rankMap.set(entry.key, {
      rank,
      label,
      badgeText,
      comparableTotal: entry.comparableTotal,
    });
  });

  return rankMap;
}

/** Resolves formatted warranty text for both the UI table and Excel export. */
export function formatWarrantyLabel(warrantyYears: unknown, emptyFallback: string = QM.warrantyNotSpecified): string {
  const num = parseOptionalFiniteNumber(warrantyYears);
  if (num !== null && num > 0) {
    return formatString(QM.warrantyYearsFormat, { count: num });
  }
  if (num === 0) return QM.warrantyNone;
  return emptyFallback;
}

/**
 * Builds a styled 2D bid comparison worksheet matching the unified Bid Comparison Matrix UI:
 * - Header Row 1: S.No, Item / Vendor Description, Qty, UOM, merged vendor names with rank badges
 * - Header Row 2: Rate (₹), GST %, Amount (₹) under each vendor
 * - Line item rows: S.No (1..N), Item Description & Specs, Qty, UOM, Rate, GST %, Amount per vendor
 * - Bottom summary & commercial rows (NO Best Price row, NO blank rows):
 *   Basic Amount, GST Amount, Total Amount, Warranty, Payment Terms, Submitted, Remarks.
 */
export function buildBidComparisonWorksheet(rfq: RFQItem, quotes: QuoteComparison[]): XLSX.WorkSheet {
  const safeQuotes = quotes || [];
  const lineItems = getRfqLineItems(rfq);
  const rankMap = rankComparisonQuotes(rfq, safeQuotes);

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
    const startCol = 4 + qIdx * 3;
    const rankInfo = rankMap.get(quote.vendorId || `idx-${qIdx}`);
    const vendorName = quote.vendorName || EMPTY_CELL;
    const headerTitle = quote.vendorName && rankInfo ? `${vendorName} (${rankInfo.badgeText})` : vendorName;
    headerRow1.push(headerTitle, '', '');
    headerRow2.push(QM.colRate, QM.colGstPercent, QM.colAmount);
    merges.push({
      s: { r: 0, c: startCol },
      e: { r: 0, c: startCol + 2 },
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
    const subtitle = getDistinctItemSubtitle(item);
    const itemName = subtitle ? `${item.itemName || ''} (${subtitle})` : item.itemName || '';
    const quantity = typeof item.quantity === 'number' ? item.quantity : Number(item.quantity);
    const hasQuantity = Number.isFinite(quantity);
    const uom = item.unit || BID_COMPARISON_DEFAULT_UOM;

    const row: (string | number)[] = [sNo, itemName, hasQuantity ? quantity : '', uom];

    safeQuotes.forEach((quote, qIdx) => {
      const pricing = resolvedPricingsByItem[itemIdx][qIdx];
      const gstPercent = resolveLineItemGstPercent(quote, pricing, quoteSummaries[qIdx]);
      row.push(
        pricing.rate !== null ? pricing.rate : '',
        formatGstPercentLabel(gstPercent, ''),
        pricing.amount !== null ? pricing.amount : ''
      );
    });

    aoa.push(row);
  });

  const basicRow: (string | number)[] = ['', QM.rowBasicAmount, '', ''];
  const gstRow: (string | number)[] = ['', QM.rowGstAmount, '', ''];
  const totalRow: (string | number)[] = ['', QM.rowTotalAmount, '', ''];

  safeQuotes.forEach((_, qIdx) => {
    const summary = quoteSummaries[qIdx];
    const basicVal = summary.basicAmount !== null ? summary.basicAmount : '';
    const gstVal = summary.gstAmount !== null ? summary.gstAmount : '';
    const totalVal = summary.basicAmount !== null && summary.gstAmount !== null ? summary.totalAmount ?? '' : '';
    basicRow.push('', '', basicVal);
    gstRow.push('', '', gstVal);
    totalRow.push('', '', totalVal);
  });
  aoa.push(basicRow, gstRow, totalRow);

  const addMergedInfoRow = (label: string, getValue: (q: QuoteComparison) => string | number) => {
    const row: (string | number)[] = ['', label, '', ''];
    const rowIdx = aoa.length;
    safeQuotes.forEach((quote, qIdx) => {
      const startCol = 4 + qIdx * 3;
      row.push(getValue(quote), '', '');
      merges.push({
        s: { r: rowIdx, c: startCol },
        e: { r: rowIdx, c: startCol + 2 },
      });
    });
    aoa.push(row);
  };

  addMergedInfoRow('Vendor Email', (q) => q.vendorEmail || EMPTY_CELL);
  addMergedInfoRow('Vendor Phone', (q) => q.vendorPhone || EMPTY_CELL);
  addMergedInfoRow(QM.rowWarranty, (q) => formatWarrantyLabel(q.warrantyYears, EMPTY_CELL));
  addMergedInfoRow(QM.rowPaymentTerms, (q) => q.paymentTerms || EMPTY_CELL);
  addMergedInfoRow(QM.rowSubmitted, (q) => formatIndianSlashDate(q.submittedAt) || EMPTY_CELL);
  addMergedInfoRow(QM.rowRemarks, (q) => q.remarks || EMPTY_CELL);

  const worksheet = XLSX.utils.aoa_to_sheet(aoa);
  worksheet['!merges'] = merges;

  const cols: { wch: number }[] = [
    { wch: 8 },
    { wch: 45 },
    { wch: 10 },
    { wch: 10 },
  ];
  safeQuotes.forEach((quote) => {
    const nameLen = (quote.vendorName || '').length;
    cols.push({ wch: Math.max(14, Math.floor(nameLen / 2)) });
    cols.push({ wch: 10 });
    cols.push({ wch: Math.max(16, Math.ceil(nameLen / 2)) });
  });
  worksheet['!cols'] = cols;

  return worksheet;
}

function downloadComparisonWorkbook(rfq: RFQItem, quotes: QuoteComparison[], filePrefix: string): void {
  const worksheet = buildBidComparisonWorksheet(rfq, quotes);
  const sheetName = 'Sheet1';
  const workbook: XLSX.WorkBook = { Sheets: { [sheetName]: worksheet }, SheetNames: [sheetName] };
  const buffer = XLSX.write(workbook, { bookType: 'xlsx', type: 'array' });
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
 * Single-sheet full quotes Excel export reusing the unified Bid Comparison Matrix structure
 * without Best Price or blank rows.
 */
export function downloadFullQuotesExcel(rfq: RFQItem, quotes: QuoteComparison[]): void {
  downloadComparisonWorkbook(rfq, quotes || [], 'Full_Quotes');
}

/**
 * Downloads a single vendor's quotation in Excel format.
 *
 * When the quote has no line-item prices, each RFQ line is listed with blank price cells.
 * The quote total is shown only in the summary row. It is not copied onto every line.
 */
export function downloadSingleVendorQuoteExcel(rfq: RFQItem, quote: QuoteComparison): void {
  const lineItemQuotes = Array.isArray(quote.lineItemQuotes) ? quote.lineItemQuotes : [];
  const rows: Record<string, string | number>[] = lineItemQuotes.length > 0
    ? lineItemQuotes.map((item, idx) => ({
        'S.No': idx + 1,
        'Item ID': item.lineItemId || '',
        'Item Name': item.itemName,
        'Quantity': item.quantity,
        'Unit': item.unit || '',
        'Unit Price (INR)': item.unitPrice ?? '',
        'Total Price (INR)': item.totalPrice ?? '',
        'Lead Time (Days)': (item as { leadTimeDays?: number }).leadTimeDays ?? '',
        'Warranty (Years)': (item as { warrantyYears?: number }).warrantyYears ?? '',
      }))
    : (rfq.extractedEntities || []).map((entity, idx) => ({
        'S.No': idx + 1,
        'Item ID': entity.id || '',
        'Item Name': entity.itemName,
        'Quantity': entity.quantity,
        'Unit': entity.unit || '',
        'Unit Price (INR)': '',
        'Total Price (INR)': '',
        'Lead Time (Days)': '',
        'Warranty (Years)': '',
      }));

  rows.push({
    'S.No': '',
    'Item ID': '',
    'Item Name': 'TOTAL BID AMOUNT',
    'Quantity': '',
    'Unit': '',
    'Unit Price (INR)': '',
    'Total Price (INR)': quote.totalPrice,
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
      'Unit Price (INR)',
      'Total Price (INR)',
      'Lead Time (Days)',
      'Warranty (Years)',
    ],
    `Quote_${vendorSafeName}_${rfq.rfqNumber}.xlsx`
  );
}

/**
 * Builds and downloads the vendor's own line-item quotation as it currently
 * stands in the bid form — Item / Qty / UOM / Rate / Amount.
 */
export function downloadVendorQuotationExcel(
  rfqNumber: string,
  lineItems: LineItemBid[],
  rates: Record<string, string>
): void {
  const rows = lineItems.map((item) => {
    const rate = Number(rates[item.id]) || 0;
    return {
      Item: item.description,
      Quantity: item.quantity,
      UOM: item.unit || '',
      'Rate (INR)': rate || '',
      'Amount (INR)': rate > 0 ? rate * item.quantity : '',
    };
  });

  downloadWorkbook(
    'Quotation',
    rows,
    ['Item', 'Quantity', 'UOM', 'Rate (INR)', 'Amount (INR)'],
    `Quotation_${rfqNumber}.xlsx`
  );
}
