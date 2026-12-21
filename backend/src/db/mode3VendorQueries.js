// ==============================================================================
// MODE 3 VENDOR RANKING QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Flat 4-tier Top-50 public (Procucev Network) vendor selection for Mode 3:
//   Tier 1: Subscribed vendor in the matched category
//   Tier 2: Evaluated vendor in the matched category (0% counts as evaluated)
//   Tier 3: Active account (status === 'ACTIVE')
//   Tier 4: Nearby location match (pincode prefix / city / state)
//   Tie-breakers: rating DESC, created_at DESC
//
// Minor-category matches are ranked first (up to `limit`). When fewer than
// `limit` exist, remaining slots are topped up from parent major-category
// matches (deduplicated by id) using the exact same 4-tier comparator.
// ==============================================================================

const pool = require('./pool');
const {
  VENDOR_ASSIGNMENT_LIMITS,
  PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG,
  expandCategoryDashVariants,
  isVendorInactive,
} = require('../config/constants');
const { PAID_VENDOR_SQL_PG, PAID_VENDOR_SQL_D1 } = require('./vendorKpiSql');
const { logger } = require('../services/loggerService');

const FREE_VENDOR_PLANS = Object.freeze(['none', 'free', 'free_tier', 'free_trial', 'premium']);
const PUBLIC_EXCLUDE_SOURCES_SQL = "('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump')";
const EVALUATIONS_SCAN_LIMIT = 500;
const PK_LOOKUP_CHUNK_SIZE = 100;

function parseRawObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
  if (typeof raw !== 'string') return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Returns true when a vendor carries an active paid subscription plan.
 * Matches directoryKPIQueries.isPaidVendorRecord and migration 0044.
 */
function isVendorSubscribedForMode3(vendor) {
  if (!vendor || typeof vendor !== 'object') return false;
  const raw = vendor.raw && typeof vendor.raw === 'object' ? vendor.raw : {};
  const plan = String(
    vendor.subscriptionPlan || vendor.subscribedPlan || vendor.plan ||
    raw.subscriptionPlan || raw.subscribedPlan || raw.plan || ''
  ).trim().toLowerCase();
  const isSub =
    vendor.isSubscribed === true ||
    vendor.isSubscribed === 'true' ||
    vendor.isSubscribed === 1 ||
    raw.isSubscribed === true ||
    raw.isSubscribed === 'true' ||
    raw.isSubscribed === 1;
  return Boolean((plan && !FREE_VENDOR_PLANS.includes(plan)) || isSub);
}

/**
 * Parses an evaluation score (0–100). Preserves 0 as a valid evaluated score.
 * Returns null only when missing, blank, boolean, or non-finite.
 */
