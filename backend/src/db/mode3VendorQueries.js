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

// Single source of truth for verified typo/synonym normalization ONLY.
// NEVER alias "Hardware" (IT) with "Hardwares" (Engineering Spares - Mechanical).
const MODE3_MINOR_ALIASES = Object.freeze({
  switchs: 'switches',
  switches: 'switches',
  'road trasnport': 'road transport',
  'road transport': 'road transport',
  blower: 'blowers',
  blowers: 'blowers',
  'industrial fan': 'industrial fans',
  'industrial fans': 'industrial fans',
  adhesives: 'adhesives & sealants',
  'adhesives & sealants': 'adhesives & sealants',
  'moulding machine': 'plastic moulding machine',
  'plastic moulding machine': 'plastic moulding machine',
  'ferrous material': 'ferrous material & metals',
  'ferrous material & metals': 'ferrous material & metals',
});

function normalizeMode3Label(value) {
  return String(value || '')
    .replace(/\u00A0/g, ' ')
    .replace(/[–—]/g, '-')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function canonicalizeMinorCategory(value) {
  const normalized = normalizeMode3Label(value);
  if (!normalized) return '';
  return MODE3_MINOR_ALIASES[normalized] || normalized;
}

function buildMode3BucketKey(division, category) {
  return `${normalizeMode3Label(division)}::${canonicalizeMinorCategory(category)}`;
}

/** Expand a canonical minor label into exact verified typo/synonym variants for D1 LIKE lookups. */
function expandMinorAliasVariants(minor) {
  const clean = String(minor || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  const canon = canonicalizeMinorCategory(clean);
  const set = new Set([clean]);
  for (const [alias, target] of Object.entries(MODE3_MINOR_ALIASES)) {
    if (target === canon) set.add(alias);
  }
  return Array.from(set);
}

/**
 * Dynamic per-category quota for K distinct categories under a global cap (default 50):
 *   base = Math.floor(maxTotal / K), rem = maxTotal % K
 *   quota[i] = base + (i < rem ? 1 : 0)
 * Examples (maxTotal = 50): K=1 -> [50], K=2 -> [25,25], K=3 -> [17,17,16],
 * K=4 -> [13,13,12,12], K=5 -> [10,10,10,10,10].
 */
function computeDynamicCategoryQuotas(categoryCount, maxTotal = 50) {
  const safeK = Math.max(0, Number(categoryCount) || 0);
  const safeMax = Math.max(0, Number(maxTotal) || 0);
  if (safeK === 0 || safeMax === 0) return [];
  const base = Math.floor(safeMax / safeK);
  const rem = safeMax % safeK;
  return Array.from({ length: safeK }, (_, i) => base + (i < rem ? 1 : 0));
}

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

  const createdDiff = getCreatedAtMs(b) - getCreatedAtMs(a);
  if (createdDiff !== 0) return createdDiff;

  return String(a.id || '').localeCompare(String(b.id || ''));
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
  // When K <= 10, fetch up to maxTotal (50) per bucket so Pass 2 shortfall
  // redistribution drains exact matches before any major_fallback triggers.
  if (safeCount <= 10) return Math.max(1, maxTotal);
  const quota = Math.ceil(maxTotal / safeCount);
  return Math.min(maxTotal, Math.max(quota + 15, 25));
}

/**
 * Shared dynamic-quota + round-robin interleaving helper reused by both the
 * Mode 3 candidate API and `storeService.js`.
 *
 * Invariants:
 *   1. Buckets arrive in line-item appearance order (C_1 .. C_K), each pre-sorted
 *      strictly by the 4-pillar comparator (Subscribed -> Evaluated incl. 0% ->
 *      Active -> Nearby -> rating DESC, created_at DESC).
 *   2. Pass 1 interleaves round-robin (C_1, C_2, ..., C_K, C_1, ...) up to each
 *      bucket's dynamic quota, deduplicating strictly by vendor ID.
 *   3. Pass 2 (shortfall redistribution) fills any remaining slots up to `limit`
 *      round-robin from buckets that still have unused exact matches.
 */
function interleaveMode3CategoryBuckets(buckets, { limit = 50, preserveBucketOrder = false } = {}) {
  const safeLimit = Math.max(0, Number(limit) || 0);
  if (safeLimit === 0 || !Array.isArray(buckets) || buckets.length === 0) return [];

  const activeBuckets = buckets
    .filter((b) => Array.isArray(b?.vendors) && b.vendors.length > 0)
    .map((b) => ({
      category: String(b.category || '').trim(),
      vendors: b.vendors,
      cursor: 0,
      picked: 0,
    }));

  if (activeBuckets.length === 0) return [];

  if (!preserveBucketOrder) {
    activeBuckets.sort((a, b) => {
      const tierCmp = compareMode3RankedVendors(a.vendors[0], b.vendors[0]);
      if (tierCmp !== 0) return tierCmp;
      return a.vendors.length - b.vendors.length;
    });
  }

  const quotas = computeDynamicCategoryQuotas(activeBuckets.length, safeLimit);
  const result = [];
  const seen = new Set();

  const pickNextFromBucket = (bucket) => {
    while (bucket.cursor < bucket.vendors.length) {
      const candidate = bucket.vendors[bucket.cursor++];
      const key = getVendorDedupeKey(candidate);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      bucket.picked += 1;
      result.push({
        ...candidate,
        matchedCategoryBucket: bucket.category || candidate.matchedCategoryBucket || null,
        matchedBucketCategory: bucket.category || candidate.matchedBucketCategory || candidate.matchedCategoryBucket || null,
      });
      return true;
    }
    return false;
  };

  // Pass 1: strict round-robin up to each bucket's dynamic quota
  while (result.length < safeLimit) {
    let pickedAny = false;
    for (let i = 0; i < activeBuckets.length; i += 1) {
      if (result.length >= safeLimit) break;
      const bucket = activeBuckets[i];
      if (bucket.picked >= quotas[i]) continue;
      if (pickNextFromBucket(bucket)) pickedAny = true;
    }
    if (!pickedAny || activeBuckets.every((b, idx) => b.picked >= quotas[idx] || b.cursor >= b.vendors.length)) break;
  }

  // Pass 2: shortfall redistribution — fill leftover slots round-robin from remaining exact matches
  while (result.length < safeLimit) {
    let pickedAny = false;
    for (const bucket of activeBuckets) {
      if (result.length >= safeLimit) break;
      if (pickNextFromBucket(bucket)) pickedAny = true;
    }
    if (!pickedAny || activeBuckets.every((b) => b.cursor >= b.vendors.length)) break;
  }

  return result.slice(0, safeLimit);
}

function escapeSqlStringLiteral(value) {
  return String(value || '').replace(/'/g, "''");
}

function escapeLikePattern(value) {
  return String(value || '').replace(/[\\%_]/g, '\\$&');
}

function buildMode3SqlOrderBy({ pincode = '', city = '', state = '' } = {}) {
  const pinDigits = normalizeDigits(pincode);
  const pinExpr = `coalesce(json_extract(raw, '$.pincode'), '')`;
  const pinBranches = [];
  if (pinDigits.length >= 6) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 6)}%' THEN 0`);
  }
  if (pinDigits.length >= 3) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 3)}%' THEN 1`);
  }
  if (pinDigits.length >= 2) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 2)}%' THEN 2`);
  }
  if (pinDigits.length >= 1) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 1)}%' THEN 3`);
  }
  const cleanCity = normalizeMode3Label(city || '').replace(/[^a-z0-9 .-]/g, '');
  if (cleanCity) {
    pinBranches.push(`WHEN lower(coalesce(json_extract(raw, '$.city'), '')) = '${escapeSqlStringLiteral(cleanCity)}' THEN 4`);
  }
  const cleanState = normalizeMode3Label(state || '').replace(/[^a-z0-9 .-]/g, '');
  if (cleanState) {
    pinBranches.push(`WHEN lower(coalesce(json_extract(raw, '$.state'), '')) = '${escapeSqlStringLiteral(cleanState)}' THEN 5`);
  }
  const locExpr = pinBranches.length > 0 ? `CASE ${pinBranches.join(' ')} ELSE 6 END ASC` : null;
  const validEvalScore = `json_extract(raw, '$.evaluationScore') IS NOT NULL AND json_extract(raw, '$.evaluationScore') != '' AND CAST(json_extract(raw, '$.evaluationScore') AS REAL) >= 0`;
  return [
    `CASE WHEN (${PAID_VENDOR_SQL_D1}) THEN 0 ELSE 1 END ASC`,
    `CASE WHEN (${validEvalScore}) THEN 0 ELSE 1 END ASC`,
    `CASE WHEN (${validEvalScore}) THEN CAST(json_extract(raw, '$.evaluationScore') AS REAL) ELSE -1 END DESC`,
    `CASE WHEN upper(coalesce(status, '')) = 'ACTIVE' THEN 0 ELSE 1 END ASC`,
    ...(locExpr ? [locExpr] : []),
    `COALESCE(CAST(json_extract(raw, '$.rating') AS REAL), 0) DESC`,
    'created_at DESC',
    'id ASC',
  ].join(', ');
}

