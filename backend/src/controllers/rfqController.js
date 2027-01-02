const storeService = require('../services/storeService');
const crypto = require('crypto');
const { generateStandardRFQEmail } = require('../services/emailService');
// Called through the module namespace (like storeService below) so the ingestion
// pipeline stays substitutable in tests rather than being bound at import time.
const rfqIngestionService = require('../services/rfqIngestionService');
const geminiService = require('../services/geminiService');
const rfqAttachmentService = require('../services/rfqAttachmentService');
const quoteAttachmentService = require('../services/quoteAttachmentService');
const {
  getCanonicalRfqLineItems,
  matchCanonicalRfqItem,
  buildUniqueNameIndex,
  parseUnitPriceToken,
  parseOptionalPercentToken,
  parseOptionalNonNegativeToken,
  computeQuotedLineMath,
  computeQuoteCompleteness,
  buildUnquotedLineItem,
  round2: pqRound2,
} = require('../services/partialQuoteHelper');
const rfqSummaryService = require('../services/rfqSummaryService');
const { logger } = require('../services/loggerService');
const { getWaitUntil, isD1Overloaded } = require('../db/d1Bridge');
const pool = require('../db/pool');
const domainQueries = require('../db/domainQueries');
const buyerDashboardQueries = require('../db/buyerDashboardQueries');
const emailGatewayService = require('../services/emailGatewayService');
const emailIngestionService = require('../services/emailIngestionService');
const mailerService = require('../services/mailerService');
const rfqChaserScheduler = require('../services/rfqChaserScheduler');
const eventOutboxService = require('../services/eventOutboxService');
const vendorCategoryUpdateNotificationService = require('../services/vendorCategoryUpdateNotificationService');
const extractionStagingService = require('../services/extractionStagingService');
const {
  VALIDATION_SCHEMAS,
  validatePayload,
  EXTRACTION_REASON_MESSAGES,
  RFQ_ATTACHMENT_CONFIG,
  EMAIL_INGESTION_STATUS,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  RFQ_MODE_MAP,
  RFQ_DOWNLOAD_ERRORS,
  getEntitledRfqCreationModes,
  hasExplicitUnlimitedRfqAccess,
  resolveActivePaidBuyerPlan,
  normalizeSourcingMode,
  hasUnlimitedQuoteAccess,
  hasUnlimitedDownloadAccess,
  resolveBuyerSourcingMode,
  MAX_INVITE_VENDORS_PER_REQUEST,
  EVENT_OUTBOX_TYPES,
  VENDOR_FREE_CREDITS_LIMIT,
  RFQ_NOTIFICATION_MESSAGES,
  RFQ_INQUIRY_MESSAGES,
  RFQ_NOTIFICATION_ERROR_CODES,
  CHASER_OUTCOME_STATUS,
  EMAIL_GATEWAY_CONFIG,
  AUTH_MESSAGES,
  RFQ_CREATION_ERRORS,
  RFQ_CLOSURE_MESSAGES,
  EMAIL_REGEX,
  RFQ_AUTO_CLOSE_AFTER_MS,
  VENDOR_BUYER_VISIBILITY_WINDOW_MS,
  RFQ_QUOTES_SEALED_REASON,
  isRfqConcluded,
  parseRfqTimestampMs,
  resolveRfqBiddingWindowEndMs,
  resolveAttachmentContentType,
  isProcucevCorporateEmail,
  isMode3SourcingMode,
  normalizeMode3DispatchPolicy,
  MODE3_BLOCK_REASONS,
  MODE3_MIN_EVAL_SCORE,
  canAccessUnmaskedVendorContacts,
  MASKED_CONFIDENTIAL_VENDOR_PREFIX,
  VENDOR_RFQ_HIDDEN_FIELDS,
  VENDOR_RFQ_AWARD_FIELDS,
  normalizeCurrencyCode,
  normalizeCurrencyName,
  resolveCurrencyNameForCode,
} = require('../config/constants');
const { validateRFQLineItemsForCreate } = require('../config/validationSchemas');

// A number the vendor entered, or null when the field was left out. Zero is a real answer
// (for example, no warranty) and is kept. A missing value is never replaced by zero.
function optionalQuoteNumber(value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function trackBackgroundRfqEmail(sendEmail, failureMessage, rfqNumber) {
  const tracked = Promise.resolve()
    .then(sendEmail)
    .then((delivery) => {
      if (!delivery?.sent) {
        logger.error(failureMessage, {
          rfqNumber,
          error: {
            code: RFQ_NOTIFICATION_ERROR_CODES.EMAIL_DELIVERY_NOT_ACCEPTED,
            message: RFQ_NOTIFICATION_MESSAGES.BACKGROUND_EMAIL_PROVIDER_NOT_ACCEPTED,
            deliveryResultPresent: Boolean(delivery),
          },
        }, 'RFQ_CONTROLLER');
      }
      return delivery;
    })
    .catch((error) => {
      logger.error(failureMessage, { rfqNumber, error }, 'RFQ_CONTROLLER');
    });
  const waitUntil = getWaitUntil();
  if (waitUntil) {
    try {
      waitUntil(tracked);
    } catch (error) {
      logger.error('Could not register RFQ email delivery with the Worker lifecycle', {
        rfqNumber,
        error,
      }, 'RFQ_CONTROLLER');
    }
  }
  return tracked;
}

/**
 * Checks whether an ISO date string (YYYY-MM-DD...) represents a calendar date in the past.
 */
function isPastDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return false;
  const trimmed = dateStr.trim();
  if (!trimmed) return false;
  const dateOnly = trimmed.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateOnly)) return false;
  const todayIst = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  return dateOnly < todayIst;
}

/** Buyer-facing reason for each attachment rejection. */
const ATTACHMENT_ERRORS = {
  NO_CONTENT: 'That file appears to be empty. Choose a file with content and try again.',
  TOO_LARGE: `That file is larger than the ${Math.floor(
    RFQ_ATTACHMENT_CONFIG.MAX_BYTES / (1024 * 1024)
  )}MB limit. Attach a smaller file.`,
  UNSUPPORTED_TYPE:
    'That file type cannot be attached. Use a PDF, spreadsheet, Word document, text file or image.',
  WRITE_FAILED: 'The document could not be stored. Try again, and if it persists the storage volume may be full.',
};

async function resolveVendorForUser(user) {
  if (!user || !user.email) return null;
  if (user.role === 'vendor') {
    return (await storeService.ensureVendorProfileForUser(user)) || null;
  }
  let vendor = storeService.getVendorById(user.email, 'all');
  if (!vendor) {
    vendor = await storeService.getVendorByIdWithDBFallback(user.email, 'all');
  }
  return vendor || null;
}

/**
 * Which RFQs a caller may see.
 *
 * Buyers are scoped to their own buyerAccountId, resolved server-side from
 * the authenticated session — never trusted from the client. Vendors are
 * scoped to the RFQs their category profile covers (plus RFQs their buyer
 * added them to, or invited them onto) — the same `vendorCoversRFQ` rule the
 * opportunity feed relies on, so an enquiry only ever reaches a relevant
 * supplier. Category managers and admins see the full cross-buyer list
 * (quote-matrix.tsx's own CM route depends on this).
 */
async function resolveRfqReadScope(req) {
  if (req && req._resolvedRfqScope) return req._resolvedRfqScope;
  const role = req.user && req.user.role;
  if (role === 'buyer') {
    const requestedBuyerId = typeof req?.query?.buyerId === 'string' ? req.query.buyerId.trim() : '';
    const buyerScope = await buyerDashboardQueries.resolveBuyerScope(req.user, requestedBuyerId, {
      resolveBuyerAccount: (u) => storeService.ensureBuyerAccountForUser(u),
    });
    const account = buyerScope ? buyerScope.buyerAccount : null;
    const scope = {
      role,
      restricted: true,
      buyerAccountId: account ? account.id : null,
      buyerScope,
      user: req.user || null,
    };
    if (req) req._resolvedRfqScope = scope;
    return scope;
  }
  if (role === 'vendor') {
    const vendor = (req && req._resolvedVendor) || (await resolveVendorForUser(req.user));
    if (req) req._resolvedVendor = vendor;
    const scope = { role, restricted: true, vendor: vendor || null, user: req.user || null };
    if (req) req._resolvedRfqScope = scope;
    return scope;
  }
  const scope = { role, restricted: false, user: req.user || null };
  if (req) req._resolvedRfqScope = scope;
  return scope;
}

/**
 * Whether the caller may read or write this specific RFQ.
 *
 * A buyer requesting an RFQ outside their own account, or a vendor requesting
 * one outside their category, gets the same 404 as an id that doesn't exist —
 * "not found" covers both, so a caller can't enumerate other parties' RFQ ids.
 * CM/admin are unrestricted.
 */
function canVendorViewRfq(vendor, rfq) {
  if (!vendor || !rfq) return false;
  // Vendors who have submitted a quote on this RFQ can always view it
  const vId = vendor.id ? String(vendor.id).toLowerCase() : null;
  const vEmail = vendor.email ? String(vendor.email).toLowerCase() : null;
  if (Array.isArray(rfq.quotes) && rfq.quotes.some((q) => {
    if (!q) return false;
    const qvId = q.vendorId ? String(q.vendorId).toLowerCase() : null;
    const qvEmail = q.vendorEmail ? String(q.vendorEmail).toLowerCase() : null;
    return (vId && qvId === vId) || (vEmail && qvEmail === vEmail);
  })) {
    return true;
  }

  // Mode 3 Procucev Network dispatch/evaluation visibility gate
  if (
    isMode3SourcingMode(rfq) &&
    typeof storeService.evaluateMode3VendorAccess === 'function' &&
    !storeService.evaluateMode3VendorAccess(rfq, vendor).canViewRfq
  ) {
    return false;
  }

  if (storeService.vendorCoversRFQ(vendor, rfq)) return true;

  // Vendors with database-configured unlimited download/quote access can view any non-private RFQ
  if (hasUnlimitedDownloadAccess(vendor) || hasUnlimitedQuoteAccess(vendor)) {
    if (!storeService.isVendorPrivateToDifferentBuyer(vendor, rfq)) {
      return true;
    }
  }

  const mode = String(rfq.sourcingMode || '').trim().toLowerCase();
  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
  const isV2 = mode === 'mode_2' || mode === 'v2' || mode === 'version_2';
  const isV3 = mode === 'mode_3' || mode === 'v3' || mode === 'version_3';

  // Mode 0, Mode 2, and Mode 3 RFQs are open-network enquiries: visible to every vendor,
  // even if the RFQ category does not match their registered categories.
  // Mode 1 remains strictly visible only to the buyer's own uploaded / invited vendors.
  if (isV0 || isV2 || isV3) {
    return true;
  }

  // Explicitly invited vendors can view the RFQ regardless of their registered category
  if (storeService._isInvitedVendor(vendor, rfq)) {
    return true;
  }

  // For RFQs with an explicit assigned vendors list, only invited vendors may view it in private modes
  const hasExplicitAssigned = Array.isArray(rfq.assignedVendors) && rfq.assignedVendors.length > 0;
  if (hasExplicitAssigned) {
    return false;
  }

  // Buyer-specific vendor access rule fallback when no explicit assignedVendors list exists:
  if (storeService.isVendorMappedToRfqBuyer(vendor, rfq)) {
    return true;
  }

  return false;
}

/**
 * Whether the caller may read or write this specific RFQ.
 *
 * A buyer requesting an RFQ outside their own account, or a vendor requesting
 * one outside their category, gets the same 404 as an id that doesn't exist —
 * "not found" covers both, so a caller can't enumerate other parties' RFQ ids.
 * CM/admin are unrestricted.
 */
async function canAccessRfq(req, rfq) {
  const scope = await resolveRfqReadScope(req);
  if (!scope.restricted) return true;
  if (scope.role === 'vendor') return canVendorViewRfq(scope.vendor, rfq);
  if (scope.role === 'buyer') {
    const allowedIds = new Set(
      [scope.buyerAccountId, ...(scope.buyerScope?.rfqBuyerIds || []), ...(scope.buyerScope?.ownerIds || [])]
        .filter(Boolean)
        .map((val) => String(val).trim().toLowerCase())
    );
    if (allowedIds.size === 0) return false;
    const rfqBuyerId = String(rfq.buyerAccountId || '').trim().toLowerCase();
    if (rfqBuyerId && allowedIds.has(rfqBuyerId)) return true;
    if (Array.isArray(rfq.sharedBuyerAccountIds) && rfq.sharedBuyerAccountIds.some((sid) => allowedIds.has(String(sid || '').trim().toLowerCase()))) {
      return true;
    }
    return false;
  }
  return false;
}

/**
 * Normalizes per-line-item commercial fields (`discountPercent`, `gstPercent`,
 * `warranty`, `warrantyYears`, `leadTimeDays`) with graceful fallback to quote-level
 * values for older quotes that only recorded quote-level terms.
 */
function normalizeQuoteLineItems(quote) {
  if (!quote || typeof quote !== 'object' || !Array.isArray(quote.lineItemQuotes)) {
    return quote?.lineItemQuotes;
  }
  const hasAnyLineDiscount = quote.lineItemQuotes.some((li) =>
    li && (
      optionalQuoteNumber(li.discountPercent ?? li.discount) !== null ||
      optionalQuoteNumber(li.discountAmount) !== null
    )
  );
  const hasAnyLineGst = quote.lineItemQuotes.some((li) =>
    li && (
      optionalQuoteNumber(li.gstPercent ?? li.taxRate ?? li.gstRate ?? li.taxPercent) !== null ||
      optionalQuoteNumber(li.taxAmount ?? li.gstAmount ?? li.tax) !== null
    )
  );
  const quoteDiscount = optionalQuoteNumber(quote.discountPercent);
  const quoteGst = optionalQuoteNumber(quote.gstPercent ?? quote.taxRate);
  const quoteWarranty = optionalQuoteNumber(quote.warrantyYears ?? quote.warranty);
  const quoteLeadTime = optionalQuoteNumber(quote.leadTimeDays);

  return quote.lineItemQuotes.map((li) => {
    if (!li || typeof li !== 'object') return li;
    const itemDiscount = optionalQuoteNumber(li.discountPercent ?? li.discount);
    const resolvedDiscount = itemDiscount !== null
      ? itemDiscount
      : (!hasAnyLineDiscount && quoteDiscount !== null ? quoteDiscount : undefined);

    const itemGst = optionalQuoteNumber(li.gstPercent ?? li.taxRate ?? li.gstRate ?? li.taxPercent);
    const resolvedGst = itemGst !== null
      ? itemGst
      : (!hasAnyLineGst && quoteGst !== null ? quoteGst : undefined);

    const itemWarranty = optionalQuoteNumber(li.warrantyYears ?? li.warranty);
    const resolvedWarranty = itemWarranty !== null
      ? itemWarranty
      : (quoteWarranty !== null ? quoteWarranty : undefined);

    const itemLeadTime = optionalQuoteNumber(li.leadTimeDays ?? li.leadTime);
    const resolvedLeadTime = itemLeadTime !== null
      ? itemLeadTime
      : (quoteLeadTime !== null ? quoteLeadTime : undefined);

    return {
      ...li,
      ...(resolvedDiscount !== undefined ? { discountPercent: resolvedDiscount } : {}),
      ...(resolvedGst !== undefined ? { gstPercent: resolvedGst, taxRate: li.taxRate ?? resolvedGst } : {}),
      ...(resolvedWarranty !== undefined ? { warrantyYears: resolvedWarranty, warranty: resolvedWarranty } : {}),
      ...(resolvedLeadTime !== undefined ? { leadTimeDays: resolvedLeadTime } : {}),
    };
  });
}

/**
 * Populates vendorEmail and vendorPhone on a quotation item using assignedVendors
 * or the vendor store when not already stored directly on the quote, and
 * normalizes per-line-item commercial fields.
 */
function enrichQuoteVendorContact(quote, rfq) {
  if (!quote || typeof quote !== 'object') return quote;
  const qvId = quote.vendorId ? String(quote.vendorId).toLowerCase() : '';
  const qvEmail = quote.vendorEmail ? String(quote.vendorEmail).toLowerCase() : '';
  const qvName = quote.vendorName ? String(quote.vendorName).trim().toLowerCase() : '';
  const assigned = Array.isArray(rfq?.assignedVendors)
    ? rfq.assignedVendors.find((av) => {
        if (!av) return false;
        const avId = String(av.vendorId || av.id || '').toLowerCase();
        const avEmail = String(av.email || av.corporateEmail || '').toLowerCase();
        const avName = String(av.name || av.vendorName || av.companyName || '').trim().toLowerCase();
        return (qvId && avId === qvId) || (qvEmail && avEmail === qvEmail) || (qvName && avName === qvName);
      })
    : null;
  const storeVendor =
    typeof storeService.getVendorById === 'function'
      ? storeService.getVendorById(quote.vendorId || quote.vendorEmail, 'all')
      : null;

  const vendorEmail =
    quote.vendorEmail ||
    assigned?.email ||
    assigned?.corporateEmail ||
    storeVendor?.email ||
    '';
  const vendorPhone =
    quote.vendorPhone ||
    assigned?.phone ||
    assigned?.mobile ||
    assigned?.mobileNumber ||
    storeVendor?.phone ||
    storeVendor?.mobile ||
    storeVendor?.mobileNumber ||
    '';

  const normalizedLineItems = normalizeQuoteLineItems(quote);
  const resolvedCurrency = normalizeCurrencyCode(quote.currency || rfq?.currency);
  const resolvedCurrencyName = resolveCurrencyNameForCode(resolvedCurrency, quote.currencyName || rfq?.currencyName);

  return {
    ...quote,
    currency: resolvedCurrency,
    ...(resolvedCurrencyName ? { currencyName: resolvedCurrencyName } : {}),
    vendorEmail,
    vendorPhone,
    ...(Array.isArray(normalizedLineItems) ? { lineItemQuotes: normalizedLineItems } : {}),
  };
}

function cleanContactValue(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'not recorded') return null;
  return trimmed;
}

function pickVendorStringEmail(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return (
    cleanContactValue(typeof obj.email === 'string' ? obj.email : null) ||
    cleanContactValue(obj.vendorEmail) ||
    cleanContactValue(obj.corporateEmail) ||
    cleanContactValue(obj.contactEmail) ||
    null
  );
}

function pickVendorChannelEmail(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return (
    (obj.email && typeof obj.email === 'object' ? cleanContactValue(obj.email.address || obj.email.email) : null) ||
    (obj.email24h && typeof obj.email24h === 'object' ? cleanContactValue(obj.email24h.address || obj.email24h.email) : null) ||
    null
  );
}

function pickVendorEmail(obj) {
  return pickVendorStringEmail(obj) || pickVendorChannelEmail(obj);
}

function pickVendorPhone(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return (
    cleanContactValue(obj.phone) ||
    cleanContactValue(obj.vendorPhone) ||
    cleanContactValue(obj.mobile) ||
    cleanContactValue(obj.mobileNumber) ||
    (obj.call && typeof obj.call === 'object' ? cleanContactValue(obj.call.phone || obj.call.mobile) : null) ||
    (obj.whatsapp && typeof obj.whatsapp === 'object' ? cleanContactValue(obj.whatsapp.phone || obj.whatsapp.mobile) : null) ||
    (obj.sms && typeof obj.sms === 'object' ? cleanContactValue(obj.sms.phone || obj.sms.mobile) : null) ||
    null
  );
}

function indexVendorIntoLookupMap(map, vendor) {
  if (!vendor || typeof vendor !== 'object') return;
  const keys = [
    vendor.id,
    vendor.vendorId,
    vendor.email,
    vendor.vendorEmail,
    vendor.corporateEmail,
    vendor.contactEmail,
    vendor.name,
    vendor.vendorName,
    vendor.companyName,
    vendor.brandName,
  ];
  for (const rawKey of keys) {
    const key = cleanContactValue(String(rawKey || ''))?.toLowerCase();
    if (!key) continue;
    const existing = map.get(key);
    if (!existing || (!pickVendorEmail(existing) && pickVendorEmail(vendor))) {
      map.set(key, vendor);
    }
  }
}

function lookupVendorInMap(entry, vendorMap) {
  if (!(vendorMap instanceof Map) || !entry) return null;
  if (typeof entry === 'string') {
    const key = cleanContactValue(entry)?.toLowerCase();
    return key ? vendorMap.get(key) || null : null;
  }
  if (typeof entry !== 'object') return null;
  const candidateKeys = [
    entry.vendorId,
    entry.id,
    typeof entry.email === 'string' ? entry.email : entry.email?.address,
    entry.vendorEmail,
    entry.corporateEmail,
    entry.contactEmail,
    entry.vendorName,
    entry.name,
    entry.companyName,
  ];
  for (const rawKey of candidateKeys) {
    const key = cleanContactValue(String(rawKey || ''))?.toLowerCase();
    if (key && vendorMap.has(key)) {
      return vendorMap.get(key);
    }
  }
  return null;
}

function buildRfqVendorInlineMap(rfq) {
  const inlineMap = new Map();
  if (!rfq || typeof rfq !== 'object') return inlineMap;
  if (Array.isArray(rfq.assignedVendors)) {
    for (const av of rfq.assignedVendors) {
      if (av && typeof av === 'object') indexVendorIntoLookupMap(inlineMap, av);
    }
  }
  if (Array.isArray(rfq.quotes)) {
    for (const q of rfq.quotes) {
      if (!q || typeof q !== 'object') continue;
      indexVendorIntoLookupMap(inlineMap, {
        id: q.vendorId,
        vendorId: q.vendorId,
        name: q.vendorName,
        vendorName: q.vendorName,
        email: q.vendorEmail,
        phone: q.vendorPhone,
      });
    }
  }
  return inlineMap;
}

function resolveVendorMasterRecord(entry, dbVendorMap = null) {
  if (!entry) return null;
  let storeMatch = null;
  if (typeof entry === 'string') {
    const byStr = typeof storeService.getVendorById === 'function' ? storeService.getVendorById(entry, 'all') : null;
    if (byStr) storeMatch = byStr;
  }
  if (!storeMatch && typeof entry === 'object') {
    const idOrEmail =
      entry.vendorId ||
      entry.id ||
      entry.vendorEmail ||
      entry.corporateEmail ||
      entry.contactEmail ||
      (typeof entry.email === 'string' ? entry.email : entry.email?.address) ||
      null;
    if (idOrEmail && typeof storeService.getVendorById === 'function') {
      const found = storeService.getVendorById(idOrEmail, 'all');
      if (found) storeMatch = found;
    }
  }
  if (!storeMatch) {
    const targetName =
      typeof entry === 'object'
        ? String(entry.vendorName || entry.name || entry.companyName || '').trim().toLowerCase()
        : String(entry).trim().toLowerCase();
    if (targetName && Array.isArray(storeService.vendors)) {
      storeMatch =
        storeService.vendors.find(
          (v) => v && String(v.name || v.companyName || '').trim().toLowerCase() === targetName
        ) || null;
    }
  }
  const dbMatch = lookupVendorInMap(entry, dbVendorMap);
  if (storeMatch && dbMatch) {
    return {
      ...dbMatch,
      ...storeMatch,
      email: pickVendorEmail(storeMatch) || pickVendorEmail(dbMatch) || null,
      phone: pickVendorPhone(storeMatch) || pickVendorPhone(dbMatch) || null,
    };
  }
  return storeMatch || dbMatch || null;
}

async function resolveBuyerAccountForMode3(user, rfqOrList, existingBuyerAccount = null) {
  if (existingBuyerAccount) return existingBuyerAccount;
  if (!user || String(user.role || '').trim().toLowerCase() !== 'buyer') return null;
  if (isProcucevCorporateEmail(user.email)) return null;
  const list = Array.isArray(rfqOrList) ? rfqOrList : (rfqOrList ? [rfqOrList] : []);
  if (!list.some((r) => isMode3SourcingMode(r))) return null;
  if (user.email && typeof storeService.getBuyerAccountByEmail === 'function') {
    try {
      return await storeService.getBuyerAccountByEmail(user.email, { user });
    } catch (err) {
      logger.warn('Failed to resolve buyer account for Mode 3 vendor visibility', { error: err.message }, 'RFQ_CONTROLLER');
    }
  }
  return null;
}

function isMaskedConfidentialVendorName(value) {
  return typeof value === 'string' && value.trim().startsWith(MASKED_CONFIDENTIAL_VENDOR_PREFIX);
}

function pickUnmaskedVendorName(...candidates) {
  let fallback = '';
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const trimmed = candidate.trim();
    if (!trimmed) continue;
    if (!fallback) fallback = candidate;
    if (!isMaskedConfidentialVendorName(trimmed)) return candidate;
  }
  return fallback;
}

async function hydrateVendorMasterMapForRfqs(rfqOrList, user, buyerAccount = null) {
  const allRfqs = Array.isArray(rfqOrList) ? rfqOrList : (rfqOrList ? [rfqOrList] : []);
  const rfqs = allRfqs.filter((rfq) => canAccessUnmaskedVendorContacts(user, { rfq, buyerAccount }));
  if (rfqs.length === 0) return null;

  const missingIds = new Set();
  const pendingEntries = [];

  for (const rfq of rfqs) {
    if (!rfq || typeof rfq !== 'object') continue;
    const inlineMap = buildRfqVendorInlineMap(rfq);
    const entries = [
      ...(Array.isArray(rfq.followUpData?.vendors) ? rfq.followUpData.vendors : []),
      ...(Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors : []),
    ];
    for (const entry of entries) {
      if (!entry) continue;
      const inlineMatch = lookupVendorInMap(entry, inlineMap);
      const storeMatch = resolveVendorMasterRecord(entry, null);
      const resolvedEmail =
        (typeof entry === 'object' ? pickVendorStringEmail(entry) : null) ||
        pickVendorStringEmail(inlineMatch) ||
        pickVendorStringEmail(storeMatch);
      const resolvedPhone =
        (typeof entry === 'object' ? pickVendorPhone(entry) : null) ||
        pickVendorPhone(inlineMatch) ||
        pickVendorPhone(storeMatch);
      const rawEntryName =
        typeof entry === 'object'
          ? entry.companyName || entry.vendorName || entry.name || ''
          : String(entry);
      const hasMaskedName = isMaskedConfidentialVendorName(rawEntryName);
      if (resolvedEmail && resolvedPhone && !hasMaskedName) continue;

      const idCandidate =
        typeof entry === 'string'
          ? cleanContactValue(entry)
          : cleanContactValue(String(entry.vendorId || entry.id || ''));
      const rawNameCandidate =
        typeof entry === 'object'
          ? cleanContactValue(entry.vendorName || entry.name || entry.companyName)
          : cleanContactValue(entry);
      const nameCandidate =
        rawNameCandidate && !isMaskedConfidentialVendorName(rawNameCandidate)
          ? rawNameCandidate
          : null;
      if (idCandidate) missingIds.add(idCandidate);
      if (idCandidate || nameCandidate) {
        pendingEntries.push({ entry, id: idCandidate, name: nameCandidate });
      }
    }
  }

  if (pendingEntries.length === 0) return null;

  const dbVendorMap = new Map();
  if (missingIds.size > 0 && typeof domainQueries.getVendorsByIdsFromDB === 'function') {
    try {
      const byIds = await domainQueries.getVendorsByIdsFromDB(Array.from(missingIds));
      for (const vendor of byIds || []) {
        indexVendorIntoLookupMap(dbVendorMap, vendor);
      }
    } catch (err) {
      logger.warn('Failed to batch-hydrate follow-up vendors by ID from DB', { error: err.message }, 'RFQ_CONTROLLER');
    }
  }

  const unresolvedNames = new Set();
  for (const item of pendingEntries) {
    const matched = lookupVendorInMap(item.entry, dbVendorMap);
    const matchedHasEmail = Boolean(pickVendorEmail(matched));
    if (!matchedHasEmail && item.name) {
      unresolvedNames.add(item.name);
    }
  }

  if (unresolvedNames.size > 0 && typeof domainQueries.getVendorsByNamesFromDB === 'function') {
    try {
      const byNames = await domainQueries.getVendorsByNamesFromDB(Array.from(unresolvedNames));
      for (const vendor of byNames || []) {
        indexVendorIntoLookupMap(dbVendorMap, vendor);
      }
    } catch (err) {
      logger.warn('Failed to batch-hydrate follow-up vendors by name from DB', { error: err.message }, 'RFQ_CONTROLLER');
    }
  }

  return dbVendorMap.size > 0 ? dbVendorMap : null;
}

