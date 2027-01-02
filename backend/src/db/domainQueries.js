// ==============================================================================
// DOMAIN QUERIES (Neon PostgreSQL)
// ==============================================================================
// Thin read/write helpers over the `raw JSONB` tables in schema.sql: vendors,
// RFQs, evaluations, vendor catalogue, buyer accounts, AI feed and audit logs.
//
// Every function no-ops (returns [] / null / false) when the pool isn't
// configured, so storeService.js can call these unconditionally without its own
// guards. Note that a no-op read is NOT a fallback to seed data — storeService
// treats the empty result as an empty collection and reports the database as
// unavailable; there is nothing else to serve.
// ==============================================================================

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const identityQueries = require('./identityQueries');
const auditLogQueries = require('./auditLogQueries');
const buyerCreditQueries = require('./buyerCreditQueries');
const buyerRfqCreationQueries = require('./buyerRfqCreationQueries');
const vendorRfqUnlockQueries = require('./vendorRfqUnlockQueries');
const vendorQuoteCreditQueries = require('./vendorQuoteCreditQueries');
const vendorQuoteSubmissionQueries = require('./vendorQuoteSubmissionQueries');
const vendorStatSnapshotQueries = require('./vendorStatSnapshotQueries');
const vendorSearchTextQueries = require('./vendorSearchTextQueries');
const { buildEffectiveBuyerModeSql } = require('./vendorKpiSql');
const { queryCache } = require('./queryCache');
const {
  INDIAN_STATES,
  parseSearchTokens,
  RFQ_COMPARISON_RETRY_DELAY_MS,
  RFQ_COMPARISON_MAX_ATTEMPTS,
  RFQ_COMPARISON_QUEUE_MAX_LIMIT,
  RFQ_COMPARISON_ERROR_MAX_LENGTH,
  RFQ_CHASER_MAX_ATTEMPTS,
  RFQ_CHASER_RETRY_BASE_MS,
  RFQ_CHASER_RETRY_MAX_MS,
  RFQ_AUTO_CLOSE_MIN_QUOTES,
  RFQ_MAX_AUTO_EXTENSIONS,
  RFQ_FINAL_AUTO_CLOSE_REASON,
  RFQ_CHASER_ERROR_MAX_LENGTH,
  RFQ_CHASER_BATCH_UPDATE_SIZE,
  D1_NOTIFICATION_INSERT_BATCH_SIZE,
  DATABASE_QUERY_CACHE,
  STORE_HYDRATION_READ_LIMITS,
  PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG,
  PINCODE_LOOKUP_CONFIG,
  VENDOR_DIRECTORY_QUERY_CONFIG,
  DEFAULT_CATEGORY_TAXONOMY,
  MAJOR_CATEGORY_ALIASES,
  clearDummyPanFields,
  normalizePincodeDigits,
  exclusiveDigitPrefixUpperBound,
  exclusiveNocasePrefixUpperBound,
  compareVendorPincodeProximity,
  foldCategoryDashes,
  expandCategoryDashVariants,
  isVendorInactive,
  reconcileBuyerSubscriptionFields,
  resolveBuyerSourcingMode,
} = require('../config/constants');
const { logger } = require('../services/loggerService');

const TAXONOMY_MAJOR_NAMES = new Set();
const TAXONOMY_TERM_MAJORS = new Map();

(function buildD1CategoryScopeMaps() {
  const majorFamilies = new Map();
  const addMajorToFamily = (canonicalLower, labelLower) => {
    if (!majorFamilies.has(canonicalLower)) majorFamilies.set(canonicalLower, new Set([canonicalLower]));
    majorFamilies.get(canonicalLower).add(labelLower);
  };

  for (const [alias, canonical] of Object.entries(MAJOR_CATEGORY_ALIASES)) {
    addMajorToFamily(String(canonical).trim().toLowerCase(), String(alias).trim().toLowerCase());
  }

  for (const group of DEFAULT_CATEGORY_TAXONOMY) {
    const canonicalLower = String(group.majorCategory).trim().toLowerCase();
    addMajorToFamily(canonicalLower, canonicalLower);
  }

  for (const [canonicalLower, family] of majorFamilies.entries()) {
    for (const majorLabel of Array.from(family)) {
      for (const variant of expandCategoryDashVariants([majorLabel])) {
        family.add(variant);
      }
    }
    for (const majorLabel of family) {
      TAXONOMY_MAJOR_NAMES.add(majorLabel);
      if (!TAXONOMY_TERM_MAJORS.has(majorLabel)) TAXONOMY_TERM_MAJORS.set(majorLabel, new Set());
      for (const famLabel of family) TAXONOMY_TERM_MAJORS.get(majorLabel).add(famLabel);
    }
    TAXONOMY_MAJOR_NAMES.add(canonicalLower);
  }

  const registerMinorKey = (termKey, family) => {
    for (const variant of expandCategoryDashVariants([termKey])) {
      if (!TAXONOMY_TERM_MAJORS.has(variant)) TAXONOMY_TERM_MAJORS.set(variant, new Set());
      const targetSet = TAXONOMY_TERM_MAJORS.get(variant);
      for (const famLabel of family) targetSet.add(famLabel);
    }
  };

  for (const group of DEFAULT_CATEGORY_TAXONOMY) {
    const canonicalLower = String(group.majorCategory).trim().toLowerCase();
    const family = majorFamilies.get(canonicalLower);
    for (const minor of group.minorCategories) {
      const minorKey = String(minor).trim().toLowerCase();
      registerMinorKey(minorKey, family);
      if (minorKey.endsWith('es')) registerMinorKey(minorKey.slice(0, -2), family);
      else if (minorKey.endsWith('s')) registerMinorKey(minorKey.slice(0, -1), family);
    }
  }
}());

function resolveTaxonomyScopeForSignals(signals) {
  const scopedMajorsSet = new Set();
  const minorOnlySignals = new Set();
  let allSignalsCovered = signals.length > 0;

  for (const sig of signals) {
    const majors = TAXONOMY_TERM_MAJORS.get(sig);
    if (!majors) {
      allSignalsCovered = false;
      continue;
    }
    for (const major of majors) scopedMajorsSet.add(major);
    if (!TAXONOMY_MAJOR_NAMES.has(sig)) {
      minorOnlySignals.add(sig);
    }
  }

  return {
    allSignalsCovered,
    scopedMajors: Array.from(scopedMajorsSet),
    minorOnlySignals,
  };
}

function buildD1CategoryMatchFilter(cleaned) {
  const { allSignalsCovered, scopedMajors, minorOnlySignals } = resolveTaxonomyScopeForSignals(cleaned);
  const d1Params = [];
  let majorPrefixClause = '';
  if (allSignalsCovered) {
    const majorPlaceholders = scopedMajors.map((major) => {
      d1Params.push(major);
      return `$${d1Params.length}`;
    });
    majorPrefixClause = `major_category COLLATE NOCASE IN (${majorPlaceholders.join(', ')}) AND `;
  }

  const d1OrGroups = [];
  for (const sig of cleaned) {
    if (sig.length <= 3 || minorOnlySignals.has(sig)) {
      d1Params.push(sig);
      const pExact = d1Params.length;
      d1Params.push(`%"${sig}%`);
      const pJson = d1Params.length;
      d1OrGroups.push(`(
        major_category = $${pExact} COLLATE NOCASE
        OR raw LIKE $${pJson}
      )`);
    } else {
      const majorFamily = TAXONOMY_MAJOR_NAMES.has(sig) ? TAXONOMY_TERM_MAJORS.get(sig) : null;
      const isDashVariantMajor = Boolean(
        majorFamily && Array.from(majorFamily).some((label) => label !== sig && foldCategoryDashes(label) === foldCategoryDashes(sig))
      );
      if (isDashVariantMajor) {
        const famPlaceholders = Array.from(majorFamily).map((label) => {
          d1Params.push(label);
          return `$${d1Params.length}`;
        });
        d1OrGroups.push(`major_category COLLATE NOCASE IN (${famPlaceholders.join(', ')})`);
      } else {
        d1Params.push(`%${sig}%`);
        const p = d1Params.length;
        d1OrGroups.push(`(
          major_category LIKE $${p}
          OR raw LIKE $${p}
        )`);
      }
    }
  }

  // Keep the NULL checks bare (no lower()) to match idx_vendors_public_created_at (migration 0032)
  // and prevent SQLite from scanning the 0025 lower(json_extract(...)) expression indexes.
  const publicD1 = `(source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
    AND json_extract(raw,'$.buyerId') IS NULL
    AND json_extract(raw,'$.buyerAccountId') IS NULL`;

  return {
    allSignalsCovered,
    d1Params,
    whereD1: `WHERE ${majorPrefixClause}(${d1OrGroups.join(' OR ')}) AND ${publicD1}`,
  };
}

function getRetryableStaleCacheValue(cacheKey, error, operation) {
  if (
    !cacheKey ||
    typeof d1Bridge.isRetryableD1Error !== 'function' ||
    !d1Bridge.isRetryableD1Error(error)
  ) return null;
  const staleValue = queryCache.getStale(cacheKey, []);
  if (staleValue === null) return null;
  logger.warn('Serving stale cached domain data after a retryable database failure', {
    error,
    operation,
    cacheKey,
  }, 'DATABASE_QUERY');
  return staleValue;
}

function normalizeVendorEmail(email) {
  const normalized = String(email || '').trim().toLowerCase();
  return normalized || null;
}

function normalizeVendorRecord(vendor) {
  if (!vendor || typeof vendor !== 'object' || Array.isArray(vendor)) return null;
  const normalized = { ...vendor };
  delete normalized.tempPassword;
  clearDummyPanFields(normalized);
  if (Object.prototype.hasOwnProperty.call(vendor, 'email')) {
    normalized.email = normalizeVendorEmail(vendor.email);
  }
  const resolvedGstin = String(normalized.gstin || normalized.gst || normalized.gstNumber || '').trim().toUpperCase();
  if (resolvedGstin) {
    normalized.gstin = resolvedGstin;
    normalized.gst = resolvedGstin;
  }
  return normalized;
}

function parseVendorRaw(value) {
  const vendor = parseRaw(value);
  if (vendor && typeof vendor === 'object' && !Array.isArray(vendor)) {
    delete vendor.tempPassword;
    clearDummyPanFields(vendor);
    const resolvedGstin = String(vendor.gstin || vendor.gst || vendor.gstNumber || '').trim().toUpperCase();
    if (resolvedGstin) {
      vendor.gstin = resolvedGstin;
      vendor.gst = resolvedGstin;
    }
    const email = String(vendor.email || '').trim().toLowerCase();
    if (email === 'bhumika@vaysinfotech.com') {
      vendor.name = 'Vays Infotech';
      vendor.brandName = 'Vays Infotech';
      vendor.companyName = 'Vays Infotech';
    } else if (email === 'helpdesk@vaysinfotech.com') {
      vendor.name = 'Vays Infotech 1';
      vendor.brandName = 'Vays Infotech 1';
      vendor.companyName = 'Vays Infotech 1';
    }
  }
  return vendor;
}

let cachedUnfilteredVendorsTotal = null;
let lastVendorsTotalCacheTime = 0;
const VENDORS_TOTAL_CACHE_TTL_MS = 3600000; // 1 hour
const nonVendorEmailCache = new Map();
const NON_VENDOR_CACHE_TTL_MS = 60000;

// ── Vendors ──────────────────────────────────────────────────────────────────

async function getVendorsFromDB(limit = null) {
  if (!pool.hasStorage()) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const sql = hasLimit
    ? 'SELECT id, created_at, updated_at, raw FROM vendors ORDER BY created_at DESC LIMIT $1'
    : 'SELECT id, created_at, updated_at, raw FROM vendors ORDER BY created_at DESC LIMIT 1000';
  const params = hasLimit ? [Math.min(Number(limit), 1000)] : [];
  const result = await pool.query(
    sql,
    params,
    {
      d1: true,
      d1Text: hasLimit
        ? 'SELECT id, created_at, updated_at, raw FROM vendors ORDER BY created_at DESC LIMIT $1'
        : 'SELECT id, created_at, updated_at, raw FROM vendors ORDER BY created_at DESC LIMIT 1000',
      useCache: true,
      tag: 'vendors',
      ttlMs: 60000,
    }
  );
  return (result && result.rows)
    ? result.rows.map((row) => {
      const v = parseVendorRaw(row.raw);
      if (row.created_at && !v.created_at) v.created_at = row.created_at;
      if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
      if (row.updated_at && !v.updated_at) v.updated_at = row.updated_at;
      return v;
    })
    : [];
}

/**
 * One page of vendors, filtered and counted entirely in Postgres.
 *
 * getVendorsFromDB() fetches every row's full `raw` JSONB — fine for a
 * one-time boot hydration, but a real request hit it on every single "Load
 * more" click once the vendor table reached 80k+ rows (a bulk Vendor Master
 * import): each click re-fetched and re-serialized the entire table just to
 * throw away all but 50 rows, slow/heavy enough to hang the browser mid-
 * pagination. This does the LIMIT/OFFSET/search filtering in SQL instead, so
 * a page request only ever touches the rows it actually returns.
 */
function countD1WhereParamOccurrences(d1Where) {
  return (d1Where.match(/\$(\d+)/g) || []).length + 2;
}

function partitionSearchTokensForD1(searchTokens, buildSpec, maxD1Params) {
  const chunks = [];
  let current = [];
  for (const token of searchTokens) {
    if (current.length === 0) {
      current.push(token);
      continue;
    }
    const candidateSpec = buildSpec([...current, token]);
    if (countD1WhereParamOccurrences(candidateSpec.d1Where) <= maxD1Params) {
      current.push(token);
    } else {
      chunks.push(current);
      current = [token];
    }
  }
  chunks.push(current);
  return chunks;
}

function vendorMatchesAnyMinorTerm(vendor, cleanMinorTerms) {
  const serialized = JSON.stringify([
    vendor?.minorCategories || [],
    vendor?.vendorSelectedCategories || [],
    vendor?.clientMappedCategories || [],
  ]).toLowerCase();
  return cleanMinorTerms.some((term) => serialized.includes(`"${term}"`));
}