function buildMode3PgOrderBy({ pincode = '', city = '', state = '' } = {}) {
  const pinDigits = normalizeDigits(pincode);
  const pinExpr = `coalesce(raw->>'pincode', '')`;
  const pinBranches = [];
  if (pinDigits.length >= 6) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 6)}%' THEN 0`);
  }
  if (pinDigits.length >= 3) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 3)}%' THEN 1`);
  }
  if (pinDigits.length >= 2) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 2)}%' THEN 2`);
  }
  if (pinDigits.length >= 1) {
    pinBranches.push(`WHEN ${pinExpr} LIKE '${pinDigits.slice(0, 1)}%' THEN 3`);
  }
  const cleanCity = normalizeMode3Label(city || '').replace(/[^a-z0-9 .-]/g, '');
  if (cleanCity) {
    pinBranches.push(`WHEN lower(coalesce(raw->>'city', '')) = '${escapeSqlStringLiteral(cleanCity)}' THEN 4`);
  }
  const cleanState = normalizeMode3Label(state || '').replace(/[^a-z0-9 .-]/g, '');
  if (cleanState) {
    pinBranches.push(`WHEN lower(coalesce(raw->>'state', '')) = '${escapeSqlStringLiteral(cleanState)}' THEN 5`);
  }
  const locExpr = pinBranches.length > 0 ? `CASE ${pinBranches.join(' ')} ELSE 6 END ASC` : null;
  const validEvalScore = `raw->>'evaluationScore' IS NOT NULL AND raw->>'evaluationScore' != '' AND CAST(raw->>'evaluationScore' AS DOUBLE PRECISION) >= 0`;
  return [
    `CASE WHEN (${PAID_VENDOR_SQL_PG}) THEN 0 ELSE 1 END ASC`,
    `CASE WHEN (${validEvalScore}) THEN 0 ELSE 1 END ASC`,
    `CASE WHEN (${validEvalScore}) THEN CAST(raw->>'evaluationScore' AS DOUBLE PRECISION) ELSE -1 END DESC`,
    `CASE WHEN upper(coalesce(status, '')) = 'ACTIVE' THEN 0 ELSE 1 END ASC`,
    ...(locExpr ? [locExpr] : []),
    `COALESCE(NULLIF(raw->>'rating', '')::DOUBLE PRECISION, 0) DESC`,
    'created_at DESC',
    'id ASC',
  ].join(', ');
}

