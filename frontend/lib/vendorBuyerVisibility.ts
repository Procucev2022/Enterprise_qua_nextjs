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
  isSubmittedOverride?: boolean;
  submittedAtOverride?: string | null;
  nowMs?: number;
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

export function resolveVendorBuyerVisibility({
  buyerDetailsHidden,
  quotes,
  isDirectBuyer = false,
  isSubmittedOverride = false,
  submittedAtOverride = null,
  nowMs = Date.now(),
}: BuyerVisibilityInput): BuyerVisibilityResult {
  const submittedQuotes = (Array.isArray(quotes) ? quotes : []).filter(isNonDraftSubmittedQuote);

  const submissionTimes = submittedQuotes
    .map((quote) => {
      const ts = quote.submittedAt || quote.createdAt || quote.timestamp;
      return ts ? new Date(ts).getTime() : 0;
    })
    .filter((t) => Number.isFinite(t) && t > 0);

  if (submissionTimes.length === 0 && submittedAtOverride) {
    const overrideTs = new Date(submittedAtOverride).getTime();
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