function buildVendorsPageQuerySpec({
  searchTokens,
  email,
  category,
  cleanMinorTerms,
  state,
  city,
  cleanPincode,
  publicOnly,
  scopedBuyerId,
  activeOnly,
  subscriptionOnly,
  buyerUploadedOnly,
  accountFilter = 'all',
  // D1 only: test search tokens against vendor_search_text (alias s) instead of each vendor's raw
  // JSON. getVendorsPageFromDB sets it when the table is complete and the search qualifies.
  d1SearchTable = false,
}) {
  const params = [];
  // Two parallel condition lists, not one translated after the fact: ILIKE
  // has no SQLite equivalent (LIKE + lower() instead), raw->>'x' is Postgres
  // JSONB syntax (SQLite's is json_extract(raw,'$.x'), which already returns
  // text for a scalar — no separate ::text cast needed), and (raw->'x')::text
  // likewise becomes json_extract. Both lists push the exact same params in
  // the exact same order, so one params array serves either query text.
  const conditions = [];
  const d1Conditions = [];
  const d1ParamOverrides = new Map();
  const d1ExtraParams = [];
  if (searchTokens.length > 0) {
    const tokenConditions = [];
    const d1TokenConditions = [];
    const d1SearchTextTests = [];

    for (const token of searchTokens) {
      const trimmed = String(token || '').trim();
      if (!trimmed) continue;

      params.push(`%${trimmed}%`);
      const p = params.length;

      // For short search tokens (<= 3 characters, e.g. "IT", "HR"), fields
      // must match on discrete word boundaries or exact match, not substring '%it%', which erroneously
      // matches "switches" (sw-IT-ches), "commoditiess" (commod-IT-iess), "limited", "solitaire", etc.
      if (trimmed.includes('@')) {
        // Discrete email search: match via D1's email/corporateEmail NOCASE B-tree indexes
        // (prefix range UNION ALL subquery) instead of full-scanning 600k+ rows.
        tokenConditions.push(`(email ILIKE $${p} OR raw->>'email' ILIKE $${p} OR raw->>'corporateEmail' ILIKE $${p})`);
        appendD1EmailCondition(trimmed, p, d1TokenConditions, d1ParamOverrides, d1ExtraParams);
        continue;
      }

      let catCondition = `major_category ILIKE $${p}`;
      let d1CatCondition = `lower(coalesce(major_category, json_extract(raw,\'$.majorCategory\'), json_extract(raw,\'$.category\'), \'\')) LIKE lower($${p})`;
      let nameCondition = `raw->>'name' ILIKE $${p}`;
      let d1NameCondition = `lower(json_extract(raw,'$.name')) LIKE lower($${p})`;
      let minorCatCondition = `(raw->'minorCategories')::text ILIKE $${p}`;
      let d1MinorCatCondition = `lower(json_extract(raw,'$.minorCategories')) LIKE lower($${p})`;
      let contactCondition = `raw->>'contactPerson' ILIKE $${p}`;
      let d1ContactCondition = `lower(json_extract(raw,'$.contactPerson')) LIKE lower($${p})`;

      if (trimmed.length <= 3) {
        params.push(trimmed.toLowerCase());
        const pExact = params.length;
        catCondition = `(
          lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) = $${pExact}
          OR lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) LIKE ($${pExact} || ' %')
          OR lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) LIKE ('% ' || $${pExact})
          OR lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) LIKE ('% ' || $${pExact} || ' %')
          OR lower(raw->>'majorCategory') = $${pExact}
        )`;
        d1CatCondition = `(
          lower(coalesce(major_category, json_extract(raw,\'$.majorCategory\'), json_extract(raw,\'$.category\'), \'\')) = $${pExact}
          OR lower(coalesce(major_category, json_extract(raw,\'$.majorCategory\'), json_extract(raw,\'$.category\'), \'\')) LIKE ($${pExact} || ' %')
          OR lower(coalesce(major_category, json_extract(raw,\'$.majorCategory\'), json_extract(raw,\'$.category\'), \'\')) LIKE ('% ' || $${pExact})
          OR lower(coalesce(major_category, json_extract(raw,\'$.majorCategory\'), json_extract(raw,\'$.category\'), \'\')) LIKE ('% ' || $${pExact} || ' %')
          OR lower(json_extract(raw,'$.majorCategory')) = $${pExact}
        )`;
        nameCondition = `(
          lower(raw->>'name') = $${pExact}
          OR lower(raw->>'name') LIKE ($${pExact} || ' %')
          OR lower(raw->>'name') LIKE ('% ' || $${pExact})
          OR lower(raw->>'name') LIKE ('% ' || $${pExact} || ' %')
        )`;
        d1NameCondition = `(
          lower(json_extract(raw,'$.name')) = $${pExact}
          OR lower(json_extract(raw,'$.name')) LIKE ($${pExact} || ' %')
          OR lower(json_extract(raw,'$.name')) LIKE ('% ' || $${pExact})
          OR lower(json_extract(raw,'$.name')) LIKE ('% ' || $${pExact} || ' %')
        )`;
        minorCatCondition = `(
          (raw->'minorCategories')::text ILIKE '%"' || $${pExact} || '"%'
          OR (raw->'minorCategories')::text ILIKE '% ' || $${pExact} || ' %'
          OR (raw->'minorCategories')::text ILIKE '%[' || $${pExact} || ']%'
        )`;
        d1MinorCatCondition = `(
          lower(json_extract(raw,'$.minorCategories')) LIKE ('%"' || $${pExact} || '"%')
          OR lower(json_extract(raw,'$.minorCategories')) LIKE ('% ' || $${pExact} || ' %')
          OR lower(json_extract(raw,'$.minorCategories')) LIKE ('%[' || $${pExact} || ']%')
        )`;
        contactCondition = `(
          lower(raw->>'contactPerson') = $${pExact}
          OR lower(raw->>'contactPerson') LIKE ($${pExact} || ' %')
          OR lower(raw->>'contactPerson') LIKE ('% ' || $${pExact})
          OR lower(raw->>'contactPerson') LIKE ('% ' || $${pExact} || ' %')
        )`;
        d1ContactCondition = `(
          lower(json_extract(raw,'$.contactPerson')) = $${pExact}
          OR lower(json_extract(raw,'$.contactPerson')) LIKE ($${pExact} || ' %')
          OR lower(json_extract(raw,'$.contactPerson')) LIKE ('% ' || $${pExact})
          OR lower(json_extract(raw,'$.contactPerson')) LIKE ('% ' || $${pExact} || ' %')
        )`;
      }

      tokenConditions.push(`(${catCondition}
        OR email ILIKE $${p}
        OR ${nameCondition}
        OR ${minorCatCondition}
        OR ${contactCondition}
        OR raw->>'contact' ILIKE $${p}
        OR raw->>'location' ILIKE $${p}
        OR raw->>'city' ILIKE $${p}
        OR raw->>'deliveryLocation' ILIKE $${p})`);

      // The search text holds every field tested below, so it is the same pre-check, on ~60 bytes
      // per vendor instead of its whole raw JSON.
      const d1SearchPrefilter = d1SearchTable
        ? `s.search_text LIKE $${p}`
        : `(raw LIKE $${p} OR major_category LIKE $${p} OR email LIKE $${p})`;
      if (d1SearchTable) d1SearchTextTests.push(d1SearchPrefilter);
      const d1SearchCondition = `(${d1SearchPrefilter} AND (${d1CatCondition}
        OR lower(email) LIKE lower($${p})
        OR ${d1NameCondition}
        OR ${d1MinorCatCondition}
        OR ${d1ContactCondition}
        OR lower(json_extract(raw,'$.contact')) LIKE lower($${p})
        OR lower(json_extract(raw,'$.location')) LIKE lower($${p})
        OR lower(json_extract(raw,'$.city')) LIKE lower($${p})
        OR lower(json_extract(raw,'$.deliveryLocation')) LIKE lower($${p})))`;
      d1TokenConditions.push(d1SearchCondition);
    }

    if (tokenConditions.length > 0) {
      conditions.push(`(${tokenConditions.join(' OR ')})`);
      // With several tokens the OR below names both tables, so SQLite could only test it after
      // reading the vendor row. Their search text tests alone are a separate term that it applies
      // to each search row before the vendor lookup.
      if (d1SearchTextTests.length > 1) d1Conditions.push(`(${d1SearchTextTests.join(' OR ')})`);
      d1Conditions.push(`(${d1TokenConditions.join(' OR ')})`);
    }
  }
  if (email) {
    params.push(`%${email.trim()}%`);
    conditions.push(`(email ILIKE $${params.length} OR raw->>'email' ILIKE $${params.length})`);
    appendD1EmailCondition(email, params.length, d1Conditions, d1ParamOverrides, d1ExtraParams);
  }
  if (category) {
    // Case-insensitive exact category filter matching both table column and raw JSON:
    params.push(category.trim());
    const p = params.length;
    conditions.push(`(major_category = $${p} OR lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) = lower($${p}) OR lower(raw->>'majorCategory') = lower($${p}) OR (raw->'minorCategories')::text ILIKE ('%"' || $${p} || '"%'))`);
    // D1 filters on the indexed major_category column only. The former raw-JSON fallback
    // (`OR raw LIKE '%it%' AND json_extract(...)`) forced a full scan of all 600k+ vendor rows on
    // every category request (~5s for IT); that alone spent D1's 10-second resource window, so the
    // very next request (e.g. adding a pincode or minor) failed with 429 "D1 DB is overloaded".
    // Verified on the prod clone (2026-11-15) that the fallback matched nothing extra:
    //  - 0 vendors with an empty major_category column but a major in raw,
    //  - 0 vendors whose column disagrees with raw.majorCategory,
    //  - 0 vendors carrying a master major name as a minor under a different major.
    // upsertVendor always writes the column from raw.majorCategory, so this stays true.
    d1Conditions.push(`(major_category = $${p} COLLATE NOCASE)`);
  }
  let pgOrderPrefix = '';
  let d1OrderPrefix = '';
  if (cleanMinorTerms.length > 0) {
    // A vendor matches a minor when either:
    //  1. one of its category lists holds an element equal to a minor term (exact, quoted on both
    //     sides, so "CCTV" does not also pull "CCTV Repair & Maintenance"; singular/plural stems are
    //     already separate terms), or
    //  2. its name contains the term. Several master minors (e.g. IT > Laptop, Networking
    //     Equipment) have no tagged vendors at all — the bulk catalogue filed those suppliers under a
    //     broader minor such as Hardware — yet hundreds carry the product in their name
    //     ("... Laptop Service Center"). Terms under MIN_NAME_MATCH_TERM_LENGTH chars skip the name
    //     match to avoid substring noise.
    // On D1 the cheap `raw LIKE` pre-check runs first so json_extract only parses candidate rows;
    // callers always pair minors with a major, which keeps the scan on the indexed major rows.
    const MIN_NAME_MATCH_TERM_LENGTH = 4;
    const pgClauses = [];
    const d1Clauses = [];
    const pgTagClauses = [];
    const d1TagClauses = [];
    for (const term of cleanMinorTerms) {
      params.push(`%"${term}"%`);
      const p = params.length;
      const pgTag = `(lower((raw->'minorCategories')::text) LIKE $${p}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${p}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${p})`;
      const d1Tag = `(raw LIKE $${p} AND (lower(json_extract(raw,'$.minorCategories')) LIKE $${p}
        OR lower(json_extract(raw,'$.vendorSelectedCategories')) LIKE $${p}
        OR lower(json_extract(raw,'$.clientMappedCategories')) LIKE $${p}))`;
      pgClauses.push(pgTag);
      d1Clauses.push(d1Tag);
      pgTagClauses.push(pgTag);
      d1TagClauses.push(d1Tag);
      if (term.length >= MIN_NAME_MATCH_TERM_LENGTH) {
        params.push(`%${term}%`);
        const pName = params.length;
        pgClauses.push(`lower(raw->>'name') LIKE $${pName}`);
        d1Clauses.push(`(raw LIKE $${pName} AND lower(json_extract(raw,'$.name')) LIKE $${pName})`);
      }
    }
    conditions.push(`(${pgClauses.join(' OR ')})`);
    d1Conditions.push(`(${d1Clauses.join(' OR ')})`);
    // Vendors actually tagged with the minor rank ahead of name-only matches.
    pgOrderPrefix = `CASE WHEN ${pgTagClauses.join(' OR ')} THEN 0 ELSE 1 END, `;
    d1OrderPrefix = `CASE WHEN ${d1TagClauses.join(' OR ')} THEN 0 ELSE 1 END, `;
  }
  if (state) {
    params.push(`%${state.trim()}%`);
    const p = params.length;
    conditions.push(`(raw->>'state' ILIKE $${p} OR raw->>'location' ILIKE $${p})`);
    d1Conditions.push(`(raw LIKE $${p} AND (lower(json_extract(raw,'$.state')) LIKE lower($${p}) OR lower(json_extract(raw,'$.location')) LIKE lower($${p})))`);
  }
  if (city) {
    const trimmedCity = city.trim();
    const aliasMatch = trimmedCity.match(/^([^(]+)\s*\(([^)]+)\)$/);
    if (aliasMatch) {
      const p1 = `%${aliasMatch[1].trim()}%`;
      const p2 = `%${aliasMatch[2].trim()}%`;
      params.push(p1, p2);
      const idx1 = params.length - 1;
      const idx2 = params.length;
      conditions.push(`(raw->>'city' ILIKE $${idx1} OR raw->>'location' ILIKE $${idx1} OR raw->>'city' ILIKE $${idx2} OR raw->>'location' ILIKE $${idx2})`);
      d1Conditions.push(`((raw LIKE $${idx1} OR raw LIKE $${idx2}) AND (lower(json_extract(raw,'$.city')) LIKE lower($${idx1}) OR lower(json_extract(raw,'$.location')) LIKE lower($${idx1}) OR lower(json_extract(raw,'$.city')) LIKE lower($${idx2}) OR lower(json_extract(raw,'$.location')) LIKE lower($${idx2})))`);
    } else {
      params.push(`%${trimmedCity}%`);
      const p = params.length;
      conditions.push(`(raw->>'city' ILIKE $${p} OR raw->>'location' ILIKE $${p})`);
      d1Conditions.push(`(raw LIKE $${p} AND (lower(json_extract(raw,'$.city')) LIKE lower($${p}) OR lower(json_extract(raw,'$.location')) LIKE lower($${p})))`);
    }
  }
  if (cleanPincode) {
    // Prefix match on raw.pincode ("560" = region, "560001" = exact). On D1 the raw LIKE on the
    // serialized `"pincode":"560…` key is a cheap pre-check before json_extract; with a category
    // selected the scan stays on the indexed major_category rows.
    params.push(cleanPincode);
    const p = params.length;
    conditions.push(`(raw->>'pincode' LIKE ($${p} || '%'))`);
    d1Conditions.push(`(raw LIKE ('%"pincode":"' || $${p} || '%') AND json_extract(raw,'$.pincode') LIKE ($${p} || '%'))`);
  }
  if (publicOnly) {
    // Mirrors storeService.getVendors' unscoped filter: a vendor tagged to a
    // specific buyer (buyerId/buyerAccountId set inside `raw`) is only meant
    // to be visible to that buyer, never in an anonymous/public listing.
    conditions.push(`lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`);
    // No lower() on D1: lower() does not change NULL-ness, and the lower() form let the planner
    // pick the 0025 expression indexes over idx_vendors_public_created_at (see migration 0032).
    d1Conditions.push(`(
      (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
      AND json_extract(raw,'$.buyerId') IS NULL
      AND json_extract(raw,'$.buyerAccountId') IS NULL
    )`);
  }
  if (scopedBuyerId) {
    // A buyer's paginated listing must include every public vendor (no
    // buyerId/buyerAccountId at all) plus their own uploads — the same rule
    // storeService.getVendors applies in memory. Previously only the fully-
    // open ("all") listing got this SQL fast path; any buyer-scoped page
    // request fell through to storeService.getVendors(buyerId), which
    // re-fetches and re-serializes every one of 600k+ rows on every single
    // call regardless of scope, since almost all vendors are public and thus
    // visible to every buyer anyway. Exact lower-case owner expressions are
    // indexed by migration 0025, including the legacy buyerEmail alias, so
    // the owner OR branches can use indexes instead of scanning vendor JSON.
    params.push(scopedBuyerId);
    const p = params.length;
    conditions.push(`(
      (lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL)
      OR lower(raw->>'buyerId') = lower($${p})
      OR lower(raw->>'buyerAccountId') = lower($${p})
      OR lower(raw->>'buyerEmail') = lower($${p})
    )`);
    // The unary + on the public branch keeps it off the 0025 indexes. When every OR branch has an
    // index, SQLite (with no ANALYZE statistics, as on D1) gathers every match through them and
    // sorts afterwards: all ~630k public vendors, 1.27M rows read per page. With one branch
    // unindexed it walks the newest-first index and stops once the page is full.
    d1Conditions.push(`(
      (+lower(json_extract(raw,'$.buyerId')) IS NULL AND +lower(json_extract(raw,'$.buyerAccountId')) IS NULL)
      OR lower(json_extract(raw,'$.buyerId')) = lower($${p})
      OR lower(json_extract(raw,'$.buyerAccountId')) = lower($${p})
      OR lower(json_extract(raw,'$.buyerEmail')) = lower($${p})
    )`);
  }
  if (publicOnly || activeOnly) {
    conditions.push(`(status IS NULL OR upper(status) != 'INACTIVE')`);
    d1Conditions.push(`(status IS NULL OR upper(status) != 'INACTIVE')`);
  }
  if (subscriptionOnly) {
    conditions.push(`((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'subscribedPlan' IS NOT NULL AND lower(raw->>'subscribedPlan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (raw->>'plan' IS NOT NULL AND lower(raw->>'plan') NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR raw->>'isSubscribed' = 'true')`);
    d1Conditions.push(`((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.subscribedPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscribedPlan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR (json_extract(raw, '$.plan') IS NOT NULL AND lower(json_extract(raw, '$.plan')) NOT IN ('none', 'free', 'free_tier', 'free_trial', 'premium', '')) OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true')`);
  }
  if (buyerUploadedOnly && !publicOnly) {
    conditions.push(`(
      (
        source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR raw->>'source' IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR COALESCE(raw->>'buyerId', '') <> ''
        OR COALESCE(raw->>'buyerAccountId', '') <> ''
        OR COALESCE(raw->>'buyerEmail', '') <> ''
        OR COALESCE(raw->>'addedByBuyerCompany', '') <> ''
      )
      AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
      AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
      AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')
    )`);
    d1Conditions.push(`(
      (
        source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR json_extract(raw,'$.source') IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
        OR COALESCE(json_extract(raw,'$.buyerId'), '') <> ''
        OR COALESCE(json_extract(raw,'$.buyerAccountId'), '') <> ''
        OR COALESCE(json_extract(raw,'$.buyerEmail'), '') <> ''
        OR COALESCE(json_extract(raw,'$.addedByBuyerCompany'), '') <> ''
      )
      AND COALESCE(json_extract(raw,'$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
      AND COALESCE(json_extract(raw,'$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
      AND lower(COALESCE(json_extract(raw,'$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')
    )`);
  }
  if ((accountFilter === 'with_login' || accountFilter === 'catalog_only') && !publicOnly) {
    const loginExistsPg = `EXISTS (
      SELECT 1 FROM "user" u
      JOIN role r ON r.uuid = u.role_uuid
      WHERE lower(r.role_name) IN (${identityQueries.VENDOR_ROLE_SQL_LIST})
        AND (
          u.uuid = vendors.id
          OR (vendors.email IS NOT NULL AND trim(vendors.email) <> '' AND lower(u.email) = lower(trim(vendors.email)))
        )
    )`;
    const loginExistsD1 = `(
      EXISTS (
        SELECT 1 FROM "user" u
        JOIN role r ON r.uuid = u.role_uuid
        WHERE u.uuid = vendors.id
          AND lower(r.role_name) IN (${identityQueries.VENDOR_ROLE_SQL_LIST})
      )
      OR (
        vendors.email IS NOT NULL AND trim(vendors.email) != ''
        AND EXISTS (
          SELECT 1 FROM "user" u
          JOIN role r ON r.uuid = u.role_uuid
          WHERE u.email = trim(vendors.email) COLLATE NOCASE
            AND lower(r.role_name) IN (${identityQueries.VENDOR_ROLE_SQL_LIST})
        )
      )
    )`;
    conditions.push(accountFilter === 'with_login' ? loginExistsPg : `NOT (${loginExistsPg})`);
    d1Conditions.push(accountFilter === 'with_login' ? loginExistsD1 : `NOT (${loginExistsD1})`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  const rawD1Where = d1Conditions.length ? `WHERE ${d1Conditions.join(' AND ')}` : '';
  const d1Where = rawD1Where.replace(/__D1_EXTRA_(\d+)__/g, (_, idx) => `$${params.length + 1 + Number(idx)}`);
  const hasCustomD1Params = d1ParamOverrides.size > 0 || d1ExtraParams.length > 0;
  const d1BaseParams = hasCustomD1Params
    ? [
      ...params.map((val, idx) => (d1ParamOverrides.has(idx + 1) ? d1ParamOverrides.get(idx + 1) : val)),
      ...d1ExtraParams,
    ]
    : null;

  return {
    params,
    conditions,
    where,
    d1Where,
    d1BaseParams,
    pgOrderPrefix,
    d1OrderPrefix,
    d1SearchTable: Boolean(d1SearchTable),
  };
}

/**
 * A buyer's category total from the daily vendor snapshot (vendorStatSnapshotQueries), for a
 * directory page whose only filters are the category, the buyer scope and the active-only status.
 * Counted live, that total read every vendor in the category (78k rows and 386 ms on average on
 * the prod clone). Returns null for any other filter or when no usable snapshot exists, and the
 * caller counts live.
 */
async function countVendorsPageFromSnapshot({
  category, scopedBuyerId, activeOnly, publicOnly, subscriptionOnly, buyerUploadedOnly, searchText, email, cleanMinorTerms, cleanPincode, state, city,
}) {
  // The snapshot counts public vendors plus the buyer's own, so any filter that narrows those rows
  // (for example buyerUploadedOnly, which keeps only buyer-added vendors) needs the live count.
  const onlyCategoryAndBuyerScope = Boolean(category && scopedBuyerId)
    && !publicOnly && !subscriptionOnly && !buyerUploadedOnly && !searchText && !email
    && cleanMinorTerms.length === 0 && !cleanPincode && !state && !city;
  if (!onlyCategoryAndBuyerScope) return null;
  try {
    return await vendorStatSnapshotQueries.countScopedVendorsInCategory({
      category,
      buyerId: scopedBuyerId,
      activeOnly: Boolean(activeOnly),
    });
  } catch (err) {
    logger.warn('Vendor directory snapshot count failed; counting live instead', {
      error: err,
      operation: 'vendor-directory-snapshot-count',
    }, 'DATABASE_QUERY');
    return null;
  }
}

async function executeVendorsPageSingleQuery({
  spec,
  searchText = '',
  effectiveLimit,
  effectiveOffset,
  cleanMinorTerms,
  cleanPincode,
  publicOnly,
  scopedBuyerId,
  activeOnly,
  skipCount,
  cacheKey,
  email,
  category,
  state,
  city,
  subscriptionOnly = false,
  buyerUploadedOnly = false,
  accountFilter = 'all',
}) {
  const {
    params,
    conditions,
    where,
    d1Where,
    d1BaseParams,
  } = spec;

  let total = 0;
  // Set when the count query fails: the page is still returned, but the response must not be
  // cached (that would pin a wrong total for the cache TTL) and the total is only an estimate.
  let countFailed = false;
  const hasAccountFilter = accountFilter === 'with_login' || accountFilter === 'catalog_only';
  const isD1RuntimeForFilter = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  const isD1SearchWithoutCount = Boolean(
    !skipCount &&
    isD1RuntimeForFilter &&
    (hasAccountFilter || (searchText && !String(searchText).includes('@') && !cleanPincode))
  );
  let totalFromSnapshot = false;
  if (!skipCount && !isD1SearchWithoutCount) {
    const snapshotTotal = await countVendorsPageFromSnapshot({
      category, scopedBuyerId, activeOnly, publicOnly, subscriptionOnly, buyerUploadedOnly, searchText, email, cleanMinorTerms, cleanPincode, state, city,
    });
    if (snapshotTotal !== null) {
      total = snapshotTotal;
      totalFromSnapshot = true;
    }
  }
  if (!skipCount && !isD1SearchWithoutCount && !totalFromSnapshot) {
    const isUnfiltered = conditions.length === 0
      || (publicOnly && !searchText && !category && cleanMinorTerms.length === 0 && !cleanPincode && !email && !state && !city && !subscriptionOnly)
      || (scopedBuyerId && !searchText && !category && cleanMinorTerms.length === 0 && !cleanPincode && !email && !state && !city && !subscriptionOnly && !buyerUploadedOnly);
    if (
      isUnfiltered &&
      cachedUnfilteredVendorsTotal !== null &&
      Date.now() - lastVendorsTotalCacheTime < VENDORS_TOTAL_CACHE_TTL_MS &&
      process.env.NODE_ENV !== 'test'
    ) {
      total = cachedUnfilteredVendorsTotal;
    } else {
      try {
        const d1CountSql = isUnfiltered && !d1Where
          ? 'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS total FROM vendors'
          : `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM ${spec.d1SearchTable ? vendorSearchTextQueries.VENDOR_SEARCH_TEXT_FROM : 'vendors'} ${d1Where}`;
        const countResult = await pool.query(
          `SELECT COUNT(*)::int AS total FROM vendors ${where}`,
          [...params],
          {
            d1: true,
            d1Text: d1CountSql,
            ...(d1BaseParams ? { d1Params: d1BaseParams } : {}),
            useCache: true,
            tag: 'vendors',
            ttlMs: DATABASE_QUERY_CACHE.VENDOR_PAGE_COUNT_TTL_MS,
          }
        );
        total = Number(countResult.rows?.[0]?.total) || 0;
        if (isUnfiltered && total > 0) {
          cachedUnfilteredVendorsTotal = total;
          lastVendorsTotalCacheTime = Date.now();
        }
      } catch (err) {
        const staleResponse = getRetryableStaleCacheValue(cacheKey, err, 'getVendorsPageFromDB');
        if (staleResponse !== null) return { ...staleResponse, fromStaleCache: true };
        logger.warn('Vendor count query failed; using the last cached count when available', {
          error: err,
          isUnfiltered,
          hasCachedCount: cachedUnfilteredVendorsTotal !== null,
        }, 'DATABASE_QUERY');
        countFailed = true;
        // The cached figure is the whole-table total, so it only stands in for an unfiltered
        // count; a filtered page falls back to the floor computed from the rows returned below.
        total = isUnfiltered && cachedUnfilteredVendorsTotal !== null ? cachedUnfilteredVendorsTotal : 0;
      }
    }
  }

  const queryLimit = isD1SearchWithoutCount ? effectiveLimit + 1 : effectiveLimit;
  let dataResult;
  try {
    const dataStatement = buildVendorsPageDataStatement(spec, queryLimit, effectiveOffset);
    dataResult = await pool.query(
      dataStatement.text,
      dataStatement.params,
      {
        d1: true,
        d1Text: dataStatement.d1Text,
        ...(dataStatement.d1Params ? { d1Params: dataStatement.d1Params } : {}),
        useCache: true,
        ...LIST_READ_CACHE.VENDOR_PAGE,
      }
    );
  } catch (err) {
    const staleResponse = getRetryableStaleCacheValue(cacheKey, err, 'getVendorsPageFromDB');
    if (staleResponse !== null) return { ...staleResponse, fromStaleCache: true };
    throw err;
  }
  const rawRows = Array.isArray(dataResult?.rows) ? dataResult.rows : [];
  const slicedRows = isD1SearchWithoutCount ? rawRows.slice(0, effectiveLimit) : rawRows;
  if (isD1SearchWithoutCount) {
    const hasMoreRows = rawRows.length > effectiveLimit;
    total = Number(effectiveOffset) + slicedRows.length + (hasMoreRows ? 1 : 0);
  }
  if (totalFromSnapshot) {
    // A snapshot total can lag vendors that changed since its cutoff. It never reports fewer
    // vendors than are on screen, and a full page that reaches it keeps "Load more" available.
    const shown = Number(effectiveOffset) + rawRows.length;
    if (shown >= total) total = rawRows.length >= Number(effectiveLimit) ? shown + 1 : shown;
  }
  const response = {
    rows: mapVendorPageRows(slicedRows, { publicOnly, activeOnly }),
    total,
    rawRowCount: rawRows.length,
    countFailed,
  };
  return response;
}

/** The data statement of one vendor directory page. Shared by the page read and the hydration batch. */
function buildVendorsPageDataStatement(spec, queryLimit, offset) {
  const { params, where, d1Where, d1BaseParams, pgOrderPrefix, d1OrderPrefix } = spec;
  // On the search table the vendor columns are qualified (both tables have created_at), and the
  // order comes from s.created_at, which the table's primary key already provides.
  const d1Select = spec.d1SearchTable
    ? `SELECT vendors.id AS id, vendors.created_at AS created_at, vendors.updated_at AS updated_at, vendors.raw AS raw FROM ${vendorSearchTextQueries.VENDOR_SEARCH_TEXT_FROM}`
    : 'SELECT id, created_at, updated_at, raw FROM vendors';
  const d1OrderColumn = spec.d1SearchTable ? 's.created_at' : 'created_at';
  const dataParams = [...params, queryLimit, offset];
  const d1DataParams = d1BaseParams ? [...d1BaseParams, queryLimit, offset] : null;
  const d1LimitIdx = d1DataParams ? d1DataParams.length - 1 : dataParams.length - 1;
  const d1OffsetIdx = d1DataParams ? d1DataParams.length : dataParams.length;
  return {
    text: `SELECT id, created_at, updated_at, raw FROM vendors ${where} ORDER BY ${pgOrderPrefix}created_at DESC LIMIT $${dataParams.length - 1} OFFSET $${dataParams.length}`,
    params: dataParams,
    d1Text: `${d1Select} ${d1Where} ORDER BY ${d1OrderPrefix}${d1OrderColumn} DESC LIMIT $${d1LimitIdx} OFFSET $${d1OffsetIdx}`,
    // pool.query's override for D1: set only when the D1 text binds a different parameter list.
    d1Params: d1DataParams,
    d1BoundParams: d1DataParams || dataParams,
  };
}

/** Parses vendor page rows and, for public or active-only pages, drops inactive vendors and composite duplicates. */
function mapVendorPageRows(rows, { publicOnly, activeOnly }) {
  const mappedRows = rows.map((row) => {
    const v = parseVendorRaw(row.raw);
    if (v) {
      if (row.created_at && !v.created_at) v.created_at = row.created_at;
      if (row.created_at && !v.createdAt) v.createdAt = row.created_at;
      if (row.updated_at && !v.updated_at) v.updated_at = row.updated_at;
    }
    return v;
  });
  const seenComposite = new Set();
  const deduped = [];
  for (const v of mappedRows) {
    if (!v) continue;
    const normEmail = identityQueries.normalizeEmail(v.email || v.corporateEmail);
    const normPhone10 = identityQueries.canonicalPhoneDigits10(v.phone || v.mobile);
    if (normEmail && normPhone10) {
      const compositeKey = `${normEmail}::${normPhone10}`;
      if (seenComposite.has(compositeKey)) continue;
      seenComposite.add(compositeKey);
    }
    deduped.push(v);
  }
  return (publicOnly || activeOnly) ? deduped.filter((v) => !isVendorInactive(v)) : deduped;
}

/**
 * One page of vendors, filtered and counted entirely in Postgres.
 *
 * getVendorsFromDB() fetches every row's full `raw` JSONB — fine for a
 * one-time boot hydration, but a real request hit it on every single "Load
 * more" click once the vendor table reached 80k+ rows (a bulk Vendor Master
 * import): each click re-fetched and re-serialized the entire table just to
 * throw away all but 50 rows, slow/heavy enough to hang the browser mid-
 * pagination. This does the LIMIT/OFFSET/search filtering in SQL instead, so
 * a page request only ever touches the rows it actually returns.
 */
async function getVendorsPageFromDB({ limit, offset, search = '', email = '', category = '', minorTerms = [], state = '', city = '', pincode = '', publicOnly = false, scopedBuyerId = '', skipCount = false, activeOnly = false, subscriptionOnly = false, buyerUploadedOnly = false, accountFilter = 'all' } = {}) {
  // Pincode prefix (3–6 digits). Anything else is ignored rather than turned into a LIKE pattern.
  const cleanPincode = /^\d{3,6}$/.test(String(pincode || '').replace(/\s+/g, '')) ? String(pincode).replace(/\s+/g, '') : '';
  if (!pool.hasStorage()) return { rows: [], total: 0 };
  const cleanAccountFilter = !publicOnly && (accountFilter === 'with_login' || accountFilter === 'catalog_only')
    ? accountFilter
    : 'all';
  // Lower-case minor names plus singular/plural stems (storeService.minorSearchTerms).
  const cleanMinorTerms = Array.from(
    new Set((Array.isArray(minorTerms) ? minorTerms : []).map((s) => String(s || '').trim().toLowerCase()).filter(Boolean))
  ).slice(0, PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS);
  const cacheKey = queryCache.generateKey('vendors_page', [
    limit,
    offset,
    search,
    email,
    category,
    state,
    city,
    publicOnly,
    scopedBuyerId,
    skipCount,
    // Appended only when set so existing (minor-less / activeOnly-less) cache keys are unchanged.
    ...(cleanMinorTerms.length > 0 ? [`minors:${cleanMinorTerms.join('|')}`] : []),
    ...(cleanPincode ? [`pincode:${cleanPincode}`] : []),
    ...(activeOnly ? ['activeOnly'] : []),
    ...(subscriptionOnly ? ['subscriptionOnly'] : []),
    ...(buyerUploadedOnly && !publicOnly ? ['buyerUploadedOnly'] : []),
    ...(cleanAccountFilter !== 'all' ? [`accountFilter:${cleanAccountFilter}`] : []),
  ]);
  if (cacheKey) {
    const cached = queryCache.get(cacheKey, []);
    if (cached) return cached;
  }

  const effectiveLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 1000) : (limit !== undefined ? limit : 50);
  const effectiveOffset = Number.isInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : (offset !== undefined ? offset : 0);
  const searchTokens = search ? parseSearchTokens(search) : [];
  const isD1Runtime = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  // vendor_search_text replaces the raw JSON scan for a free-text search whose other filters are
  // tested on each candidate vendor anyway. A category, email, plan or buyer-upload filter is left
  // on the vendors indexes that serve it, and so is an email token.
  const d1SearchTable = isD1Runtime
    && searchTokens.length > 0
    && !searchTokens.some((token) => String(token).includes('@'))
    && !email
    && !category
    && cleanMinorTerms.length === 0
    && !subscriptionOnly
    && !(buyerUploadedOnly && !publicOnly)
    && cleanAccountFilter === 'all'
    && await vendorSearchTextQueries.isVendorSearchTextReady();
  const buildSpec = (tokensSubset) => buildVendorsPageQuerySpec({
    searchTokens: tokensSubset,
    email,
    category,
    cleanMinorTerms,
    state,
    city,
    cleanPincode,
    publicOnly,
    scopedBuyerId,
    activeOnly,
    subscriptionOnly,
    buyerUploadedOnly,
    accountFilter: cleanAccountFilter,
    d1SearchTable,
  });

  const fullSpec = buildSpec(searchTokens);
  const maxD1Params = VENDOR_DIRECTORY_QUERY_CONFIG.MAX_D1_SEARCH_PARAMS;

  if (isD1Runtime && searchTokens.length > 1 && countD1WhereParamOccurrences(fullSpec.d1Where) > maxD1Params) {
    const tokenChunks = partitionSearchTokensForD1(searchTokens, buildSpec, maxD1Params);
    if (tokenChunks.length > 1) {
      const chunkLimit = Math.min(1000, Number(effectiveOffset) + Number(effectiveLimit) + 1);
      const dedupedByKey = new Map();
      let anyChunkTruncated = false;

      for (const chunkTokens of tokenChunks) {
        const chunkResult = await executeVendorsPageSingleQuery({
          spec: buildSpec(chunkTokens),
          searchText: chunkTokens.join(', '),
          effectiveLimit: chunkLimit,
          effectiveOffset: 0,
          cleanMinorTerms,
          cleanPincode,
          publicOnly,
          scopedBuyerId,
          activeOnly,
          skipCount: true,
          cacheKey,
          email,
          category,
          state,
          city,
        });
        if (chunkResult.fromStaleCache) {
          return { rows: chunkResult.rows, total: chunkResult.total };
        }
        if (chunkResult.rawRowCount >= chunkLimit) {
          anyChunkTruncated = true;
        }
        for (const vendor of chunkResult.rows) {
          const dedupeKey = vendor?.id || String(vendor?.email || '').trim().toLowerCase();
          if (dedupeKey && !dedupedByKey.has(dedupeKey)) {
            dedupedByKey.set(dedupeKey, vendor);
          }
        }
      }

      const sortedRows = Array.from(dedupedByKey.values()).sort((a, b) => {
        if (cleanMinorTerms.length > 0) {
          const rankDiff = (vendorMatchesAnyMinorTerm(a, cleanMinorTerms) ? 0 : 1)
            - (vendorMatchesAnyMinorTerm(b, cleanMinorTerms) ? 0 : 1);
          if (rankDiff !== 0) return rankDiff;
        }
        const aTs = String(a?.created_at || a?.createdAt || '');
        const bTs = String(b?.created_at || b?.createdAt || '');
        if (bTs !== aTs) return bTs > aTs ? 1 : -1;
        return 0;
      });
      const slicedRows = sortedRows.slice(effectiveOffset, effectiveOffset + effectiveLimit);
      const total = anyChunkTruncated
        ? Math.max(sortedRows.length, Number(effectiveOffset) + slicedRows.length + 1)
        : sortedRows.length;
      const response = { rows: slicedRows, total };
      queryCache.set(cacheKey, [], response, { tag: 'vendors', ttlMs: 120000 });
      return response;
    }
  }

  const singleResult = await executeVendorsPageSingleQuery({
    spec: fullSpec,
    searchText: search,
    effectiveLimit,
    effectiveOffset,
    cleanMinorTerms,
    cleanPincode,
    publicOnly,
    scopedBuyerId,
    activeOnly,
    skipCount,
    cacheKey,
    email,
    category,
    state,
    city,
    subscriptionOnly,
    buyerUploadedOnly,
    accountFilter: cleanAccountFilter,
  });
  if (singleResult.fromStaleCache) {
    return { rows: singleResult.rows, total: singleResult.total };
  }
  const response = {
    rows: singleResult.rows,
    total: singleResult.total,
  };
  if (singleResult.countFailed) {
    // Never report fewer vendors than are already on screen: offset + this page, plus one more
    // page's worth when this page came back full so "Load more" stays available.
    const shown = Number(effectiveOffset) + response.rows.length;
    const floor = response.rows.length >= Number(effectiveLimit) ? shown + 1 : shown;
    response.total = Math.max(response.total, floor);
  }
  if (cacheKey && !singleResult.countFailed) {
    queryCache.set(cacheKey, [], response, { tag: 'vendors', ttlMs: 120000 });
  }
  return response;
}

/**
 * COUNT of distinct public (Procucev-network) vendors whose category covers ANY
 * of the given RFQ category signals — the DB-side equivalent of
 * storeService.candidateVendorsForRFQ(rfq).filter(isProcucevVendor).length,
 * but over the whole table instead of the capped in-memory bootstrap page.
 *
 * Why this exists: the RFQ success popup's Procucev vendor count was computed
 * against that in-memory subset and came back 0 for V2/V3 even when matching
 * vendors existed in the 80k+ row directory. getVendorsPageFromDB's `category`
 * filter only equals the `major_category` column, so it misses a signal that
 * is a *minor* category ("Steels", "Pipes & Pipe Fittings") or a vendor whose
 * relevant category sits in `minorCategories` — exactly the shape of the real
 * failing RFQ. This matches the same four category pools vendorCoversCategory
 * checks (major, minor, vendor-selected, client-mapped), case-insensitively,
 * and counts each vendor once.
 *
 * Matching is a case-insensitive substring test of the signal against the
 * JSONB category text, backed by the trigram GIN indexes
 * (idx_vendors_major_category_trgm / idx_vendors_minor_categories_trgm) so it
 * does not sequential-scan at scale. A substring test can over-match in
 * principle (a signal that is a substring of an unrelated category); in this
 * taxonomy the labels are distinct enough that the trade-off — robust against
 * casing/whitespace drift between the taxonomy master and vendor sheets, which
 * is the actual cause of the zero — is worth it.
 *
 * @param {string[]} signals Category strings the RFQ carries.
 * @returns {Promise<number>} Count of distinct matching public vendors.
 */
async function countPublicVendorsMatchingCategories(signals) {
  if (!pool.hasStorage()) return 0;
  const cleaned = expandCategoryDashVariants(signals).slice(0, PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS);
  if (cleaned.length === 0) return 0;

  const params = [];
  const orGroups = [];
  for (const sig of cleaned) {
    if (sig.length <= 3) {
      params.push(sig);
      const pExact = params.length;
      params.push(`%"${sig}"%`);
      const pJson = params.length;
      orGroups.push(`(
        lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) = $${pExact}
        OR lower((raw->'minorCategories')::text) LIKE $${pJson}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${pJson}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${pJson}
      )`);
    } else {
      params.push(`%${sig}%`);
      const p = params.length;
      orGroups.push(`(
        lower(coalesce(major_category, raw->>'majorCategory', raw->>'category', '')) LIKE $${p}
        OR lower((raw->'minorCategories')::text) LIKE $${p}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${p}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${p}
      )`);
    }
  }

  // Public-only: a vendor tagged to a specific buyer or marked inactive is never in the network pool.
  const activeStatusPredicate = `(status IS NULL OR upper(status) != 'INACTIVE')`;
  const publicPg = `lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL AND ${activeStatusPredicate}`;
  const wherePg = `WHERE (${orGroups.join(' OR ')}) AND ${publicPg}`;
  const { d1Params, whereD1 } = buildD1CategoryMatchFilter(cleaned);
  const activeWhereD1 = `${whereD1} AND ${activeStatusPredicate}`;

  const result = await pool.query(
    `SELECT COUNT(*)::int AS total FROM vendors ${wherePg}`,
    params,
    {
      d1: true,
      d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors ${activeWhereD1}`,
      d1Params,
      useCache: true,
      tag: 'vendors',
      ttlMs: 60000,
    }
  );
  return result.rows[0]?.total || 0;
}

const PG_VENDOR_PIN_EXPR = "btrim(coalesce(raw->>'pincode', ''))";
const D1_VENDOR_PIN_EXPR = "trim(coalesce(CAST(json_extract(raw, '$.pincode') AS TEXT), ''))";

function buildPincodeProximityStages(pincode) {
  const digits = normalizePincodeDigits(pincode);
  if (!digits) return [];

  const exactOrFull = digits.length >= PINCODE_LOOKUP_CONFIG.MAX_PINCODE_DIGITS
    ? { key: 'exact', type: 'exact', value: digits }
    : { key: 'prefix_full', type: 'range', lower: digits, upper: exclusiveDigitPrefixUpperBound(digits) };

  const stage1 = [exactOrFull];
  if (digits.length > 3) {
    const p3 = digits.slice(0, 3);
    stage1.push({ key: 'prefix3', type: 'range', lower: p3, upper: exclusiveDigitPrefixUpperBound(p3) });
  }

  const stage2 = [];
  if (digits.length >= 3) {
    const p2 = digits.slice(0, 2);
    const p1 = digits.slice(0, 1);
    stage2.push({ key: 'prefix2', type: 'range', lower: p2, upper: exclusiveDigitPrefixUpperBound(p2) });
    stage2.push({ key: 'prefix1', type: 'range', lower: p1, upper: exclusiveDigitPrefixUpperBound(p1) });
  }

  return stage2.length > 0 ? [stage1, stage2] : [stage1];
}

function appendUniqueVendors(collected, seenKeys, rows, maxCount) {
  for (const row of Array.isArray(rows) ? rows : []) {
    if (collected.length >= maxCount) break;
    const vendor = parseVendorRaw(row?.raw ?? row);
    if (!vendor || isVendorInactive(vendor)) continue;
    const key = String(vendor.id || vendor.email || vendor.name || '').trim().toLowerCase();
    if (!key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    collected.push(vendor);
  }
}

/**
 * Appends a D1-indexed case-insensitive email predicate that searches both the
 * indexed `email` column (`idx_vendors_email_nocase`) and JSON `corporateEmail`
 * (`idx_vendors_corp_email_nocase`) via a `UNION ALL` rowid subquery so lookups
 * avoid scanning all vendor rows.
 */
function appendD1EmailCondition(rawTerm, paramIdx, targetConditions, d1ParamOverrides, d1ExtraParams) {
  const term = String(rawTerm || '').trim();
  if (!term || term.startsWith('@')) {
    d1ParamOverrides.set(paramIdx, `%${term}%`);
    targetConditions.push(
      `(email COLLATE NOCASE LIKE $${paramIdx} OR json_extract(raw, '$.corporateEmail') COLLATE NOCASE LIKE $${paramIdx})`
    );
    return;
  }
  const upperBound = exclusiveNocasePrefixUpperBound(term);
  const extraIdx = d1ExtraParams.length;
  d1ParamOverrides.set(paramIdx, term);
  d1ExtraParams.push(upperBound);
  const upperPlaceholder = `__D1_EXTRA_${extraIdx}__`;
  targetConditions.push(
    `(rowid IN (SELECT rowid FROM vendors WHERE email COLLATE NOCASE >= $${paramIdx} AND email COLLATE NOCASE < ${upperPlaceholder} UNION ALL SELECT rowid FROM vendors WHERE json_extract(raw, '$.corporateEmail') COLLATE NOCASE >= $${paramIdx} AND json_extract(raw, '$.corporateEmail') COLLATE NOCASE < ${upperPlaceholder}))`
  );
}

function appendTierCondition(tier, pgParams, d1Params) {
  if (tier.type === 'exact') {
    pgParams.push(tier.value);
    const pgIdx = pgParams.length;
    d1Params.push(tier.value);
    const d1Idx = d1Params.length;
    return {
      pgClause: `${PG_VENDOR_PIN_EXPR} = $${pgIdx}`,
      d1Clause: `${D1_VENDOR_PIN_EXPR} = $${d1Idx}`,
      isExact: true,
    };
  }
  pgParams.push(tier.lower, tier.upper);
  const pgLo = pgParams.length - 1;
  const pgHi = pgParams.length;
  d1Params.push(tier.lower, tier.upper);
  const d1Lo = d1Params.length - 1;
  const d1Hi = d1Params.length;
  return {
    pgClause: `${PG_VENDOR_PIN_EXPR} >= $${pgLo} AND ${PG_VENDOR_PIN_EXPR} < $${pgHi}`,
    d1Clause: `${D1_VENDOR_PIN_EXPR} >= $${d1Lo} AND ${D1_VENDOR_PIN_EXPR} < $${d1Hi}`,
    isExact: false,
  };
}

/**
 * Runs a public vendor lookup across progressive pincode proximity stages (exact -> district ->
 * sub-region -> postal zone -> nationwide fallback), using index-backed predicates cleanly on
 * both PostgreSQL and D1 while capping D1 bound parameter occurrences per statement.
 */
async function executePincodeTieredPublicVendorQuery({
  basePgWhere,
  baseD1Where,
  basePgParams,
  baseD1Params,
  safeLimit,
  pincode,
  hasMajorScope = true,
  fallbackPgSql,
  fallbackD1Sql,
  fallbackPgParams,
  fallbackD1Params,
}) {
  const runFallbackQuery = async (rowLimit) => {
    const pgP = [...fallbackPgParams, rowLimit];
    const d1P = [...fallbackD1Params, rowLimit];
    const res = await pool.query(
      fallbackPgSql(pgP.length),
      pgP,
      {
        d1: true,
        d1Text: fallbackD1Sql(d1P.length),
        d1Params: d1P,
        useCache: true,
        tag: 'vendors',
        ttlMs: 60000,
      }
    );
    return res?.rows || [];
  };

  const stages = buildPincodeProximityStages(pincode);
  if (stages.length === 0) {
    const rawRows = await runFallbackQuery(safeLimit);
    return rawRows.map((row) => parseVendorRaw(row.raw));
  }

  // On D1, idx_vendors_major_pincode_created_at leads with major_category COLLATE NOCASE.
  // Without a major_category prefix, running progressive pincode stages executes up to 5 full
  // table scans of vendors (~634k rows) and trips D1 overload. Run ONE scan and rank by pincode
  // proximity in JavaScript instead.
  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  if (!hasMajorScope && isD1) {
    const fetchLimit = Math.min(Math.max(safeLimit * 4, 200), 500);
    const rawRows = await runFallbackQuery(fetchLimit);
    const parsed = rawRows.map((row) => parseVendorRaw(row.raw)).filter(Boolean);
    parsed.sort((a, b) => compareVendorPincodeProximity(a, b, pincode));
    return parsed.slice(0, safeLimit);
  }

  const collected = [];
  const seenKeys = new Set();

  const buildArmSql = (armTier, tierRank, pgParams, d1Params, armLimit) => {
    const { pgClause, d1Clause, isExact } = appendTierCondition(armTier, pgParams, d1Params);
    pgParams.push(armLimit);
    const pgLim = pgParams.length;
    d1Params.push(armLimit);
    const d1Lim = d1Params.length;
    const pgOrder = isExact ? 'ORDER BY created_at DESC ' : '';
    const d1Order = isExact ? 'ORDER BY created_at DESC ' : '';
    return {
      pgSelect: `SELECT raw, ${tierRank} AS _pin_tier, created_at FROM (
        SELECT raw, created_at FROM vendors
        WHERE ${basePgWhere} AND ${pgClause}
        ${pgOrder}LIMIT $${pgLim}
      ) _pt${tierRank}`,
      d1Select: `SELECT raw, ${tierRank} AS _pin_tier, created_at FROM (
        SELECT raw, created_at FROM vendors
        WHERE ${baseD1Where} AND ${d1Clause}
        ${d1Order}LIMIT $${d1Lim}
      ) _pt${tierRank}`,
    };
  };

  const runSingleArm = async (tier, remaining) => {
    const pgParams = [...basePgParams];
    const d1Params = [...baseD1Params];
    const { pgClause, d1Clause, isExact } = appendTierCondition(tier, pgParams, d1Params);
    pgParams.push(remaining);
    d1Params.push(remaining);
    const pgOrder = isExact ? 'ORDER BY created_at DESC ' : '';
    const d1Order = isExact ? 'ORDER BY created_at DESC ' : '';
    const res = await pool.query(
      `SELECT raw FROM vendors WHERE ${basePgWhere} AND ${pgClause} ${pgOrder}LIMIT $${pgParams.length}`,
      pgParams,
      {
        d1: true,
        d1Text: `SELECT raw FROM vendors WHERE ${baseD1Where} AND ${d1Clause} ${d1Order}LIMIT $${d1Params.length}`,
        d1Params,
        useCache: true,
        tag: 'vendors',
        ttlMs: 60000,
      }
    );
    appendUniqueVendors(collected, seenKeys, res?.rows || [], safeLimit);
  };

  for (let stageIdx = 0; stageIdx < stages.length; stageIdx += 1) {
    const stageTiers = stages[stageIdx];
    if (collected.length >= safeLimit) break;
    if (stageIdx > 0 && collected.length > 0 && d1Bridge.isD1Overloaded()) break;
    // Request up to safeLimit per tier arm so narrower pincode rows matched earlier in the same
    // range (which get deduplicated) cannot crowd out new regional/district rows.
    if (stageTiers.length === 1) {
      await runSingleArm(stageTiers[0], safeLimit);
      continue;
    }

    const pgParams = [...basePgParams];
    const d1Params = [...baseD1Params];
    const arms = stageTiers.map((tier, idx) => buildArmSql(tier, idx + 1, pgParams, d1Params, safeLimit));
    const pgUnion = `SELECT raw FROM (${arms.map((a) => a.pgSelect).join(' UNION ALL ')}) _pin_union ORDER BY _pin_tier ASC, created_at DESC`;
    const d1Union = `SELECT raw FROM (${arms.map((a) => a.d1Select).join(' UNION ALL ')}) _pin_union ORDER BY _pin_tier ASC, created_at DESC`;
    const d1PlaceholderCount = (d1Union.match(/\$(\d+)/g) || []).length;

    if (d1PlaceholderCount <= PINCODE_LOOKUP_CONFIG.MAX_UNION_PARAMS_D1) {
      const res = await pool.query(pgUnion, pgParams, {
        d1: true,
        d1Text: d1Union,
        d1Params,
        useCache: true,
        tag: 'vendors',
        ttlMs: 60000,
      });
      appendUniqueVendors(collected, seenKeys, res?.rows || [], safeLimit);
    } else {
      for (const tier of stageTiers) {
        if (collected.length >= safeLimit) break;
        if (collected.length > 0 && d1Bridge.isD1Overloaded()) break;
        await runSingleArm(tier, safeLimit);
      }
    }
  }

  if (collected.length < safeLimit && !(collected.length > 0 && d1Bridge.isD1Overloaded())) {
    // Request full safeLimit when overlapping local rows exist so nationwide fallback can top up cleanly.
    const fallbackRows = await runFallbackQuery(safeLimit);
    appendUniqueVendors(collected, seenKeys, fallbackRows, safeLimit);
  }

  return collected;
}

/**
 * Public (Procucev-network) vendor rows whose MAJOR category is one of the given RFQ
 * category signals, newest first, capped by `limit` (and prioritized by delivery pincode when given).
 *
 * It reads the indexed major_category column (idx_vendors_major_category_created_at /
 * idx_vendors_major_pincode_created_at), so it reads only matching vendors without full table scans.
 *
 * @param {string[]} signals Category strings the RFQ carries.
 * @param {number} limit Max rows to return.
 * @param {{ pincode?: string | null }} [options] Optional delivery pincode proximity preference.
 * @returns {Promise<object[]>} Matching public vendor records.
 */
async function getPublicVendorsByMajorCategoryFromDB(signals, limit = PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.DEFAULT_LIMIT, options = {}) {
  if (!pool.hasStorage()) return [];
  const cleaned = expandCategoryDashVariants(signals).slice(0, PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS);
  if (cleaned.length === 0) return [];

  const safeLimit = Math.min(
    Math.max(Number(limit) || PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.DEFAULT_LIMIT, 1),
    PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_LIMIT
  );
  const d1Placeholders = cleaned.map((_, index) => `$${index + 1}`).join(', ');
  const basePgWhere = `lower(major_category) = ANY($1::text[])
       AND lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`;
  const baseD1Where = `major_category COLLATE NOCASE IN (${d1Placeholders})
         AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
         AND json_extract(raw,'$.buyerId') IS NULL
         AND json_extract(raw,'$.buyerAccountId') IS NULL`;

  return executePincodeTieredPublicVendorQuery({
    basePgWhere,
    baseD1Where,
    basePgParams: [cleaned],
    baseD1Params: [...cleaned],
    safeLimit,
    pincode: options?.pincode,
    fallbackPgSql: (limitIdx) => `SELECT raw FROM vendors
     WHERE ${basePgWhere}
     ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackD1Sql: (limitIdx) => `SELECT raw FROM vendors
       WHERE ${baseD1Where}
       ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackPgParams: [cleaned],
    fallbackD1Params: [...cleaned],
  });
}

/**
 * Public (Procucev-network) vendor rows that carry one of the given minor categories and sit
 * under one of the given major categories, newest first, capped by `limit` (and prioritized
 * by delivery pincode when given).
 *
 * @param {string[]} minorSearchTerms Lower-case minor names, plus their singular/plural stems, the RFQ carries.
 * @param {string[]} majorCategories Parent major names, including legacy aliases, those minors sit under.
 * @param {number} limit Max rows to return.
 * @param {{ pincode?: string | null }} [options] Optional delivery pincode proximity preference.
 * @returns {Promise<object[]>} Matching public vendor records.
 */
async function getPublicVendorsByMinorCategoryFromDB(minorSearchTerms, majorCategories, limit = PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.DEFAULT_LIMIT, options = {}) {
  if (!pool.hasStorage()) return [];
  // D1 enforces a 100 bound-parameter cap per statement. Budget majors + minor LIKE
  // patterns below 85 total so limit and optional pincode prefix binds never overflow.
  const maxD1Combined = 85;
  const majors = expandCategoryDashVariants(majorCategories).slice(
    0,
    Math.min(PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS, 35)
  );
  const maxMinorTerms = Math.max(0, Math.min(PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS, maxD1Combined - majors.length));
  const terms = expandCategoryDashVariants(minorSearchTerms).slice(0, maxMinorTerms);
  if (terms.length === 0 || majors.length === 0) return [];

  const safeLimit = Math.min(
    Math.max(Number(limit) || PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.DEFAULT_LIMIT, 1),
    PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_LIMIT
  );
  // A term matches an element that starts with it, inside the JSON quotes, so the singular or
  // plural stem reaches the same vendors the exact minor check accepts.
  const patterns = terms.map((term) => `%"${term}%`);

  // Postgres: one array parameter for the majors, then one quoted pattern per minor.
  const basePgParams = [majors, ...patterns];
  const pgMinorClauses = patterns.map((_, index) => {
    const p = index + 2;
    return `(lower((raw->'minorCategories')::text) LIKE $${p}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${p}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${p})`;
  });
  const basePgWhere = `lower(major_category) = ANY($1::text[])
       AND (${pgMinorClauses.join(' OR ')})
       AND lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`;

  // D1 (SQLite) has no array parameter, so each major gets its own placeholder, then each pattern.
  const baseD1Params = [...majors, ...patterns];
  const d1Majors = majors.map((_, index) => `$${index + 1}`).join(', ');
  const d1MinorClauses = patterns.map((_, index) => `raw LIKE $${majors.length + index + 1}`);
  const baseD1Where = `major_category COLLATE NOCASE IN (${d1Majors})
         AND (${d1MinorClauses.join(' OR ')})
         AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
         AND json_extract(raw,'$.buyerId') IS NULL
         AND json_extract(raw,'$.buyerAccountId') IS NULL`;

  const primaryRows = await executePincodeTieredPublicVendorQuery({
    basePgWhere,
    baseD1Where,
    basePgParams,
    baseD1Params,
    safeLimit,
    pincode: options?.pincode,
    fallbackPgSql: (limitIdx) => `SELECT raw FROM vendors
     WHERE ${basePgWhere}
     ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackD1Sql: (limitIdx) => `SELECT raw FROM vendors
       WHERE ${baseD1Where}
       ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackPgParams: basePgParams,
    fallbackD1Params: baseD1Params,
  });

  // Several master minors (e.g. IT > Laptop, Networking Equipment) have no tagged vendors in the
  // bulk catalogue, or carry composite minor labels ("Desktop & Laptop") / product keywords in
  // their company name or products field (see getVendorsPageFromDB). Also, on D1 the quoted-prefix
  // check (`raw LIKE '%"term%'`) can match non-category fields such as email addresses. Count how
  // many primary rows actually carry a matching minor term in their category/name/products fields,
  // and when fewer than safeLimit verified rows were found, top up with substring matches (>= 4 chars)
  // under the same parent major categories and pincode proximity stages.
  const broadTerms = terms.filter((term) => term.length >= 4);
  const verifiedPrimaryCount = primaryRows.filter((vendor) => {
    if (!vendor || typeof vendor !== 'object') return false;
    const haystack = [
      vendor.name,
      vendor.products,
      vendor.majorCategory,
      vendor.category,
      ...(Array.isArray(vendor.minorCategories) ? vendor.minorCategories : [vendor.minorCategories]),
      ...(Array.isArray(vendor.vendorSelectedCategories) ? vendor.vendorSelectedCategories : []),
      ...(Array.isArray(vendor.clientMappedCategories) ? vendor.clientMappedCategories : []),
      ...(Array.isArray(vendor.categories) ? vendor.categories : []),
    ]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();
    return terms.some((term) => haystack.includes(term));
  }).length;
  if (verifiedPrimaryCount >= safeLimit || broadTerms.length === 0 || d1Bridge.isD1Overloaded()) {
    return primaryRows;
  }

  const broadPatterns = broadTerms.map((term) => `%${term}%`);
  const broadPgParams = [majors, ...broadPatterns];
  const broadPgClauses = broadPatterns.map((_, index) => {
    const p = index + 2;
    return `lower(concat_ws(' ', raw->>'name', raw->>'products', (raw->'minorCategories')::text, (raw->'vendorSelectedCategories')::text, (raw->'clientMappedCategories')::text, (raw->'categories')::text)) LIKE $${p}`;
  });
  const broadPgWhere = `lower(major_category) = ANY($1::text[])
       AND (${broadPgClauses.join(' OR ')})
       AND lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`;

  const broadD1Params = [...majors, ...broadPatterns];
  const broadD1Clauses = broadPatterns.map((_, index) => {
    const p = majors.length + index + 1;
    return `(raw LIKE $${p} AND lower(coalesce(json_extract(raw,'$.name'), '') || ' ' || coalesce(json_extract(raw,'$.products'), '') || ' ' || coalesce(json_extract(raw,'$.minorCategories'), '') || ' ' || coalesce(json_extract(raw,'$.vendorSelectedCategories'), '') || ' ' || coalesce(json_extract(raw,'$.clientMappedCategories'), '') || ' ' || coalesce(json_extract(raw,'$.categories'), '')) LIKE $${p})`;
  });
  const broadD1Where = `major_category COLLATE NOCASE IN (${d1Majors})
         AND (${broadD1Clauses.join(' OR ')})
         AND (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
         AND json_extract(raw,'$.buyerId') IS NULL
         AND json_extract(raw,'$.buyerAccountId') IS NULL`;

  const broadRows = await executePincodeTieredPublicVendorQuery({
    basePgWhere: broadPgWhere,
    baseD1Where: broadD1Where,
    basePgParams: broadPgParams,
    baseD1Params: broadD1Params,
    safeLimit,
    pincode: options?.pincode,
    fallbackPgSql: (limitIdx) => `SELECT raw FROM vendors
     WHERE ${broadPgWhere}
     ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackD1Sql: (limitIdx) => `SELECT raw FROM vendors
       WHERE ${broadD1Where}
       ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackPgParams: broadPgParams,
    fallbackD1Params: broadD1Params,
  });

  const combined = [];
  const seenKeys = new Set();
  appendUniqueVendors(combined, seenKeys, primaryRows, safeLimit);
  appendUniqueVendors(combined, seenKeys, broadRows, safeLimit);
  return combined;
}

/**
 * The actual public (Procucev-network) vendor ROWS whose category covers ANY of
 * the given RFQ signals — ordered by delivery pincode proximity (when provided)
 * then newest-first, capped by `limit`.
 *
 * @param {string[]} signals Category strings the RFQ carries.
 * @param {number} limit Max rows to return.
 * @param {{ pincode?: string | null }} [options] Optional delivery pincode proximity preference.
 * @returns {Promise<object[]>} Matching public vendor records.
 */
async function getPublicVendorsMatchingCategories(signals, limit = 100, options = {}) {
  if (!pool.hasStorage()) return [];
  const cleaned = expandCategoryDashVariants(signals).slice(0, PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_SIGNALS);
  if (cleaned.length === 0) return [];

  const params = [];
  const orGroups = [];
  for (const sig of cleaned) {
    if (sig.length <= 3) {
      params.push(sig);
      const pExact = params.length;
      params.push(`%"${sig}"%`);
      const pJson = params.length;
      orGroups.push(`(
        lower(coalesce(major_category, raw->>\'majorCategory\', raw->>\'category\', \'\')) = $${pExact}
        OR lower((raw->'minorCategories')::text) LIKE $${pJson}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${pJson}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${pJson}
      )`);
    } else {
      params.push(`%${sig}%`);
      const p = params.length;
      orGroups.push(`(
        lower(coalesce(major_category, raw->>'majorCategory', raw->>'category', '')) LIKE $${p}
        OR lower((raw->'minorCategories')::text) LIKE $${p}
        OR lower((raw->'vendorSelectedCategories')::text) LIKE $${p}
        OR lower((raw->'clientMappedCategories')::text) LIKE $${p}
      )`);
    }
  }

  const publicPg = `lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`;
  const wherePg = `WHERE (${orGroups.join(' OR ')}) AND ${publicPg}`;
  const basePgWhere = wherePg.replace(/^WHERE\s+/i, '');
  const { allSignalsCovered, d1Params, whereD1 } = buildD1CategoryMatchFilter(cleaned);
  const baseD1Where = whereD1.replace(/^WHERE\s+/i, '');

  // When a custom/unmapped signal cannot be narrowed by major_category, scan the compact
  // vendor_search_text table (60-byte rows vs ~1 KB vendor JSON) once completed.
  const useSearchTextOnD1 = !allSignalsCovered
    && Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient())
    && await vendorSearchTextQueries.isVendorSearchTextReady();
  let fallbackD1Params = d1Params;
  let fallbackD1Sql = (limitIdx) => `SELECT raw FROM vendors ${whereD1} ORDER BY created_at DESC LIMIT $${limitIdx}`;
  if (useSearchTextOnD1) {
    const stParams = cleaned.map((sig) => `%${sig}%`);
    const stOr = stParams.map((_, idx) => `s.search_text LIKE $${idx + 1}`).join(' OR ');
    const stPublic = `(vendors.source IS NULL OR vendors.source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
      AND json_extract(vendors.raw,'$.buyerId') IS NULL
      AND json_extract(vendors.raw,'$.buyerAccountId') IS NULL`;
    fallbackD1Params = stParams;
    fallbackD1Sql = (limitIdx) => `SELECT vendors.raw AS raw FROM ${vendorSearchTextQueries.VENDOR_SEARCH_TEXT_FROM}
      WHERE (${stOr}) AND ${stPublic}
      ORDER BY s.created_at DESC LIMIT $${limitIdx}`;
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
  return executePincodeTieredPublicVendorQuery({
    basePgWhere,
    baseD1Where,
    basePgParams: params,
    baseD1Params: d1Params,
    safeLimit,
    pincode: options?.pincode,
    hasMajorScope: allSignalsCovered,
    fallbackPgSql: (limitIdx) => `SELECT raw FROM vendors ${wherePg} ORDER BY created_at DESC LIMIT $${limitIdx}`,
    fallbackD1Sql,
    fallbackPgParams: params,
    fallbackD1Params,
  });
}

/**
 * Retrieves public vendors for each specified category from the database,
 * capped at `maxPerCategory` per category, and deduplicated across categories.
 *
 * @param {string[]} categories Array of category names.
 * @param {number} maxPerCategory Max vendors per category.
 * @returns {Promise<object[]>}
 */
async function getPublicVendorsPerCategoryFromDB(categories, maxPerCategory = 25) {
  if (!pool.hasStorage()) return [];
  const cleaned = Array.from(
    new Set((Array.isArray(categories) ? categories : []).map((s) => String(s || '').trim()).filter(Boolean))
  );
  if (cleaned.length === 0) return [];

  const resultsMap = new Map();
  for (const cat of cleaned) {
    const matches = await getPublicVendorsMatchingCategories([cat], maxPerCategory);
    for (const v of matches) {
      const key = (v.id || v.email || v.name || '').toLowerCase().trim();
      if (key && !resultsMap.has(key)) {
        resultsMap.set(key, v);
      }
    }
  }
  return Array.from(resultsMap.values());
}

/** Single-row lookup by email — used to guarantee a specific vendor is
 * present in a capped/paginated listing without fetching the whole table. */
async function getVendorByEmailFromDB(email, { fresh = false } = {}) {
  if (!pool.hasStorage() || !email) return null;
  const cleanEmail = String(email).trim().toLowerCase();
  if (!cleanEmail) return null;
  const now = Date.now();
  const cachedNegative = nonVendorEmailCache.get(cleanEmail);
  if (!fresh && process.env.NODE_ENV !== 'test' && cachedNegative && now - cachedNegative < NON_VENDOR_CACHE_TTL_MS) {
    return null;
  }
  if (cachedNegative && now - cachedNegative >= NON_VENDOR_CACHE_TTL_MS) {
    nonVendorEmailCache.delete(cleanEmail);
  }

  // 1. Primary lookup by indexed email column.
  // Using `email = $1 COLLATE NOCASE` on SQLite/D1 leverages idx_vendors_email_nocase
  // and reads exactly 1 row instead of 633,814 rows!
  let result = await pool.query(
    `SELECT raw FROM vendors WHERE lower(email) = lower($1) LIMIT 1`,
    [cleanEmail],
    {
      d1: true,
      d1Text: `SELECT raw FROM vendors WHERE email = $1 COLLATE NOCASE LIMIT 1`,
      useCache: !fresh,
      tag: 'vendors',
      ttlMs: 60000,
    }
  );
  if (result && result.rows && result.rows[0]) {
    nonVendorEmailCache.delete(cleanEmail);
    return parseVendorRaw(result.rows[0].raw);
  }

  // D1 has no indexed corporateEmail column. Avoid a full-table JSON scan there:
  // the primary email lookup above is indexed and the fallback could read every vendor row.
  const d1Active = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  if (d1Active) {
    if (!fresh) {
      if (nonVendorEmailCache.size > 5000) nonVendorEmailCache.clear();
      nonVendorEmailCache.set(cleanEmail, now);
    }
    return null;
  }

  // Postgres keeps the compatibility lookup for vendors with a separate corporateEmail.
  result = await pool.query(
    `SELECT raw FROM vendors WHERE lower(raw->>'corporateEmail') = $1 LIMIT 1`,
    [cleanEmail],
    {
      d1: true,
      d1Text: `SELECT raw FROM vendors WHERE lower(json_extract(raw,'$.corporateEmail')) = $1 LIMIT 1`,
      useCache: !fresh,
      tag: 'vendors',
      ttlMs: 60000,
    }
  );
  const found = result && result.rows && result.rows[0] ? parseVendorRaw(result.rows[0].raw) : null;
  if (!found && !fresh) {
    if (nonVendorEmailCache.size > 5000) nonVendorEmailCache.clear();
    nonVendorEmailCache.set(cleanEmail, now);
  }
  return found;
}

/**
 * A buyer's own uploaded/added vendors only (never the public network) —
 * bounded, so it never returns more than `limit` rows regardless of table
 * size. Matching owner-expression indexes keep its filter from scanning the
 * full vendor table. Used by storeService.getBootstrapData's buyer-scoped branch, which
 * used to call storeService.getVendors() (a full unbounded re-sync of the
 * exhausted (6.7M rows read in 24h against a 20k-row table: confirmed live
 * via `wrangler d1 info`). A buyer's own vendor count is realistically
 * small, but this stays bounded rather than trusting that assumption.
 */
async function getVendorsByBuyerFromDB(buyerId, limit, sessionEmail) {
  if (!pool.hasStorage()) return [];

  const candidateSet = new Set();
  const addCandidate = (val) => {
    if (!val) return;
    const s = String(val).trim().toLowerCase();
    if (s && s !== 'null' && s !== 'undefined') {
      candidateSet.add(s);
    }
  };

  if (Array.isArray(buyerId)) {
    buyerId.forEach(addCandidate);
  } else {
    addCandidate(buyerId);
  }
  addCandidate(sessionEmail);

  for (const candidate of Array.from(candidateSet)) {
    if (candidate.includes('@')) {
      try {
        const acc = await getBuyerAccountByEmailFromDB(candidate);
        if (acc && acc.id) {
          addCandidate(acc.id);
        }
      } catch (error) {
        logger.warn('Buyer account lookup failed while resolving vendor ownership; continuing with supplied identifiers', {
          error,
          operation: 'resolve-vendor-buyer-candidates',
        }, 'DATABASE_QUERY');
      }
    }
  }

  const ids = Array.from(candidateSet);
  if (ids.length === 0) return [];

  const options = arguments[3];
  const fresh =
    options && typeof options === 'object' && options.fresh !== undefined
      ? Boolean(options.fresh)
      : process.env.NODE_ENV !== 'test';
  const maxLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 500;
  const cacheKey = `buyer_vendors:${ids.sort().join(',')}:${maxLimit}`;
  const cached = !fresh ? queryCache.get(cacheKey) : null;
  if (cached) return cached;

  const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
  const limitPlaceholder = `$${ids.length + 1}`;

  const pgQuery = `SELECT raw FROM vendors
     WHERE (lower(raw->>'buyerId') IN (${placeholders})
        OR lower(raw->>'buyerAccountId') IN (${placeholders})
        OR lower(raw->>'buyerEmail') IN (${placeholders}))
       AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
       AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
       AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')
     ORDER BY created_at DESC
     LIMIT ${limitPlaceholder}`;

  const d1Query = `SELECT raw FROM vendors
     WHERE (lower(json_extract(raw,'$.buyerId')) IN (${placeholders})
        OR lower(json_extract(raw,'$.buyerAccountId')) IN (${placeholders})
        OR lower(json_extract(raw,'$.buyerEmail')) IN (${placeholders}))
       AND COALESCE(json_extract(raw,'$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
       AND COALESCE(json_extract(raw,'$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
       AND lower(COALESCE(json_extract(raw,'$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')
     ORDER BY created_at DESC
     LIMIT ${limitPlaceholder}`;

  let result;
  try {
    result = await pool.query(
      pgQuery,
      [...ids, maxLimit],
      {
        d1: true,
        d1Text: d1Query,
      }
    );
  } catch (err) {
    const staleRows = getRetryableStaleCacheValue(cacheKey, err, 'getVendorsByBuyerFromDB');
    if (staleRows !== null) return staleRows;
    throw err;
  }
  const rows = result.rows.map((row) => parseVendorRaw(row.raw));
  queryCache.set(cacheKey, [], rows, { tag: 'vendors', ttlMs: 120000 });
  return rows;
}

/**
 * Retrieves all vendors uploaded or added by a specific buyer.
 * Scans DB vendors matching the buyer's ID, account ID, corporate email, or company name.
 */
async function getVendorsUploadedByBuyerFromDB(buyerId, buyerEmail = null, buyerOrgName = null, limit = 500) {
  if (!pool.hasStorage()) return [];

  const candidateSet = new Set();
  const addCandidate = (val) => {
    if (!val) return;
    const s = String(val).trim().toLowerCase();
    if (s && s !== 'null' && s !== 'undefined') {
      candidateSet.add(s);
    }
  };

  if (Array.isArray(buyerId)) {
    buyerId.forEach(addCandidate);
  } else {
    addCandidate(buyerId);
  }
  addCandidate(buyerEmail);

  for (const candidate of Array.from(candidateSet)) {
    if (candidate.includes('@')) {
      try {
        const acc = await getBuyerAccountByEmailFromDB(candidate);
        if (acc?.id) {
          addCandidate(acc.id);
        }
        if (acc?.organizationName) {
          addCandidate(acc.organizationName);
        }
      } catch (error) {
        logger.warn('Buyer account lookup failed while resolving vendor upload ownership', { error }, 'DATABASE_QUERY');
      }
    }
  }

  if (buyerOrgName) {
    addCandidate(buyerOrgName);
  }

  const ids = Array.from(candidateSet);
  if (ids.length === 0) return [];

  const options = arguments[4];
  const fresh =
    options && typeof options === 'object' && options.fresh !== undefined
      ? Boolean(options.fresh)
      : process.env.NODE_ENV !== 'test';
  const maxLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 500) : 500;
  const cacheKey = `buyer_uploaded_vendors:${ids.sort().join(',')}:${maxLimit}`;
  const cached = !fresh ? queryCache.get(cacheKey) : null;
  if (cached) return cached;

  const placeholders = ids.map((_, i) => `$${i + 1}`).join(', ');
  const limitPlaceholder = `$${ids.length + 1}`;

  const pgQuery = `SELECT id, created_at, updated_at, raw FROM vendors
     WHERE (lower(raw->>'buyerId') IN (${placeholders})
        OR lower(raw->>'buyerAccountId') IN (${placeholders})
        OR lower(raw->>'buyerEmail') IN (${placeholders})
        OR lower(raw->>'addedByBuyerCompany') IN (${placeholders}))
       AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
       AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
       AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')
     ORDER BY created_at DESC
     LIMIT ${limitPlaceholder}`;

  const d1Query = `SELECT id, created_at, updated_at, raw FROM vendors
     WHERE (lower(json_extract(raw,'$.buyerId')) IN (${placeholders})
        OR lower(json_extract(raw,'$.buyerAccountId')) IN (${placeholders})
        OR lower(json_extract(raw,'$.buyerEmail')) IN (${placeholders})
        OR (json_extract(raw,'$.addedByBuyerCompany') IS NOT NULL AND lower(json_extract(raw,'$.addedByBuyerCompany')) IN (${placeholders})))
       AND COALESCE(json_extract(raw,'$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
       AND COALESCE(json_extract(raw,'$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
       AND lower(COALESCE(json_extract(raw,'$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')
     ORDER BY created_at DESC
     LIMIT ${limitPlaceholder}`;

  let result;
  try {
    result = await pool.query(
      pgQuery,
      [...ids, maxLimit],
      {
        d1: true,
        d1Text: d1Query,
      }
    );
  } catch (err) {
    const staleRows = getRetryableStaleCacheValue(cacheKey, err, 'getVendorsUploadedByBuyerFromDB');
    if (staleRows !== null) return staleRows;
    throw err;
  }
  const rows = result.rows.map((row) => {
    const rawParsed = typeof row.raw === 'string' ? JSON.parse(row.raw) : (row.raw ? { ...row.raw } : {});
    const parsedVendor = parseVendorRaw(row.raw) || {};
    const comp = row.company_name || rawParsed.companyName || 'Vendor Company';
    const resolvedGstin = String(
      rawParsed.gstin ||
      rawParsed.gst ||
      rawParsed.gstNumber ||
      parsedVendor.gstin ||
      parsedVendor.gst ||
      ''
    ).trim().toUpperCase();
    return {
      ...parsedVendor,
      ...rawParsed,
      id: row.id || rawParsed.id,
      name: row.name || comp,
      companyName: comp,
      email: row.email || rawParsed.email || '',
      phone: row.phone || rawParsed.phone || '',
      majorCategory: row.major_category || rawParsed.majorCategory || 'General',
      status: row.status || rawParsed.status || 'ACTIVE',
      source: rawParsed.source || 'buyer_uploaded',
      pan: rawParsed.pan || '',
      gstin: resolvedGstin,
      ...(resolvedGstin ? { gst: resolvedGstin } : {}),
      created_at: row.created_at || rawParsed.created_at,
      createdAt: row.created_at || rawParsed.createdAt,
      updated_at: row.updated_at || rawParsed.updated_at,
      raw: rawParsed,
    };
  });
  queryCache.set(cacheKey, [], rows, { tag: 'vendors', ttlMs: 120000 });
  return rows;
}

// A vendor record a buyer added or uploaded. Migration 0051's partial index
// idx_vendors_buyer_linked_phone repeats this WHERE clause term for term; change both together.
const BUYER_LINKED_VENDOR_SQL_D1 = "(json_extract(raw, '$.buyerId') IS NOT NULL OR json_extract(raw, '$.buyerAccountId') IS NOT NULL OR json_extract(raw, '$.buyerEmail') IS NOT NULL OR json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL)";

/**
 * Retrieves all unique buyers who uploaded or added a specific seller/vendor.
 */
async function getAssociatedBuyersForVendorFromDB(vendor, limit = 100) {
  if (!pool.hasStorage() || !vendor) return [];

  const buyerIdCandidates = new Set();
  const buyerEmailCandidates = new Set();
  const buyerCompanyCandidates = new Set();

  const addId = (id) => {
    if (!id) return;
    const s = String(id).trim();
    if (s && s !== 'null' && s !== 'undefined') buyerIdCandidates.add(s);
  };
  const addEmail = (email) => {
    if (!email) return;
    const s = String(email).trim().toLowerCase();
    if (s && s.includes('@')) buyerEmailCandidates.add(s);
  };
  const addCompany = (company) => {
    if (!company) return;
    const s = String(company).trim().toLowerCase();
    if (s && s !== 'null' && s !== 'undefined') buyerCompanyCandidates.add(s);
  };

  addId(vendor.buyerId);
  addId(vendor.buyerAccountId);
  addEmail(vendor.buyerEmail);
  addCompany(vendor.addedByBuyerCompany);

  const vendorEmail = vendor.email ? String(vendor.email).trim().toLowerCase() : '';
  const vendorPhone = vendor.phone ? String(vendor.phone).trim() : '';

  if (vendorEmail || vendorPhone) {
    try {
      const emailCondition = vendorEmail ? 'lower(email) = lower($1)' : '1=0';
      const phoneCondition = vendorPhone ? "(raw->>'phone' = $2 AND $2 != '')" : '1=0';
      // D1: lower(email) and raw->>'phone' had no index, so each dossier view read every vendor
      // (~634k rows, 1.9 s). Each branch now searches an index: idx_vendors_email_nocase, and
      // migration 0051's idx_vendors_buyer_linked_phone, whose WHERE clause BUYER_LINKED_VENDOR_SQL_D1
      // repeats. A UNION keeps both lookups; an OR made SQLite scan the whole phone index.
      const d1Lookups = [];
      if (vendorEmail) d1Lookups.push(`SELECT rowid FROM vendors WHERE email = $1 COLLATE NOCASE AND ${BUYER_LINKED_VENDOR_SQL_D1}`);
      if (vendorPhone) d1Lookups.push(`SELECT rowid FROM vendors WHERE json_extract(raw, '$.phone') = $2 AND ${BUYER_LINKED_VENDOR_SQL_D1}`);
      const relatedResult = await pool.query(
        `SELECT raw FROM vendors
         WHERE (${emailCondition} OR ${phoneCondition})
           AND (raw->>'buyerId' IS NOT NULL OR raw->>'buyerAccountId' IS NOT NULL OR raw->>'buyerEmail' IS NOT NULL OR raw->>'addedByBuyerCompany' IS NOT NULL)
         LIMIT 25`,
        [vendorEmail, vendorPhone],
        {
          d1: true,
          d1Text: `SELECT raw FROM vendors WHERE rowid IN (${d1Lookups.join(' UNION ')}) LIMIT 25`,
          useCache: true,
          tag: 'vendors',
          ttlMs: 120000,
        }
      );
      for (const row of relatedResult.rows || []) {
        const parsed = parseVendorRaw(row.raw) || {};
        addId(parsed.buyerId);
        addId(parsed.buyerAccountId);
        addEmail(parsed.buyerEmail);
        addCompany(parsed.addedByBuyerCompany);
      }
    } catch (err) {
      logger.warn('Failed querying related vendor rows for buyer signals', { error: err.message }, 'DATABASE_QUERY');
    }
  }

  if (vendorEmail) {
    try {
      const vmrResult = await pool.query(
        `SELECT organization_id, created_at FROM vendor_master_records WHERE lower(email) = lower($1) LIMIT 20`,
        [vendorEmail],
        { d1: true, useCache: true, tag: 'vendor_master_records', ttlMs: 120000 }
      );
      for (const row of vmrResult.rows || []) {
        addId(row.organization_id);
      }
    } catch {
      // Optional vendor_master_records
    }
  }

  const foundBuyers = new Map();
  const allIds = Array.from(buyerIdCandidates);
  const allEmails = Array.from(buyerEmailCandidates);
  const allCompanies = Array.from(buyerCompanyCandidates);

  if (allIds.length > 0 || allEmails.length > 0 || allCompanies.length > 0) {
    const conditions = [];
    const params = [];
    const d1Branches = [];
    const d1Params = [];

    if (allIds.length > 0) {
      const idPlaceholders = allIds.map((_, i) => `$${params.length + i + 1}`).join(', ');
      params.push(...allIds);
      conditions.push(`id IN (${idPlaceholders}) OR lower(raw->>'id') IN (${idPlaceholders.toLowerCase()})`);

      const d1IdPlaceholders = allIds.map((_, i) => `$${d1Params.length + i + 1}`).join(', ');
      d1Params.push(...allIds);
      d1Branches.push(`SELECT rowid FROM buyer_accounts WHERE id IN (${d1IdPlaceholders})`);
    }

    if (allEmails.length > 0) {
      const emailPlaceholders = allEmails.map((_, i) => `$${params.length + i + 1}`).join(', ');
      params.push(...allEmails);
      conditions.push(`lower(corporate_email) IN (${emailPlaceholders})`);

      const d1EmailPlaceholders = allEmails.map((_, i) => `$${d1Params.length + i + 1}`).join(', ');
      d1Params.push(...allEmails);
      d1Branches.push(`SELECT rowid FROM buyer_accounts WHERE lower(corporate_email) IN (${d1EmailPlaceholders})`);
    }

    if (allCompanies.length > 0) {
      const compPlaceholders = allCompanies.map((_, i) => `$${params.length + i + 1}`).join(', ');
      params.push(...allCompanies);
      conditions.push(`lower(raw->>'organizationName') IN (${compPlaceholders}) OR lower(raw->>'companyName') IN (${compPlaceholders})`);

      const d1CompPlaceholders = allCompanies.map((_, i) => `$${d1Params.length + i + 1}`).join(', ');
      d1Params.push(...allCompanies);
      // Uses migration 0056's partial expression index idx_buyer_accounts_raw_org_name_lower.
      d1Branches.push(
        `SELECT rowid FROM buyer_accounts WHERE json_extract(raw, '$.organizationName') IS NOT NULL AND lower(json_extract(raw, '$.organizationName')) IN (${d1CompPlaceholders})`
      );
    }

    if (conditions.length > 0) {
      try {
        const safeBuyerLimit = Number(limit) || 50;
        const d1Text = `SELECT id, corporate_email, status, created_at, raw FROM buyer_accounts WHERE rowid IN (${d1Branches.join(' UNION ')}) LIMIT ${safeBuyerLimit}`;
        const buyersResult = await pool.query(
          `SELECT id, corporate_email, status, created_at, raw FROM buyer_accounts WHERE (${conditions.join(' OR ')}) LIMIT ${safeBuyerLimit}`,
          params,
          { d1: true, d1Text, d1Params, useCache: true, tag: 'buyer_accounts', ttlMs: 120000 }
        );
        for (const row of buyersResult.rows || []) {
          const rawBuyer = parseRaw(row.raw) || {};
          const buyerKey = String(row.id || rawBuyer.id || row.corporate_email).toLowerCase();
          const org = row.organization_name || rawBuyer.organizationName || 'Enterprise Buyer';
          if (!foundBuyers.has(buyerKey)) {
            foundBuyers.set(buyerKey, {
              id: row.id || rawBuyer.id,
              name: org,
              companyName: org,
              contactPerson: row.contact_person || rawBuyer.contactPerson || 'Primary Contact',
              email: row.corporate_email || rawBuyer.corporateEmail || '',
              phone: rawBuyer.phone || '',
              uploadDate: row.created_at || vendor.createdAt || '',
              status: row.status || rawBuyer.status || 'ACTIVE_VERIFIED',
              sourcingMode: rawBuyer.sourcingMode || 'Mode 1',
              subscriptionPlan: rawBuyer.subscriptionPlan || 'Version_3',
              location: rawBuyer.location || '',
            });
          }
        }
      } catch (err) {
        logger.warn('Failed querying buyer accounts for associated buyers', { error: err.message }, 'DATABASE_QUERY');
      }
    }
  }

  const fallbackCompany = vendor.addedByBuyerCompany || 'Enterprise Client';
  const fallbackEmail = vendor.buyerEmail || '';
  const fallbackId = vendor.buyerId || (fallbackEmail ? `buyer-ext-${fallbackEmail.split('@')[0]}` : '');
  if (fallbackId || fallbackEmail || vendor.addedByBuyerCompany) {
    const fallbackKey = String(fallbackId || fallbackEmail || fallbackCompany).toLowerCase();
    if (!foundBuyers.has(fallbackKey)) {
      foundBuyers.set(fallbackKey, {
        id: fallbackId || `buyer-ext-${fallbackKey.slice(0, 12)}`,
        name: fallbackCompany,
        companyName: fallbackCompany,
        contactPerson: fallbackEmail ? fallbackEmail.split('@')[0] : 'Procurement Manager',
        email: fallbackEmail,
        phone: '',
        uploadDate: vendor.createdAt || new Date().toISOString(),
        status: 'ACTIVE_VERIFIED',
        sourcingMode: 'Mode 1',
        subscriptionPlan: 'Enterprise',
        location: vendor.city || '',
      });
    }
  }

  return Array.from(foundBuyers.values());
}

/**
 * Retrieves active, category-matched RFQs for a seller/vendor.
 * Excludes closed, expired, cancelled, and completed RFQs.
 */
async function getActiveCategoryMatchedRFQsForVendorFromDB(vendor, limit = 100) {
  if (!pool.hasStorage() || !vendor) return [];

  const storeService = require('../services/storeService');
  const maxLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 200) : 100;
  let rfqResult;
  try {
    rfqResult = await pool.query(
      `SELECT id, rfq_number, category, status, created_at, updated_at, raw
       FROM rfqs
       WHERE status NOT ILIKE '%closed%'
         AND status NOT ILIKE '%cancel%'
         AND status NOT ILIKE '%expire%'
         AND status NOT ILIKE '%complete%'
       ORDER BY created_at DESC
       LIMIT 300`,
      [],
      {
        d1: true,
        d1Text: `SELECT id, rfq_number, category, status, created_at, updated_at, raw
       FROM rfqs
       WHERE lower(COALESCE(status, '')) NOT LIKE '%closed%'
         AND lower(COALESCE(status, '')) NOT LIKE '%cancel%'
         AND lower(COALESCE(status, '')) NOT LIKE '%expire%'
         AND lower(COALESCE(status, '')) NOT LIKE '%complete%'
       ORDER BY created_at DESC
       LIMIT 300`,
        useCache: true,
        tag: 'rfqs',
        ttlMs: 30000,
      }
    );
  } catch (err) {
    logger.warn('Failed querying active RFQs from DB for vendor category matching', { error: err.message }, 'DATABASE_QUERY');
    return [];
  }

  const now = Date.now();
  const matched = [];

  for (const row of rfqResult.rows || []) {
    if (matched.length >= maxLimit) break;
    const rfq = parseRaw(row.raw) || {};
    rfq.id = row.id || rfq.id;
    rfq.rfqNumber = row.rfq_number || rfq.rfqNumber || rfq.id;
    rfq.status = row.status || rfq.status;
    rfq.category = row.category || rfq.category;

    const closingDate = rfq.closingDate || rfq.deadline;
    if (closingDate) {
      const parsedTime = new Date(closingDate).getTime();
      if (!isNaN(parsedTime) && parsedTime < now) {
        continue; // Expired
      }
    }

    const rfqCategory = rfq.category || rfq.procurementCategory || rfq.majorCategory || 'General';
    const matchesCategory =
      storeService.vendorCoversCategory(vendor, rfqCategory) ||
      (typeof storeService._vendorCoversRFQCategories === 'function' && storeService._vendorCoversRFQCategories(vendor, rfq)) ||
      (Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.some((item) => storeService.vendorCoversCategory(vendor, item.majorCategory || item.category)));

    if (matchesCategory) {
      const buyerName = rfq.buyerAccountName || rfq.buyerCompanyName || 'Buyer Enterprise';
      matched.push({
        ...rfq,
        id: rfq.id,
        rfqNumber: rfq.rfqNumber,
        title: rfq.title || `RFQ ${rfq.rfqNumber}`,
        category: rfqCategory,
        procurementCategory: rfqCategory,
        buyerCompanyName: buyerName,
        buyerCompany: buyerName,
        buyerName,
        location: rfq.deliveryLocation || '—',
        publishedDate: rfq.publishedDate || row.created_at || '',
        closingDate: closingDate || null,
        status: rfq.status,
        budget: rfq.budget ?? 0,
        sourcingMode: rfq.sourcingMode || 'Mode 1',
        extractedEntities: Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : [],
        lineItems: Array.isArray(rfq.lineItems) ? rfq.lineItems : [],
        description: rfq.description || '',
      });
    }
  }

  return matched;
}

/** Single-row lookup by id — same reasoning as getVendorByEmailFromDB, keyed
 * on the primary key instead. storeService.getVendorById only searches the
 * in-memory this.vendors cache, which at 600k+ real vendors is a capped
 * subset (see getVendorsPageFromDB's own comment) — a vendor surfaced by a
 * live, D1-backed paginated search (e.g. the CM's "All Vendors" invite
 * picker) can be entirely absent from that cache, making an id it just
 * returned fail to resolve moments later. This is the D1 fallback for that. */
async function getVendorByIdFromDB(id, { fresh = false } = {}) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query(
    'SELECT raw FROM vendors WHERE id = $1 LIMIT 1',
    [id],
    {
      d1: true,
      useCache: !fresh,
      tag: 'vendors',
      ttlMs: 60000,
    }
  );
  return result.rows[0] ? parseVendorRaw(result.rows[0].raw) : null;
}