const MODE3_CATEGORY_ARRAY_FIELDS = Object.freeze([
  'minorCategories',
  'vendorSelectedCategories',
  'clientMappedCategories',
]);

/**
 * Exact pre-LIMIT SQLite/D1 category-array check using `json_each` across the 3
 * category arrays. Guarantees `LIMIT` never discards exact matches behind
 * name/email-only `raw LIKE` hits regardless of pincode sort order.
 */
function buildD1ExactCategoryArrayClause(exactPlaceholderList) {
  const normExpr = `lower(trim(replace(replace(replace(replace(je.value, char(160), ' '), '–', '-'), '—', '-'), '  ', ' ')))`;
  const branches = MODE3_CATEGORY_ARRAY_FIELDS.map(
    (field) =>
      `(json_type(raw, '$.${field}') = 'array' AND EXISTS (SELECT 1 FROM json_each(raw, '$.${field}') je WHERE ${normExpr} IN (${exactPlaceholderList})))`
  );
  return `(json_valid(raw) AND (${branches.join(' OR ')}))`;
}

/**
 * Exact pre-LIMIT PostgreSQL category-array check using `jsonb_array_elements_text`.
 */
function buildPgExactCategoryArrayClause(arrayParamIndex) {
  const normExpr = `lower(trim(regexp_replace(translate(elem, E'\\u00A0–—', ' --'), '\\s+', ' ', 'g')))`;
  const branches = MODE3_CATEGORY_ARRAY_FIELDS.map(
    (field) =>
      `(jsonb_typeof(raw->'${field}') = 'array' AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(raw->'${field}') elem WHERE ${normExpr} = ANY($${arrayParamIndex}::text[])))`
  );
  return `(${branches.join(' OR ')})`;
}

/**
 * Executes one isolated, division-scoped SELECT per distinct (division, category) bucket
 * sequentially through `pool.query` (HTTP D1 / PostgreSQL parity when `getD1Binding()` is null).
 * Exact category-array matching runs in SQL BEFORE `LIMIT` so pincode never alters exact counts.
 */
