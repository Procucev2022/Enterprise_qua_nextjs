/**
 * Shared vendor-side buyer visibility helper.
 *
 * Mirrors the backend 50-hour post-submission visibility window
 * (`VENDOR_BUYER_VISIBILITY_WINDOW_MS` in `backend/src/config/constants.js`)
 * and matches both portal-submitted quotes (`vendorEmail` / `vendorId`) and
 * email-submitted quotes (`submittedByEmail` / `vendorId`).
 */

export const VENDOR_BUYER_VISIBILITY_WINDOW_MS = 50 * 60 * 60 * 1000;

export interface VendorQuoteLike {
  vendorId?: string | null;
  vendorEmail?: string | null;
  submittedByEmail?: string | null;
  vendorName?: string | null;
  submittedAt?: string | null;
  createdAt?: string | null;
  timestamp?: string | null;
  isDraft?: boolean | null;
  status?: string | null;
  source?: string | null;
  submissionMethod?: string | null;
  awarded?: boolean | null;
}

export interface VendorViewerIdentity {
  vendorId?: string | null;
  vendorIds?: Array<string | null | undefined>;
  email?: string | null;
  names?: Array<string | null | undefined>;
}

export interface BuyerVisibilityInput {
  buyerDetailsHidden?: boolean | null;
  quotes?: VendorQuoteLike[] | null;
  isDirectBuyer?: boolean;
  sourcingMode?: string | null;
  isAwarded?: boolean;
  isSubmittedOverride?: boolean;
  submittedAtOverride?: string | null;
  nowMs?: number;
}

export const PROTECTED_BUYER_LABEL = 'Protected';

export function isBlindSourcingMode(sourcingMode?: string | null): boolean {
  const mode = normalize(sourcingMode);
  return (
    mode === 'mode_2' ||
    mode === 'v2' ||
    mode === 'version_2' ||
    mode === 'mode_3' ||
    mode === 'v3' ||
    mode === 'version_3'
  );
}

/**
 * Shared check determining whether a viewing vendor has been formally awarded the RFQ.
 */
export function isRfqAwardedToVendor({
  awardedVendorId,
  awardedVendor,
  quotes,
  vendorId,
  email,
  vendorName,
}: {
  awardedVendorId?: string | null;
  awardedVendor?: string | null;
  quotes?: VendorQuoteLike[] | null;
  vendorId?: string | null;
  email?: string | null;
  vendorName?: string | null;
}): boolean {
  const normAwardId = normalize(awardedVendorId);
  const normAwardName = normalize(awardedVendor);
  const normVendorId = normalize(vendorId);
  const normEmail = normalize(email);
  const normName = normalize(vendorName);
  if (
    normAwardId &&
    ((normVendorId && normAwardId === normVendorId) || (normEmail && normAwardId === normEmail))
  ) {
    return true;
  }
  if (normAwardName && normName && normAwardName === normName) {
    return true;
  }
  return Array.isArray(quotes) && quotes.some((q) => Boolean(q?.awarded));
}

export interface BuyerVisibilityResult {
  isSubmittedQuote: boolean;
  firstSubmittedAtMs: number;
  hasElapsed50h: boolean;
  isWithin50h: boolean;
  isBuyerHidden: boolean;
  canViewBuyerDetails: boolean;
}

function normalize(value: string | null | undefined): string {
  return String(value || '').trim().toLowerCase();
}

export function isNonDraftSubmittedQuote(quote: VendorQuoteLike | null | undefined): boolean {
  if (!quote) return false;
  if (quote.isDraft) return false;
  return normalize(quote.status) !== 'draft';
}