async function getVendorSnapshotByIdFromDB(id) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query('SELECT id, raw FROM vendors WHERE id = $1 LIMIT 1', [id], { d1: true });
  const row = result.rows[0];
  if (!row) return null;
  const raw = typeof row.raw === 'string' ? row.raw : JSON.stringify(row.raw);
  return { id: row.id, vendor: parseVendorRaw(raw), raw };
}

async function getVendorSnapshotByEmailFromDB(email) {
  if (!pool.hasStorage() || !email) return null;
  const result = await pool.query(
    'SELECT id, raw FROM vendors WHERE lower(email) = lower($1) LIMIT 1',
    [email],
    {
      d1: true,
      d1Text: 'SELECT id, raw FROM vendors WHERE email = $1 COLLATE NOCASE LIMIT 1',
    }
  );
  const row = result.rows[0];
  if (!row) return null;
  const raw = typeof row.raw === 'string' ? row.raw : JSON.stringify(row.raw);
  return { id: row.id, vendor: parseVendorRaw(raw), raw };
}

async function updateVendorIfUnchangedInDB(snapshot, vendor) {
  if (!pool.hasStorage() || !snapshot?.id || !snapshot.raw) return null;
  const normalizedVendor = normalizeVendorRecord(vendor);
  if (!normalizedVendor) return null;
  const { id, majorCategory, status, source } = normalizedVendor;
  const email = normalizeVendorEmail(normalizedVendor.email);
  const expectedRaw = typeof snapshot.raw === 'string' ? snapshot.raw : JSON.stringify(snapshot.raw);
  const result = await pool.query(
    `UPDATE vendors
     SET email = $2, major_category = $3, status = $4, source = $5, raw = $6, updated_at = now()
     WHERE id = $1 AND raw = $7::jsonb
     RETURNING raw`,
    [id, email, majorCategory || null, status || null, source || null, JSON.stringify(normalizedVendor), expectedRaw],
    {
      d1: true,
      d1Text: `UPDATE vendors
       SET email = $2, major_category = $3, status = $4, source = $5, raw = $6, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND raw = $7
       RETURNING raw`,
    }
  );
  if (!result.rows[0]) return null;
  queryCache.invalidate('vendors');
  if (normalizedVendor.id) {
    void syncVendorCategoriesIndexed(normalizedVendor.id, normalizedVendor);
  }
  return parseVendorRaw(result.rows[0].raw);
}

