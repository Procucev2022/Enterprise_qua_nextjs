/**
 * Shared pure helper for partial line-item quotation parsing, normalization,
 * completeness tracking, ranking/partitioning, and email resubmission merging.
 *
 * Rules:
 * - "", null, undefined, whitespace, 0, "0", "0.0", "NA", "N/A" (case-insensitive)
 *   are treated as unquoted for unit price (and omitted/NA for optional terms).
 * - Negative numbers and invalid non-numeric strings are rejected.
 * - Line-item matching uses lineItemId first, then unique normalized itemName.
 *   Positional array index fallback is NEVER used.
 * - Overall L1/L2/L3 ranks apply STRICTLY to full quotes (X/X).
 * - Partial quotes are ordered after/below full quotes by quotedLineItemCount desc,
 *   tie-broken by totalAmount asc, and labeled "Not Ranked".
 */

const UNQUOTED_DISPLAY_TOKEN = 'NA';
const NOT_MENTIONED_TOKEN = 'NM';
const NOT_MENTIONED_LABEL = 'Not Mentioned';
const NM_LEGEND_TEXT = 'NM = Not Mentioned (GST missing)';
const NOT_RANKED_LABEL = 'Not Ranked';
const GST_PENDING_RANK_LABEL = 'Not Ranked — GST Pending (NM)';
const GST_PENDING_BADGE_TEXT = 'GST Pending (NM)';
const LOWEST_ITEM_RATE_LABEL = 'Lowest Item Rate';

const NA_TOKEN_REGEX = /^n\/?a$/i;
const NUMERIC_TOKEN_REGEX = /^-?\d+(?:\.\d+)?$/;

function round2(value) {
  return Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;
}

function normalizeItemName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function isNaToken(raw) {
  if (typeof raw !== 'string') return false;
  return NA_TOKEN_REGEX.test(raw.trim());
}

/**
 * Parses a unit price input/token.
 * Returns one of:
 *   { status: 'quoted', value: number }
 *   { status: 'unquoted', value: null, explicitNa: boolean }
 *   { status: 'invalid', value: null, error: string }
 */
