/**
 * Zero-dependency OOXML (.xlsx) Bid Comparison Excel generator for Cloudflare Workers & Node.js.
 * Produces two separate buyer comparison workbooks per RFQ formatted in the RFQ's currency:
 *   1. Item-Wise Comparison (`*_ItemWise_Comparison.xlsx`): includes per-item Warranty & Lead Time columns.
 *   2. RFQ-Level Comparison (`*_RFQLevel_Comparison.xlsx`): omits per-item Warranty & Lead Time columns and
 *      displays overall RFQ Warranty & Lead Time per vendor in the summary section.
 */

const zlib = require('zlib');
const {
  UNQUOTED_DISPLAY_TOKEN,
  NOT_MENTIONED_TOKEN,
  NM_LEGEND_TEXT,
  NOT_RANKED_LABEL,
  GST_PENDING_RANK_LABEL,
  findQuoteLineItemForRfqItem,
  isLineItemQuoted,
  partitionAndRankQuotes,
} = require('./partialQuoteHelper');
const {
  DEFAULT_CURRENCY,
  normalizeCurrencyCode,
  getCurrencyConfig,
  getCurrencySymbol,
  getCurrencyHeaderTag,
  formatCurrencyValue,
} = require('../config/constants');

function round2(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function finiteNumberOrNull(val) {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return null;
  const num = Number(val);
  return Number.isFinite(num) ? num : null;
}

function hasQuoteResubmitted(quote) {
  if (!quote || typeof quote !== 'object') return false;
  if (typeof quote.hasResubmitted === 'boolean') return quote.hasResubmitted;
  if (Number.isFinite(Number(quote.submissionCount))) {
    return Number(quote.submissionCount) >= 2;
  }
  const qInitUnit = finiteNumberOrNull(quote.initialUnitPrice);
  const qFinalUnit = finiteNumberOrNull(quote.finalUnitPrice);
  if (qInitUnit !== null && qFinalUnit !== null && round2(qInitUnit) !== round2(qFinalUnit)) {
    return true;
  }
  const qInitTotal = finiteNumberOrNull(quote.initialQuotedPrice);
  const qFinalTotal = finiteNumberOrNull(quote.finalNegotiatedPrice);
  if (qInitTotal !== null && qFinalTotal !== null && round2(qInitTotal) !== round2(qFinalTotal)) {
    return true;
  }
  if (Array.isArray(quote.lineItemQuotes)) {
    return quote.lineItemQuotes.some((li) => {
      if (!li || typeof li !== 'object') return false;
      const liInitUnit = finiteNumberOrNull(li.initialUnitPrice);
      const liFinalUnit = finiteNumberOrNull(li.finalUnitPrice);
      if (liInitUnit !== null && liFinalUnit !== null && round2(liInitUnit) !== round2(liFinalUnit)) {
        return true;
      }
      const liInitTotal = finiteNumberOrNull(li.initialQuotedPrice);
      const liFinalTotal = finiteNumberOrNull(li.finalNegotiatedPrice);
      return liInitTotal !== null && liFinalTotal !== null && round2(liInitTotal) !== round2(liFinalTotal);
    });
  }
  return false;
}

function resolveLineItemFinancials(quote, li, rfqQty) {
  if (!li || !isLineItemQuoted(li)) {
    return {
      rate: null,
      qty: finiteNumberOrNull(rfqQty ?? li?.quantity) ?? 1,
      discPct: null,
      gstPct: null,
      gross: 0,
      discountAmt: 0,
      gstAmt: 0,
      activeTotal: 0,
      isQuoted: false,
    };
  }
  const rate = finiteNumberOrNull(li?.unitPrice ?? li?.unitRate) ?? 0;
  const qty = finiteNumberOrNull(rfqQty ?? li?.quantity) ?? 1;
  const safeQty = qty > 0 ? qty : 1;
  const gross = rate * safeQty;
  const discPct = finiteNumberOrNull(li?.discountPercent ?? li?.discount) ?? 0;
  const discountAmt = gross * (discPct / 100);
  const taxable = gross - discountAmt;
  const hasExplicitGstPct =
    li?.gstPercent != null || li?.taxRate != null || li?.gstRate != null || li?.taxPercent != null;
  const gstPct =
    finiteNumberOrNull(li?.gstPercent ?? li?.taxRate ?? li?.gstRate ?? li?.taxPercent) ??
    0;
  const gstAmt = taxable * (gstPct / 100);
  const activeTotal = finiteNumberOrNull(li?.totalPrice ?? li?.amount) ?? round2(taxable + gstAmt);
  return {
    rate: round2(rate),
    qty: safeQty,
    discPct: li?.discountPercent != null ? round2(discPct) : null,
    gstPct: hasExplicitGstPct ? round2(gstPct) : null,
    gross: round2(gross),
    discountAmt: round2(discountAmt),
    gstAmt: round2(gstAmt),
    activeTotal: round2(activeTotal),
    isQuoted: true,
  };
}

function matchQuoteLineItem(quote, rfqItem, idx, rfqItemsCount, allRfqItems = null) {
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  if (lines.length === 0) return null;
  // Strict match: lineItemId first, then unique normalized itemName. NEVER positional fallback lines[idx].
  const matched = findQuoteLineItemForRfqItem(quote, rfqItem, allRfqItems);
  if (matched) return matched;
  if (rfqItemsCount === 1 && lines.length === 1) return lines[0];
  return null;
}

function resolveLineItemPricing(quote, li, rfqQty, rfqItemsCount) {
  const fin = resolveLineItemFinancials(quote, li, rfqQty);
  const resubmitted = hasQuoteResubmitted(quote);
  const singleLineQuote = rfqItemsCount <= 1;

  const initialUnitPrice =
    finiteNumberOrNull(li?.initialUnitPrice) ??
    (singleLineQuote ? finiteNumberOrNull(quote?.initialUnitPrice) : null) ??
    fin.rate;

  const finalUnitPrice = resubmitted
    ? (finiteNumberOrNull(li?.finalUnitPrice) ??
      (singleLineQuote ? finiteNumberOrNull(quote?.finalUnitPrice) : null) ??
      fin.rate)
    : null;

  const initialTotalAmount =
    finiteNumberOrNull(li?.initialQuotedPrice) ??
    (singleLineQuote ? finiteNumberOrNull(quote?.initialQuotedPrice) : null) ??
    fin.activeTotal;

  const finalTotalAmount = resubmitted
    ? (finiteNumberOrNull(li?.finalNegotiatedPrice) ??
      (singleLineQuote ? finiteNumberOrNull(quote?.finalNegotiatedPrice) : null) ??
      fin.activeTotal)
    : null;

  return {
    ...fin,
    resubmitted,
    initialUnitPrice: round2(initialUnitPrice),
    finalUnitPrice: finalUnitPrice !== null ? round2(finalUnitPrice) : null,
    initialTotalAmount: round2(initialTotalAmount),
    finalTotalAmount: finalTotalAmount !== null ? round2(finalTotalAmount) : null,
  };
}

function formatWarrantyText(source, fallbackQuote = null) {
  const raw = source?.warranty ?? fallbackQuote?.warranty;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  const yrs = finiteNumberOrNull(source?.warrantyYears ?? fallbackQuote?.warrantyYears);
  if (yrs !== null && yrs > 0) return `${yrs} Year(s)`;
  const months = finiteNumberOrNull(source?.warrantyMonths ?? fallbackQuote?.warrantyMonths);
  if (months !== null && months > 0) return `${months} Month(s)`;
  return '—';
}

function formatLeadTimeText(source, fallbackQuote = null) {
  const days = finiteNumberOrNull(source?.leadTimeDays ?? source?.leadTime ?? fallbackQuote?.leadTimeDays);
  if (days !== null && days > 0) return `${days} Days`;
  if (typeof source?.leadTime === 'string' && source.leadTime.trim()) return source.leadTime.trim();
  if (typeof fallbackQuote?.leadTime === 'string' && fallbackQuote.leadTime.trim()) return fallbackQuote.leadTime.trim();
  return '—';
}

function resolveOverallVendorWarranty(quote) {
  const headerStr = formatWarrantyText(quote);
  if (headerStr !== '—') return headerStr;
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  const values = [];
  for (const li of lines) {
    const label = formatWarrantyText(li);
    if (label !== '—' && !values.includes(label)) values.push(label);
  }
  return values.length > 0 ? values.join(', ') : '—';
}

function resolveOverallVendorLeadTime(quote) {
  const headerStr = formatLeadTimeText(quote);
  if (headerStr !== '—') return headerStr;
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  const numericDays = lines
    .map((li) => finiteNumberOrNull(li?.leadTimeDays ?? li?.leadTime))
    .filter((d) => d !== null && d > 0);
  if (numericDays.length > 0) {
    const minDays = Math.min(...numericDays);
    const maxDays = Math.max(...numericDays);
    return minDays === maxDays ? `${maxDays} Days` : `${minDays}–${maxDays} Days`;
  }
  return '—';
}

function normalizeRfqItemsForMatrix(rfq, quotes) {
  const rawEntities = Array.isArray(rfq?.extractedEntities) && rfq.extractedEntities.length > 0
    ? rfq.extractedEntities
    : (Array.isArray(rfq?.lineItems) ? rfq.lineItems : []);
  if (rawEntities.length > 0) {
    return rawEntities.map((item, idx) => ({
      id: item?.id || `item-${idx + 1}`,
      sNo: idx + 1,
      itemName: item?.itemName || item?.description || rfq?.title || `Item ${idx + 1}`,
      specs: item?.technicalSpecs || item?.specifications || item?.specification || '',
      quantity: finiteNumberOrNull(item?.quantity) ?? 1,
      unit: item?.unit || item?.uom || 'Nos',
    }));
  }
  const firstLines = Array.isArray(quotes?.[0]?.lineItemQuotes) ? quotes[0].lineItemQuotes : [];
  if (firstLines.length > 0) {
    return firstLines.map((li, idx) => ({
      id: li?.lineItemId || `item-${idx + 1}`,
      sNo: idx + 1,
      itemName: li?.itemName || rfq?.title || `Item ${idx + 1}`,
      specs: li?.specs || '',
      quantity: finiteNumberOrNull(li?.quantity) ?? 1,
      unit: li?.uom || 'Nos',
    }));
  }
  return [
    {
      id: 'item-1',
      sNo: 1,
      itemName: rfq?.title || 'RFQ Line Item',
      specs: '',
      quantity: 1,
      unit: 'Nos',
    },
  ];
}

function buildRankedQuotes(quotes, rfqItems) {
  const { orderedQuotes } = partitionAndRankQuotes({ extractedEntities: rfqItems }, quotes);
  return orderedQuotes.map((entry) => ({
    quote: entry.quote,
    totals: entry.totals,
    completeness: entry.completeness,
    hasMissingGst: Boolean(entry.hasMissingGst),
    rank: entry.rank,
    rankLabel: entry.completeness.isPartialQuote
      ? `${NOT_RANKED_LABEL} — ${entry.completeness.warningLabel}`
      : entry.hasMissingGst
      ? GST_PENDING_RANK_LABEL
      : (entry.rank === 1 ? 'L1 - Best Price' : `L${entry.rank}`),
  }));
}

function buildComparisonWorksheetRows(rfq, quotes, options = {}) {
  const includeItemWiseWarrantyLeadTime = options.includeItemWiseWarrantyLeadTime !== false;
  const currencyCode = normalizeCurrencyCode(rfq?.currency || DEFAULT_CURRENCY);
  const currencySymbol = getCurrencySymbol(currencyCode);
  const currencyTag = getCurrencyHeaderTag(currencyCode, rfq?.currencyName);
  const rfqItems = normalizeRfqItemsForMatrix(rfq, quotes);
  const rankedVendors = buildRankedQuotes(quotes, rfqItems);

  const perVendorCols = includeItemWiseWarrantyLeadTime ? 8 : 6;
  const colHeaders = includeItemWiseWarrantyLeadTime
    ? [
        `Initial Unit Price (${currencyTag})`,
        `Final Unit Price (${currencyTag})`,
        'Discount (%)',
        'GST %',
        'Warranty',
        'Lead Time',
        `Initial Total Amount (${currencyTag})`,
        `Final Total Amount (${currencyTag})`,
      ]
    : [
        `Initial Unit Price (${currencyTag})`,
        `Final Unit Price (${currencyTag})`,
        'Discount (%)',
        'GST %',
        `Initial Total Amount (${currencyTag})`,
        `Final Total Amount (${currencyTag})`,
      ];

  const merges = [
    { sr: 0, sc: 0, er: 1, ec: 0 },
    { sr: 0, sc: 1, er: 1, ec: 1 },
    { sr: 0, sc: 2, er: 1, ec: 2 },
    { sr: 0, sc: 3, er: 1, ec: 3 },
  ];

  // Style indices defined in STYLES_XML:
  // 0: default, 1: base header, 2: subheader gray, 3: L1 green, 4: L2 blue, 5: L3 purple, 6: L4+ gray
  // 7: cell text left wrap, 8: cell center, 9: cell number currency right, 10: NA cell center,
  // 11: summary label bold left, 12: summary total bold green right, 13: summary total label bold green
  const rankStyleFor = (rank) => {
    if (rank === 1) return 3;
    if (rank === 2) return 4;
    if (rank === 3) return 5;
    return 6;
  };

  const rows = [];
  const headerRow1 = [
    { value: 'S.No', style: 1 },
    { value: 'Item / Vendor Description', style: 1 },
    { value: 'Qty', style: 1 },
    { value: 'UOM', style: 1 },
  ];
  const headerRow2 = [
    { value: '', style: 1 },
    { value: '', style: 1 },
    { value: '', style: 1 },
    { value: '', style: 1 },
  ];

  rankedVendors.forEach((rv, vIdx) => {
    const startCol = 4 + vIdx * perVendorCols;
    const endCol = startCol + perVendorCols - 1;
    merges.push({ sr: 0, sc: startCol, er: 0, ec: endCol });
    const vStyle = rankStyleFor(rv.rank);
    const blindMask = options.maskVendorNames === true;
    const vName = blindMask
      ? (rv.quote.maskedVendorName || `Procucev Verified Vendor #${vIdx + 1}`)
      : (rv.quote.vendorName || `Vendor ${vIdx + 1}`);
    headerRow1.push({ value: `${vName} (${rv.rankLabel})`, style: vStyle });
    for (let c = 1; c < perVendorCols; c += 1) {
      headerRow1.push({ value: '', style: vStyle });
    }
    colHeaders.forEach((lbl) => {
      headerRow2.push({ value: lbl, style: 2 });
    });
  });

  rows.push(headerRow1, headerRow2);

  // Item rows
  rfqItems.forEach((item, idx) => {
    const desc = item.specs ? `${item.itemName}\nSpec: ${item.specs}` : item.itemName;
    const rowCells = [
      { value: item.sNo, type: 'n', style: 8 },
      { value: desc, style: 7 },
      { value: item.quantity, type: 'n', style: 8 },
      { value: item.unit, style: 8 },
    ];

    rankedVendors.forEach((rv) => {
      const li = matchQuoteLineItem(rv.quote, item, idx, rfqItems.length, rfqItems);
      if (!li || !isLineItemQuoted(li)) {
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        if (includeItemWiseWarrantyLeadTime) {
          rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
          rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        }
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
        return;
      }
      const pricing = resolveLineItemPricing(rv.quote, li, item.quantity, rfqItems.length);

      rowCells.push({ value: pricing.initialUnitPrice, type: 'n', style: 9 });
      if (pricing.finalUnitPrice !== null) {
        rowCells.push({ value: pricing.finalUnitPrice, type: 'n', style: 9 });
      } else {
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
      }
      rowCells.push({ value: pricing.discPct !== null && pricing.discPct > 0 ? `${pricing.discPct}%` : UNQUOTED_DISPLAY_TOKEN, style: 8 });
      rowCells.push({
        value: pricing.gstPct != null && Number.isFinite(Number(pricing.gstPct)) ? `${pricing.gstPct}%` : NOT_MENTIONED_TOKEN,
        style: 8,
      });

      if (includeItemWiseWarrantyLeadTime) {
        rowCells.push({ value: formatWarrantyText(li, rv.quote), style: 8 });
        rowCells.push({ value: formatLeadTimeText(li, rv.quote), style: 8 });
      }

      rowCells.push({ value: pricing.initialTotalAmount, type: 'n', style: 9 });
      if (pricing.finalTotalAmount !== null) {
        rowCells.push({ value: pricing.finalTotalAmount, type: 'n', style: 9 });
      } else {
        rowCells.push({ value: UNQUOTED_DISPLAY_TOKEN, style: 10 });
      }
    });

    rows.push(rowCells);
  });

  const pushMergedSummaryRow = (label, valueResolver, styleIdx = 7, labelStyleIdx = 11) => {
    const rowIdx = rows.length;
    const rowCells = [
      { value: '', style: labelStyleIdx },
      { value: label, style: labelStyleIdx },
      { value: '', style: labelStyleIdx },
      { value: '', style: labelStyleIdx },
    ];
    rankedVendors.forEach((rv, vIdx) => {
      const startCol = 4 + vIdx * perVendorCols;
      const endCol = startCol + perVendorCols - 1;
      merges.push({ sr: rowIdx, sc: startCol, er: rowIdx, ec: endCol });
      const cellSpec = valueResolver(rv);
      rowCells.push({ ...cellSpec, style: cellSpec.style ?? styleIdx });
      for (let c = 1; c < perVendorCols; c += 1) {
        rowCells.push({ value: '', style: cellSpec.style ?? styleIdx });
      }
    });
    rows.push(rowCells);
  };

  pushMergedSummaryRow('Basic Amount', (rv) => ({
    value: formatCurrencyValue(rv.totals.basicAmount, currencyCode),
    style: 9,
  }));
  pushMergedSummaryRow('Discount Amount', (rv) => ({
    value: rv.totals.discountAmount > 0 ? `-${formatCurrencyValue(rv.totals.discountAmount, currencyCode)}` : '—',
    style: 9,
  }));
  pushMergedSummaryRow('GST Amount', (rv) => ({
    value: rv.totals.gstAmount > 0 ? formatCurrencyValue(rv.totals.gstAmount, currencyCode) : '—',
    style: 9,
  }));
  pushMergedSummaryRow(
    'Total Amount',
    (rv) => {
      const formatted = formatCurrencyValue(rv.totals.totalAmount, currencyCode);
      return {
        value: rv.hasMissingGst ? `${formatted} (Excl. GST — ${NOT_MENTIONED_TOKEN})` : formatted,
        style: 12,
      };
    },
    12,
    13
  );

  if (!includeItemWiseWarrantyLeadTime) {
    pushMergedSummaryRow('Overall Warranty', (rv) => ({
      value: resolveOverallVendorWarranty(rv.quote),
      style: 8,
    }));
    pushMergedSummaryRow('Overall Lead Time', (rv) => ({
      value: resolveOverallVendorLeadTime(rv.quote),
      style: 8,
    }));
  }

  pushMergedSummaryRow('Payment Terms', (rv) => ({
    value: rv.quote.paymentTerms || '—',
    style: 8,
  }));
  pushMergedSummaryRow('Submitted', (rv) => ({
    value: rv.quote.submittedAt
      ? (() => {
          const dt = new Date(rv.quote.submittedAt);
          if (Number.isNaN(dt.getTime())) return String(rv.quote.submittedAt).slice(0, 10);
          return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(dt);
        })()
      : '—',
    style: 8,
  }));
  pushMergedSummaryRow('Remarks', (rv) => ({
    value: rv.quote.remarks || '—',
    style: 7,
  }));

  if (rankedVendors.some((rv) => rv.hasMissingGst)) {
    rows.push([
      { value: '', style: 7 },
      { value: NM_LEGEND_TEXT, style: 7 },
      { value: '', style: 7 },
      { value: '', style: 7 },
    ]);
  }

  const colWidths = [8, 42, 10, 10];
  rankedVendors.forEach(() => {
    if (includeItemWiseWarrantyLeadTime) {
      colWidths.push(20, 20, 13, 10, 15, 14, 22, 22);
    } else {
      colWidths.push(20, 20, 13, 10, 22, 22);
    }
  });

  return {
    currencyCode,
    currencySymbol,
    currencyTag,
    rows,
    merges,
    colWidths,
    rankedVendorsCount: rankedVendors.length,
  };
}

function escapeXml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function colLetter(colIdx) {
  let n = colIdx + 1;
  let s = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    s = String.fromCharCode(65 + rem) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

function currencyExcelNumFmt(currencyCode) {
  const cfg = getCurrencyConfig(currencyCode);
  if (cfg.isCustom || cfg.code === 'AED') return `"${cfg.code} "#,##0.00`;
  return `"${cfg.symbol}"#,##0.00`;
}

function buildStylesXml(currencyCode) {
  const numFmt = escapeXml(currencyExcelNumFmt(currencyCode));
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <numFmts count="1">
    <numFmt numFmtId="164" formatCode="${numFmt}"/>
  </numFmts>
  <fonts count="4">
    <font><sz val="11"/><name val="Calibri"/><color rgb="FF1E293B"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF0F172A"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF065F46"/></font>
    <font><b/><sz val="11"/><name val="Calibri"/><color rgb="FF475569"/></font>
  </fonts>
  <fills count="8">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDCFCE7"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFDBEAFE"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEDE9FE"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF0FDF4"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border/>
    <border>
      <left style="thin"><color rgb="FFE2E8F0"/></left>
      <right style="thin"><color rgb="FFE2E8F0"/></right>
      <top style="thin"><color rgb="FFE2E8F0"/></top>
      <bottom style="thin"><color rgb="FFE2E8F0"/></bottom>
    </border>
  </borders>
  <cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>
  <cellXfs count="14">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="3" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="4" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="5" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="6" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="164" fontId="0" fillId="0" borderId="1" applyNumberFormat="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="3" fillId="6" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="center" vertical="center"/></xf>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
    <xf numFmtId="164" fontId="2" fillId="7" borderId="1" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="right" vertical="center"/></xf>
    <xf numFmtId="0" fontId="2" fillId="7" borderId="1" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center"/></xf>
  </cellXfs>
</styleSheet>`;
}

function buildWorksheetXml(model) {
  const colsXml = model.colWidths
    .map((w, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${w}" customWidth="1"/>`)
    .join('');

  const rowsXml = model.rows
    .map((row, rIdx) => {
      const cellsXml = row
        .map((cell, cIdx) => {
          const ref = `${colLetter(cIdx)}${rIdx + 1}`;
          const style = Number.isInteger(cell.style) ? cell.style : 0;
          if (cell.type === 'n' && Number.isFinite(Number(cell.value))) {
            return `<c r="${ref}" s="${style}"><v>${Number(cell.value)}</v></c>`;
          }
          const txt = escapeXml(cell.value);
          return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${txt}</t></is></c>`;
        })
        .join('');
      const ht = rIdx < 2 ? '28' : (row.some((c) => typeof c.value === 'string' && c.value.includes('\n')) ? '34' : '22');
      return `<row r="${rIdx + 1}" ht="${ht}" customHeight="1">${cellsXml}</row>`;
    })
    .join('');

  const mergesXml = model.merges.length > 0
    ? `<mergeCells count="${model.merges.length}">${model.merges
        .map((m) => `<mergeCell ref="${colLetter(m.sc)}${m.sr + 1}:${colLetter(m.ec)}${m.er + 1}"/>`)
        .join('')}</mergeCells>`
    : '';

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <cols>${colsXml}</cols>
  <sheetData>${rowsXml}</sheetData>
  ${mergesXml}
</worksheet>`;
}

// CRC-32 lookup table for ZIP serialization
const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function createZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data, 'utf8');
    const crc = crc32(dataBuf);
    const compressed = zlib.deflateRawSync(dataBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(dataBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(dataBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralDirSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function buildComparisonWorkbookBuffer(rfq, quotes, options = {}) {
  const model = buildComparisonWorksheetRows(rfq, quotes, options);
  const sheetTitle = options.includeItemWiseWarrantyLeadTime !== false
    ? 'Item-Wise Comparison'
    : 'RFQ-Level Comparison';

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(sheetTitle)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;

  return createZipBuffer([
    { name: '[Content_Types].xml', data: contentTypesXml },
    { name: '_rels/.rels', data: rootRelsXml },
    { name: 'xl/workbook.xml', data: workbookXml },
    { name: 'xl/_rels/workbook.xml.rels', data: workbookRelsXml },
    { name: 'xl/styles.xml', data: buildStylesXml(model.currencyCode) },
    { name: 'xl/worksheets/sheet1.xml', data: buildWorksheetXml(model) },
  ]);
}

const XLSX_CONTENT_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function buildComparisonExcelAttachments(rfq, quotes, options = {}) {
  const quoteList = Array.isArray(quotes) ? quotes.filter(Boolean) : [];
  if (quoteList.length === 0) return [];
  const rawNumber = String(rfq?.rfqNumber || rfq?.id || 'RFQ').trim();
  const safeBase = rawNumber.replace(/[^A-Za-z0-9._-]+/g, '_') || 'RFQ';

  const itemWiseBuffer = buildComparisonWorkbookBuffer(rfq, quoteList, {
    ...options,
    includeItemWiseWarrantyLeadTime: true,
  });
  const rfqLevelBuffer = buildComparisonWorkbookBuffer(rfq, quoteList, {
    ...options,
    includeItemWiseWarrantyLeadTime: false,
  });

  return [
    {
      filename: `${safeBase}_ItemWise_Comparison.xlsx`,
      content: itemWiseBuffer.toString('base64'),
      contentType: XLSX_CONTENT_TYPE,
    },
    {
      filename: `${safeBase}_RFQLevel_Comparison.xlsx`,
      content: rfqLevelBuffer.toString('base64'),
      contentType: XLSX_CONTENT_TYPE,
    },
  ];
}

module.exports = {
  XLSX_CONTENT_TYPE,
  hasQuoteResubmitted,
  resolveLineItemFinancials,
  resolveLineItemPricing,
  resolveOverallVendorWarranty,
  resolveOverallVendorLeadTime,
  matchQuoteLineItem,
  buildRankedQuotes,
  buildComparisonWorksheetRows,
  buildComparisonWorkbookBuffer,
  buildComparisonExcelAttachments,
  createZipBuffer,
  crc32,
};