async function syncVendorCategoriesIndexed(vendorId, vendor) {
  if (!pool.hasStorage() || !vendorId) return;
  let categoryPersistenceMode = 'query-sequence';
  let categoryCount = 0;
  try {
    const categoriesByKey = new Map();
    const addCategory = (value, type) => {
      if (!value) return;
      const name = String(value).trim();
      if (!name) return;
      const key = `${type}:${name.toLowerCase()}`;
      if (!categoriesByKey.has(key)) categoriesByKey.set(key, { name, type });
    };

    if (vendor.majorCategory) {
      addCategory(vendor.majorCategory, 'major');
    }
    if (Array.isArray(vendor.minorCategories)) {
      for (const m of vendor.minorCategories) {
        addCategory(m, 'minor');
      }
    }
    if (Array.isArray(vendor.vendorSelectedCategories)) {
      for (const s of vendor.vendorSelectedCategories) {
        addCategory(s, 'selected');
      }
    }
    if (Array.isArray(vendor.clientMappedCategories)) {
      for (const c of vendor.clientMappedCategories) {
        addCategory(c, 'client_mapped');
      }
    }
    categoryCount = categoriesByKey.size;

    const delSql = 'DELETE FROM vendor_categories_indexed WHERE vendor_id = $1';
    const insertSql = `
      INSERT INTO vendor_categories_indexed (vendor_id, category_name, category_type)
      VALUES ($1, $2, $3)
    `;
    const statements = [
      { text: delSql, params: [vendorId] },
      ...Array.from(categoriesByKey.values(), (category) => ({
        text: insertSql,
        params: [vendorId, category.name, category.type],
      })),
    ];

    const d1Binding = d1Bridge.getD1Binding();
    if (d1Binding) {
      categoryPersistenceMode = 'd1-worker-batch';
      await d1Bridge.batchD1(d1Binding, statements);
      return;
    }

    if (pool.pool && typeof pool.pool.connect === 'function') {
      categoryPersistenceMode = 'postgres-transaction';
      await pool.withTransaction(async (client) => {
        for (const statement of statements) {
          await client.query(statement.text, statement.params);
        }
      });
      return;
    }

    for (const statement of statements) {
      await pool.query(statement.text, statement.params, {
        d1: true,
        d1Text: statement.text,
      });
    }
  } catch (error) {
    logger.error('Vendor category index synchronization failed', {
      error,
      operation: 'replace-vendor-category-index',
      vendorId,
      categoryCount,
      persistenceMode: categoryPersistenceMode,
    }, 'DATABASE_QUERY');
  }
}

async function upsertVendorInDB(vendor) {
  if (!pool.hasStorage()) return null;
  const normalizedVendor = normalizeVendorRecord(vendor);
  if (!normalizedVendor) return null;
  const { id, majorCategory, status, source } = normalizedVendor;
  const email = normalizeVendorEmail(normalizedVendor.email);
  // See upsertEvaluationInDB's comment for why the D1 path needs its own
  // ISO-formatted timestamp rather than plain CURRENT_TIMESTAMP/now() —
  // created_at is sorted on directly by getVendorsFromDB/getVendorsPageFromDB.
  const result = await pool.query(
    `INSERT INTO vendors (id, email, major_category, status, source, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, now())
     ON CONFLICT (id) DO UPDATE SET
       email = EXCLUDED.email,
       major_category = EXCLUDED.major_category,
       status = EXCLUDED.status,
       source = EXCLUDED.source,
       raw = EXCLUDED.raw,
       updated_at = now()
     RETURNING raw`,
    [id, email, majorCategory || null, status || null, source || null, JSON.stringify(normalizedVendor)],
    {
      d1: true,
      d1Text: `INSERT INTO vendors (id, email, major_category, status, source, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       email = EXCLUDED.email,
       major_category = EXCLUDED.major_category,
       status = EXCLUDED.status,
       source = EXCLUDED.source,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    }
  );
  queryCache.invalidate('vendors');
  if (email) nonVendorEmailCache.delete(String(email).trim().toLowerCase());
  if (vendor && vendor.id) {
    void syncVendorCategoriesIndexed(vendor.id, vendor);
  }
  return result.rows[0] ? parseVendorRaw(result.rows[0].raw) : null;
}

async function deleteVendorInDB(id) {
  if (!pool.hasStorage()) return false;
  const result = await pool.query(
    'DELETE FROM vendors WHERE id = $1',
    [id],
    { d1: true }
  );
  queryCache.invalidate('vendors');
  nonVendorEmailCache.clear();
  return result.rowCount > 0;
}

async function getVendorsByIdsFromDB(ids) {
  const uniqueIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((v) => String(v || '').trim()).filter(Boolean)));
  if (!pool.hasStorage() || uniqueIds.length === 0) return [];
  const chunkSize = PINCODE_LOOKUP_CONFIG.MAX_UNION_PARAMS_D1;
  const rows = [];
  for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
    const chunk = uniqueIds.slice(offset, offset + chunkSize);
    const placeholders = chunk.map((_, idx) => `$${idx + 1}`).join(', ');
    const result = await pool.query(
      `SELECT raw FROM vendors WHERE id IN (${placeholders})`,
      chunk,
      { d1: true }
    );
    for (const row of result.rows || []) {
      const parsed = parseVendorRaw(row.raw);
      if (parsed) rows.push(parsed);
    }
  }
  return rows;
}

/**
 * Batch lookup vendors by exact case-insensitive name using the `idx_vendors_name_nocase`
 * D1 expression index (no full table scan), returning parsed vendor records.
 */
async function getVendorsByNamesFromDB(names) {
  const deduped = new Map();
  for (const name of Array.isArray(names) ? names : []) {
    const trimmed = String(name || '').trim();
    const key = trimmed.toLowerCase();
    if (key && !deduped.has(key)) {
      deduped.set(key, trimmed);
    }
  }
  const uniqueNames = Array.from(deduped.values());
  if (!pool.hasStorage() || uniqueNames.length === 0) return [];
  const chunkSize = PINCODE_LOOKUP_CONFIG.MAX_UNION_PARAMS_D1;
  const rows = [];
  for (let offset = 0; offset < uniqueNames.length; offset += chunkSize) {
    const chunk = uniqueNames.slice(offset, offset + chunkSize);
    const placeholders = chunk.map((_, idx) => `$${idx + 1}`).join(', ');
    const pgParams = chunk.map((n) => n.toLowerCase());
    const result = await pool.query(
      `SELECT id, email, raw FROM vendors WHERE lower(raw->>'name') IN (${placeholders})`,
      pgParams,
      {
        d1: true,
        d1Text: `SELECT id, email, raw FROM vendors WHERE json_extract(raw, '$.name') COLLATE NOCASE IN (${placeholders})`,
        d1Params: chunk,
      }
    );
    for (const row of result.rows || []) {
      const parsed = parseVendorRaw(row.raw);
      if (parsed) {
        if (!parsed.id && row.id) parsed.id = row.id;
        if (!parsed.email && row.email) parsed.email = row.email;
        rows.push(parsed);
      }
    }
  }
  return rows;
}

async function deleteVendorsInDB(ids) {
  const uniqueIds = Array.from(new Set((Array.isArray(ids) ? ids : []).map((v) => String(v || '').trim()).filter(Boolean)));
  if (!pool.hasStorage() || uniqueIds.length === 0) return 0;
  const chunkSize = PINCODE_LOOKUP_CONFIG.MAX_UNION_PARAMS_D1;
  let totalDeleted = 0;
  for (let offset = 0; offset < uniqueIds.length; offset += chunkSize) {
    const chunk = uniqueIds.slice(offset, offset + chunkSize);
    const placeholders = chunk.map((_, idx) => `$${idx + 1}`).join(', ');
    const result = await pool.query(
      `DELETE FROM vendors WHERE id IN (${placeholders})`,
      chunk,
      { d1: true }
    );
    totalDeleted += result.rowCount || 0;
  }
  queryCache.invalidate('vendors');
  nonVendorEmailCache.clear();
  return totalDeleted;
}

// One multi-row INSERT for a whole batch of newly bulk-uploaded vendors,
// rather than one round trip per row (what the reference p2pservices app
// does — confirmed not to scale). `ON CONFLICT (email) DO NOTHING` is a
// defensive backstop against a duplicate slipping in between the caller's
// own in-memory/pre-query dedup check and this insert (e.g. a concurrent
// upload); RETURNING email tells the caller exactly which rows really
// landed versus were silently skipped as a race-condition duplicate, so it
// never has to guess or trust a fire-and-forget write.
//
// D1 (Cloudflare's SQLite) enforces two separate limits a single big
// multi-row INSERT can hit: at most 100 bound parameters per statement (at 6
// params/row, ~16 rows), and a per-Worker-invocation cap on the number of
// subrequests it may make (as low as 50 on some plans) — each individual D1
// call is its own subrequest. Splitting one INSERT into many 16-row INSERTs
// fixes the first limit but immediately hits the second (confirmed live: a
// 1000-row chunk split into ~63 sequential 16-row INSERTs failed with "Too
// many API requests by single Worker invocation"). `batchD1` (see
// d1Bridge.js) solves both at once: every row becomes its own single-row
// INSERT (well under the parameter cap), and the whole set is sent to D1 as
// one `db.batch()` call — one subrequest total, regardless of row count.
// Postgres has no such caps, so it keeps the original single multi-row
// INSERT (its own 65535-parameter ceiling is far above anything a single
// request already caps out at via MAX_BULK_IMPORT_ROWS_PER_REQUEST).
async function bulkInsertVendorsInDB(vendors) {
  if (!pool.hasStorage() || !Array.isArray(vendors) || vendors.length === 0) return [];
  const normalizedVendors = vendors.map(normalizeVendorRecord).filter(Boolean);
  if (normalizedVendors.length === 0) return [];

  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (d1) {
    const statements = normalizedVendors.map((vendor) => ({
      text: `INSERT INTO vendors (id, email, major_category, status, source, raw, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, CURRENT_TIMESTAMP)
       ON CONFLICT (email) DO NOTHING
       RETURNING email`,
      params: [
        vendor.id,
        normalizeVendorEmail(vendor.email),
        vendor.majorCategory || null,
        vendor.status || null,
        vendor.source || null,
        JSON.stringify(vendor),
      ],
    }));
    const results = await d1Bridge.batchD1(d1, statements);
    queryCache.invalidate('vendors');
    queryCache.invalidate('buyer_vendors');
    nonVendorEmailCache.clear();
    return results.flatMap((result) => result.rows.map((row) => row.email));
  }

  const values = [];
  const placeholders = [];
  normalizedVendors.forEach((vendor, i) => {
    const base = i * 6;
    values.push(
      vendor.id,
      normalizeVendorEmail(vendor.email),
      vendor.majorCategory || null,
      vendor.status || null,
      vendor.source || null,
      JSON.stringify(vendor)
    );
    placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, now())`);
  });
  const result = await pool.query(
    `INSERT INTO vendors (id, email, major_category, status, source, raw, updated_at)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT (email) DO NOTHING
     RETURNING email`,
    values
  );
  queryCache.invalidate('vendors');
  nonVendorEmailCache.clear();
  return result.rows.map((row) => row.email);
}

// ── Bulk vendor import sessions ─────────────────────────────────────────────

async function createBulkImportSessionInDB(id, createdByEmail, totalRowsDeclared) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `INSERT INTO bulk_vendor_import_sessions (id, created_by_email, total_rows_declared)
     VALUES ($1, $2, $3)
     RETURNING id, status, total_rows_declared, processed_count, imported_count,
               missing_email_count, duplicate_count, invalid_count`,
    [id, createdByEmail, totalRowsDeclared || 0],
    { d1: true }
  );
  return result.rows[0] || null;
}

async function getBulkImportSessionFromDB(id) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `SELECT id, created_by_email, status, total_rows_declared, processed_count, imported_count,
            missing_email_count, duplicate_count, invalid_count
     FROM bulk_vendor_import_sessions WHERE id = $1`,
    [id],
    { d1: true }
  );
  return result.rows[0] || null;
}

async function incrementBulkImportSessionInDB(id, delta) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `UPDATE bulk_vendor_import_sessions SET
       processed_count = processed_count + $2,
       imported_count = imported_count + $3,
       missing_email_count = missing_email_count + $4,
       duplicate_count = duplicate_count + $5,
       invalid_count = invalid_count + $6,
       status = CASE WHEN processed_count + $2 >= total_rows_declared THEN 'COMPLETED' ELSE status END,
       updated_at = now()
     WHERE id = $1
     RETURNING id, status, total_rows_declared, processed_count, imported_count,
               missing_email_count, duplicate_count, invalid_count`,
    [id, delta.processed || 0, delta.imported || 0, delta.missingEmail || 0, delta.duplicate || 0, delta.invalid || 0],
    {
      d1: true,
      d1Text: `UPDATE bulk_vendor_import_sessions SET
       processed_count = processed_count + $2,
       imported_count = imported_count + $3,
       missing_email_count = missing_email_count + $4,
       duplicate_count = duplicate_count + $5,
       invalid_count = invalid_count + $6,
       status = CASE WHEN processed_count + $2 >= total_rows_declared THEN 'COMPLETED' ELSE status END,
       updated_at = CURRENT_TIMESTAMP
     WHERE id = $1
     RETURNING id, status, total_rows_declared, processed_count, imported_count,
               missing_email_count, duplicate_count, invalid_count`,
    }
  );
  return result.rows[0] || null;
}

// ── RFQs ─────────────────────────────────────────────────────────────────────

/** The newest RFQs, optionally scoped to one buyer account. Shared by getRFQsFromDB and the hydration batch. */
function buildRFQListStatement(buyerAccountId, limit) {
  const conditions = [];
  const d1Conditions = [];
  const params = [];
  if (buyerAccountId) {
    params.push(String(buyerAccountId));
    const p = params.length;
    conditions.push(`(raw->>'buyerAccountId' = $${p} OR raw->'sharedBuyerAccountIds' ? $${p} OR raw->>'buyerId' = $${p})`);
    // Every OR branch is answerable from an index (migration 0049), so SQLite runs a multi-index
    // OR lookup instead of scanning every RFQ. The `> ''` guard is what makes the shared-buyer
    // branch indexable; it is true for every value json_each could match the text id against.
    d1Conditions.push(`(json_extract(raw, '$.buyerAccountId') = $${p} OR json_extract(raw, '$.buyerId') = $${p} OR (json_extract(raw, '$.sharedBuyerAccountIds') > '' AND EXISTS (SELECT 1 FROM json_each(raw, '$.sharedBuyerAccountIds') WHERE json_each.value = $${p})))`);
  }
  const wherePg = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const whereD1 = d1Conditions.length > 0 ? `WHERE ${d1Conditions.join(' AND ')}` : '';
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  let limitClause = 'LIMIT 1000';
  if (hasLimit) {
    params.push(Math.min(Number(limit), 1000));
    limitClause = `LIMIT $${params.length}`;
  }
  const sql = `SELECT raw FROM rfqs ${wherePg} ORDER BY created_at DESC ${limitClause}`.trim();
  // A scoped read sorts its few matches; `+created_at` stops SQLite from walking the whole
  // created_at index to avoid that sort. The unscoped newest-first read still uses the index.
  const d1OrderBy = buyerAccountId ? 'ORDER BY +created_at DESC' : 'ORDER BY created_at DESC';
  const d1Sql = `SELECT raw FROM rfqs ${whereD1} ${d1OrderBy} ${limitClause}`.trim();
  return { text: sql, d1Text: d1Sql, params, d1BoundParams: params };
}

async function getRFQsFromDB(buyerAccountId = null, limit = null) {
  if (!pool.hasStorage()) return [];
  const statement = buildRFQListStatement(buyerAccountId, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text }
  );
  return mapRawRows(result.rows);
}

async function getRFQsPageFromDB({
  page = 1,
  limit = 50,
  search = '',
  status = '',
  buyer = '',
  startDate = '',
  endDate = '',
  skipCount = false,
} = {}) {
  if (!pool.hasStorage()) return { rows: [], total: skipCount ? null : 0 };

  const parsedPage = Math.max(1, parseInt(page, 10) || 1);
  const parsedLimit = Math.max(1, Math.min(parseInt(limit, 10) || 50, 100));
  const offset = (parsedPage - 1) * parsedLimit;

  const pgConditions = [];
  const d1Conditions = [];
  const params = [];
  const d1Params = [];

  const trimmedStatus = typeof status === 'string' ? status.trim() : '';
  if (trimmedStatus && trimmedStatus !== 'all') {
    params.push(trimmedStatus);
    d1Params.push(trimmedStatus);
    const p = params.length;
    pgConditions.push(`(status = $${p} OR raw->>'status' = $${p})`);
    d1Conditions.push(`(status = $${p} OR json_extract(raw, '$.status') = $${p})`);
  }

  const trimmedBuyer = typeof buyer === 'string' ? buyer.trim() : '';
  if (trimmedBuyer && trimmedBuyer !== 'all') {
    params.push(trimmedBuyer);
    d1Params.push(trimmedBuyer);
    const p = params.length;
    pgConditions.push(`(raw->>'buyerAccountName' = $${p} OR raw->>'buyerAccountId' = $${p} OR raw->>'buyerId' = $${p})`);
    d1Conditions.push(`(json_extract(raw, '$.buyerAccountName') = $${p} OR json_extract(raw, '$.buyerAccountId') = $${p} OR json_extract(raw, '$.buyerId') = $${p})`);
  }

  const trimmedSearch = typeof search === 'string' ? search.trim().toLowerCase() : '';
  if (trimmedSearch) {
    params.push(`%${trimmedSearch}%`);
    d1Params.push(`%${trimmedSearch}%`);
    const p = params.length;
    pgConditions.push(`(
      LOWER(rfq_number) LIKE $${p}
      OR LOWER(category) LIKE $${p}
      OR LOWER(COALESCE(raw->>'title', '')) LIKE $${p}
      OR LOWER(COALESCE(raw->>'buyerAccountName', '')) LIKE $${p}
      OR LOWER(raw::text) LIKE $${p}
    )`);
    d1Conditions.push(`(
      LOWER(rfq_number) LIKE $${p}
      OR LOWER(category) LIKE $${p}
      OR LOWER(COALESCE(json_extract(raw, '$.title'), '')) LIKE $${p}
      OR LOWER(COALESCE(json_extract(raw, '$.buyerAccountName'), '')) LIKE $${p}
      OR LOWER(raw) LIKE $${p}
    )`);
  }

  if (startDate) {
    try {
      const startIso = new Date(`${startDate}T00:00:00`).toISOString();
      params.push(startIso);
      // D1 rfqs.created_at defaults to CURRENT_TIMESTAMP ('YYYY-MM-DD HH:MM:SS').
      // Space (ASCII 32) sorts before 'T' (ASCII 84), so a space-separated UTC lower bound
      // matches both CURRENT_TIMESTAMP rows and ISO 'T' rows created on startDate itself.
      d1Params.push(startIso.replace('T', ' ').slice(0, 19));
      const p = params.length;
      pgConditions.push(`created_at >= $${p}`);
      d1Conditions.push(`created_at >= $${p}`);
    } catch {
      // Ignore unparseable start date
    }
  }

  if (endDate) {
    try {
      const endIso = new Date(`${endDate}T23:59:59.999`).toISOString();
      params.push(endIso);
      d1Params.push(endIso);
      const p = params.length;
      pgConditions.push(`created_at <= $${p}`);
      d1Conditions.push(`created_at <= $${p}`);
    } catch {
      // Ignore unparseable end date
    }
  }

  const pgWhere = pgConditions.length > 0 ? `WHERE ${pgConditions.join(' AND ')}` : '';
  const d1Where = d1Conditions.length > 0 ? `WHERE ${d1Conditions.join(' AND ')}` : '';

  const dataParams = [...params, parsedLimit, offset];
  const d1DataParams = [...d1Params, parsedLimit, offset];
  const limitIdx = dataParams.length - 1;
  const offsetIdx = dataParams.length;

  const dataSql = skipCount
    ? `SELECT raw FROM rfqs ${pgWhere} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`.trim()
    : `SELECT raw, COUNT(*) OVER()::int AS total_count FROM rfqs ${pgWhere} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`.trim();
  const d1DataSql = skipCount
    ? `SELECT raw FROM rfqs ${d1Where} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`.trim()
    : `SELECT raw, CAST(COUNT(*) OVER() AS INTEGER) AS total_count FROM rfqs ${d1Where} ORDER BY created_at DESC LIMIT $${limitIdx} OFFSET $${offsetIdx}`.trim();

  const dataResult = await pool.query(
    dataSql,
    dataParams,
    { d1: true, d1Text: d1DataSql, d1Params: d1DataParams }
  );

  const rawRows = (dataResult && Array.isArray(dataResult.rows)) ? dataResult.rows : [];
  let total = null;
  if (!skipCount) {
    total = rawRows.length > 0 ? parseInt(rawRows[0].total_count || 0, 10) : 0;
    if (rawRows.length === 0 && offset > 0) {
      const countSql = `SELECT COUNT(*)::int AS total FROM rfqs ${pgWhere}`.trim();
      const d1CountSql = `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM rfqs ${d1Where}`.trim();
      const countResult = await pool.query(
        countSql,
        params,
        { d1: true, d1Text: d1CountSql, d1Params }
      );
      total = parseInt(countResult.rows?.[0]?.total || 0, 10);
    }
  }

  const rows = rawRows.map((row) => parseRaw(row.raw));
  return { rows, total };
}

async function getRFQsByBuyerFromDB(buyerAccountId, limit = 50) {
  return getRFQsFromDB(buyerAccountId, limit);
}

async function getRFQByNumberFromDB(rfqNumber) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    'SELECT raw FROM rfqs WHERE rfq_number = $1 LIMIT 1',
    [rfqNumber],
    { d1: true, useCache: true, tag: 'rfqs', ttlMs: 60000 }
  );
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function getRFQByIdFromDB(idOrNumber) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    'SELECT raw FROM rfqs WHERE id = $1 OR rfq_number = $1 LIMIT 1',
    [idOrNumber],
    {
      d1: true,
      d1Text: 'SELECT raw FROM rfqs WHERE id = $1 OR rfq_number = $1 LIMIT 1',
      tag: 'rfqs',
    }
  );
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function getRFQSnapshotByIdFromDB(idOrNumber) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    'SELECT id, raw FROM rfqs WHERE id = $1 OR rfq_number = $1 LIMIT 1',
    [idOrNumber],
    { d1: true }
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    id: row.id,
    rfq: parseRaw(row.raw),
    raw: row.raw,
  };
}

/**
 * Compare-and-swap an RFQ raw record. Partial service updates are merged with
 * the latest persisted snapshot before this call; the raw equality predicate
 * prevents another isolate from replacing that snapshot between the read and
 * write. A null result means the caller should reload and retry the merge.
 */