function parseUnitPriceToken(raw) {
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
 * Parses an optional percentage field (Discount % or GST %), bounded 0-99.99, max 2 decimals.
 * Blank / NA returns { status: 'empty', value: null, explicitNa }.
 */
function parseOptionalPercentToken(raw, fieldLabel = 'Percentage') {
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
function parseOptionalNonNegativeToken(raw, fieldLabel = 'Value') {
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

/**
 * Returns the canonical list of RFQ line items from either extractedEntities or lineItems.
 */
function getCanonicalRfqLineItems(rfq) {
  if (!rfq || typeof rfq !== 'object') return [];
  if (Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 0) {
    return rfq.extractedEntities;
  }
  if (Array.isArray(rfq.lineItems) && rfq.lineItems.length > 0) {
    return rfq.lineItems;
  }
  return [];
}

/**
 * Builds a map of normalized itemName -> index ONLY for names that appear once.
 */
function buildUniqueNameIndex(items) {
  const counts = new Map();
  const indices = new Map();
  (items || []).forEach((item, idx) => {
    const key = normalizeItemName(item?.itemName || item?.description);
    if (!key) return;
    counts.set(key, (counts.get(key) || 0) + 1);
    indices.set(key, idx);
  });
  const unique = new Map();
  counts.forEach((count, key) => {
    if (count === 1) {
      unique.set(key, indices.get(key));
    }
  });
  return unique;
}

/**
 * Matches a candidate line-item quote to a canonical RFQ line item strictly by
 * lineItemId first, then unique normalized itemName. NEVER by positional index.
 */
function matchCanonicalRfqItem(candidate, rfqItems, uniqueNameMap = null) {
  if (!candidate || !Array.isArray(rfqItems) || rfqItems.length === 0) return null;
  const candidateId = candidate.lineItemId || candidate.id || null;
  if (candidateId) {
    const byId = rfqItems.find((item) => item && item.id && String(item.id) === String(candidateId));
    if (byId) return byId;
  }
  const nameKey = normalizeItemName(candidate.itemName || candidate.description);
  if (!nameKey) return null;
  const nameMap = uniqueNameMap || buildUniqueNameIndex(rfqItems);
  const idx = nameMap.get(nameKey);
  return idx !== undefined ? rfqItems[idx] : null;
}

/**
 * Matches a quote's lineItemQuotes entry for a given canonical RFQ line item
 * strictly by lineItemId first, then unique normalized itemName. NEVER by position.
 */
function findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems = null) {
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  if (lines.length === 0 || !rfqItem) return null;
  if (rfqItem.id) {
    const byId = lines.find((li) => li && li.lineItemId && String(li.lineItemId) === String(rfqItem.id));
    if (byId) return byId;
  }
  const targetName = normalizeItemName(rfqItem.itemName || rfqItem.description);
  if (!targetName) return null;
  if (Array.isArray(rfqItems) && rfqItems.length > 0) {
    const targetOccurrences = rfqItems.filter(
      (it) => normalizeItemName(it?.itemName || it?.description) === targetName
    ).length;
    if (targetOccurrences > 1) return null;
  }
  const matches = lines.filter((li) => normalizeItemName(li?.itemName || li?.description) === targetName);
  return matches.length === 1 ? matches[0] : null;
}

function isLineItemQuoted(lineItem) {
  if (!lineItem || typeof lineItem !== 'object') return false;
  if (lineItem.isQuoted === false) return false;
  const parsed = parseUnitPriceToken(lineItem.unitPrice ?? lineItem.unitRate);
  return parsed.status === 'quoted';
}

function buildUnquotedLineItem(rfqItem) {
  const qty = Number(rfqItem?.quantity);
  const resolvedLineItemId = rfqItem?.id || rfqItem?.lineItemId || null;
  return {
    ...(resolvedLineItemId ? { lineItemId: resolvedLineItemId } : {}),
    itemName: rfqItem?.itemName || rfqItem?.description || '',
    quantity: Number.isFinite(qty) && qty > 0 ? qty : 0,
    ...(rfqItem?.unit || rfqItem?.uom ? { uom: rfqItem.unit || rfqItem.uom } : {}),
    unitPrice: null,
    discountPercent: null,
    gstPercent: null,
    taxRate: null,
    discountAmount: null,
    taxableAmount: null,
    taxAmount: null,
    gstAmount: null,
    totalPrice: null,
    amount: null,
    leadTimeDays: null,
    warrantyYears: null,
    isQuoted: false,
  };
}

function computeQuotedLineMath(quantity, unitPrice, discountPercent = null, gstPercent = null) {
  const safeQty = Number.isFinite(Number(quantity)) && Number(quantity) > 0 ? Number(quantity) : 1;
  const safeRate = Number(unitPrice);
  const discNum = discountPercent !== null && discountPercent !== undefined && Number.isFinite(Number(discountPercent))
    ? Number(discountPercent)
    : 0;
  const gstNum = gstPercent !== null && gstPercent !== undefined && Number.isFinite(Number(gstPercent))
    ? Number(gstPercent)
    : 0;
  const lineBase = round2(safeQty * safeRate);
  const lineDiscount = round2(lineBase * (discNum / 100));
  const taxableBase = round2(lineBase - lineDiscount);
  const lineGst = round2(taxableBase * (gstNum / 100));
  const lineTotal = round2(taxableBase + lineGst);
  return {
    lineBase,
    lineDiscount,
    taxableBase,
    lineGst,
    lineTotal,
  };
}

function formatPartialWarningLabel(quotedCount, totalCount) {
  return `Did not submit all line items (${quotedCount}/${totalCount} quoted)`;
}

/**
 * Computes completeness metadata for a quote against its parent RFQ.
 */
function computeQuoteCompleteness(quote, rfq) {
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
    // Legacy quote with no lineItemQuotes array: treat as full only if single-item RFQ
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

/**
 * Computes comparable totals for a quote summing ONLY quoted line items.
 */
function computeComparableTotals(quote, rfq) {
  const rfqItems = getCanonicalRfqLineItems(rfq);
  if (rfqItems.length === 0) {
    const unit = parseUnitPriceToken(quote?.unitPrice);
    const total = Number(quote?.totalPrice ?? quote?.totalAmount);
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
      const rate = Number(matched.unitPrice ?? matched.unitRate);
      const qty = Number(rfqItem.quantity ?? matched.quantity) || 1;
      const disc = parseOptionalPercentToken(matched.discountPercent ?? matched.discount).value;
      const gst = parseOptionalPercentToken(matched.gstPercent ?? matched.taxRate ?? matched.gstRate).value;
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
    const explicitTotal = Number(quote?.totalPrice ?? quote?.totalAmount);
    totalAmount = Number.isFinite(explicitTotal) && explicitTotal > 0 ? explicitTotal : 0;
  }

  const rawDelivery = Number(quote?.deliveryCharges);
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
function hasMissingGstOnQuotedRows(quote, rfq) {
  if (!quote) return false;
  const rfqItems = getCanonicalRfqLineItems(rfq);
  const lines = Array.isArray(quote?.lineItemQuotes) ? quote.lineItemQuotes : [];
  const quoteHasGstPct = parseOptionalPercentToken(quote?.gstPercent ?? quote?.taxRate).status === 'value';
  const quoteHasTaxAmount =
    (quote?.gstAmount !== null && quote?.gstAmount !== undefined && Number.isFinite(Number(quote.gstAmount)) && Number(quote.gstAmount) > 0) ||
    (quote?.taxAmount !== null && quote?.taxAmount !== undefined && Number.isFinite(Number(quote.taxAmount)) && Number(quote.taxAmount) > 0) ||
    (quote?.taxes !== null && quote?.taxes !== undefined && Number.isFinite(Number(quote.taxes)) && Number(quote.taxes) > 0);

  if (rfqItems.length === 0) {
    const unit = parseUnitPriceToken(quote?.unitPrice);
    if (unit.status !== 'quoted') return false;
    return !quoteHasGstPct && !quoteHasTaxAmount;
  }

  for (const rfqItem of rfqItems) {
    const matched = findQuoteLineItemForRfqItem(quote, rfqItem, rfqItems);
    if (matched && isLineItemQuoted(matched)) {
      const explicitNull = matched.gstPercent === null && matched.taxRate == null && matched.gstRate == null && matched.taxPercent == null;
      const gstRaw = matched.gstPercent ?? matched.taxRate ?? matched.gstRate ?? matched.taxPercent;
      const lineHasGstPct = parseOptionalPercentToken(gstRaw).status === 'value';
      const lineTaxRaw = matched.gstAmount ?? matched.taxAmount ?? matched.tax;
      const lineHasTaxAmt = lineTaxRaw !== null && lineTaxRaw !== undefined && Number.isFinite(Number(lineTaxRaw)) && Number(lineTaxRaw) > 0;
      if (explicitNull && !lineHasTaxAmt) return true;
      // When multiple lineItemQuotes are present, require per-row GST so Item 1 / quote-level
      // aggregates never mask missing GST on Item 2+. Single-line quotes may carry quote-level taxes.
      if (!lineHasGstPct && !lineHasTaxAmt && (lines.length > 1 || (!quoteHasGstPct && !quoteHasTaxAmount))) {
        return true;
      }
    } else if (lines.length === 0) {
      const unit = parseUnitPriceToken(quote?.unitPrice);
      if (unit.status === 'quoted' && !quoteHasGstPct && !quoteHasTaxAmount) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Partitions and ranks quotes:
 * - Complete full quotes first: sorted ascending by totalAmount (tie-break leadTimeDays asc),
 *   graded L1, L2, L3, ...
 * - Full quotes with missing GST (NM) next: held OUT of L-ranking so omitted-GST quotes
 *   never undercut GST-inclusive vendors for L1; labeled "Not Ranked — GST Pending (NM)".
 * - Partial quotes after/below: sorted descending by quotedLineItemCount
 *   (7/8 -> 3/8 -> 1/8), tie-break ascending by totalAmount, labeled "Not Ranked".
 */
function partitionAndRankQuotes(rfq, quotes) {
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

  const fullEntries = enriched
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
      badgeText: idx === 0 ? 'L1' : `L${idx + 1}`,
    }));

  const gstPendingEntries = enriched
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

  const partialEntries = enriched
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
    fullQuotes: fullEntries,
    gstPendingQuotes: gstPendingEntries,
    partialQuotes: partialEntries,
    orderedQuotes: [...fullEntries, ...gstPendingEntries, ...partialEntries],
  };
}

/**
 * Merges incoming email lineItemQuotes into existing saved lineItemQuotes by
 * lineItemId (fallback unique normalized itemName).
 * - Preserves untouched previously quoted items.
 * - If an incoming item is explicitly marked NA / unquoted (isQuoted === false or unitPrice === null/0),
 *   clears that specific item back to unquoted (null, isQuoted: false).
 */
function mergeEmailLineItemQuotes(existingLines, incomingLines, rfqItems = []) {
  const canonical = Array.isArray(rfqItems) ? rfqItems.filter((it) => it && typeof it === 'object') : [];
  const uniqueNameMap = buildUniqueNameIndex(canonical);
  const existing = Array.isArray(existingLines) ? existingLines.filter((it) => it && typeof it === 'object') : [];
  const incoming = Array.isArray(incomingLines) ? incomingLines.filter((it) => it && typeof it === 'object') : [];

  const keyForItem = (item) => {
    if (!item || typeof item !== 'object') return null;
    const matchedCanonical = matchCanonicalRfqItem(item, canonical, uniqueNameMap);
    if (matchedCanonical?.id) return `id:${String(matchedCanonical.id)}`;
    if (item?.lineItemId) return `id:${String(item.lineItemId)}`;
    const norm = normalizeItemName(matchedCanonical?.itemName || matchedCanonical?.description || item?.itemName || item?.description);
    return norm ? `name:${norm}` : null;
  };

  const mergedByKey = new Map();
  const orderKeys = [];

  existing.forEach((line) => {
    if (!line || typeof line !== 'object') return;
    const key = keyForItem(line);
    if (!key) return;
    if (!mergedByKey.has(key)) orderKeys.push(key);
    mergedByKey.set(key, { ...line });
  });

  incoming.forEach((line) => {
    if (!line || typeof line !== 'object') return;
    const key = keyForItem(line);
    if (!key) return;
    const matchedCanonical = matchCanonicalRfqItem(line, canonical, uniqueNameMap);
    if (!mergedByKey.has(key)) orderKeys.push(key);
    if (line.isQuoted === false || parseUnitPriceToken(line.unitPrice ?? line.unitRate).status === 'unquoted') {
      mergedByKey.set(key, buildUnquotedLineItem(matchedCanonical || line));
    } else {
      mergedByKey.set(key, {
        ...(mergedByKey.get(key) || {}),
        ...line,
        ...(matchedCanonical?.id ? { lineItemId: matchedCanonical.id } : {}),
        isQuoted: true,
      });
    }
  });

  return orderKeys.map((key) => mergedByKey.get(key));
}

module.exports = {
  UNQUOTED_DISPLAY_TOKEN,
  NOT_MENTIONED_TOKEN,
  NOT_MENTIONED_LABEL,
  NM_LEGEND_TEXT,
  NOT_RANKED_LABEL,
  GST_PENDING_RANK_LABEL,
  GST_PENDING_BADGE_TEXT,
  LOWEST_ITEM_RATE_LABEL,
  hasMissingGstOnQuotedRows,
  round2,
  normalizeItemName,
  isNaToken,
  parseUnitPriceToken,
  parseOptionalPercentToken,
  parseOptionalNonNegativeToken,
  getCanonicalRfqLineItems,
  buildUniqueNameIndex,
  matchCanonicalRfqItem,
  findQuoteLineItemForRfqItem,
  isLineItemQuoted,
  buildUnquotedLineItem,
  computeQuotedLineMath,
  formatPartialWarningLabel,
  computeQuoteCompleteness,
  computeComparableTotals,
  partitionAndRankQuotes,
  mergeEmailLineItemQuotes,
};
