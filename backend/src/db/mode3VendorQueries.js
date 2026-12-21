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
const d1Bridge = require('./d1Bridge');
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
const D1_BATCH_CHUNK_SIZE = 20;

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

function computePerCategoryLimit(categoryCount, maxTotal = 50) {
  const safeCount = Math.max(1, Number(categoryCount) || 1);
  return Math.min(maxTotal, Math.max(10, Math.ceil(maxTotal / safeCount) + 5));
}

/**
 * Shared round-robin interleaving across distinct ranked category buckets.
 *   - Round 1 picks #1 unselected vendor from EACH category bucket (ordered by
 *     top candidate 4-tier priority, with fewer exact matches first on ties).
 *   - Round 2+ cycles round-robin through buckets with remaining unselected vendors
 *     until `limit` unique vendors are collected or all pools are exhausted.
 */
function interleaveMode3CategoryBuckets(buckets, { limit = 50 } = {}) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0 || !Array.isArray(buckets) || buckets.length === 0) return [];

  const activeBuckets = buckets
    .filter((b) => Array.isArray(b?.vendors) && b.vendors.length > 0)
    .map((b) => ({
      category: String(b.category || '').trim(),
      vendors: b.vendors,
      cursor: 0,
    }));

  if (activeBuckets.length === 0) return [];

  activeBuckets.sort((a, b) => {
    const tierCmp = compareMode3RankedVendors(a.vendors[0], b.vendors[0]);
    if (tierCmp !== 0) return tierCmp;
    return a.vendors.length - b.vendors.length;
  });

  const result = [];
  const seen = new Set();

  while (result.length < safeLimit) {
    let pickedAny = false;
    for (const bucket of activeBuckets) {
      if (result.length >= safeLimit) break;
      while (bucket.cursor < bucket.vendors.length) {
        const candidate = bucket.vendors[bucket.cursor++];
        const key = getVendorDedupeKey(candidate);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        result.push({
          ...candidate,
          matchedCategoryBucket: bucket.category || candidate.matchedCategoryBucket || null,
        });
        pickedAny = true;
        break;
      }
    }
    if (!pickedAny || activeBuckets.every((b) => b.cursor >= b.vendors.length)) break;
  }

  return result;
}

/**
 * Executes one slim, indexed SELECT per distinct minor category inside a SINGLE
 * D1 `env.DB.batch(statements)` call (chunked safely when category count is large).
 * Never uses multi-category UNION ALL (avoids D1's 5-SELECT / 100-param limits).
 */
async function fetchMinorCategoryBucketsViaD1Batch(db, minors, lookupMajors, perCategoryLimit, { pincode = '' } = {}) {
  const bucketRows = new Map();
  if (!db || !Array.isArray(minors) || minors.length === 0) return bucketRows;

  const cleanMajors = expandCategoryDashVariants(lookupMajors).slice(0, 30);
  if (cleanMajors.length === 0) return bucketRows;

  const majorPlaceholders = cleanMajors.map((_, idx) => `$${idx + 1}`).join(', ');
  const pinDigits = normalizeDigits(pincode);
  const pinPrefix = pinDigits.length >= 3 ? pinDigits.slice(0, 3) : '';

  const statements = [];
  const keys = [];
  for (const minor of minors) {
    const cleanMinor = String(minor || '').trim();
    if (!cleanMinor) continue;
    const termVariants = expandCategoryDashVariants([cleanMinor]).slice(0, 4);
    const patterns = termVariants.map((t) => `%"${t.toLowerCase()}%`);
    const minorClauses = patterns.map((_, idx) => `raw LIKE $${cleanMajors.length + idx + 1}`).join(' OR ');
    const params = [...cleanMajors, ...patterns, perCategoryLimit];
    const limitPlaceholder = `$${params.length}`;
    const orderExpr = pinPrefix
      ? `CASE WHEN pincode LIKE '${pinPrefix}%' THEN 0 ELSE 1 END ASC, created_at DESC`
      : 'created_at DESC';
    const text = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE major_category COLLATE NOCASE IN (${majorPlaceholders})
        AND (${minorClauses})
        AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
        AND json_extract(raw, '$.buyerId') IS NULL
        AND json_extract(raw, '$.buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${orderExpr}
      LIMIT ${limitPlaceholder}`;
    statements.push({ text, params });
    keys.push(cleanMinor);
  }

  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    const stmtChunk = statements.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const keyChunk = keys.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const batchResults = await d1Bridge.batchD1(db, stmtChunk);
    for (let j = 0; j < keyChunk.length; j += 1) {
      const rawRows = Array.isArray(batchResults?.[j]?.results) ? batchResults[j].results : [];
      const parsed = rawRows.map((row) => {
        const v = parseRawObject(row.raw);
        if (row.id && !v.id) v.id = row.id;
        if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
        if (row.created_at && !v.created_at) v.created_at = row.created_at;
        return v;
      });
      bucketRows.set(keyChunk[j], parsed);
    }
  }
  return bucketRows;
}

/**
 * Fallback D1 batch for sparse minor categories (< 2 exact matches) against their parent majors.
 */
async function fetchMajorFallbackBucketsViaD1Batch(db, majors, perCategoryLimit) {
  const bucketRows = new Map();
  if (!db || !Array.isArray(majors) || majors.length === 0) return bucketRows;

  const statements = [];
  const keys = [];
  for (const major of majors) {
    const cleanMajor = String(major || '').trim();
    if (!cleanMajor) continue;
    const variants = expandCategoryDashVariants([cleanMajor]).slice(0, 4);
    const placeholders = variants.map((_, idx) => `$${idx + 1}`).join(', ');
    const params = [...variants, perCategoryLimit];
    const text = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE major_category COLLATE NOCASE IN (${placeholders})
        AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
        AND json_extract(raw, '$.buyerId') IS NULL
        AND json_extract(raw, '$.buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY created_at DESC
      LIMIT $${params.length}`;
    statements.push({ text, params });
    keys.push(cleanMajor);
  }

  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    const stmtChunk = statements.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const keyChunk = keys.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const batchResults = await d1Bridge.batchD1(db, stmtChunk);
    for (let j = 0; j < keyChunk.length; j += 1) {
      const rawRows = Array.isArray(batchResults?.[j]?.results) ? batchResults[j].results : [];
      const parsed = rawRows.map((row) => {
        const v = parseRawObject(row.raw);
        if (row.id && !v.id) v.id = row.id;
        if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
        if (row.created_at && !v.created_at) v.created_at = row.created_at;
        return v;
      });
      bucketRows.set(keyChunk[j], parsed);
    }
  }
  return bucketRows;
}