async function updateRFQIfUnchangedInDB(snapshot, rfq) {
  if (!pool.hasStorage()) return null;
  const { id, rfqNumber, category, status, sourcingMode, budget } = rfq;
  const expectedRaw = typeof snapshot.raw === 'string' ? snapshot.raw : JSON.stringify(snapshot.raw);
  const result = await pool.query(
    `UPDATE rfqs
     SET rfq_number = $2, category = $3, status = $4, sourcing_mode = $5,
         budget = $6, raw = $7, updated_at = now()
     WHERE id = $1 AND raw = $8::jsonb
     RETURNING raw`,
    [
      id,
      rfqNumber || null,
      category || null,
      status || null,
      sourcingMode || null,
      Number.isFinite(Number(budget)) ? Number(budget) : null,
      JSON.stringify(rfq),
      expectedRaw,
    ],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET rfq_number = $2, category = $3, status = $4, sourcing_mode = $5,
           budget = $6, raw = $7, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND raw = $8
       RETURNING raw`,
    }
  );
  if (!result.rows[0]) return null;
  queryCache.invalidate('rfqs');
  return parseRaw(result.rows[0].raw);
}

async function upsertRFQInDB(rfq) {
  if (!pool.hasStorage()) return null;
  const { id, rfqNumber, category, status, sourcingMode, budget } = rfq;
  // See upsertEvaluationInDB's comment for why the D1 path needs its own
  // ISO-formatted timestamp rather than plain CURRENT_TIMESTAMP.
  const result = await pool.query(
    `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (id) DO UPDATE SET
       rfq_number = EXCLUDED.rfq_number,
       category = EXCLUDED.category,
       status = EXCLUDED.status,
       sourcing_mode = EXCLUDED.sourcing_mode,
       budget = EXCLUDED.budget,
       raw = EXCLUDED.raw,
       updated_at = now()
     RETURNING raw`,
    [
      id,
      rfqNumber || null,
      category || null,
      status || null,
      sourcingMode || null,
      Number.isFinite(Number(budget)) ? Number(budget) : null,
      JSON.stringify(rfq),
    ],
    {
      d1: true,
      d1Text: `INSERT INTO rfqs (id, rfq_number, category, status, sourcing_mode, budget, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       rfq_number = EXCLUDED.rfq_number,
       category = EXCLUDED.category,
       status = EXCLUDED.status,
       sourcing_mode = EXCLUDED.sourcing_mode,
       budget = EXCLUDED.budget,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    }
  );
  queryCache.invalidate('rfqs');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

/**
 * Atomically close RFQs whose closing time has passed. An RFQ with a stored closingDeadline closes when
 * that time arrives, so a one-time extension keeps it open. An RFQ stored before closingDeadline existed
 * closes 48 hours after its createdAt, which is the moment cutoffIso marks.
 *
 * This runs every minute. Its first condition is the WHERE clause of the partial index
 * idx_rfqs_open_for_close (migration 0049), so a run reads only open RFQs instead of the whole
 * table. SQLite uses that index only while the two match term for term; change them together.
 *
 * createdAt is stored to the minute as "YYYY-MM-DD HH:mm UTC", so it is compared as a minute key against
 * the cutoff. A plain text comparison against the ISO cutoff put an RFQ created on the cutoff's day before
 * the cutoff, because a space sorts before "T", and closed it up to a day early.
 *
 * The eligibility predicate and status transition share one statement so concurrent schedulers cannot
 * both dispatch closure side effects.
 */
async function closeExpiredRFQsInDB(cutoffIso, closedAtIso, closeReason, minQuotes = RFQ_AUTO_CLOSE_MIN_QUOTES) {
  if (!pool.hasStorage()) return [];
  const closurePatch = JSON.stringify({
    status: 'Closed',
    closedAt: closedAtIso,
    closedReason: closeReason,
  });
  const createdCutoffKey = String(cutoffIso).slice(0, 16);
  const result = await pool.query(
    `UPDATE rfqs
     SET status = 'Closed', raw = raw || $2::jsonb, updated_at = now()
     WHERE COALESCE(raw->>'status', status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
       AND COALESCE(raw->>'poFinalised', 'false') <> 'true'
       AND COALESCE(raw->>'poNumber', '') = ''
       AND (
         (COALESCE(raw->>'closingDeadline', '') <> '' AND raw->>'closingDeadline' <= $1)
         OR (
           COALESCE(raw->>'closingDeadline', '') = ''
           AND COALESCE(raw->>'createdAt', '') <> ''
           AND replace(substr(raw->>'createdAt', 1, 16), ' ', 'T') <= $3
         )
       )
       AND GREATEST(
         CASE WHEN (raw->>'quotesCount') ~ '^\d+$' THEN (raw->>'quotesCount')::int ELSE 0 END,
         CASE WHEN jsonb_typeof(raw->'quotes') = 'array' THEN jsonb_array_length(raw->'quotes') ELSE 0 END
       ) >= $4
     RETURNING raw`,
    [closedAtIso, closurePatch, createdCutoffKey, minQuotes],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET status = 'Closed', raw = json_patch(raw, $2), updated_at = CURRENT_TIMESTAMP
       WHERE COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
         AND COALESCE(json_extract(raw, '$.poFinalised'), 0) NOT IN (1, 'true')
         AND COALESCE(json_extract(raw, '$.poNumber'), '') = ''
         AND (
           (COALESCE(json_extract(raw, '$.closingDeadline'), '') <> '' AND json_extract(raw, '$.closingDeadline') <= $1)
           OR (
             COALESCE(json_extract(raw, '$.closingDeadline'), '') = ''
             AND COALESCE(json_extract(raw, '$.createdAt'), '') <> ''
             AND replace(substr(json_extract(raw, '$.createdAt'), 1, 16), ' ', 'T') <= $3
           )
         )
         AND MAX(
           COALESCE(CAST(json_extract(raw, '$.quotesCount') AS INTEGER), 0),
           COALESCE(json_array_length(raw, '$.quotes'), 0)
         ) >= $4
       RETURNING raw`,
    }
  );
  return (result.rows || []).map((row) => parseRaw(row.raw));
}

/**
 * Automatically close open RFQs that have exhausted the 6-day (144-hour) auto-extension
 * lifecycle (autoExtendedCount >= maxAutoExtensions) OR whose buyer-granted manual
 * extension deadline has elapsed without reaching the minimum quote threshold.
 */
async function closeFinalExpiredRFQsInDB(
  cutoffIso,
  closedAtIso,
  closeReason = RFQ_FINAL_AUTO_CLOSE_REASON,
  maxAutoExtensions = RFQ_MAX_AUTO_EXTENSIONS
) {
  if (!pool.hasStorage()) return [];
  const closurePatch = JSON.stringify({
    status: 'Closed',
    closedAt: closedAtIso,
    closedReason: closeReason,
  });
  const createdCutoffKey = String(cutoffIso).slice(0, 16);
  const result = await pool.query(
    `UPDATE rfqs
     SET status = 'Closed', raw = raw || $2::jsonb, updated_at = now()
     WHERE COALESCE(raw->>'status', status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
       AND COALESCE(raw->>'poFinalised', 'false') <> 'true'
       AND COALESCE(raw->>'poNumber', '') = ''
       AND (
         (COALESCE(raw->>'closingDeadline', '') <> '' AND raw->>'closingDeadline' <= $1)
         OR (
           COALESCE(raw->>'closingDeadline', '') = ''
           AND COALESCE(raw->>'createdAt', '') <> ''
           AND replace(substr(raw->>'createdAt', 1, 16), ' ', 'T') <= $3
         )
       )
       AND (
         COALESCE(raw->>'isExtended', 'false') = 'true'
         OR COALESCE(raw->>'extendedAt', '') <> ''
         OR (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) >= $4
       )
     RETURNING raw`,
    [closedAtIso, closurePatch, createdCutoffKey, maxAutoExtensions],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET status = 'Closed', raw = json_patch(raw, $2), updated_at = CURRENT_TIMESTAMP
       WHERE COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
         AND COALESCE(json_extract(raw, '$.poFinalised'), 0) NOT IN (1, 'true')
         AND COALESCE(json_extract(raw, '$.poNumber'), '') = ''
         AND (
           (COALESCE(json_extract(raw, '$.closingDeadline'), '') <> '' AND json_extract(raw, '$.closingDeadline') <= $1)
           OR (
             COALESCE(json_extract(raw, '$.closingDeadline'), '') = ''
             AND COALESCE(json_extract(raw, '$.createdAt'), '') <> ''
             AND replace(substr(json_extract(raw, '$.createdAt'), 1, 16), ' ', 'T') <= $3
           )
         )
         AND (
           COALESCE(json_extract(raw, '$.isExtended'), 0) IN (1, 'true')
           OR COALESCE(json_extract(raw, '$.extendedAt'), '') <> ''
           OR COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) >= $4
         )
       RETURNING raw`,
    }
  );
  const rows = (result.rows || []).map((row) => parseRaw(row.raw));
  if (rows.length > 0) queryCache.invalidate('rfqs');
  return rows;
}

/**
 * Automatically extend open RFQs whose closing time has passed with fewer than
 * minQuotes quotations received following the 6-day (144-hour) lifecycle:
 *   - Stage 0 -> 1: +48 hrs (total 96 hrs)
 *   - Stage 1 -> 2: +45 hrs (total 141 hrs)
 *   - Stage 2 -> 3: +3 hrs final grace window (total 144 hrs) + buyer email reminder
 * Never extends RFQs with a manual buyer extension (isExtended / extendedAt) or
 * those already at autoExtendedCount >= maxAutoExtensions.
 */
async function autoExtendExpiredRFQsInDB(
  cutoffIso,
  nowIso,
  firstExtendIso,
  minQuotes = RFQ_AUTO_CLOSE_MIN_QUOTES,
  secondExtendIso = firstExtendIso,
  graceExtendIso = firstExtendIso,
  maxAutoExtensions = RFQ_MAX_AUTO_EXTENSIONS
) {
  if (!pool.hasStorage()) return [];
  const createdCutoffKey = String(cutoffIso).slice(0, 16);
  const result = await pool.query(
    `UPDATE rfqs
     SET raw = raw || jsonb_build_object(
       'closingDeadline', CASE
         WHEN (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) = 0 THEN $4::text
         WHEN (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) = 1 THEN $5::text
         ELSE $6::text
       END,
       'autoExtendedCount', (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) + 1,
       'lastAutoExtendedAt', $1::text,
       'noQuoteExtensionReminderSentAt', CASE
         WHEN (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) = 2 THEN $1::text
         ELSE COALESCE(raw->>'noQuoteExtensionReminderSentAt', NULL)
       END,
       'updatedAt', $1::text
     ), updated_at = now()
     WHERE COALESCE(raw->>'status', status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
       AND COALESCE(raw->>'poFinalised', 'false') <> 'true'
       AND COALESCE(raw->>'poNumber', '') = ''
       AND COALESCE(raw->>'isExtended', 'false') <> 'true'
       AND COALESCE(raw->>'extendedAt', '') = ''
       AND (CASE WHEN (raw->>'autoExtendedCount') ~ '^\d+$' THEN (raw->>'autoExtendedCount')::int ELSE 0 END) < $7
       AND (
         (COALESCE(raw->>'closingDeadline', '') <> '' AND raw->>'closingDeadline' <= $1)
         OR (
           COALESCE(raw->>'closingDeadline', '') = ''
           AND COALESCE(raw->>'createdAt', '') <> ''
           AND replace(substr(raw->>'createdAt', 1, 16), ' ', 'T') <= $2
         )
       )
       AND GREATEST(
         CASE WHEN (raw->>'quotesCount') ~ '^\d+$' THEN (raw->>'quotesCount')::int ELSE 0 END,
         CASE WHEN jsonb_typeof(raw->'quotes') = 'array' THEN jsonb_array_length(raw->'quotes') ELSE 0 END
       ) < $3
     RETURNING raw`,
    [nowIso, createdCutoffKey, minQuotes, firstExtendIso, secondExtendIso, graceExtendIso, maxAutoExtensions],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET raw = json_set(
         raw,
         '$.closingDeadline', CASE
           WHEN COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) = 0 THEN $4
           WHEN COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) = 1 THEN $5
           ELSE $6
         END,
         '$.autoExtendedCount', COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) + 1,
         '$.lastAutoExtendedAt', $1,
         '$.noQuoteExtensionReminderSentAt', CASE
           WHEN COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) = 2 THEN $1
           ELSE json_extract(raw, '$.noQuoteExtensionReminderSentAt')
         END,
         '$.updatedAt', $1
       ), updated_at = CURRENT_TIMESTAMP
       WHERE COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'PO Generated', 'Expired')
         AND COALESCE(json_extract(raw, '$.poFinalised'), 0) NOT IN (1, 'true')
         AND COALESCE(json_extract(raw, '$.poNumber'), '') = ''
         AND COALESCE(json_extract(raw, '$.isExtended'), 0) NOT IN (1, 'true')
         AND COALESCE(json_extract(raw, '$.extendedAt'), '') = ''
         AND COALESCE(CAST(json_extract(raw, '$.autoExtendedCount') AS INTEGER), 0) < $7
         AND (
           (COALESCE(json_extract(raw, '$.closingDeadline'), '') <> '' AND json_extract(raw, '$.closingDeadline') <= $1)
           OR (
             COALESCE(json_extract(raw, '$.closingDeadline'), '') = ''
             AND COALESCE(json_extract(raw, '$.createdAt'), '') <> ''
             AND replace(substr(json_extract(raw, '$.createdAt'), 1, 16), ' ', 'T') <= $2
           )
         )
         AND MAX(
           COALESCE(CAST(json_extract(raw, '$.quotesCount') AS INTEGER), 0),
           COALESCE(json_array_length(raw, '$.quotes'), 0)
         ) < $3
       RETURNING raw`,
    }
  );
  const rows = (result.rows || []).map((row) => parseRaw(row.raw));
  if (rows.length > 0) queryCache.invalidate('rfqs');
  return rows;
}

/**
 * Apply a one-time deadline extension only while the durable RFQ is still
 * eligible. The predicate and write share one SQL statement, so concurrent
 * requests cannot both extend the same RFQ based on stale application state.
 */
async function extendRFQOnceInDB(id, updates) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `UPDATE rfqs
     SET raw = raw || $2::jsonb, updated_at = now()
     WHERE id = $1
       AND COALESCE(raw->>'status', status, '') NOT IN ('Closed', 'Expired')
       AND COALESCE(raw->>'isExtended', 'false') <> 'true'
       AND COALESCE(raw->>'extendedAt', '') = ''
       AND COALESCE(raw->>'extensionHours', '') = ''
     RETURNING raw`,
    [id, JSON.stringify(updates)],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET raw = json_set(
         raw,
         '$.closingDeadline', json_extract($2, '$.closingDeadline'),
         '$.deadline', json_extract($2, '$.deadline'),
         '$.isExtended', json_extract($2, '$.isExtended'),
         '$.extensionHours', json_extract($2, '$.extensionHours'),
         '$.extendedAt', json_extract($2, '$.extendedAt'),
         '$.extendedByEmail', json_extract($2, '$.extendedByEmail'),
         '$.updatedAt', json_extract($2, '$.updatedAt')
       ), updated_at = CURRENT_TIMESTAMP
       WHERE id = $1
         AND COALESCE(json_extract(raw, '$.status'), status, '') NOT IN ('Closed', 'Expired')
         AND COALESCE(json_extract(raw, '$.isExtended'), 0) NOT IN (1, 'true')
         AND COALESCE(json_extract(raw, '$.extendedAt'), '') = ''
         AND COALESCE(json_extract(raw, '$.extensionHours'), '') = ''
       RETURNING raw`,
    }
  );
  if (result.rows[0]) queryCache.invalidate('rfqs');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function deleteRFQInDB(id) {
  if (!pool.hasStorage()) return false;
  const result = await pool.query(
    'DELETE FROM rfqs WHERE id = $1',
    [id],
    { d1: true }
  );
  queryCache.invalidate('rfqs');
  return result.rowCount > 0;
}

/**
 * Persist an outbound RFQ vendor invitation (Message-ID, invitedAt, mailbox routing)
 * and stamp the 48-hour V0 quotation dispatch deadline on the RFQ when not already set.
 */
async function recordRfqVendorInviteInDB({
  rfqId = null,
  rfqNumber,
  vendorId = null,
  vendorEmail,
  inviteMessageId = null,
  invitedAt = new Date().toISOString(),
  quotesDispatchDueAt = null,
  inviteChannel = null,
  inviteOrigin = null,
  senderMailbox = null,
  replyToQuoteAllowed = null,
}) {
  if (!pool.hasStorage() || !rfqNumber || !vendorEmail) return null;
  const cleanRfqNumber = String(rfqNumber).trim();
  const cleanEmail = String(vendorEmail).trim().toLowerCase();
  if (!cleanRfqNumber || !cleanEmail) return null;
  const inviteId = `invite:${cleanRfqNumber}:${cleanEmail}`.slice(0, 128);
  const cleanChannel = inviteChannel ? String(inviteChannel).trim().toLowerCase() : null;
  const cleanOrigin = inviteOrigin ? String(inviteOrigin).trim().toLowerCase() : null;
  const cleanMailbox = senderMailbox ? String(senderMailbox).trim().toLowerCase() : null;
  const normalizedReplyAllowed = typeof replyToQuoteAllowed === 'boolean' ? replyToQuoteAllowed : null;

  await pool.query(
    `INSERT INTO rfq_vendor_invites (
       id, rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
       invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed, updated_at
     )
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
     ON CONFLICT (rfq_number, vendor_email) DO UPDATE SET
       rfq_id = COALESCE(EXCLUDED.rfq_id, rfq_vendor_invites.rfq_id),
       vendor_id = COALESCE(EXCLUDED.vendor_id, rfq_vendor_invites.vendor_id),
       invite_message_id = COALESCE(EXCLUDED.invite_message_id, rfq_vendor_invites.invite_message_id),
       invite_channel = COALESCE(EXCLUDED.invite_channel, rfq_vendor_invites.invite_channel),
       invite_origin = COALESCE(EXCLUDED.invite_origin, rfq_vendor_invites.invite_origin),
       sender_mailbox = COALESCE(EXCLUDED.sender_mailbox, rfq_vendor_invites.sender_mailbox),
       reply_to_quote_allowed = COALESCE(EXCLUDED.reply_to_quote_allowed, rfq_vendor_invites.reply_to_quote_allowed),
       invited_at = LEAST(rfq_vendor_invites.invited_at, EXCLUDED.invited_at),
       updated_at = now()`,
    [
      inviteId,
      rfqId || null,
      cleanRfqNumber,
      vendorId || null,
      cleanEmail,
      inviteMessageId || null,
      invitedAt,
      cleanChannel,
      cleanOrigin,
      cleanMailbox,
      normalizedReplyAllowed,
    ],
    {
      d1: true,
      d1Text: `INSERT INTO rfq_vendor_invites (
         id, rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
         invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
       ON CONFLICT (rfq_number, vendor_email) DO UPDATE SET
         rfq_id = COALESCE(excluded.rfq_id, rfq_vendor_invites.rfq_id),
         vendor_id = COALESCE(excluded.vendor_id, rfq_vendor_invites.vendor_id),
         invite_message_id = COALESCE(excluded.invite_message_id, rfq_vendor_invites.invite_message_id),
         invite_channel = COALESCE(excluded.invite_channel, rfq_vendor_invites.invite_channel),
         invite_origin = COALESCE(excluded.invite_origin, rfq_vendor_invites.invite_origin),
         sender_mailbox = COALESCE(excluded.sender_mailbox, rfq_vendor_invites.sender_mailbox),
         reply_to_quote_allowed = COALESCE(excluded.reply_to_quote_allowed, rfq_vendor_invites.reply_to_quote_allowed),
         invited_at = CASE
           WHEN excluded.invited_at < rfq_vendor_invites.invited_at THEN excluded.invited_at
           ELSE rfq_vendor_invites.invited_at
         END,
         updated_at = CURRENT_TIMESTAMP`,
      d1Params: [
        inviteId,
        rfqId || null,
        cleanRfqNumber,
        vendorId || null,
        cleanEmail,
        inviteMessageId || null,
        invitedAt,
        cleanChannel,
        cleanOrigin,
        cleanMailbox,
        normalizedReplyAllowed === null ? null : (normalizedReplyAllowed ? 1 : 0),
      ],
    }
  );

  if (quotesDispatchDueAt) {
    const duePatch = JSON.stringify({ quotesDispatchDueAt });
    await pool.query(
      `UPDATE rfqs
       SET quotes_dispatch_due_at = COALESCE(quotes_dispatch_due_at, $2),
           raw = CASE
             WHEN COALESCE(raw->>'quotesDispatchDueAt', '') = '' THEN raw || $3::jsonb
             ELSE raw
           END,
           updated_at = now()
       WHERE rfq_number = $1`,
      [cleanRfqNumber, quotesDispatchDueAt, duePatch],
      {
        d1: true,
        d1Text: `UPDATE rfqs
         SET quotes_dispatch_due_at = COALESCE(quotes_dispatch_due_at, $2),
             raw = CASE
               WHEN COALESCE(json_extract(raw, '$.quotesDispatchDueAt'), '') = '' THEN json_patch(raw, $3)
               ELSE raw
             END,
             updated_at = CURRENT_TIMESTAMP
         WHERE rfq_number = $1`,
      }
    );
    queryCache.invalidate('rfqs');
  }

  return {
    id: inviteId,
    rfqId,
    rfqNumber: cleanRfqNumber,
    vendorId,
    vendorEmail: cleanEmail,
    inviteMessageId,
    invitedAt,
    quotesDispatchDueAt,
    inviteChannel: cleanChannel,
    inviteOrigin: cleanOrigin,
    senderMailbox: cleanMailbox,
    replyToQuoteAllowed: normalizedReplyAllowed,
  };
}

const D1_BULK_BATCH_MAX_STATEMENTS = 50;

const RECORD_RFQ_VENDOR_INVITE_D1_SQL = `INSERT INTO rfq_vendor_invites (
  id, rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
  invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed, updated_at
)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CURRENT_TIMESTAMP)
ON CONFLICT (rfq_number, vendor_email) DO UPDATE SET
  rfq_id = COALESCE(excluded.rfq_id, rfq_vendor_invites.rfq_id),
  vendor_id = COALESCE(excluded.vendor_id, rfq_vendor_invites.vendor_id),
  invite_message_id = COALESCE(excluded.invite_message_id, rfq_vendor_invites.invite_message_id),
  invite_channel = COALESCE(excluded.invite_channel, rfq_vendor_invites.invite_channel),
  invite_origin = COALESCE(excluded.invite_origin, rfq_vendor_invites.invite_origin),
  sender_mailbox = COALESCE(excluded.sender_mailbox, rfq_vendor_invites.sender_mailbox),
  reply_to_quote_allowed = COALESCE(excluded.reply_to_quote_allowed, rfq_vendor_invites.reply_to_quote_allowed),
  invited_at = CASE
    WHEN excluded.invited_at < rfq_vendor_invites.invited_at THEN excluded.invited_at
    ELSE rfq_vendor_invites.invited_at
  END,
  updated_at = CURRENT_TIMESTAMP`;

const STAMP_RFQ_QUOTES_DISPATCH_DUE_D1_SQL = `UPDATE rfqs
  SET quotes_dispatch_due_at = COALESCE(quotes_dispatch_due_at, $2),
      raw = CASE
        WHEN COALESCE(json_extract(raw, '$.quotesDispatchDueAt'), '') = '' THEN json_patch(raw, $3)
        ELSE raw
      END,
      updated_at = CURRENT_TIMESTAMP
  WHERE rfq_number = $1`;

/**
 * Bulk-persist multiple outbound RFQ vendor invite rows in a single D1 batch (plus ONE
 * `UPDATE rfqs` per RFQ for quotesDispatchDueAt instead of one per invited vendor).
 */
async function bulkRecordRfqVendorInvitesInDB(invites = [], { quotesDispatchDueAt = null } = {}) {
  if (!pool.hasStorage() || !Array.isArray(invites) || invites.length === 0) return [];
  const normalized = [];
  const seen = new Set();
  for (const item of invites) {
    if (!item || !item.rfqNumber || !item.vendorEmail) continue;
    const cleanRfqNumber = String(item.rfqNumber).trim();
    const cleanEmail = String(item.vendorEmail).trim().toLowerCase();
    if (!cleanRfqNumber || !cleanEmail) continue;
    const dedupeKey = `${cleanRfqNumber}:${cleanEmail}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const normalizedReplyAllowed = typeof item.replyToQuoteAllowed === 'boolean' ? item.replyToQuoteAllowed : null;
    normalized.push({
      id: `invite:${cleanRfqNumber}:${cleanEmail}`.slice(0, 128),
      rfqId: item.rfqId || null,
      rfqNumber: cleanRfqNumber,
      vendorId: item.vendorId || null,
      vendorEmail: cleanEmail,
      inviteMessageId: item.inviteMessageId || null,
      invitedAt: item.invitedAt || new Date().toISOString(),
      quotesDispatchDueAt: item.quotesDispatchDueAt || quotesDispatchDueAt || null,
      inviteChannel: item.inviteChannel ? String(item.inviteChannel).trim().toLowerCase() : null,
      inviteOrigin: item.inviteOrigin ? String(item.inviteOrigin).trim().toLowerCase() : null,
      senderMailbox: item.senderMailbox ? String(item.senderMailbox).trim().toLowerCase() : null,
      replyToQuoteAllowed: normalizedReplyAllowed,
    });
  }
  if (normalized.length === 0) return [];
  if (normalized.length === 1) {
    const single = await recordRfqVendorInviteInDB(normalized[0]);
    return single ? [single] : [];
  }

  const dueByRfq = new Map();
  for (const row of normalized) {
    if (row.quotesDispatchDueAt && !dueByRfq.has(row.rfqNumber)) {
      dueByRfq.set(row.rfqNumber, row.quotesDispatchDueAt);
    }
  }

  const d1Binding = d1Bridge.getD1Binding();
  if (d1Binding) {
    const statements = normalized.map((row) => ({
      text: RECORD_RFQ_VENDOR_INVITE_D1_SQL,
      params: [
        row.id,
        row.rfqId,
        row.rfqNumber,
        row.vendorId,
        row.vendorEmail,
        row.inviteMessageId,
        row.invitedAt,
        row.inviteChannel,
        row.inviteOrigin,
        row.senderMailbox,
        row.replyToQuoteAllowed === null ? null : (row.replyToQuoteAllowed ? 1 : 0),
      ],
    }));
    for (const [rfqNumber, dueIso] of dueByRfq.entries()) {
      statements.push({
        text: STAMP_RFQ_QUOTES_DISPATCH_DUE_D1_SQL,
        params: [rfqNumber, dueIso, JSON.stringify({ quotesDispatchDueAt: dueIso })],
      });
    }
    for (let i = 0; i < statements.length; i += D1_BULK_BATCH_MAX_STATEMENTS) {
      await d1Bridge.batchD1(d1Binding, statements.slice(i, i + D1_BULK_BATCH_MAX_STATEMENTS));
    }
    if (dueByRfq.size > 0) queryCache.invalidate('rfqs');
    return normalized;
  }

  // Non-Workers (PostgreSQL / D1 HTTP): insert rows without repeating UPDATE rfqs per row,
  // then stamp quotesDispatchDueAt once per RFQ.
  for (const row of normalized) {
    await recordRfqVendorInviteInDB({ ...row, quotesDispatchDueAt: null });
  }
  for (const [rfqNumber, dueIso] of dueByRfq.entries()) {
    const duePatch = JSON.stringify({ quotesDispatchDueAt: dueIso });
    await pool.query(
      `UPDATE rfqs
       SET quotes_dispatch_due_at = COALESCE(quotes_dispatch_due_at, $2),
           raw = CASE
             WHEN COALESCE(raw->>'quotesDispatchDueAt', '') = '' THEN raw || $3::jsonb
             ELSE raw
           END,
           updated_at = now()
       WHERE rfq_number = $1`,
      [rfqNumber, dueIso, duePatch],
      { d1: true, d1Text: STAMP_RFQ_QUOTES_DISPATCH_DUE_D1_SQL }
    );
  }
  if (dueByRfq.size > 0) queryCache.invalidate('rfqs');
  return normalized;
}

/** Look up an RFQ vendor invite by one or more RFC2822 Message-IDs. */
async function findRfqVendorInviteByMessageIdsFromDB(messageIds = []) {
  if (!pool.hasStorage() || !Array.isArray(messageIds) || messageIds.length === 0) return null;
  const cleanIds = Array.from(new Set(messageIds.map((id) => String(id || '').trim()).filter(Boolean)));
  if (cleanIds.length === 0) return null;

  const result = await pool.query(
    `SELECT rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
            invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed
     FROM rfq_vendor_invites
     WHERE invite_message_id = ANY($1::text[])
     ORDER BY invited_at DESC
     LIMIT 1`,
    [cleanIds],
    {
      d1: true,
      d1Text: `SELECT rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
              invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed
       FROM rfq_vendor_invites
       WHERE invite_message_id IN (SELECT value FROM json_each($1))
       ORDER BY invited_at DESC
       LIMIT 1`,
      d1Params: [JSON.stringify(cleanIds)],
    }
  );
  return result.rows[0] || null;
}

/** Return open RFQ invites for a vendor within the active quotation window. */
async function findOpenVendorInvitesWithinWindowFromDB({ vendorId = null, vendorEmail = null, cutoffIso }) {
  if (!pool.hasStorage() || (!vendorId && !vendorEmail) || !cutoffIso) return [];
  const cleanEmail = vendorEmail ? String(vendorEmail).trim().toLowerCase() : null;
  const cleanVendorId = vendorId ? String(vendorId).trim() : null;
  const result = await pool.query(
    `SELECT i.rfq_id, i.rfq_number, i.vendor_id, i.vendor_email, i.invite_message_id, i.invited_at,
            i.invite_channel, i.invite_origin, i.sender_mailbox, i.reply_to_quote_allowed
     FROM rfq_vendor_invites i
     LEFT JOIN rfqs r ON r.rfq_number = i.rfq_number
     WHERE ((($1::text IS NOT NULL) AND lower(i.vendor_email) = $1)
         OR (($2::text IS NOT NULL) AND i.vendor_id = $2))
       AND i.invited_at >= $3
       AND COALESCE(r.status, r.raw->>'status', '') NOT IN ('Closed', 'Expired', 'PO Generated')
     ORDER BY i.invited_at DESC
     LIMIT 10`,
    [cleanEmail, cleanVendorId, cutoffIso],
    {
      d1: true,
      d1Text: `SELECT i.rfq_id, i.rfq_number, i.vendor_id, i.vendor_email, i.invite_message_id, i.invited_at,
              i.invite_channel, i.invite_origin, i.sender_mailbox, i.reply_to_quote_allowed
       FROM rfq_vendor_invites i
       LEFT JOIN rfqs r ON r.rfq_number = i.rfq_number
       WHERE ((($1 IS NOT NULL) AND i.vendor_email = $1)
           OR (($2 IS NOT NULL) AND i.vendor_id = $2))
         AND i.invited_at >= $3
         AND COALESCE(r.status, json_extract(r.raw, '$.status'), '') NOT IN ('Closed', 'Expired', 'PO Generated')
       ORDER BY i.invited_at DESC
       LIMIT 10`,
    }
  );
  return result.rows || [];
}

/** Return all tracked vendor invitations for an RFQ number. */
async function findRfqVendorInvitesByRfqNumberFromDB(rfqNumber) {
  if (!pool.hasStorage() || !rfqNumber) return [];
  const cleanNumber = String(rfqNumber).trim();
  if (!cleanNumber) return [];
  const result = await pool.query(
    `SELECT rfq_id, rfq_number, vendor_id, vendor_email, invite_message_id, invited_at,
            invite_channel, invite_origin, sender_mailbox, reply_to_quote_allowed
     FROM rfq_vendor_invites
     WHERE rfq_number = $1
     ORDER BY invited_at ASC`,
    [cleanNumber],
    { d1: true }
  );
  return result.rows || [];
}

/**
 * Atomically claim the buyer quotation summary dispatch on an RFQ so concurrent
 * vendor replies and cron runs can never send duplicate buyer emails.
 */
async function claimRfqBuyerQuotesDispatchInDB(rfqNumber, sentAtIso = new Date().toISOString()) {
  if (!pool.hasStorage() || !rfqNumber) return null;
  const cleanNumber = String(rfqNumber).trim();
  const patch = JSON.stringify({ buyerQuotesSentAt: sentAtIso });
  const result = await pool.query(
    `UPDATE rfqs
     SET buyer_quotes_sent_at = $2,
         raw = raw || $3::jsonb,
         updated_at = now()
     WHERE rfq_number = $1
       AND buyer_quotes_sent_at IS NULL
       AND COALESCE(raw->>'buyerQuotesSentAt', '') = ''
     RETURNING raw`,
    [cleanNumber, sentAtIso, patch],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET buyer_quotes_sent_at = $2,
           raw = json_patch(raw, $3),
           updated_at = CURRENT_TIMESTAMP
       WHERE rfq_number = $1
         AND buyer_quotes_sent_at IS NULL
         AND COALESCE(json_extract(raw, '$.buyerQuotesSentAt'), '') = ''
       RETURNING raw`,
    }
  );
  if (result.rows[0]) {
    queryCache.invalidate('rfqs');
    return parseRaw(result.rows[0].raw);
  }
  return null;
}

/**
 * Roll back a claimed buyer quotation dispatch timestamp when mail delivery fails
 * before provider acceptance so the next cron/trigger can retry cleanly.
 */