async function fetchMinorCategoryBucketsViaPoolSequential(
  minors,
  lookupMajors,
  perCategoryLimit,
  { pincode = '', city = '', state = '', bucketErrors = [] } = {}
) {
  const bucketRows = new Map();
  if (!pool.hasStorage() || !Array.isArray(minors) || minors.length === 0) return bucketRows;

  const defaultMajors = expandCategoryDashVariants(lookupMajors).slice(0, 30);
  if (defaultMajors.length === 0) return bucketRows;

  const d1OrderExpr = buildMode3SqlOrderBy({ pincode, city, state });
  const pgOrderExpr = buildMode3PgOrderBy({ pincode, city, state });

  for (const entry of minors) {
    const isBucketObj = entry && typeof entry === 'object';
    const cleanMinor = String(isBucketObj ? entry.category : entry || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanMinor) continue;
    const bucketKey = isBucketObj && entry.key ? String(entry.key) : cleanMinor;
    const bucketMajors = isBucketObj && Array.isArray(entry.majorFilters) && entry.majorFilters.length > 0
      ? expandCategoryDashVariants(entry.majorFilters).slice(0, 30)
      : defaultMajors;
    if (bucketMajors.length === 0) continue;

    const majorPlaceholders = bucketMajors.map((_, idx) => `$${idx + 1}`).join(', ');
    const termVariants = Array.from(
      new Set(expandMinorAliasVariants(cleanMinor).flatMap((v) => expandCategoryDashVariants([v])))
    ).slice(0, 6);
    const normalizedTerms = Array.from(new Set(termVariants.map((t) => normalizeMode3Label(t)).filter(Boolean)));
    // Coarse prefilter omits the opening quote so leading whitespace (e.g. ["  Laptop\u00A0"])
    // still reaches the exact normalized `json_each` check before LIMIT runs.
    const patterns = termVariants.map((t) => `%${escapeLikePattern(t.toLowerCase())}%`);
    const d1MinorClauses = patterns.map((_, idx) => `raw LIKE $${bucketMajors.length + idx + 1} ESCAPE '\\'`).join(' OR ');
    const exactStart = bucketMajors.length + patterns.length;
    const exactPlaceholders = normalizedTerms.map((_, idx) => `$${exactStart + idx + 1}`).join(', ');
    const d1ExactClause = buildD1ExactCategoryArrayClause(exactPlaceholders);
    const pgExactClause = buildPgExactCategoryArrayClause(2);

    const d1Params = [...bucketMajors, ...patterns, ...normalizedTerms, perCategoryLimit];
    const pgParams = [bucketMajors, normalizedTerms, perCategoryLimit];
    const d1LimitPlaceholder = `$${d1Params.length}`;

    const pgSql = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE lower(major_category) = ANY($1::text[])
        AND ${pgExactClause}
        AND lower(raw->>'buyerId') IS NULL
        AND lower(raw->>'buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${pgOrderExpr}
      LIMIT $3`;

    const d1Sql = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE major_category COLLATE NOCASE IN (${majorPlaceholders})
        AND (${d1MinorClauses})
        AND ${d1ExactClause}
        AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
        AND json_extract(raw, '$.buyerId') IS NULL
        AND json_extract(raw, '$.buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${d1OrderExpr}
      LIMIT ${d1LimitPlaceholder}`;

    try {
      const res = await pool.query(pgSql, pgParams, {
        d1: true,
        d1Text: d1Sql,
        d1Params,
        useCache: true,
        tag: 'vendors',
        ttlMs: 30000,
      });
      const parsed = (Array.isArray(res?.rows) ? res.rows : []).map((row) => {
        const v = parseRawObject(row.raw);
        if (row.id && !v.id) v.id = row.id;
        if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
        if (row.created_at && !v.created_at) v.created_at = row.created_at;
        return v;
      });
      bucketRows.set(bucketKey, parsed);
    } catch (err) {
      bucketErrors.push({ bucket: bucketKey, error: err?.message || 'query_failed' });
      bucketRows.set(bucketKey, []);
      logger.warn('Mode 3 per-bucket pool query failed; continuing remaining buckets', { bucket: bucketKey, error: err?.message }, 'MODE3_VENDOR_QUERIES');
    }
  }
  return bucketRows;
}

/**
 * Fallback sequential pool queries for 0-exact buckets against their parent majors.
 */
async function fetchMajorFallbackBucketsViaPoolSequential(
  majors,
  perCategoryLimit,
  { pincode = '', city = '', state = '', bucketErrors = [] } = {}
) {
  const bucketRows = new Map();
  if (!pool.hasStorage() || !Array.isArray(majors) || majors.length === 0) return bucketRows;

  const d1OrderExpr = buildMode3SqlOrderBy({ pincode, city, state });
  const pgOrderExpr = buildMode3PgOrderBy({ pincode, city, state });

  for (const major of majors) {
    const cleanMajor = String(major || '').trim();
    if (!cleanMajor) continue;
    const variants = expandCategoryDashVariants([cleanMajor]).slice(0, 4);
    const placeholders = variants.map((_, idx) => `$${idx + 1}`).join(', ');
    const d1Params = [...variants, perCategoryLimit];
    const pgParams = [variants, perCategoryLimit];

    const pgSql = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE lower(major_category) = ANY($1::text[])
        AND lower(raw->>'buyerId') IS NULL
        AND lower(raw->>'buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${pgOrderExpr}
      LIMIT $2`;

    const d1Sql = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE major_category COLLATE NOCASE IN (${placeholders})
        AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
        AND json_extract(raw, '$.buyerId') IS NULL
        AND json_extract(raw, '$.buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${d1OrderExpr}
      LIMIT $${d1Params.length}`;

    try {
      const res = await pool.query(pgSql, pgParams, {
        d1: true,
        d1Text: d1Sql,
        d1Params,
        useCache: true,
        tag: 'vendors',
        ttlMs: 30000,
      });
      const parsed = (Array.isArray(res?.rows) ? res.rows : []).map((row) => {
        const v = parseRawObject(row.raw);
        if (row.id && !v.id) v.id = row.id;
        if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
        if (row.created_at && !v.created_at) v.created_at = row.created_at;
        return v;
      });
      bucketRows.set(cleanMajor, parsed);
    } catch (err) {
      bucketErrors.push({ bucket: `major:${cleanMajor}`, error: err?.message || 'fallback_failed' });
      bucketRows.set(cleanMajor, []);
      logger.warn('Mode 3 major fallback pool query failed', { major: cleanMajor, error: err?.message }, 'MODE3_VENDOR_QUERIES');
    }
  }
  return bucketRows;
}

/**
 * Executes one slim, indexed SELECT per distinct (division, category) bucket inside a SINGLE
 * D1 `env.DB.batch(statements)` call (chunked safely when category count is large).
 * Exact category-array matching runs in SQL BEFORE `LIMIT` so pincode never alters exact counts.
 */
async function fetchMinorCategoryBucketsViaD1Batch(db, minors, lookupMajors, perCategoryLimit, { pincode = '', city = '', state = '' } = {}) {
  const bucketRows = new Map();
  if (!db || !Array.isArray(minors) || minors.length === 0) return bucketRows;

  const defaultMajors = expandCategoryDashVariants(lookupMajors).slice(0, 30);
  if (defaultMajors.length === 0) return bucketRows;

  const orderExpr = buildMode3SqlOrderBy({ pincode, city, state });
  const statements = [];
  const keys = [];
  for (const entry of minors) {
    const isBucketObj = entry && typeof entry === 'object';
    const cleanMinor = String(isBucketObj ? entry.category : entry || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanMinor) continue;
    const bucketKey = isBucketObj && entry.key ? String(entry.key) : cleanMinor;
    const bucketMajors = isBucketObj && Array.isArray(entry.majorFilters) && entry.majorFilters.length > 0
      ? expandCategoryDashVariants(entry.majorFilters).slice(0, 30)
      : defaultMajors;
    if (bucketMajors.length === 0) continue;

    const majorPlaceholders = bucketMajors.map((_, idx) => `$${idx + 1}`).join(', ');
    const termVariants = Array.from(
      new Set(expandMinorAliasVariants(cleanMinor).flatMap((v) => expandCategoryDashVariants([v])))
    ).slice(0, 6);
    const normalizedTerms = Array.from(new Set(termVariants.map((t) => normalizeMode3Label(t)).filter(Boolean)));
    // Coarse prefilter omits the opening quote so leading whitespace (e.g. ["  Laptop\u00A0"])
    // still reaches the exact normalized `json_each` check before LIMIT runs.
    const patterns = termVariants.map((t) => `%${escapeLikePattern(t.toLowerCase())}%`);
    const minorClauses = patterns.map((_, idx) => `raw LIKE $${bucketMajors.length + idx + 1} ESCAPE '\\'`).join(' OR ');
    const exactStart = bucketMajors.length + patterns.length;
    const exactPlaceholders = normalizedTerms.map((_, idx) => `$${exactStart + idx + 1}`).join(', ');
    const d1ExactClause = buildD1ExactCategoryArrayClause(exactPlaceholders);
    const params = [...bucketMajors, ...patterns, ...normalizedTerms, perCategoryLimit];
    const limitPlaceholder = `$${params.length}`;
    const text = `SELECT id, created_at, updated_at, raw FROM vendors
      WHERE major_category COLLATE NOCASE IN (${majorPlaceholders})
        AND (${minorClauses})
        AND ${d1ExactClause}
        AND (source IS NULL OR source NOT IN ${PUBLIC_EXCLUDE_SOURCES_SQL})
        AND json_extract(raw, '$.buyerId') IS NULL
        AND json_extract(raw, '$.buyerAccountId') IS NULL
        AND (status IS NULL OR upper(status) != 'INACTIVE')
      ORDER BY ${orderExpr}
      LIMIT ${limitPlaceholder}`;
    statements.push({ text, params });
    keys.push(bucketKey);
  }

  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    const stmtChunk = statements.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const keyChunk = keys.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const batchResults = await d1Bridge.batchD1(db, stmtChunk);
    for (let j = 0; j < keyChunk.length; j += 1) {
      // `d1Bridge.batchD1` normalizes Workers `{ results, meta }` into `{ rows, rowCount }`;
      // accept both shapes so Worker D1 never silently drops bucket rows to 0.
      const entryResult = batchResults?.[j];
      const rawRows = Array.isArray(entryResult?.rows)
        ? entryResult.rows
        : (Array.isArray(entryResult?.results) ? entryResult.results : []);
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
 * Fallback D1 batch for sparse minor categories (0 exact matches) against their parent majors.
 */
async function fetchMajorFallbackBucketsViaD1Batch(db, majors, perCategoryLimit, { pincode = '', city = '', state = '' } = {}) {
  const bucketRows = new Map();
  if (!db || !Array.isArray(majors) || majors.length === 0) return bucketRows;

  const orderExpr = buildMode3SqlOrderBy({ pincode, city, state });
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
      ORDER BY ${orderExpr}
      LIMIT $${params.length}`;
    statements.push({ text, params });
    keys.push(cleanMajor);
  }

  for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
    const stmtChunk = statements.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const keyChunk = keys.slice(i, i + D1_BATCH_CHUNK_SIZE);
    const batchResults = await d1Bridge.batchD1(db, stmtChunk);
    for (let j = 0; j < keyChunk.length; j += 1) {
      // `d1Bridge.batchD1` normalizes Workers `{ results, meta }` into `{ rows, rowCount }`;
      // accept both shapes so Worker D1 never silently drops bucket rows to 0.
      const entryResult = batchResults?.[j];
      const rawRows = Array.isArray(entryResult?.rows)
        ? entryResult.rows
        : (Array.isArray(entryResult?.results) ? entryResult.results : []);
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
  buckets = null,
  pincode = '',
  location = '',
  city = '',
  state = '',
  limit = VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS,
  domainQueries,
  storeService,
} = {}) {
  const startMs = Date.now();
  const bucketErrors = [];
  let exactMs = 0;
  let fallbackMs = 0;
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS || 50);
  const destination = { pincode, location, city, state };
  const callerMajors = Array.from(new Set((majors || []).map((m) => String(m || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim()).filter(Boolean)));
  const callerMajorNormSet = new Set(callerMajors.map((m) => normalizeMode3Label(m)));

  // Build normalized (division, category) buckets preserving appearance order.
  // Never alias "Hardware" (IT) with "Hardwares" (Engineering Spares - Mechanical).
  const seenBucketKeys = new Set();
  const resolvedBuckets = [];
  const addBucket = (divisionRaw, categoryRaw) => {
    const cleanCat = String(categoryRaw || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const cleanDiv = String(divisionRaw || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    if (!cleanCat) return;
    const key = buildMode3BucketKey(cleanDiv, cleanCat);
    if (seenBucketKeys.has(key)) return;
    seenBucketKeys.add(key);
    resolvedBuckets.push({
      key,
      division: cleanDiv,
      category: cleanCat,
      majorFilters: cleanDiv ? [cleanDiv] : [],
    });
  };

  if (Array.isArray(buckets) && buckets.length > 0) {
    for (const b of buckets) {
      addBucket(b?.division || b?.major || b?.majorCategory || '', b?.category || b?.minor || b?.minorCategory || '');
    }
  } else {
    for (const rawMinor of minors || []) {
      const clean = String(rawMinor || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
      if (!clean) continue;
      let div = '';
      if (storeService && typeof storeService._majorCategoriesForMinors === 'function') {
        const mapped = storeService._majorCategoriesForMinors([clean], { allMajors: true }) || [];
        const matchedCaller = callerMajorNormSet.size > 0
          ? mapped.filter((m) => callerMajorNormSet.has(normalizeMode3Label(m)))
          : mapped;
        if (matchedCaller.length === 1) {
          div = matchedCaller[0];
        } else if (mapped.length === 1) {
          div = mapped[0];
        }
      }
      addBucket(div, clean);
    }
  }

  const uniqueMinors = resolvedBuckets.map((b) => b.category);
  const inferredMajors = uniqueMinors.length > 0 && storeService && typeof storeService._majorCategoriesForMinors === 'function'
    ? storeService._majorCategoriesForMinors(uniqueMinors, { allMajors: true })
    : [];
  const lookupMajors = Array.from(new Set([
    ...callerMajors,
    ...resolvedBuckets.map((b) => b.division).filter(Boolean),
    ...(inferredMajors || []),
  ].filter(Boolean)));
  for (const b of resolvedBuckets) {
    if (b.majorFilters.length === 0) b.majorFilters = lookupMajors;
  }

  const pinOpts = pincode ? [{ pincode }] : [];
  const perCategoryLimit = computePerCategoryLimit(resolvedBuckets.length || lookupMajors.length || 1, safeLimit);

  if (resolvedBuckets.length === 0 && lookupMajors.length === 0) {
    return [];
  }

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

  const vendorMatchesBucket = (vendor, bucket) => {
    const targetCanon = canonicalizeMinorCategory(bucket.category);
    if (!targetCanon) return false;
    if (bucket.division) {
      const vDiv = normalizeMode3Label(vendor?.majorCategory || vendor?.category || '');
      const bDiv = normalizeMode3Label(bucket.division);
      if (vDiv && vDiv !== bDiv) return false;
    }
    const lists = [vendor?.minorCategories, vendor?.vendorSelectedCategories, vendor?.clientMappedCategories];
    const directAliasMatch = lists.some(
      (arr) => Array.isArray(arr) && arr.some((c) => canonicalizeMinorCategory(c) === targetCanon)
    );
    if (directAliasMatch) return true;
    if (storeService && typeof storeService.vendorCoversMinorCategory === 'function') {
      return expandMinorAliasVariants(bucket.category).some((variant) => storeService.vendorCoversMinorCategory(vendor, variant));
    }
    return false;
  };

  const getExactMatchedBuckets = (vendor) =>
    resolvedBuckets.filter((bucket) => vendorMatchesBucket(vendor, bucket));

  const d1Db = typeof d1Bridge.getD1Binding === 'function' ? d1Bridge.getD1Binding() : null;
  const isProcucev = (v) => !storeService?.isProcucevVendor || storeService.isProcucevVendor(v);

  let interleavedMinor = [];
  const perBucketExactCounts = {};
  const perBucketFallbackCounts = {};
  const emptyBuckets = [];
  const exactStartMs = Date.now();
  if (resolvedBuckets.length > 0) {
    let minorBucketRows = new Map();
    let d1BatchSucceeded = false;
    if (d1Db && lookupMajors.length > 0) {
      try {
        minorBucketRows = await fetchMinorCategoryBucketsViaD1Batch(
          d1Db,
          resolvedBuckets,
          lookupMajors,
          perCategoryLimit,
          { pincode, city, state }
        );
        d1BatchSucceeded = minorBucketRows.size > 0;
      } catch (err) {
        minorBucketRows = new Map();
        bucketErrors.push({ bucket: 'd1_batch_minor', error: err?.message || 'batch_failed' });
        logger.warn('Mode 3 D1 batch minor lookup failed; falling back to per-bucket pool queries', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
      }
    }

    if (minorBucketRows.size === 0 && pool.hasStorage() && lookupMajors.length > 0) {
      minorBucketRows = await fetchMinorCategoryBucketsViaPoolSequential(
        resolvedBuckets,
        lookupMajors,
        perCategoryLimit,
        { pincode, city, state, bucketErrors }
      );
    }

    const hasAnyMinorRow = Array.from(minorBucketRows.values()).some((rows) => Array.isArray(rows) && rows.length > 0);
    // Only use legacy domainQueries fallback when D1 batch did not succeed (never overwrite
    // valid Worker D1 per-bucket results with a merged cross-division LIMIT 100 query).
    if (!hasAnyMinorRow && !d1BatchSucceeded && domainQueries && typeof domainQueries.getPublicVendorsByMinorCategoryFromDB === 'function' && lookupMajors.length > 0) {
      const aliasExpandedMinors = uniqueMinors.flatMap(expandMinorAliasVariants);
      const searchTerms = storeService && typeof storeService.minorSearchTerms === 'function'
        ? storeService.minorSearchTerms(aliasExpandedMinors)
        : aliasExpandedMinors;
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
      for (const bucket of resolvedBuckets) {
        minorBucketRows.set(bucket.key, collected.filter((v) => vendorMatchesBucket(v, bucket)));
      }
    }

    const minorBuckets = resolvedBuckets.map((bucket) => {
      // Exact-only bucket invariant: subscribed/evaluated/raw vendors enter bucket B_i
      // ONLY if they actually match normalized (division, category) bucket B_i.
      const rawRows = minorBucketRows.get(bucket.key) || minorBucketRows.get(bucket.category) || [];
      const poolForBucket = [
        ...subscribedPool.filter((v) => vendorMatchesBucket(v, bucket)),
        ...evaluatedPool.filter((v) => vendorMatchesBucket(v, bucket)),
        ...rawRows.filter((v) => isProcucev(v) && vendorMatchesBucket(v, bucket)),
      ];
      const ranked = annotateAndRankMode3Vendors(poolForBucket, {
        evaluationScoresByVendorId,
        matchType: 'exact',
        destination,
        limit: perCategoryLimit,
      }).map((v) => {
        const matchedRfqBuckets = getExactMatchedBuckets(v);
        const matchedNames = matchedRfqBuckets.length > 0
          ? matchedRfqBuckets.map((b) => b.category)
          : [bucket.category];
        return {
          ...v,
          matchType: 'exact',
          matchedRfqCategories: matchedNames,
          matchedCategoryBucket: bucket.category,
          matchedBucketCategory: bucket.category,
          matchedExactCount: matchedNames.length,
        };
      });
      perBucketExactCounts[bucket.key] = ranked.length;
      if (ranked.length === 0) emptyBuckets.push(bucket);
      return { category: bucket.category, vendors: ranked };
    });

    interleavedMinor = interleaveMode3CategoryBuckets(minorBuckets, {
      limit: safeLimit,
      preserveBucketOrder: true,
    });
  }
  exactMs = Date.now() - exactStartMs;

  if (interleavedMinor.length >= safeLimit) {
    logger.info('Mode 3 ranked candidates summary', {
      K: resolvedBuckets.length,
      quotas: computeDynamicCategoryQuotas(resolvedBuckets.length, safeLimit),
      perBucketExactCounts,
      perBucketFallbackCounts,
      bucketErrors,
      totalReturned: interleavedMinor.length,
      targetMax: safeLimit,
      exactMs,
      fallbackMs: 0,
      durationMs: Date.now() - startMs,
    }, 'MODE3_VENDOR_QUERIES');
    return interleavedMinor.slice(0, safeLimit);
  }

  // Parent-major top-up:
  // Exact-match minor-category vendors always appear first (round-robin interleaved
  // across buckets). When the exact matches total fewer than `safeLimit`, top up the
  // remaining slots from the parent major divisions of any under-filled buckets
  // (deduplicated by vendor id), preserving all exact matches at the top.
  const seenIds = new Set(interleavedMinor.map(getVendorDedupeKey).filter(Boolean));
  const underfilledBuckets = resolvedBuckets.filter(
    (b) => (perBucketExactCounts[b.key] || 0) < perCategoryLimit
  );
  const topUpBuckets = underfilledBuckets.length > 0 ? underfilledBuckets : emptyBuckets;
  const topUpMinorCategories = topUpBuckets.map((b) => b.category);
  const topUpBucketDivisions = topUpBuckets.map((b) => b.division).filter(Boolean);
  const fallbackMajors = resolvedBuckets.length === 0
    ? lookupMajors
    : (topUpBucketDivisions.length > 0
      ? Array.from(new Set(topUpBucketDivisions))
      : (topUpMinorCategories.length > 0 && storeService && typeof storeService._majorCategoriesForMinors === 'function'
        ? Array.from(new Set(storeService._majorCategoriesForMinors(topUpMinorCategories, { allMajors: true }).filter(Boolean)))
        : (topUpMinorCategories.length > 0 ? lookupMajors : [])));

  let majorFallback = [];
  const fallbackStartMs = Date.now();
  if (fallbackMajors.length > 0) {
    let majorRows = [];
    if (d1Db) {
      try {
        const majorMap = await fetchMajorFallbackBucketsViaD1Batch(d1Db, fallbackMajors, perCategoryLimit, { pincode, city, state });
        for (const [mKey, rows] of majorMap.entries()) {
          perBucketFallbackCounts[mKey] = rows.length;
          majorRows.push(...rows);
        }
      } catch (err) {
        bucketErrors.push({ bucket: 'd1_batch_major', error: err?.message || 'batch_failed' });
        logger.warn('Mode 3 D1 batch major fallback failed; falling back to pool queries', { error: err?.message }, 'MODE3_VENDOR_QUERIES');
      }
    }
    if (majorRows.length === 0 && pool.hasStorage()) {
      const majorMap = await fetchMajorFallbackBucketsViaPoolSequential(fallbackMajors, perCategoryLimit, { pincode, city, state, bucketErrors });
      for (const [mKey, rows] of majorMap.entries()) {
        perBucketFallbackCounts[mKey] = rows.length;
        majorRows.push(...rows);
      }
    }
    if (majorRows.length === 0 && domainQueries && typeof domainQueries.getPublicVendorsByMajorCategoryFromDB === 'function') {
      majorRows = await domainQueries.getPublicVendorsByMajorCategoryFromDB(
        fallbackMajors,
        Math.max(safeLimit * 2, 100),
        ...pinOpts
      );
    }

    const majorSet = new Set(fallbackMajors.map((m) => normalizeMode3Label(m)));
    const majorCandidates = [
      ...subscribedPool,
      ...evaluatedPool,
      ...(Array.isArray(majorRows) ? majorRows : []),
    ].filter((v) => {
      if (!v || isVendorInactive(v) || !isProcucev(v)) return false;
      const vMaj = normalizeMode3Label(v.majorCategory || v.category || '');
      if (majorSet.size > 0 && vMaj && !majorSet.has(vMaj)) return false;
      const key = getVendorDedupeKey(v);
      return key && !seenIds.has(key);
    });

    majorFallback = annotateAndRankMode3Vendors(majorCandidates, {
      evaluationScoresByVendorId,
      matchType: 'major_fallback',
      destination,
      limit: safeLimit - interleavedMinor.length,
    }).map((v) => {
      const bucketLabel = v.majorCategory || fallbackMajors[0] || null;
      return {
        ...v,
        matchType: 'major_fallback',
        matchedRfqCategories: [],
        matchedCategoryBucket: bucketLabel,
        matchedBucketCategory: bucketLabel,
        matchedExactCount: 0,
      };
    });
  }

  const final = [...interleavedMinor];
  for (const v of majorFallback) {
    if (final.length >= safeLimit) break;
    const key = getVendorDedupeKey(v);
    if (!key || seenIds.has(key)) continue;
    seenIds.add(key);
    final.push(v);
  }
  fallbackMs = Date.now() - fallbackStartMs;
  logger.info('Mode 3 ranked candidates summary', {
    K: resolvedBuckets.length || lookupMajors.length,
    quotas: computeDynamicCategoryQuotas(resolvedBuckets.length || lookupMajors.length || 1, safeLimit),
    perBucketExactCounts,
    perBucketFallbackCounts,
    bucketErrors,
    totalReturned: final.length,
    targetMax: safeLimit,
    exactMs,
    fallbackMs,
    durationMs: Date.now() - startMs,
  }, 'MODE3_VENDOR_QUERIES');
  return final.slice(0, safeLimit);
}

module.exports = {
  FREE_VENDOR_PLANS,
  MODE3_MINOR_ALIASES,
  normalizeMode3Label,
  canonicalizeMinorCategory,
  buildMode3BucketKey,
  expandMinorAliasVariants,
  buildMode3SqlOrderBy,
  buildMode3PgOrderBy,
  escapeLikePattern,
  buildD1ExactCategoryArrayClause,
  buildPgExactCategoryArrayClause,
  computeDynamicCategoryQuotas,
  isVendorSubscribedForMode3,
  normalizeEvaluationScore,
  isVendorAccountStrictlyActive,
  computeLocationTier,
  compareMode3RankedVendors,
  annotateAndRankMode3Vendors,
  computePerCategoryLimit,
  interleaveMode3CategoryBuckets,
  fetchMinorCategoryBucketsViaD1Batch,
  fetchMinorCategoryBucketsViaPoolSequential,
  fetchMajorFallbackBucketsViaD1Batch,
  fetchMajorFallbackBucketsViaPoolSequential,
  fetchEvaluatedVendorScoresFromDB,
  fetchSubscribedPublicVendorsByMajorsFromDB,
  fetchEvaluatedPublicVendorsByMajorsFromDB,
  getMode3RankedPublicVendorsFromDB,
};