function isMode2Rfq(rfq) {
  const mode = String((rfq && rfq.sourcingMode) || '').trim().toLowerCase();
  return mode === 'mode_2' || mode === 'v2' || mode === 'version_2';
}

function isBuyerOwnedVendorEntry(entry, rfq, master) {
  if (entry && typeof entry === 'object') {
    const cat = String(entry.vendorCategory || entry.category || '').trim().toLowerCase();
    if (cat === 'client list') return true;
    if (cat === 'procucev network' || cat === 'procucev - ai rec') return false;
    if (entry.isOwnVendor === true || entry.isBuyerUploaded === true) return true;
    if (entry.isBuyerUploaded === false || entry.isProcucevNetwork === true) return false;
    if (entry.buyerId || entry.buyerAccountId || entry.addedByBuyerCompany) return true;
  }
  const src = String((entry && entry.source) || (master && master.source) || '').trim().toLowerCase();
  if (
    [
      'buyer_uploaded',
      'buyer_excel',
      'buyer_manual',
      'vendor_master_ingestion',
      'historical_purchase_dump',
      'buyer',
      'buyer_vendor',
      'private_roster',
      'manual_buyer_upload',
    ].includes(src)
  ) {
    return true;
  }
  if (['procucev_network', 'category_manager_upload', 'self_onboarded', 'self_registration', 'platform_roster', 'excel'].includes(src)) {
    return false;
  }
  if (master && (master.buyerId || master.buyerAccountId || master.addedByBuyerCompany)) {
    return true;
  }
  const mode = String((rfq && rfq.sourcingMode) || '').trim().toLowerCase();
  if (mode === 'mode_1' || mode === 'v1' || mode === 'version_1') {
    return true;
  }
  return false;
}

function enrichAssignedVendorForAuthorized(entry, dbVendorMap = null) {
  const master = resolveVendorMasterRecord(entry, dbVendorMap);
  if (typeof entry === 'string') {
    const resolvedName = pickUnmaskedVendorName(master?.name, master?.companyName, entry) || entry;
    return {
      id: (master && master.id) || entry,
      name: resolvedName,
      companyName: resolvedName,
      email: pickVendorEmail(master),
      phone: pickVendorPhone(master),
      contactPerson: (master && master.contactPerson) || null,
    };
  }
  if (!entry || typeof entry !== 'object') return entry;
  const resolvedName = pickUnmaskedVendorName(
    entry.name,
    entry.vendorName,
    entry.companyName,
    master && master.name,
    master && master.companyName
  );
  const resolvedCompany = pickUnmaskedVendorName(
    entry.companyName,
    master && master.companyName,
    master && master.name,
    resolvedName
  );
  return {
    ...entry,
    id: entry.id || entry.vendorId || (master && master.id) || undefined,
    name: resolvedName,
    companyName: resolvedCompany || null,
    email: pickVendorEmail(entry) || pickVendorEmail(master),
    phone: pickVendorPhone(entry) || pickVendorPhone(master),
    contactPerson: entry.contactPerson || (master && master.contactPerson) || null,
  };
}

function enrichFollowUpVendorForAuthorized(entry, dbVendorMap = null, rfqInlineMap = null) {
  if (!entry || typeof entry !== 'object') return entry;
  const inlineMatch = lookupVendorInMap(entry, rfqInlineMap);
  const master = resolveVendorMasterRecord(entry, dbVendorMap);
  const hasChannelEmailObj = Boolean(entry.email && typeof entry.email === 'object');
  const resolvedEmail =
    pickVendorStringEmail(entry) ||
    pickVendorStringEmail(inlineMatch) ||
    pickVendorStringEmail(master) ||
    pickVendorChannelEmail(entry) ||
    pickVendorChannelEmail(inlineMatch) ||
    null;
  const resolvedPhone =
    pickVendorPhone(entry) ||
    pickVendorPhone(inlineMatch) ||
    pickVendorPhone(master) ||
    null;
  const resolvedName = pickUnmaskedVendorName(
    entry.vendorName,
    entry.name,
    entry.companyName,
    master && master.name,
    master && master.companyName,
    inlineMatch && inlineMatch.vendorName,
    inlineMatch && inlineMatch.name,
    inlineMatch && inlineMatch.companyName
  );
  const resolvedCompany = pickUnmaskedVendorName(
    entry.companyName,
    master && master.companyName,
    master && master.name,
    inlineMatch && inlineMatch.companyName,
    inlineMatch && inlineMatch.name,
    resolvedName
  );
  return {
    ...entry,
    vendorName: resolvedName,
    companyName: resolvedCompany || null,
    vendorEmail: resolvedEmail,
    email: hasChannelEmailObj ? entry.email : resolvedEmail,
    ...(hasChannelEmailObj && !entry.email24h ? { email24h: entry.email } : {}),
    phone: resolvedPhone,
    vendorPhone: resolvedPhone,
    contactPerson:
      entry.contactPerson ||
      (inlineMatch && inlineMatch.contactPerson) ||
      (master && master.contactPerson) ||
      null,
  };
}

function sanitizeChannelObj(channelObj) {
  if (!channelObj || typeof channelObj !== 'object') return channelObj;
  const copy = { ...channelObj };
  delete copy.address;
  delete copy.email;
  delete copy.vendorEmail;
  delete copy.phone;
  delete copy.vendorPhone;
  delete copy.mobile;
  delete copy.mobileNumber;
  return copy;
}

const UNSENT_CHANNEL_STATUSES = new Set(['', 'not_dispatched', 'pending', 'scheduled', 'queued']);

function isFollowUpVendorQuoted(entry, rfq, inlineMatch = null, master = null) {
  if (!entry || typeof entry !== 'object') return false;
  if (entry.bidStatus === 'Submitted' || entry.bidStatus === 'Quote Submitted' || entry.overallStatus === 'Responded') {
    return true;
  }
  const quotes = Array.isArray(rfq?.quotes) ? rfq.quotes : [];
  if (quotes.length === 0) return false;
  const candidateIds = [entry.vendorId, entry.id, inlineMatch?.vendorId, inlineMatch?.id, master?.id]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  const candidateEmails = [
    pickVendorEmail(entry),
    pickVendorEmail(inlineMatch),
    pickVendorEmail(master),
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());
  const candidateNames = [
    entry.vendorName,
    entry.name,
    entry.companyName,
    inlineMatch?.vendorName,
    inlineMatch?.name,
    master?.name,
    master?.companyName,
  ]
    .filter(Boolean)
    .map((v) => String(v).trim().toLowerCase());

  return quotes.some((q) => {
    if (!q || typeof q !== 'object') return false;
    const qId = q.vendorId ? String(q.vendorId).trim().toLowerCase() : '';
    const qEmail = (q.vendorEmail || q.email) ? String(q.vendorEmail || q.email).trim().toLowerCase() : '';
    const qName = (q.vendorName || q.companyName) ? String(q.vendorName || q.companyName).trim().toLowerCase() : '';
    return (
      (qId && candidateIds.includes(qId)) ||
      (qEmail && candidateEmails.includes(qEmail)) ||
      (qName && candidateNames.includes(qName))
    );
  });
}

function isEmailEscalationSent(vendorObj) {
  if (!vendorObj || typeof vendorObj !== 'object') return false;
  const e24 = vendorObj.email24h;
  const rawEmail = vendorObj.email && typeof vendorObj.email === 'object' ? vendorObj.email : null;
  const s24 = String(e24?.status || '').trim().toLowerCase();
  const sRaw = String(rawEmail?.status || '').trim().toLowerCase();
  return Boolean(
    e24?.is24hReminderSent ||
    ['sent', 'delivered', 'reminded_24h'].includes(s24) ||
    ['sent', 'delivered'].includes(sRaw)
  );
}

function applyQuotedStoppedChannels(vendorObj, isQuoted) {
  if (!vendorObj || typeof vendorObj !== 'object') return vendorObj;
  const bidStatus = isQuoted ? 'Quote Submitted' : 'Not Quoted';
  if (!isQuoted) {
    return { ...vendorObj, bidStatus };
  }
  const next = { ...vendorObj, bidStatus };
  for (const ch of ['sms', 'call', 'whatsapp']) {
    const chObj = vendorObj[ch];
    const status = String(chObj?.status || '').trim().toLowerCase();
    if (!chObj || UNSENT_CHANNEL_STATUSES.has(status)) {
      next[ch] = { ...(chObj && typeof chObj === 'object' ? chObj : {}), status: 'STOPPED (QUOTED)' };
    }
  }
  if (!isEmailEscalationSent(vendorObj)) {
    const e24 = vendorObj.email24h && typeof vendorObj.email24h === 'object' ? vendorObj.email24h : {};
    next.email24h = { ...e24, status: 'STOPPED (QUOTED)' };
  }
  return next;
}

/**
 * Enforces domain-gated vendor contact visibility on RFQ responses:
 * - Authorized callers (category_manager, admin, OTP-verified @procucev.com buyers)
 *   receive enriched company names, emails, and phone numbers across all modes.
 * - Restricted callers (external-domain or unverified buyers) receive null emails/phones
 *   in followUpData.vendors and masked names for Procucev network / confidential vendors.
 */
function applyBuyerVendorContactVisibility(rfq, user, dbVendorMap = null, buyerAccount = null) {
  if (!rfq || typeof rfq !== 'object') return rfq;
  const allowUnmasked = canAccessUnmaskedVendorContacts(user, { rfq, buyerAccount });
  const inlineMap = buildRfqVendorInlineMap(rfq);
  const scheduledTimes = rfqChaserScheduler.computeRFQFollowUpTimes(rfq.createdAt);

  if (allowUnmasked) {
    const enrichedAssigned = Array.isArray(rfq.assignedVendors)
      ? rfq.assignedVendors.map((av) => enrichAssignedVendorForAuthorized(av, dbVendorMap))
      : rfq.assignedVendors;
    const enrichedFollowUp = rfq.followUpData && typeof rfq.followUpData === 'object'
      ? {
          ...rfq.followUpData,
          scheduledTimes,
          ...(Array.isArray(rfq.followUpData.vendors)
            ? {
                vendors: rfq.followUpData.vendors.map((v) => {
                  const enriched = enrichFollowUpVendorForAuthorized(v, dbVendorMap, inlineMap);
                  const inlineMatch = lookupVendorInMap(v, inlineMap);
                  const master = resolveVendorMasterRecord(v, dbVendorMap);
                  const isQuoted = isFollowUpVendorQuoted(enriched, rfq, inlineMatch, master);
                  const mode3Eval = !isQuoted && isMode3SourcingMode(rfq) && master && typeof storeService.evaluateMode3VendorAccess === 'function'
                    ? storeService.evaluateMode3VendorAccess(rfq, master)
                    : null;
                  const withGate = mode3Eval && mode3Eval.awaitingEvaluationLabel
                    ? { ...enriched, evaluationGateStatus: mode3Eval.awaitingEvaluationLabel }
                    : enriched;
                  return applyQuotedStoppedChannels(withGate, isQuoted);
                }),
              }
            : {}),
        }
      : rfq.followUpData;

    return {
      ...rfq,
      ...(enrichedAssigned !== undefined ? { assignedVendors: enrichedAssigned } : {}),
      ...(enrichedFollowUp !== undefined ? { followUpData: enrichedFollowUp } : {}),
    };
  }

  let confidentialCounter = 0;
  const maskedLabelMap = new Map();
  const getMaskedLabel = (entry, fallbackIdx) => {
    const key =
      typeof entry === 'string'
        ? entry.trim().toLowerCase()
        : String(
            (entry && (entry.vendorId || entry.id || entry.vendorName || entry.name || entry.companyName)) ||
              `idx-${fallbackIdx}`
          )
            .trim()
            .toLowerCase();
    if (maskedLabelMap.has(key)) return maskedLabelMap.get(key);
    confidentialCounter += 1;
    const label = `${MASKED_CONFIDENTIAL_VENDOR_PREFIX}${confidentialCounter}`;
    maskedLabelMap.set(key, label);
    return label;
  };

  const isMode2 = isMode2Rfq(rfq);
  const redactedAssigned = Array.isArray(rfq.assignedVendors)
    ? rfq.assignedVendors.reduce((acc, av, idx) => {
        const master = resolveVendorMasterRecord(av, dbVendorMap);
        if (isBuyerOwnedVendorEntry(av, rfq, master)) {
          acc.push(av);
          return acc;
        }
        // Mode 2 (Hybrid Sourcing): omit Procucev network vendors from buyer-facing assignedVendors.
        if (isMode2) {
          return acc;
        }
        const maskedLabel = getMaskedLabel(av, idx);
        if (typeof av === 'string') {
          acc.push({ id: (master && master.id) || av, name: maskedLabel, companyName: maskedLabel, email: null, phone: null, contactPerson: null, vendorCategory: 'Procucev Network', isProcucevNetwork: true });
          return acc;
        }
        if (!av || typeof av !== 'object') {
          acc.push(av);
          return acc;
        }
        acc.push({
          ...av,
          name: maskedLabel,
          vendorName: maskedLabel,
          companyName: maskedLabel,
          email: null,
          phone: null,
          mobile: null,
          mobileNumber: null,
          contactPerson: null,
          vendorCategory: 'Procucev Network',
          isProcucevNetwork: true,
        });
        return acc;
      }, [])
    : rfq.assignedVendors;

  const redactedFollowUp = rfq.followUpData && typeof rfq.followUpData === 'object'
    ? {
        ...rfq.followUpData,
        scheduledTimes,
        ...(Array.isArray(rfq.followUpData.vendors)
          ? {
              vendors: rfq.followUpData.vendors.reduce((acc, v, idx) => {
                if (!v || typeof v !== 'object') {
                  acc.push(v);
                  return acc;
                }
                const inlineMatch = lookupVendorInMap(v, inlineMap);
                const master = resolveVendorMasterRecord(v, dbVendorMap);
                const isQuoted = isFollowUpVendorQuoted(v, rfq, inlineMatch, master);
                const isOwn = isBuyerOwnedVendorEntry(v, rfq, master);
                const hasChannelEmailObj = Boolean(v.email && typeof v.email === 'object');
                const nextEmail24h = v.email24h
                  ? sanitizeChannelObj(v.email24h)
                  : hasChannelEmailObj
                    ? sanitizeChannelObj(v.email)
                    : undefined;
                const maskedName = isOwn ? (v.vendorName || v.name || '') : getMaskedLabel(v, idx);
                const redactedRow = {
                  ...v,
                  ...(!isOwn ? { vendorId: `masked-v-${idx + 1}` } : {}),
                  vendorName: maskedName,
                  ...(v.name !== undefined ? { name: maskedName } : {}),
                  ...(v.companyName !== undefined || !isOwn ? { companyName: isOwn ? v.companyName : maskedName } : {}),
                  ...(!isOwn ? { vendorCategory: 'Procucev Network', isProcucevNetwork: true } : {}),
                  email: null,
                  vendorEmail: null,
                  ...(v.corporateEmail !== undefined ? { corporateEmail: null } : {}),
                  ...(v.contactEmail !== undefined ? { contactEmail: null } : {}),
                  phone: null,
                  vendorPhone: null,
                  mobile: null,
                  mobileNumber: null,
                  contactPerson: null,
                  ...(!isOwn ? {
                    gstin: null,
                    gst: null,
                    pan: null,
                    panNumber: null,
                    taxId: null,
                    address: null,
                    factoryAddress: null,
                    website: null,
                    brandName: null,
                    alternateEmail: null,
                    alternatePhone: null,
                    whatsappNumber: null,
                    raw: null,
                    remarks: null,
                    pincode: null,
                    city: null,
                    state: null,
                    location: null,
                  } : {}),
                  ...(v.call && typeof v.call === 'object' ? { call: sanitizeChannelObj(v.call) } : {}),
                  ...(v.whatsapp && typeof v.whatsapp === 'object' ? { whatsapp: sanitizeChannelObj(v.whatsapp) } : {}),
                  ...(v.sms && typeof v.sms === 'object' ? { sms: sanitizeChannelObj(v.sms) } : {}),
                  ...(nextEmail24h ? { email24h: nextEmail24h } : {}),
                  ...(!isQuoted && !isOwn && isMode3SourcingMode(rfq) && master && typeof storeService.evaluateMode3VendorAccess === 'function'
                    ? (() => {
                        const mode3Eval = storeService.evaluateMode3VendorAccess(rfq, master);
                        return mode3Eval.awaitingEvaluationLabel
                          ? { evaluationGateStatus: mode3Eval.awaitingEvaluationLabel }
                          : {};
                      })()
                    : {}),
                };
                acc.push(applyQuotedStoppedChannels(redactedRow, isQuoted));
                return acc;
              }, []),
            }
          : {}),
      }
    : rfq.followUpData;

  // G-11: When caller cannot view unmasked vendor contacts, redact non-buyer-owned entries in rfq.quotes too.
  const { redactBlindRfqText } = require('../services/blindRedaction');
  const redactedQuotes = Array.isArray(rfq.quotes)
    ? rfq.quotes.map((q, qIdx) => {
        if (!q || typeof q !== 'object') return q;
        const master = resolveVendorMasterRecord(q, dbVendorMap);
        const isOwn = isBuyerOwnedVendorEntry(q, rfq, master);
        if (isOwn) return q;
        const maskedName = getMaskedLabel(q, qIdx);
        return {
          ...q,
          vendorName: maskedName,
          vendorEmail: null,
          vendorPhone: null,
          submittedByEmail: null,
          companyName: maskedName,
          ...(typeof q.remarks === 'string' ? { remarks: redactBlindRfqText(q.remarks, rfq) } : {}),
          ...(Array.isArray(q.attachments)
            ? {
                attachments: q.attachments.map((att, aIdx) =>
                  att && typeof att === 'object' ? { ...att, fileName: `Bid-Attachment-${aIdx + 1}` } : att
                ),
              }
            : {}),
        };
      })
    : rfq.quotes;

  return {
    ...rfq,
    ...(redactedAssigned !== undefined ? { assignedVendors: redactedAssigned } : {}),
    ...(redactedFollowUp !== undefined ? { followUpData: redactedFollowUp } : {}),
    ...(Array.isArray(redactedQuotes) ? { quotes: redactedQuotes } : {}),
  };
}

/**
 * Received quotes shall remain hidden from the buyer for 48 hours after RFQ release.
 * After 48 hours or upon RFQ closure, quotes become visible.
 */
function applyQuotesVisibility(rfq, role, user = null, dbVendorMap = null, buyerAccount = null) {
  if (!rfq) return rfq;
  const effectiveUser = role && typeof role === 'object' ? role : user || { role };
  const effectiveRole = String(effectiveUser.role || role || '').trim().toLowerCase();
  if (effectiveRole === 'vendor') return rfq;
  const hasUnmaskedContactAccess = canAccessUnmaskedVendorContacts(effectiveUser, { rfq, buyerAccount });

  if (effectiveRole !== 'buyer') {
    const enrichedQuotes = Array.isArray(rfq.quotes)
      ? rfq.quotes.map((q) => enrichQuoteVendorContact(q, rfq))
      : rfq.quotes;
    const withQuotes = Array.isArray(enrichedQuotes) ? { ...rfq, quotes: enrichedQuotes } : rfq;
    return applyBuyerVendorContactVisibility(withQuotes, effectiveUser, dbVendorMap, buyerAccount);
  }

  const isV0 =
    rfq.sourcingMode === 'mode_0' ||
    rfq.sourcingMode === 'v0' ||
    rfq.sourcingMode === 'version_0';
  const concluded = isRfqConcluded(rfq);

  if (isV0) {
    // Mode 0 quotes remain sealed while open and become visible on the buyer portal once closed/concluded.
    // External buyers also have assignedVendors stripped; verified @procucev.com buyers keep enriched vendor contacts.
    if (!concluded) {
      return applyBuyerVendorContactVisibility({
        ...rfq,
        quotes: [],
        ...(hasUnmaskedContactAccess ? {} : { assignedVendors: [] }),
        ...(rfq.aiRecommendation !== undefined ? { aiRecommendation: null } : {}),
        quotesHidden: true,
        quotesHiddenReason: RFQ_QUOTES_SEALED_REASON,
      }, effectiveUser, dbVendorMap, buyerAccount);
    }

    const enrichedV0Quotes = Array.isArray(rfq.quotes)
      ? rfq.quotes.map((q) => enrichQuoteVendorContact(q, rfq))
      : rfq.quotes;

    return applyBuyerVendorContactVisibility({
      ...rfq,
      ...(Array.isArray(enrichedV0Quotes) ? { quotes: enrichedV0Quotes } : {}),
      ...(hasUnmaskedContactAccess ? {} : { assignedVendors: [] }),
      quotesHidden: false,
    }, effectiveUser, dbVendorMap, buyerAccount);
  }

  const windowEndMs = resolveRfqBiddingWindowEndMs(rfq);
  const isWithinWindow = windowEndMs > 0 ? Date.now() < windowEndMs : Boolean(rfq.quotesHidden);

  if (isWithinWindow && !concluded) {
    const unsealMs = windowEndMs > 0 ? windowEndMs : Date.now() + RFQ_AUTO_CLOSE_AFTER_MS;
    return applyBuyerVendorContactVisibility({
      ...rfq,
      quotes: [],
      ...(rfq.aiRecommendation !== undefined ? { aiRecommendation: null } : {}),
      quotesHidden: true,
      quotesHiddenUntil: new Date(unsealMs).toISOString(),
      quotesHiddenReason: RFQ_QUOTES_SEALED_REASON,
    }, effectiveUser, dbVendorMap, buyerAccount);
  }

  const enrichedQuotes = Array.isArray(rfq.quotes)
    ? rfq.quotes.map((q) => enrichQuoteVendorContact(q, rfq))
    : rfq.quotes;

  return applyBuyerVendorContactVisibility({
    ...rfq,
    ...(Array.isArray(enrichedQuotes) ? { quotes: enrichedQuotes } : {}),
    quotesHidden: false,
  }, effectiveUser, dbVendorMap, buyerAccount);
}

async function applyRfqVisibilityWithMasterContacts(rfqOrList, role, user = null, buyerAccount = null) {
  const isList = Array.isArray(rfqOrList);
  const list = isList ? rfqOrList : (rfqOrList ? [rfqOrList] : []);
  if (list.length === 0) return rfqOrList;
  const effectiveUser = role && typeof role === 'object' ? role : user || { role };
  const effectiveRole = String(effectiveUser.role || role || '').trim().toLowerCase();
  if (effectiveRole === 'vendor') return rfqOrList;
  const effectiveBuyerAccount = await resolveBuyerAccountForMode3(effectiveUser, list, buyerAccount);
  const dbVendorMap = await hydrateVendorMasterMapForRfqs(list, effectiveUser, effectiveBuyerAccount);
  const processed = list.map((rfq) => applyQuotesVisibility(rfq, role, user, dbVendorMap, effectiveBuyerAccount));
  return isList ? processed : processed[0];
}

const STRIPPED_BUYER_FIELDS = Object.freeze({
  buyerName: '',
  buyerAccountName: '',
  buyerCompany: '',
  buyerEmail: '',
  sourceEmail: '',
  buyerContact: '',
  buyerPhone: '',
  buyerContactPerson: '',
  raisedByName: '',
  raisedByEmail: '',
  contactEmail: '',
  corporateEmail: '',
  userEmail: '',
});

function normalizeVendorIdentity(value) {
  return value === undefined || value === null ? '' : String(value).trim().toLowerCase();
}

/** The id, email and name a vendor viewer can be named by on an RFQ entry. */
function vendorViewerIdentity(vendorRecord) {
  return {
    id: normalizeVendorIdentity(vendorRecord?.id),
    email: normalizeVendorIdentity(vendorRecord?.email),
    name: normalizeVendorIdentity(vendorRecord?.name),
  };
}

/**
 * Whether an RFQ entry (an assigned vendor, a follow-up row or an inquiry) is the viewer's own, by
 * id or email. A name is not enough to hand an entry over: two suppliers can share a name.
 */
function isViewerVendorEntry(entry, viewer) {
  if (typeof entry === 'string') {
    const value = normalizeVendorIdentity(entry);
    return Boolean(value && (value === viewer.id || value === viewer.email));
  }
  if (!entry || typeof entry !== 'object') return false;
  const ids = [entry.id, entry.vendorId].map(normalizeVendorIdentity).filter(Boolean);
  const emails = [entry.email, entry.vendorEmail, entry.recipientEmail, entry.corporateEmail]
    .map(normalizeVendorIdentity)
    .filter(Boolean);
  return Boolean((viewer.id && ids.includes(viewer.id)) || (viewer.email && emails.includes(viewer.email)));
}

/**
 * Broadcasts as a vendor may see them. The author's email is never shown in the portal, so it is
 * removed. A buyer author's name is buyer identity, so it is removed while the buyer's details are
 * hidden from this vendor, like the RFQ's own buyer fields. A category manager's name stays.
 */
function broadcastsForVendor(broadcasts, buyerDetailsHidden) {
  return broadcasts.map((broadcast) => {
    if (!broadcast || typeof broadcast !== 'object') return broadcast;
    const visible = { ...broadcast };
    delete visible.authorEmail;
    if (buyerDetailsHidden && String(visible.authorRole || 'buyer') === 'buyer') visible.authorName = '';
    return visible;
  });
}

/**
 * Removes other vendors' data from an RFQ a vendor is about to receive. The vendor portal decided
 * "My Enquiries" by finding itself in assignedVendors (or followUpData.vendors), so every vendor got
 * the whole roster: names, emails, phones, and in followUpData each supplier's GSTIN, PAN, turnover
 * and bid status. The server now makes that decision (viewerAssignment, with the portal's own id,
 * email or name match) and sends only the viewer's own entries.
 */