function normalizeEvaluationScore(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

function isVendorAccountStrictlyActive(vendor) {
  if (!vendor || typeof vendor !== 'object') return false;
  return String(vendor.status || '').trim().toUpperCase() === 'ACTIVE';
}

function normalizeDigits(value) {
  return String(value || '').replace(/\D/g, '');
}

/**
 * Computes numeric location proximity tier for Tier 4 sorting:
 *   6 = exact 6-digit pincode
 *   5 = 3-digit postal district prefix
 *   4 = 2-digit sub-region prefix
 *   3 = 1-digit postal zone prefix
 *   2 = city match
 *   1 = state match
 *   0 = no match
 */
function computeLocationTier(vendor, destination = {}) {
  const destPin = normalizeDigits(destination.pincode);
  const vendorPin = normalizeDigits(vendor?.pincode);
  if (destPin.length >= 6 && vendorPin.length >= 6 && vendorPin.slice(0, 6) === destPin.slice(0, 6)) {
    return { tier: 6, reason: `Same PIN (${destPin.slice(0, 6)})` };
  }
  if (destPin.length >= 3 && vendorPin.length >= 3 && vendorPin.slice(0, 3) === destPin.slice(0, 3)) {
    return { tier: 5, reason: `Nearby district (${destPin.slice(0, 3)}xxx)` };
  }
  if (destPin.length >= 2 && vendorPin.length >= 2 && vendorPin.slice(0, 2) === destPin.slice(0, 2)) {
    return { tier: 4, reason: `Nearby sub-region (${destPin.slice(0, 2)}xxxx)` };
  }
  if (destPin.length >= 1 && vendorPin.length >= 1 && vendorPin.slice(0, 1) === destPin.slice(0, 1)) {
    return { tier: 3, reason: `Same postal zone (${destPin.slice(0, 1)}xxxxx)` };
  }

  const destCity = String(destination.city || '').trim().toLowerCase();
  const destState = String(destination.state || '').trim().toLowerCase();
  const destText = String(destination.location || '').trim().toLowerCase();
  const vendorCity = String(vendor?.city || '').trim().toLowerCase();
  const vendorState = String(vendor?.state || '').trim().toLowerCase();

  if (vendorCity && ((destCity && vendorCity === destCity) || (destText && destText.includes(vendorCity)))) {
    return { tier: 2, reason: `Based in ${vendor.city}` };
  }
  if (vendorState && ((destState && vendorState === destState) || (destText && destText.includes(vendorState)))) {
    return { tier: 1, reason: `In ${vendor.state}` };
  }
  return { tier: 0, reason: 'Nationwide supplier' };
}

function getCreatedAtMs(vendor) {
  const ts = vendor?.createdAt || vendor?.created_at || '';
  const parsed = Date.parse(String(ts));
  return Number.isFinite(parsed) ? parsed : 0;
}

function getVendorDedupeKey(vendor) {
  const id = String(vendor?.id || '').trim().toLowerCase();
  if (id) return id;
  const email = String(vendor?.email || '').trim().toLowerCase();
  if (email) return `email:${email}`;
  const name = String(vendor?.name || '').trim().toLowerCase();
  return name ? `name:${name}` : '';
}

/**
 * Shared 4-tier comparator for Mode 3 ranking:
 *   1. Subscribed DESC
 *   2. Evaluated (including 0%) DESC, then evaluationScore DESC
 *   3. Strictly Active status DESC
 *   4. Location proximity tier DESC
 *   5. Rating DESC, created_at DESC
 */
function compareMode3RankedVendors(a, b) {
  const subDiff = (b.isSubscribed ? 1 : 0) - (a.isSubscribed ? 1 : 0);
  if (subDiff !== 0) return subDiff;

  const aEval = a.evaluationScore !== null ? 1 : 0;
  const bEval = b.evaluationScore !== null ? 1 : 0;
  if (bEval !== aEval) return bEval - aEval;
  if (a.evaluationScore !== null && b.evaluationScore !== null && b.evaluationScore !== a.evaluationScore) {
    return b.evaluationScore - a.evaluationScore;
  }

  const aActive = (a.isActiveAccount !== undefined ? a.isActiveAccount : a.isActive) ? 1 : 0;
  const bActive = (b.isActiveAccount !== undefined ? b.isActiveAccount : b.isActive) ? 1 : 0;
  const activeDiff = bActive - aActive;
  if (activeDiff !== 0) return activeDiff;

  const locDiff = (b.locationTier || 0) - (a.locationTier || 0);
  if (locDiff !== 0) return locDiff;

  const ratingDiff = (Number(b.rating) || 0) - (Number(a.rating) || 0);
  if (ratingDiff !== 0) return ratingDiff;

  return getCreatedAtMs(b) - getCreatedAtMs(a);
}

/**
 * Annotates a vendor list with Mode 3 tier metadata flags, deduplicates, drops
 * inactive vendors, and sorts with compareMode3RankedVendors.
 */
function annotateAndRankMode3Vendors(
  vendors,
  { evaluationScoresByVendorId = new Map(), matchType = 'major', destination = {}, limit = 50 } = {}
) {
  const deduped = new Map();
  for (const vendor of Array.isArray(vendors) ? vendors : []) {
    if (!vendor || isVendorInactive(vendor)) continue;
    const key = getVendorDedupeKey(vendor);
    if (!key || deduped.has(key)) continue;

    const rawVendorScore = normalizeEvaluationScore(vendor.evaluationScore);
    const idKey = String(vendor.id || '').trim().toLowerCase();
    const tableScore = idKey && evaluationScoresByVendorId.has(idKey)
      ? evaluationScoresByVendorId.get(idKey)
      : null;
    const evaluationScore = rawVendorScore !== null ? rawVendorScore : tableScore;
    const loc = computeLocationTier(vendor, destination);

    deduped.set(key, {
      ...vendor,
      isSubscribed: isVendorSubscribedForMode3(vendor),
      evaluationScore,
      // Use a dedicated Tier-3 flag instead of overwriting `isActive: false`,
      // because platform-wide `isVendorInactive()` treats `isActive === false`
      // as a disabled/inactive vendor and would drop PENDING/unverified rows.
      isActiveAccount: isVendorAccountStrictlyActive(vendor),
      locationTier: loc.tier,
      locationReason: loc.reason,
      matchType: vendor.matchType || matchType,
    });
  }

  return Array.from(deduped.values())
    .sort(compareMode3RankedVendors)
    .slice(0, Math.max(0, limit));
}

/**
 * Fetches the newest overallScore (0–100, preserving 0) per vendor_id from `evaluations`.
 * Uses idx_evaluations_created_at without touching `vendors`.
 */
async function fetchEvaluatedVendorScoresFromDB(limit = EVALUATIONS_SCAN_LIMIT) {
  const scoreMap = new Map();
  if (!pool.hasStorage()) return scoreMap;
  const safeLimit = Math.min(Math.max(Number(limit) || EVALUATIONS_SCAN_LIMIT, 1), 1000);
  const pgSql = `SELECT vendor_id, raw FROM evaluations WHERE vendor_id IS NOT NULL AND trim(vendor_id) <> '' ORDER BY created_at DESC LIMIT $1`;
  const result = await pool.query(pgSql, [safeLimit], {
    d1: true,
    d1Text: pgSql,
    useCache: true,
    tag: 'evaluations',
    ttlMs: 30000,
  });
  for (const row of Array.isArray(result?.rows) ? result.rows : []) {
    const vid = String(row?.vendor_id || '').trim().toLowerCase();
    if (!vid || scoreMap.has(vid)) continue;
    const raw = parseRawObject(row.raw);
    const score = normalizeEvaluationScore(raw.overallScore);
    if (score !== null) {
      scoreMap.set(vid, score);
    }
  }
  return scoreMap;
}

/**
 * Fetches paid/subscribed public vendors matching the given major categories using
 * the migration 0044 partial index (`idx_vendors_paid_subscriptions_created_at`).
 */
async function fetchSubscribedPublicVendorsByMajorsFromDB(majors, limit = 50) {
  if (!pool.hasStorage()) return [];
  const cleaned = expandCategoryDashVariants(majors).slice(0, PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS);
  if (cleaned.length === 0) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const d1Placeholders = cleaned.map((_, idx) => `$${idx + 1}`).join(', ');
  const pgParams = [cleaned, safeLimit];
  const d1Params = [...cleaned, safeLimit];

  const pgSql = `SELECT id, created_at, updated_at, raw FROM vendors
    WHERE ${PAID_VENDOR_SQL_PG}
      AND lower(major_category) = ANY($1::text[])
      AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
      AND lower(raw->>'buyerId') IS NULL
      AND lower(raw->>'buyerAccountId') IS NULL
      AND (status IS NULL OR upper(status) != 'INACTIVE')
    ORDER BY created_at DESC
    LIMIT $2`;

  const d1Sql = `SELECT id, created_at, updated_at, raw FROM vendors
    WHERE ${PAID_VENDOR_SQL_D1}
      AND major_category COLLATE NOCASE IN (${d1Placeholders})
      AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
      AND json_extract(raw, '$.buyerId') IS NULL
      AND json_extract(raw, '$.buyerAccountId') IS NULL
      AND (status IS NULL OR upper(status) != 'INACTIVE')
    ORDER BY created_at DESC
    LIMIT $${d1Params.length}`;

  const result = await pool.query(pgSql, pgParams, {
    d1: true,
    d1Text: d1Sql,
    d1Params,
    useCache: true,
    tag: 'vendors',
    ttlMs: 30000,
  });

  return (Array.isArray(result?.rows) ? result.rows : []).map((row) => {
    const v = parseRawObject(row.raw);
    if (row.id && !v.id) v.id = row.id;
    if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
    if (row.created_at && !v.created_at) v.created_at = row.created_at;
    return v;
  });
}

/**
 * Fetches evaluated vendor records by PK chunks (<= 100 ids per query) and filters
 * to public non-inactive vendors matching `lookupMajors`.
 */
async function fetchEvaluatedPublicVendorsByMajorsFromDB(scoreMap, lookupMajors, domainQueries, storeService) {
  if (!scoreMap || scoreMap.size === 0 || !domainQueries || typeof domainQueries.getVendorsByIdsFromDB !== 'function') {
    return [];
  }
  const majorSet = new Set(
    expandCategoryDashVariants(lookupMajors).map((m) => String(m || '').trim().toLowerCase()).filter(Boolean)
  );
  const allIds = Array.from(scoreMap.keys());
  const matched = [];
  for (let i = 0; i < allIds.length; i += PK_LOOKUP_CHUNK_SIZE) {
    const chunk = allIds.slice(i, i + PK_LOOKUP_CHUNK_SIZE);
    const rows = await domainQueries.getVendorsByIdsFromDB(chunk);
    for (const v of Array.isArray(rows) ? rows : []) {
      if (!v || isVendorInactive(v)) continue;
      if (storeService && typeof storeService.isProcucevVendor === 'function' && !storeService.isProcucevVendor(v)) {
        continue;
      }
      if (majorSet.size > 0) {
        const vMajor = String(v.majorCategory || v.category || '').trim().toLowerCase();
        if (!majorSet.has(vMajor)) continue;
      }
      matched.push(v);
    }
  }
  return matched;
}

/**
 * Queries and ranks the flat Top-50 Procucev Network vendors for Mode 3:
 *   1. Surfaces older subscribed vendors via idx_vendors_paid_subscriptions_created_at.
 *   2. Surfaces older evaluated vendors via evaluations + vendors PK lookup (preserving 0%).
 *   3. Pulls exact minor-category matches first (up to `limit`, default 50).
 *   4. Tops up remaining slots from parent major-category matches (deduped by id) with the same 4 tiers.
 */
async function getMode3RankedPublicVendorsFromDB({
  minors = [],
  majors = [],
  pincode = '',
  location = '',
  city = '',
  state = '',
  limit = VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS,
  domainQueries,
  storeService,
} = {}) {
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS || 50);
  const destination = { pincode, location, city, state };
  const inferredMajors = minors.length > 0 && storeService && typeof storeService._majorCategoriesForMinors === 'function'
    ? storeService._majorCategoriesForMinors(minors, { allMajors: true })
    : [];
  const lookupMajors = Array.from(new Set([...(majors || []), ...(inferredMajors || [])].filter(Boolean)));
  const pinOpts = pincode ? [{ pincode }] : [];

  let evaluationScoresByVendorId = new Map();
  let subscribedPool = [];
  let evaluatedPool = [];

  try {
    evaluationScoresByVendorId = await fetchEvaluatedVendorScoresFromDB();
  } catch (err) {
    logger.warn('Mode 3 evaluations lookup failed; falling back to vendor.evaluationScore', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
  }

  if (lookupMajors.length > 0) {
    try {
      subscribedPool = await fetchSubscribedPublicVendorsByMajorsFromDB(lookupMajors, safeLimit * 2);
    } catch (err) {
      logger.warn('Mode 3 subscribed vendor lookup failed', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
    }
    try {
      evaluatedPool = await fetchEvaluatedPublicVendorsByMajorsFromDB(
        evaluationScoresByVendorId,
        lookupMajors,
        domainQueries,
        storeService
      );
    } catch (err) {
      logger.warn('Mode 3 evaluated vendor PK lookup failed', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
    }
  }

  const coversAnyMinor = (vendor) => {
    if (minors.length === 0 || !storeService || typeof storeService.vendorCoversMinorCategory !== 'function') {
      return false;
    }
    return minors.some((minor) => storeService.vendorCoversMinorCategory(vendor, minor));
  };

  let minorRanked = [];
  if (minors.length > 0 && domainQueries && typeof domainQueries.getPublicVendorsByMinorCategoryFromDB === 'function') {
    const searchTerms = storeService && typeof storeService.minorSearchTerms === 'function'
      ? storeService.minorSearchTerms(minors)
      : minors;
    // Chunk minor search terms so BOQs spanning all 310+ categories are searched
    // completely without exceeding D1's 100 bound-parameter limit per statement.
    const MINOR_TERM_CHUNK_SIZE = 35;
    const collectedMinorRows = [];
    if (lookupMajors.length > 0 && searchTerms.length > 0) {
      for (let i = 0; i < searchTerms.length; i += MINOR_TERM_CHUNK_SIZE) {
        const termChunk = searchTerms.slice(i, i + MINOR_TERM_CHUNK_SIZE);
        try {
          const chunkRows = await domainQueries.getPublicVendorsByMinorCategoryFromDB(
            termChunk,
            lookupMajors,
            Math.max(safeLimit * 2, 100),
            ...pinOpts
          );
          if (Array.isArray(chunkRows) && chunkRows.length > 0) {
            collectedMinorRows.push(...chunkRows);
          }
        } catch (err) {
          logger.warn(
            'Mode 3 minor category chunk lookup failed; continuing remaining chunks',
            { error: err?.message, chunkIndex: Math.floor(i / MINOR_TERM_CHUNK_SIZE) },
            'MODE3_VENDOR_QUERIES'
          );
        }
      }
    }
    const minorCandidates = [
      ...subscribedPool.filter(coversAnyMinor),
      ...evaluatedPool.filter(coversAnyMinor),
      ...collectedMinorRows.filter((v) => !storeService?.isProcucevVendor || storeService.isProcucevVendor(v)),
    ];
    minorRanked = annotateAndRankMode3Vendors(minorCandidates, {
      evaluationScoresByVendorId,
      matchType: 'minor',
      destination,
      limit: safeLimit,
    });
    // Strict minor-category scoping: when minor categories are supplied, NEVER
    // search, fetch, or top up with unrelated major-category vendors.
    return minorRanked.slice(0, safeLimit);
  }

  if (minorRanked.length >= safeLimit) {
    return minorRanked.slice(0, safeLimit);
  }

  const seenIds = new Set(minorRanked.map(getVendorDedupeKey).filter(Boolean));
  let majorRows = [];
  if (lookupMajors.length > 0 && domainQueries && typeof domainQueries.getPublicVendorsByMajorCategoryFromDB === 'function') {
    majorRows = await domainQueries.getPublicVendorsByMajorCategoryFromDB(
      lookupMajors,
      Math.max(safeLimit * 2, 100),
      ...pinOpts
    );
  }

  const majorCandidates = [
    ...subscribedPool,
    ...evaluatedPool,
    ...(Array.isArray(majorRows) ? majorRows : []),
  ].filter((v) => {
    if (!v || isVendorInactive(v)) return false;
    if (storeService && typeof storeService.isProcucevVendor === 'function' && !storeService.isProcucevVendor(v)) {
      return false;
    }
    const key = getVendorDedupeKey(v);
    return key && !seenIds.has(key);
  });

  const majorRanked = annotateAndRankMode3Vendors(majorCandidates, {
    evaluationScoresByVendorId,
    matchType: 'major',
    destination,
    limit: safeLimit - minorRanked.length,
  });

  return [...minorRanked, ...majorRanked].slice(0, safeLimit);
}

module.exports = {
  FREE_VENDOR_PLANS,
  isVendorSubscribedForMode3,
  normalizeEvaluationScore,
  isVendorAccountStrictlyActive,
  computeLocationTier,
  compareMode3RankedVendors,
  annotateAndRankMode3Vendors,
  fetchEvaluatedVendorScoresFromDB,
  fetchSubscribedPublicVendorsByMajorsFromDB,
  fetchEvaluatedPublicVendorsByMajorsFromDB,
  getMode3RankedPublicVendorsFromDB,
};