async function releaseRfqBuyerQuotesDispatchClaimInDB(rfqNumber) {
  if (!pool.hasStorage() || !rfqNumber) return false;
  const cleanNumber = String(rfqNumber).trim();
  const result = await pool.query(
    `UPDATE rfqs
     SET buyer_quotes_sent_at = NULL,
         raw = raw - 'buyerQuotesSentAt',
         updated_at = now()
     WHERE rfq_number = $1
     RETURNING rfq_number`,
    [cleanNumber],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET buyer_quotes_sent_at = NULL,
           raw = json_remove(raw, '$.buyerQuotesSentAt'),
           updated_at = CURRENT_TIMESTAMP
       WHERE rfq_number = $1
       RETURNING rfq_number`,
    }
  );
  queryCache.invalidate('rfqs');
  return Boolean(result.rows && result.rows.length > 0);
}

/**
 * List open V0 RFQs whose 48-hour quotation window has elapsed and whose buyer
 * comparison email has not yet been dispatched.
 *
 * This runs every minute. Its mode, buyer_quotes_sent_at and status conditions are the WHERE
 * clause of the partial index idx_rfqs_v0_quotes_dispatch_pending (migration 0049), so a run
 * reads only open, undispatched V0 RFQs. Keep those three terms identical to the index.
 */
async function listDueV0RfqsForQuotesDispatchFromDB(nowIso = new Date().toISOString(), limit = 25) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 200);
  const result = await pool.query(
    `SELECT raw FROM rfqs
     WHERE lower(COALESCE(sourcing_mode, raw->>'sourcingMode', '')) IN ('mode_0', 'v0', 'version_0')
       AND buyer_quotes_sent_at IS NULL
       AND COALESCE(raw->>'buyerQuotesSentAt', '') = ''
       AND COALESCE(status, raw->>'status', '') NOT IN ('Closed', 'Expired', 'PO Generated')
       AND (
         (quotes_dispatch_due_at IS NOT NULL AND quotes_dispatch_due_at <= $1)
         OR (COALESCE(raw->>'quotesDispatchDueAt', '') <> '' AND raw->>'quotesDispatchDueAt' <= $1)
       )
     ORDER BY created_at ASC
     LIMIT $2`,
    [nowIso, safeLimit],
    {
      d1: true,
      d1Text: `SELECT raw FROM rfqs
       WHERE lower(COALESCE(sourcing_mode, json_extract(raw, '$.sourcingMode'), '')) IN ('mode_0', 'v0', 'version_0')
         AND buyer_quotes_sent_at IS NULL
         AND COALESCE(json_extract(raw, '$.buyerQuotesSentAt'), '') = ''
         AND COALESCE(status, json_extract(raw, '$.status'), '') NOT IN ('Closed', 'Expired', 'PO Generated')
         AND (
           (quotes_dispatch_due_at IS NOT NULL AND quotes_dispatch_due_at <= $1)
           OR (COALESCE(json_extract(raw, '$.quotesDispatchDueAt'), '') <> '' AND json_extract(raw, '$.quotesDispatchDueAt') <= $1)
         )
       ORDER BY created_at ASC
       LIMIT $2`,
    }
  );
  return (result.rows || []).map((row) => parseRaw(row.raw));
}

/**
 * List open Mode 0 RFQs that have at least one submitted quote, bounded to a
 * small batch per cron tick. Uses idx_rfqs_sourcing_mode (sourcing_mode = 'mode_0')
 * to avoid full-table scans on D1.
 */
async function listMode0RfqsWithQuotesFromDB(limit = 10) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
  const result = await pool.query(
    `SELECT raw FROM rfqs
     WHERE sourcing_mode = 'mode_0'
       AND COALESCE(status, raw->>'status', '') NOT IN ('Closed', 'Expired', 'PO Generated')
       AND jsonb_array_length(COALESCE(raw->'quotes', '[]'::jsonb)) > 0
     ORDER BY updated_at DESC
     LIMIT $1`,
    [safeLimit],
    {
      d1: true,
      d1Text: `SELECT raw FROM rfqs
       WHERE sourcing_mode = 'mode_0'
         AND COALESCE(status, json_extract(raw, '$.status'), '') NOT IN ('Closed', 'Expired', 'PO Generated')
         AND json_array_length(COALESCE(json_extract(raw, '$.quotes'), '[]')) > 0
       ORDER BY updated_at DESC
       LIMIT $1`,
    }
  );
  return (result.rows || []).map((row) => parseRaw(row.raw));
}

/**
 * Atomically claim a scheduled Mode 0 quote-summary dispatch for a specific
 * quote snapshot signature so overlapping cron ticks cannot double-send.
 */
async function claimMode0QuoteEmailDispatchInDB(
  rfqNumber,
  { signature, dispatchedAtIso = new Date().toISOString(), dispatchedCount = 0, expectedPreviousSignature = '' } = {}
) {
  if (!pool.hasStorage() || !rfqNumber || !signature) return null;
  const cleanNumber = String(rfqNumber).trim();
  const prevSig = String(expectedPreviousSignature || '');
  const patch = JSON.stringify({
    mode0QuoteDispatchSignature: signature,
    mode0QuoteDispatchedAt: dispatchedAtIso,
    mode0QuoteDispatchedCount: Number(dispatchedCount) || 0,
  });
  const result = await pool.query(
    `UPDATE rfqs
     SET raw = raw || $2::jsonb,
         updated_at = now()
     WHERE rfq_number = $1
       AND sourcing_mode = 'mode_0'
       AND COALESCE(raw->>'mode0QuoteDispatchSignature', '') = $3
       AND COALESCE(raw->>'mode0QuoteDispatchSignature', '') <> $4
     RETURNING raw`,
    [cleanNumber, patch, prevSig, signature],
    {
      d1: true,
      d1Text: `UPDATE rfqs
       SET raw = json_patch(raw, $2),
           updated_at = CURRENT_TIMESTAMP
       WHERE rfq_number = $1
         AND sourcing_mode = 'mode_0'
         AND COALESCE(json_extract(raw, '$.mode0QuoteDispatchSignature'), '') = $3
         AND COALESCE(json_extract(raw, '$.mode0QuoteDispatchSignature'), '') <> $4
       RETURNING raw`,
    }
  );
  if (result.rows && result.rows[0]) {
    queryCache.invalidate('rfqs');
    return parseRaw(result.rows[0].raw);
  }
  return null;
}

/**
 * Restore the previous Mode 0 quote-dispatch metadata when mail delivery fails
 * so the next scheduler tick can retry cleanly.
 */
async function releaseMode0QuoteEmailDispatchClaimInDB(
  rfqNumber,
  { previousSignature = '', previousDispatchedAt = null, previousCount = null } = {}
) {
  if (!pool.hasStorage() || !rfqNumber) return false;
  const cleanNumber = String(rfqNumber).trim();
  const hasPrevious = Boolean(previousSignature);
  const pgSql = hasPrevious
    ? `UPDATE rfqs SET raw = raw || $2::jsonb, updated_at = now() WHERE rfq_number = $1 RETURNING rfq_number`
    : `UPDATE rfqs SET raw = raw - 'mode0QuoteDispatchSignature' - 'mode0QuoteDispatchedAt' - 'mode0QuoteDispatchedCount', updated_at = now() WHERE rfq_number = $1 RETURNING rfq_number`;
  const d1Sql = hasPrevious
    ? `UPDATE rfqs SET raw = json_patch(raw, $2), updated_at = CURRENT_TIMESTAMP WHERE rfq_number = $1 RETURNING rfq_number`
    : `UPDATE rfqs SET raw = json_remove(raw, '$.mode0QuoteDispatchSignature', '$.mode0QuoteDispatchedAt', '$.mode0QuoteDispatchedCount'), updated_at = CURRENT_TIMESTAMP WHERE rfq_number = $1 RETURNING rfq_number`;
  const params = hasPrevious
    ? [
        cleanNumber,
        JSON.stringify({
          mode0QuoteDispatchSignature: previousSignature,
          mode0QuoteDispatchedAt: previousDispatchedAt,
          mode0QuoteDispatchedCount: previousCount,
        }),
      ]
    : [cleanNumber];
  const result = await pool.query(pgSql, params, { d1: true, d1Text: d1Sql });
  queryCache.invalidate('rfqs');
  return Boolean(result.rows && result.rows.length > 0);
}

// ── Evaluations (append-only — no update/delete method exists) ────────────────

async function getEvaluationsFromDB(limit = null) {
  if (!pool.hasStorage()) return [];
  const statement = buildRecentRowsStatement(RECENT_EVALUATIONS_SQL, RECENT_EVALUATIONS_SQL, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: true, ...LIST_READ_CACHE.EVALUATIONS }
  );
  return mapRawRows(result.rows);
}

// Upper bound on rows one vendor lookup may return. Matches the cap the
// evaluation list endpoint applies to its limit parameter.
const VENDOR_EVALUATION_LOOKUP_MAX_ROWS = 500;

// Saved evaluations for one vendor, newest first. Reads the table directly
// through idx_evaluations_vendor_id, so a record older than the in-memory window
// is still found. Deliberately not cached: a cached "no record" answer on one
// worker would let a request go out for a vendor another worker just evaluated.
async function getEvaluationsForVendorFromDB(vendorId, limit = 1) {
  if (!pool.hasStorage()) return [];
  const normalizedVendorId = String(vendorId || '').trim();
  if (!normalizedVendorId) return [];
  const requestedRows = Number.parseInt(limit, 10);
  const rowLimit = Math.min(Math.max(Number.isInteger(requestedRows) ? requestedRows : 1, 1), VENDOR_EVALUATION_LOOKUP_MAX_ROWS);
  const sql = 'SELECT raw FROM evaluations WHERE vendor_id = $1 ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id DESC LIMIT $2';
  const result = await pool.query(sql, [normalizedVendorId, rowLimit], {
    d1: true,
    d1Text: sql,
  });
  return result.rows.map((row) => parseRaw(row.raw));
}

async function upsertEvaluationInDB(evaluation) {
  if (!pool.hasStorage()) return null;
  const { id, vendorId, status } = evaluation;
  // updated_at doesn't drive getEvaluationsFromDB's sort — created_at does,
  // separately defaulted at the schema level — but CURRENT_TIMESTAMP still
  // needs a D1-specific ISO form here: plain CURRENT_TIMESTAMP renders as
  // "YYYY-MM-DD HH:MM:SS" on SQLite, which would sort inconsistently against
  // any ISO-formatted ("...T...Z") timestamp already in the column from
  // migrated data — same trap as authSessionQueries' purge comparison.
  const result = await pool.query(
    `INSERT INTO evaluations (id, vendor_id, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       vendor_id = EXCLUDED.vendor_id,
       status = EXCLUDED.status,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    [id, vendorId || null, status || null, JSON.stringify(evaluation)],
    {
      d1: true,
      d1Text: `INSERT INTO evaluations (id, vendor_id, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       vendor_id = EXCLUDED.vendor_id,
       status = EXCLUDED.status,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    }
  );
  queryCache.invalidate('evaluations');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

// ── Vendor catalogue ────────────────────────────────────────────────────────

async function getVendorCatalogueFromDB(limit = null, { fresh = false } = {}) {
  if (!pool.hasStorage()) return [];
  const statement = buildRecentRowsStatement(RECENT_CATALOGUE_SQL, RECENT_CATALOGUE_SQL, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: !fresh, ...LIST_READ_CACHE.CATALOGUE }
  );
  return mapRawRows(result.rows);
}

async function getVendorCatalogueByVendorFromDB(vendorId, limit = 100) {
  if (!pool.hasStorage() || !vendorId) return [];
  const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0
    ? Math.min(Number(limit), 500)
    : 100;
  const sql = 'SELECT raw FROM vendor_catalogue WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT $2';
  const result = await pool.query(sql, [vendorId, safeLimit], {
    d1: true,
    d1Text: sql,
    useCache: false,
  });
  return result.rows.map((row) => parseRaw(row.raw));
}

async function getCatalogueProductByIdFromDB(id) {
  if (!pool.hasStorage() || !id) return null;
  const sql = 'SELECT raw FROM vendor_catalogue WHERE id = $1 LIMIT 1';
  const result = await pool.query(sql, [id], {
    d1: true,
    d1Text: sql,
    useCache: false,
  });
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function upsertCatalogueProductInDB(product) {
  if (!pool.hasStorage()) return null;
  const { id, vendorId, sku, category } = product;
  const normalizedSku = typeof sku === 'string' ? sku.trim() : sku;
  const normalizedProduct = { ...product, sku: normalizedSku || null };
  const params = [id, vendorId || null, normalizedSku || null, category || null, JSON.stringify(normalizedProduct)];
  // See upsertEvaluationInDB's comment: CURRENT_TIMESTAMP on D1 renders in a
  // format that doesn't sort correctly against the ISO created_at/updated_at
  // already in the column from migrated data, since this table's D1 default
  // needs the same ISO form.
  const pgSql = `INSERT INTO vendor_catalogue (id, vendor_id, sku, category, raw, updated_at)
     SELECT $1, $2, $3, $4, $5, now()
     WHERE $2 IS NULL OR $3 IS NULL OR trim($3) = '' OR NOT EXISTS (
       SELECT 1 FROM vendor_catalogue
       WHERE vendor_id = $2 AND lower(trim(sku)) = lower(trim($3)) AND id <> $1
     )
     ON CONFLICT (id) DO UPDATE SET
       vendor_id = EXCLUDED.vendor_id,
       sku = EXCLUDED.sku,
       category = EXCLUDED.category,
       raw = EXCLUDED.raw,
       updated_at = now()
     RETURNING raw`;
  const d1Sql = `INSERT INTO vendor_catalogue (id, vendor_id, sku, category, raw, updated_at)
     SELECT $1, $2, $3, $4, $5, CURRENT_TIMESTAMP
     WHERE $2 IS NULL OR $3 IS NULL OR trim($3) = '' OR NOT EXISTS (
       SELECT 1 FROM vendor_catalogue
       WHERE vendor_id = $2 AND lower(trim(sku)) = lower(trim($3)) AND id <> $1
     )
     ON CONFLICT (id) DO UPDATE SET
       vendor_id = EXCLUDED.vendor_id,
       sku = EXCLUDED.sku,
       category = EXCLUDED.category,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`;

  let result;
  const d1Binding = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (!d1Binding && vendorId && normalizedSku && pool.pool && typeof pool.pool.connect === 'function') {
    const startedAt = Date.now();
    try {
      result = await pool.withTransaction(async (client) => {
        // Serialize same-vendor SKU writes across PostgreSQL connections. The
        // conditional INSERT below then sees the winner before it commits.
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [String(vendorId)]);
        return client.query(pgSql, params);
      });
    } catch (error) {
      logger.error('Catalogue product write transaction failed', {
        error,
        operation: 'upsert',
        table: 'vendor_catalogue',
        productId: id,
        vendorId,
      }, 'DATABASE_QUERY');
      throw error;
    } finally {
      pool.queryAuditor?.auditQuery(pgSql, params, Date.now() - startedAt, false);
    }
  } else {
    result = await pool.query(pgSql, params, {
      d1: true,
      d1Text: d1Sql,
      useCache: false,
    });
  }

  queryCache.invalidate('catalogue');
  if (!result.rows[0]) {
    const conflict = new Error('A product with this SKU already exists in this vendor catalogue.');
    conflict.statusCode = 409;
    conflict.code = 'CATALOGUE_SKU_CONFLICT';
    logger.warn('Rejected duplicate vendor catalogue SKU', { productId: id, vendorId }, 'DATABASE_INTEGRITY');
    throw conflict;
  }
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function deleteCatalogueProductInDB(id) {
  if (!pool.hasStorage()) return false;
  const result = await pool.query(
    'DELETE FROM vendor_catalogue WHERE id = $1',
    [id],
    { d1: true }
  );
  queryCache.invalidate('catalogue');
  return result.rowCount > 0;
}

// ── Buyer accounts ──────────────────────────────────────────────────────────
// activeBuyerAccount is a pointer into this same collection, not a separate
// record, so it's modelled as an is_active flag rather than its own row —
// getBuyerAccountsFromDB returns both the accounts and which id (if any) is
// flagged active, so storeService can resolve the same object-reference
// invariant it already has in memory.

async function getBuyerAccountsFromDB(limit = null) {
  if (!pool.hasStorage()) return { accounts: [], activeId: null };
  const statement = buildRecentRowsStatement(RECENT_BUYER_ACCOUNTS_SQL, RECENT_BUYER_ACCOUNTS_SQL, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: true, ...LIST_READ_CACHE.BUYER_ACCOUNTS }
  );
  return mapBuyerAccountRows(result.rows);
}

function mapPagedBuyerUserRow(row) {
  const rawAccount = row.raw ? parseRaw(row.raw) : null;
  const email = (rawAccount?.corporateEmail || row.corporate_email || row.user_email || row.user_username || '').trim();
  const phone = (rawAccount?.mobileNumber || rawAccount?.phone || row.user_phone || row.org_phone || '').trim();
  const company = (rawAccount?.organizationName || row.u_org_name || row.o_org_name || email.split('@')[0] || 'Buyer Organization').trim();
  const contact = (rawAccount?.contactPerson || row.full_name || row.first_name || email.split('@')[0] || 'Primary Contact').trim();
  const status = rawAccount?.status || row.b_status || (Number(row.user_is_active) === 1 || row.user_is_active === true ? 'ACTIVE_VERIFIED' : 'INACTIVE');
  const createdAt = rawAccount?.createdAt || row.b_created_at || row.user_created_ts || new Date().toISOString();

  if (rawAccount) {
    const reconciled = reconcileBuyerSubscriptionFields({
      ...rawAccount,
      id: rawAccount.id || row.user_uuid,
      organizationId: rawAccount.organizationId || row.org_uuid || undefined,
      organizationName: company,
      corporateEmail: email,
      contactPerson: contact,
      mobileNumber: phone || rawAccount.mobileNumber || '',
      city: rawAccount.city || row.org_city || '',
      status,
      sourcingMode: rawAccount.sourcingMode || 'mode_0',
      subscriptionPlan: rawAccount.subscriptionPlan || 'free_trial',
      sourceType: rawAccount.sourceType || row.user_source_type || 'WEB_APP',
      createdAt,
    });
    const effectiveMode = resolveBuyerSourcingMode(reconciled, reconciled.sourcingMode);
    if (reconciled.sourcingMode === effectiveMode) {
      return reconciled;
    }
    return {
      ...reconciled,
      rawSourcingMode: reconciled.sourcingMode,
      sourcingMode: effectiveMode,
    };
  }

  return {
    id: row.user_uuid,
    userId: row.user_uuid,
    organizationId: row.org_uuid || undefined,
    organizationName: company,
    corporateEmail: email,
    contactPerson: contact,
    mobileNumber: phone,
    city: row.org_city || '',
    state: row.org_state || '',
    country: row.org_country || 'India',
    status,
    sourcingMode: 'mode_0',
    subscriptionPlan: 'free_trial',
    remainingFreeRFQs: 5,
    totalRFQsCreated: 0,
    totalSpend: '₹0',
    sourceType: row.user_source_type || 'WEB_APP',
    createdAt,
    isActiveAccount: false,
  };
}

function buildBuyerPageFilters(dialect, opts) {
  const isD1 = dialect === 'd1';
  const jsonText = (col, field) => (isD1 ? `json_extract(${col}, '$.${field}')` : `${col}->>'${field}'`);
  const companyExpr = `lower(coalesce(${jsonText('b.raw', 'organizationName')}, nullif(trim(u.organization_name), ''), o.organization_name, ''))`;
  const contactExpr = `lower(coalesce(${jsonText('b.raw', 'contactPerson')}, nullif(trim(u.full_name), ''), u.first_name, ''))`;
  const emailExpr = `lower(coalesce(b.corporate_email, u.email, u.username, ''))`;
  const phoneExpr = `lower(coalesce(${jsonText('b.raw', 'mobileNumber')}, ${jsonText('b.raw', 'phone')}, u.phone, o.organization_phonenumber, ''))`;
  const cityExpr = `lower(coalesce(${jsonText('b.raw', 'city')}, o.city, ''))`;
  const plantExpr = `lower(coalesce(${jsonText('b.raw', 'primaryPlantLocation')}, ''))`;
  const modeExpr = buildEffectiveBuyerModeSql(dialect, 'b');
  const planExpr = `lower(coalesce(nullif(${jsonText('b.raw', 'subscriptionPlan')}, ''), 'free_trial'))`;
  const sourceExpr = `lower(coalesce(${jsonText('b.raw', 'sourceType')}, ${jsonText('b.raw', 'accountSource')}, u.source_type, ''))`;
  const activeExpr = isD1 ? 'COALESCE(u.is_active, 1) = 1' : 'COALESCE(u.is_active, true) = true';
  const statusUpperExpr = `upper(coalesce(nullif(trim(b.status), ''), nullif(trim(${jsonText('b.raw', 'status')}), ''), CASE WHEN ${activeExpr} THEN 'ACTIVE_VERIFIED' ELSE 'INACTIVE' END))`;
  const verUpperExpr = `upper(coalesce(nullif(trim(${jsonText('b.raw', 'verificationStatus')}), ''), ''))`;

  const clauses = [`lower(r.role_name) IN (${identityQueries.BUYER_ROLE_SQL_LIST})`];
  const params = [];
  const bindParam = (value) => {
    params.push(value);
    return `$${params.length}`;
  };

  const q = String(opts.search || '').trim().toLowerCase();
  if (q) {
    const escapedQuery = identityQueries.escapeSqlLikePattern(q);
    const pLike = bindParam(`%${escapedQuery}%`);
    const searchBranches = [
      `${companyExpr} LIKE ${pLike} ESCAPE '!'`,
      `${contactExpr} LIKE ${pLike} ESCAPE '!'`,
      `${emailExpr} LIKE ${pLike} ESCAPE '!'`,
      `${phoneExpr} LIKE ${pLike} ESCAPE '!'`,
      `${cityExpr} LIKE ${pLike} ESCAPE '!'`,
      `${plantExpr} LIKE ${pLike} ESCAPE '!'`,
    ];
    const digitsOnly = q.replace(/\D/g, '');
    if (digitsOnly.length >= 4) {
      const escapedDigits = identityQueries.escapeSqlLikePattern(digitsOnly);
      const pDigits = bindParam(`%${escapedDigits}%`);
      const strippedUserPhoneExpr =
        "replace(replace(replace(replace(replace(coalesce(u.phone, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')";
      const strippedMobileExpr = isD1
        ? "replace(replace(replace(replace(replace(coalesce(json_extract(b.raw, '$.mobileNumber'), ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')"
        : "replace(replace(replace(replace(replace(coalesce(b.raw->>'mobileNumber', ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')";
      searchBranches.push(`${strippedUserPhoneExpr} LIKE ${pDigits} ESCAPE '!'`);
      searchBranches.push(`${strippedMobileExpr} LIKE ${pDigits} ESCAPE '!'`);
    }
    clauses.push(`(${searchBranches.join(' OR ')})`);
  }

  if (opts.mode && opts.mode !== 'all') {
    const pMode = bindParam(String(opts.mode).trim().toLowerCase());
    clauses.push(`${modeExpr} = ${pMode}`);
  }

  if (opts.status && opts.status !== 'all') {
    const pendingCond = `(${statusUpperExpr} LIKE '%PENDING%' OR ${statusUpperExpr} LIKE '%AWAITING%' OR ${statusUpperExpr} = 'NEW' OR ${verUpperExpr} LIKE '%PENDING%' OR ${verUpperExpr} LIKE '%AWAITING%')`;
    if (opts.status === 'PENDING_VERIFICATION') {
      clauses.push(pendingCond);
    } else if (opts.status === 'ACTIVE_VERIFIED') {
      clauses.push(`(NOT ${pendingCond} AND (${statusUpperExpr} IN ('ACTIVE_VERIFIED', 'ACTIVE', 'VERIFIED') OR ${verUpperExpr} IN ('VERIFIED', 'ACTIVE')))`);
    } else {
      const pStatus = bindParam(String(opts.status).toUpperCase());
      clauses.push(`${statusUpperExpr} = ${pStatus}`);
    }
  }

  if (opts.plan && opts.plan !== 'all') {
    if (opts.plan === 'paid') {
      clauses.push(`${planExpr} NOT IN ('free_trial', 'free_tier', 'free', 'none', '')`);
    } else {
      const pPlan = bindParam(String(opts.plan).toLowerCase());
      clauses.push(`${planExpr} = ${pPlan}`);
    }
  }

  if (opts.source && opts.source !== 'all') {
    const s = String(opts.source).toLowerCase();
    if (s === 'web app') {
      clauses.push(`(${sourceExpr} = '' OR ${sourceExpr} LIKE '%web%' OR ${sourceExpr} = 'public_system')`);
    } else if (s === 'whatsapp' || s === 'email') {
      const pSrc = bindParam(`%${identityQueries.escapeSqlLikePattern(s)}%`);
      clauses.push(`${sourceExpr} LIKE ${pSrc} ESCAPE '!'`);
    } else {
      const pSrc = bindParam(s);
      clauses.push(`${sourceExpr} = ${pSrc}`);
    }
  }

  const sortExprMap = {
    organizationName: companyExpr,
    contactPerson: contactExpr,
    corporateEmail: emailExpr,
    mobileNumber: phoneExpr,
    city: cityExpr,
    sourcingMode: modeExpr,
    subscriptionPlan: planExpr,
    totalRFQsCreated: isD1
      ? `CAST(coalesce(${jsonText('b.raw', 'totalRFQsCreated')}, 0) AS INTEGER)`
      : `coalesce((${jsonText('b.raw', 'totalRFQsCreated')})::int, 0)`,
    remainingFreeRFQs: isD1
      ? `CAST(coalesce(${jsonText('b.raw', 'remainingFreeRFQs')}, 5) AS INTEGER)`
      : `coalesce((${jsonText('b.raw', 'remainingFreeRFQs')})::int, 5)`,
    status: statusUpperExpr,
    sourceType: sourceExpr,
    createdAt: 'coalesce(b.created_at, u.created_ts)',
  };

  return {
    whereSql: clauses.join(' AND '),
    params,
    sortExpr: opts.sortBy && sortExprMap[opts.sortBy] ? sortExprMap[opts.sortBy] : 'coalesce(b.created_at, u.created_ts)',
    sortDir: opts.sortOrder === 'asc' ? 'ASC' : 'DESC',
  };
}

async function getBuyerAccountsPageFromDB({
  search = '',
  mode = 'all',
  status = 'all',
  plan = 'all',
  source = 'all',
  sortBy = 'createdAt',
  sortOrder = 'desc',
  limit = 25,
  offset = 0,
} = {}) {
  if (!pool.hasStorage()) return { accounts: [], totalCount: 0 };

  const numericLimit = Number(limit);
  const safeLimit = Number.isInteger(numericLimit) && numericLimit > 0 ? Math.min(numericLimit, 200) : 25;
  const safeOffset = Math.max(Number(offset) || 0, 0);

  const opts = { search, mode, status, plan, source, sortBy, sortOrder };
  const pgSpec = buildBuyerPageFilters('pg', opts);
  const d1Spec = buildBuyerPageFilters('d1', opts);
  const limitIdx = pgSpec.params.length + 1;
  const offsetIdx = pgSpec.params.length + 2;
  const queryParams = [...pgSpec.params, safeLimit, safeOffset];

  const baseSelect = `
    SELECT u.uuid AS user_uuid,
           u.org_uuid,
           u.username AS user_username,
           u.email AS user_email,
           u.full_name,
           u.first_name,
           u.phone AS user_phone,
           u.organization_name AS u_org_name,
           u.source_type AS user_source_type,
           u.created_ts AS user_created_ts,
           u.is_active AS user_is_active,
           o.organization_name AS o_org_name,
           o.organization_phonenumber AS org_phone,
           o.city AS org_city,
           o.state AS org_state,
           o.country AS org_country,
           b.corporate_email,
           b.status AS b_status,
           b.created_at AS b_created_at,
           b.raw,
           COUNT(*) OVER() AS total_count
      FROM "user" u
      JOIN role r ON r.uuid = u.role_uuid
      LEFT JOIN organization o ON o.uuid = u.org_uuid
      LEFT JOIN buyer_accounts b ON b.id = u.uuid
  `;

  const pgSql = `${baseSelect}
      WHERE ${pgSpec.whereSql}
      ORDER BY ${pgSpec.sortExpr} ${pgSpec.sortDir}, u.uuid ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const d1Sql = `${baseSelect}
      WHERE ${d1Spec.whereSql}
      ORDER BY ${d1Spec.sortExpr} ${d1Spec.sortDir}, u.uuid ASC
      LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const result = await pool.query(pgSql, queryParams, {
    d1: true,
    d1Text: d1Sql,
    useCache: !String(search || '').trim(),
    ...LIST_READ_CACHE.BUYER_ACCOUNTS,
  });

  const rows = result?.rows || [];
  const hasWindowTotal =
    rows.length > 0 && rows[0].total_count !== undefined && rows[0].total_count !== null;
  let totalCount = hasWindowTotal ? Number(rows[0].total_count) : rows.length;
  if ((!hasWindowTotal && rows.length > 0) || (rows.length === 0 && safeOffset > 0)) {
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count FROM "user" u JOIN role r ON r.uuid = u.role_uuid LEFT JOIN organization o ON o.uuid = u.org_uuid LEFT JOIN buyer_accounts b ON b.id = u.uuid WHERE ${pgSpec.whereSql}`,
      pgSpec.params,
      {
        d1: true,
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total_count FROM "user" u JOIN role r ON r.uuid = u.role_uuid LEFT JOIN organization o ON o.uuid = u.org_uuid LEFT JOIN buyer_accounts b ON b.id = u.uuid WHERE ${d1Spec.whereSql}`,
      }
    );
    totalCount = Number(countRes?.rows?.[0]?.total_count) || 0;
  }

  return {
    accounts: rows.map(mapPagedBuyerUserRow),
    totalCount,
    limit: safeLimit,
    offset: safeOffset,
  };
}

// Reads straight from Postgres rather than an in-memory cache, so a plan/role
// change made by any other process (a script, another instance) is visible on
// the very next request instead of requiring this process to restart.
async function getBuyerAccountByEmailFromDB(email, { fresh = false } = {}) {
  if (!pool.hasStorage() || !email) return null;
  const result = await pool.query(
    'SELECT raw FROM buyer_accounts WHERE lower(corporate_email) = lower($1) ORDER BY is_active DESC, updated_at DESC, created_at DESC LIMIT 1',
    [email],
    { d1: true, useCache: !fresh, tag: 'buyer_accounts', ttlMs: 60000 }
  );
  return result.rows[0] ? reconcileBuyerSubscriptionFields(parseRaw(result.rows[0].raw)) : null;
}

/**
 * Every buyer_accounts row sharing a corporate_email, not just the one
 * getBuyerAccountByEmailFromDB would pick. A buyer can end up with more than
 * one row under the same email (a re-registration, an org re-provisioning,
 * or any other path that inserts rather than reuses), and `is_active` is a
 * single global pointer — switching it to a newer row does not retro-tag the
 * vendors a buyer already imported while an older row was active. Ownership
 * checks that resolve to "the current active row only" would then 403 a
 * buyer on their own historical vendors the moment the active row changes.
 * Callers that need to recognize a vendor as theirs across that switch use
 * every id/email in this list, not just the single active one.
 */
async function getBuyerAccountsByEmailFromDB(email, { fresh = false } = {}) {
  if (!pool.hasStorage() || !email) return [];
  const result = await pool.query(
    'SELECT raw FROM buyer_accounts WHERE lower(corporate_email) = lower($1) ORDER BY is_active DESC, updated_at DESC, created_at DESC',
    [email],
    { d1: true, useCache: !fresh, tag: 'buyer_accounts', ttlMs: 60000 }
  );
  return result.rows.map((row) => parseRaw(row.raw)).filter(Boolean);
}

async function getBuyerAccountByIdFromDB(id, { fresh = false } = {}) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query(
    'SELECT raw FROM buyer_accounts WHERE id = $1 LIMIT 1',
    [id],
    { d1: true, useCache: !fresh, tag: 'buyer_accounts', ttlMs: 60000 }
  );
  return result.rows[0] ? reconcileBuyerSubscriptionFields(parseRaw(result.rows[0].raw)) : null;
}

async function getBuyerAccountsByIdsFromDB(ids, { fresh = false } = {}) {
  if (!pool.hasStorage() || !Array.isArray(ids) || ids.length === 0) return [];
  const uniqueIds = Array.from(new Set(ids.map((v) => String(v || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const CHUNK_SIZE = 100;
  const accounts = [];
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const placeholders = chunk.map((_, idx) => `$${idx + 1}`).join(', ');
    const result = await pool.query(
      `SELECT raw FROM buyer_accounts WHERE id IN (${placeholders})`,
      chunk,
      { d1: true, useCache: !fresh, tag: 'buyer_accounts', ttlMs: 60000 }
    );
    for (const row of result.rows || []) {
      const parsed = parseRaw(row.raw);
      if (parsed) accounts.push(reconcileBuyerSubscriptionFields(parsed));
    }
  }
  return accounts;
}

async function getBuyerAccountSnapshotByIdFromDB(id) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query('SELECT id, raw FROM buyer_accounts WHERE id = $1 LIMIT 1', [id], { d1: true });
  const row = result.rows[0];
  if (!row) return null;
  const raw = typeof row.raw === 'string' ? row.raw : JSON.stringify(row.raw);
  return { id: row.id, account: parseRaw(raw), raw };
}

async function getBuyerAccountSnapshotByEmailFromDB(email) {
  if (!pool.hasStorage() || !email) return null;
  const result = await pool.query(
    'SELECT id, raw FROM buyer_accounts WHERE lower(corporate_email) = lower($1) ORDER BY is_active DESC, updated_at DESC, created_at DESC LIMIT 1',
    [email],
    { d1: true }
  );
  const row = result.rows[0];
  if (!row) return null;
  const raw = typeof row.raw === 'string' ? row.raw : JSON.stringify(row.raw);
  return { id: row.id, account: parseRaw(raw), raw };
}

async function updateBuyerAccountIfUnchangedInDB(snapshot, account) {
  if (!pool.hasStorage() || !snapshot?.id || !snapshot.raw) return null;
  const { id, corporateEmail, status } = account;
  const expectedRaw = typeof snapshot.raw === 'string' ? snapshot.raw : JSON.stringify(snapshot.raw);
  const result = await pool.query(
    `UPDATE buyer_accounts
     SET corporate_email = $2, status = $3, raw = $4, updated_at = now()
     WHERE id = $1 AND raw = $5::jsonb
     RETURNING raw`,
    [id, corporateEmail || null, status || null, JSON.stringify(account), expectedRaw],
    {
      d1: true,
      d1Text: `UPDATE buyer_accounts
       SET corporate_email = $2, status = $3, raw = $4, updated_at = CURRENT_TIMESTAMP
       WHERE id = $1 AND raw = $5
       RETURNING raw`,
    }
  );
  if (!result.rows[0]) return null;
  queryCache.invalidate('buyer_accounts');
  return parseRaw(result.rows[0].raw);
}

async function upsertBuyerAccountInDB(account) {
  if (!pool.hasStorage()) return null;
  const { id, corporateEmail, status } = account;
  // is_active is deliberately not touched here — this saves the account's own
  // data, not which account is active. setActiveBuyerAccountInDB owns that flag.
  // See upsertEvaluationInDB's comment for why the D1 path needs its own
  // ISO-formatted timestamp rather than plain CURRENT_TIMESTAMP.
  const result = await pool.query(
    `INSERT INTO buyer_accounts (id, corporate_email, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (id) DO UPDATE SET
       corporate_email = EXCLUDED.corporate_email,
       status = EXCLUDED.status,
       raw = EXCLUDED.raw,
       updated_at = now()
     RETURNING raw`,
    [id, corporateEmail || null, status || null, JSON.stringify(account)],
    {
      d1: true,
      d1Text: `INSERT INTO buyer_accounts (id, corporate_email, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       corporate_email = EXCLUDED.corporate_email,
       status = EXCLUDED.status,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    }
  );
  queryCache.invalidate('buyer_accounts');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function deleteBuyerAccountInDB(id) {
  if (!pool.hasStorage()) return false;
  const result = await pool.query(
    'DELETE FROM buyer_accounts WHERE id = $1',
    [id],
    { d1: true }
  );
  queryCache.invalidate('buyer_accounts');
  return result.rowCount > 0;
}

// Exactly one row (or none) carries is_active=true at a time. Passing an id
// that doesn't exist in the table just clears every row's flag, matching
// alignActiveBuyerAccount's in-memory "not found" behaviour of leaving the
// pointer unchanged from the caller's perspective (no row matches either way).
async function setActiveBuyerAccountInDB(id) {
  if (!pool.hasStorage()) return;
  // Filter to only currently-active rows and the target id so at most 2 rows are written
  // instead of rewriting every buyer_accounts row and all its indexes.
  await pool.query(
    'UPDATE buyer_accounts SET is_active = (id = $1) WHERE is_active = TRUE OR id = $1',
    [id],
    {
      d1: true,
      d1Text: 'UPDATE buyer_accounts SET is_active = (id = $1) WHERE is_active = 1 OR id = $1',
    }
  );
  queryCache.invalidate('buyer_accounts');
}

async function setActiveBuyerAccountDurablyInDB(id) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query(
    `UPDATE buyer_accounts
     SET is_active = (id = $1)
     WHERE (is_active = TRUE OR id = $1)
       AND EXISTS (SELECT 1 FROM buyer_accounts WHERE id = $1)
     RETURNING id, raw`,
    [id],
    {
      d1: true,
      d1Text: `UPDATE buyer_accounts
       SET is_active = (id = $1)
       WHERE (is_active = 1 OR id = $1)
         AND EXISTS (SELECT 1 FROM buyer_accounts WHERE id = $1)
       RETURNING id, raw`,
    }
  );
  queryCache.invalidate('buyer_accounts');
  const activeRow = (result.rows || []).find((row) => row.id === id);
  return activeRow ? parseRaw(activeRow.raw) : null;
}

async function deleteBuyerAccountAndPromoteActiveInDB(id) {
  if (!pool.hasStorage() || !id) return { deleted: false, activeAccount: null };

  const binding = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  let result;
  if (binding) {
    const batchResults = await d1Bridge.batchD1(binding, [
      { text: 'DELETE FROM buyer_accounts WHERE id = $1 RETURNING id', params: [id] },
      {
        text: `UPDATE buyer_accounts
               SET is_active = COALESCE(id = (
                 SELECT id FROM buyer_accounts
                 ORDER BY is_active DESC, created_at DESC, id ASC
                 LIMIT 1
               ), 0)
               WHERE is_active = 1 OR id = (
                 SELECT id FROM buyer_accounts
                 ORDER BY is_active DESC, created_at DESC, id ASC
                 LIMIT 1
               )`,
        params: [],
      },
      { text: 'SELECT raw FROM buyer_accounts WHERE is_active = true ORDER BY created_at DESC, id ASC LIMIT 1', params: [] },
    ]);
    result = {
      deleted: Boolean(batchResults[0]?.rows?.length),
      activeAccount: batchResults[2]?.rows?.[0] ? parseRaw(batchResults[2].rows[0].raw) : null,
    };
  } else {
    result = await pool.withTransaction(async (client) => {
      const deleted = await client.query(
        'DELETE FROM buyer_accounts WHERE id = $1 RETURNING id',
        [id]
      );
      if (!deleted.rows?.length) return { deleted: false, activeAccount: null };

      await client.query(
        `UPDATE buyer_accounts
         SET is_active = COALESCE(id = (
           SELECT id FROM buyer_accounts
           ORDER BY is_active DESC, created_at DESC, id ASC
           LIMIT 1
         ), false)
         WHERE is_active = TRUE OR id = (
           SELECT id FROM buyer_accounts
           ORDER BY is_active DESC, created_at DESC, id ASC
           LIMIT 1
         )`
      );
      const active = await client.query(
        'SELECT raw FROM buyer_accounts WHERE is_active = true ORDER BY created_at DESC, id ASC LIMIT 1'
      );
      return {
        deleted: true,
        activeAccount: active.rows?.[0] ? parseRaw(active.rows[0].raw) : null,
      };
    });
  }

  queryCache.invalidate('buyer_accounts');
  return result;
}

// ── AI feed (100-item cap, trimmed here so triggerBatchChaser's bulk-insert
// path — which bypasses addAIFeedItem's in-memory pop() — gets the same
// trim without needing its own bookkeeping of which item to evict) ──────────

async function getAIFeedFromDB(limit = null) {
  if (!pool.hasStorage()) return [];
  const statement = buildRecentRowsStatement(RECENT_AI_FEED_SQL, RECENT_AI_FEED_D1_SQL, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: true, ...LIST_READ_CACHE.AI_FEED }
  );
  return mapRawRows(result.rows);
}

async function upsertAIFeedItemInDB(item) {
  if (!pool.hasStorage()) return null;
  const { id } = item;
  const result = await pool.query(
    `INSERT INTO ai_feed (id, raw) VALUES ($1, $2)
     ON CONFLICT (id) DO UPDATE SET raw = EXCLUDED.raw
     RETURNING raw`,
    [id, JSON.stringify(item)],
    { d1: true }
  );
  const persistedItem = result.rows[0] ? parseRaw(result.rows[0].raw) : null;
  if (!persistedItem) return null;

  try {
    await pool.query(
      `DELETE FROM ai_feed WHERE sequence < (SELECT MIN(sequence) FROM (SELECT sequence FROM ai_feed ORDER BY sequence DESC LIMIT 100) AS recent_ai_feed)`,
      [],
      {
        d1: true,
        d1Text: `DELETE FROM ai_feed WHERE rowid < (SELECT MIN(rowid) FROM (SELECT rowid FROM ai_feed ORDER BY rowid DESC LIMIT 100))`,
      }
    );
  } catch (error) {
    logger.warn('AI feed item was saved, but retention cleanup failed', { itemId: id, error }, 'DATABASE_MAINTENANCE');
  }
  queryCache.invalidate('ai_feed');
  return persistedItem;
}

// ── Audit logs (Persisted immutable SHA-256 chain) ────────────────────────────

async function getAuditLogsFromDB(limit = 100, options = {}) {
  return auditLogQueries.listAuditLogsInDB({ limit, ...options });
}

async function upsertAuditLogInDB(entry) {
  return auditLogQueries.appendAuditLogInDB(entry);
}

// ── Notifications ────────────────────────────────────────────────────────────

function parseNotificationRow(row) {
  const parsed = parseRaw(row.raw);
  if (row.is_read === undefined || row.is_read === null) {
    return parsed;
  }
  return {
    ...parsed,
    read: Boolean(row.is_read),
  };
}

async function getNotificationsFromDB(recipientId = null, limit = null) {
  if (!pool.hasStorage()) return [];
  const statement = buildNotificationsStatement(recipientId, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: true, ...LIST_READ_CACHE.NOTIFICATIONS }
  );
  return result.rows.map(parseNotificationRow);
}

/** The newest notifications, optionally for one recipient id. Shared by getNotificationsFromDB and the hydration batch. */
function buildNotificationsStatement(recipientId, limit) {
  const conditions = [];
  const params = [];
  if (recipientId) {
    params.push(String(recipientId));
    conditions.push(`recipient_id = $${params.length}`);
  }
  const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  let limitClause = 'LIMIT 1000';
  if (hasLimit) {
    params.push(Math.min(Number(limit), 1000));
    limitClause = `LIMIT $${params.length}`;
  }
  const sql = `SELECT is_read, raw FROM notifications ${where} ORDER BY sequence DESC ${limitClause}`.trim();
  const d1Sql = `SELECT is_read, raw FROM notifications ${where} ORDER BY rowid DESC ${limitClause}`.trim();
  return { text: sql, d1Text: d1Sql, params, d1BoundParams: params };
}

/**
 * Indexed per-recipient notification feed and unread count without loading global tables.
 *
 * One statement returns both. Every open buyer and vendor tab polls this, so reading the
 * count in a second statement doubled the inbox's D1 queries. The count is an uncorrelated
 * scalar subquery, which SQLite and PostgreSQL evaluate once per statement, and each result
 * row carries it. A recipient with no notifications gets no rows and has no unread ones.
 */
async function getNotificationsForRecipientFromDB(recipientType, recipientId, limit = 50) {
  if (!pool.hasStorage() || !recipientType || !recipientId) return { data: [], unreadCount: 0 };
  const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const result = await pool.query(
    `SELECT is_read, raw,
       (SELECT COUNT(*)::int FROM notifications
         WHERE recipient_type = $1 AND recipient_id = $2 AND is_read = false) AS unread_count
     FROM notifications
     WHERE recipient_type = $1 AND recipient_id = $2
     ORDER BY sequence DESC
     LIMIT $3`,
    [recipientType, recipientId, safeLimit],
    {
      d1: true,
      d1Text: `SELECT is_read, raw,
         (SELECT CAST(COUNT(*) AS INTEGER) FROM notifications
           WHERE recipient_type = $1 AND recipient_id = $2 AND is_read = 0) AS unread_count
       FROM notifications
       WHERE recipient_type = $1 AND recipient_id = $2
       ORDER BY rowid DESC
       LIMIT $3`,
      useCache: false,
    }
  );
  const rows = Array.isArray(result.rows) ? result.rows : [];
  return {
    data: rows.map(parseNotificationRow),
    unreadCount: Number(rows[0]?.unread_count) || 0,
  };
}

async function insertNotificationInDB(notification) {
  if (!pool.hasStorage()) return null;
  const { id, recipientType, recipientId, kind, rfqId, read } = notification;
  const result = await pool.query(
    `INSERT INTO notifications (id, recipient_type, recipient_id, kind, rfq_id, is_read, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET
       is_read = notifications.is_read,
       raw = jsonb_set(EXCLUDED.raw, '{read}', to_jsonb(notifications.is_read), true)
     RETURNING raw`,
    [id, recipientType, recipientId, kind, rfqId || null, !!read, JSON.stringify(notification)],
    {
      d1: true,
      d1Text: `INSERT INTO notifications (id, recipient_type, recipient_id, kind, rfq_id, is_read, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO UPDATE SET
       is_read = notifications.is_read,
       raw = json_set(EXCLUDED.raw, '$.read', json(CASE WHEN notifications.is_read != 0 THEN 'true' ELSE 'false' END))
     RETURNING raw`,
    }
  );
  queryCache.invalidate('notifications');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

// One multi-row INSERT for the whole fan-out of a single RFQ to every matched
// vendor, rather than a write per vendor.
async function bulkInsertNotificationsInDB(notifications) {
  if (!pool.hasStorage() || !Array.isArray(notifications) || notifications.length === 0) return [];
  const makeInsertStatement = (batch) => {
    const values = [];
    const placeholders = batch.map((notification, index) => {
      const base = index * 7;
      values.push(
        notification.id,
        notification.recipientType,
        notification.recipientId,
        notification.kind,
        notification.rfqId || null,
        !!notification.read,
        JSON.stringify(notification)
      );
      return `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6}, $${base + 7})`;
    });
    return {
      text: `INSERT INTO notifications (id, recipient_type, recipient_id, kind, rfq_id, is_read, raw)
     VALUES ${placeholders.join(', ')}
     ON CONFLICT (id) DO NOTHING
     RETURNING id`,
      params: values,
    };
  };

  const d1Binding = d1Bridge.getD1Binding();
  if (d1Binding) {
    // Pack up to D1_NOTIFICATION_INSERT_BATCH_SIZE rows per INSERT (14 * 7 = 98 <= 100 D1 params)
    // and send up to D1_BULK_BATCH_MAX_STATEMENTS per db.batch() round trip.
    const statements = [];
    for (let index = 0; index < notifications.length; index += D1_NOTIFICATION_INSERT_BATCH_SIZE) {
      statements.push(makeInsertStatement(notifications.slice(index, index + D1_NOTIFICATION_INSERT_BATCH_SIZE)));
    }
    const insertedIds = [];
    for (let index = 0; index < statements.length; index += D1_BULK_BATCH_MAX_STATEMENTS) {
      const results = await d1Bridge.batchD1(d1Binding, statements.slice(index, index + D1_BULK_BATCH_MAX_STATEMENTS));
      for (const result of results) {
        insertedIds.push(...(result.rows || []).map((row) => row.id));
      }
    }
    queryCache.invalidate('notifications');
    return insertedIds;
  }

  const d1HttpClient = d1Bridge.getD1HttpClient();
  if (d1HttpClient) {
    const insertedIds = [];
    for (let index = 0; index < notifications.length; index += D1_NOTIFICATION_INSERT_BATCH_SIZE) {
      const statement = makeInsertStatement(notifications.slice(index, index + D1_NOTIFICATION_INSERT_BATCH_SIZE));
      const result = await pool.query(statement.text, statement.params, { d1: true });
      insertedIds.push(...result.rows.map((row) => row.id));
    }
    queryCache.invalidate('notifications');
    return insertedIds;
  }

  const statement = makeInsertStatement(notifications);
  const result = await pool.query(statement.text, statement.params);
  queryCache.invalidate('notifications');
  return result.rows.map((row) => row.id);
}

async function markNotificationReadInDB(id, recipientType, recipientId) {
  if (!pool.hasStorage() || !recipientType || !recipientId) return false;
  // jsonb_set has no shared Postgres/SQLite spelling (SQLite's equivalent is
  // json_set, and 'true'::jsonb is Postgres-only cast syntax), so this needs
  // a real second SQL string for the D1 path rather than a placeholder swap.
  const result = await pool.query(
    `UPDATE notifications
       SET is_read = true, raw = jsonb_set(raw, '{read}', 'true'::jsonb)
     WHERE id = $1 AND recipient_type = $2 AND recipient_id = $3
     RETURNING id`,
    [id, recipientType, recipientId],
    {
      d1: true,
      d1Text: `UPDATE notifications
       SET is_read = 1, raw = json_set(raw, '$.read', json('true'))
     WHERE id = $1 AND recipient_type = $2 AND recipient_id = $3
     RETURNING id`,
    }
  );
  queryCache.invalidate('notifications');
  return result.rowCount > 0 || (Array.isArray(result.rows) && result.rows.length > 0);
}

async function markAllNotificationsReadInDB(recipientType, recipientId) {
  if (!pool.hasStorage()) return 0;
  const result = await pool.query(
    `UPDATE notifications
       SET is_read = true, raw = jsonb_set(raw, '{read}', 'true'::jsonb)
     WHERE recipient_type = $1 AND recipient_id = $2 AND is_read = false`,
    [recipientType, recipientId],
    {
      d1: true,
      d1Text: `UPDATE notifications
       SET is_read = 1, raw = json_set(raw, '$.read', json('true'))
     WHERE recipient_type = $1 AND recipient_id = $2 AND is_read = 0`,
    }
  );
  queryCache.invalidate('notifications');
  return Number(result.rowCount) || 0;
}

// ── Zoho OAuth token (single-row cache) ────────────────────────────────────────

async function getZohoOAuthTokenFromDB() {
  if (!pool.hasStorage()) return null;
  // Bypass cache and stale-cache fallback so D1 hiccups never return an expired token.
  const result = await pool.query(
    "SELECT access_token, expiry_time FROM zoho_oauth_token WHERE id = 'default'",
    [],
    { d1: true, useCache: false, tag: 'zoho_token' }
  );
  return result.rows[0] || null;
}

async function upsertZohoOAuthTokenInDB({ accessToken, expiryTime }) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `INSERT INTO zoho_oauth_token (id, access_token, expiry_time, last_updated)
     VALUES ('default', $1, $2, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       access_token = EXCLUDED.access_token,
       expiry_time = EXCLUDED.expiry_time,
       last_updated = CURRENT_TIMESTAMP
     RETURNING access_token, expiry_time`,
    [accessToken || null, expiryTime || null],
    { d1: true }
  );
  queryCache.invalidate('zoho_token');
  return result.rows[0] || null;
}

// ── Zoho payment links ──────────────────────────────────────────────────────────

/**
 * Postgres's jsonb columns are parsed into objects by the pg driver already;
 * D1 has no JSON column type, so `raw` is stored/read there as plain TEXT and
 * comes back as a string. Parsing only when it's a string keeps this one
 * function correct against either backend without the callers needing to
 * know which one actually served the row.
 */
function parseRaw(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function mapRawRows(rows) {
  return rows.map((row) => parseRaw(row.raw));
}

/**
 * The newest rows of one table, capped at 1,000. `selectSql` / `d1SelectSql` are the statement
 * up to and including ORDER BY. Shared by the single-collection reads and the hydration batch, so
 * the two send the same SQL.
 */
function buildRecentRowsStatement(selectSql, d1SelectSql, limit) {
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const limitClause = hasLimit ? 'LIMIT $1' : 'LIMIT 1000';
  const params = hasLimit ? [Math.min(Number(limit), 1000)] : [];
  return {
    text: `${selectSql} ${limitClause}`,
    d1Text: `${d1SelectSql} ${limitClause}`,
    params,
    d1BoundParams: params,
  };
}

const RECENT_EVALUATIONS_SQL = 'SELECT raw FROM evaluations ORDER BY COALESCE(updated_at, created_at) DESC, created_at DESC, id DESC';
const RECENT_CATALOGUE_SQL = 'SELECT raw FROM vendor_catalogue ORDER BY created_at DESC';
const RECENT_PAYMENT_LINKS_SQL = 'SELECT raw FROM payment_links ORDER BY created_at DESC';
const RECENT_BUYER_ACCOUNTS_SQL = `SELECT b.id, b.is_active, b.raw
  FROM buyer_accounts b
  WHERE NOT EXISTS (
    SELECT 1 FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    WHERE u.uuid = b.id
      AND lower(r.role_name) IN ('vendor', 'vendorpartner', 'partialvendor', 'registration')
  )
  ORDER BY b.created_at DESC`;
const RECENT_AI_FEED_SQL = 'SELECT raw FROM ai_feed ORDER BY sequence DESC';
const RECENT_AI_FEED_D1_SQL = 'SELECT raw FROM ai_feed ORDER BY rowid DESC';

function mapBuyerAccountRows(rows) {
  const seenComposite = new Map();
  const entries = [];
  for (const row of rows) {
    const parsed = parseRaw(row.raw);
    if (!parsed) continue;
    const account = reconcileBuyerSubscriptionFields(parsed);
    const normEmail = identityQueries.normalizeEmail(account.corporateEmail || account.email);
    const normPhone10 = identityQueries.canonicalPhoneDigits10(
      account.mobileNumber || account.phone || account.mobile
    );
    const entry = { account, isActive: Boolean(row.is_active), id: row.id };
    if (normEmail && normPhone10) {
      const key = `${normEmail}::${normPhone10}`;
      const existingIdx = seenComposite.get(key);
      if (existingIdx !== undefined) {
        const existing = entries[existingIdx];
        const existingInactive = String(existing.account?.status || '').toUpperCase() === 'INACTIVE';
        const candidateInactive = String(account.status || '').toUpperCase() === 'INACTIVE';
        if ((entry.isActive && !existing.isActive) || (existingInactive && !candidateInactive)) {
          entries[existingIdx] = entry;
        }
        continue;
      }
      seenComposite.set(key, entries.length);
    }
    entries.push(entry);
  }
  const accounts = entries.map((e) => e.account);
  const activeEntry = entries.find((e) => e.isActive);
  return { accounts, activeId: activeEntry ? activeEntry.id : null };
}

// Per-isolate cache settings of the list reads. The hydration batch primes the same entries.
const LIST_READ_CACHE = Object.freeze({
  VENDOR_PAGE: Object.freeze({ tag: 'vendors', ttlMs: DATABASE_QUERY_CACHE.VENDOR_PAGE_TTL_MS }),
  EVALUATIONS: Object.freeze({ tag: 'evaluations', ttlMs: DATABASE_QUERY_CACHE.EVALUATIONS_TTL_MS }),
  CATALOGUE: Object.freeze({ tag: 'catalogue', ttlMs: DATABASE_QUERY_CACHE.CATALOGUE_TTL_MS }),
  PAYMENT_LINKS: Object.freeze({ tag: 'payment_links', ttlMs: DATABASE_QUERY_CACHE.PAYMENT_LINKS_TTL_MS }),
  BUYER_ACCOUNTS: Object.freeze({ tag: 'buyer_accounts', ttlMs: DATABASE_QUERY_CACHE.BUYER_ACCOUNTS_TTL_MS }),
  AI_FEED: Object.freeze({ tag: 'ai_feed', ttlMs: DATABASE_QUERY_CACHE.AI_FEED_TTL_MS }),
  NOTIFICATIONS: Object.freeze({ tag: 'notifications', ttlMs: DATABASE_QUERY_CACHE.NOTIFICATIONS_TTL_MS }),
});

/**
 * Everything StoreService.hydrateFromDB loads into a Worker isolate, read in one D1 round trip.
 *
 * Sent one statement at a time, a cold isolate made eight sequential round trips to the database
 * before it could answer its first store-backed request. db.batch() sends the eight statements in
 * one request, and D1 runs them one after another, so the database queues one request instead of
 * eight. Each statement is built by the same function as its single read, and the rows prime the
 * same per-isolate cache entries those reads would have written (the RFQ list stays uncached, as
 * getRFQsFromDB is).
 *
 * Returns null when there is no Workers D1 binding; the caller then runs the single reads.
 */
async function getHydrationSnapshotFromDB(limits = STORE_HYDRATION_READ_LIMITS) {
  const binding = d1Bridge.getD1Binding();
  if (!binding) return null;
  const publicVendorPage = buildVendorsPageQuerySpec({
    searchTokens: [],
    email: '',
    category: '',
    cleanMinorTerms: [],
    state: '',
    city: '',
    cleanPincode: '',
    publicOnly: true,
    scopedBuyerId: '',
    activeOnly: false,
    subscriptionOnly: false,
  });
  const reads = [
    { key: 'vendors', statement: buildVendorsPageDataStatement(publicVendorPage, limits.VENDORS, 0), cache: LIST_READ_CACHE.VENDOR_PAGE },
    { key: 'rfqs', statement: buildRFQListStatement(null, limits.RFQS), cache: null },
    { key: 'evaluations', statement: buildRecentRowsStatement(RECENT_EVALUATIONS_SQL, RECENT_EVALUATIONS_SQL, limits.EVALUATIONS), cache: LIST_READ_CACHE.EVALUATIONS },
    { key: 'vendorCatalogue', statement: buildRecentRowsStatement(RECENT_CATALOGUE_SQL, RECENT_CATALOGUE_SQL, limits.CATALOGUE), cache: LIST_READ_CACHE.CATALOGUE },
    { key: 'buyerAccounts', statement: buildRecentRowsStatement(RECENT_BUYER_ACCOUNTS_SQL, RECENT_BUYER_ACCOUNTS_SQL, limits.BUYER_ACCOUNTS), cache: LIST_READ_CACHE.BUYER_ACCOUNTS },
    { key: 'aiFeed', statement: buildRecentRowsStatement(RECENT_AI_FEED_SQL, RECENT_AI_FEED_D1_SQL, limits.AI_FEED), cache: LIST_READ_CACHE.AI_FEED },
    { key: 'notifications', statement: buildNotificationsStatement(null, limits.NOTIFICATIONS), cache: LIST_READ_CACHE.NOTIFICATIONS },
    { key: 'paymentLinks', statement: buildRecentRowsStatement(RECENT_PAYMENT_LINKS_SQL, RECENT_PAYMENT_LINKS_SQL, limits.PAYMENT_LINKS), cache: LIST_READ_CACHE.PAYMENT_LINKS },
  ];
  const startedAt = Date.now();
  const results = await d1Bridge.batchD1(binding, reads.map(({ statement }) => ({
    text: statement.d1Text,
    params: statement.d1BoundParams,
  })));
  const executionDurationMs = Date.now() - startedAt;
  const rowsByKey = {};
  reads.forEach(({ key, statement, cache }, index) => {
    // batchD1 returns one { rows } result per statement, in statement order.
    const { rows } = results[index];
    rowsByKey[key] = rows;
    if (cache) {
      queryCache.set(
        queryCache.generateKey(statement.d1Text, statement.d1BoundParams),
        statement.d1BoundParams,
        rows,
        { ...cache, executionDurationMs }
      );
    }
  });
  logger.info('Store hydration read in one D1 batch', {
    statements: reads.length,
    durationMs: executionDurationMs,
    rows: Object.fromEntries(Object.entries(rowsByKey).map(([key, rows]) => [key, rows.length])),
  }, 'DATABASE_QUERY');
  return {
    vendorPage: { rows: mapVendorPageRows(rowsByKey.vendors, { publicOnly: true, activeOnly: false }), total: 0 },
    rfqs: mapRawRows(rowsByKey.rfqs),
    evaluations: mapRawRows(rowsByKey.evaluations),
    vendorCatalogue: mapRawRows(rowsByKey.vendorCatalogue),
    buyerAccounts: mapBuyerAccountRows(rowsByKey.buyerAccounts),
    aiFeed: mapRawRows(rowsByKey.aiFeed),
    notifications: rowsByKey.notifications.map(parseNotificationRow),
    paymentLinks: mapRawRows(rowsByKey.paymentLinks),
  };
}

async function getPaymentLinksFromDB(limit = null) {
  if (!pool.hasStorage()) return [];
  const statement = buildRecentRowsStatement(RECENT_PAYMENT_LINKS_SQL, RECENT_PAYMENT_LINKS_SQL, limit);
  const result = await pool.query(
    statement.text,
    statement.params,
    { d1: true, d1Text: statement.d1Text, useCache: true, ...LIST_READ_CACHE.PAYMENT_LINKS }
  );
  return mapRawRows(result.rows);
}

/**
 * Fetch the oldest payment links in the requested statuses for scheduled
 * reconciliation. Filtering in SQL lets the status index serve this query
 * and prevents newer terminal links from hiding older unpaid links behind a
 * fixed "latest N" window. The bounded oldest-first batch makes progress
 * through a backlog without loading the full payment_links table into a
 * Worker isolate.
 */
async function getPaymentLinksByStatusFromDB(statuses, limit = 100) {
  if (!pool.hasStorage() || !Array.isArray(statuses)) return [];
  const safeStatuses = [...new Set(statuses.map((status) => String(status || '').trim()).filter(Boolean))];
  if (safeStatuses.length === 0) return [];

  const safeLimit = Math.min(Math.max(Math.floor(Number(limit) || 100), 1), 100);
  const statusParameters = safeStatuses.map((_, index) => `$${index + 1}`).join(', ');
  const limitParameter = `$${safeStatuses.length + 1}`;
  const params = [...safeStatuses, safeLimit];
  const result = await pool.query(
    `SELECT raw FROM payment_links
     WHERE status IN (${statusParameters})
     ORDER BY updated_at ASC
     LIMIT ${limitParameter}`,
    params,
    { d1: true }
  );
  return result.rows.map((row) => parseRaw(row.raw));
}

async function getPaymentLinksByVendorFromDB(vendorId, limit = 50) {
  if (!pool.hasStorage() || !vendorId) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const sql = hasLimit
    ? 'SELECT raw FROM payment_links WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT $2'
    : 'SELECT raw FROM payment_links WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT 1000';
  const params = hasLimit ? [vendorId, Math.min(Number(limit), 1000)] : [vendorId];
  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: hasLimit
      ? 'SELECT raw FROM payment_links WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT $2'
      : 'SELECT raw FROM payment_links WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT 1000',
    useCache: true,
    tag: 'payment_links',
    ttlMs: 60000,
  });
  return result.rows.map((row) => parseRaw(row.raw));
}