function stripCompetitorDataForVendor(rfq, vendorRecord) {
  const viewer = vendorViewerIdentity(vendorRecord);
  const assigned = Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors : null;
  const followUpVendors = Array.isArray(rfq.followUpData?.vendors) ? rfq.followUpData.vendors : [];
  // The list the portal looked itself up in: assignedVendors whenever the RFQ has that array, even
  // an empty one, and followUpData.vendors only when it has none.
  const roster = assigned || followUpVendors;
  const isRosterEntryForViewer = (entry) => isViewerVendorEntry(entry, viewer)
    || Boolean(viewer.name && entry && typeof entry === 'object' && normalizeVendorIdentity(entry.name) === viewer.name);
  const awardedVendorId = normalizeVendorIdentity(rfq.awardedVendorId);
  // rfq.quotes already holds only the viewer's own quotes (applyVendorBuyerContactPrivacy).
  const awardedToViewer = Boolean(
    (awardedVendorId && (awardedVendorId === viewer.id || awardedVendorId === viewer.email))
    || (Array.isArray(rfq.quotes) && rfq.quotes.some((quote) => quote && quote.awarded === true))
  );

  const visible = { ...rfq };
  VENDOR_RFQ_HIDDEN_FIELDS.forEach((field) => { delete visible[field]; });
  if (!awardedToViewer) VENDOR_RFQ_AWARD_FIELDS.forEach((field) => { delete visible[field]; });
  if (assigned) visible.assignedVendors = assigned.filter((entry) => isViewerVendorEntry(entry, viewer));
  if (Array.isArray(rfq.inquiries)) {
    visible.inquiries = rfq.inquiries.filter((inquiry) => isViewerVendorEntry(inquiry, viewer));
  }
  if (Array.isArray(rfq.broadcasts)) {
    visible.broadcasts = broadcastsForVendor(rfq.broadcasts, rfq.buyerDetailsHidden === true);
  }
  const matchedEntry = roster.find(isRosterEntryForViewer);
  const viewerAssignment = {
    hasAssignedVendors: roster.length > 0,
    isAssigned: Boolean(matchedEntry),
  };
  if (isMode2Rfq(rfq) || isMode3SourcingMode(rfq)) {
    const isBuyerMapped = Boolean(
      vendorRecord && storeService.isVendorMappedToRfqBuyer(vendorRecord, rfq, { ignoreInvitations: true })
    );
    const isDirectClient = matchedEntry
      ? isBuyerOwnedVendorEntry(matchedEntry, rfq, vendorRecord) || isBuyerMapped
      : isBuyerMapped;
    const assignedSource =
      (matchedEntry && typeof matchedEntry === 'object' && matchedEntry.source) ||
      (isDirectClient ? 'buyer_uploaded' : (vendorRecord && vendorRecord.source) || 'procucev_network');
    viewerAssignment.isDirectClient = Boolean(isDirectClient);
    viewerAssignment.source = assignedSource;
  }
  visible.viewerAssignment = viewerAssignment;
  return visible;
}

/**
 * Linear-time phone-number redactor (no regex backtracking / ReDoS).
 * Redacts spans of 9+ chars containing at least 8 digits using only digits,
 * spaces, hyphens, parentheses, dots, or a leading '+'. Leaves product codes
 * and dimensions like "1500x1200x400", "CAT-5SL42107RC", and "Net 30 days" intact.
 */