/**
 * Queries, ranks (4-tier), and round-robin interleaves the Top-50 Procucev Network
 * vendors for Mode 3 across all distinct RFQ categories.
 *   1. Surfaces older subscribed vendors via idx_vendors_paid_subscriptions_created_at.
 *   2. Surfaces older evaluated vendors via evaluations + vendors PK lookup (preserving 0%).
 *   3. Runs one indexed SELECT per distinct minor category in a D1 batch (or PG parity fallback).
 *   4. For any minor bucket with < 2 rows, fetches a parent-major fallback batch.
 *   5. Round-robin interleaves all category buckets so high-volume categories never bury sparse ones.
 *   6. If the combined exact-minor pools total < `limit`, tops up from parent major matches (deduped).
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
  const uniqueMinors = Array.from(new Set((minors || []).map((m) => String(m || '').trim()).filter(Boolean)));
  const inferredMajors = uniqueMinors.length > 0 && storeService && typeof storeService._majorCategoriesForMinors === 'function'
    ? storeService._majorCategoriesForMinors(uniqueMinors, { allMajors: true })
    : [];
  const lookupMajors = Array.from(new Set([...(majors || []), ...(inferredMajors || [])].filter(Boolean)));
  const pinOpts = pincode ? [{ pincode }] : [];
  const perCategoryLimit = computePerCategoryLimit(uniqueMinors.length || lookupMajors.length || 1, safeLimit);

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

  const vendorMatchesMinor = (vendor, minor) => {
    if (!storeService || typeof storeService.vendorCoversMinorCategory !== 'function') {
      const target = String(minor || '').trim().toLowerCase();
      const lists = [vendor?.minorCategories, vendor?.vendorSelectedCategories, vendor?.clientMappedCategories];
      return lists.some((arr) => Array.isArray(arr) && arr.some((c) => String(c || '').trim().toLowerCase() === target));
    }
    return storeService.vendorCoversMinorCategory(vendor, minor);
  };

  const d1Db = typeof d1Bridge.getD1Binding === 'function' ? d1Bridge.getD1Binding() : null;
  const isProcucev = (v) => !storeService?.isProcucevVendor || storeService.isProcucevVendor(v);

  let interleavedMinor = [];
  if (uniqueMinors.length > 0) {
    let minorBucketRows = new Map();
    if (d1Db && lookupMajors.length > 0) {
      try {
        minorBucketRows = await fetchMinorCategoryBucketsViaD1Batch(d1Db, uniqueMinors, lookupMajors, perCategoryLimit, { pincode });
      } catch (err) {
        minorBucketRows = new Map();
        logger.warn('Mode 3 D1 batch minor lookup failed; falling back to domainQueries', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
      }
    }

    if (minorBucketRows.size === 0 && domainQueries && typeof domainQueries.getPublicVendorsByMinorCategoryFromDB === 'function' && lookupMajors.length > 0) {
      const searchTerms = storeService && typeof storeService.minorSearchTerms === 'function'
        ? storeService.minorSearchTerms(uniqueMinors)
        : uniqueMinors;
      const MINOR_TERM_CHUNK_SIZE = 35;
      const collected = [];
      for (let i = 0; i < searchTerms.length; i += MINOR_TERM_CHUNK_SIZE) {
        const termChunk = searchTerms.slice(i, i + MINOR_TERM_CHUNK_SIZE);
        try {
          const rows = await domainQueries.getPublicVendorsByMinorCategoryFromDB(
            termChunk,
            lookupMajors,
            Math.max(safeLimit * 2, 100),
            ...pinOpts
          );
          if (Array.isArray(rows) && rows.length > 0) collected.push(...rows);
        } catch (err) {
          logger.warn('Mode 3 minor category chunk lookup failed; continuing remaining chunks', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
        }
      }
      for (const minor of uniqueMinors) {
        minorBucketRows.set(minor, collected.filter((v) => vendorMatchesMinor(v, minor)));
      }
    }

    const minorBuckets = uniqueMinors.map((minor) => {
      const poolForMinor = [
        ...subscribedPool.filter((v) => vendorMatchesMinor(v, minor)),
        ...evaluatedPool.filter((v) => vendorMatchesMinor(v, minor)),
        ...(minorBucketRows.get(minor) || []).filter(isProcucev),
      ];
      return {
        category: minor,
        vendors: annotateAndRankMode3Vendors(poolForMinor, {
          evaluationScoresByVendorId,
          matchType: 'minor',
          destination,
          limit: perCategoryLimit,
        }),
      };
    });

    interleavedMinor = interleaveMode3CategoryBuckets(minorBuckets, { limit: safeLimit });
  }

  if (interleavedMinor.length >= safeLimit) {
    return interleavedMinor.slice(0, safeLimit);
  }

  // Fallback / top-up from parent major categories (excluding already-picked IDs)
  const seenIds = new Set(interleavedMinor.map(getVendorDedupeKey).filter(Boolean));
  let majorRows = [];
  if (d1Db && lookupMajors.length > 0) {
    try {
      const majorMap = await fetchMajorFallbackBucketsViaD1Batch(d1Db, lookupMajors, perCategoryLimit);
      for (const rows of majorMap.values()) majorRows.push(...rows);
    } catch (err) {
      logger.warn('Mode 3 D1 batch major fallback failed; falling back to domainQueries', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
    }
  }
  if (majorRows.length === 0 && lookupMajors.length > 0 && domainQueries && typeof domainQueries.getPublicVendorsByMajorCategoryFromDB === 'function') {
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
    if (!v || isVendorInactive(v) || !isProcucev(v)) return false;
    const key = getVendorDedupeKey(v);
    return key && !seenIds.has(key);
  });

  const majorBuckets = lookupMajors.map((major) => {
    const mLower = String(major || '').trim().toLowerCase();
    const poolForMajor = majorCandidates.filter(
      (v) => String(v.majorCategory || v.category || '').trim().toLowerCase() === mLower
    );
    return {
      category: major,
      vendors: annotateAndRankMode3Vendors(poolForMajor.length > 0 ? poolForMajor : majorCandidates, {
        evaluationScoresByVendorId,
        matchType: 'major',
        destination,
        limit: safeLimit - interleavedMinor.length,
      }),
    };
  });

  const majorTopUp = majorBuckets.length > 0
    ? interleaveMode3CategoryBuckets(majorBuckets, { limit: safeLimit - interleavedMinor.length })
    : annotateAndRankMode3Vendors(majorCandidates, {
        evaluationScoresByVendorId,
        matchType: 'major',
        destination,
        limit: safeLimit - interleavedMinor.length,
      });

  const final = [...interleavedMinor];
  for (const v of majorTopUp) {
    if (final.length >= safeLimit) break;
    const key = getVendorDedupeKey(v);
    if (!key || seenIds.has(key)) continue;
    seenIds.add(key);
    final.push(v);
  }
  return final.slice(0, safeLimit);
}

module.exports = {
  FREE_VENDOR_PLANS,
  isVendorSubscribedForMode3,
  normalizeEvaluationScore,
  isVendorAccountStrictlyActive,
  computeLocationTier,
  compareMode3RankedVendors,
  annotateAndRankMode3Vendors,
  computePerCategoryLimit,
  interleaveMode3CategoryBuckets,
  fetchMinorCategoryBucketsViaD1Batch,
  fetchMajorFallbackBucketsViaD1Batch,
  fetchEvaluatedVendorScoresFromDB,
  fetchSubscribedPublicVendorsByMajorsFromDB,
  fetchEvaluatedPublicVendorsByMajorsFromDB,
  getMode3RankedPublicVendorsFromDB,
};