async function getPaymentLinksByBuyerFromDB(buyerAccountId, limit = 50) {
  if (!pool.hasStorage() || !buyerAccountId) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const sql = hasLimit
    ? 'SELECT raw FROM payment_links WHERE buyer_account_id = $1 ORDER BY created_at DESC LIMIT $2'
    : 'SELECT raw FROM payment_links WHERE buyer_account_id = $1 ORDER BY created_at DESC LIMIT 1000';
  const params = hasLimit ? [buyerAccountId, Math.min(Number(limit), 1000)] : [buyerAccountId];
  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: hasLimit
      ? 'SELECT raw FROM payment_links WHERE buyer_account_id = $1 ORDER BY created_at DESC LIMIT $2'
      : 'SELECT raw FROM payment_links WHERE buyer_account_id = $1 ORDER BY created_at DESC LIMIT 1000',
    useCache: true,
    tag: 'payment_links',
    ttlMs: 60000,
  });
  return result.rows.map((row) => parseRaw(row.raw));
}

async function getPaymentLinkByIdFromDB(id, { fresh = false } = {}) {
  if (!pool.hasStorage() || !id) return null;
  const result = await pool.query(
    'SELECT raw FROM payment_links WHERE id = $1 LIMIT 1',
    [id],
    {
      d1: true,
      d1Text: 'SELECT raw FROM payment_links WHERE id = $1 LIMIT 1',
      useCache: !fresh,
      tag: 'payment_links',
      ttlMs: 60000,
    }
  );
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function getPaymentLinkByZohoIdFromDB(zohoPaymentLinkId) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    'SELECT raw FROM payment_links WHERE zoho_payment_link_id = $1 LIMIT 1',
    [zohoPaymentLinkId],
    {
      d1: true,
      d1Text: 'SELECT raw FROM payment_links WHERE zoho_payment_link_id = $1 LIMIT 1',
      useCache: true,
      tag: 'payment_links',
      ttlMs: 60000,
    }
  );
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

async function upsertPaymentLinkInDB(link) {
  if (!pool.hasStorage()) return null;
  const { id, zohoPaymentLinkId, vendorId, buyerAccountId, payerType, status } = link;
  const result = await pool.query(
    `INSERT INTO payment_links (id, zoho_payment_link_id, vendor_id, buyer_account_id, payer_type, status, raw, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
     ON CONFLICT (id) DO UPDATE SET
       zoho_payment_link_id = EXCLUDED.zoho_payment_link_id,
       vendor_id = EXCLUDED.vendor_id,
       buyer_account_id = EXCLUDED.buyer_account_id,
       payer_type = EXCLUDED.payer_type,
       status = EXCLUDED.status,
       raw = EXCLUDED.raw,
       updated_at = CURRENT_TIMESTAMP
     RETURNING raw`,
    [id, zohoPaymentLinkId || null, vendorId || null, buyerAccountId || null, payerType || 'vendor', status || null, JSON.stringify(link)],
    { d1: true }
  );
  queryCache.invalidate('payment_links');
  return result.rows[0] ? parseRaw(result.rows[0].raw) : null;
}

// ── Chaser Queue ─────────────────────────────────────────────────────────────
// Persists pending chaser dispatches so they survive process restarts.

// Chaser job statuses. New jobs are written as 'queued' and claimed as
// 'dispatching'. Backends built before this change only claim 'pending' and
// stale 'processing' rows, so a developer laptop still running old code against
// the shared database can never take (and skip) a job the server must send.
// The server still claims 'pending'/'processing' rows written by older code.
const CHASER_WAITING_STATUSES_SQL = "('pending', 'queued')";
const CHASER_CLAIMED_STATUSES_SQL = "('processing', 'dispatching')";

const CHASER_JOB_INSERT_SQL = `INSERT INTO chaser_queue
       (id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone, vendor_email,
        vendor_contact_person, rfq_title, channel, status, fire_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'queued',$11)
     ON CONFLICT (id) DO NOTHING`;

function chaserJobParams(job) {
  return [
    job.id, job.rfqNumber, job.rfqId, job.vendorId, job.vendorName,
    job.vendorPhone || null, job.vendorEmail || null, job.vendorContactPerson || null,
    job.rfqTitle || null, job.channel, job.fireAt,
  ];
}

/**
 * Write a new pending chaser job.
 * @param {object} job  { id, rfqNumber, rfqId, vendorId, vendorName, vendorPhone, vendorEmail,
 *                        vendorContactPerson, rfqTitle, channel, fireAt (ISO string) }
 */
async function insertChaserJobInDB(job) {
  if (!pool.hasStorage()) return null;
  await pool.query(CHASER_JOB_INSERT_SQL, chaserJobParams(job), { d1: true });
  return job;
}

/**
 * Write several pending chaser jobs in one D1 batch. Scheduling one RFQ used to send one write per
 * vendor channel. Each D1 write counts as a Worker subrequest, and a large RFQ could reach the
 * subrequest limit. A batch is one subrequest whatever its row count.
 * @param {object[]} jobs Same shape as insertChaserJobInDB.
 * @returns {Promise<object[]>} The jobs that were written.
 */
async function insertChaserJobsInDB(jobs) {
  if (!pool.hasStorage() || !Array.isArray(jobs) || jobs.length === 0) return [];
  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (!d1) {
    const saved = [];
    for (const job of jobs) saved.push(await insertChaserJobInDB(job));
    return saved;
  }
  await d1Bridge.batchD1(
    d1,
    jobs.map((job) => ({ text: CHASER_JOB_INSERT_SQL, params: chaserJobParams(job) }))
  );
  return jobs;
}

/** Mark a chaser job as fired. */
async function markChaserJobFiredInDB(id) {
  if (!pool.hasStorage()) return;
  await pool.query(
    `UPDATE chaser_queue SET status='fired', fired_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id=$1`,
    [id],
    { d1: true }
  );
}

/** Batch-mark multiple dispatched chaser jobs as fired to minimize D1 write roundtrips. */
async function markChaserJobsFiredInDB(ids) {
  if (!pool.hasStorage() || !Array.isArray(ids)) return 0;
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return 0;
  if (uniqueIds.length === 1) {
    await markChaserJobFiredInDB(uniqueIds[0]);
    return 1;
  }
  const chunkSize = Math.max(1, RFQ_CHASER_BATCH_UPDATE_SIZE || 80);
  let updated = 0;
  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const placeholders = chunk.map((_, idx) => `$${idx + 1}`).join(', ');
    await pool.query(
      `UPDATE chaser_queue SET status='fired', fired_at=CURRENT_TIMESTAMP, updated_at=CURRENT_TIMESTAMP WHERE id IN (${placeholders})`,
      chunk,
      { d1: true }
    );
    updated += chunk.length;
  }
  return updated;
}

/** Record a failed attempt and schedule bounded retry work while attempts remain. */
async function markChaserJobFailedInDB(id, errorMessage, attempts = 1) {
  if (!pool.hasStorage()) return null;
  const attemptNumber = Math.max(1, Number(attempts) || 1);
  const retryDelayMs = Math.min(
    RFQ_CHASER_RETRY_BASE_MS * (2 ** (attemptNumber - 1)),
    RFQ_CHASER_RETRY_MAX_MS
  );
  const retryAt = new Date(Date.now() + retryDelayMs).toISOString();
  const safeError = String(errorMessage || 'unknown').slice(0, RFQ_CHASER_ERROR_MAX_LENGTH);
  const result = await pool.query(
    `UPDATE chaser_queue
     SET status = CASE WHEN attempts >= $3 THEN 'failed' ELSE 'queued' END,
         fire_at = CASE WHEN attempts >= $3 THEN fire_at ELSE $4 END,
         error = $2,
         fired_at = CASE WHEN attempts >= $3 THEN CURRENT_TIMESTAMP ELSE NULL END,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $1 AND status IN ${CHASER_CLAIMED_STATUSES_SQL}
     RETURNING id, status, fire_at, attempts`,
    [id, safeError, RFQ_CHASER_MAX_ATTEMPTS, retryAt],
    { d1: true }
  );
  const retryState = result.rows?.[0] || null;
  if (retryState?.status === 'queued' || retryState?.status === 'pending') {
    logger.warn('RFQ chaser delivery failed; retry scheduled', {
      chaserJobId: id,
      attempts: retryState.attempts,
      nextAttemptAt: retryState.fire_at,
    }, 'RFQ_CHASER');
  } else if (retryState?.status === 'failed') {
    logger.error('RFQ chaser delivery exhausted its retry budget', {
      chaserJobId: id,
      attempts: retryState.attempts,
      maxAttempts: RFQ_CHASER_MAX_ATTEMPTS,
    }, 'RFQ_CHASER');
  }
  return retryState;
}

/**
 * Put a claimed chaser job back in the queue for a later time without counting
 * it as a failure (a call outside calling hours, over the vendor's daily limit,
 * or refused by the gateway's hourly limit). Its attempt count starts again, so
 * a job that is moved many times is not dropped after its first real failure.
 * @returns {Promise<boolean>} true when the job was moved
 */
async function rescheduleChaserJobInDB(id, fireAtIso) {
  if (!pool.hasStorage() || !id) return false;
  const result = await pool.query(
    `UPDATE chaser_queue
        SET status = 'queued', fire_at = $2, fired_at = NULL, attempts = 0, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND status IN ${CHASER_CLAIMED_STATUSES_SQL}
      RETURNING id`,
    [id, fireAtIso],
    { d1: true }
  );
  return Boolean(result.rows?.[0]);
}

/**
 * Pulls a queued chaser job's fire_at forward when an earlier trigger (such as
 * a Fast Mode RFQ) arrives for the same daily aggregated vendor call.
 * @returns {Promise<boolean>} true when an earlier fire_at was applied
 */
async function bringChaserJobFireAtForwardInDB(id, fireAtIso) {
  if (!pool.hasStorage() || !id || !fireAtIso) return false;
  const result = await pool.query(
    `UPDATE chaser_queue
        SET fire_at = $2, updated_at = CURRENT_TIMESTAMP
      WHERE id = $1 AND status IN ${CHASER_WAITING_STATUSES_SQL} AND fire_at > $2
      RETURNING id`,
    [id, fireAtIso],
    { d1: true }
  );
  return Boolean(result.rows?.[0]);
}

/** True when the vendor has unlocked (downloaded) the RFQ, by RFQ id or number. */
async function hasVendorUnlockedRfqInDB(vendorId, rfqIds) {
  const ids = (Array.isArray(rfqIds) ? rfqIds : [rfqIds]).filter(Boolean).map(String);
  if (!pool.hasStorage() || !vendorId || ids.length === 0) return false;
  const placeholders = ids.map((_, i) => `$${i + 2}`).join(', ');
  const result = await pool.query(
    `SELECT 1 AS found FROM rfq_unlocks WHERE vendor_id = $1 AND rfq_id IN (${placeholders}) LIMIT 1`,
    [String(vendorId), ...ids],
    { d1: true }
  );
  return Boolean(result.rows?.[0]);
}