function redactPhoneNumbersLinear(input) {
  const isPhoneChar = (ch) =>
    (ch >= '0' && ch <= '9') || ch === ' ' || ch === '-' || ch === '(' || ch === ')' || ch === '.';
  const isDigit = (ch) => ch >= '0' && ch <= '9';
  let out = '';
  let i = 0;
  const len = input.length;
  while (i < len) {
    const ch = input[i];
    if (ch === '+' || isDigit(ch)) {
      let j = i + 1;
      let digits = isDigit(ch) ? 1 : 0;
      let lastDigitIdx = isDigit(ch) ? i : -1;
      while (j < len && isPhoneChar(input[j])) {
        if (isDigit(input[j])) {
          digits += 1;
          lastDigitIdx = j;
        }
        j += 1;
      }
      if (digits >= 8 && lastDigitIdx - i >= 8) {
        out += '[redacted]';
        i = lastDigitIdx + 1;
        continue;
      }
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Redact buyer contact and company identity tokens from free-form RFQ commercial/remarks text
 * when exposing Mode 3 double-blind RFQs to non-awarded vendors.
 */
const { redactBlindRfqText, redactBlindRfqCommercialFields } = require('../services/blindRedaction');

/**
 * Everything a vendor receives about an RFQ: buyer contact privacy (below), then only the vendor's
 * own entries from the RFQ's vendor lists. With no resolved vendor record nothing is the viewer's,
 * so no quote, buyer detail or other vendor is shown.
 */
function applyVendorBuyerPrivacy(rfq, vendorRecord, buyerAccountMap = null) {
  if (!rfq) return rfq;
  let sanitized = stripCompetitorDataForVendor(applyVendorBuyerContactPrivacy(rfq, vendorRecord, buyerAccountMap), vendorRecord);
  if (sanitized && sanitized.buyerDetailsHidden && isMode3SourcingMode(rfq)) {
    sanitized = redactBlindRfqCommercialFields(sanitized, rfq);
  }
  if (
    sanitized &&
    isMode3SourcingMode(rfq) &&
    vendorRecord &&
    typeof storeService.evaluateMode3VendorAccess === 'function'
  ) {
    const mode3Access = storeService.evaluateMode3VendorAccess(rfq, vendorRecord);
    if (mode3Access.scoped && !mode3Access.passedThreshold) {
      return {
        ...sanitized,
        mode3EvaluationRequired: !mode3Access.isEvaluated,
        mode3EvaluationBlocked: true,
        canDownloadRfq: false,
        canSubmitQuote: false,
        mode3BlockReason: mode3Access.blockReason,
      };
    }
  }
  return sanitized;
}

function isDirectBuyerRfqForVendor(rfq, vendorRecord) {
  if (!rfq || !vendorRecord) return false;
  const mode = String(rfq.sourcingMode || '').trim().toLowerCase();
  const isPublic =
    mode === 'mode_0' || mode === 'v0' || mode === 'version_0' ||
    mode === 'mode_3' || mode === 'v3' || mode === 'version_3' ||
    Boolean(rfq.isPublic);
  if (isPublic) return false;
  if (mode === 'mode_1' || mode === 'v1' || mode === 'version_1') return true;

  const viewer = vendorViewerIdentity(vendorRecord);
  const roster = (Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors : null) ||
    (Array.isArray(rfq.followUpData?.vendors) ? rfq.followUpData.vendors : []);
  const matchedEntry = roster.find((entry) =>
    isViewerVendorEntry(entry, viewer) ||
    Boolean(viewer.name && entry && typeof entry === 'object' && normalizeVendorIdentity(entry.name) === viewer.name)
  );
  const isBuyerMapped = Boolean(
    typeof storeService.isVendorMappedToRfqBuyer === 'function' &&
    storeService.isVendorMappedToRfqBuyer(vendorRecord, rfq, { ignoreInvitations: true })
  );
  if (matchedEntry) {
    return isBuyerOwnedVendorEntry(matchedEntry, rfq, vendorRecord) || isBuyerMapped;
  }
  return isBuyerMapped;
}

function isVendorAwardedOnRfq(rfq, vendorRecord, vendorQuotes = []) {
  if (!rfq || !vendorRecord) return false;
  const viewer = vendorViewerIdentity(vendorRecord);
  const awardedVendorId = normalizeVendorIdentity(rfq.awardedVendorId);
  const awardedVendorName = normalizeVendorIdentity(rfq.awardedVendor);
  const quoteAwarded = Array.isArray(vendorQuotes) && vendorQuotes.some((quote) => quote && quote.awarded === true);
  if (quoteAwarded) return true;
  if (awardedVendorId && (awardedVendorId === viewer.id || awardedVendorId === viewer.email)) {
    return true;
  }
  return Boolean(awardedVendorName && viewer.name && awardedVendorName === viewer.name);
}

function getVendorQuotesForPrivacy(rfq, vendorRecord) {
  const vId = vendorRecord?.id ? String(vendorRecord.id).toLowerCase() : null;
  const vEmail = vendorRecord?.email ? String(vendorRecord.email).toLowerCase() : null;
  const vName = vendorRecord?.name ? String(vendorRecord.name).trim().toLowerCase() : null;

  return (Array.isArray(rfq?.quotes) ? rfq.quotes : []).filter((q) => {
    if (!q) return false;
    const qvId = q.vendorId ? String(q.vendorId).toLowerCase() : null;
    const qvEmail = q.vendorEmail ? String(q.vendorEmail).toLowerCase() : null;
    const qvSubmittedByEmail = q.submittedByEmail ? String(q.submittedByEmail).toLowerCase() : null;
    const qvName = q.vendorName ? String(q.vendorName).trim().toLowerCase() : null;
    return Boolean(
      (vId && qvId === vId) ||
      (vEmail && (qvEmail === vEmail || qvSubmittedByEmail === vEmail || qvId === vEmail)) ||
      (!qvId && !qvEmail && !qvSubmittedByEmail && vName && qvName === vName)
    );
  });
}

async function hydrateBuyerAccountsForVendorPrivacy(rfqOrList, vendorRecord) {
  const map = new Map();
  const hasBatchFn = typeof domainQueries.getBuyerAccountsByIdsFromDB === 'function';
  const hasSingleFn = typeof domainQueries.getBuyerAccountByIdFromDB === 'function';
  if (!vendorRecord || (!hasBatchFn && !hasSingleFn)) return map;
  const list = Array.isArray(rfqOrList) ? rfqOrList : (rfqOrList ? [rfqOrList] : []);
  const neededIds = new Set();
  for (const rfq of list) {
    if (!rfq || !rfq.buyerAccountId || rfq.buyerDetailsHidden) continue;
    if (rfq.buyerPhone && (rfq.buyerCompany || rfq.buyerAccountName) && rfq.buyerEmail) continue;
    const cached = typeof storeService.getBuyerAccountById === 'function'
      ? storeService.getBuyerAccountById(rfq.buyerAccountId)
      : null;
    if (cached) {
      map.set(rfq.buyerAccountId, cached);
      continue;
    }
    const vendorQuotes = getVendorQuotesForPrivacy(rfq, vendorRecord);
    const submittedQuotes = vendorQuotes.filter(
      (q) => !q.isDraft && String(q.status || '').toLowerCase().trim() !== 'draft'
    );
    const isDirect = isDirectBuyerRfqForVendor(rfq, vendorRecord);
    const isAwarded = isVendorAwardedOnRfq(rfq, vendorRecord, vendorQuotes);
    if (!isDirect && !isAwarded) {
      if (submittedQuotes.length === 0) continue;
      const submissionTimes = submittedQuotes
        .map((q) => {
          const ts = q.submittedAt || q.createdAt || q.timestamp;
          return ts ? parseRfqTimestampMs(ts) : 0;
        })
        .filter((t) => t > 0);
      const firstSubmittedAt = submissionTimes.length > 0 ? Math.min(...submissionTimes) : 0;
      if (firstSubmittedAt > 0 && Date.now() >= firstSubmittedAt + VENDOR_BUYER_VISIBILITY_WINDOW_MS) {
        continue;
      }
    }
    neededIds.add(rfq.buyerAccountId);
  }
  const ids = Array.from(neededIds);
  if (ids.length === 0) return map;
  if (hasBatchFn) {
    try {
      const accounts = await domainQueries.getBuyerAccountsByIdsFromDB(ids);
      for (const account of accounts || []) {
        if (account && account.id) map.set(account.id, account);
      }
    } catch (err) {
      logger.warn('Failed to batch-hydrate buyer accounts for vendor contact reveal', {
        count: ids.length,
        error: err?.message,
      }, 'RFQ_CONTROLLER');
    }
    return map;
  }
  for (const buyerId of ids) {
    try {
      const account = await domainQueries.getBuyerAccountByIdFromDB(buyerId);
      if (account) map.set(buyerId, account);
    } catch (err) {
      logger.warn('Failed to hydrate buyer account for vendor contact reveal', {
        buyerId,
        error: err?.message,
      }, 'RFQ_CONTROLLER');
    }
  }
  return map;
}

/**
 * Vendor Dashboard — Two-Way Buyer Privacy (50-Hour Post-Submission Window).
 * - Direct buyer-invited RFQs (Mode 1 or Mode 2 buyer-roster vendors): buyer details remain visible.
 * - Before submitting a non-draft quote: strip buyer identity/contact fields (buyerDetailsHidden: true).
 * - Upon submission: expose buyer details (buyerDetailsHidden: false) for 50 hours from earliest submitted quote.
 * - After 50 hours have elapsed: re-strip buyer identity/contact fields (buyerDetailsHidden: true).
 * - Formal award to the viewing vendor keeps buyer details visible.
 */
function applyVendorBuyerContactPrivacy(rfq, vendorRecord, buyerAccountMap = null) {
  const vendorQuotes = getVendorQuotesForPrivacy(rfq, vendorRecord);

  if (rfq.buyerDetailsHidden) {
    return {
      ...rfq,
      quotes: vendorQuotes,
      ...STRIPPED_BUYER_FIELDS,
      buyerDetailsHidden: true,
      buyerDetailsHiddenUntil: rfq.buyerDetailsHiddenUntil,
      buyerDetailsHiddenReason: rfq.buyerDetailsHiddenReason || 'Buyer contact details are protected.',
    };
  }

  const awardedToViewer = isVendorAwardedOnRfq(rfq, vendorRecord, vendorQuotes);
  const isDirectBuyer = isDirectBuyerRfqForVendor(rfq, vendorRecord);
  const submittedQuotes = vendorQuotes.filter(
    (q) => !q.isDraft && String(q.status || '').toLowerCase().trim() !== 'draft'
  );

  if (!isDirectBuyer && !awardedToViewer && submittedQuotes.length === 0) {
    return {
      ...rfq,
      quotes: vendorQuotes,
      ...STRIPPED_BUYER_FIELDS,
      buyerDetailsHidden: true,
      buyerDetailsHiddenReason: 'Buyer contact details are revealed after submitting a quotation.',
    };
  }

  const submissionTimes = submittedQuotes
    .map((q) => {
      const ts = q.submittedAt || q.createdAt || q.timestamp;
      return ts ? parseRfqTimestampMs(ts) : 0;
    })
    .filter((t) => t > 0);

  const firstSubmittedAt = submissionTimes.length > 0 ? Math.min(...submissionTimes) : 0;
  const hasElapsed50h =
    firstSubmittedAt > 0 && Date.now() >= firstSubmittedAt + VENDOR_BUYER_VISIBILITY_WINDOW_MS;

  if (!isDirectBuyer && !awardedToViewer && hasElapsed50h) {
    return {
      ...rfq,
      quotes: vendorQuotes,
      ...STRIPPED_BUYER_FIELDS,
      buyerDetailsHidden: true,
      buyerDetailsHiddenUntil: undefined,
      buyerDetailsHiddenReason: 'Buyer contact details visibility window (50 hours post-submission) has elapsed.',
    };
  }

  const buyerAccount =
    (rfq.buyerAccountId && buyerAccountMap instanceof Map ? buyerAccountMap.get(rfq.buyerAccountId) : null) ||
    (rfq.buyerAccountId && typeof storeService.getBuyerAccountById === 'function'
      ? storeService.getBuyerAccountById(rfq.buyerAccountId)
      : null);

  const resolvedCompany =
    rfq.buyerCompany ||
    rfq.buyerAccountName ||
    rfq.buyerName ||
    buyerAccount?.organizationName ||
    buyerAccount?.companyName ||
    '';
  const resolvedEmail =
    rfq.buyerEmail ||
    rfq.raisedByEmail ||
    rfq.sourceEmail ||
    rfq.contactEmail ||
    rfq.corporateEmail ||
    buyerAccount?.corporateEmail ||
    buyerAccount?.email ||
    '';
  const resolvedPhone =
    rfq.buyerPhone ||
    rfq.buyerContact ||
    buyerAccount?.mobileNumber ||
    buyerAccount?.phone ||
    '';

  return {
    ...rfq,
    buyerCompany: resolvedCompany,
    buyerAccountName: rfq.buyerAccountName || resolvedCompany,
    buyerEmail: resolvedEmail,
    buyerPhone: resolvedPhone,
    quotes: vendorQuotes,
    buyerDetailsHidden: false,
    ...(firstSubmittedAt > 0
      ? { buyerDetailsVisibleUntil: new Date(firstSubmittedAt + VENDOR_BUYER_VISIBILITY_WINDOW_MS).toISOString() }
      : {}),
  };
}

/** Apply a read scope to the full RFQ list. */
function scopedRfqList(scope) {
  const all = storeService.getRFQs(scope.restricted && scope.role === 'buyer' ? scope.buyerAccountId : null);
  let list;
  if (!scope.restricted) {
    list = all;
  } else if (scope.role === 'vendor') {
    list = all
      .filter((rfq) => canVendorViewRfq(scope.vendor, rfq))
      .map((rfq) => applyVendorBuyerPrivacy(rfq, scope.vendor));
  } else {
    const buyerRfqs = scope.buyerScope
      ? all.filter((rfq) => buyerDashboardQueries.isBuyerOwnedRfqEntry(rfq, scope.buyerScope))
      : all.filter((rfq) => {
          if (!scope.buyerAccountId) return false;
          if (rfq.buyerAccountId === scope.buyerAccountId) return true;
          if (Array.isArray(rfq.sharedBuyerAccountIds) && rfq.sharedBuyerAccountIds.includes(scope.buyerAccountId)) {
            return true;
          }
          return false;
        });
    list = buyerRfqs.map((rfq) => applyQuotesVisibility(rfq, scope.role, scope.user || null));
  }
  return list.slice().sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
}

// Fields a buyer's own edit may touch. Deliberately a whitelist: id,
// rfqNumber, buyerAccountId, buyerAccountName, quotes and createdAt
// establish ownership/identity and must never be writable through a plain
// edit, or a malicious body could hand an RFQ to another buyer or fabricate
// quotes — storeService.updateRFQ merges whatever object it's given, with
// no column whitelist of its own.
//
// The closing time and the one-time extension record (closingDeadline, isExtended, extensionHours,
// extendedAt) are written only by the extension endpoint. Closure follows closingDeadline, so a plain
// edit that could set these fields could keep an RFQ open indefinitely, or clear the extension flags
// and extend again.
const RFQ_UPDATABLE_FIELDS = [
  'title',
  'category',
  'sourcingMode',
  'status',
  'budget',
  'currency',
  'currencyName',
  'targetDeliveryDate',
  'deliveryLocation',
  'deliveryPincode',
  'deadline',
  'extractedEntities',
  'attachments',
  'inquiries',
  'broadcasts',
  'assignedVendors',
];

function pickUpdatableRfqFields(body) {
  const updates = {};
  for (const field of RFQ_UPDATABLE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(body, field)) {
      if (field === 'currency' && body[field] !== undefined) {
        updates[field] = normalizeCurrencyCode(body[field]);
      } else if (field === 'currencyName' && body[field] !== undefined) {
        updates[field] = normalizeCurrencyName(body[field]);
      } else {
        updates[field] = body[field];
      }
    }
  }
  if (updates.currency !== undefined) {
    const resolvedName = resolveCurrencyNameForCode(updates.currency, updates.currencyName);
    updates.currencyName = resolvedName;
  }
  return updates;
}

/**
 * List RFQs visible to the caller.
 *
 * This used to be `storeService.getRFQs()` — the entire global array, on an
 * unauthenticated route. That is what put one buyer's RFQs on another
 * buyer's dashboard.
 */
function stripHeavyRfqListFields(rfq) {
  if (!rfq || typeof rfq !== 'object') return rfq;
  const stripAttachmentContent = (att) => {
    if (!att || typeof att !== 'object') return att;
    const { content, data, dataUrl, base64, raw, ...rest } = att;
    return rest;
  };
  const {
    raw: _raw,
    extractedText: _extractedText,
    documentText: _documentText,
    rawBodyText: _rawBodyText,
    bodyHtml: _bodyHtml,
    ...rest
  } = rfq;
  if (Array.isArray(rest.attachments)) {
    rest.attachments = rest.attachments.map(stripAttachmentContent);
  }
  if (Array.isArray(rest.quotes)) {
    rest.quotes = rest.quotes.map((q) => {
      if (!q || typeof q !== 'object') return q;
      const { raw: _qRaw, extractedText: _qExt, rawBodyText: _qBody, ...qRest } = q;
      if (Array.isArray(qRest.attachments)) {
        qRest.attachments = qRest.attachments.map(stripAttachmentContent);
      }
      return qRest;
    });
  }
  return rest;
}

async function getRFQs(req, res, next) {
  try {
    const scope = await resolveRfqReadScope(req);
    const limit = (req.query && req.query.limit && Number.isInteger(Number(req.query.limit)) && Number(req.query.limit) > 0)
      ? Math.min(Number(req.query.limit), 100)
      : 50;
    const syncLimit = limit;
    if (scope.restricted && scope.role === 'buyer' && scope.buyerAccountId) {
      await storeService.syncRFQsFromDB(true, scope.buyerAccountId, limit);
    } else {
      await storeService.syncRFQsFromDB(true, null, syncLimit);
    }
    let rfqs = scopedRfqList(scope);
    if (scope.role === 'vendor' && scope.vendor) {
      const buyerAccountMap = await hydrateBuyerAccountsForVendorPrivacy(
        storeService.getRFQs(null).filter((rfq) => canVendorViewRfq(scope.vendor, rfq)),
        scope.vendor
      );
      if (buyerAccountMap.size > 0) {
        rfqs = storeService.getRFQs(null)
          .filter((rfq) => canVendorViewRfq(scope.vendor, rfq))
          .map((rfq) => applyVendorBuyerPrivacy(rfq, scope.vendor, buyerAccountMap));
      }
    }
    rfqs = rfqs.slice().sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    rfqs = rfqs.slice(0, limit);
    const summaryOnly = req.query && req.query.summary === 'true';
    const shouldHydrateContacts =
      !summaryOnly &&
      scope.role !== 'vendor' &&
      (canAccessUnmaskedVendorContacts(req.user || scope.user) ||
        (scope.role === 'buyer' && rfqs.some((r) => isMode3SourcingMode(r))));
    if (shouldHydrateContacts) {
      rfqs = await applyRfqVisibilityWithMasterContacts(
        rfqs,
        scope.role || (req.user && req.user.role),
        req.user || scope.user || null,
        scope.buyerAccount || null
      );
    }
    const data = summaryOnly
      ? rfqs.map((r) => ({
          id: r.id,
          rfqNumber: r.rfqNumber,
          title: r.title,
          category: r.category,
          status: r.status,
          sourcingMode: r.sourcingMode,
          budget: r.budget,
          currency: normalizeCurrencyCode(r.currency),
          ...(resolveCurrencyNameForCode(r.currency, r.currencyName)
            ? { currencyName: resolveCurrencyNameForCode(r.currency, r.currencyName) }
            : {}),
          createdAt: r.createdAt,
          deadline: r.deadline,
          targetDeliveryDate: r.targetDeliveryDate,
          deliveryLocation: r.deliveryLocation,
          quotesCount: r.quotesCount,
          buyerAccountId: r.buyerAccountId,
          buyerAccountName: r.buyerAccountName,
        }))
      : rfqs.map(stripHeavyRfqListFields);
    logger.info('Fetching RFQs list', { role: scope.role, restricted: scope.restricted, count: data.length, summaryOnly }, 'RFQ_CONTROLLER');
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    }
    res.json({ success: true, source: storeService.isHydratedFromDB ? 'persisted' : 'in_memory', data });
  } catch (err) {
    logger.error('Error fetching RFQs list', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Every RFQ in the system, for the category manager's "All RFQs" console.
 *
 * Deliberately a separate endpoint from getRFQs rather than a query flag on
 * it: getRFQs' scoping rules are about who owns which RFQ and are expected to
 * keep evolving, whereas this view has one fixed contract — the whole
 * cross-buyer list, newest first, for a role that oversees all sourcing. The
 * route is gated to category_manager/admin, so the "no scope" here can never
 * be reached by a buyer or vendor.
 */
async function getAllRFQs(req, res, next) {
  try {
    // getRFQsPage reads this page (and its total) straight from storage. It does not read the
    // isolate's in-memory RFQ list, so a full syncRFQsFromDB here would only re-read 200 RFQ
    // records on every console load without changing the response.
    const page = Math.max(1, parseInt(req.query?.page, 10) || 1);
    const limit = (req.query && req.query.limit && Number.isInteger(Number(req.query.limit)) && Number(req.query.limit) > 0)
      ? Math.min(Number(req.query.limit), 100)
      : 50;
    const search = typeof req.query?.search === 'string' ? req.query.search : '';
    const status = typeof req.query?.status === 'string' ? req.query.status : '';
    const buyer = typeof req.query?.buyer === 'string' ? req.query.buyer : '';
    const startDate = typeof req.query?.startDate === 'string' ? req.query.startDate : '';
    const endDate = typeof req.query?.endDate === 'string' ? req.query.endDate : '';
    const skipCount = Boolean(req.query && (req.query.skipCount === 'true' || req.query.skipCount === true));

    const pageResult = await storeService.getRFQsPage({
      page,
      limit,
      search,
      status,
      buyer,
      startDate,
      endDate,
      ...(skipCount ? { skipCount: true } : {}),
    });

    const summaryOnly = req.query && (req.query.summary === 'true' || req.query.summary === true);
    let data;
    if (summaryOnly) {
      data = pageResult.rows.map((r) => ({
          id: r.id,
          rfqNumber: r.rfqNumber,
          title: r.title,
          category: r.category,
          status: r.status,
          sourcingMode: r.sourcingMode,
          budget: r.budget,
          currency: normalizeCurrencyCode(r.currency),
          ...(resolveCurrencyNameForCode(r.currency, r.currencyName)
            ? { currencyName: resolveCurrencyNameForCode(r.currency, r.currencyName) }
            : {}),
          createdAt: r.createdAt,
          deadline: r.deadline,
          targetDeliveryDate: r.targetDeliveryDate,
          deliveryLocation: r.deliveryLocation,
          quotesCount: r.quotesCount,
          buyerAccountId: r.buyerAccountId,
          buyerAccountName: r.buyerAccountName,
          assignedVendors: (r.assignedVendors || []).map((av) => ({
            id: av.id || av.vendorId,
            name: av.name || av.vendorName || av.companyName || '',
            email: av.email || av.corporateEmail || null,
            vendorId: av.vendorId || av.id,
            vendorName: av.vendorName || av.name || av.companyName || '',
            majorCategory: av.majorCategory || '',
            city: av.city || '',
            location: av.location || '',
            status: av.status,
          })),
          quotes: (r.quotes || []).map((q) => {
            const enriched = enrichQuoteVendorContact(q, r);
            return {
              id: enriched.id || `quote-${enriched.vendorId || 'v'}-${enriched.submittedAt || Date.now()}`,
              vendorId: enriched.vendorId,
              vendorName: enriched.vendorName,
              vendorEmail: enriched.vendorEmail,
              vendorPhone: enriched.vendorPhone,
              vendorCategory: enriched.vendorCategory,
              currency: normalizeCurrencyCode(enriched.currency || r.currency),
              ...(resolveCurrencyNameForCode(enriched.currency || r.currency, enriched.currencyName || r.currencyName)
                ? { currencyName: resolveCurrencyNameForCode(enriched.currency || r.currency, enriched.currencyName || r.currencyName) }
                : {}),
              unitPrice: enriched.unitPrice,
              totalPrice: enriched.totalPrice || enriched.totalAmount || enriched.unitPrice,
              totalAmount: enriched.totalAmount || enriched.totalPrice || enriched.unitPrice,
              initialUnitPrice: enriched.initialUnitPrice,
              finalUnitPrice: enriched.finalUnitPrice,
              initialQuotedPrice: enriched.initialQuotedPrice,
              finalNegotiatedPrice: enriched.finalNegotiatedPrice,
              submissionCount: enriched.submissionCount,
              hasResubmitted: enriched.hasResubmitted,
              subtotal: enriched.subtotal,
              discountPercent: enriched.discountPercent,
              discountAmount: enriched.discountAmount,
              taxableAmount: enriched.taxableAmount,
              leadTimeDays: enriched.leadTimeDays,
              warrantyYears: enriched.warrantyYears,
              complianceStatus: enriched.complianceStatus,
              paymentTerms: enriched.paymentTerms,
              remarks: enriched.remarks,
              submittedAt: enriched.submittedAt,
              lineItemQuotes: enriched.lineItemQuotes || [],
              attachments: enriched.attachments || [],
              taxRate: enriched.taxRate,
              gstPercent: enriched.gstPercent,
              taxAmount: enriched.taxAmount,
              gstAmount: enriched.gstAmount,
              taxes: enriched.taxes,
              deliveryCharges: enriched.deliveryCharges,
              aiMatchScore: enriched.aiMatchScore,
            };
          }),
        }));
    } else {
      const mode3BuyerAccount = await resolveBuyerAccountForMode3(req.user || null, pageResult.rows);
      const dbVendorMap = await hydrateVendorMasterMapForRfqs(pageResult.rows, req.user || null, mode3BuyerAccount);
      data = pageResult.rows.map((r) => {
        if (!Array.isArray(r?.followUpData?.vendors)) return stripHeavyRfqListFields(r);
        const visibilityApplied = applyBuyerVendorContactVisibility(
          { followUpData: r.followUpData, sourcingMode: r.sourcingMode, assignedVendors: r.assignedVendors, quotes: r.quotes, createdAt: r.createdAt },
          req.user || null,
          dbVendorMap,
          mode3BuyerAccount
        );
        return stripHeavyRfqListFields({ ...r, followUpData: visibilityApplied.followUpData });
      });
    }

    logger.info('Fetching all RFQs for CM console', { count: data.length, summaryOnly, page, limit, total: pageResult.total, skipCount }, 'RFQ_CONTROLLER');
    res.json({
      success: true,
      source: (pool.hasStorage() || storeService.isHydratedFromDB) ? 'persisted' : 'in_memory',
      data,
      rfqs: data,
      ...(skipCount ? {} : { total: pageResult.total, totalPages: pageResult.totalPages }),
      page: pageResult.page,
      limit: pageResult.limit,
    });
  } catch (err) {
    logger.error('Error fetching all RFQs', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * The category-matched vendor pool a category manager or buyer can invite from.
 *
 * Grants no access by itself — see storeService.candidateVendorsForRFQ.
 */
async function getVendorCandidates(req, res, next) {
  try {
    const { id } = req.params;
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const candidateLimit = (req.query && req.query.limit && Number.isInteger(Number(req.query.limit)) && Number(req.query.limit) > 0)
      ? Math.min(Number(req.query.limit), 500)
      : 100;
    let candidates = typeof storeService.candidateVendorsForRFQAsync === 'function'
      ? await storeService.candidateVendorsForRFQAsync(rfq, candidateLimit)
      : storeService.candidateVendorsForRFQ(rfq, candidateLimit);
    if (candidateLimit && Array.isArray(candidates) && candidates.length > candidateLimit) {
      candidates = candidates.slice(0, candidateLimit);
    }
    const allowUnmaskedCandidates = canAccessUnmaskedVendorContacts(req.user);
    const responseCandidates = allowUnmaskedCandidates
      ? candidates
      : candidates.map((c) =>
          isBuyerOwnedVendorEntry(c, rfq, c)
            ? c
            : { ...c, email: null, phone: null, mobile: null, mobileNumber: null, contactPerson: null }
        );
    res.json({ success: true, data: responseCandidates });
  } catch (err) {
    logger.error(`Error fetching vendor candidates for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * A category manager or buyer invites specific vendors to an RFQ.
 *
 * Only invited vendors (plus any the buyer directly added) can see, be
 * notified about, be emailed about, or quote this RFQ afterward — see
 * storeService.vendorCoversRFQ.
 */
async function inviteVendors(req, res, next) {
  try {
    const { id } = req.params;
    const { vendorIds } = req.body || {};
    if (!Array.isArray(vendorIds) || vendorIds.length === 0) {
      return res.status(400).json({ success: false, error: 'vendorIds must be a non-empty array.' });
    }
    const rfq = await storeService.getRFQByIdAsync(id);
    const maxInviteLimit = MAX_INVITE_VENDORS_PER_REQUEST;
    const uniqueVendorIds = Array.from(new Set(vendorIds.filter(Boolean)));
    if (uniqueVendorIds.length === 0) {
      return res.status(400).json({ success: false, error: 'vendorIds must be a non-empty array.' });
    }
    if (uniqueVendorIds.length > maxInviteLimit) {
      return res.status(400).json({ success: false, error: 'Maximum of ' + maxInviteLimit + ' vendors can be invited per invitation.' });
    }
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const result = await storeService.inviteVendorsToRFQ(id, uniqueVendorIds, req.user && req.user.email, {
      actorRole: (req.user && req.user.role) || null,
    });
    if (!result) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const role = req.user && req.user.role;
    res.json({
      success: true,
      data: await applyRfqVisibilityWithMasterContacts(result.updatedRFQ, role, req.user || null),
      invitedCount: result.invitedCount,
      excludedCount: result.excludedCount || 0,
      excludedVendors: result.excludedVendors || [],
      provisionedCount: result.provisionedCount || 0,
      provisioningErrors: result.provisioningErrors || [],
    });
  } catch (err) {
    logger.error(`Error inviting vendors to RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Buyer-facing alias for inviting existing buyer-directory vendors to an owned RFQ.
 */
async function assignBuyerVendors(req, res, next) {
  return inviteVendors(req, res, next);
}

/**
 * Validate vendor candidates against RFQ category before shortlisting.
 * Excludes category mismatched vendors and dispatches profile update emails.
 */
async function validateVendorCategories(req, res, next) {
  try {
    const { id } = req.params;
    const { vendorIds } = req.body || {};
    if (!Array.isArray(vendorIds) || vendorIds.length === 0) {
      return res.status(400).json({ success: false, error: 'vendorIds must be a non-empty array.' });
    }
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    // Every ID must match a real vendor record. An unknown ID is refused, not shortlisted
    // as an empty stand-in record.
    const resolvedVendors = vendorIds.map((vid) => storeService.getVendorById(vid, 'all'));
    const unknownVendorIds = vendorIds.filter((vid, index) => !resolvedVendors[index]).map((vid) => String(vid));
    if (unknownVendorIds.length > 0) {
      return res.status(400).json({
        success: false,
        error: `These vendor IDs are not in the vendor directory: ${unknownVendorIds.join(', ')}.`,
        unknownVendorIds,
      });
    }
    const result = storeService.validateAndShortlistVendors(rfq, resolvedVendors, req.user && req.user.email);
    res.json({
      success: true,
      shortlisted: result.shortlisted,
      excluded: result.excluded,
      // Only the audit trail is written here. No profile-update email is sent by this call.
      message: result.excluded.length > 0
        ? `${result.excluded.length} vendor(s) have category mismatches and were excluded from the shortlist.`
        : 'All vendors match RFQ category.',
    });
  } catch (err) {
    logger.error(`Error validating vendor categories for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Buyer-triggered email requesting a vendor to update their category details.
 * Useful during RFQ creation when a vendor's registered category does not match
 * the required category of the RFQ line items.
 */
async function requestVendorCategoryUpdate(req, res, next) {
  try {
    const validation = validatePayload(VALIDATION_SCHEMAS.requestVendorCategoryUpdate, req.body || {});
    if (!validation.isValid) {
      return res.status(400).json({
        success: false,
        error: 'Category update request contains invalid fields.',
        details: validation.errors,
      });
    }
    const { vendorId, vendorEmail, vendorName, rfqCategory, rfqTitle, rfqNumber } = validation.sanitizedData;
    if (!vendorId && !vendorEmail) {
      return res.status(400).json({
        success: false,
        error: 'Provide a vendor ID or a valid vendor email address.',
      });
    }
    const idempotencyKey = validation.sanitizedData.idempotencyKey || crypto.randomUUID();
    let vendor = vendorId
      ? await storeService.getVendorByIdWithDBFallback(vendorId, 'all', { fresh: true })
      : null;
    if (!vendor && vendorEmail) {
      vendor = await storeService.getVendorByIdWithDBFallback(vendorEmail, 'all', { fresh: true });
    }
    const targetEmail = String((vendor && vendor.email) || vendorEmail || '').trim();
    if (!targetEmail || !EMAIL_REGEX.test(targetEmail)) {
      return res.status(400).json({ success: false, error: 'Target vendor email or valid vendorId with a valid email address is required.' });
    }

    const buyerAccount = req.user && req.user.email ? await storeService.getBuyerAccountByEmail(req.user.email) : null;
    const rawBuyerName = buyerAccount ? (buyerAccount.companyName || buyerAccount.name) : (req.user ? req.user.name : 'Buyer');
    const buyerName = String(rawBuyerName || '').trim() || 'Buyer';
    const rawBuyerEmail = (buyerAccount && buyerAccount.corporateEmail) || (req.user ? req.user.email : '');
    const buyerEmail = EMAIL_REGEX.test(String(rawBuyerEmail).trim()) ? String(rawBuyerEmail).trim() : null;

    const rawVendorName = (vendor && (vendor.name || vendor.contactPerson)) || vendorName || '';
    const targetVendorName = String(rawVendorName).trim() || 'Supplier';
    const rawCurrentCategory = (vendor && (vendor.majorCategory
      || (Array.isArray(vendor.minorCategories) ? vendor.minorCategories.join(', ') : '')))
      || '';
    const targetCurrentCategory = String(rawCurrentCategory).trim() || 'Not specified';

    const safeRfqNumber = String(rfqNumber || '').trim() || 'NEW-RFQ';
    const safeRfqTitle = String(rfqTitle || '').trim() || 'Procurement Requisition';
    const safeRfqCategory = String(rfqCategory || '').trim() || 'Required Procurement Category';

    const deliveryContext = {
      vendorId: vendor ? vendor.id : vendorId || null,
      rfqNumber: safeRfqNumber,
      operation: 'request-vendor-category-update',
      recipientPresent: true,
    };
    const notificationPayload = {
      recipientEmail: targetEmail,
      rfqNumber: safeRfqNumber,
      rfqTitle: safeRfqTitle,
      rfqCategory: safeRfqCategory,
      vendorName: targetVendorName,
      vendorCurrentCategory: targetCurrentCategory,
      buyerAccountName: buyerName,
      buyerEmail,
      vendorId: vendor ? vendor.id : vendorId || null,
    };
    let deliveryStatus = 'sent';
    let outboxId = null;
    if (pool.hasStorage()) {
      let queuedEvent;
      try {
        queuedEvent = await eventOutboxService.enqueueEventOutbox(
          EVENT_OUTBOX_TYPES.VENDOR_CATEGORY_UPDATE_EMAIL,
          idempotencyKey,
          notificationPayload
        );
        if (!queuedEvent?.id || typeof queuedEvent.status !== 'string') {
          throw new Error('The vendor category update event was not confirmed as persisted.');
        }
        outboxId = queuedEvent.id;
      } catch (enqueueError) {
        logger.error('Vendor category update email intent could not be persisted', {
          error: enqueueError,
          eventType: EVENT_OUTBOX_TYPES.VENDOR_CATEGORY_UPDATE_EMAIL,
          idempotencyKey,
          ...deliveryContext,
        }, 'RFQ_CONTROLLER');
        return res.status(503).json({
          success: false,
          error: RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED,
          retryable: true,
        });
      }

      if (queuedEvent.status === 'completed') {
        deliveryStatus = 'sent';
      } else {
        deliveryStatus = 'queued';
        try {
          const dispatch = await eventOutboxService.dispatchDueEventOutboxJobs(1, [queuedEvent.id]);
          if (dispatch.completedIds?.includes(queuedEvent.id)) {
            deliveryStatus = 'sent';
          } else if (dispatch.dead > 0 || dispatch.authUnavailable) {
            return res.status(503).json({
              success: false,
              outboxId,
              error: dispatch.authUnavailable
                ? RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_PROVIDER_UNAVAILABLE
                : RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED,
              retryable: dispatch.dead === 0,
            });
          }
        } catch (dispatchError) {
          logger.error('Immediate vendor category update dispatch failed; durable retry remains scheduled', {
            error: dispatchError,
            eventType: EVENT_OUTBOX_TYPES.VENDOR_CATEGORY_UPDATE_EMAIL,
            outboxId: queuedEvent.id,
            ...deliveryContext,
          }, 'RFQ_CONTROLLER');
        }
      }
    } else {
      try {
        const delivery = await vendorCategoryUpdateNotificationService.sendVendorCategoryUpdateNotification(notificationPayload);
        if (!delivery?.sent) {
          logger.warn('Vendor category update email was not accepted by a provider', {
            ...deliveryContext,
            deliveryResultPresent: Boolean(delivery),
          }, 'RFQ_CONTROLLER');
          return res.status(503).json({
            success: false,
            error: RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED,
            retryable: true,
          });
        }
      } catch (deliveryError) {
        logger.error('Vendor category update email provider request failed', {
          error: deliveryError,
          ...deliveryContext,
        }, 'RFQ_CONTROLLER');
        return res.status(503).json({
          success: false,
          error: RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED,
          retryable: true,
        });
      }
    }

    if (typeof storeService.recordAuditEntry === 'function') {
      storeService.recordAuditEntry({
        actor: req.user ? req.user.email : 'system',
        actorType: 'buyer',
        action: 'vendor_category_update_requested',
        target: targetEmail,
        details: {
          vendorId: vendor ? vendor.id : vendorId,
          rfqCategory,
          vendorCurrentCategory: targetCurrentCategory,
          deliveryStatus,
        },
      });
    } else if (typeof storeService.addAuditLog === 'function') {
      storeService.addAuditLog({
        userEmail: req.user ? req.user.email : 'buyer',
        action: `Requested category update from vendor ${targetVendorName} (${targetEmail}) for RFQ ${rfqNumber || 'NEW-RFQ'}`,
        rfqNumber: rfqNumber || undefined,
      });
    }

    return res.status(deliveryStatus === 'queued' ? 202 : 200).json({
      success: true,
      deliveryStatus,
      ...(outboxId ? { outboxId } : {}),
      message: deliveryStatus === 'queued'
        ? RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_QUEUED
        : RFQ_NOTIFICATION_MESSAGES.VENDOR_CATEGORY_UPDATE_EMAIL_SENT,
    });
  } catch (err) {
    logger.error('Failed to request vendor category update', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * One RFQ, by RFQ number or row id.
 *
 * A hit on another buyer's RFQ returns the same 404 as an id that does not
 * exist, so the response cannot be used to probe what other buyers have
 * raised.
 */
async function getRFQById(req, res, next) {
  try {
    const { id } = req.params;
    logger.info(`Fetching RFQ by ID: ${id}`, { id }, 'RFQ_CONTROLLER');
    let rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      logger.warn(`RFQ not found for ID: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const role = req.user && req.user.role;
    const mode = String(rfq.sourcingMode || '');
    if (role !== 'vendor' && (!Array.isArray(rfq.assignedVendors) || rfq.assignedVendors.length === 0) && typeof storeService.autoAssignVendorsFromDB === 'function' && !isD1Overloaded()) {
      try {
        rfq = await storeService.autoAssignVendorsFromDB(rfq);
      } catch (assignErr) {
        logger.warn('Auto-assignment on RFQ view failed', { id, error: assignErr.message }, 'RFQ_CONTROLLER');
      }
    }
    let data = role === 'vendor'
      ? applyQuotesVisibility(rfq, role, req.user || null)
      : await applyRfqVisibilityWithMasterContacts(rfq, role, req.user || null);
    if (role === 'vendor') {
      const vendorRecord = (req && req._resolvedVendor) || (await resolveVendorForUser(req.user));
      const buyerAccountMap = await hydrateBuyerAccountsForVendorPrivacy(data, vendorRecord);
      data = applyVendorBuyerPrivacy(data, vendorRecord, buyerAccountMap);
    }
    res.json({ success: true, data });
  } catch (err) {
    logger.error(`Error fetching RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Create an RFQ owned by the signed-in buyer's account.
 */
async function createRFQ(req, res, next) {
  let requestingBuyerAccount = null;
  let initialFreeRFQsRemaining = null;
  try {
    const body = req.body || {};

    // Validated against the centralized schema at the entry boundary so a
    // malformed RFQ never reaches the store. deliveryLocation/deliveryPincode
    // are required here: vendors price freight against the destination, and a
    // quote raised without it can't be compared against one that has it.
    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.createRFQ, body);
    if (!isValid) {
      logger.warn('Failed to create RFQ: payload validation failed', { errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    // Every line item must be complete. The form asks for the same fields, and a vendor cannot
    // quote against a row that leaves any of them out.
    const rawLineItems = Array.isArray(body.extractedEntities) ? body.extractedEntities : body.lineItems || [];
    const lineItems = rawLineItems.map((item) => {
      const qty = Number(item?.quantity) || 0;
      const rawUnit = typeof item?.unit === 'string' ? item.unit.trim() : '';
      return {
        ...item,
        unit: rawUnit || (qty > 0 ? 'Nos' : rawUnit),
      };
    });
    const lineItemValidation = validateRFQLineItemsForCreate(lineItems);
    if (!lineItemValidation.isValid) {
      logger.warn('Failed to create RFQ: line item validation failed', { errors: lineItemValidation.errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({
        success: false,
        error: Object.values(lineItemValidation.errors)[0],
        fieldErrors: lineItemValidation.errors,
      });
    }

    if (isPastDate(body.targetDeliveryDate)) {
      logger.warn('Failed to create RFQ: targetDeliveryDate is in the past', { targetDeliveryDate: body.targetDeliveryDate }, 'RFQ_CONTROLLER');
      return res.status(400).json({
        success: false,
        error: 'Target date cannot be earlier than today.',
        fieldErrors: { targetDeliveryDate: 'Target date cannot be earlier than today.' },
      });
    }

    await rfqIngestionService.ensureTaxonomyLoaded();

    const declaredMajor = (body.category || body.majorCategory || '').trim();
    const declaredMinor = (body.minorCategory || '').trim();
    if (declaredMajor && declaredMajor !== 'All Categories') {
      const canonical = rfqIngestionService.canonicalMajor(declaredMajor);
      if (!canonical) {
        logger.warn(`Failed to create RFQ: invalid major category "${declaredMajor}"`, {}, 'RFQ_CONTROLLER');
        return res.status(400).json({
          success: false,
          error: `Invalid major category: "${declaredMajor}". Must exist in category master.`,
          fieldErrors: { category: `Invalid major category: "${declaredMajor}"` },
        });
      }
      body.category = canonical;
      if (body.majorCategory) body.majorCategory = canonical;
    } else if (declaredMajor === 'All Categories') {
      // All Categories is a complete choice that means no category. It is stored blank, as it always was.
      body.category = '';
      if (body.majorCategory) body.majorCategory = '';
    }
    if (declaredMinor) {
      if (!declaredMajor) {
        return res.status(400).json({
          success: false,
          error: `Cannot set minor category "${declaredMinor}" without a valid major category.`,
          fieldErrors: { minorCategory: `Major category required for "${declaredMinor}"` },
        });
      }
      if (declaredMajor !== 'All Categories' && !rfqIngestionService.isMinorUnderMajor(body.category || declaredMajor, declaredMinor)) {
        logger.warn(`Failed to create RFQ: invalid category combination ("${declaredMajor}" / "${declaredMinor}")`, {}, 'RFQ_CONTROLLER');
        return res.status(400).json({
          success: false,
          error: `Invalid category combination: minor category "${declaredMinor}" does not belong to major category "${declaredMajor}".`,
          fieldErrors: { minorCategory: `Minor category "${declaredMinor}" does not belong to "${declaredMajor}"` },
        });
      }
    }

    for (let idx = 0; idx < lineItems.length; idx++) {
      const item = lineItems[idx];
      if (!item) continue;
      if (isPastDate(item.targetDate)) {
        logger.warn('Failed to create RFQ: line item targetDate is in the past', { targetDate: item.targetDate }, 'RFQ_CONTROLLER');
        return res.status(400).json({
          success: false,
          error: 'Target date cannot be earlier than today.',
          fieldErrors: { targetDate: 'Target date cannot be earlier than today.' },
        });
      }
      const major = (item.majorCategory || '').trim();
      const minor = (item.minorCategory || item.category || '').trim();
      if (major && major !== 'All Categories') {
        const canonical = rfqIngestionService.canonicalMajor(major);
        if (!canonical) {
          logger.warn(`Failed to create RFQ: invalid major category "${major}" on line item ${idx + 1}`, {}, 'RFQ_CONTROLLER');
          return res.status(400).json({
            success: false,
            error: `Line item ${idx + 1} has an invalid major category: "${major}". Please select a valid category from the master.`,
            fieldErrors: { [`lineItems[${idx}].majorCategory`]: `Invalid major category: "${major}"` },
          });
        }
        item.majorCategory = canonical;
      } else if (major === 'All Categories') {
        // Stored blank, as it always was: the row is not narrowed to a category.
        item.majorCategory = '';
      }
      if (minor) {
        // Validation guarantees a real major category on any row that names a minor one.
        const effectiveLineMajor = item.majorCategory;
        if (!rfqIngestionService.isMinorUnderMajor(effectiveLineMajor, minor)) {
          logger.warn(`Failed to create RFQ: invalid category combination ("${effectiveLineMajor}" / "${minor}") on line item ${idx + 1}`, {}, 'RFQ_CONTROLLER');
          return res.status(400).json({
            success: false,
            error: `Line item ${idx + 1} has an invalid category combination: "${minor}" does not belong to "${effectiveLineMajor}".`,
            fieldErrors: { [`lineItems[${idx}].minorCategory`]: `Minor category "${minor}" does not belong to "${effectiveLineMajor}"` },
          });
        }
      }
    }

    // Resolved server-side from the authenticated session, never trusted from
    // the request body, so the RFQ is attributed to whoever is actually
    // logged in rather than a client-supplied or globally-shared value.
    // ensureBuyerAccountForUser creates the account for a buyer who has none
    // (e.g. bulk-imported) so the RFQ is never saved without an owner and
    // left invisible in their own list. Non-buyers keep the plain lookup.
    requestingBuyerAccount = req.user
      ? (await storeService.ensureBuyerAccountForUser(req.user)) ||
      (await storeService.getBuyerAccountByEmail(req.user.email))
      : null;
    initialFreeRFQsRemaining = typeof requestingBuyerAccount?.remainingFreeRFQs === 'number'
      ? requestingBuyerAccount.remainingFreeRFQs
      : null;

    // Version Logic: If an RFQ is raised through the email gateway / RFQ email ID,
    // it should be assigned to V0 by default, or the buyer's active subscribed version (V1, V2, or V3).
    // Otherwise, it automatically goes to V0.
    if (body.source === 'email_gateway' || !body.sourcingMode) {
      body.sourcingMode = resolveBuyerSourcingMode(requestingBuyerAccount, body.sourcingMode);
    } else if (body.sourcingMode) {
      const normalizedKey = String(body.sourcingMode).trim().toLowerCase();
      body.sourcingMode = RFQ_MODE_MAP[normalizedKey] || body.sourcingMode;
    }

    const effectiveMode = String(body.sourcingMode || 'mode_0').trim().toLowerCase();
    const isMode0 = effectiveMode === 'mode_0' || effectiveMode === 'v0' || effectiveMode === 'version_0';
    const isBuyerRole = !req.user?.role || req.user.role === 'buyer';
    const rawNotifMode = String(body.notificationMode || '').trim().toLowerCase();
    body.notificationMode = !isMode0 && isBuyerRole && rawNotifMode === 'fast' ? 'fast' : 'normal';
    if (isMode3SourcingMode(effectiveMode)) {
      body.mode3ProcucevDispatchPolicy = normalizeMode3DispatchPolicy(body.mode3ProcucevDispatchPolicy);
    } else {
      delete body.mode3ProcucevDispatchPolicy;
    }

    // Server-side re-validation of the buyer's subscription entitlement —
    // mirrors the vendor download-quota check below (generateEmailPreview).
    // The frontend already gates on the same rules (store.tsx's addNewRFQ) for
    // a fast, friendly error; this is what actually stops a buyer who calls
    // this endpoint directly from bypassing the trial limit or a mode their
    // plan doesn't include. Skipped entirely when the caller has no resolved
    // buyer-account record at all (e.g. admin/CM-raised RFQs) — there is no
    // subscription to enforce against.
    if (requestingBuyerAccount) {
      const isTrueUnlimited =
        hasExplicitUnlimitedRfqAccess(requestingBuyerAccount) ||
        hasExplicitUnlimitedRfqAccess(req.user);
      const activePaidPlan = resolveActivePaidBuyerPlan(requestingBuyerAccount);
      const plan = activePaidPlan || requestingBuyerAccount.subscriptionPlan || 'free_trial';
      const entitledModes = getEntitledRfqCreationModes(requestingBuyerAccount);
      const requestedMode = normalizeSourcingMode(body.sourcingMode) || RFQ_MODES.MODE_0;
      const isV0 = requestedMode === RFQ_MODES.MODE_0;

      // Enterprise QUA – V0 (Free Starter Trial) is universally available to all accounts (0 credits consumed).
      // Entitlement check is NEVER applied to V0 (always allowed). Only enforced for V1 / V2 / V3 unless
      // account has explicit unlimited access, an active paid tier, free credits (> 0), or an active scoped trial.
      if (!isV0 && !isTrueUnlimited && !entitledModes.includes(requestedMode)) {
        if (!activePaidPlan) {
          logger.warn(
            'Rejected RFQ creation: free trial RFQ credits exhausted for uncovered mode',
            { plan, requestedMode, remainingFreeRFQs: requestingBuyerAccount.remainingFreeRFQs },
            'RFQ_CONTROLLER'
          );
          return res.status(403).json({
            success: false,
            code: 'FREE_RFQ_CREDITS_EXHAUSTED',
            error: RFQ_CREATION_ERRORS.FREE_CREDITS_EXHAUSTED,
          });
        }
        logger.warn(
          `Rejected RFQ creation: ${plan} plan does not include ${requestedMode}`,
          { plan, requestedMode },
          'RFQ_CONTROLLER'
        );
        return res.status(403).json({
          success: false,
          error: `Your ${plan} subscription does not include ${requestedMode}. Upgrade to unlock it.`,
        });
      }

      // Concurrency and atomic credit deduction are enforced inside
      // createRFQDurably's transaction so two simultaneous requests with
      // remainingFreeRFQs === 1 cannot both succeed or push credits below 0.
    }

    // Generated from the line items the buyer confirmed, so the summary
    // always describes what was actually dispatched. A model or network
    // failure here must not block RFQ creation — buildRFQSummary already
    // falls back to a deterministic summary rather than throwing.
    const aiSummary = await rfqSummaryService.buildRFQSummary(
      { ...body, extractedEntities: lineItems },
      { orgName: (req.user && req.user.orgName) || '' }
    );

    logger.info(`Creating new RFQ: ${body.title}`, { title: body.title, category: body.category, budget: body.budget }, 'RFQ_CONTROLLER');

    const buyerAcknowledgementRecipient = req.user && req.user.email ? req.user.email : body.sourceEmail;
    // Per-RFQ immediate acknowledgement emails are disabled for portal-created RFQs.
    // Buyers who create > 5 portal RFQs in one IST calendar day receive a single
    // consolidated daily summary email instead. Inbound email_gateway acknowledgements
    // are handled separately inside emailGatewayService.js and remain untouched.
    // The gateway notification goes to the request's own target, or to the configured intake
    // mailbox (EMAIL_GATEWAY_ADDRESS). With neither, nothing is sent and nothing is invented.
    const shouldSendGatewayNotification = body.source === 'email_gateway' || Boolean(body.targetGatewayEmail);
    const gatewayRecipient = String(body.targetGatewayEmail || EMAIL_GATEWAY_CONFIG.GATEWAY_ADDRESS || '').trim();
    if (shouldSendGatewayNotification && !gatewayRecipient) {
      // Stop before the RFQ is saved. The notification is queued together with the RFQ, so saving
      // without it would leave a record that the caller was told never went out.
      logger.warn('RFQ creation stopped: a gateway notification was requested, but no gateway address is configured', { source: body.source }, 'RFQ_CONTROLLER');
      return res.status(503).json({
        success: false,
        status: 'not_configured',
        error: RFQ_CREATION_ERRORS.GATEWAY_ADDRESS_NOT_CONFIGURED,
      });
    }
    const gatewayNotificationTarget = shouldSendGatewayNotification && gatewayRecipient && pool.hasStorage()
      ? {
        recipientEmail: gatewayRecipient,
        sourceEmail: body.sourceEmail || (req.user && req.user.email) || null,
      }
      : null;
    const resolvedCreateCurrency = normalizeCurrencyCode(body.currency || body.currencyCode);
    const resolvedCreateCurrencyName = resolveCurrencyNameForCode(resolvedCreateCurrency, body.currencyName);
    const created = await storeService.createRFQDurably({
      ...body,
      currency: resolvedCreateCurrency,
      ...(resolvedCreateCurrencyName ? { currencyName: resolvedCreateCurrencyName } : {}),
      extractedEntities: lineItems,
      aiSummary,
      ...(buyerAcknowledgementRecipient ? { buyerEmail: buyerAcknowledgementRecipient } : {}),
      ...(req.user && req.user.name ? { raisedByName: req.user.name } : {}),
      creationAcknowledgementRequested: false,
      ...(gatewayNotificationTarget ? { gatewayNotificationTarget } : {}),
    }, requestingBuyerAccount);

    // createRFQ counts matched Procucev vendors against the capped in-memory
    // vendor subset, which undercounts (often to 0) once the directory grows
    // past the bootstrap page — the cause of the RFQ success popup showing
    // "0" matched Procucev vendors for V2/V3. Recompute from the database so
    // the popup's "Mode & Vendors" figure reflects the whole directory.
    const createdMode = String(created.sourcingMode || '');
    const createdIsV0 = createdMode === 'mode_0' || createdMode === 'v0' || createdMode === 'version_0';

    let finalRFQ = created;
    if (createdIsV0) {
      // V0 reaches ONLY the Procucev network. createRFQ matched against the
      // capped in-memory vendor subset, which assigns zero at scale — so pull
      // the real category-matched public vendors from the DB and assign them.
      // This sets assignedVendors AND procucevVendorCount to the real invited
      // count, so the success modal, buyer panel and CM tabs all agree (and the
      // inflated directory tally is never shown for V0).
      try {
        // notifyShortfall: a minor category with fewer network vendors than the target is reported to the
        // Procucev team from this path too, not only from the email gateway and the other modes.
        finalRFQ = await storeService.augmentV0AssignmentsFromDB(created, { notifyShortfall: true });
      } catch (err) {
        logger.warn('Could not apply DB-backed V0 vendor assignment', { error: err.message }, 'RFQ_CONTROLLER');
      }
    } else {
      // Mode 2 and Mode 3 top up from the database on every create, so each minor reaches its target
      // even when the in-memory pass already assigned some vendors. Mode 1 keeps the original rule:
      // only when nothing is assigned, so an explicit roster list is never topped up.
      const createdIsV1 = createdMode === 'mode_1' || createdMode === 'v1' || createdMode === 'version_1';
      const needsTopUp = !createdIsV1 || !Array.isArray(finalRFQ.assignedVendors) || finalRFQ.assignedVendors.length === 0;
      if (needsTopUp && typeof storeService.autoAssignVendorsFromDB === 'function') {
        try {
          finalRFQ = await storeService.autoAssignVendorsFromDB(finalRFQ || created, {
            notifyShortfall: true,
          });
        } catch (err) {
          logger.warn('Could not apply DB-backed vendor auto-assignment', { error: err.message }, 'RFQ_CONTROLLER');
        }
      }

      // V2/V3 expand into the whole public network — recompute the available
      // Procucev count from the DB so the popup figure is not undercounted by
      // the capped in-memory subset.
      try {
        const dbCount = await storeService.resolveProcucevVendorCountFromDB(finalRFQ);
        if (typeof dbCount === 'number' && dbCount > (finalRFQ.procucevVendorCount || 0)) {
          const previousCount = finalRFQ.procucevVendorCount || 0;
          finalRFQ.procucevVendorCount = dbCount;
          try {
            await storeService.persistRFQDurably(finalRFQ);
          } catch (persistError) {
            finalRFQ.procucevVendorCount = previousCount;
            logger.warn('Could not persist DB-backed RFQ vendor count; keeping the last saved value', {
              rfqNumber: finalRFQ.rfqNumber,
              error: persistError.message,
            }, 'RFQ_CONTROLLER');
          }
        }
      } catch (err) {
        logger.warn('Could not resolve DB-backed Procucev vendor count', { error: err.message }, 'RFQ_CONTROLLER');
      }
    }

    // Real notification to the gateway mailbox resolved above. No resolved mailbox means no send.
    if (shouldSendGatewayNotification && gatewayRecipient && !pool.hasStorage()) {
      trackBackgroundRfqEmail(
        () => mailerService.sendRequisitionNotificationEmail(
          gatewayRecipient,
          finalRFQ,
          body.sourceEmail || (req.user && req.user.email)
        ),
        'Failed to deliver RFQ gateway notification email',
        finalRFQ.rfqNumber
      );
    } else if (gatewayNotificationTarget) {
      logger.info('RFQ gateway email intent persisted with RFQ creation', {
        rfqId: finalRFQ.id,
        rfqNumber: finalRFQ.rfqNumber,
        eventType: EVENT_OUTBOX_TYPES.RFQ_GATEWAY_NOTIFICATION_EMAIL,
      }, 'RFQ_CONTROLLER');
    }

    try {
      await storeService.confirmRfqPersisted(finalRFQ);
    } catch (persistErr) {
      logger.warn('Initial RFQ DB confirmation caught non-fatal warning', { error: persistErr.message }, 'RFQ_CONTROLLER');
    }

    const remainingFreeRFQs = typeof requestingBuyerAccount?.remainingFreeRFQs === 'number'
      ? requestingBuyerAccount.remainingFreeRFQs
      : null;
    const consumedFreeTrial = initialFreeRFQsRemaining !== null
      && remainingFreeRFQs !== null
      && remainingFreeRFQs < initialFreeRFQsRemaining;

    if (remainingFreeRFQs !== null) {
      finalRFQ.remainingFreeRFQs = remainingFreeRFQs;
    }

    const responseRfq = await applyRfqVisibilityWithMasterContacts(finalRFQ, req.user && req.user.role, req.user || null);
    res.status(201).json({
      success: true,
      data: responseRfq,
      remainingFreeRFQs,
      consumedFreeTrial,
    });
  } catch (err) {
    // A 4xx is a rule the caller broke (for example, exhausted free credits). The error handler
    // answers it, so it is logged here as a warning rather than an error.
    const isClientError = Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 500;
    logger[isClientError ? 'warn' : 'error']('Error creating RFQ', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Classify raw extracted BOQ/email rows into review-ready RFQ line items.
 *
 * This is the server half of AI ingestion: the client extracts rows from the
 * document, this endpoint normalises and categorises them, and the wizard renders
 * the returned draft for the buyer to confirm before dispatch.
 */
async function ingestRFQ(req, res, next) {
  try {
    const body = req.body || {};

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.ingestRFQ, body);
    if (!isValid) {
      logger.warn('Failed to ingest RFQ: payload validation failed', { errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    const { draft, classification } = await rfqIngestionService.buildRFQDraft(body);

    // An upload that yielded nothing usable is a failed ingestion, not an empty
    // success: returning 422 lets the wizard keep the buyer on the upload step.
    if (classification.accepted === 0) {
      logger.warn('RFQ ingestion produced no usable line items', classification, 'RFQ_CONTROLLER');
      return res.status(422).json({
        success: false,
        error: 'No usable line items could be extracted. Check that the document has a description column.',
        classification,
      });
    }

    logger.info(`RFQ ingestion complete: ${classification.accepted} line items`, classification, 'RFQ_CONTROLLER');
    res.json({ success: true, data: draft, classification });
  } catch (err) {
    logger.error('Error ingesting RFQ line items', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Report the autonomous mailbox gateway's state.
 *
 * Diagnostic, and readable by any signed-in user: the buyer needs to know which
 * address to forward requisitions to and whether anything is being watched.
 * Credentials are never part of the payload.
 */
async function getEmailGatewayStatus(req, res, next) {
  try {
    const status = await emailGatewayService.getStatus();
    return res.json({ success: true, data: status });
  } catch (err) {
    logger.error('Error reading email gateway status', err, 'RFQ_CONTROLLER');
    return next(err);
  }
}

/**
 * Check the mailbox now rather than waiting for the next interval.
 *
 * Exists because a two-minute poll makes the feature untestable by hand. The
 * ingestion ledger still de-duplicates, so pressing this repeatedly cannot raise
 * the same requisition twice.
 */
async function pollEmailGateway(req, res, next) {
  try {
    const result = await emailGatewayService.pollOnce();

    if (result.skipped) {
      // Not a fault: the gateway is off, unconfigured, or a check is already
      // running. A 409 lets the UI explain rather than report a failure.
      return res.status(409).json({ success: false, error: result.reason });
    }
    if (result.error) {
      return res.status(502).json({ success: false, error: result.error });
    }

    logger.info(
      `Manual mailbox check by ${req.user && req.user.email}: ${result.ingested} of ${result.considered} ingested`,
      { considered: result.considered, ingested: result.ingested, pending: result.pending },
      'RFQ_CONTROLLER'
    );
    return res.json({ success: true, data: result });
  } catch (err) {
    logger.error('Error polling the email gateway', err, 'RFQ_CONTROLLER');
    return next(err);
  }
}

/**
 * Extract RFQ line items from an uploaded document using Gemini, then classify
 * them through the same ingestion pipeline the manual path uses.
 *
 * A failed or empty extraction is not a server error — it is an expected outcome
 * that the wizard handles by inviting the buyer to key the line items instead.
 * The response therefore always carries a machine-readable `reason` so the UI can
 * explain precisely what happened (no API key, unreadable file, nothing found).
 */
async function extractRFQFromDocument(req, res, next) {
  // Staged document (if any) is a transient R2 object this request owns end
  // to end — always cleaned up, whether extraction succeeds, fails, or throws.
  let stagedKey = null;
  try {
    const body = req.body || {};

    logger.info(
      `[RFQ_CONTROLLER] Received document extraction request for "${body.fileName || 'unnamed'}"`,
      {
        fileName: body.fileName || null,
        mimeType: body.mimeType || null,
        hasInlineData: Boolean(body.inlineData),
        hasFileKey: Boolean(body.fileKey),
        hasDocumentText: Boolean(body.documentText),
        documentTextLength: body.documentText ? body.documentText.length : 0,
        userEmail: req.user?.email || 'anonymous',
      },
      'RFQ_CONTROLLER'
    );

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.extractRFQ, body);
    if (!isValid) {
      logger.warn('Document extraction rejected: payload validation failed', { errors, fileName: body.fileName }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    let inlineData = body.inlineData;
    if (body.fileKey) {
      stagedKey = body.fileKey;
      // One buffer, read once. The base64 string below is the only encoded
      // copy that ever exists for this request — everything upstream of it
      // (the browser upload, the staging write) moved raw bytes, never base64.
      const buffer = await extractionStagingService.load(body.fileKey);
      if (!buffer) {
        logger.warn('Document extraction rejected: staged document not found', { fileName: body.fileName, fileKey: body.fileKey }, 'RFQ_CONTROLLER');
        return res.status(422).json({
          success: false,
          reason: 'NO_CONTENT',
          error: EXTRACTION_REASON_MESSAGES.NO_CONTENT || EXTRACTION_REASON_MESSAGES.AI_FAILED,
        });
      }
      logger.info(
        `[RFQ_CONTROLLER] Staged document loaded from storage (${buffer.length} bytes)`,
        { fileName: body.fileName, fileKey: body.fileKey, sizeBytes: buffer.length },
        'RFQ_CONTROLLER'
      );
      inlineData = buffer.toString('base64');
    }

    // A buyer uploading their own .eml through the authenticated web app is a
    // different trust path from the IMAP gateway's inbound mail (see
    // emailGatewayService.resolveSenderAuthorisation) — the session itself is
    // the authorization here, so this reuses prepareEmailForExtraction's real
    // MIME parsing without the gateway's sender-allow-list check.
    let extractionInput = {
      documentText: body.documentText,
      spreadsheetData: body.spreadsheetData,
      inlineData,
      mimeType: body.mimeType,
      fileName: body.fileName,
    };
    let sourceEmail;
    let emailSubject;
    const isEmail =
      emailIngestionService.isEmailFileName(body.fileName) ||
      emailIngestionService.isOutlookMsgFileName(body.fileName);

    if (isEmail) {
      const prepared = await emailIngestionService.prepareEmailForExtraction({
        fileName: body.fileName,
        content: inlineData,
      });
      if (prepared.status !== EMAIL_INGESTION_STATUS.READY) {
        logger.warn(
          `Email upload could not be prepared for extraction (${prepared.status})`,
          { fileName: body.fileName, status: prepared.status },
          'RFQ_CONTROLLER'
        );
        return res.status(422).json({
          success: false,
          reason: prepared.status,
          error: EXTRACTION_REASON_MESSAGES[prepared.status] || EXTRACTION_REASON_MESSAGES.AI_FAILED,
        });
      }
      extractionInput = prepared.extractionInput;
      sourceEmail = prepared.message.fromAddress;
      emailSubject = prepared.message.subject;
      logger.info(
        `[RFQ_CONTROLLER] Email document prepared for extraction: from=${sourceEmail}`,
        { fileName: body.fileName, sourceEmail },
        'RFQ_CONTROLLER'
      );
    }

    logger.info(
      `[RFQ_CONTROLLER] Dispatching document "${body.fileName || 'unnamed'}" to Gemini extraction pipeline`,
      { fileName: body.fileName, mimeType: extractionInput.mimeType },
      'RFQ_CONTROLLER'
    );

    const extraction = await geminiService.extractLineItems(extractionInput);

    if (extraction.status !== geminiService.EXTRACTION_STATUS.SUCCESS) {
      logger.warn(
        `Document extraction produced no line items (${extraction.status})`,
        { fileName: body.fileName, status: extraction.status, detail: extraction.error },
        'RFQ_CONTROLLER'
      );
      return res.status(422).json({
        success: false,
        reason: extraction.status,
        error: EXTRACTION_REASON_MESSAGES[extraction.status] || EXTRACTION_REASON_MESSAGES.AI_FAILED,
        // The real underlying cause (model/key/parse failure), surfaced for
        // debugging. The friendly `error` above is still what the banner leads
        // with; `detail` is shown beneath it so the actual reason is visible.
        ...(extraction.error ? { detail: extraction.error } : {}),
      });
    }

    logger.info(
      `[RFQ_CONTROLLER] Gemini extraction succeeded (${extraction.lineItems.length} items via ${extraction.model}); building RFQ draft and classifying taxonomy...`,
      {
        fileName: body.fileName,
        model: extraction.model,
        extractedItemsCount: extraction.lineItems.length,
        documentTitle: extraction.documentTitle,
        category: extraction.category,
        estimatedBudget: extraction.estimatedBudget,
      },
      'RFQ_CONTROLLER'
    );

    const isGenericDocumentTitle = !extraction.documentTitle || /^(request for quotation|rfq|inquiry|requisition)$/i.test(String(extraction.documentTitle).trim());
    const draftTitle = body.title ? String(body.title).trim() : (!isEmail && !isGenericDocumentTitle ? extraction.documentTitle : null);

    const derivedDeliveryDate = extraction.deliveryDate ||
      (Array.isArray(extraction.lineItems) && extraction.lineItems.find((it) => it && it.targetDate)?.targetDate) ||
      null;

    // Reuse the shared normalisation + taxonomy classification so an AI-extracted
    // RFQ is shaped identically to one keyed by hand.
    const { draft, classification } = await rfqIngestionService.buildRFQDraft({
      lineItems: extraction.lineItems,
      title: draftTitle,
      category: extraction.category,
      majorCategory: extraction.majorCategory,
      minorCategory: extraction.minorCategory,
      estimatedBudget: extraction.estimatedBudget,
      currency: normalizeCurrencyCode(extraction.currency),
      ...(extraction.currencyName ? { currencyName: extraction.currencyName } : {}),
      targetDeliveryDate: derivedDeliveryDate,
      source: 'ai_extraction',
      allowEmptyDeliveryDate: true,
      sourceFileName: body.fileName,
      ...(sourceEmail ? { sourceEmail } : {}),
      requireValidQuantity: true,
    });

    if (classification.accepted === 0) {
      logger.warn(
        `[RFQ_CONTROLLER] Document extraction rejected: 0 items accepted during taxonomy classification`,
        { fileName: body.fileName, rejected: classification.rejected },
        'RFQ_CONTROLLER'
      );
      return res.status(422).json({
        success: false,
        reason: geminiService.EXTRACTION_STATUS.NO_ITEMS_FOUND,
        error: EXTRACTION_REASON_MESSAGES.NO_ITEMS_FOUND,
      });
    }

    logger.info(
      `Document extraction complete: ${classification.accepted} line items via ${extraction.model}`,
      {
        ...classification,
        model: extraction.model,
        extractionMethod: extraction.extractionMethod || null,
        durationMs: extraction.durationMs ?? null,
        fileName: body.fileName,
      },
      'RFQ_CONTROLLER'
    );

    res.json({
      success: true,
      data: draft,
      classification,
      extraction: {
        model: extraction.model,
        ...(extraction.extractionMethod ? { extractionMethod: extraction.extractionMethod } : {}),
        ...(typeof extraction.durationMs === 'number' ? { durationMs: extraction.durationMs } : {}),
        deliveryDate: extraction.deliveryDate,
        majorCategory: draft.majorCategory,
        minorCategory: draft.minorCategory,
      },
    });
  } catch (err) {
    // An expected extraction failure is already reported above as a 422 with a
    // reason and a `detail` the wizard surfaces. Reaching here means an
    // UNEXPECTED fault (a thrown service/DB error), which stays a 500 via the
    // global error handler rather than being disguised as an extraction result.
    logger.error('Error extracting RFQ line items from document', err, 'RFQ_CONTROLLER');
    next(err);
  } finally {
    // Staging is for the lifetime of exactly one extraction call — delete it
    // whether this request succeeded, failed, or threw, so a staged upload
    // never lingers in R2.
    if (stagedKey) {
      extractionStagingService.remove(stagedKey).catch((cleanupError) => {
        logger.error(
          'Failed to remove staged RFQ document after extraction',
          cleanupError,
          'RFQ_CONTROLLER'
        );
      });
    }
  }
}

/**
 * Accept a raw document upload (no base64, no JSON envelope) ahead of
 * POST /api/rfqs/extract, and hand back a `key` to pass there instead of the
 * document itself. See extractionStagingService.js for why this split exists.
 */
async function stageExtractionDocument(req, res, next) {
  try {
    const buffer = req.body;
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      return res.status(400).json({ success: false, error: 'No document content was received.' });
    }

    const mimeType = typeof req.query.mimeType === 'string' ? req.query.mimeType : req.headers['content-type'];
    const result = await extractionStagingService.stage(buffer, mimeType);

    if (result.status === 'TOO_LARGE') {
      return res.status(413).json({ success: false, error: 'This document is too large to extract from.' });
    }
    if (result.status !== 'SAVED') {
      return res.status(502).json({ success: false, error: result.error || 'The document could not be staged.' });
    }

    return res.json({ success: true, data: { key: result.key, size: result.size } });
  } catch (err) {
    logger.error('Error staging a document for extraction', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Portfolio roll-up backing the buyer RFQ Summary screen.
 *
 * Derived from only the RFQs visible to the caller (see
 * resolveRfqReadScope) — previously reduced over the global array, so every
 * buyer saw the same portfolio totals, including spend figures belonging to
 * other companies.
 */
async function getRFQSummary(req, res, next) {
  try {
    const scope = await resolveRfqReadScope(req);
    const role = scope.role || (req.user && req.user.role);
    const requestedBuyerId = typeof req.query?.buyerId === 'string' ? req.query.buyerId.trim() : '';
    const dateRange = typeof req.query?.dateRange === 'string' && req.query.dateRange.trim()
      ? req.query.dateRange.trim()
      : 'all';
    const category = typeof req.query?.category === 'string' && req.query.category.trim()
      ? req.query.category.trim()
      : 'All categories';
    const sourcingMode = typeof req.query?.sourcingMode === 'string' ? req.query.sourcingMode.trim() : '';
    const startDate = typeof req.query?.startDate === 'string' ? req.query.startDate.trim() : '';
    const endDate = typeof req.query?.endDate === 'string' ? req.query.endDate.trim() : '';

    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      res.setHeader('Vary', 'Authorization');
    }

    if (pool.hasStorage() && role !== 'vendor') {
      const aggregationScope = scope.buyerScope || await buyerDashboardQueries.resolveBuyerScope(req.user, requestedBuyerId, {
        resolveBuyerAccount: (u) => storeService.ensureBuyerAccountForUser(u),
      });
      const summary = await buyerDashboardQueries.getBuyerPortfolioSummaryFromDB(aggregationScope, {
        dateRange,
        category,
        sourcingMode,
        startDate,
        endDate,
      });
      logger.info('Building RFQ portfolio summary from shared DB aggregator', {
        role: scope.role,
        restricted: scope.restricted,
        totalRFQs: summary.totalRFQs,
        totalQuotesReceived: summary.totalQuotesReceived,
      }, 'RFQ_CONTROLLER');
      return res.json({ success: true, source: 'persisted', data: summary });
    }

    await storeService.syncRFQsFromDB(true, scope.buyerAccountId);
    const rfqs = scopedRfqList(scope);
    logger.info('Building RFQ portfolio summary', { role: scope.role, restricted: scope.restricted, count: rfqs.length }, 'RFQ_CONTROLLER');
    if (typeof res.setHeader === 'function') {
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    }
    return res.json({ success: true, data: rfqSummaryService.buildPortfolioSummary(rfqs) });
  } catch (err) {
    logger.error('Error building RFQ summary', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Store a supporting document for an RFQ and return its metadata.
 *
 * Deliberately does not invoke Gemini. This is the manual path: the buyer is
 * keying the line items themselves and the document is evidence to attach, not
 * something to be read. Only the returned metadata goes onto the RFQ; the bytes
 * stay on disk and are fetched by id.
 */
async function uploadRFQAttachment(req, res, next) {
  try {
    const body = req.body || {};

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.uploadRFQAttachment, body);
    if (!isValid) {
      logger.warn('Attachment upload rejected: payload validation failed', { errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    const uploadScope = await resolveRfqReadScope(req).catch(() => null);
    const result = await rfqAttachmentService.saveAttachment(
      {
        fileName: body.fileName,
        mimeType: body.mimeType,
        content: body.content,
      },
      undefined,
      {
        ...(body.rfqId ? { rfqId: String(body.rfqId) } : {}),
        ...(uploadScope?.buyerAccountId ? { buyerAccountId: String(uploadScope.buyerAccountId) } : {}),
        ...(req.user?.email ? { ownerEmail: String(req.user.email).toLowerCase() } : {}),
      }
    );

    if (result.status !== rfqAttachmentService.ATTACHMENT_STATUS.SAVED) {
      logger.warn(
        `Attachment upload refused (${result.status})`,
        { fileName: body.fileName, mimeType: body.mimeType, status: result.status },
        'RFQ_CONTROLLER'
      );
      // A refused upload is an expected outcome the buyer can act on, not a fault.
      const status = result.status === rfqAttachmentService.ATTACHMENT_STATUS.WRITE_FAILED ? 500 : 422;
      return res.status(status).json({
        success: false,
        reason: result.status,
        error: ATTACHMENT_ERRORS[result.status] || ATTACHMENT_ERRORS.WRITE_FAILED,
      });
    }

    res.status(201).json({ success: true, data: result.attachment });
  } catch (err) {
    logger.error('Error storing RFQ attachment', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Stream one stored attachment back to the buyer.
 *
 * The name and content type come from the stored sidecar rather than the request,
 * so a caller cannot influence how the file is served. Content-Disposition is
 * `inline` so the browser previews a PDF or image instead of forcing a download.
 */
async function downloadRFQAttachment(req, res, next) {
  try {
    const { attachmentId } = req.params;
    const stored = await rfqAttachmentService.loadAttachment(attachmentId);

    if (!stored) {
      logger.warn('Attachment not found', { attachmentId }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: 'That document is no longer available.' });
    }

    // Enforce tenant ownership using stored R2/S3 customMetadata (no schema change needed).
    const role = req.user?.role;
    if (role !== 'admin' && role !== 'category_manager') {
      const access = stored.access || null;
      if (access && access.rfqId) {
        const linkedRfq = await storeService.getRFQByIdAsync(access.rfqId);
        if (!linkedRfq || !(await canAccessRfq(req, linkedRfq))) {
          return res.status(404).json({ success: false, error: 'That document is no longer available.' });
        }
      } else if (access && (access.buyerAccountId || access.ownerEmail)) {
        const scope = await resolveRfqReadScope(req);
        const userEmail = String(req.user?.email || '').trim().toLowerCase();
        const ownerEmail = String(access.ownerEmail || '').trim().toLowerCase();
        const ownerBuyerId = String(access.buyerAccountId || '').trim().toLowerCase();
        const buyerIds = new Set(
          [scope?.buyerAccountId, ...(scope?.buyerScope?.ownerIds || [])]
            .filter(Boolean)
            .map((v) => String(v).trim().toLowerCase())
        );
        const matchesOwner =
          Boolean(ownerEmail && userEmail && ownerEmail === userEmail) ||
          Boolean(ownerBuyerId && buyerIds.has(ownerBuyerId));
        if (!matchesOwner) {
          return res.status(404).json({ success: false, error: 'That document is no longer available.' });
        }
      } else {
        // Legacy attachment without ownership metadata (G-23): resolve owning RFQ from
        // rfqs.attachments, quotes[].attachments, or broadcasts[].attachments in memory first,
        // then fall back to a validated-UUID DB lookup on cold isolates. Still fail closed (404).
        const rfqHasAttachment = (r) => {
          if (!r || typeof r !== 'object') return { found: false, isQuoteAtt: false, quote: null };
          const target = String(attachmentId);
          if (Array.isArray(r.attachments) && r.attachments.some((a) => String(a?.id || '') === target)) {
            return { found: true, isQuoteAtt: false, quote: null };
          }
          if (Array.isArray(r.broadcasts) && r.broadcasts.some((b) => Array.isArray(b?.attachments) && b.attachments.some((a) => String(a?.id || '') === target))) {
            return { found: true, isQuoteAtt: false, quote: null };
          }
          if (Array.isArray(r.quotes)) {
            const matchedQuote = r.quotes.find((q) => Array.isArray(q?.attachments) && q.attachments.some((a) => String(a?.id || '') === target));
            if (matchedQuote) {
              return { found: true, isQuoteAtt: true, quote: matchedQuote };
            }
          }
          return { found: false, isQuoteAtt: false, quote: null };
        };

        let candidateRfq = null;
        let matchInfo = { found: false, isQuoteAtt: false, quote: null };
        const memRfqs = typeof storeService.getRFQs === 'function' ? storeService.getRFQs() : [];
        for (const r of memRfqs) {
          const info = rfqHasAttachment(r);
          if (info.found) {
            candidateRfq = r;
            matchInfo = info;
            break;
          }
        }

        if (!candidateRfq && pool.hasStorage() && RFQ_ATTACHMENT_CONFIG.ID_PATTERN.test(String(attachmentId || ''))) {
          try {
            const pattern = `%${String(attachmentId)}%`;
            const dbRes = await pool.query(
              'SELECT id, rfq_number, raw FROM rfqs WHERE raw LIKE $1 LIMIT 5',
              [pattern],
              { d1: true, d1Text: 'SELECT id, rfq_number, raw FROM rfqs WHERE raw LIKE ? LIMIT 5', d1Params: [pattern] }
            );
            for (const row of dbRes?.rows || []) {
              const parsed = typeof row?.raw === 'string' ? JSON.parse(row.raw || '{}') : (row?.raw || {});
              const hydrated = { ...parsed, id: row?.id || parsed.id, rfqNumber: row?.rfq_number || parsed.rfqNumber };
              const info = rfqHasAttachment(hydrated);
              if (info.found) {
                candidateRfq = hydrated;
                matchInfo = info;
                break;
              }
            }
          } catch (lookupErr) {
            logger.warn('Legacy attachment RFQ lookup failed', { attachmentId, error: lookupErr?.message }, 'RFQ_CONTROLLER');
          }
        }

        if (!candidateRfq || !(await canAccessRfq(req, candidateRfq))) {
          return res.status(404).json({ success: false, error: 'That document is no longer available.' });
        }
        if (matchInfo.isQuoteAtt) {
          if (role === 'vendor') {
            const callerVendor = await resolveVendorForUser(req.user);
            if (!callerVendor || String(matchInfo.quote?.vendorId || '') !== String(callerVendor.id)) {
              return res.status(404).json({ success: false, error: 'That document is no longer available.' });
            }
          } else if (role === 'buyer') {
            const visible = applyQuotesVisibility(candidateRfq, role, req.user || null);
            if (visible?.quotesHidden) {
              return res.status(404).json({ success: false, error: 'That document is no longer available.' });
            }
          }
        }
      }
    }

    const fileName = stored.meta && stored.meta.fileName ? stored.meta.fileName : 'attachment';
    const contentType = resolveAttachmentContentType(stored.meta && stored.meta.mimeType, fileName);

    logger.info(
      'Serving RFQ attachment',
      {
        attachmentId,
        fileName,
        contentType,
        bytes: stored.content.length,
      },
      'RFQ_CONTROLLER'
    );

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stored.content.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // The stored name is already reduced to a leaf and quoted, so it cannot inject
    // extra header directives.
    res.setHeader('Content-Disposition', `inline; filename="${fileName.replace(/["\r\n]/g, '')}"`);
    res.send(stored.content);
  } catch (err) {
    logger.error('Error reading RFQ attachment', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function uploadQuoteAttachment(req, res, next) {
  try {
    if (req.user?.role !== 'vendor') {
      return res.status(403).json({ success: false, error: 'Only vendors can attach bid documents.' });
    }
    const rfq = await storeService.getRFQByIdAsync(req.params.id);
    const vendor = await resolveVendorForUser(req.user);
    if (!rfq || !(await canAccessRfq(req, rfq)) || !vendor) {
      return res.status(404).json({ success: false, error: 'RFQ or vendor profile not found.' });
    }

    const result = await quoteAttachmentService.saveQuoteAttachment(
      {
        fileName: req.body?.fileName,
        mimeType: req.body?.mimeType,
        content: req.body?.content,
      },
      { rfqId: rfq.id, vendorId: vendor.id }
    );
    if (result.status !== rfqAttachmentService.ATTACHMENT_STATUS.SAVED) {
      const status = result.status === rfqAttachmentService.ATTACHMENT_STATUS.WRITE_FAILED ? 500 : 422;
      return res.status(status).json({
        success: false,
        reason: result.status,
        error: ATTACHMENT_ERRORS[result.status] || ATTACHMENT_ERRORS.WRITE_FAILED,
      });
    }
    return res.status(201).json({ success: true, data: result.attachment });
  } catch (err) {
    logger.error('Error storing vendor bid attachment', err, 'RFQ_CONTROLLER');
    return next(err);
  }
}

async function downloadQuoteAttachment(req, res, next) {
  try {
    const rfq = await storeService.getRFQByIdAsync(req.params.id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: 'Document not found.' });
    }

    const quoteMode = String(rfq.sourcingMode || '').trim().toLowerCase();
    const isV0Rfq = quoteMode === 'mode_0' || quoteMode === 'v0' || quoteMode === 'version_0';
    if (req.user?.role === 'buyer' && (isV0Rfq ? !isRfqConcluded(rfq) : storeService.isWithin48HourWindow(rfq))) {
      return res.status(403).json({ success: false, error: 'Bid documents remain sealed during the bidding window.' });
    }

    const attachmentId = req.params.attachmentId;
    const quote = (rfq.quotes || []).find((item) =>
      (item.attachments || []).some((attachment) => attachment.id === attachmentId)
    );
    if (!quote) {
      return res.status(404).json({ success: false, error: 'Document not found.' });
    }

    if (req.user?.role === 'vendor') {
      const vendor = await resolveVendorForUser(req.user);
      if (!vendor || quote.vendorId !== vendor.id) {
        return res.status(404).json({ success: false, error: 'Document not found.' });
      }
    }

    const stored = await quoteAttachmentService.loadQuoteAttachment(attachmentId);
    if (
      !stored ||
      stored.access?.rfqId !== rfq.id ||
      stored.access?.vendorId !== quote.vendorId
    ) {
      return res.status(404).json({ success: false, error: 'Document not found.' });
    }

    const fileName = stored.meta && stored.meta.fileName ? stored.meta.fileName : 'attachment';
    const contentType = resolveAttachmentContentType(stored.meta && stored.meta.mimeType, fileName);
    const isInline = req.query && (req.query.inline === 'true' || req.query.inline === '1');
    const disposition = isInline ? 'inline' : 'attachment';

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stored.content.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `${disposition}; filename="${fileName.replace(/["\r\n]/g, '')}"`);
    return res.send(stored.content);
  } catch (err) {
    logger.error('Error reading vendor bid attachment', err, 'RFQ_CONTROLLER');
    return next(err);
  }
}

/**
 * Apply a buyer's edit to one of their own RFQs.
 *
 * A hit on another buyer's RFQ, or on an id that doesn't exist, reports the
 * same 404 either way (see canAccessRfq). Only RFQ_UPDATABLE_FIELDS are ever
 * written — ownership/identity fields are not part of a plain edit.
 */
async function updateRFQ(req, res, next) {
  const { id } = req.params;
  try {
    const existing = storeService.getRFQById(id) || (await storeService.getRFQByIdAsync(id));
    if (!existing || !(await canAccessRfq(req, existing))) {
      logger.warn(`RFQ not found for update: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    const role = req.user && req.user.role;
    if (role === 'vendor') {
      logger.warn(`Vendor forbidden from updating or closing RFQ: ${id}`, { id, user: req.user?.email, role }, 'RFQ_CONTROLLER');
      return res.status(403).json({ success: false, error: 'Only the buyer and Category Manager have permission to close an RFQ.' });
    }

    const body = req.body || {};
    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.updateRFQ, body);
    if (!isValid) {
      logger.warn('RFQ edit rejected: payload validation failed', { id, errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    if (body.targetDeliveryDate && isPastDate(body.targetDeliveryDate)) {
      logger.warn('RFQ edit rejected: targetDeliveryDate is in the past', { id, targetDeliveryDate: body.targetDeliveryDate }, 'RFQ_CONTROLLER');
      return res.status(400).json({
        success: false,
        error: 'Target date cannot be earlier than today.',
        fieldErrors: { targetDeliveryDate: 'Target date cannot be earlier than today.' },
      });
    }

    await rfqIngestionService.ensureTaxonomyLoaded();
    const declaredMajor = (body.majorCategory || body.category || '').trim();
    const declaredMinor = (body.minorCategory || '').trim();
    const effectiveMajor = (declaredMajor || existing.category || existing.majorCategory || '').trim();

    if (declaredMajor && declaredMajor !== 'All Categories') {
      const canonical = rfqIngestionService.canonicalMajor(declaredMajor);
      if (!canonical) {
        logger.warn(`RFQ edit rejected: invalid major category "${declaredMajor}"`, { id }, 'RFQ_CONTROLLER');
        return res.status(400).json({
          success: false,
          error: `Invalid major category: "${declaredMajor}". Must exist in category master.`,
          fieldErrors: { majorCategory: `Invalid major category: "${declaredMajor}"` },
        });
      }
    }

    if (declaredMinor) {
      if (!effectiveMajor) {
        return res.status(400).json({
          success: false,
          error: `Cannot set minor category "${declaredMinor}" without a valid major category.`,
          fieldErrors: { minorCategory: `Major category required for "${declaredMinor}"` },
        });
      }
      if (effectiveMajor !== 'All Categories' && !rfqIngestionService.isMinorUnderMajor(effectiveMajor, declaredMinor)) {
        return res.status(400).json({
          success: false,
          error: `Invalid category combination: minor category "${declaredMinor}" does not belong to major category "${effectiveMajor}".`,
          fieldErrors: { minorCategory: `Minor category "${declaredMinor}" does not belong to "${effectiveMajor}"` },
        });
      }
    }

    if (Array.isArray(body.extractedEntities)) {
      await rfqIngestionService.ensureTaxonomyLoaded();
      for (let idx = 0; idx < body.extractedEntities.length; idx++) {
        const item = body.extractedEntities[idx];
        if (!item) continue;
        if (isPastDate(item.targetDate)) {
          logger.warn('RFQ edit rejected: line item targetDate is in the past', { id, targetDate: item.targetDate }, 'RFQ_CONTROLLER');
          return res.status(400).json({
            success: false,
            error: 'Target date cannot be earlier than today.',
            fieldErrors: { targetDate: 'Target date cannot be earlier than today.' },
          });
        }
        const major = (item.majorCategory || '').trim();
        const minor = (item.minorCategory || item.category || '').trim();
        if (major && major !== 'All Categories') {
          const canonical = rfqIngestionService.canonicalMajor(major);
          if (!canonical) {
            logger.warn(`RFQ edit rejected: invalid major category "${major}" on line item ${idx + 1}`, { id }, 'RFQ_CONTROLLER');
            return res.status(400).json({
              success: false,
              error: `Line item ${idx + 1} has an invalid major category: "${major}". Please select a valid category from the master.`,
              fieldErrors: { [`extractedEntities[${idx}].majorCategory`]: `Invalid major category: "${major}"` },
            });
          }
          item.majorCategory = canonical;
        }
        if (minor) {
          const effectiveLineMajor = item.majorCategory || effectiveMajor;
          if (!effectiveLineMajor) {
            logger.warn(`RFQ edit rejected: minor category "${minor}" without major category on line item ${idx + 1}`, { id }, 'RFQ_CONTROLLER');
            return res.status(400).json({
              success: false,
              error: `Line item ${idx + 1} specifies minor category "${minor}" without a major category. Please select a major category first.`,
              fieldErrors: { [`extractedEntities[${idx}].minorCategory`]: `Major category required for "${minor}"` },
            });
          }
          if (effectiveLineMajor !== 'All Categories' && !rfqIngestionService.isMinorUnderMajor(effectiveLineMajor, minor)) {
            logger.warn(`RFQ edit rejected: invalid category combination ("${effectiveLineMajor}" / "${minor}") on line item ${idx + 1}`, { id }, 'RFQ_CONTROLLER');
            return res.status(400).json({
              success: false,
              error: `Line item ${idx + 1} has an invalid category combination: "${minor}" does not belong to "${effectiveLineMajor}".`,
              fieldErrors: { [`extractedEntities[${idx}].minorCategory`]: `Minor category "${minor}" does not belong to "${effectiveLineMajor}"` },
            });
          }
          if (!item.majorCategory && effectiveLineMajor) {
            item.majorCategory = rfqIngestionService.canonicalMajor(effectiveLineMajor) || effectiveLineMajor;
          }
        }
      }
    }

    const updates = pickUpdatableRfqFields(body);
    if (
      existing.status === 'Closed' &&
      updates.status &&
      updates.status !== 'Closed' &&
      updates.status !== 'PO Generated'
    ) {
      logger.warn('RFQ update rejected: closed RFQ cannot be reopened', {
        id,
        rfqNumber: existing.rfqNumber,
        attemptedStatus: updates.status,
      }, 'RFQ_CONTROLLER');
      return res.status(400).json({
        success: false,
        error: RFQ_CLOSURE_MESSAGES.REOPEN_FORBIDDEN,
        fieldErrors: { status: RFQ_CLOSURE_MESSAGES.REOPEN_FORBIDDEN },
      });
    }
    if (updates.status === 'Closed' && existing.status !== 'Closed') {
      updates.closedAt = existing.closedAt || new Date().toISOString();
      updates.closedByRole = role;
      updates.closedByEmail = (req.user && req.user.email) || null;
      updates.closedReason =
        updates.closedReason ||
        (role === 'buyer' ? RFQ_CLOSURE_MESSAGES.BUYER_CLOSE_REASON : RFQ_CLOSURE_MESSAGES.CM_CLOSE_REASON);
    }
    if (existing.status === 'Parsing' && !updates.status) {
      const entities = updates.extractedEntities || existing.extractedEntities || [];
      const hasCategories = entities.length > 0 && entities.every((e) => e.majorCategory && e.minorCategory && e.minorCategory !== e.majorCategory);
      const hasVendors = (Array.isArray(updates.assignedVendors) && updates.assignedVendors.length > 0) ||
        (Array.isArray(existing.assignedVendors) && existing.assignedVendors.length > 0);
      if (hasCategories || hasVendors) {
        updates.status = 'Quotes Pending';
      }
    }
    logger.info(`Updating RFQ ${id}`, { id, fields: Object.keys(updates) }, 'RFQ_CONTROLLER');
    const updated = await storeService.updateRFQDurably(id, updates);
    if (!updated) {
      logger.warn(`RFQ not found for update: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    res.json({ success: true, data: await applyRfqVisibilityWithMasterContacts(updated, role, req.user || null) });
  } catch (err) {
    logger.error(`Error updating RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Extend an open RFQ's closing deadline by a whole number of days (one-time only).
 */
async function extendRFQ(req, res, next) {
  const { id } = req.params;
  try {
    const existing = await storeService.getRFQByIdAsync(id);
    if (!existing || !(await canAccessRfq(req, existing))) {
      logger.warn(`RFQ not found for extension: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.extendRFQ, req.body || {});
    if (!isValid) {
      logger.warn('RFQ extension rejected: payload validation failed', { id, errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }

    const days = Number(req.body.days);
    const userEmail = req.user && req.user.email;
    const result = await storeService.extendRFQDurably(existing.id, { days, userEmail });

    if (!result.success) {
      const statusCode = result.reason === 'NOT_FOUND' ? 404 : 400;
      logger.warn(`RFQ extension rejected: ${result.error}`, { id, reason: result.reason }, 'RFQ_CONTROLLER');
      return res.status(statusCode).json({ success: false, error: result.error });
    }

    logger.info(`Extended RFQ ${existing.rfqNumber} by ${days} day(s)`, {
      rfqNumber: existing.rfqNumber,
      days,
      newDeadline: result.rfq.closingDeadline,
    }, 'RFQ_CONTROLLER');

    const role = req.user && req.user.role;
    res.json({ success: true, data: await applyRfqVisibilityWithMasterContacts(result.rfq, role, req.user || null) });
  } catch (err) {
    logger.error(`Error extending RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Withdraw one of the buyer's own RFQs.
 *
 * A hard delete. Reports the same 404 for another buyer's RFQ as for an id
 * that doesn't exist, so the response cannot be used to discover which ids
 * exist elsewhere.
 */
async function deleteRFQ(req, res, next) {
  const { id } = req.params;
  try {
    const existing = await storeService.getRFQByIdAsync(id);
    if (!existing || !(await canAccessRfq(req, existing))) {
      logger.warn(`RFQ not found for deletion: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    const removed = await storeService.deleteRFQDurably(id);
    if (!removed) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    logger.info('Deleted RFQ', { id, rfqNumber: existing.rfqNumber }, 'RFQ_CONTROLLER');
    // The deleted number is echoed so the client can drop that row without
    // guessing which of the two identifiers it had sent.
    return res.json({ success: true, data: { rfqNumber: existing.rfqNumber, rfqId: existing.id } });
  } catch (err) {
    logger.error(`Error deleting RFQ ${id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function addQuote(req, res, next) {
  try {
    const { id } = req.params;
    // A quote's vendor identity must come from the authenticated session, not
    // whatever vendorName/vendorId the client body claims — otherwise any
    // authenticated user could submit a bid posing as any vendor by name.
    if (req.user.role !== 'vendor') {
      return res.status(403).json({ success: false, error: 'Only a vendor can submit a quote.' });
    }
    // 'all': resolving the caller's own vendor identity, not a buyer-scoped
    // list — see resolveRfqReadScope above for why the scope arg matters.
    const vendorRecord = await resolveVendorForUser(req.user);
    if (!vendorRecord) {
      return res.status(400).json({ success: false, error: 'Create your vendor profile before submitting a quote.' });
    }

    const {
      unitPrice,
      totalPrice,
      subtotal,
      discountPercent,
      discountAmount,
      taxableAmount,
      taxRate,
      gstPercent,
      taxAmount,
      gstAmount,
      taxes,
      leadTimeDays,
      warrantyYears,
      paymentTerms,
      remarks,
      vendorCategory,
      complianceStatus,
      lineItemQuotes,
    } = req.body;
    const requestedAttachments = req.body?.attachments;
    if (requestedAttachments !== undefined && !Array.isArray(requestedAttachments)) {
      return res.status(400).json({ success: false, error: 'Bid documents must be provided as a list.' });
    }
    if (
      requestedAttachments &&
      (requestedAttachments.length > 5 || requestedAttachments.some((item) => !item?.id))
    ) {
      return res.status(400).json({ success: false, error: 'Attach no more than five valid bid documents.' });
    }
    const hasIncomingLineItems = Array.isArray(lineItemQuotes) && lineItemQuotes.length > 0;
    const rawUnitParsed = parseUnitPriceToken(unitPrice);
    if (rawUnitParsed.status === 'invalid') {
      logger.warn(`Failed to add quote to RFQ ${id}: Invalid unitPrice`, { id, error: rawUnitParsed.error }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: rawUnitParsed.error });
    }
    if (!hasIncomingLineItems && rawUnitParsed.status !== 'quoted') {
      logger.warn(`Failed to add quote to RFQ ${id}: Missing unitPrice`, { id }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: 'unitPrice is required and must be greater than 0.' });
    }
    // A vendor can only quote an RFQ they were actually eligible to see. An
    // enquiry outside their category (and not one they were invited onto)
    // reports the same 404 as an unknown id — they had no way to reach it.
    //
    // getRFQByIdAsync (not the plain in-memory getRFQById) matters here for a
    // Workers-specific reason: each isolate hydrates its own copy of `rfqs`
    // once, lazily, on its first request, and nothing re-syncs it afterward
    // except this async path's own D1 fallback. A vendor quoting an RFQ some
    // other isolate created must use the persisted row as the source of truth;
    // submitVendorQuoteDurably repeats that read and commits the RFQ, vendor
    // credit, and idempotency ledger together before acknowledging the quote.
    const targetRfq = await storeService.getRFQByIdAsync(id);
    if (!targetRfq || !(await canAccessRfq(req, targetRfq))) {
      logger.warn(`RFQ not found or out of scope for quote submission: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (isRfqClosedOrExpired(targetRfq)) {
      return res.status(400).json({
        success: false,
        closed: true,
        error: 'This RFQ is closed and no longer accepts quotations.',
      });
    }

    if (typeof storeService.evaluateMode3VendorAccessAsync === 'function') {
      const mode3Access = await storeService.evaluateMode3VendorAccessAsync(targetRfq, vendorRecord);
      if (!mode3Access.canSubmitQuote) {
        const isEvalRequired = mode3Access.blockReason === MODE3_BLOCK_REASONS.EVALUATION_REQUIRED;
        return res.status(403).json({
          success: false,
          blockReason: mode3Access.blockReason,
          evaluationRequired: isEvalRequired,
          evaluationScoreBelowThreshold: !isEvalRequired,
          evaluationScore: mode3Access.score,
          minimumScore: MODE3_MIN_EVAL_SCORE,
          error: isEvalRequired
            ? `Complete your 360° supplier evaluation (score above ${MODE3_MIN_EVAL_SCORE}%) before submitting a quotation for this enquiry.`
            : `Your evaluation score (${mode3Access.score}%) must be above ${MODE3_MIN_EVAL_SCORE}% to submit a quotation for this enquiry.`,
        });
      }
    }

    const isMode0 = storeService.isV0SourcingMode(normalizeSourcingMode(targetRfq.sourcingMode));
    const isPublic = storeService.isPublicRfq(targetRfq);
    const isUnlimitedVendor = hasUnlimitedQuoteAccess(vendorRecord) || hasUnlimitedQuoteAccess(req.user);
    const isUnlocked = storeService.isRfqUnlockedForVendor(vendorRecord.id, targetRfq.id);
    const isBuyerMappedForMode = !isMode0 && (
      typeof storeService._isBuyerMappedForRfq === 'function'
        ? storeService._isBuyerMappedForRfq(vendorRecord, targetRfq)
        : storeService.isVendorMappedToRfqBuyer(vendorRecord, targetRfq, { ignoreInvitations: isMode2Rfq(targetRfq) || isMode3SourcingMode(targetRfq) })
    );
    let requiresMode2NetworkDownload = false;
    if (!isPublic && isMode2Rfq(targetRfq)) {
      const viewer = vendorViewerIdentity(vendorRecord);
      const assignedList = Array.isArray(targetRfq.assignedVendors) ? targetRfq.assignedVendors : [];
      const matchedEntry = assignedList.find((entry) => isViewerVendorEntry(entry, viewer));
      const isBuyerMapped = storeService.isVendorMappedToRfqBuyer(vendorRecord, targetRfq, { ignoreInvitations: true });
      const isDirectClient = matchedEntry
        ? isBuyerOwnedVendorEntry(matchedEntry, targetRfq, vendorRecord) || isBuyerMapped
        : isBuyerMapped;
      requiresMode2NetworkDownload = !isDirectClient;
    }
    if ((isPublic || requiresMode2NetworkDownload) && !isBuyerMappedForMode && !isUnlocked && !isUnlimitedVendor) {
      logger.warn(
        `Vendor ${vendorRecord.name} (${vendorRecord.id}) attempted to quote RFQ ${id} without downloading/unlocking it first`,
        { id, vendorId: vendorRecord.id },
        'RFQ_CONTROLLER'
      );
      return res.status(403).json({
        success: false,
        error: 'Please download the RFQ before submitting your bid.',
        downloadRequired: true,
      });
    }

    const { listContainsRfq } = require('../db/vendorQuoteCreditQueries');
    const eligibility = storeService.checkVendorQuotationEligibility(vendorRecord, targetRfq);
    const isResubmission =
      (Array.isArray(targetRfq.quotes) && targetRfq.quotes.some((quote) => String(quote.vendorId) === String(vendorRecord.id))) ||
      listContainsRfq(vendorRecord.quotedRfqIds, targetRfq.id, targetRfq.rfqNumber);
    if (!eligibility.eligible && !isUnlimitedVendor && !isResubmission) {
      logger.warn(
        `Vendor ${vendorRecord.name} (${vendorRecord.id}) attempted to quote RFQ ${id} but quotation credits are exhausted`,
        { id, vendorId: vendorRecord.id, freeCreditsRemaining: eligibility.freeCreditsRemaining, subscriptionPlan: eligibility.subscriptionPlan },
        'RFQ_CONTROLLER'
      );
      const normalizedPlan = String(eligibility.subscriptionPlan || '').trim().toLowerCase();
      const isSubscribedPlan = normalizedPlan === 'connect' || normalizedPlan === 'select';
      const quotaMsg = isSubscribedPlan
        ? `Your ${normalizedPlan === 'select' ? 100 : 50} RFQ quotation credits for the ${normalizedPlan} plan have been used. Please renew or upgrade your subscription plan to continue submitting quotations.`
        : `Your ${VENDOR_FREE_CREDITS_LIMIT} free quotation credits have been used. Please upgrade your subscription plan to continue submitting quotations.`;
      return res.status(403).json({
        success: false,
        error: quotaMsg,
        upgradeRequired: true,
        freeCreditsRemaining: 0,
        subscriptionPlan: eligibility.subscriptionPlan,
      });
    }

    const bidAttachments = [];
    for (const requested of requestedAttachments || []) {
      const stored = await quoteAttachmentService.loadQuoteAttachment(requested.id);
      if (
        !stored ||
        stored.access?.rfqId !== targetRfq.id ||
        stored.access?.vendorId !== vendorRecord.id
      ) {
        return res.status(400).json({ success: false, error: 'One or more bid documents are invalid or belong to another RFQ.' });
      }
      bidAttachments.push(stored.meta);
    }

    const canonicalItems = getCanonicalRfqLineItems(targetRfq);
    const uniqueNameMap = buildUniqueNameIndex(canonicalItems);
    let normalizedLineItemQuotesInput = null;
    let resolvedQuoteUnitPrice = rawUnitParsed.status === 'quoted' ? rawUnitParsed.value : null;
    let resolvedQuoteTotalPrice = null;
    let resolvedQuoteSubtotal = optionalQuoteNumber(subtotal);
    let resolvedQuoteDiscountAmount = optionalQuoteNumber(discountAmount);
    let resolvedQuoteTaxableAmount = optionalQuoteNumber(taxableAmount);
    let resolvedQuoteTaxAmount = optionalQuoteNumber(taxAmount ?? gstAmount ?? taxes);

    if (hasIncomingLineItems) {
      const processedLines = [];
      for (const li of lineItemQuotes) {
        if (!li || typeof li !== 'object') continue;
        const matchedCanonical = matchCanonicalRfqItem(li, canonicalItems, uniqueNameMap);
        const rawLineRate = li.unitPrice ?? li.unitRate;
        const rateParsed = li.isQuoted === false
          ? { status: 'unquoted', value: null, explicitNa: true }
          : parseUnitPriceToken(rawLineRate);
        if (rateParsed.status === 'invalid') {
          return res.status(400).json({ success: false, error: rateParsed.error });
        }
        if (rateParsed.status !== 'quoted') {
          processedLines.push(buildUnquotedLineItem(matchedCanonical || li));
          continue;
        }
        const discParsed = parseOptionalPercentToken(li.discountPercent ?? li.discount, 'Discount (%)');
        if (discParsed.status === 'invalid') {
          return res.status(400).json({ success: false, error: discParsed.error });
        }
        const gstParsed = parseOptionalPercentToken(li.gstPercent ?? li.taxRate ?? li.gstRate ?? li.taxPercent, 'GST (%)');
        if (gstParsed.status === 'invalid') {
          return res.status(400).json({ success: false, error: gstParsed.error });
        }
        // Portal quoted rows require an explicit GST % (0 to 99.99); email rate-only replies remain exempt.
        const isPortalSubmission = req.body?.submissionChannel !== 'email';
        if (isPortalSubmission && gstParsed.status !== 'value') {
          const itemLabel = li.itemName || matchedCanonical?.itemName || matchedCanonical?.description || 'line item';
          return res.status(400).json({
            success: false,
            error: `GST required (0–99.99) for "${itemLabel}".`,
          });
        }
        const leadParsed = parseOptionalNonNegativeToken(li.leadTimeDays ?? li.leadTime, 'Lead Time (Days)');
        if (leadParsed.status === 'invalid') {
          return res.status(400).json({ success: false, error: leadParsed.error });
        }
        const warrantyParsed = parseOptionalNonNegativeToken(li.warrantyYears ?? li.warranty, 'Warranty (Years)');
        if (warrantyParsed.status === 'invalid') {
          return res.status(400).json({ success: false, error: warrantyParsed.error });
        }
        const qty = Number(matchedCanonical?.quantity ?? li.quantity);
        const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
        const discVal = discParsed.status === 'value' ? discParsed.value : null;
        const gstVal = gstParsed.status === 'value' ? gstParsed.value : null;
        const math = computeQuotedLineMath(safeQty, rateParsed.value, discVal, gstVal);
        processedLines.push({
          ...li,
          ...(matchedCanonical?.id ? { lineItemId: matchedCanonical.id } : {}),
          itemName: li.itemName || matchedCanonical?.itemName || matchedCanonical?.description || '',
          quantity: safeQty,
          unitPrice: rateParsed.value,
          discountPercent: discVal,
          discountAmount: discVal !== null ? math.lineDiscount : null,
          taxableAmount: math.taxableBase,
          taxRate: gstVal,
          gstPercent: gstVal,
          taxAmount: gstVal !== null ? math.lineGst : null,
          gstAmount: gstVal !== null ? math.lineGst : null,
          totalPrice: math.lineTotal,
          amount: math.lineTotal,
          ...(leadParsed.status === 'value' ? { leadTimeDays: leadParsed.value } : { leadTimeDays: null }),
          ...(warrantyParsed.status === 'value' ? { warrantyYears: warrantyParsed.value, warranty: warrantyParsed.value } : { warrantyYears: null }),
          isQuoted: true,
        });
      }

      const quotedLines = processedLines.filter((l) => l.isQuoted === true && l.unitPrice !== null);
      if (quotedLines.length === 0) {
        return res.status(400).json({
          success: false,
          error: 'Please enter a valid unit price (greater than 0) for at least one line item.',
        });
      }
      normalizedLineItemQuotesInput = processedLines;
      resolvedQuoteSubtotal = pqRound2(quotedLines.reduce((sum, l) => sum + (l.unitPrice * l.quantity), 0));
      resolvedQuoteDiscountAmount = pqRound2(quotedLines.reduce((sum, l) => sum + (l.discountAmount || 0), 0));
      resolvedQuoteTaxableAmount = pqRound2(quotedLines.reduce((sum, l) => sum + (l.taxableAmount || 0), 0));
      resolvedQuoteTaxAmount = pqRound2(quotedLines.reduce((sum, l) => sum + (l.taxAmount || 0), 0));
      resolvedQuoteTotalPrice = pqRound2(quotedLines.reduce((sum, l) => sum + (l.totalPrice || 0), 0));
      const totalQuotedQty = quotedLines.reduce((sum, l) => sum + (l.quantity || 0), 0);
      resolvedQuoteUnitPrice = totalQuotedQty > 0 ? pqRound2(resolvedQuoteTotalPrice / totalQuotedQty) : resolvedQuoteTotalPrice;
    } else {
      const numericTotal = optionalQuoteNumber(totalPrice);
      resolvedQuoteTotalPrice = numericTotal !== null && numericTotal > 0 ? numericTotal : resolvedQuoteUnitPrice;
    }

    const itemLeadTimes = normalizedLineItemQuotesInput
      ? normalizedLineItemQuotesInput
          .filter((li) => li && li.isQuoted !== false)
          .map((li) => optionalQuoteNumber(li && (li.leadTimeDays ?? li.leadTime)))
          .filter((val) => val !== null)
      : [];
    const itemWarranties = normalizedLineItemQuotesInput
      ? normalizedLineItemQuotesInput
          .filter((li) => li && li.isQuoted !== false)
          .map((li) => optionalQuoteNumber(li && (li.warrantyYears ?? li.warranty)))
          .filter((val) => val !== null)
      : [];
    const resolvedQuoteLeadTime =
      optionalQuoteNumber(leadTimeDays) ?? (itemLeadTimes.length > 0 ? Math.max(...itemLeadTimes) : null);
    const resolvedQuoteWarranty =
      optionalQuoteNumber(warrantyYears) ?? (itemWarranties.length > 0 ? Math.max(...itemWarranties) : null);

    const validatedDiscountPct = parseOptionalPercentToken(discountPercent);
    if (validatedDiscountPct.status === 'invalid') {
      return res.status(400).json({ success: false, error: 'discountPercent must be between 0 and 99.99.' });
    }
    const validatedTaxPct = parseOptionalPercentToken(gstPercent ?? taxRate);
    if (validatedTaxPct.status === 'invalid') {
      return res.status(400).json({ success: false, error: 'taxRate/gstPercent must be between 0 and 99.99.' });
    }
    const resolvedQuoteCurrency = normalizeCurrencyCode(req.body?.currency || targetRfq.currency);
    const resolvedQuoteCurrencyName = resolveCurrencyNameForCode(
      resolvedQuoteCurrency,
      req.body?.currencyName || targetRfq.currencyName
    );
    const submissionChannel = req.body?.submissionChannel === 'email' ? 'email' : 'portal';
    const rawQuote = {
      id: req.body?.id || `quote-${Date.now()}-${Math.random().toString(36).substr(2, 6)}`,
      vendorId: vendorRecord.id,
      vendorName: vendorRecord.name,
      vendorEmail: vendorRecord.email,
      vendorPhone: vendorRecord.phone || vendorRecord.mobile || vendorRecord.mobileNumber || '',
      vendorCategory: vendorCategory || 'Client List',
      currency: resolvedQuoteCurrency,
      ...(resolvedQuoteCurrencyName ? { currencyName: resolvedQuoteCurrencyName } : {}),
      submissionChannel,
      unitPrice: resolvedQuoteUnitPrice,
      totalPrice: resolvedQuoteTotalPrice,
      totalAmount: resolvedQuoteTotalPrice,
      subtotal: resolvedQuoteSubtotal,
      discountPercent: validatedDiscountPct.status === 'value' ? validatedDiscountPct.value : null,
      discountAmount: resolvedQuoteDiscountAmount,
      taxableAmount: resolvedQuoteTaxableAmount,
      taxRate: validatedTaxPct.status === 'value' ? validatedTaxPct.value : null,
      gstPercent: validatedTaxPct.status === 'value' ? validatedTaxPct.value : null,
      taxAmount: resolvedQuoteTaxAmount,
      gstAmount: resolvedQuoteTaxAmount,
      taxes: resolvedQuoteTaxAmount,
      leadTimeDays: resolvedQuoteLeadTime,
      // No score is computed for a quote submitted through this route, so none is invented here.
      aiMatchScore: null,
      warrantyYears: resolvedQuoteWarranty,
      complianceStatus: complianceStatus || 'Pending Review',
      paymentTerms: paymentTerms || '',
      remarks: remarks || '',
      submittedAt: new Date().toISOString(),
      // Per-line-item pricing from the portal quote form, when the RFQ has
      // more than one line item — same shape the email-ingestion path
      // already populates (see emailGatewayService.js), so quote-matrix.tsx
      // compares portal and email quotes the same way regardless of
      // submission channel.
      ...(normalizedLineItemQuotesInput ? { lineItemQuotes: normalizedLineItemQuotesInput } : {}),
      ...(bidAttachments.length > 0 ? { attachments: bidAttachments } : {}),
    };
    const completeness = computeQuoteCompleteness(rawQuote, targetRfq);
    const quote = {
      ...rawQuote,
      isPartialQuote: completeness.isPartialQuote,
      isFullQuote: completeness.isFullQuote,
      quotedLineItemCount: completeness.quotedLineItemCount,
      totalLineItemCount: completeness.totalLineItemCount,
      unquotedLineItemCount: completeness.unquotedLineItemCount,
    };
    logger.info(`Adding quote from ${quote.vendorName} to RFQ ${id}`, { id, vendorName: quote.vendorName, price: quote.unitPrice }, 'RFQ_CONTROLLER');
    const updatedRFQ = await storeService.submitVendorQuoteDurably(targetRfq.id, quote);
    if (!updatedRFQ) {
      logger.warn(`RFQ not found for quote submission: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const updatedVendor = storeService.getVendorById(vendorRecord.id, 'all') || vendorRecord;
    const buyerAccountMap = await hydrateBuyerAccountsForVendorPrivacy(updatedRFQ, vendorRecord);
    const finalData = applyVendorBuyerPrivacy(updatedRFQ, vendorRecord, buyerAccountMap);
    let quoteFreeCreditsRemaining;
    if (updatedVendor) {
      const { reconcileCreditsSnapshotWithLedger } = require('../services/vendorCreditLedgerService');
      const reconciled = await reconcileCreditsSnapshotWithLedger(
        updatedVendor.id,
        storeService.getVendorRfqCredits(updatedVendor.id, updatedVendor),
        { pool, logger }
      );
      quoteFreeCreditsRemaining = reconciled?.freeCreditsRemaining ?? updatedVendor.freeQuotationCredits;
    }
    res.json({
      success: true,
      data: finalData,
      freeCreditsRemaining: quoteFreeCreditsRemaining,
    });
  } catch (err) {
    logger.error(`Error adding quote to RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

function isRfqClosedOrExpired(rfq) {
  const status = String(rfq?.status || '').trim().toLowerCase();
  return status === 'closed' || status === 'expired';
}

function respondToVendorUnlockFailure(res, unlockResult) {
  if (unlockResult && unlockResult.success) return false;

  const creditsExhausted = Boolean(unlockResult && unlockResult.creditsExhausted);
  const notFound = Boolean(unlockResult && unlockResult.notFound);
  const status = creditsExhausted || (unlockResult && unlockResult.unauthorized) ? 403 : (notFound ? 404 : 503);
  const error = unlockResult && unlockResult.error
    ? unlockResult.error
    : (creditsExhausted
      ? RFQ_DOWNLOAD_ERRORS.CREDITS_EXHAUSTED
      : ((unlockResult && unlockResult.unauthorized)
        ? RFQ_DOWNLOAD_ERRORS.UNAUTHORIZED
        : RFQ_DOWNLOAD_ERRORS.UNKNOWN_FAILURE));
  const payload = { success: false, error };
  if (creditsExhausted) {
    payload.freeCreditsRemaining = unlockResult.freeCreditsRemaining ?? 0;
    payload.exhausted = true;
    payload.creditsExhausted = true;
  }
  if (unlockResult && unlockResult.unauthorized) {
    payload.unauthorized = true;
  }
  if (unlockResult && unlockResult.blockReason) {
    payload.blockReason = unlockResult.blockReason;
    payload.evaluationRequired = Boolean(unlockResult.evaluationRequired);
    payload.evaluationScoreBelowThreshold = Boolean(unlockResult.evaluationScoreBelowThreshold);
    if (unlockResult.evaluationScore !== undefined) payload.evaluationScore = unlockResult.evaluationScore;
    if (unlockResult.minimumScore !== undefined) payload.minimumScore = unlockResult.minimumScore;
  }
  res.status(status).json(payload);
  return true;
}

async function downloadRFQ(req, res, next) {
  try {
    const { id } = req.params;
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq) {
      logger.warn(`RFQ not found for download: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (req.user && req.user.role === 'vendor' && isMode3SourcingMode(rfq) && typeof storeService.evaluateMode3VendorAccessAsync === 'function') {
      const requestingVendorForGate = await resolveVendorForUser(req.user);
      if (requestingVendorForGate) {
        const mode3Gate = await storeService.evaluateMode3VendorAccessAsync(rfq, requestingVendorForGate);
        if (!mode3Gate.canDownloadRfq) {
          const isEvalRequired = mode3Gate.blockReason === MODE3_BLOCK_REASONS.EVALUATION_REQUIRED;
          return res.status(403).json({
            success: false,
            unauthorized: true,
            blockReason: mode3Gate.blockReason,
            evaluationRequired: isEvalRequired,
            evaluationScoreBelowThreshold: !isEvalRequired,
            evaluationScore: mode3Gate.score,
            minimumScore: MODE3_MIN_EVAL_SCORE,
            creditCharged: 0,
            error: isEvalRequired
              ? `Complete your 360° supplier evaluation (score above ${MODE3_MIN_EVAL_SCORE}%) before downloading this RFQ.`
              : 'This RFQ is not available for download based on your current supplier evaluation.',
          });
        }
      }
    }
    if (!(await canAccessRfq(req, rfq))) {
      logger.warn(`RFQ access denied for download: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    if (req.user && req.user.role === 'vendor') {
      const requestingVendor = await resolveVendorForUser(req.user);
      if (!requestingVendor) {
        return res.status(400).json({ success: false, error: 'Vendor profile not found.' });
      }
      if (isRfqClosedOrExpired(rfq)) {
        return res.status(400).json({
          success: false,
          closed: true,
          error: 'This RFQ is closed and can no longer be downloaded.',
        });
      }

      // Counted inside unlockRFQForVendor, and only when the download is new.

      const unlockResult = await storeService.unlockRFQForVendor(requestingVendor.id, rfq.id);
      if (respondToVendorUnlockFailure(res, unlockResult)) return;

      const vendor = (await resolveVendorForUser(req.user)) || requestingVendor;
      const { reconcileCreditsSnapshotWithLedger } = require('../services/vendorCreditLedgerService');
      const reconciled = await reconcileCreditsSnapshotWithLedger(
        requestingVendor.id,
        { freeCreditsRemaining: unlockResult.freeCreditsRemaining },
        { pool, logger }
      );
      const emailPayload = generateStandardRFQEmail(rfq, vendor);
      return res.json({
        success: true,
        data: emailPayload,
        unlocked: true,
        alreadyUnlocked: !!unlockResult.alreadyUnlocked,
        creditBalance: unlockResult.creditBalance,
        freeCreditsRemaining: reconciled.freeCreditsRemaining,
      });
    }

    const emailPayload = generateStandardRFQEmail(rfq, null);
    res.json({ success: true, data: emailPayload });
  } catch (err) {
    logger.error(`Error downloading RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function generateEmailPreview(req, res, next) {
  try {
    const { id } = req.params;
    const { vendorId } = req.query;
    logger.info(`Generating email preview for RFQ ${id}`, { id, vendorId }, 'RFQ_CONTROLLER');
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq) {
      logger.warn(`RFQ not found for email preview: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (req.user && req.user.role === 'vendor' && isMode3SourcingMode(rfq) && typeof storeService.evaluateMode3VendorAccessAsync === 'function') {
      const requestingVendorForGate = await resolveVendorForUser(req.user);
      if (requestingVendorForGate) {
        const mode3Gate = await storeService.evaluateMode3VendorAccessAsync(rfq, requestingVendorForGate);
        if (!mode3Gate.canDownloadRfq) {
          const isEvalRequired = mode3Gate.blockReason === MODE3_BLOCK_REASONS.EVALUATION_REQUIRED;
          return res.status(403).json({
            success: false,
            unauthorized: true,
            blockReason: mode3Gate.blockReason,
            evaluationRequired: isEvalRequired,
            evaluationScoreBelowThreshold: !isEvalRequired,
            evaluationScore: mode3Gate.score,
            minimumScore: MODE3_MIN_EVAL_SCORE,
            creditCharged: 0,
            error: isEvalRequired
              ? `Complete your 360° supplier evaluation (score above ${MODE3_MIN_EVAL_SCORE}%) before downloading this RFQ.`
              : 'This RFQ is not available for download based on your current supplier evaluation.',
          });
        }
      }
    }
    if (!(await canAccessRfq(req, rfq))) {
      logger.warn(`RFQ not found for email preview: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }

    if (req.user && req.user.role === 'vendor') {
      const requestingVendor = await resolveVendorForUser(req.user);
      if (requestingVendor && isRfqClosedOrExpired(rfq)) {
        return res.status(400).json({
          success: false,
          closed: true,
          error: 'This RFQ is closed and can no longer be downloaded.',
        });
      }
      // G-86: GET /email-preview is strictly read-only — zero credit deduction on GET.
      // Credit unlock happens exclusively on POST /api/rfqs/:id/download.
    }

    // The preview is addressed to the vendor named in ?vendorId=, with its name, contact person and
    // email. A vendor caller gets the unaddressed preview whatever it passes, so it cannot look up
    // another supplier's contact details by id or email.
    const isVendorCaller = Boolean(req.user && req.user.role === 'vendor');
    const vendor = vendorId && !isVendorCaller ? storeService.getVendorById(vendorId, 'all') : null;
    const emailPayload = generateStandardRFQEmail(rfq, vendor);
    res.json({ success: true, data: emailPayload });
  } catch (err) {
    logger.error(`Error generating email preview for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

// Roles that may place a manual vendor call (the "Call" button, or "call" in a
// batch chaser). Automatic calls from OBD_CALL_RULES are not affected.
const MANUAL_CALL_ROLES = Object.freeze(['buyer', 'category_manager']);
const MANUAL_CALL_FORBIDDEN = 'Only buyers and category managers can place calls to vendors.';
// A manual call is refused once the RFQ is closed (closed, expired, PO generated,
// awarded, cancelled or deleted), the same states that stop automatic calls.
const MANUAL_CALL_RFQ_CLOSED = 'This RFQ is closed, so the vendor was not called.';

/** True when the signed-in user may place a manual vendor call. */
function canPlaceManualCalls(user) {
  return Boolean(user) && MANUAL_CALL_ROLES.includes(user.role);
}

/** True when the RFQ is closed and must not get a manual call. */
function isRfqClosedForCalls(rfq) {
  return require('../services/obdCallRules').isRfqStopped(rfq);
}

// A vendor's phone gets at most one call per day (IST), whatever placed it:
// a manual call is refused when that phone already has a call today, from any
// RFQ, manual or automatic.
const MANUAL_CALL_ALREADY_TODAY = 'This vendor was already called today. The next call can be placed tomorrow.';
const MANUAL_CALL_LIMIT_UNREADABLE = 'Could not check today\'s calls to this vendor, so no call was placed. Please try again.';

/** True when the vendor's phone already has a call placed today (any RFQ, any source). */
async function vendorCalledToday(vendor, now = new Date()) {
  const obdVoiceService = require('../services/obdVoiceService');
  const obdCallRules = require('../services/obdCallRules');
  const phone = obdVoiceService.cleanPhoneNumber(vendor?.phone || vendor?.mobile || vendor?.mobileNumber);
  if (!phone) return false;
  const calls = await obdVoiceService.getCallsToPhoneSince(phone, obdCallRules.startOfCallDay(now).toISOString());
  return Array.isArray(calls) && calls.length > 0;
}

/**
 * Places the voice calls of a batch chaser. The store reports every 'call' row
 * as not configured; when the OBD gateway is configured, those vendors are
 * called here, grouped into as few ICS campaigns as possible (one per voice
 * file), each row is updated with the real outcome, and every attempt (with its
 * campaign ID) is written onto the RFQ so call results can be matched.
 */
async function dispatchBatchCalls(rfq, result) {
  const obdVoiceService = require('../services/obdVoiceService');
  if (!obdVoiceService.isConfigured()) return;
  const attempts = [];
  const pendingRows = (result.results || [])
    .filter((row) => row.channel === 'call' && row.status === CHASER_OUTCOME_STATUS.NOT_CONFIGURED);
  if (pendingRows.length === 0) return;
  // One call per vendor phone per day: a vendor already called today (or listed
  // twice in this batch with the same phone) is skipped, not called again.
  const callRows = [];
  const vendors = [];
  const phonesInBatch = new Set();
  for (const row of pendingRows) {
    const vendor = findVendorOnRfq(rfq, { vendorId: row.vendorId, vendorName: row.vendorName })
      || { id: row.vendorId, name: row.vendorName };
    const phone = obdVoiceService.cleanPhoneNumber(vendor.phone || vendor.mobile || vendor.mobileNumber);
    let refusal = null;
    if (phone && phonesInBatch.has(phone)) {
      refusal = MANUAL_CALL_ALREADY_TODAY;
    } else {
      try {
        if (await vendorCalledToday(vendor)) refusal = MANUAL_CALL_ALREADY_TODAY;
      } catch (readErr) {
        logger.warn(`[RFQ_CONTROLLER] Could not read today's calls for a batch vendor: ${readErr.message}`, {}, 'RFQ_CONTROLLER');
        refusal = MANUAL_CALL_LIMIT_UNREADABLE;
      }
    }
    if (refusal) {
      row.status = CHASER_OUTCOME_STATUS.SKIPPED;
      row.error = refusal;
      continue;
    }
    if (phone) phonesInBatch.add(phone);
    callRows.push(row);
    vendors.push(vendor);
  }
  if (callRows.length === 0) {
    // Nothing else went out either: say why, instead of the generic "nothing sent".
    const refusedToday = pendingRows.some((row) => row.error === MANUAL_CALL_ALREADY_TODAY);
    if (refusedToday && !(result.sentCount > 0)) result.error = MANUAL_CALL_ALREADY_TODAY;
    return;
  }
  let rawResults;
  try {
    rawResults = await obdVoiceService.dispatchVendorCallsGrouped(vendors.map((vendor) => ({ rfq, vendor })), { source: 'batch' });
  } catch (callErr) {
    logger.error('[RFQ_CONTROLLER] Error sending voice reminders in batch chaser', callErr, 'RFQ_CONTROLLER');
    rawResults = vendors.map(() => ({ success: false, status: 'failed', error: callErr.message || 'Call failed' }));
  }
  // One outcome object per row, whatever came back, so the loop below cannot
  // throw after calls were placed and leave them unrecorded on the RFQ.
  const callResults = obdVoiceService.normalizeCallResults(rawResults, callRows.length, 'Call failed');
  for (let i = 0; i < callRows.length; i += 1) {
    const row = callRows[i];
    const vendor = vendors[i];
    const callRes = callResults[i];
    if (callRes.success) {
      row.status = CHASER_OUTCOME_STATUS.SENT;
      row.success = true;
      row.error = null;
      row.messageId = callRes.campaignId || null;
      result.sentCount = (result.sentCount || 0) + 1;
      result.success = true;
      delete result.error;
    } else {
      row.status = callRes.status === 'skipped' ? CHASER_OUTCOME_STATUS.SKIPPED : CHASER_OUTCOME_STATUS.FAILED;
      row.error = callRes.error || null;
    }
    if (callRes.status !== 'skipped') attempts.push({ vendor, callRes });
  }
  if (attempts.length === 0) return;
  try {
    await storeService.applyRfqCallUpdate(rfq.id || rfq.rfqNumber, (stored) => {
      // Each attempt is recorded on its own, so one bad record cannot drop the
      // campaign IDs of the others (callbacks match on them).
      attempts.forEach(({ vendor, callRes }) => {
        try {
          obdVoiceService.recordCallAttempt(stored, vendor, callRes);
        } catch (recordErr) {
          logger.error(
            '[RFQ_CONTROLLER] Could not record one batch voice call on the RFQ',
            recordErr,
            'RFQ_CONTROLLER'
          );
        }
      });
    });
  } catch (persistErr) {
    logger.error('[RFQ_CONTROLLER] Batch voice calls placed but not recorded on the RFQ', persistErr, 'RFQ_CONTROLLER');
  }
}

/**
 * POST /api/rfqs/:id/batch-chaser
 *
 * Status contract. Every outcome returns `count`, `logs`, `results` and `sentCount`, so
 * a caller can read the status of each channel. The frontend reads `results` and
 * `sentCount` on a 200, and shows `error` on any other status.
 * - 200, success:true: at least one channel was accepted by a provider. A partial batch
 *   stays 200, and the channels that failed are listed in `results`.
 * - 400, success:false: the request names no chaser channel, or names one that is unsupported or repeated.
 * - 422, success:false: nothing could be attempted. Either no vendors are assigned, or
 *   every requested channel was skipped or not configured. `error` says which.
 * - 503, success:false: a channel was attempted and no provider accepted it. This matches
 *   the 503 the controller returns when a provider does not confirm a vendor email.
 * - 403, success:false: the signed-in role may not chase vendors. Only buyers, category
 *   managers and admins may, and only buyers and category managers may include the "call"
 *   channel (MANUAL_CALL_ROLES). Nothing is sent to any provider.
 * - 400, success:false, closed:true: the batch includes "call" and the RFQ is closed.
 *   Nothing is sent to any provider.
 * - 404, success:false: the RFQ does not exist, or the caller cannot access it. Both return
 *   the same message, so an inaccessible RFQ cannot be told apart from a missing one.
 * - 401, success:false: there is no signed-in user, so the batch cannot be attributed.
 */
async function triggerBatchChaser(req, res, next) {
  try {
    const { id } = req.params;
    const { channels, vendorName, vendorId, customNote } = req.body || {};
    if (!req.user) {
      logger.warn(`Batch chaser for RFQ ${id} rejected: no signed-in user`, { id }, 'RFQ_CONTROLLER');
      return res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
    }
    if (!['buyer', 'category_manager', 'admin'].includes(req.user.role)) {
      logger.warn(`Batch chaser for RFQ ${id} refused for role ${req.user.role}`, { id, role: req.user.role }, 'RFQ_CONTROLLER');
      return res.status(403).json({ success: false, error: 'You do not have permission to send batch chasers to vendors.' });
    }
    if (Array.isArray(channels) && channels.includes('call') && !canPlaceManualCalls(req.user)) {
      logger.warn(`Batch chaser call for RFQ ${id} refused for role ${req.user.role}`, { id, role: req.user.role }, 'RFQ_CONTROLLER');
      return res.status(403).json({ success: false, error: MANUAL_CALL_FORBIDDEN });
    }
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      logger.warn(`RFQ not found or out of scope for batch chasers: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (Array.isArray(channels) && channels.includes('call') && isRfqClosedForCalls(rfq)) {
      logger.warn(`Batch chaser call for RFQ ${id} refused: RFQ is closed`, { id, status: rfq.status }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, closed: true, error: MANUAL_CALL_RFQ_CLOSED });
    }
    const { isValid, errors } = validatePayload(VALIDATION_SCHEMAS.batchChaserChannels, { channels, vendorName, vendorId, customNote });
    if (!isValid) {
      logger.warn(`Batch chaser for RFQ ${id} rejected: payload validation failed`, { id, errors }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: Object.values(errors)[0], fieldErrors: errors });
    }
    logger.info(`Triggering batch chasers for RFQ ${id}`, { id, channels, vendorName, vendorId, actor: req.user.email }, 'RFQ_CONTROLLER');
    const target = (vendorName || vendorId || customNote) ? { vendorName, vendorId, customNote } : null;
    const result = target
      ? await storeService.triggerBatchChaser(id, channels, req.user, target)
      : await storeService.triggerBatchChaser(id, channels, req.user);
    if (!result) {
      logger.warn(`RFQ not found for batch chasers: ${id}`, { id }, 'RFQ_CONTROLLER');
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (Array.isArray(channels) && channels.includes('call')) {
      await dispatchBatchCalls(rfq, result);
    }
    if (result.sentCount > 0) {
      return res.json(result);
    }
    const nothingAttempted = result.results.length === 0 || result.results.every((row) => (
      row.status === CHASER_OUTCOME_STATUS.SKIPPED || row.status === CHASER_OUTCOME_STATUS.NOT_CONFIGURED
    ));
    logger.warn(`Batch chaser for RFQ ${id} sent nothing`, { id, nothingAttempted, sentCount: result.sentCount }, 'RFQ_CONTROLLER');
    return res.status(nothingAttempted ? 422 : 503).json(result);
  } catch (err) {
    logger.error(`Error triggering batch chasers for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function approvePO(req, res, next) {
  try {
    const { id } = req.params;
    // Awarding a PO is a buyer-side decision — a vendor has no business
    // approving their own (or anyone else's) award.
    if (!['buyer', 'category_manager', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'You do not have permission to approve a pre-purchase order.' });
    }
    const existing = await storeService.getRFQByIdAsync(id);
    if (!existing || !(await canAccessRfq(req, existing))) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    const { vendorId, quoteId, vendorName, totalAmount, approverNotes } = req.body || {};
    const parsedAmount = Number(totalAmount);
    const awardLookupId = quoteId || vendorId || '';
    if ((!vendorName && !awardLookupId) || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
      logger.warn(`Failed to approve PO for RFQ ${id}: Missing or invalid vendorName/totalAmount`, { id, body: req.body }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, error: 'vendorName and a positive finite totalAmount are required.' });
    }

    let matchingQuote = null;
    if (Array.isArray(existing.quotes) && existing.quotes.length > 0 && awardLookupId) {
      matchingQuote = existing.quotes.find(
        (q) =>
          (quoteId && q?.id && String(q.id) === String(quoteId)) ||
          (vendorId && q?.vendorId && String(q.vendorId) === String(vendorId)) ||
          (vendorId && q?.id && String(q.id) === String(vendorId))
      ) || null;
      if (!matchingQuote) {
        return res.status(400).json({
          success: false,
          error: 'Selected vendor does not have a submitted quote on this RFQ.',
        });
      }
    }

    // Resolve canonical vendor identity server-side so masked Mode 0 / Mode 3 labels
    // (e.g. "Procucev Verified Vendor #1") are never sealed onto an official PO.
    const canonicalVendorId = matchingQuote ? (matchingQuote.vendorId || matchingQuote.id || vendorId) : vendorId;
    const canonicalVendorName = matchingQuote ? (matchingQuote.vendorName || vendorName) : vendorName;
    if (!canonicalVendorName || (!matchingQuote && isMaskedConfidentialVendorName(canonicalVendorName))) {
      return res.status(400).json({ success: false, error: 'vendorName and a positive finite totalAmount are required.' });
    }

    if (existing.poFinalised) {
      const existingVendorId = String(existing.awardedVendorId || '').trim().toLowerCase();
      const incomingVendorId = String(canonicalVendorId || '').trim().toLowerCase();
      const existingTotal = Number(existing.awardedAmount ?? existing.poTotalAmount ?? 0);
      const vendorMismatch = existingVendorId && incomingVendorId && existingVendorId !== incomingVendorId;
      const amountMismatch = Number.isFinite(existingTotal) && existingTotal > 0 && Math.abs(existingTotal - parsedAmount) > 0.01;
      if (vendorMismatch || amountMismatch) {
        return res.status(409).json({
          success: false,
          error: 'A Purchase Order has already been finalized for this RFQ with different award terms.',
        });
      }
    }
    logger.info(`Approving Pre-Purchase Order for RFQ ${id}`, { id, vendorId: canonicalVendorId, totalAmount: parsedAmount, approverNotes }, 'RFQ_CONTROLLER');
    const result = await storeService.approvePurchaseOrderDurably(
      id,
      canonicalVendorId,
      canonicalVendorName,
      parsedAmount,
      approverNotes,
      req.user.email
    );
    if (!result) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    res.json(result);
  } catch (err) {
    logger.error(`Error approving PO for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function addInquiry(req, res, next) {
  try {
    const { id } = req.params;
    const { message, vendorName, vendorEmail, rfqNumber } = req.body;
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Clarification message is required.' });
    }

    let rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq && rfqNumber) {
      rfq = await storeService.getRFQByIdAsync(rfqNumber);
    }
    // The same 404 as an unknown id for an RFQ the caller may not open. The response carries the
    // whole updated RFQ, so without this a vendor could read any RFQ by posting a question on it.
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: 'RFQ not found.' });
    }
    const isVendorCaller = Boolean(req.user && req.user.role === 'vendor');
    // A vendor's inquiry is filed under its signed-in email and its vendor profile's name, never
    // under an address or name from the request body. The email decides whose thread the message
    // joins and who gets the acknowledgement with the buyer in CC; the name is what the buyer reads.
    const vendorProfile = isVendorCaller ? req._resolvedVendor : null;
    const filedVendorEmail = isVendorCaller
      ? (req.user.email || null)
      : (vendorEmail || (req.user && req.user.email) || null);
    const filedVendorName = (vendorProfile && vendorProfile.name) || vendorName || (req.user && req.user.name) || 'Vendor Partner';

    const result = await storeService.addInquiryToRFQ(rfq.id, {
      message: message.trim(),
      vendorName: filedVendorName,
      vendorEmail: filedVendorEmail,
      vendorId: isVendorCaller ? req.user.id : undefined,
      queueAcknowledgement: true,
    });

    if (!result) {
      return res.status(404).json({ success: false, error: 'Failed to add inquiry to RFQ.' });
    }

    // Dispatch acknowledgment email to vendor with buyer in CC
    const recipientVendorEmail = filedVendorEmail;
    const buyerEmail = storeService.resolveBuyerEmailForRFQ(rfq);
    let acknowledgementStatus;
    if (recipientVendorEmail && result.duplicate) {
      acknowledgementStatus = 'already_recorded';
    } else if (recipientVendorEmail && result.acknowledgementOutboxEvent?.id) {
      acknowledgementStatus = result.acknowledgementOutboxEvent.status === 'completed' ? 'sent' : 'queued';
      if (acknowledgementStatus === 'queued') {
        trackBackgroundRfqEmail(
          async () => {
            const dispatch = await eventOutboxService.dispatchDueEventOutboxJobs(
              1,
              [result.acknowledgementOutboxEvent.id]
            );
            return { sent: dispatch.completedIds?.includes(result.acknowledgementOutboxEvent.id) === true };
          },
          'Failed to dispatch durable vendor inquiry acknowledgment email',
          rfq.rfqNumber
        );
      }
    } else if (recipientVendorEmail) {
      trackBackgroundRfqEmail(
        () => mailerService.sendVendorIssueAcknowledgementEmail(recipientVendorEmail, {
          rfq,
          rfqNumber: rfq.rfqNumber,
          rfqTitle: rfq.title,
          vendorName: filedVendorName,
          issueMessage: message.trim(),
          cc: buyerEmail || undefined,
        }),
        'Failed to send vendor inquiry acknowledgment email',
        rfq.rfqNumber
      );
    }

    res.status(201).json({
      success: true,
      data: result.inquiry,
      rfq: await visibleRfqForCaller(req, result.updatedRfq),
      ...(acknowledgementStatus ? { acknowledgementStatus } : {}),
    });
  } catch (err) {
    logger.error(`Error adding inquiry for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/** An RFQ as the caller may see it: the same visibility rules as GET /api/rfqs/:id. */
async function visibleRfqForCaller(req, rfq) {
  if (!rfq) return rfq;
  const role = req.user && req.user.role;
  if (role !== 'vendor') {
    return applyRfqVisibilityWithMasterContacts(rfq, role, req.user || null);
  }
  const visible = applyQuotesVisibility(rfq, role, req.user || null);
  const vendorRecord = (req && req._resolvedVendor) || (await resolveVendorForUser(req.user));
  return applyVendorBuyerPrivacy(visible, vendorRecord);
}

async function replyInquiry(req, res, next) {
  try {
    const { id, inquiryId } = req.params;
    const { reply, rfqNumber } = req.body;
    if (!reply || typeof reply !== 'string' || !reply.trim()) {
      return res.status(400).json({ success: false, error: 'Reply message is required.' });
    }

    // Replies come from the buyer side. A vendor could otherwise answer another vendor's question as
    // the procurement officer and receive the whole RFQ, every quote included, in the response.
    if (req.user && req.user.role === 'vendor') {
      return res.status(403).json({ success: false, error: RFQ_INQUIRY_MESSAGES.VENDOR_REPLY_FORBIDDEN });
    }

    let rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq && rfqNumber) {
      rfq = await storeService.getRFQByIdAsync(rfqNumber);
    }
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: 'RFQ not found.' });
    }

    const result = await storeService.replyToRFQInquiry(rfq.id, inquiryId, {
      reply: reply.trim(),
      repliedBy: (req.user && req.user.name) || 'Procurement Officer',
      repliedByEmail: req.user && req.user.email,
    });

    if (!result) {
      return res.status(404).json({ success: false, error: 'Inquiry not found on this RFQ.' });
    }

    res.status(200).json({ success: true, data: result.inquiry, rfq: await visibleRfqForCaller(req, result.updatedRfq) });
  } catch (err) {
    logger.error(`Error replying to inquiry for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function getBroadcasts(req, res, next) {
  try {
    const { id } = req.params;
    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: 'RFQ not found.' });
    }
    // A vendor gets the broadcasts as they appear on its copy of the RFQ, without author emails.
    const visible = await visibleRfqForCaller(req, rfq);
    return res.status(200).json({ success: true, data: visible.broadcasts || [] });
  } catch (err) {
    logger.error(`Error getting broadcasts for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

async function addBroadcast(req, res, next) {
  try {
    const { id } = req.params;
    const { message, title, attachments } = req.body || {};
    if (!message || typeof message !== 'string' || !message.trim()) {
      return res.status(400).json({ success: false, error: 'Broadcast message is required.' });
    }

    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: 'RFQ not found.' });
    }

    const broadcast = {
      id: globalThis.crypto?.randomUUID ? globalThis.crypto.randomUUID() : `bcast-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      rfqId: rfq.id,
      rfqNumber: rfq.rfqNumber,
      title: title && typeof title === 'string' ? title.trim() : '',
      message: message.trim(),
      attachments: Array.isArray(attachments)
        ? attachments.filter((att) => att && (att.id || att.fileName))
        : [],
      authorName: (req.user && (req.user.name || req.user.orgName)) || 'Procurement Team',
      authorRole: (req.user && req.user.role) || 'buyer',
      authorEmail: (req.user && req.user.email) || null,
      createdAt: new Date().toISOString(),
    };

    const result = await storeService.addBroadcastToRFQ(rfq.id, broadcast);
    if (!result) {
      return res.status(500).json({ success: false, error: 'Failed to record broadcast announcement.' });
    }

    return res.status(201).json({
      success: true,
      data: result.broadcast,
      rfq: await visibleRfqForCaller(req, result.updatedRfq),
    });
  } catch (err) {
    logger.error(`Error publishing broadcast for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

function timingSafeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verifies authenticity of inbound OBD call webhooks.
 * OBD_WEBHOOK_SECRET is required: without it every callback is refused (503),
 * because an open endpoint would let anyone rewrite RFQ call results. The
 * secret is accepted as a header, a Bearer token, a ?secret= query parameter
 * (for a webhook URL registered with the gateway), or as an HMAC-SHA256 of the
 * raw body. Other services' webhook secrets are deliberately not reused.
 */
function verifyCallWebhookAuthenticity(req) {
  const obdVoiceService = require('../services/obdVoiceService');
  const expectedSecret = obdVoiceService.getEnv('OBD_WEBHOOK_SECRET');
  if (!expectedSecret) {
    return { valid: false, status: 503, error: 'Call webhook is not configured (OBD_WEBHOOK_SECRET is not set).' };
  }

  const configuredUserId = obdVoiceService.getUserId();
  const payload = req.body || {};
  const incomingUserId = payload.user_id || payload.userId;

  // Account boundary verification: If user_id is in payload, ensure it matches account
  if (configuredUserId && incomingUserId && String(incomingUserId) !== String(configuredUserId)) {
    return { valid: false, status: 401, error: 'Unauthorized webhook payload: account mismatch.' };
  }

  const providedSecret =
    req?.headers?.['x-webhook-secret'] ||
    req?.headers?.['x-signature'] ||
    req?.headers?.['x-obd-signature'] ||
    req?.headers?.['x-gateway-secret'] ||
    (req?.headers?.authorization && req.headers.authorization.startsWith('Bearer ')
      ? req.headers.authorization.slice(7)
      : null) ||
    req?.query?.secret;

  if (!providedSecret) {
    return { valid: false, status: 401, error: 'Missing webhook authentication signature or secret.' };
  }

  const providedSecretStr = String(providedSecret);
  if (timingSafeCompare(providedSecretStr, expectedSecret)) {
    return { valid: true };
  }

  const rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body || {});
  const computedHmac = crypto.createHmac('sha256', expectedSecret).update(rawBody).digest('hex');
  if (timingSafeCompare(providedSecretStr, computedHmac)) {
    return { valid: true };
  }

  return { valid: false, status: 401, error: 'Invalid webhook authentication signature.' };
}

/**
 * Express middleware enforcing webhook signature and authenticity verification.
 */
function verifyCallWebhookSignature(req, res, next) {
  const auth = verifyCallWebhookAuthenticity(req);
  if (!auth.valid) {
    logger.warn(`[RFQ_CONTROLLER] Rejected call webhook: ${auth.error}`, { error: auth.error }, 'RFQ_CONTROLLER');
    return res.status(auth.status || 401).json({ success: false, error: auth.error });
  }
  return next();
}

/**
 * POST /api/rfqs/call-webhook
 * Inbound result of an OBD call. The campaign is looked up in the stored call
 * log (obd_call_campaigns), which names the RFQ and vendor it was placed for;
 * the RFQ is then loaded from storage and updated. A callback that cannot be
 * tied to exactly one stored call is acknowledged but changes nothing.
 */
async function handleCallWebhook(req, res, next) {
  try {
    const payload = req.body || {};
    const effectiveCampId = payload.campaignId || payload.campId || payload.campid || payload.campaign_id || payload.camp_id;
    const effectivePhone = payload.mobile || payload.phone || payload.mobile_number || payload.mobile_no;
    // The ICS webhook body carries the call result in answer_status; a generic
    // `status` field (if also present) may describe the campaign, so it comes last.
    const status = payload.answer_status || payload.call_status || payload.callStatus || payload.status || payload.hangup_cause;
    const duration = payload.duration || payload.callDuration || payload.call_duration || payload.billing_duration;
    const dtmf = payload.dtmf || payload.keypress || payload.dtmf_sequence;

    logger.info('[RFQ_CONTROLLER] Received OBD call webhook', {
      campaignId: effectiveCampId,
      phone: effectivePhone,
      status,
      duration,
      dtmf,
    }, 'RFQ_CONTROLLER');

    if (!effectivePhone && !effectiveCampId) {
      return res.status(400).json({ success: false, error: 'Missing phone or campaignId in webhook payload' });
    }

    const obdVoiceService = require('../services/obdVoiceService');
    const { campaign, reason } = await obdVoiceService.findCallCampaign({
      campaignId: effectiveCampId,
      phone: effectivePhone,
    });
    if (!campaign) {
      logger.warn(`[RFQ_CONTROLLER] Call webhook not matched to a placed call (${reason})`, {
        campaignId: effectiveCampId,
        reason,
      }, 'RFQ_CONTROLLER');
      return res.status(200).json({ success: true, message: 'Call webhook received', updated: false, reason });
    }

    const normalizedStatus = obdVoiceService.normalizeCallStatus(status, duration);
    let matchedVendor = null;
    const updatedRfq = await storeService.applyRfqCallUpdate(campaign.rfq_id, (rfq) => {
      matchedVendor = obdVoiceService.recordCallOutcome(rfq, {
        campaignId: obdVoiceService.icsCampaignIdOf(campaign.campaign_id),
        vendorId: campaign.vendor_id,
        vendorName: campaign.vendor_name,
        phone: campaign.phone,
        status: normalizedStatus,
        duration,
        dtmf,
      });
    });
    await obdVoiceService.completeCallCampaign(campaign.campaign_id, { status: normalizedStatus, duration, dtmf });

    return res.status(200).json({
      success: true,
      message: 'Call webhook processed',
      updated: Boolean(updatedRfq && matchedVendor),
      rfqNumber: campaign.rfq_number || null,
      status: normalizedStatus,
    });
  } catch (err) {
    logger.error('[RFQ_CONTROLLER] Error processing OBD call webhook', err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * The vendor on this RFQ that a call request names, by vendorId or exact
 * vendor name, from the assigned vendors or the RFQ's follow-up roster.
 * The vendor master record fills in a phone number the RFQ copy lacks.
 */
function findVendorOnRfq(rfq, { vendorId, vendorName }) {
  const id = vendorId ? String(vendorId) : '';
  const name = vendorName ? String(vendorName).trim().toLowerCase() : '';
  if (!id && !name) return null;
  const matches = (v) => v && (
    (id && (String(v.id || '') === id || String(v.vendorId || '') === id)) ||
    (!id && String(v.name || v.vendorName || '').trim().toLowerCase() === name)
  );
  const assigned = Array.isArray(rfq.assignedVendors) ? rfq.assignedVendors : [];
  const roster = Array.isArray(rfq.followUpData?.vendors) ? rfq.followUpData.vendors : [];
  let onRfq = assigned.find(matches) || roster.find(matches);

  // Buyers see confidential Procucev vendors as "Procucev Verified Vendor #<N>".
  // Mirror redactRfqForBuyer's exact numbering (Mode 2 skips assignedVendors for
  // confidential entries; Mode 3 numbers assignedVendors then followUpData.vendors).
  if (!onRfq && !id && name) {
    const maskedMatch = /^(?:procucev\s+)?verified\s+vendor\s*#\s*(\d+)$/i.exec(name);
    if (maskedMatch) {
      const targetIndex = Number(maskedMatch[1]);
      const sourceEntries = isMode2Rfq(rfq) ? roster : [...assigned, ...roster];
      let counter = 0;
      const seenKeys = new Set();
      for (const entry of sourceEntries) {
        if (!entry || typeof entry !== 'object') continue;
        const entryId = entry.id || entry.vendorId;
        const master = entryId ? storeService.getVendorById(entryId, 'all') : null;
        if (isBuyerOwnedVendorEntry(entry, rfq, master)) continue;
        const key = String(entryId || entry.vendorName || entry.name || '').trim().toLowerCase();
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        counter += 1;
        if (counter === targetIndex) {
          onRfq = entry;
          break;
        }
      }
    }
  }

  if (!onRfq) return null;

  const resolvedId = onRfq.id || onRfq.vendorId;
  const master = resolvedId ? storeService.getVendorById(resolvedId, 'all') : null;
  return {
    ...onRfq,
    id: resolvedId,
    name: onRfq.name || onRfq.vendorName || master?.name,
    phone: onRfq.phone || onRfq.mobile || onRfq.mobileNumber || master?.phone || master?.mobile || null,
  };
}

/**
 * POST /api/rfqs/:id/call-vendor
 * Places a reminder call to one vendor on this RFQ. The number dialled is
 * always the vendor's number on record; a phone number in the request body is
 * ignored, so the endpoint cannot be used to call arbitrary numbers.
 * Only buyers and category managers may place it (MANUAL_CALL_ROLES); every other role
 * gets 403. A closed RFQ gets 400 with closed:true, and a vendor whose phone was
 * already called today (any RFQ, manual or automatic) gets 409 with
 * alreadyCalledToday:true; nothing is dialled in either case.
 */
async function initiateVendorCall(req, res, next) {
  try {
    const { id } = req.params;
    const { vendorId, vendorName, dtmf } = req.body || {};

    if (!req.user) {
      return res.status(401).json({ success: false, error: AUTH_MESSAGES.NO_SESSION_TOKEN });
    }
    if (!canPlaceManualCalls(req.user)) {
      return res.status(403).json({ success: false, error: MANUAL_CALL_FORBIDDEN });
    }

    const rfq = await storeService.getRFQByIdAsync(id);
    if (!rfq || !(await canAccessRfq(req, rfq))) {
      return res.status(404).json({ success: false, error: `RFQ with ID ${id} not found.` });
    }
    if (isRfqClosedForCalls(rfq)) {
      logger.warn(`Vendor call for RFQ ${id} refused: RFQ is closed`, { id, status: rfq.status }, 'RFQ_CONTROLLER');
      return res.status(400).json({ success: false, closed: true, error: MANUAL_CALL_RFQ_CLOSED });
    }

    const obdVoiceService = require('../services/obdVoiceService');
    if (!obdVoiceService.isConfigured()) {
      return res.status(503).json({
        success: false,
        status: 'not_configured',
        error: `OBD voice calling gateway is not configured: ${obdVoiceService.getConfigProblem()}`,
      });
    }

    const targetVendor = findVendorOnRfq(rfq, { vendorId, vendorName });
    if (!targetVendor) {
      return res.status(404).json({ success: false, error: 'That vendor is not on this RFQ.' });
    }
    if (!targetVendor.phone && targetVendor.id && typeof storeService.getVendorByIdWithDBFallback === 'function') {
      const dbMaster = await storeService.getVendorByIdWithDBFallback(targetVendor.id, 'all').catch(() => null);
      if (dbMaster) {
        targetVendor.phone = dbMaster.phone || dbMaster.mobile || dbMaster.mobileNumber || null;
        if (!targetVendor.name) targetVendor.name = dbMaster.name;
      }
    }
    if (!targetVendor.phone) {
      return res.status(400).json({ success: false, error: 'No phone number on record for this vendor.' });
    }
    const isExpressMode = String(rfq.notificationMode || '').trim().toLowerCase() === 'fast'
      && String(rfq.sourcingMode || '').trim().toLowerCase() !== 'mode_0';
    if (!isExpressMode) {
      let calledToday;
      try {
        calledToday = await vendorCalledToday(targetVendor);
      } catch (readErr) {
        logger.warn(`Vendor call for RFQ ${id} refused: today's calls could not be read: ${readErr.message}`, { id }, 'RFQ_CONTROLLER');
        return res.status(503).json({ success: false, error: MANUAL_CALL_LIMIT_UNREADABLE });
      }
      if (calledToday) {
        logger.info(`Vendor call for RFQ ${id} refused: vendor already called today`, { id, vendorId: targetVendor.id }, 'RFQ_CONTROLLER');
        return res.status(409).json({ success: false, alreadyCalledToday: true, error: MANUAL_CALL_ALREADY_TODAY });
      }
    }

    const obdCallRules = require('../services/obdCallRules');
    const now = new Date();
    const dayStart = obdCallRules.startOfCallDay(now);
    const dayStartIso = dayStart.toISOString();
    const dayEndIso = new Date(dayStart.getTime() + 86400000 - 1).toISOString();
    const eligible = await rfqChaserScheduler
      ._countEligibleDailyRfqsForVendor(targetVendor, dayStartIso, dayEndIso, rfq)
      .catch(() => ({ count: 1 }));
    const voiceFile = obdCallRules.resolveAggregatedRfqVoiceFile(Math.max(1, eligible?.count || 1));

    const callResult = await obdVoiceService.dispatchVendorCall({
      rfq,
      vendor: targetVendor,
      source: 'manual',
      dtmf,
      ...(voiceFile ? { promptId: voiceFile.fileId, voiceFileName: voiceFile.fileName } : {}),
    });

    // The call is already placed (and billed). A failed save must not turn into an
    // error response, or the buyer retries and pays for a second call.
    let recorded = true;
    try {
      await storeService.applyRfqCallUpdate(rfq.id || id, (stored) => {
        obdVoiceService.recordCallAttempt(stored, targetVendor, callResult);
      });
    } catch (persistErr) {
      recorded = false;
      logger.error(`Vendor call for RFQ ${rfq.rfqNumber} was not recorded on the RFQ`, persistErr, 'RFQ_CONTROLLER');
    }
    logger.info(`Vendor call for RFQ ${rfq.rfqNumber}: ${callResult.status}`, {
      rfqNumber: rfq.rfqNumber,
      vendorId: targetVendor.id,
      campaignId: callResult.campaignId,
      actor: req.user.email,
    }, 'RFQ_CONTROLLER');

    if (callResult.success) {
      return res.status(200).json({ ...callResult, success: true, vendorName: targetVendor.name, recorded });
    }
    return res.status(422).json({ ...callResult, success: false, vendorName: targetVendor.name, recorded });
  } catch (err) {
    logger.error(`Error initiating vendor call for RFQ ${req.params.id}`, err, 'RFQ_CONTROLLER');
    next(err);
  }
}

/**
 * Returns pre-aggregated Overview tab metrics, funnel, price spread, aging buckets, and category options
 * for /buyer/dashboard using lean, indexed SQL projections with short-TTL caching.
 */
async function getBuyerDashboardOverview(req, res, next) {
  try {
    const user = req.user;
    if (!user || !['buyer', 'category_manager', 'admin'].includes(user.role)) {
      return res.status(403).json({
        success: false,
        error: 'Dashboard overview is only available to buyer or category manager accounts.',
      });
    }

    const dateRange = typeof req.query?.dateRange === 'string' && req.query.dateRange.trim()
      ? req.query.dateRange.trim()
      : '7d';
    const category = typeof req.query?.category === 'string' && req.query.category.trim()
      ? req.query.category.trim()
      : 'All categories';
    const sourcingMode = typeof req.query?.sourcingMode === 'string' ? req.query.sourcingMode.trim() : '';
    const startDate = typeof req.query?.startDate === 'string' ? req.query.startDate.trim() : '';
    const endDate = typeof req.query?.endDate === 'string' ? req.query.endDate.trim() : '';
    const requestedBuyerId = typeof req.query?.buyerId === 'string' ? req.query.buyerId.trim() : '';

    const scope = await buyerDashboardQueries.resolveBuyerScope(user, requestedBuyerId, {
      resolveBuyerAccount: (u) => storeService.getBuyerAccountByEmail(u.email, { user: u }),
    });

    if (pool.hasStorage()) {
      const payload = await buyerDashboardQueries.getBuyerDashboardOverviewFromDB(scope, {
        dateRange,
        category,
        ...(sourcingMode ? { sourcingMode } : {}),
        ...(startDate ? { startDate } : {}),
        ...(endDate ? { endDate } : {}),
      });
      logger.info('Fetched buyer dashboard overview from DB', {
        role: user.role,
        dateRange,
        category,
        activeRfqs: payload.snapshot?.activeRfqs || 0,
      }, 'RFQ_CONTROLLER');
      res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
      res.setHeader('Vary', 'Authorization');
      return res.json({ success: true, source: 'persisted', ...payload });
    }

    const allRfqs = typeof storeService.getRFQs === 'function' ? storeService.getRFQs(null) : [];
    const scopedRfqs = buyerDashboardQueries.filterInMemoryRfqsForScope(allRfqs, scope, {
      excludeCancelled: true,
      sourcingMode,
      startDate,
      endDate,
    });

    const catCountMap = new Map();
    for (const r of scopedRfqs) {
      const c = String(r?.category || '').trim();
      if (c) catCountMap.set(c, (catCountMap.get(c) || 0) + 1);
    }
    const categoryRows = Array.from(catCountMap.entries()).map(([cat, cnt]) => ({ cat, cnt }));

    const filteredRfqs = buyerDashboardQueries.filterInMemoryRfqsForScope(scopedRfqs, { isGlobal: true }, {
      excludeCancelled: true,
      category,
      sourcingMode,
      startDate,
      endDate,
    });
    const mappedRows = filteredRfqs.map(buyerDashboardQueries.projectRfqObjectToDashboardRow);

    const payload = buyerDashboardQueries.buildOverviewSnapshotFromRows(mappedRows, categoryRows);
    res.setHeader('Cache-Control', 'private, no-cache, no-store, must-revalidate');
    res.setHeader('Vary', 'Authorization');
    return res.json({ success: true, source: 'in_memory', ...payload });
  } catch (err) {
    logger.error('Error fetching buyer dashboard overview', err, 'RFQ_CONTROLLER');
    return next(err);
  }
}

module.exports = {
  getRFQs,
  getAllRFQs,
  getBuyerDashboardOverview,
  getVendorCandidates,
  inviteVendors,
  assignBuyerVendors,
  getRFQById,
  getRFQSummary,
  createRFQ,
  ingestRFQ,
  extractRFQFromDocument,
  stageExtractionDocument,
  getEmailGatewayStatus,
  pollEmailGateway,
  uploadRFQAttachment,
  downloadRFQAttachment,
  uploadQuoteAttachment,
  downloadQuoteAttachment,
  updateRFQ,
  extendRFQ,
  deleteRFQ,
  downloadRFQ,
  addQuote,
  generateEmailPreview,
  triggerBatchChaser,
  approvePO,
  addInquiry,
  replyInquiry,
  getBroadcasts,
  addBroadcast,
  validateVendorCategories,
  requestVendorCategoryUpdate,
  isPastDate,
  resolveVendorForUser,
  resolveRfqReadScope,
  canAccessRfq,
  canVendorViewRfq,
  applyVendorBuyerPrivacy,
  applyQuotesVisibility,
  applyBuyerVendorContactVisibility,
  hydrateVendorMasterMapForRfqs,
  applyRfqVisibilityWithMasterContacts,
  pickUpdatableRfqFields,
  handleCallWebhook,
  verifyCallWebhookAuthenticity,
  verifyCallWebhookSignature,
  initiateVendorCall,
};