export function isVendorQuoteMatch(
  quote: VendorQuoteLike | null | undefined,
  viewer: VendorViewerIdentity
): boolean {
  if (!quote) return false;

  const sessionEmail = normalize(viewer.email);
  const qEmail = normalize(quote.vendorEmail);
  const qSubmittedByEmail = normalize(quote.submittedByEmail);
  if (sessionEmail && (qEmail === sessionEmail || qSubmittedByEmail === sessionEmail)) {
    return true;
  }

  const candidateIds = [viewer.vendorId, ...(viewer.vendorIds || [])]
    .map(normalize)
    .filter(Boolean);
  const qVendorId = normalize(quote.vendorId);
  if (qVendorId && candidateIds.includes(qVendorId)) {
    return true;
  }

  const candidateNames = (viewer.names || []).map(normalize).filter(Boolean);
  const qName = normalize(quote.vendorName);
  if (qName && candidateNames.includes(qName)) {
    return true;
  }

  return false;
}

export function parseVendorTimestampMs(value: string | number | null | undefined): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  const trimmed = String(value).trim();
  if (!trimmed) return 0;
  // Treat bare SQLite/D1 UTC timestamps ("YYYY-MM-DD HH:mm:ss" or "YYYY-MM-DDTHH:mm:ss"
  // with optional fractional seconds and no timezone suffix) explicitly as UTC.
  const bareUtcMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s+UTC)?$/i);
  if (bareUtcMatch) {
    const utcMs = Date.parse(`${bareUtcMatch[1]}T${bareUtcMatch[2]}Z`);
    if (Number.isFinite(utcMs) && utcMs > 0) return utcMs;
  }
  const direct = Date.parse(trimmed);
  if (Number.isFinite(direct) && direct > 0) return direct;
  const normalized = Date.parse(trimmed.replace(' ', 'T').replace(/\s+UTC$/i, 'Z'));
  return Number.isFinite(normalized) && normalized > 0 ? normalized : 0;
}

export function resolveVendorBuyerVisibility({
  buyerDetailsHidden,
  quotes,
  isDirectBuyer = false,
  isAwarded = false,
  isSubmittedOverride = false,
  submittedAtOverride = null,
  nowMs = Date.now(),
}: BuyerVisibilityInput): BuyerVisibilityResult {
  const submittedQuotes = (Array.isArray(quotes) ? quotes : []).filter(isNonDraftSubmittedQuote);

  const submissionTimes = submittedQuotes
    .map((quote) => {
      const ts = quote.submittedAt || quote.createdAt || quote.timestamp;
      return ts ? parseVendorTimestampMs(ts) : 0;
    })
    .filter((t) => Number.isFinite(t) && t > 0);

  if (submissionTimes.length === 0 && submittedAtOverride) {
    const overrideTs = parseVendorTimestampMs(submittedAtOverride);
    if (Number.isFinite(overrideTs) && overrideTs > 0) {
      submissionTimes.push(overrideTs);
    }
  }

  const isSubmittedQuote = submittedQuotes.length > 0 || Boolean(isSubmittedOverride);
  const firstSubmittedAtMs = submissionTimes.length > 0 ? Math.min(...submissionTimes) : 0;
  const hasElapsed50h = Boolean(
    isSubmittedQuote &&
      firstSubmittedAtMs > 0 &&
      nowMs >= firstSubmittedAtMs + VENDOR_BUYER_VISIBILITY_WINDOW_MS
  );
  const isWithin50h = Boolean(isSubmittedQuote && !hasElapsed50h);

  let canViewBuyerDetails: boolean;
  if (buyerDetailsHidden === true) {
    canViewBuyerDetails = false;
  } else if (isAwarded) {
    canViewBuyerDetails = true;
  } else if (isDirectBuyer) {
    canViewBuyerDetails = true;
  } else if (isSubmittedQuote && !hasElapsed50h) {
    canViewBuyerDetails = true;
  } else if (buyerDetailsHidden === false && !hasElapsed50h) {
    canViewBuyerDetails = true;
  } else {
    canViewBuyerDetails = false;
  }

  return {
    isSubmittedQuote,
    firstSubmittedAtMs,
    hasElapsed50h,
    isWithin50h,
    isBuyerHidden: !canViewBuyerDetails,
    canViewBuyerDetails,
  };
}