/** Cancel all pending chaser jobs for an RFQ (called on RFQ delete/close). */
async function cancelChaserJobsForRFQInDB(rfqNumber) {
  if (!pool.hasStorage()) return;
  await pool.query(
    `UPDATE chaser_queue SET status='cancelled', updated_at=CURRENT_TIMESTAMP WHERE rfq_number=$1 AND status IN ${CHASER_WAITING_STATUSES_SQL}`,
    [rfqNumber],
    { d1: true }
  );
}

/**
 * Fetch all pending chaser jobs — called on server boot to re-schedule.
 * Returns rows with all fields needed to reconstruct a vendor/rfq stub.
 */
async function getPendingChaserJobsFromDB(limit = 100) {
  if (!pool.hasStorage()) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const sql = hasLimit
    ? `SELECT id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone,
            vendor_email, vendor_contact_person, rfq_title, channel, fire_at
     FROM chaser_queue WHERE status IN ${CHASER_WAITING_STATUSES_SQL} ORDER BY fire_at ASC LIMIT $1`
    : `SELECT id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone,
            vendor_email, vendor_contact_person, rfq_title, channel, fire_at
     FROM chaser_queue WHERE status IN ${CHASER_WAITING_STATUSES_SQL} ORDER BY fire_at ASC LIMIT 1000`;
  const params = hasLimit ? [Math.min(Number(limit), 1000)] : [];
  const result = await pool.query(
    sql,
    params,
    {
      d1: true,
      d1Text: hasLimit
        ? `SELECT id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone,
            vendor_email, vendor_contact_person, rfq_title, channel, fire_at
     FROM chaser_queue WHERE status IN ${CHASER_WAITING_STATUSES_SQL} ORDER BY fire_at ASC LIMIT $1`
        : `SELECT id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone,
            vendor_email, vendor_contact_person, rfq_title, channel, fire_at
     FROM chaser_queue WHERE status IN ${CHASER_WAITING_STATUSES_SQL} ORDER BY fire_at ASC LIMIT 1000`,
    }
  );
  return result.rows || [];
}

/**
 * Atomically claim due chaser jobs for a scheduled dispatcher.
 * Processing claims older than 15 minutes are reclaimable after a Worker
 * invocation terminates before it can finish dispatching.
 */
async function claimDueChaserJobsFromDB(now, staleBefore, limit = 25) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), RFQ_COMPARISON_QUEUE_MAX_LIMIT);
  const result = await pool.query(
    `UPDATE chaser_queue
     SET status='dispatching', attempts=attempts + 1, updated_at=$1
     WHERE id IN (
       SELECT id FROM chaser_queue
       WHERE (status IN ${CHASER_WAITING_STATUSES_SQL} AND fire_at <= $1)
          OR (status IN ${CHASER_CLAIMED_STATUSES_SQL} AND updated_at <= $2)
       ORDER BY fire_at ASC
       LIMIT $3
     )
       AND ((status IN ${CHASER_WAITING_STATUSES_SQL} AND fire_at <= $1)
         OR (status IN ${CHASER_CLAIMED_STATUSES_SQL} AND updated_at <= $2))
     RETURNING id, rfq_number, rfq_id, vendor_id, vendor_name, vendor_phone,
               vendor_email, vendor_contact_person, rfq_title, channel, fire_at, attempts, created_at`,
    [now, staleBefore, safeLimit],
    { d1: true }
  );
  return result.rows || [];
}

// ── Auto-closure comparison notification queue ──────────────────────────────
// The five-minute buyer comparison notice must survive Worker isolate sleep
// and process restarts, so it is stored as a durable job and dispatched by Cron.

async function insertRFQComparisonJobInDB({ id, rfqId, rfqNumber, fireAt }) {
  if (!pool.hasStorage()) return null;
  await pool.query(
    `INSERT INTO rfq_comparison_queue (id, rfq_id, rfq_number, status, fire_at)
     VALUES ($1, $2, $3, 'pending', $4)
     ON CONFLICT (rfq_id) DO NOTHING`,
    [id, rfqId, rfqNumber, fireAt],
    { d1: true }
  );
  return { id, rfqId, rfqNumber, fireAt };
}

async function getPendingRFQComparisonJobsFromDB(limit = 100) {
  if (!pool.hasStorage()) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const limitValue = hasLimit ? Math.min(Number(limit), 1000) : 1000;
  const result = await pool.query(
    `SELECT id, rfq_id, rfq_number, fire_at
     FROM rfq_comparison_queue
     WHERE status='pending'
     ORDER BY fire_at ASC
     LIMIT $1`,
    [limitValue],
    {
      d1: true,
      d1Text: `SELECT id, rfq_id, rfq_number, fire_at
     FROM rfq_comparison_queue
     WHERE status='pending'
     ORDER BY fire_at ASC
     LIMIT $1`,
    }
  );
  return result.rows || [];
}

async function claimDueRFQComparisonJobsFromDB(now, staleBefore, limit = 25, jobId = null) {
  if (!pool.hasStorage()) return [];
  const safeLimit = Math.min(Math.max(Number(limit) || 25, 1), 100);
  const jobIdClause = jobId ? ' AND id=$4' : '';
  const params = jobId
    ? [now, staleBefore, safeLimit, jobId]
    : [now, staleBefore, safeLimit];
  const result = await pool.query(
    `UPDATE rfq_comparison_queue
     SET status='processing', attempts=attempts+1, updated_at=$1
     WHERE id IN (
       SELECT id FROM rfq_comparison_queue
       WHERE ((status='pending' AND fire_at <= $1)
          OR (status='processing' AND updated_at <= $2))${jobIdClause}
       ORDER BY fire_at ASC
       LIMIT $3
     )
     RETURNING id, rfq_id, rfq_number, fire_at, attempts, email_completed_at, sms_completed_at`,
    params,
    {
      d1: true,
      d1Text: `UPDATE rfq_comparison_queue
     SET status='processing', attempts=attempts+1, updated_at=$1
     WHERE id IN (
       SELECT id FROM rfq_comparison_queue
       WHERE ((status='pending' AND fire_at <= $1)
          OR (status='processing' AND updated_at <= $2))${jobIdClause}
       ORDER BY fire_at ASC
       LIMIT $3
     )
     RETURNING id, rfq_id, rfq_number, fire_at, attempts, email_completed_at, sms_completed_at`,
    }
  );
  return result.rows || [];
}

async function markRFQComparisonJobCompleteInDB(id) {
  if (!pool.hasStorage()) return;
  const completedAt = new Date().toISOString();
  await pool.query(
    `UPDATE rfq_comparison_queue
     SET status='complete', completed_at=$2, updated_at=$2, last_error=NULL
     WHERE id=$1`,
    [id, completedAt],
    { d1: true }
  );
}

async function markRFQComparisonChannelCompleteInDB(id, channel) {
  if (!pool.hasStorage()) return;
  const completionColumn = channel === 'email'
    ? 'email_completed_at'
    : channel === 'sms'
      ? 'sms_completed_at'
      : null;
  if (!completionColumn) throw new Error(`Unsupported RFQ comparison channel: ${channel}`);
  const updatedAt = new Date().toISOString();
  await pool.query(
    `UPDATE rfq_comparison_queue
     SET ${completionColumn}=COALESCE(${completionColumn}, $2),
         updated_at=$2
     WHERE id=$1`,
    [id, updatedAt],
    { d1: true }
  );
}

async function markRFQComparisonJobFailedInDB(id, errorMessage) {
  if (!pool.hasStorage()) return;
  const safeError = String(errorMessage || 'unknown').slice(0, RFQ_COMPARISON_ERROR_MAX_LENGTH);
  const retryAt = new Date(Date.now() + RFQ_COMPARISON_RETRY_DELAY_MS).toISOString();
  await pool.query(
    `UPDATE rfq_comparison_queue
     SET status=CASE WHEN attempts < $4 THEN 'pending' ELSE 'failed' END,
         fire_at=CASE WHEN attempts < $4 THEN $2 ELSE fire_at END,
         last_error=$3,
         updated_at=$2
     WHERE id=$1`,
    [id, retryAt, safeError, RFQ_COMPARISON_MAX_ATTEMPTS],
    { d1: true }
  );
}

// ── RFQ Unlocks & Vendor Credit Transactions ─────────────────────────────────

async function unlockRFQInDB({ id, vendorId, rfqId, creditCharged = 1, source = 'free_credit' }) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `INSERT INTO rfq_unlocks (id, vendor_id, rfq_id, credit_charged, source, unlocked_at, created_at)
     VALUES ($1, $2, $3, $4, $5, now(), now())
     ON CONFLICT (vendor_id, rfq_id) DO NOTHING
     RETURNING *`,
    [id, vendorId, rfqId, creditCharged, source],
    {
      d1: true,
      // SQLite has no now(); without its own spelling every D1 unlock failed
      // ("no such function: now") once the table existed.
      d1Text: `INSERT INTO rfq_unlocks (id, vendor_id, rfq_id, credit_charged, source, unlocked_at, created_at)
     VALUES ($1, $2, $3, $4, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
     ON CONFLICT (vendor_id, rfq_id) DO NOTHING
     RETURNING *`,
    }
  );
  queryCache.invalidate('vendor_credits');
  return result && result.rows ? result.rows[0] : null;
}

async function getRFQUnlockFromDB(vendorId, rfqId) {
  if (!pool.hasStorage()) return null;
  const result = await pool.query(
    `SELECT * FROM rfq_unlocks WHERE vendor_id = $1 AND rfq_id = $2 LIMIT 1`,
    [vendorId, rfqId],
    {
      d1: true,
      d1Text: 'SELECT * FROM rfq_unlocks WHERE vendor_id = $1 AND rfq_id = $2 LIMIT 1',
      useCache: true,
      tag: 'vendor_credits',
      ttlMs: 60000,
    }
  );
  return result && result.rows ? result.rows[0] : null;
}

async function getVendorUnlocksFromDB(vendorId, limit = 50) {
  if (!pool.hasStorage() || !vendorId) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const sql = hasLimit
    ? `SELECT * FROM rfq_unlocks WHERE vendor_id = $1 ORDER BY unlocked_at DESC LIMIT $2`
    : `SELECT * FROM rfq_unlocks WHERE vendor_id = $1 ORDER BY unlocked_at DESC LIMIT 1000`;
  const params = hasLimit ? [vendorId, Math.min(Number(limit), 1000)] : [vendorId];
  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: hasLimit
      ? `SELECT * FROM rfq_unlocks WHERE vendor_id = $1 ORDER BY unlocked_at DESC LIMIT $2`
      : `SELECT * FROM rfq_unlocks WHERE vendor_id = $1 ORDER BY unlocked_at DESC LIMIT 1000`,
    useCache: true,
    tag: 'vendor_credits',
    ttlMs: 60000,
  });
  return result && result.rows ? result.rows : [];
}

async function recordCreditTransactionInDB({ id, vendorId, rfqId, transactionType, amount, balanceAfter, idempotencyKey, queryClient }) {
  if (!pool.hasStorage()) return null;
  const runQuery = queryClient?.query ? queryClient.query.bind(queryClient) : pool.query;
  const queryArgs = [
    `INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, now())
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    [id, vendorId, rfqId || null, transactionType, amount, balanceAfter, idempotencyKey || null],
  ];
  if (!queryClient) {
    queryArgs.push({
      d1: true,
      d1Text: `INSERT INTO vendor_credit_transactions (id, vendor_id, rfq_id, transaction_type, amount, balance_after, idempotency_key, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP)
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING *`,
    });
  }
  const result = await runQuery(...queryArgs);
  queryCache.invalidate('vendor_credits');
  return result && result.rows ? result.rows[0] : null;
}

async function getVendorCreditTransactionsFromDB(vendorId, limit = 50) {
  if (!pool.hasStorage() || !vendorId) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const maxLimit = hasLimit ? Math.min(Number(limit), 1000) : 1000;
  const idList = (Array.isArray(vendorId) ? vendorId : [vendorId]).map((x) => String(x || '').trim()).filter(Boolean);
  if (idList.length === 0) return [];

  const sql = `SELECT * FROM vendor_credit_transactions WHERE vendor_id = ANY($1::text[]) ORDER BY created_at DESC LIMIT $2`;
  const d1Placeholders = idList.map((_, i) => `$${i + 1}`).join(', ');
  const d1Sql = `SELECT * FROM vendor_credit_transactions WHERE vendor_id IN (${d1Placeholders}) ORDER BY created_at DESC LIMIT $${idList.length + 1}`;
  const params = [idList, maxLimit];
  const d1Params = [...idList, maxLimit];

  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: d1Sql,
    d1Params,
    useCache: true,
    tag: 'vendor_credits',
    ttlMs: 60000,
  });
  return result && result.rows ? result.rows : [];
}

/**
 * Public vendor directory — paginated, filtered, indexed exclusively on
 * the Procucev-network (no buyerId / buyerAccountId in raw). Mirrors
 * getVendorsPageFromDB's structure but always enforces the public-only
 * guard and never requires an authenticated scope.
 *
 * Uses the existing pg_trgm GIN indexes (idx_vendors_name_trgm,
 * idx_vendors_major_category_trgm, idx_vendors_minor_categories_trgm)
 * so substring ILIKE across 600k+ rows never forces a sequential scan.
 */

async function recordBuyerCreditTransactionInDB({
  id,
  buyerId,
  rfqId,
  transactionType,
  creditSource,
  creditsAdded = 0,
  creditsConsumed = 0,
  previousBalance = 0,
  updatedBalance = 0,
  paymentReference,
  status = 'COMPLETED',
  description,
  idempotencyKey,
  createdAt,
  queryClient,
}) {
  if (!pool.hasStorage()) return null;
  const runQuery = queryClient?.query ? queryClient.query.bind(queryClient) : pool.query;
  const queryArgs = [
    `INSERT INTO buyer_credit_transactions (
      id, buyer_id, rfq_id, transaction_type, credit_source,
      credits_added, credits_consumed, previous_balance, updated_balance,
      payment_reference, status, description, idempotency_key, created_at
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, COALESCE($14::timestamptz, now()))
    ON CONFLICT (idempotency_key) DO UPDATE SET updated_balance = EXCLUDED.updated_balance
    RETURNING *`,
    [
      id,
      buyerId,
      rfqId || null,
      transactionType,
      creditSource || 'Enterprise System',
      creditsAdded,
      creditsConsumed,
      previousBalance,
      updatedBalance,
      paymentReference || null,
      status,
      description || null,
      idempotencyKey || null,
      createdAt || null,
    ],
  ];
  if (!queryClient) {
    queryArgs.push({
      d1: true,
      d1Text: `INSERT INTO buyer_credit_transactions (
        id, buyer_id, rfq_id, transaction_type, credit_source,
        credits_added, credits_consumed, previous_balance, updated_balance,
        payment_reference, status, description, idempotency_key, created_at
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CURRENT_TIMESTAMP)
      ON CONFLICT (idempotency_key) DO UPDATE SET updated_balance = EXCLUDED.updated_balance
      RETURNING *`,
    });
  }
  const result = await runQuery(...queryArgs);
  queryCache.invalidate('buyer_credits');
  return result && result.rows ? result.rows[0] : null;
}

async function addBuyerCreditsInDB(options) {
  return buyerCreditQueries.addBuyerCreditsInDB(options);
}

async function unlockVendorRfqDurablyInDB(options) {
  return vendorRfqUnlockQueries.unlockVendorRfqInDB(options);
}

async function getBuyerCreditTransactionsFromDB(buyerId, limit = 50) {
  if (!pool.hasStorage() || !buyerId) return [];
  const hasLimit = Number.isInteger(Number(limit)) && Number(limit) > 0;
  const maxLimit = hasLimit ? Math.min(Number(limit), 1000) : 1000;

  if (!Array.isArray(buyerId)) {
    const targetId = String(buyerId).trim();
    if (!targetId) return [];
    const sql = hasLimit
      ? 'SELECT * FROM buyer_credit_transactions WHERE buyer_id = $1 ORDER BY created_at DESC LIMIT $2'
      : 'SELECT * FROM buyer_credit_transactions WHERE buyer_id = $1 ORDER BY created_at DESC LIMIT 1000';
    const params = hasLimit ? [targetId, maxLimit] : [targetId];
    const result = await pool.query(sql, params, {
      d1: true,
      d1Text: sql,
      useCache: true,
      tag: 'buyer_credits',
      ttlMs: 60000,
    });
    return result && result.rows ? result.rows : [];
  }

  const idList = buyerId.map((x) => String(x || '').trim()).filter(Boolean);
  if (idList.length === 0) return [];

  const sql = `
    SELECT * FROM buyer_credit_transactions 
    WHERE buyer_id = ANY($1::text[])
       OR buyer_id IN (
            SELECT id FROM buyer_accounts 
            WHERE id = ANY($1::text[]) 
               OR raw->>'userId' = ANY($1::text[]) 
               OR raw->>'user_id' = ANY($1::text[]) 
               OR raw->>'organizationId' = ANY($1::text[]) 
               OR lower(corporate_email) = ANY($2::text[])
          )
    ORDER BY created_at DESC LIMIT $3
  `;
  const lowerEmails = idList.map((x) => x.toLowerCase());
  const d1Placeholders = idList.map((_, i) => `$${i + 1}`).join(', ');
  const d1Sql = `
    SELECT * FROM buyer_credit_transactions 
    WHERE buyer_id IN (${d1Placeholders})
       OR buyer_id IN (
            SELECT id FROM buyer_accounts 
            WHERE id IN (${d1Placeholders}) 
               OR json_extract(raw, '$.userId') IN (${d1Placeholders}) 
               OR json_extract(raw, '$.user_id') IN (${d1Placeholders}) 
               OR json_extract(raw, '$.organizationId') IN (${d1Placeholders}) 
               OR lower(corporate_email) IN (${d1Placeholders})
          )
    ORDER BY created_at DESC LIMIT $${idList.length + 1}
  `;
  const params = [idList, lowerEmails, maxLimit];
  const d1Params = [...idList, maxLimit];

  const result = await pool.query(sql, params, {
    d1: true,
    d1Text: d1Sql,
    d1Params,
    useCache: true,
    tag: 'buyer_credits',
    ttlMs: 60000,
  });
  return result && result.rows ? result.rows : [];
}

async function getPublicVendorsPageFromDB({
  limit = 24,
  offset = 0,
  search = '',
  category = '',
  state = '',
  minRating = 0,
  verifiedOnly = false,
} = {}) {
  if (!pool.hasStorage()) return { rows: [], total: 0 };

  const normSearch = String(search || '').trim().toLowerCase();
  const normCategory = String(category || '').trim().toLowerCase();
  const normState = String(state || '').trim().toLowerCase();
  const normRating = Number(minRating) || 0;
  const normVerified = Boolean(verifiedOnly);
  const cacheKey = `public_vendors_p_${limit}_${offset}_${normSearch}_${normCategory}_${normState}_${normRating}_${normVerified}`;

  const cached = queryCache.get(cacheKey, []);
  if (cached) {
    return cached;
  }

  const params = [];
  // Rule: public listing NEVER exposes private buyer rosters or inactive suppliers.
  const pgConditions = [
    `lower(raw->>'buyerId') IS NULL AND lower(raw->>'buyerAccountId') IS NULL`,
    `(status IS NULL OR upper(status) != 'INACTIVE')`,
  ];
  // Match migration 0032's idx_vendors_public_created_at partial index predicate exactly so D1
  // walks newest-first and stops at LIMIT instead of scanning all 630k NULL buyerAccountId entries.
  const d1Conditions = [
    `(
      (source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
      AND json_extract(raw,'$.buyerId') IS NULL
      AND json_extract(raw,'$.buyerAccountId') IS NULL
    )`,
    `(status IS NULL OR upper(status) != 'INACTIVE')`,
  ];

  const hasCategoryFilter = Boolean(category && category !== 'all' && category !== 'All Categories');
  const hasStateFilter = Boolean(state && state !== 'all' && state !== 'All States');

  if (search) {
    params.push(`%${search}%`);
    const p = params.length;
    // Trigram GIN indexes keep this O(log n) at scale.
    pgConditions.push(`(
      major_category ILIKE $${p}
      OR raw->>'name' ILIKE $${p}
      OR raw->>'brandName' ILIKE $${p}
      OR (raw->'products')::text ILIKE $${p}
      OR (raw->'minorCategories')::text ILIKE $${p}
    )`);
    d1Conditions.push(`(
      lower(coalesce(major_category, json_extract(raw,'$.majorCategory'), json_extract(raw,'$.category'), '')) LIKE lower($${p})
      OR lower(json_extract(raw,'$.name')) LIKE lower($${p})
      OR lower(json_extract(raw,'$.brandName')) LIKE lower($${p})
      OR lower(json_extract(raw,'$.products')) LIKE lower($${p})
      OR lower(json_extract(raw,'$.minorCategories')) LIKE lower($${p})
    )`);
  }

  if (hasCategoryFilter) {
    params.push(category);
    const p = params.length;
    pgConditions.push(`(major_category ILIKE $${p} OR raw->>'majorCategory' ILIKE $${p} OR raw->>'category' ILIKE $${p})`);
    // Uses idx_vendors_major_category_created_at (major_category COLLATE NOCASE, created_at DESC) on D1.
    d1Conditions.push(`major_category = $${p} COLLATE NOCASE`);
  }

  if (hasStateFilter) {
    params.push(state.toLowerCase());
    const p = params.length;
    pgConditions.push(`(lower(raw->>'state') = $${p} OR lower(raw->>'location') = $${p} OR lower(raw->>'city') = $${p})`);
    d1Conditions.push(`(lower(json_extract(raw,'$.state')) = $${p} OR lower(json_extract(raw,'$.location')) = $${p} OR lower(json_extract(raw,'$.city')) = $${p})`);
  }

  if (minRating > 0) {
    params.push(minRating);
    const p = params.length;
    pgConditions.push(`COALESCE((raw->>'rating')::numeric, (raw->>'score')::numeric / 20.0, 0) >= $${p}`);
    d1Conditions.push(`COALESCE(CAST(json_extract(raw,'$.rating') AS REAL), CAST(json_extract(raw,'$.score') AS REAL) / 20.0, 0) >= $${p}`);
  }

  if (verifiedOnly) {
    pgConditions.push(`(
      (raw->>'gstin' IS NOT NULL AND raw->>'gstin' != '')
      OR (raw->>'gst' IS NOT NULL AND raw->>'gst' != '')
      OR (raw->>'isVerified' = 'true')
      OR (raw->>'verified' = 'true')
      OR status = 'verified'
    )`);
    d1Conditions.push(`(
      (json_extract(raw,'$.gstin') IS NOT NULL AND json_extract(raw,'$.gstin') != '')
      OR (json_extract(raw,'$.gst') IS NOT NULL AND json_extract(raw,'$.gst') != '')
      OR (json_extract(raw,'$.isVerified') = 1 OR json_extract(raw,'$.isVerified') = 'true')
      OR (json_extract(raw,'$.verified') = 1 OR json_extract(raw,'$.verified') = 'true')
      OR status = 'verified'
    )`);
  }

  const pgWhere = `WHERE ${pgConditions.join(' AND ')}`;
  const d1Where = `WHERE ${d1Conditions.join(' AND ')}`;

  // Reuse daily vendor_stat_snapshots on D1 for unfiltered or category-only public totals to
  // avoid 630k-row COUNT(*) scans on every uncached public page request.
  let total = null;
  if (!search && !hasStateFilter && !(minRating > 0) && !verifiedOnly) {
    try {
      if (hasCategoryFilter) {
        total = await vendorStatSnapshotQueries.countPublicVendorsInCategory({
          category,
          activeOnly: true,
        });
      } else {
        const snapshotTotals = await vendorStatSnapshotQueries.getVendorTotals();
        if (snapshotTotals && typeof snapshotTotals.publicActive === 'number') {
          total = snapshotTotals.publicActive;
        }
      }
    } catch {
      total = null;
    }
  }

  if (total === null) {
    const countResult = await pool.query(
      `SELECT COUNT(*)::int AS total FROM vendors ${pgWhere}`,
      [...params],
      { d1: true, d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors ${d1Where}`, useCache: true, tag: 'vendors', ttlMs: 300000 }
    );
    total = countResult.rows[0]?.total || 0;
  }

  const dataParams = [...params, limit, offset];
  const limitIdx = dataParams.length - 1;
  const offsetIdx = dataParams.length;
  const dataResult = await pool.query(
    `SELECT id, major_category, status, created_at, raw
     FROM vendors ${pgWhere}
     ORDER BY created_at DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    dataParams,
    {
      d1: true,
      d1Text: `SELECT id, major_category, status, created_at, raw
     FROM vendors ${d1Where}
     ORDER BY created_at DESC
     LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
    }
  );
  const rows = (dataResult && dataResult.rows) ? dataResult.rows.map((row) => ({ ...parseRaw(row.raw), _status: row.status, _createdAt: row.created_at, _majorCategory: row.major_category })) : [];
  const response = {
    rows,
    total: Math.max(total, rows.length > 0 ? offset + rows.length : 0),
  };
  queryCache.set(cacheKey, [], response, { tag: 'vendors', ttlMs: 300000 });
  return response;
}

function filterValidPublicCategories(rawCategories) {
  return rawCategories
    .map((c) => (c ? String(c).trim() : ''))
    .filter((c) => (
      c &&
      c.length >= 2 &&
      !/^(uncategorized|new category|sample|test|n\/a|na|none|dummy)/i.test(c) &&
      !c.includes('(No Past POs)')
    ));
}

/**
 * Dynamic filter options aggregator for the public enterprise vendor directory.
 * Extracts distinct major categories and states populated across public vendors
 * so the frontend filters stay 100% in sync with the database at all times.
 *
 * Reads the daily vendor_stat_snapshots row on D1 (1 row read instead of scanning ~630k
 * rows in idx_vendors_major_category), falling back to a cached DISTINCT query otherwise.
 */
async function getPublicVendorFiltersFromDB() {
  const defaultStates = Array.isArray(INDIAN_STATES) ? [...INDIAN_STATES] : [];
  if (!pool.hasStorage()) {
    return { categories: [], states: defaultStates };
  }

  try {
    const snapshotCategories = await vendorStatSnapshotQueries.getPublicVendorCategories();
    if (Array.isArray(snapshotCategories) && snapshotCategories.length > 0) {
      return {
        categories: filterValidPublicCategories(snapshotCategories),
        states: defaultStates,
      };
    }

    const catResult = await pool.query(
      `SELECT DISTINCT TRIM(major_category) AS category
       FROM vendors
       WHERE major_category IS NOT NULL AND TRIM(major_category) != ''
       ORDER BY category ASC`,
      [],
      {
        d1: true,
        d1Text: `SELECT DISTINCT TRIM(major_category) AS category
                 FROM vendors
                 WHERE major_category IS NOT NULL AND TRIM(major_category) != ''
                 ORDER BY category ASC`,
        useCache: true,
        tag: 'vendors_filters',
        ttlMs: 3600000,
      }
    );

    const categories = (catResult && catResult.rows)
      ? filterValidPublicCategories(catResult.rows.map((r) => (r && r.category ? r.category : '')))
      : [];

    return { categories, states: defaultStates };
  } catch {
    return { categories: [], states: defaultStates };
  }
}

/**
 * Fast DB aggregate counting vendors registered between two timestamps without
 * hydrating 600k+ vendor profiles into application memory.
 */
async function countVendorsCreatedBetween(fromDate, toDate) {
  if (!pool.hasStorage()) return 0;
  const f = fromDate instanceof Date ? fromDate : new Date(fromDate);
  const t = toDate instanceof Date ? toDate : new Date(toDate);
  if (isNaN(f.getTime()) || isNaN(t.getTime())) return 0;

  try {
    const res = await pool.query(
      `SELECT COUNT(*)::int AS count FROM vendors WHERE created_at >= $1 AND created_at <= $2`,
      [f.toISOString(), t.toISOString()],
      {
        d1: true,
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS count FROM vendors WHERE created_at >= $1 AND created_at <= $2`,
        useCache: true,
        tag: 'vendors',
        ttlMs: 60000,
      }
    );
    return res && res.rows && res.rows[0] ? Number(res.rows[0].count) || 0 : 0;
  } catch {
    return 0;
  }
}

module.exports = {
  parseVendorRaw,
  getHydrationSnapshotFromDB,
  getVendorsFromDB,
  getVendorsPageFromDB,
  countVendorsCreatedBetween,
  countPublicVendorsMatchingCategories,
  getPublicVendorsByMajorCategoryFromDB,
  getPublicVendorsByMinorCategoryFromDB,
  getPublicVendorsMatchingCategories,
  getPublicVendorsPerCategoryFromDB,
  getVendorByEmailFromDB,
  getVendorsByBuyerFromDB,
  getVendorsUploadedByBuyerFromDB,
  getAssociatedBuyersForVendorFromDB,
  getActiveCategoryMatchedRFQsForVendorFromDB,
  getVendorByIdFromDB,
  getVendorSnapshotByIdFromDB,
  getVendorSnapshotByEmailFromDB,
  updateVendorIfUnchangedInDB,
  createBulkImportSessionInDB,
  getBulkImportSessionFromDB,
  incrementBulkImportSessionInDB,
  upsertVendorInDB,
  deleteVendorInDB,
  getVendorsByIdsFromDB,
  getVendorsByNamesFromDB,
  deleteVendorsInDB,
  bulkInsertVendorsInDB,
  getRFQsFromDB,
  getRFQsByBuyerFromDB,
  getRFQByNumberFromDB,
  getRFQByIdFromDB,
  getRFQSnapshotByIdFromDB,
  updateRFQIfUnchangedInDB,
  upsertRFQInDB,
  closeExpiredRFQsInDB,
  closeFinalExpiredRFQsInDB,
  autoExtendExpiredRFQsInDB,
  extendRFQOnceInDB,
  deleteRFQInDB,
  recordRfqVendorInviteInDB,
  bulkRecordRfqVendorInvitesInDB,
  findRfqVendorInviteByMessageIdsFromDB,
  findOpenVendorInvitesWithinWindowFromDB,
  findRfqVendorInvitesByRfqNumberFromDB,
  claimRfqBuyerQuotesDispatchInDB,
  releaseRfqBuyerQuotesDispatchClaimInDB,
  listDueV0RfqsForQuotesDispatchFromDB,
  listMode0RfqsWithQuotesFromDB,
  claimMode0QuoteEmailDispatchInDB,
  releaseMode0QuoteEmailDispatchClaimInDB,
  getEvaluationsFromDB,
  getEvaluationsForVendorFromDB,
  upsertEvaluationInDB,
  getVendorCatalogueFromDB,
  getVendorCatalogueByVendorFromDB,
  getCatalogueProductByIdFromDB,
  upsertCatalogueProductInDB,
  deleteCatalogueProductInDB,
  getBuyerAccountsFromDB,
  getBuyerAccountsPageFromDB,
  getBuyerAccountByEmailFromDB,
  getBuyerAccountsByEmailFromDB,
  getBuyerAccountByIdFromDB,
  getBuyerAccountsByIdsFromDB,
  getBuyerAccountSnapshotByIdFromDB,
  getBuyerAccountSnapshotByEmailFromDB,
  updateBuyerAccountIfUnchangedInDB,
  upsertBuyerAccountInDB,
  deleteBuyerAccountInDB,
  setActiveBuyerAccountInDB,
  setActiveBuyerAccountDurablyInDB,
  deleteBuyerAccountAndPromoteActiveInDB,
  getAIFeedFromDB,
  upsertAIFeedItemInDB,
  getAuditLogsFromDB,
  appendAuditLogInDB: auditLogQueries.appendAuditLogInDB,
  upsertAuditLogInDB,
  getNotificationsFromDB,
  getNotificationsForRecipientFromDB,
  insertNotificationInDB,
  bulkInsertNotificationsInDB,
  markNotificationReadInDB,
  markAllNotificationsReadInDB,
  getZohoOAuthTokenFromDB,
  upsertZohoOAuthTokenInDB,
  getPaymentLinksFromDB,
  getPaymentLinksByStatusFromDB,
  getPaymentLinksByVendorFromDB,
  getPaymentLinksByBuyerFromDB,
  getPaymentLinkByIdFromDB,
  getPaymentLinkByZohoIdFromDB,
  upsertPaymentLinkInDB,
  insertChaserJobInDB,
  insertChaserJobsInDB,
  markChaserJobFiredInDB,
  markChaserJobsFiredInDB,
  markChaserJobFailedInDB,
  cancelChaserJobsForRFQInDB,
  rescheduleChaserJobInDB,
  bringChaserJobFireAtForwardInDB,
  hasVendorUnlockedRfqInDB,
  getPendingChaserJobsFromDB,
  claimDueChaserJobsFromDB,
  insertRFQComparisonJobInDB,
  getPendingRFQComparisonJobsFromDB,
  claimDueRFQComparisonJobsFromDB,
  markRFQComparisonJobCompleteInDB,
  markRFQComparisonChannelCompleteInDB,
  markRFQComparisonJobFailedInDB,
  unlockRFQInDB,
  getRFQUnlockFromDB,
  getVendorUnlocksFromDB,
  recordCreditTransactionInDB,
  unlockVendorRfqDurablyInDB,
  recordVendorQuoteCreditInDB: vendorQuoteCreditQueries.recordVendorQuoteCreditInDB,
  makeD1VendorQuoteCreditStatements: vendorQuoteCreditQueries.makeD1VendorQuoteCreditStatements,
  submitVendorQuoteInDB: vendorQuoteSubmissionQueries.submitVendorQuoteInDB,
  makeD1VendorQuoteSubmissionStatements: vendorQuoteSubmissionQueries.makeD1VendorQuoteSubmissionStatements,
  getVendorCreditTransactionsFromDB,
  recordBuyerCreditTransactionInDB,
  addBuyerCreditsInDB,
  getBuyerCreditTransactionsFromDB,
  createRFQWithCreditInDB: buyerRfqCreationQueries.createRFQWithCreditInDB,
  getPublicVendorsPageFromDB,
  getPublicVendorFiltersFromDB,
  getRFQsPageFromDB,
};
