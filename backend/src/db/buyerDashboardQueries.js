// ==============================================================================
// BUYER DASHBOARD DISPLAY QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Lean, indexed SQL projections and aggregates for:
//   1. Buyer Dashboard Overview (/api/rfqs/buyer-dashboard-overview)
//   2. Buyer Dashboard Suppliers (/api/vendors/buyer-dashboard-summary)
//   3. Buyer Vendor Directory (/api/vendors?buyerUploadedOnly=true & /api/bootstrap)
//   4. Buyer RFQ Portfolio Summary (/api/rfqs/summary)
//
// SINGLE-SOURCE-OF-TRUTH COUNT CONTRACT:
//   - All buyer-owned supplier counts ("Your Vendors" on Suppliers tab,
//     "TOTAL VENDOR" / "ACTIVE" / "INACTIVE" / "Select All" in Vendor Directory,
//     and uploaded-vendor totals) MUST flow through `buildCanonicalBuyerVendorSqlFilters`,
//     `getBuyerVendorSummaryMetricsFromDB`, and `getCanonicalBuyerUploadedVendorsPageFromDB`.
//   - Canonical buyer-owned supplier scope =
//       (a) rows in `vendors` owned by `scope.ownerIds` (buyerId, buyerAccountId,
//           buyerEmail) or `scope.orgNames` (addedByBuyerCompany when buyerId &
//           buyerAccountId are NULL), excluding network-flagged records
//           (isProcucevNetwork, isBuyerUploaded=false, vendorCategory in
//           'procucev network' / 'procucev - ai rec'), PLUS
//       (b) unpromoted rows in `vendor_master_records` for `scope.orgIds` whose
//           ingestion session is confirmed (vis.status NOT IN ('DRAFT', 'VENDOR_MASTER_STORED'))
//           and whose email is not already present in `vendors`.
//   - `vendor_upload_history` is strictly an audit log and MUST NEVER be mixed into
//     live vendor counts or directory rows.
//   - Zero SELECT * or unindexed full-table scans on vendors or rfqs.
//   - Independent read statements batched in one round trip on D1 (batchD1)
//     or executed concurrently on PostgreSQL (Promise.all).
// ==============================================================================

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { queryCache } = require('./queryCache');
const domainQueries = require('./domainQueries');
const vendorStatSnapshotQueries = require('./vendorStatSnapshotQueries');
const { buyerScopeIdsFor } = require('../services/buyerVendorScope');
const { logger } = require('../services/loggerService');
const {
  DATABASE_QUERY_CACHE,
  isRfqConcluded,
  resolveRfqBiddingWindowEndMs,
  RFQ_AUTO_CLOSE_AFTER_MS,
  resolveVendorLocationFields,
  isPlaceholderVendorCategory,
  normalizeVendorCategoryList,
  clearDummyPanFields,
} = require('../config/constants');

const ALLOWED_SOURCING_MODE_FILTER = new Set(['mode_0', 'mode_1', 'mode_2', 'mode_3']);

const BUYER_SOURCE_KEYS = new Set([
  'buyer_uploaded',
  'buyer_manual',
  'buyer_excel',
  'vendor_master_ingestion',
  'historical_purchase_dump',
  'buyer',
  'buyer_vendor',
  'private_roster',
  'manual_buyer_upload',
]);

const NETWORK_SOURCE_KEYS = new Set([
  'procucev_network',
  'category_manager_upload',
  'self_onboarded',
  'self_registration',
  'platform_roster',
  'network',
  'excel',
]);

function isD1Runtime() {
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
}

function parseJsonSafe(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function normalizeText(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeLower(value) {
  return normalizeText(value).toLowerCase();
}

function uniqueStrings(values, { lower = false, max = 30 } = {}) {
  const seen = new Set();
  const out = [];
  for (const val of values) {
    const trimmed = typeof val === 'string' ? val.trim() : (val != null ? String(val).trim() : '');
    if (!trimmed || trimmed === 'null' || trimmed === 'undefined') continue;
    const normalized = lower ? trimmed.toLowerCase() : trimmed;
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
      if (out.length >= max) break;
    }
  }
  return out;
}

/**
 * Resolves all buyer ownership identifiers (account IDs, org IDs, user IDs, emails, and company names)
 * so vendor and RFQ aggregates count every record belonging to the signed-in buyer.
 */
async function resolveBuyerScope(user, buyerIdParam = '', { resolveBuyerAccount, includeAccountsWithoutStorage = false } = {}) {
  const cleanParam = normalizeText(buyerIdParam);
  const isBuyer = user?.role === 'buyer';

  if (!isBuyer && (!cleanParam || cleanParam.toLowerCase() === 'all')) {
    return {
      isGlobal: true,
      buyerAccount: null,
      ownerIds: [],
      rfqBuyerIds: [],
      orgIds: [],
      orgNames: [],
      scopeKey: 'global',
    };
  }

  let buyerAccount = null;
  if (isBuyer && typeof resolveBuyerAccount === 'function') {
    buyerAccount = await resolveBuyerAccount(user);
  }

  const allOwnAccounts = [];
  if (isBuyer && user?.email && (includeAccountsWithoutStorage || pool.hasStorage()) && typeof domainQueries.getBuyerAccountsByEmailFromDB === 'function') {
    try {
      const userOrgId = buyerAccount?.organizationId || user.orgId || user.organizationId || null;
      const userDigits = String(user.mobile || user.phone || '').replace(/\D/g, '').slice(-10);
      const candidates = await domainQueries.getBuyerAccountsByEmailFromDB(user.email);
      for (const acc of candidates || []) {
        if (!acc) continue;
        if (buyerAccount && acc.id === buyerAccount.id) {
          allOwnAccounts.push(acc);
          continue;
        }
        if (userOrgId && acc.organizationId && acc.organizationId !== userOrgId) continue;
        const accDigits = String(acc.mobileNumber || '').replace(/\D/g, '').slice(-10);
        if (userDigits && accDigits && accDigits !== userDigits) continue;
        allOwnAccounts.push(acc);
      }
    } catch (err) {
      logger.warn('Buyer sibling account lookup failed during dashboard scope resolution', {
        error: err.message,
      }, 'BUYER_DASHBOARD_QUERIES');
    }
  }

  const rawScopeIds = isBuyer
    ? [
        ...buyerScopeIdsFor(user, buyerAccount),
        buyerAccount?.userId,
        ...allOwnAccounts.flatMap((acc) => [acc.id, acc.organizationId, acc.corporateEmail, acc.userId]),
      ]
    : [cleanParam];

  const ownerIds = uniqueStrings(rawScopeIds, { lower: true, max: 20 });
  const rfqBuyerIds = uniqueStrings(
    rawScopeIds.filter((v) => v && !String(v).includes('@')),
    { lower: false, max: 20 }
  );
  if (rfqBuyerIds.length === 0 && ownerIds.length > 0) {
    rfqBuyerIds.push(...uniqueStrings(rawScopeIds, { lower: false, max: 20 }));
  }

  const authoritativeOrgId = buyerAccount?.organizationId || null;
  const orgIds = uniqueStrings(
    isBuyer
      ? (authoritativeOrgId
          ? [authoritativeOrgId, ...allOwnAccounts.map((acc) => acc.organizationId)]
          : [user?.orgId, user?.organizationId, ...allOwnAccounts.map((acc) => acc.organizationId)])
      : [cleanParam],
    { lower: false, max: 10 }
  );

  const orgNames = uniqueStrings(
    isBuyer
      ? [
          buyerAccount?.organizationName,
          user?.orgName,
          user?.organizationName,
          ...allOwnAccounts.map((acc) => acc.organizationName),
        ]
      : [],
    { lower: true, max: 10 }
  );

  const rawScopeKey = [
    ownerIds.slice().sort().join(','),
    orgIds.slice().sort().join(','),
    orgNames.slice().sort().join(','),
  ].join('|');

  return {
    isGlobal: false,
    buyerAccount,
    ownerIds,
    rfqBuyerIds,
    orgIds,
    orgNames,
    scopeKey: rawScopeKey.replace(/\|/g, '') ? rawScopeKey : 'empty',
  };
}

/**
 * Executes independent SQL statements in one D1 batch round trip or concurrently via Promise.all on PostgreSQL.
 */
async function runParallelStatements(statements) {
  if (!Array.isArray(statements) || statements.length === 0) return [];
  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (d1 && typeof d1.batch === 'function') {
    return d1Bridge.batchD1(
      d1,
      statements.map((stmt) => ({
        text: stmt.d1Text,
        params: stmt.d1Params || [],
      }))
    );
  }
  return Promise.all(
    statements.map((stmt) =>
      pool.query(stmt.pgText, stmt.pgParams || [], {
        d1: true,
        d1Text: stmt.d1Text,
        ...(stmt.d1Params ? { d1Params: stmt.d1Params } : {}),
      })
    )
  );
}

function appendSequentialPlaceholders(targetParams, values) {
  const placeholders = [];
  for (const val of values) {
    targetParams.push(val);
    placeholders.push(`$${targetParams.length}`);
  }
  return placeholders.join(', ');
}

const D1_VENDOR_INACTIVE_EXPR = `(upper(COALESCE(status, json_extract(raw, '$.status'), '')) = 'INACTIVE'
    OR COALESCE(json_extract(raw, '$.isActive'), 1) IN (0, '0', 'false', 'FALSE')
    OR COALESCE(json_extract(raw, '$.disabled'), 0) IN (1, '1', 'true', 'TRUE'))`;
const PG_VENDOR_INACTIVE_EXPR = `(upper(COALESCE(status, raw->>'status', '')) = 'INACTIVE'
    OR lower(COALESCE(raw->>'isActive', 'true')) IN ('0', 'false')
    OR lower(COALESCE(raw->>'disabled', 'false')) IN ('1', 'true'))`;

const D1_MASTER_INACTIVE_EXPR = `(upper(COALESCE(json_extract(vmr.raw, '$.status'), '')) = 'INACTIVE'
    OR COALESCE(json_extract(vmr.raw, '$.isActive'), 1) IN (0, '0', 'false', 'FALSE')
    OR COALESCE(json_extract(vmr.raw, '$.disabled'), 0) IN (1, '1', 'true', 'TRUE'))`;
const PG_MASTER_INACTIVE_EXPR = `(upper(COALESCE(vmr.raw->>'status', '')) = 'INACTIVE'
    OR lower(COALESCE(vmr.raw->>'isActive', 'true')) IN ('0', 'false')
    OR lower(COALESCE(vmr.raw->>'disabled', 'false')) IN ('1', 'true'))`;

const GLOBAL_BUYER_UPLOADED_D1_WHERE = `(
  source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
  OR json_extract(raw, '$.source') IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
  OR COALESCE(json_extract(raw, '$.buyerId'), '') <> ''
  OR COALESCE(json_extract(raw, '$.buyerAccountId'), '') <> ''
  OR COALESCE(json_extract(raw, '$.buyerEmail'), '') <> ''
  OR COALESCE(json_extract(raw, '$.addedByBuyerCompany'), '') <> ''
)
  AND COALESCE(json_extract(raw, '$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
  AND COALESCE(json_extract(raw, '$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
  AND lower(COALESCE(json_extract(raw, '$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')`;

const GLOBAL_BUYER_UPLOADED_PG_WHERE = `(
  source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
  OR raw->>'source' IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
  OR COALESCE(raw->>'buyerId', '') <> ''
  OR COALESCE(raw->>'buyerAccountId', '') <> ''
  OR COALESCE(raw->>'buyerEmail', '') <> ''
  OR COALESCE(raw->>'addedByBuyerCompany', '') <> ''
)
  AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
  AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
  AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')`;

function normalizeBuyerVendorFilters({ category = '', status = '', search = '' } = {}) {
  const rawCat = normalizeText(category);
  const catLower = rawCat.toLowerCase();
  const cleanCategory =
    rawCat && catLower !== 'all' && catLower !== 'all categories' ? rawCat : '';
  const rawStatus = normalizeText(status).toUpperCase();
  const cleanStatus =
    rawStatus && rawStatus !== 'ALL' ? rawStatus : '';
  const cleanSearch = normalizeText(search);
  return {
    category: cleanCategory,
    status: cleanStatus,
    search: cleanSearch,
    hasFilters: Boolean(cleanCategory || cleanStatus || cleanSearch),
  };
}

function appendVendorSqlFilters({
  targetType,
  filters,
  d1Clauses,
  d1Params,
  pgClauses,
  pgParams,
}) {
  const isMaster = targetType === 'master';
  if (filters.category) {
    d1Params.push(filters.category);
    pgParams.push(filters.category);
    const pD1 = `$${d1Params.length}`;
    const pPg = `$${pgParams.length}`;
    if (isMaster) {
      d1Clauses.push(`lower(TRIM(COALESCE(NULLIF(json_extract(vmr.raw, '$.majorCategory'), ''), ''))) = lower(${pD1})`);
      pgClauses.push(`lower(TRIM(COALESCE(NULLIF(vmr.raw->>'majorCategory', ''), ''))) = lower(${pPg})`);
    } else {
      d1Clauses.push(
        `lower(TRIM(COALESCE(NULLIF(major_category, ''), NULLIF(json_extract(raw, '$.majorCategory'), ''), NULLIF(json_extract(raw, '$.category'), ''), ''))) = lower(${pD1})`
      );
      pgClauses.push(
        `lower(TRIM(COALESCE(NULLIF(major_category, ''), NULLIF(raw->>'majorCategory', ''), NULLIF(raw->>'category', ''), ''))) = lower(${pPg})`
      );
    }
  }

  if (filters.status) {
    const inactiveD1 = isMaster ? D1_MASTER_INACTIVE_EXPR : D1_VENDOR_INACTIVE_EXPR;
    const inactivePg = isMaster ? PG_MASTER_INACTIVE_EXPR : PG_VENDOR_INACTIVE_EXPR;
    const statusExprD1 = isMaster
      ? `upper(COALESCE(json_extract(vmr.raw, '$.status'), ''))`
      : `upper(COALESCE(status, json_extract(raw, '$.status'), ''))`;
    const statusExprPg = isMaster
      ? `upper(COALESCE(vmr.raw->>'status', ''))`
      : `upper(COALESCE(status, raw->>'status', ''))`;
    if (filters.status === 'ACTIVE') {
      d1Clauses.push(`NOT ${inactiveD1}`);
      pgClauses.push(`NOT ${inactivePg}`);
    } else if (filters.status === 'INACTIVE') {
      d1Clauses.push(inactiveD1);
      pgClauses.push(inactivePg);
    } else if (filters.status === 'PREFERRED') {
      d1Clauses.push(`${statusExprD1} = 'PREFERRED ENTERPRISE SUPPLIER'`);
      pgClauses.push(`${statusExprPg} = 'PREFERRED ENTERPRISE SUPPLIER'`);
    } else if (filters.status === 'CONDITIONAL') {
      d1Clauses.push(`${statusExprD1} = 'CONDITIONAL / UNDER REVIEW'`);
      pgClauses.push(`${statusExprPg} = 'CONDITIONAL / UNDER REVIEW'`);
    }
  }

  if (filters.search) {
    const pattern = `%${filters.search.toLowerCase()}%`;
    d1Params.push(pattern);
    pgParams.push(pattern);
    const pD1 = `$${d1Params.length}`;
    const pPg = `$${pgParams.length}`;
    if (isMaster) {
      d1Clauses.push(
        `(lower(COALESCE(vmr.company_name, '')) LIKE ${pD1}
          OR lower(COALESCE(vmr.contact_person, '')) LIKE ${pD1}
          OR lower(COALESCE(vmr.email, '')) LIKE ${pD1}
          OR lower(vmr.id) LIKE ${pD1}
          OR lower(COALESCE(json_extract(vmr.raw, '$.majorCategory'), '')) LIKE ${pD1}
          OR lower(COALESCE(json_extract(vmr.raw, '$.minorCategories'), '')) LIKE ${pD1}
          OR lower(COALESCE(vmr.address, json_extract(vmr.raw, '$.city'), json_extract(vmr.raw, '$.state'), '')) LIKE ${pD1}
          OR lower(COALESCE(vmr.gstin, '')) LIKE ${pD1})`
      );
      pgClauses.push(
        `(lower(COALESCE(vmr.company_name, '')) LIKE ${pPg}
          OR lower(COALESCE(vmr.contact_person, '')) LIKE ${pPg}
          OR lower(COALESCE(vmr.email, '')) LIKE ${pPg}
          OR lower(vmr.id) LIKE ${pPg}
          OR lower(COALESCE(vmr.raw->>'majorCategory', '')) LIKE ${pPg}
          OR lower(COALESCE((vmr.raw->'minorCategories')::text, '')) LIKE ${pPg}
          OR lower(COALESCE(vmr.address, vmr.raw->>'city', vmr.raw->>'state', '')) LIKE ${pPg}
          OR lower(COALESCE(vmr.gstin, '')) LIKE ${pPg})`
      );
    } else {
      d1Clauses.push(
        `(lower(COALESCE(json_extract(raw, '$.name'), '')) LIKE ${pD1}
          OR lower(COALESCE(json_extract(raw, '$.contactPerson'), '')) LIKE ${pD1}
          OR lower(COALESCE(email, json_extract(raw, '$.email'), '')) LIKE ${pD1}
          OR lower(id) LIKE ${pD1}
          OR lower(COALESCE(major_category, json_extract(raw, '$.majorCategory'), '')) LIKE ${pD1}
          OR lower(COALESCE(json_extract(raw, '$.minorCategories'), '')) LIKE ${pD1}
          OR lower(COALESCE(json_extract(raw, '$.location'), json_extract(raw, '$.city'), json_extract(raw, '$.state'), '')) LIKE ${pD1}
          OR lower(COALESCE(json_extract(raw, '$.gstin'), json_extract(raw, '$.gst'), '')) LIKE ${pD1})`
      );
      pgClauses.push(
        `(lower(COALESCE(raw->>'name', '')) LIKE ${pPg}
          OR lower(COALESCE(raw->>'contactPerson', '')) LIKE ${pPg}
          OR lower(COALESCE(email, raw->>'email', '')) LIKE ${pPg}
          OR lower(id) LIKE ${pPg}
          OR lower(COALESCE(major_category, raw->>'majorCategory', '')) LIKE ${pPg}
          OR lower(COALESCE((raw->'minorCategories')::text, '')) LIKE ${pPg}
          OR lower(COALESCE(raw->>'location', raw->>'city', raw->>'state', '')) LIKE ${pPg}
          OR lower(COALESCE(raw->>'gstin', raw->>'gst', '')) LIKE ${pPg})`
      );
    }
  }
}

function buildBuyerVendorsFilterParts(scope, rawFilters = {}) {
  const filters = normalizeBuyerVendorFilters(rawFilters);
  const d1Branches = [];
  const d1Params = [];
  const pgClauses = [];
  const pgParams = [];

  if (scope.isGlobal) {
    const d1Extra = [];
    const pgExtra = [];
    appendVendorSqlFilters({
      targetType: 'vendors',
      filters,
      d1Clauses: d1Extra,
      d1Params,
      pgClauses: pgExtra,
      pgParams,
    });
    const d1Where = `WHERE ${GLOBAL_BUYER_UPLOADED_D1_WHERE}${d1Extra.length ? ` AND ${d1Extra.join(' AND ')}` : ''}`;
    const pgWhere = `WHERE ${GLOBAL_BUYER_UPLOADED_PG_WHERE}${pgExtra.length ? ` AND ${pgExtra.join(' AND ')}` : ''}`;
    return { d1Where, d1Params, pgWhere, pgParams, filters };
  }

  if (scope.ownerIds.length > 0) {
    const p1 = appendSequentialPlaceholders(d1Params, scope.ownerIds);
    const p2 = appendSequentialPlaceholders(d1Params, scope.ownerIds);
    const p3 = appendSequentialPlaceholders(d1Params, scope.ownerIds);
    d1Branches.push(
      `SELECT rowid FROM vendors WHERE lower(json_extract(raw, '$.buyerId')) IN (${p1})`,
      `SELECT rowid FROM vendors WHERE lower(json_extract(raw, '$.buyerAccountId')) IN (${p2})`,
      `SELECT rowid FROM vendors WHERE lower(json_extract(raw, '$.buyerEmail')) IN (${p3})`
    );

    const pgPlaceholder = appendSequentialPlaceholders(pgParams, scope.ownerIds);
    pgClauses.push(
      `lower(raw->>'buyerId') IN (${pgPlaceholder})`,
      `lower(raw->>'buyerAccountId') IN (${pgPlaceholder})`,
      `lower(raw->>'buyerEmail') IN (${pgPlaceholder})`
    );
  }

  if (scope.orgNames.length > 0 && scope.orgIds.length > 0) {
    const d1Placeholders = appendSequentialPlaceholders(d1Params, scope.orgNames);
    const d1OrgPlaceholders = appendSequentialPlaceholders(d1Params, scope.orgIds);
    d1Branches.push(
      `SELECT rowid FROM vendors
         WHERE json_valid(raw)
           AND json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL
           AND lower(json_extract(raw, '$.addedByBuyerCompany')) IN (${d1Placeholders})
           AND json_extract(raw, '$.buyerId') IS NULL
           AND json_extract(raw, '$.buyerAccountId') IS NULL
           AND json_extract(raw, '$.organizationId') IN (${d1OrgPlaceholders})`
    );

    const pgPlaceholders = appendSequentialPlaceholders(pgParams, scope.orgNames);
    const pgOrgPlaceholders = appendSequentialPlaceholders(pgParams, scope.orgIds);
    pgClauses.push(
      `(raw->>'addedByBuyerCompany' IS NOT NULL
        AND lower(raw->>'addedByBuyerCompany') IN (${pgPlaceholders})
        AND raw->>'buyerId' IS NULL
        AND raw->>'buyerAccountId' IS NULL
        AND raw->>'organizationId' IN (${pgOrgPlaceholders}))`
    );
  }

  if (d1Branches.length === 0) return null;

  const d1Extra = [];
  const pgExtra = [];
  appendVendorSqlFilters({
    targetType: 'vendors',
    filters,
    d1Clauses: d1Extra,
    d1Params,
    pgClauses: pgExtra,
    pgParams,
  });

  const d1Where = `WHERE rowid IN (${d1Branches.join(' UNION ')})
      AND json_valid(raw)
      AND COALESCE(json_extract(raw, '$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
      AND COALESCE(json_extract(raw, '$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
      AND lower(COALESCE(json_extract(raw, '$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')${d1Extra.length ? `\n      AND ${d1Extra.join('\n      AND ')}` : ''}`;

  const pgWhere = `WHERE (${pgClauses.join(' OR ')})
      AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
      AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
      AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')${pgExtra.length ? `\n      AND ${pgExtra.join('\n      AND ')}` : ''}`;

  return { d1Where, d1Params, pgWhere, pgParams, filters };
}

function buildBuyerVendorsCountStatement(scope, rawFilters = {}) {
  const parts = buildBuyerVendorsFilterParts(scope, rawFilters);
  if (!parts) return null;

  // For global (Admin/CM) scope without buyer-specific UNION filters, `id` is already
  // the primary key on `vendors`, so COUNT(*) avoids an unnecessary DISTINCT sort and
  // aligns with whole-table count queries.
  if (scope.isGlobal && !parts.filters.hasFilters) {
    const d1Text = `SELECT
        CAST(COUNT(*) AS INTEGER) AS total,
        CAST(SUM(CASE WHEN ${D1_VENDOR_INACTIVE_EXPR} THEN 1 ELSE 0 END) AS INTEGER) AS inactive_count
      FROM vendors
      ${parts.d1Where}`;

    const pgText = `SELECT
        CAST(COALESCE(SUM(CASE WHEN ${PG_VENDOR_INACTIVE_EXPR} THEN 1 ELSE 0 END), 0) AS INTEGER) AS inactive_count,
        COUNT(*)::int AS total FROM vendors
      ${parts.pgWhere}`;

    return { pgText, pgParams: parts.pgParams, d1Text, d1Params: parts.d1Params };
  }

  const d1Text = `SELECT
      CAST(COUNT(DISTINCT id) AS INTEGER) AS total,
      CAST(COUNT(DISTINCT CASE WHEN ${D1_VENDOR_INACTIVE_EXPR} THEN id END) AS INTEGER) AS inactive_count
    FROM vendors
    ${parts.d1Where}`;

  const pgText = `SELECT
      COUNT(DISTINCT id)::int AS total,
      COUNT(DISTINCT CASE WHEN ${PG_VENDOR_INACTIVE_EXPR} THEN id END)::int AS inactive_count
    FROM vendors
    ${parts.pgWhere}`;

  return { pgText, pgParams: parts.pgParams, d1Text, d1Params: parts.d1Params };
}

function buildUnpromotedMasterVendorsFilterParts(orgIds, rawFilters = {}) {
  if (!Array.isArray(orgIds) || orgIds.length === 0) return null;
  const filters = normalizeBuyerVendorFilters(rawFilters);
  const d1Params = [...orgIds];
  const pgParams = [...orgIds];
  const placeholders = orgIds.map((_, i) => `$${i + 1}`).join(', ');
  const d1Extra = [];
  const pgExtra = [];
  appendVendorSqlFilters({
    targetType: 'master',
    filters,
    d1Clauses: d1Extra,
    d1Params,
    pgClauses: pgExtra,
    pgParams,
  });

  const d1Where = `WHERE vmr.organization_id IN (${placeholders})
      AND EXISTS (
        SELECT 1 FROM vendor_ingestion_sessions vis
        WHERE vis.id = vmr.session_id
          AND vis.organization_id = vmr.organization_id
          AND vis.status NOT IN ('DRAFT', 'VENDOR_MASTER_STORED')
      )
      AND (
        vmr.email IS NULL OR TRIM(vmr.email) = '' OR NOT EXISTS (
          SELECT 1 FROM vendors v WHERE v.email = vmr.email COLLATE NOCASE
        )
      )
      AND (
        vmr.email IS NULL OR TRIM(vmr.email) = '' OR vmr.id = (
          SELECT vmr2.id
          FROM vendor_master_records vmr2
          WHERE vmr2.organization_id = vmr.organization_id
            AND lower(trim(vmr2.email)) = lower(trim(vmr.email))
            AND EXISTS (
              SELECT 1 FROM vendor_ingestion_sessions vis2
              WHERE vis2.id = vmr2.session_id
                AND vis2.organization_id = vmr2.organization_id
                AND vis2.status NOT IN ('DRAFT', 'VENDOR_MASTER_STORED')
            )
          ORDER BY vmr2.updated_at DESC, vmr2.source_row_number ASC, vmr2.id DESC
          LIMIT 1
        )
      )${d1Extra.length ? `\n      AND ${d1Extra.join('\n      AND ')}` : ''}`;

  const pgWhere = `WHERE vmr.organization_id IN (${placeholders})
      AND EXISTS (
        SELECT 1 FROM vendor_ingestion_sessions vis
        WHERE vis.id = vmr.session_id
          AND vis.organization_id = vmr.organization_id
          AND vis.status NOT IN ('DRAFT', 'VENDOR_MASTER_STORED')
      )
      AND (
        vmr.email IS NULL OR TRIM(vmr.email) = '' OR NOT EXISTS (
          SELECT 1 FROM vendors v WHERE lower(v.email) = lower(vmr.email)
        )
      )
      AND (
        vmr.email IS NULL OR TRIM(vmr.email) = '' OR vmr.id = (
          SELECT vmr2.id
          FROM vendor_master_records vmr2
          WHERE vmr2.organization_id = vmr.organization_id
            AND lower(trim(vmr2.email)) = lower(trim(vmr.email))
            AND EXISTS (
              SELECT 1 FROM vendor_ingestion_sessions vis2
              WHERE vis2.id = vmr2.session_id
                AND vis2.organization_id = vmr2.organization_id
                AND vis2.status NOT IN ('DRAFT', 'VENDOR_MASTER_STORED')
            )
          ORDER BY vmr2.updated_at DESC, vmr2.source_row_number ASC NULLS LAST, vmr2.id DESC
          LIMIT 1
        )
      )${pgExtra.length ? `\n      AND ${pgExtra.join('\n      AND ')}` : ''}`;

  return { d1Where, d1Params, pgWhere, pgParams, filters };
}

function buildUnpromotedMasterVendorsCountStatement(orgIds, rawFilters = {}) {
  const parts = buildUnpromotedMasterVendorsFilterParts(orgIds, rawFilters);
  if (!parts) return null;
  const d1Text = `SELECT
      CAST(COUNT(DISTINCT vmr.id) AS INTEGER) AS total,
      CAST(COUNT(DISTINCT CASE WHEN ${D1_MASTER_INACTIVE_EXPR} THEN vmr.id END) AS INTEGER) AS inactive_count
    FROM vendor_master_records vmr
    ${parts.d1Where}`;

  const pgText = `SELECT
      COUNT(DISTINCT vmr.id)::int AS total,
      COUNT(DISTINCT CASE WHEN ${PG_MASTER_INACTIVE_EXPR} THEN vmr.id END)::int AS inactive_count
    FROM vendor_master_records vmr
    ${parts.pgWhere}`;

  return { pgText, pgParams: parts.pgParams, d1Text, d1Params: parts.d1Params };
}

const PUBLIC_ACTIVE_D1_WHERE = `(source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
  AND json_extract(raw, '$.buyerId') IS NULL
  AND json_extract(raw, '$.buyerAccountId') IS NULL
  AND (status IS NULL OR upper(status) != 'INACTIVE')`;

const PUBLIC_ACTIVE_PG_WHERE = `(source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump'))
  AND raw->>'buyerId' IS NULL
  AND raw->>'buyerAccountId' IS NULL
  AND (status IS NULL OR upper(status) != 'INACTIVE')`;

/**
 * Counts buyer-uploaded vendors + public network vendor totals & category counts using indexed aggregates.
 * Returns { yourVendorsCount, yourVendorsActiveCount, yourVendorsInactiveCount, procucevNetworkVendorsCount, networkCategoryCounts, snapshotCutoffDate }.
 */
async function getBuyerVendorSummaryMetricsFromDB(scope, rawFilters = {}) {
  const filters = normalizeBuyerVendorFilters(rawFilters);
  const filterKey = `${filters.category.toLowerCase()}|${filters.status}|${filters.search.toLowerCase()}`;
  const cacheKey = `buyer_dashboard_vendor_counts:${scope.scopeKey}:${filterKey}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const [totalsSnapshot, categorySnapshot] = await Promise.all([
    typeof vendorStatSnapshotQueries.getVendorTotals === 'function'
      ? vendorStatSnapshotQueries.getVendorTotals()
      : Promise.resolve(null),
    typeof vendorStatSnapshotQueries.getPublicVendorCategoryCounts === 'function'
      ? vendorStatSnapshotQueries.getPublicVendorCategoryCounts({ activeOnly: true })
      : Promise.resolve(null),
  ]);

  const statements = [];
  const keys = [];

  if (scope.isGlobal) {
    if (!totalsSnapshot || filters.hasFilters) {
      const globalStmt = buildBuyerVendorsCountStatement(scope, filters);
      if (globalStmt) {
        statements.push(globalStmt);
        keys.push('globalBuyerUploaded');
      }
    }
  } else {
    const ownStmt = buildBuyerVendorsCountStatement(scope, filters);
    if (ownStmt) {
      statements.push(ownStmt);
      keys.push('ownVendors');
    }
    const masterStmt = buildUnpromotedMasterVendorsCountStatement(scope.orgIds, filters);
    if (masterStmt) {
      statements.push(masterStmt);
      keys.push('unpromotedMaster');
    }
  }

  if (!totalsSnapshot) {
    statements.push({
      pgText: `SELECT COUNT(*)::int AS total FROM vendors WHERE ${PUBLIC_ACTIVE_PG_WHERE}`,
      pgParams: [],
      d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors WHERE ${PUBLIC_ACTIVE_D1_WHERE}`,
      d1Params: [],
    });
    keys.push('publicActiveTotal');
  }

  if (!categorySnapshot) {
    statements.push({
      pgText: `SELECT lower(TRIM(major_category)) AS category_key, COUNT(*)::int AS cnt
        FROM vendors
        WHERE ${PUBLIC_ACTIVE_PG_WHERE} AND major_category IS NOT NULL AND TRIM(major_category) <> ''
        GROUP BY lower(TRIM(major_category))`,
      pgParams: [],
      d1Text: `SELECT lower(TRIM(major_category)) AS category_key, CAST(COUNT(*) AS INTEGER) AS cnt
        FROM vendors
        WHERE ${PUBLIC_ACTIVE_D1_WHERE} AND major_category IS NOT NULL AND TRIM(major_category) != ''
        GROUP BY category_key`,
      d1Params: [],
    });
    keys.push('publicCategories');
  }

  let results = [];
  if (statements.length > 0) {
    try {
      results = await runParallelStatements(statements);
    } catch (err) {
      // If unpromoted vendor_master_records query fails in a minimal schema, retry without it.
      const withoutMaster = statements.filter((_, idx) => keys[idx] !== 'unpromotedMaster');
      const keysWithoutMaster = keys.filter((k) => k !== 'unpromotedMaster');
      if (withoutMaster.length < statements.length) {
        logger.warn('Unpromoted master vendor count skipped; retrying core vendor count queries', {
          error: err.message,
        }, 'BUYER_DASHBOARD_QUERIES');
        results = withoutMaster.length > 0 ? await runParallelStatements(withoutMaster) : [];
        keys.length = 0;
        keys.push(...keysWithoutMaster);
      } else {
        throw err;
      }
    }
  }

  const byKey = new Map();
  keys.forEach((key, idx) => {
    byKey.set(key, results[idx]?.rows || []);
  });

  let yourVendorsCount = 0;
  let yourVendorsInactiveCount = 0;
  if (scope.isGlobal) {
    if (!filters.hasFilters && totalsSnapshot) {
      yourVendorsCount = Number(totalsSnapshot.buyerUploaded) || 0;
    } else {
      const globalRow = byKey.get('globalBuyerUploaded')?.[0] || {};
      yourVendorsCount = Number(globalRow.total) || 0;
      yourVendorsInactiveCount = Math.min(yourVendorsCount, Number(globalRow.inactive_count) || 0);
    }
  } else {
    const ownRow = byKey.get('ownVendors')?.[0] || {};
    const masterRow = byKey.get('unpromotedMaster')?.[0] || {};
    const ownCount = Number(ownRow.total) || 0;
    const unpromotedCount = Number(masterRow.total) || 0;
    yourVendorsCount = ownCount + unpromotedCount;
    yourVendorsInactiveCount = Math.min(
      yourVendorsCount,
      (Number(ownRow.inactive_count) || 0) + (Number(masterRow.inactive_count) || 0)
    );
  }
  const yourVendorsActiveCount = Math.max(0, yourVendorsCount - yourVendorsInactiveCount);

  const procucevNetworkVendorsCount = totalsSnapshot
    ? Number(totalsSnapshot.publicActive ?? totalsSnapshot.networkSuppliers) || 0
    : Number(byKey.get('publicActiveTotal')?.[0]?.total) || 0;

  let networkCategoryCounts = {};
  if (categorySnapshot && typeof categorySnapshot === 'object') {
    networkCategoryCounts = categorySnapshot;
  } else {
    for (const row of byKey.get('publicCategories') || []) {
      const catKey = normalizeLower(row.category_key);
      const cnt = Number(row.cnt) || 0;
      if (catKey && cnt > 0) {
        networkCategoryCounts[catKey] = (networkCategoryCounts[catKey] || 0) + cnt;
      }
    }
  }

  const payload = {
    yourVendorsCount,
    yourVendorsActiveCount,
    yourVendorsInactiveCount,
    procucevNetworkVendorsCount,
    networkCategoryCounts,
    snapshotCutoffDate: totalsSnapshot?.cutoffDate || null,
  };

  queryCache.set(cacheKey, [], payload, {
    tag: 'buyer_vendors',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS,
  });

  return payload;
}

function mapCanonicalMasterRowToVendor(row, scope) {
  const rawParsed = parseJsonSafe(row.raw, {}) || {};
  const rawMeta = typeof clearDummyPanFields === 'function' ? clearDummyPanFields({ ...rawParsed }) : rawParsed;
  const address = normalizeText(row.address) || normalizeText(rawMeta.address) || normalizeText(rawMeta.location);
  const loc = typeof resolveVendorLocationFields === 'function'
    ? resolveVendorLocationFields({
        address,
        city: normalizeText(row.city || rawMeta.city),
        state: normalizeText(row.state || rawMeta.state),
        pincode: normalizeText(row.pincode || rawMeta.pincode),
      })
    : {
        location: address,
        city: normalizeText(row.city || rawMeta.city),
        state: normalizeText(row.state || rawMeta.state),
        pincode: normalizeText(row.pincode || rawMeta.pincode),
      };
  const rawMajor = normalizeText(row.majorCategory || rawMeta.majorCategory);
  const majorCategory = rawMajor && (!isPlaceholderVendorCategory || !isPlaceholderVendorCategory(rawMajor)) ? rawMajor : '';
  const rawMinors = Array.isArray(row.minorCategories)
    ? row.minorCategories
    : Array.isArray(rawMeta.minorCategories)
      ? rawMeta.minorCategories
      : Array.isArray(row.clientMappedCategories)
        ? row.clientMappedCategories
        : Array.isArray(rawMeta.clientMappedCategories)
          ? rawMeta.clientMappedCategories
          : [];
  const minorCategories = typeof normalizeVendorCategoryList === 'function'
    ? normalizeVendorCategoryList(rawMinors)
    : rawMinors.filter(Boolean);
  const gstin = normalizeText(row.gstin || rawMeta.gstin || rawMeta.gstNumber || rawMeta.gst).toUpperCase() || null;
  const parsedRating = Number(row.rating);
  const effectiveStatus = rawMeta.status ?? row.status;
  const effectiveIsActive = rawMeta.isActive ?? row.isActive;
  const effectiveDisabled = rawMeta.disabled ?? row.disabled;
  const isInactive =
    String(effectiveStatus || '').trim().toUpperCase() === 'INACTIVE' ||
    effectiveIsActive === false ||
    effectiveIsActive === 0 ||
    effectiveIsActive === '0' ||
    effectiveIsActive === 'false' ||
    effectiveDisabled === true ||
    effectiveDisabled === 1 ||
    effectiveDisabled === '1' ||
    effectiveDisabled === 'true';

  const rowOrgId = row.organization_id || row.organizationId || null;
  const attributedBuyerId = scope?.rfqBuyerIds?.[0] || scope?.ownerIds?.[0] || rowOrgId || null;
  const email = normalizeText(row.email) || null;
  const vendorCode = normalizeText(row.vendor_code || row.vendorCode) || null;
  const companyName = normalizeText(row.company_name || row.companyName) || email || vendorCode || 'Supplier';

  return {
    id: `v-master-${row.id}`,
    masterRecordId: row.id,
    vendorCode,
    name: companyName,
    companyName,
    email,
    contactPerson: normalizeText(row.contact_person || row.contactPerson) || null,
    phone: normalizeText(row.phone) || null,
    location: loc.location || address || null,
    city: loc.city || null,
    state: loc.state || null,
    pincode: loc.pincode || null,
    gstin,
    gst: gstin,
    majorCategory,
    minorCategories,
    clientMappedCategories: [...minorCategories],
    vendorSelectedCategories: [],
    rating: row.rating !== null && row.rating !== undefined && row.rating !== '' && Number.isFinite(parsedRating)
      ? parsedRating
      : null,
    score: null,
    evaluated: false,
    hasRecord: true,
    isExistingInDatabase: true,
    status: isInactive
      ? 'INACTIVE'
      : rawMeta.evaluationRequested
        ? (effectiveStatus || 'PENDING EVALUATION')
        : (effectiveStatus && effectiveStatus !== 'PENDING EVALUATION' && effectiveStatus !== 'REGISTERED / NOT EVALUATED'
            ? effectiveStatus
            : 'NOT EVALUATED'),
    ...(isInactive
      ? {
          isActive: false,
          disabled: true,
          ...(rawMeta.previousStatus ? { previousStatus: rawMeta.previousStatus } : {}),
          ...(rawMeta.disabledAt ? { disabledAt: rawMeta.disabledAt } : {}),
          ...(rawMeta.disabledBy ? { disabledBy: rawMeta.disabledBy } : {}),
        }
      : { isActive: true, disabled: false }),
    source: 'vendor_master_ingestion',
    isBuyerUploaded: true,
    organizationId: rowOrgId,
    buyerId: attributedBuyerId,
    buyerAccountId: attributedBuyerId,
    buyerEmail: scope?.buyerAccount?.corporateEmail || null,
    addedByBuyerCompany: scope?.buyerAccount?.organizationName || scope?.orgNames?.[0] || null,
    ...(normalizeText(rawMeta.country) ? { country: normalizeText(rawMeta.country) } : {}),
    ...(normalizeText(rawMeta.factoryAddress) ? { factoryAddress: normalizeText(rawMeta.factoryAddress) } : {}),
    ...(normalizeText(rawMeta.website) ? { website: normalizeText(rawMeta.website) } : {}),
    ...(normalizeText(rawMeta.contactDesignation) ? { contactDesignation: normalizeText(rawMeta.contactDesignation) } : {}),
    ...(Array.isArray(rawMeta.products) && rawMeta.products.length > 0 ? { products: rawMeta.products } : {}),
    ...(normalizeText(rawMeta.pan || rawMeta.panNumber) ? { pan: normalizeText(rawMeta.pan || rawMeta.panNumber) } : {}),
    ...(normalizeText(rawMeta.msme) ? { msme: normalizeText(rawMeta.msme) } : {}),
    ...(normalizeText(rawMeta.annualTurnover) ? { annualTurnover: normalizeText(rawMeta.annualTurnover) } : {}),
    ...(rawMeta.latestRatingRevision && typeof rawMeta.latestRatingRevision === 'object'
      ? { latestRatingRevision: rawMeta.latestRatingRevision }
      : {}),
    createdAt: row.created_at || row.createdAt || null,
    updatedAt: row.updated_at || row.updatedAt || null,
  };
}

/**
 * Single canonical DB query returning both the buyer-owned vendor rows AND exact count totals
 * using the exact same SQL predicates as `getBuyerVendorSummaryMetricsFromDB`.
 * Ensures Vendor Directory totals, Select All, and Suppliers (`Your Vendors`) are always identical.
 */
async function getCanonicalBuyerUploadedVendorsPageFromDB(
  scope,
  { category = '', status = '', search = '', limit = 500, offset = 0, skipCount = false } = {}
) {
  const filters = normalizeBuyerVendorFilters({ category, status, search });
  const safeLimit = Number.isInteger(Number(limit)) && Number(limit) > 0 ? Math.min(Number(limit), 1000) : 500;
  const safeOffset = Number.isInteger(Number(offset)) && Number(offset) >= 0 ? Number(offset) : 0;
  const maxFetch = Math.min(1000, safeOffset + safeLimit);

  const vendorParts = buildBuyerVendorsFilterParts(scope, filters);
  const masterParts = !scope.isGlobal
    ? buildUnpromotedMasterVendorsFilterParts(scope.orgIds, filters)
    : null;

  if (!vendorParts && !masterParts) {
    return { rows: [], total: 0, activeCount: 0, inactiveCount: 0 };
  }

  const statements = [];
  const keys = [];

  if (!skipCount) {
    if (vendorParts) {
      statements.push(buildBuyerVendorsCountStatement(scope, filters));
      keys.push('ownCount');
    }
    if (masterParts) {
      statements.push(buildUnpromotedMasterVendorsCountStatement(scope.orgIds, filters));
      keys.push('masterCount');
    }
  }

  if (vendorParts) {
    const d1Params = [...vendorParts.d1Params, maxFetch];
    const pgParams = [...vendorParts.pgParams, maxFetch];
    statements.push({
      d1Text: `SELECT id, status, source, major_category, created_at, updated_at, raw
        FROM vendors
        ${vendorParts.d1Where}
        ORDER BY created_at DESC
        LIMIT $${d1Params.length}`,
      d1Params,
      pgText: `SELECT id, status, source, major_category, created_at, updated_at, raw
        FROM vendors
        ${vendorParts.pgWhere}
        ORDER BY created_at DESC
        LIMIT $${pgParams.length}`,
      pgParams,
    });
    keys.push('ownRows');
  }

  if (masterParts) {
    const d1Params = [...masterParts.d1Params, maxFetch];
    const pgParams = [...masterParts.pgParams, maxFetch];
    statements.push({
      d1Text: `SELECT vmr.id, vmr.session_id, vmr.organization_id, vmr.vendor_code, vmr.company_name,
          vmr.contact_person, vmr.email, vmr.phone, vmr.address, vmr.gstin, vmr.rating,
          vmr.created_at, vmr.updated_at, vmr.raw
        FROM vendor_master_records vmr
        ${masterParts.d1Where}
        ORDER BY vmr.updated_at DESC, vmr.source_row_number ASC
        LIMIT $${d1Params.length}`,
      d1Params,
      pgText: `SELECT vmr.id, vmr.session_id, vmr.organization_id, vmr.vendor_code, vmr.company_name,
          vmr.contact_person, vmr.email, vmr.phone, vmr.address, vmr.gstin, vmr.rating,
          vmr.created_at, vmr.updated_at, vmr.raw
        FROM vendor_master_records vmr
        ${masterParts.pgWhere}
        ORDER BY vmr.updated_at DESC, vmr.source_row_number ASC NULLS LAST
        LIMIT $${pgParams.length}`,
      pgParams,
    });
    keys.push('masterRows');
  }

  let results = [];
  if (statements.length > 0) {
    try {
      results = await runParallelStatements(statements);
    } catch (err) {
      const withoutMaster = statements.filter((_, idx) => keys[idx] !== 'masterCount' && keys[idx] !== 'masterRows');
      const keysWithoutMaster = keys.filter((k) => k !== 'masterCount' && k !== 'masterRows');
      if (withoutMaster.length < statements.length) {
        logger.warn('Unpromoted master vendor query skipped; retrying core buyer vendors query', {
          error: err.message,
        }, 'BUYER_DASHBOARD_QUERIES');
        results = withoutMaster.length > 0 ? await runParallelStatements(withoutMaster) : [];
        keys.length = 0;
        keys.push(...keysWithoutMaster);
      } else {
        throw err;
      }
    }
  }

  const byKey = new Map();
  keys.forEach((key, idx) => {
    byKey.set(key, results[idx]?.rows || []);
  });

  const ownRowsRaw = byKey.get('ownRows') || [];
  const masterRowsRaw = byKey.get('masterRows') || [];

  const parseVendorFn = typeof domainQueries.parseVendorRaw === 'function'
    ? domainQueries.parseVendorRaw
    : (rawVal) => {
        const parsed = parseJsonSafe(rawVal, null);
        if (!parsed || typeof parsed !== 'object') return null;
        delete parsed.tempPassword;
        return typeof clearDummyPanFields === 'function' ? clearDummyPanFields(parsed) : parsed;
      };

  const mappedOwn = [];
  const seenOwnIds = new Set();
  for (const row of ownRowsRaw) {
    const parsed = parseVendorFn(row.raw);
    if (!parsed) continue;
    const vid = parsed.id || row.id;
    if (vid) {
      if (seenOwnIds.has(vid)) continue;
      seenOwnIds.add(vid);
      parsed.id = vid;
    }
    if (row.status && !parsed.status) parsed.status = row.status;
    if (row.source && !parsed.source) parsed.source = row.source;
    if (row.major_category && !parsed.majorCategory) parsed.majorCategory = row.major_category;
    if (row.created_at && !parsed.created_at) parsed.created_at = row.created_at;
    if (row.created_at && !parsed.createdAt) parsed.createdAt = row.created_at;
    if (row.updated_at && !parsed.updated_at) parsed.updated_at = row.updated_at;
    mappedOwn.push(parsed);
  }

  const mappedMaster = masterRowsRaw.map((row) => mapCanonicalMasterRowToVendor(row, scope));
  const combined = [...mappedOwn, ...mappedMaster].sort((a, b) => {
    const aTs = String(a?.createdAt || a?.created_at || a?.updatedAt || '');
    const bTs = String(b?.createdAt || b?.created_at || b?.updatedAt || '');
    if (bTs !== aTs) return bTs > aTs ? 1 : -1;
    return 0;
  });

  let total = combined.length;
  let inactiveCount = 0;
  if (!skipCount) {
    const ownCountRow = byKey.get('ownCount')?.[0] || {};
    const masterCountRow = byKey.get('masterCount')?.[0] || {};
    total = (Number(ownCountRow.total) || 0) + (Number(masterCountRow.total) || 0);
    inactiveCount = Math.min(
      total,
      (Number(ownCountRow.inactive_count) || 0) + (Number(masterCountRow.inactive_count) || 0)
    );
  } else {
    for (const v of combined) {
      const inactive =
        String(v?.status || '').toUpperCase() === 'INACTIVE' ||
        v?.isActive === false ||
        v?.disabled === true;
      if (inactive) inactiveCount += 1;
    }
  }
  const activeCount = Math.max(0, total - inactiveCount);
  const slicedRows = combined.slice(safeOffset, safeOffset + safeLimit);

  return {
    rows: slicedRows,
    total,
    activeCount,
    inactiveCount,
  };
}

function buildRfqScopeFilter(scope, { excludeCancelled = false, category = '', sourcingMode = '', startDate = '', endDate = '' } = {}) {
  const d1Params = [];
  const pgParams = [];
  const d1WhereParts = [];
  const pgWhereParts = [];

  if (!scope.isGlobal) {
    if (scope.rfqBuyerIds.length === 0) {
      return { emptyScope: true };
    }
    const pD1Acct = appendSequentialPlaceholders(d1Params, scope.rfqBuyerIds);
    const pD1Buyer = appendSequentialPlaceholders(d1Params, scope.rfqBuyerIds);
    d1Params.push(JSON.stringify(scope.rfqBuyerIds));
    const pD1SharedJson = `$${d1Params.length}`;
    const pPg = appendSequentialPlaceholders(pgParams, scope.rfqBuyerIds);

    d1WhereParts.push(
      `(json_extract(raw, '$.buyerAccountId') IN (${pD1Acct})
        OR json_extract(raw, '$.buyerId') IN (${pD1Buyer})
        OR (json_extract(raw, '$.sharedBuyerAccountIds') IS NOT NULL
          AND json_extract(raw, '$.sharedBuyerAccountIds') > ''
          AND EXISTS (SELECT 1 FROM json_each(raw, '$.sharedBuyerAccountIds') WHERE json_each.value IN (SELECT value FROM json_each(${pD1SharedJson})))))`
    );

    pgWhereParts.push(
      `(raw->>'buyerAccountId' IN (${pPg})
        OR raw->>'buyerId' IN (${pPg})
        OR EXISTS (
          SELECT 1 FROM jsonb_array_elements_text(
            CASE WHEN jsonb_typeof(raw->'sharedBuyerAccountIds') = 'array' THEN raw->'sharedBuyerAccountIds' ELSE '[]'::jsonb END
          ) AS sb(val) WHERE sb.val IN (${pPg})
        ))`
    );
  }

  if (excludeCancelled) {
    d1WhereParts.push(`upper(COALESCE(status, json_extract(raw, '$.status'), '')) != 'CANCELLED'`);
    pgWhereParts.push(`upper(COALESCE(status, raw->>'status', '')) != 'CANCELLED'`);
  }

  const cleanCat = normalizeText(category);
  if (cleanCat && cleanCat.toLowerCase() !== 'all' && cleanCat.toLowerCase() !== 'all categories') {
    d1Params.push(cleanCat);
    pgParams.push(cleanCat);
    d1WhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(json_extract(raw, '$.division')), ''), NULLIF(TRIM(category), ''), NULLIF(TRIM(json_extract(raw, '$.category')), ''), '')) = lower($${d1Params.length})`
    );
    pgWhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(raw->>'division'), ''), NULLIF(TRIM(category), ''), NULLIF(TRIM(raw->>'category'), ''), '')) = lower($${pgParams.length})`
    );
  }

  const cleanMode = normalizeLower(sourcingMode);
  if (ALLOWED_SOURCING_MODE_FILTER.has(cleanMode)) {
    d1Params.push(cleanMode);
    pgParams.push(cleanMode);
    d1WhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(sourcing_mode), ''), NULLIF(TRIM(json_extract(raw, '$.sourcingMode')), ''), '')) = $${d1Params.length}`
    );
    pgWhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(sourcing_mode), ''), NULLIF(TRIM(raw->>'sourcingMode'), ''), '')) = $${pgParams.length}`
    );
  }

  if (startDate) {
    const startMs = new Date(startDate).getTime();
    if (!Number.isNaN(startMs)) {
      const startIso = new Date(startMs).toISOString();
      d1Params.push(startIso);
      pgParams.push(startIso);
      d1WhereParts.push(`created_at >= $${d1Params.length}`);
      pgWhereParts.push(`created_at >= $${pgParams.length}`);
    }
  }

  if (endDate) {
    const endMs = new Date(endDate).getTime();
    if (!Number.isNaN(endMs)) {
      const endIso = new Date(endMs).toISOString();
      d1Params.push(endIso);
      pgParams.push(endIso);
      d1WhereParts.push(`created_at <= $${d1Params.length}`);
      pgWhereParts.push(`created_at <= $${pgParams.length}`);
    }
  }

  const d1Where = d1WhereParts.length > 0 ? `WHERE ${d1WhereParts.join(' AND ')}` : '';
  const pgWhere = pgWhereParts.length > 0 ? `WHERE ${pgWhereParts.join(' AND ')}` : '';
  const d1OrderBy = scope.isGlobal ? 'ORDER BY created_at DESC' : 'ORDER BY +created_at DESC';

  return {
    emptyScope: false,
    d1Where,
    pgWhere,
    d1Params,
    pgParams,
    d1OrderBy,
  };
}

function isBuyerOwnedRfqEntry(entry, rfqSourcingMode = '') {
  if (!entry || typeof entry !== 'object') {
    return normalizeLower(rfqSourcingMode) === 'mode_1';
  }
  const cat = normalizeLower(entry.vendorCategory || entry.category);
  if (cat === 'client list') return true;
  if (cat === 'procucev network' || cat === 'procucev - ai rec') return false;
  if (entry.isOwnVendor === true || entry.isBuyerUploaded === true) return true;
  if (entry.isProcucevNetwork === true || entry.isBuyerUploaded === false) return false;
  if (entry.buyerId || entry.buyerAccountId || entry.addedByBuyerCompany) return true;
  const src = normalizeLower(entry.source);
  if (BUYER_SOURCE_KEYS.has(src)) return true;
  if (NETWORK_SOURCE_KEYS.has(src)) return false;
  return normalizeLower(rfqSourcingMode) === 'mode_1';
}

function isRfqQuotesSealedForBuyer(row) {
  const mode = normalizeLower(row.sourcing_mode || row.sourcingMode);
  const rfqShape = {
    status: row.status,
    poFinalised: Boolean(row.po_finalised === 1 || row.po_finalised === true || row.po_finalised === 'true'),
    poNumber: row.po_number || null,
    createdAt: row.created_at,
    closingDeadline: row.closing_deadline,
    quotesHidden: row.quotes_hidden === 1 || row.quotes_hidden === true || row.quotes_hidden === 'true',
  };
  if (isRfqConcluded(rfqShape)) return false;
  if (mode === 'mode_0' || mode === 'v0' || mode === 'version_0') return true;
  const windowEndMs = resolveRfqBiddingWindowEndMs(rfqShape);
  if (windowEndMs > 0) return Date.now() < windowEndMs;
  return rfqShape.quotesHidden;
}

function dedupeVendorEntries(list) {
  const seen = new Set();
  const result = [];
  for (const item of list) {
    if (!item) continue;
    if (typeof item === 'string') {
      const k = item.trim().toLowerCase();
      if (k && !seen.has(k)) {
        seen.add(k);
        result.push({ id: item });
      }
      continue;
    }
    if (typeof item !== 'object') continue;
    const key = normalizeLower(
      item.vendorId || item.id || item.email || item.vendorEmail || item.corporateEmail || item.vendorName || item.name || item.companyName
    );
    if (key) {
      if (seen.has(key)) continue;
      seen.add(key);
    }
    result.push(item);
  }
  return result;
}

function computeRowInvitedCounts(row, visibleQuotes) {
  const invitedRaw = parseJsonSafe(row.invited_vendors_json, null);
  const assignedRaw = parseJsonSafe(row.assigned_vendors_json, null);
  const followUpVendorsRaw = parseJsonSafe(row.follow_up_vendors_json, null);

  let roster = [];
  if (Array.isArray(invitedRaw) && invitedRaw.length > 0) {
    roster = dedupeVendorEntries(invitedRaw);
  } else if (Array.isArray(assignedRaw) && assignedRaw.length > 0) {
    roster = dedupeVendorEntries(assignedRaw);
  } else if (Array.isArray(followUpVendorsRaw) && followUpVendorsRaw.length > 0) {
    roster = dedupeVendorEntries(followUpVendorsRaw);
  }

  let yourVendorsInvited = 0;
  let procucevVendorsInvited = 0;

  if (roster.length > 0) {
    for (const entry of roster) {
      if (isBuyerOwnedRfqEntry(entry, row.sourcing_mode)) {
        yourVendorsInvited += 1;
      } else {
        procucevVendorsInvited += 1;
      }
    }
    return { yourVendorsInvited, procucevVendorsInvited };
  }

  const empanelled = Number(row.empanelled_vendors_count) || 0;
  const network = Number(row.procucev_vendor_count) || 0;
  if (empanelled > 0 || network > 0) {
    return { yourVendorsInvited: empanelled, procucevVendorsInvited: network };
  }

  const vendorIdsRaw = parseJsonSafe(row.vendor_ids_json, null);
  const fallbackTotal =
    Number(row.follow_up_total_invited) ||
    (Array.isArray(vendorIdsRaw) ? vendorIdsRaw.length : 0) ||
    visibleQuotes.length;
  if (normalizeLower(row.sourcing_mode) === 'mode_1') {
    yourVendorsInvited = fallbackTotal;
  } else {
    procucevVendorsInvited = fallbackTotal;
  }
  return { yourVendorsInvited, procucevVendorsInvited };
}

/**
 * Computes authoritative quote counts & own-vs-network attribution for one RFQ row.
 * Quote counts remain accurate across all sourcing modes (including Mode 0 and 48h-sealed RFQs)
 * while commercial quote pricing visibility continues to be gated by isRfqQuotesSealedForBuyer.
 */
function computeRfqQuoteStats(row) {
  const parsedQuotes = parseJsonSafe(row.quotes_json, []);
  const quotes = Array.isArray(parsedQuotes)
    ? parsedQuotes.filter((q) => q && typeof q === 'object')
    : [];
  const storedCount = Math.max(0, Number(row.quotes_count) || 0);
  const effectiveQuotesCount = Math.max(quotes.length, storedCount);
  const isOwnMode = normalizeLower(row.sourcing_mode) === 'mode_1';

  let ownQuotes = 0;
  let networkQuotes = 0;
  for (const q of quotes) {
    if (isBuyerOwnedRfqEntry(q, row.sourcing_mode)) {
      ownQuotes += 1;
    } else {
      networkQuotes += 1;
    }
  }
  const remainder = effectiveQuotesCount - quotes.length;
  if (remainder > 0) {
    if (isOwnMode) ownQuotes += remainder;
    else networkQuotes += remainder;
  }

  return {
    quotes,
    effectiveQuotesCount,
    ownQuotes,
    networkQuotes,
    sealed: isRfqQuotesSealedForBuyer(row),
  };
}

/**
 * Shared single-source-of-truth RFQ aggregation over scoped RFQ rows.
 * Drives Overview KPIs/funnel, Suppliers tab counts/breakdowns, and RFQ Portfolio Summary.
 */
function aggregateBuyerRfqRows(rows = []) {
  const list = Array.isArray(rows) ? rows : [];
  let activeRfqsCount = 0;
  let chasingActiveCount = 0;
  let readyCount = 0;
  let quotedCount = 0;
  let firstQuoteCount = 0;
  let multipleQuotesCount = 0;
  let totalQuotes = 0;
  let yourQuotesReceived = 0;
  let procucevQuotesSourced = 0;
  let yourVendorsInvited = 0;
  let procucevVendorsInvited = 0;
  let totalInvited = 0;
  let totalResponded = 0;
  let sentCount = 0;
  let poCount = 0;
  let singleSourceRfqs = 0;
  let timesL1Own = 0;
  let timesL1Network = 0;
  let totalBudget = 0;
  let totalLineItems = 0;

  const rfqCategoryCounts = {};
  const invitedCategoryCounts = {};
  const rfqInvitedBreakdown = [];
  const byStatus = {};
  const bySourcingMode = {};
  const bySource = {};
  const categoryBuckets = new Map();
  const distinctCategoryCounts = new Map();
  const priceSpreadRows = [];

  const nowMs = Date.now();
  const dayMs = 86400000;
  let age0to3 = 0;
  let age4to7 = 0;
  let age8to14 = 0;
  let age15Plus = 0;
  let deadlinesNext48h = 0;
  let expiringThisWeekCount = 0;
  let firstQuoteHoursSum = 0;
  let firstQuoteSamples = 0;
  let cycleDaysSum = 0;
  let cycleSamples = 0;
  let totalSpendAmount = 0;
  let totalSpreadAmount = 0;

  for (const row of list) {
    if (!row) continue;
    activeRfqsCount += 1;

    const chasingActive =
      row.chasing_active === true || row.chasing_active === 1 || row.chasing_active === 'true';
    if (chasingActive) chasingActiveCount += 1;

    const statusKey = normalizeText(row.status) || 'Unknown';
    byStatus[statusKey] = (byStatus[statusKey] || 0) + 1;

    const modeKey = normalizeText(row.sourcing_mode) || 'unspecified';
    bySourcingMode[modeKey] = (bySourcingMode[modeKey] || 0) + 1;

    const sourceKey = normalizeText(row.source) || 'unspecified';
    bySource[sourceKey] = (bySource[sourceKey] || 0) + 1;

    const rowBudget = Number(row.budget) || 0;
    totalBudget += rowBudget;

    const lineItemsCount = Number(row.line_items_count);
    if (Number.isFinite(lineItemsCount) && lineItemsCount >= 0) {
      totalLineItems += lineItemsCount;
    }

    const rfqCat = normalizeText(row.division) || normalizeText(row.category) || 'Others';
    rfqCategoryCounts[rfqCat] = (rfqCategoryCounts[rfqCat] || 0) + 1;

    const rawCat = normalizeText(row.category);
    if (rawCat) {
      distinctCategoryCounts.set(rawCat, (distinctCategoryCounts.get(rawCat) || 0) + 1);
    }

    const { quotes, effectiveQuotesCount, ownQuotes, networkQuotes, sealed } = computeRfqQuoteStats(row);

    if (effectiveQuotesCount >= 3) readyCount += 1;
    else if (effectiveQuotesCount > 0) quotedCount += 1;
    if (effectiveQuotesCount >= 1) firstQuoteCount += 1;
    if (effectiveQuotesCount >= 2) multipleQuotesCount += 1;
    if (effectiveQuotesCount === 1) singleSourceRfqs += 1;

    totalQuotes += effectiveQuotesCount;
    yourQuotesReceived += ownQuotes;
    procucevQuotesSourced += networkQuotes;

    if (row.status !== 'Parsing') sentCount += 1;
    if (row.status === 'PO Generated' || row.status === 'AI Recommended') poCount += 1;

    const visibleQuotes = sealed ? [] : quotes;
    const { yourVendorsInvited: ownInv, procucevVendorsInvited: netInv } = computeRowInvitedCounts(row, quotes);
    yourVendorsInvited += ownInv;
    procucevVendorsInvited += netInv;

    const rowInvitedSum = ownInv + netInv;
    const rowInvited = rowInvitedSum > 0 ? rowInvitedSum : (Number(row.follow_up_total_invited) || 0);
    totalInvited += rowInvited;
    totalResponded += Math.max(Number(row.follow_up_responded_count) || 0, effectiveQuotesCount);

    if (rowInvitedSum > 0) {
      invitedCategoryCounts[rfqCat] = (invitedCategoryCounts[rfqCat] || 0) + rowInvitedSum;
    }

    rfqInvitedBreakdown.push({
      rfqId: row.id,
      rfqNumber: row.rfq_number || row.id,
      title: normalizeText(row.title) || row.rfq_number || row.id,
      category: rfqCat,
      yourVendorsInvited: ownInv,
      procucevVendorsInvited: netInv,
    });

    let minQuote = Infinity;
    let maxQuote = -Infinity;
    let minQuoteIsOwn = true;
    let validQuoteAmounts = 0;

    for (const q of visibleQuotes) {
      const isOwn = isBuyerOwnedRfqEntry(q, row.sourcing_mode);
      const amt = Number(q.totalPrice ?? q.subtotal ?? q.amount ?? 0);
      if (Number.isFinite(amt) && amt > 0) {
        validQuoteAmounts += 1;
        if (amt < minQuote) {
          minQuote = amt;
          minQuoteIsOwn = isOwn;
        }
        if (amt > maxQuote) maxQuote = amt;
      }
    }

    let l1Amount = null;
    if (validQuoteAmounts > 0 && Number.isFinite(minQuote)) {
      l1Amount = minQuote;
      const spreadAmount = Math.max(0, maxQuote - minQuote);
      const spreadPercent = maxQuote > 0 ? Math.round((spreadAmount / maxQuote) * 100) : 0;
      totalSpreadAmount += spreadAmount;
      if (minQuoteIsOwn) timesL1Own += 1;
      else timesL1Network += 1;

      priceSpreadRows.push({
        id: row.id,
        rfqTitle: normalizeText(row.title) || row.rfq_number || row.id,
        rfqNumber: row.rfq_number || row.id,
        createdDate: formatDisplayDate(row.created_at),
        quotesCount: validQuoteAmounts,
        l1Quote: minQuote,
        highestQuote: maxQuote,
        spreadAmount,
        spreadPercent,
        category: normalizeText(row.category) || 'General',
      });
    }

    totalSpendAmount += l1Amount !== null ? l1Amount : rowBudget;

    const overviewCatKey = normalizeText(row.category) || 'General';
    const catBucket = categoryBuckets.get(overviewCatKey) || { count: 0, budgetSum: 0 };
    catBucket.count += 1;
    catBucket.budgetSum += rowBudget;
    categoryBuckets.set(overviewCatKey, catBucket);

    const createdMs = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
    if (!Number.isNaN(createdMs)) {
      const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / dayMs));
      if (ageDays <= 3) age0to3 += 1;
      else if (ageDays <= 7) age4to7 += 1;
      else if (ageDays <= 14) age8to14 += 1;
      else age15Plus += 1;

      const firstQuoteRaw = visibleQuotes[0];
      const firstQuoteTs = firstQuoteRaw?.createdAt || firstQuoteRaw?.submittedAt;
      const firstQuoteAt = firstQuoteTs ? new Date(firstQuoteTs).getTime() : Number.NaN;
      if (!Number.isNaN(firstQuoteAt) && firstQuoteAt >= createdMs) {
        firstQuoteHoursSum += (firstQuoteAt - createdMs) / 3600000;
        firstQuoteSamples += 1;
      }

      if (row.status === 'PO Generated' || row.status === 'Closed') {
        const endMs = row.updated_at ? new Date(row.updated_at).getTime() : nowMs;
        if (!Number.isNaN(endMs) && endMs >= createdMs) {
          cycleDaysSum += (endMs - createdMs) / dayMs;
          cycleSamples += 1;
        }
      }
    } else {
      age0to3 += 1;
    }

    const deadlineMs = row.target_delivery_date ? new Date(row.target_delivery_date).getTime() : Number.NaN;
    if (!Number.isNaN(deadlineMs) && deadlineMs >= nowMs) {
      if (deadlineMs - nowMs <= 2 * dayMs) deadlinesNext48h += 1;
      if (deadlineMs - nowMs <= 7 * dayMs) expiringThisWeekCount += 1;
    }
  }

  rfqInvitedBreakdown.sort(
    (a, b) => (b.yourVendorsInvited + b.procucevVendorsInvited) - (a.yourVendorsInvited + a.procucevVendorsInvited)
  );
  priceSpreadRows.sort((a, b) => b.spreadAmount - a.spreadAmount);

  const awaitingCount = Math.max(0, activeRfqsCount - readyCount - quotedCount);

  return {
    activeRfqsCount,
    chasingActiveCount,
    awaitingCount,
    quotedCount,
    readyCount,
    firstQuoteCount,
    multipleQuotesCount,
    totalQuotes,
    yourQuotesReceived,
    procucevQuotesSourced,
    yourVendorsInvited,
    procucevVendorsInvited,
    totalInvited,
    totalResponded,
    sentCount,
    poCount,
    singleSourceRfqs,
    timesL1Own,
    timesL1Network,
    totalBudget,
    totalLineItems,
    rfqCategoryCounts,
    invitedCategoryCounts,
    rfqInvitedBreakdown,
    byStatus,
    bySourcingMode,
    bySource,
    categoryBuckets,
    distinctCategoryCounts,
    priceSpreadRows,
    totalSpreadAmount,
    totalSpendAmount,
    age0to3,
    age4to7,
    age8to14,
    age15Plus,
    deadlinesNext48h,
    expiringThisWeekCount,
    firstQuoteHoursSum,
    firstQuoteSamples,
    cycleDaysSum,
    cycleSamples,
  };
}

function buildSuppliersRfqMetricsFromRows(rows) {
  const agg = aggregateBuyerRfqRows(rows);
  return {
    activeRfqsCount: agg.activeRfqsCount,
    yourQuotesReceived: agg.yourQuotesReceived,
    procucevQuotesSourced: agg.procucevQuotesSourced,
    yourVendorsInvited: agg.yourVendorsInvited,
    procucevVendorsInvited: agg.procucevVendorsInvited,
    rfqInvitedBreakdown: agg.rfqInvitedBreakdown,
    rfqCategoryCounts: agg.rfqCategoryCounts,
    invitedCategoryCounts: agg.invitedCategoryCounts,
  };
}

/**
 * Queries the RFQ-backed metrics for the Suppliers tab (invited counts, quotes received/sourced,
 * RFQ-wise invited popup breakdown, and category distributions) with 30s caching.
 */
async function getSuppliersRfqMetricsFromDB(scope, { dateRange = '7d', category = 'All categories', sourcingMode = '', startDate = '', endDate = '' } = {}) {
  const catKey = normalizeLower(category) || 'all';
  const modeKey = normalizeLower(sourcingMode) || 'all';
  const cacheKey = `buyer_dashboard_suppliers_rfq:${scope.scopeKey}:${dateRange}:${catKey}:${modeKey}:${startDate}:${endDate}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const filter = buildRfqScopeFilter(scope, { excludeCancelled: true, category, sourcingMode, startDate, endDate });
  if (filter.emptyScope) {
    const empty = buildSuppliersRfqMetricsFromRows([]);
    queryCache.set(cacheKey, [], empty, { tag: 'rfqs', ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS });
    return empty;
  }

  const limitClause = scope.isGlobal ? 'LIMIT 500' : 'LIMIT 1000';
  const d1Text = `SELECT
      id,
      rfq_number,
      category,
      status,
      sourcing_mode,
      created_at,
      json_extract(raw, '$.title') AS title,
      json_extract(raw, '$.division') AS division,
      json_extract(raw, '$.poFinalised') AS po_finalised,
      json_extract(raw, '$.poNumber') AS po_number,
      json_extract(raw, '$.closingDeadline') AS closing_deadline,
      json_extract(raw, '$.quotesHidden') AS quotes_hidden,
      json_extract(raw, '$.quotesCount') AS quotes_count,
      json_extract(raw, '$.quotes') AS quotes_json,
      json_extract(raw, '$.followUpData.totalInvited') AS follow_up_total_invited,
      json_extract(raw, '$.followUpData.vendors') AS follow_up_vendors_json,
      json_extract(raw, '$.assignedVendors') AS assigned_vendors_json,
      json_extract(raw, '$.invitedVendors') AS invited_vendors_json,
      json_extract(raw, '$.empanelledVendorsCount') AS empanelled_vendors_count,
      json_extract(raw, '$.procucevVendorCount') AS procucev_vendor_count,
      json_extract(raw, '$.vendorIds') AS vendor_ids_json
    FROM rfqs
    ${filter.d1Where}
    ${filter.d1OrderBy} ${limitClause}`;

  const pgText = `SELECT
      id,
      rfq_number,
      category,
      status,
      sourcing_mode,
      created_at,
      raw->>'title' AS title,
      raw->>'division' AS division,
      raw->>'poFinalised' AS po_finalised,
      raw->>'poNumber' AS po_number,
      raw->>'closingDeadline' AS closing_deadline,
      raw->>'quotesHidden' AS quotes_hidden,
      raw->>'quotesCount' AS quotes_count,
      raw->'quotes' AS quotes_json,
      raw->'followUpData'->>'totalInvited' AS follow_up_total_invited,
      raw->'followUpData'->'vendors' AS follow_up_vendors_json,
      raw->'assignedVendors' AS assigned_vendors_json,
      raw->'invitedVendors' AS invited_vendors_json,
      raw->>'empanelledVendorsCount' AS empanelled_vendors_count,
      raw->>'procucevVendorCount' AS procucev_vendor_count,
      raw->'vendorIds' AS vendor_ids_json
    FROM rfqs
    ${filter.pgWhere}
    ORDER BY created_at DESC ${limitClause}`;

  const result = await pool.query(pgText, filter.pgParams, {
    d1: true,
    d1Text,
    ...(filter.d1Params ? { d1Params: filter.d1Params } : {}),
  });

  const metrics = buildSuppliersRfqMetricsFromRows(result?.rows || []);
  queryCache.set(cacheKey, [], metrics, {
    tag: 'rfqs',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS,
  });
  return metrics;
}

function formatDisplayDate(dateStr) {
  if (!dateStr) return '—';
  const parsed = new Date(dateStr);
  if (Number.isNaN(parsed.getTime())) return '—';
  const datePart = parsed.toLocaleDateString('en-GB', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
  const str = String(dateStr);
  if (str.includes('T') || str.includes(':')) {
    const timePart = parsed.toLocaleTimeString('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
    return `${datePart}, ${timePart}`;
  }
  return datePart;
}

function buildOverviewSnapshotFromRows(rows, categoryRows) {
  const agg = aggregateBuyerRfqRows(rows);
  const activeRfqs = agg.activeRfqsCount;
  const avgQuotesPerRfq = activeRfqs > 0 ? Number((agg.totalQuotes / activeRfqs).toFixed(1)) : 0;
  const supplierResponseRate = agg.totalInvited > 0
    ? Math.min(100, Math.round((agg.totalResponded / agg.totalInvited) * 100))
    : activeRfqs > 0
      ? Math.min(100, Math.round((agg.firstQuoteCount / activeRfqs) * 100))
      : 0;
  const yourVendorsResponseRate = agg.yourVendorsInvited > 0
    ? Math.min(100, Math.round((agg.yourQuotesReceived / agg.yourVendorsInvited) * 100))
    : supplierResponseRate;
  const procucevNetworkResponseRate = agg.procucevVendorsInvited > 0
    ? Math.min(100, Math.round((agg.procucevQuotesSourced / agg.procucevVendorsInvited) * 100))
    : 0;

  const comparedRfqsCount = agg.timesL1Own + agg.timesL1Network;
  const networkLowestSharePercent = comparedRfqsCount > 0
    ? Math.round((agg.timesL1Network / comparedRfqsCount) * 100)
    : 0;

  const categories = Array.from(agg.categoryBuckets.entries())
    .map(([name, info], idx) => ({
      id: `live-cat-${idx}`,
      name,
      count: info.count,
      quotedValueLakhs: Math.max(1, Math.round(info.budgetSum / 100000)),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 4);

  const needsActionCount = agg.readyCount + agg.awaitingCount + agg.singleSourceRfqs;
  const totalSpendLakhs = Number((agg.totalSpendAmount / 100000).toFixed(1));
  const totalSpreadLakhs = Number((agg.totalSpreadAmount / 100000).toFixed(1));
  const timeToFirstQuoteHours = agg.firstQuoteSamples > 0
    ? Math.round(agg.firstQuoteHoursSum / agg.firstQuoteSamples)
    : 0;
  const avgCycleTimeDays = agg.cycleSamples > 0
    ? Number((agg.cycleDaysSum / agg.cycleSamples).toFixed(1))
    : 0;
  const aiContactedVendors = agg.totalInvited;
  const aiSavedHours = aiContactedVendors > 0 ? Math.max(1, Math.round(aiContactedVendors * 0.15)) : 0;

  let dynamicCategoryOptions = [];
  if (categoryRows === undefined) {
    dynamicCategoryOptions = Array.from(agg.distinctCategoryCounts.keys());
  } else if (Array.isArray(categoryRows)) {
    dynamicCategoryOptions = categoryRows.map((r) => normalizeText(r.cat)).filter(Boolean);
  }

  return {
    snapshot: {
      activeRfqs,
      awaitingCount: agg.awaitingCount,
      quotedCount: agg.quotedCount,
      readyCount: agg.readyCount,
      totalSpendLakhs,
      totalQuotations: agg.totalQuotes,
      supplierResponseRate,
      responseRateDeltaPts: 0,
      avgQuotesPerRfq,
      timeToFirstQuoteHours,
      timeToFirstQuoteFasterHours: 0,
      avgCycleTimeDays,
      needsActionCount,
      funnelCreatedTotal: activeRfqs,
      funnelStages: [
        { id: 'created', label: 'Created', count: activeRfqs, barClassName: 'bg-[#1E3A8A] dark:bg-blue-700' },
        { id: 'sent', label: 'Sent to vendors', count: agg.sentCount, barClassName: 'bg-[#1D4ED8] dark:bg-blue-600' },
        { id: 'first_quote', label: 'First quote received', count: agg.firstQuoteCount, barClassName: 'bg-[#3B82F6] dark:bg-blue-500' },
        { id: 'three_plus', label: 'Multiple quotes received', count: agg.multipleQuotesCount, barClassName: 'bg-[#60A5FA] dark:bg-blue-400' },
        { id: 'downloaded', label: 'Comparison downloaded', count: agg.poCount, barClassName: 'bg-[#0F766E] dark:bg-teal-500' },
      ],
      biggestDropLabel: 'Sent → First quote',
      biggestDropPercent: agg.sentCount > 0
        ? Math.max(0, Math.round(((agg.sentCount - agg.firstQuoteCount) / agg.sentCount) * 100))
        : 0,
      noResponseYetCount: agg.awaitingCount,
      totalSpreadLakhs,
      spreadAcrossRfqsCount: agg.priceSpreadRows.length,
      priceSpreadRows: agg.priceSpreadRows.slice(0, 50),
      vendorComparison: {
        yourVendorsResponseRate,
        procucevNetworkResponseRate,
        quotesReceivedOwn: agg.yourQuotesReceived,
        quotesReceivedNetwork: agg.procucevQuotesSourced,
        timesL1Own: agg.timesL1Own,
        timesL1Network: agg.timesL1Network,
        newVendorsDiscovered: agg.procucevVendorsInvited,
        networkLowestSharePercent,
      },
      actionQueue: [
        {
          id: 'act-compare',
          badge: 'COMPARE',
          title: `${agg.readyCount} RFQs ready to compare`,
          subtitle: '3+ quotes in, report not downloaded',
          count: agg.readyCount,
          targetTab: 'quote_intelligence',
        },
        {
          id: 'act-escalate',
          badge: 'STEP IN',
          title: `${agg.awaitingCount} RFQs with zero responses`,
          subtitle: 'Older than 5 days • add Procucev vendors',
          count: agg.awaitingCount,
          targetTab: 'rfqs',
        },
        {
          id: 'act-weak',
          badge: 'FOLLOWUP',
          title: `${agg.singleSourceRfqs} single-quote RFQs`,
          subtitle: 'Only one vendor quoted, little competition',
          count: agg.singleSourceRfqs,
          targetTab: 'rfqs',
        },
        {
          id: 'act-expiring',
          badge: 'EXPIRING',
          title: `${agg.expiringThisWeekCount} quotes expire this week`,
          subtitle: 'Quote validity ends within 7 days',
          count: agg.expiringThisWeekCount,
          targetTab: 'quote_intelligence',
        },
      ],
      categories,
      agingBuckets: [
        { id: 'age-0-3', label: '0-3 days', count: agg.age0to3, tone: 'emerald' },
        { id: 'age-4-7', label: '4-7 days', count: agg.age4to7, tone: 'slate' },
        { id: 'age-8-14', label: '8-14 days', count: agg.age8to14, tone: 'amber' },
        { id: 'age-15-plus', label: '15+ days', count: agg.age15Plus, tone: 'rose' },
      ],
      deadlinesNext48h: agg.deadlinesNext48h,
      singleSourceRfqs: agg.singleSourceRfqs,
      sameVendorL1Count: 0,
      aiContactedVendors,
      aiSavedHours,
    },
    categoryOptions: dynamicCategoryOptions,
  };
}

function buildPortfolioSummaryFromRows(rows) {
  const agg = aggregateBuyerRfqRows(rows);
  return {
    totalRFQs: agg.activeRfqsCount,
    activeRFQs: agg.chasingActiveCount,
    awaitingQuotes: agg.awaitingCount,
    quotedRFQs: agg.quotedCount,
    readyRFQs: agg.readyCount,
    firstQuoteRFQs: agg.firstQuoteCount,
    multipleQuotesRFQs: agg.multipleQuotesCount,
    totalQuotesReceived: agg.totalQuotes,
    yourQuotesReceived: agg.yourQuotesReceived,
    procucevQuotesSourced: agg.procucevQuotesSourced,
    totalBudget: agg.totalBudget,
    totalLineItems: agg.totalLineItems,
    averageQuotesPerRFQ: agg.activeRfqsCount === 0 ? 0 : Number((agg.totalQuotes / agg.activeRfqsCount).toFixed(1)),
    byStatus: agg.byStatus,
    bySourcingMode: agg.bySourcingMode,
    bySource: agg.bySource,
    followUps: {
      vendorsInvited: agg.yourVendorsInvited + agg.procucevVendorsInvited,
      yourVendorsInvited: agg.yourVendorsInvited,
      procucevVendorsInvited: agg.procucevVendorsInvited,
      vendorsResponded: agg.totalResponded,
    },
  };
}

/**
 * Fetches the Overview tab KPIs, funnel, price spread, aging, and category options via batched,
 * indexed SQL projections with 30s caching.
 */
async function getBuyerDashboardOverviewFromDB(scope, { dateRange = '7d', category = 'All categories', sourcingMode = '', startDate = '', endDate = '' } = {}) {
  const catKey = normalizeLower(category) || 'all';
  const modeKey = normalizeLower(sourcingMode) || 'all';
  const cacheKey = `buyer_dashboard_overview:${scope.scopeKey}:${dateRange}:${catKey}:${modeKey}:${startDate}:${endDate}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const filter = buildRfqScopeFilter(scope, { excludeCancelled: true, category, sourcingMode, startDate, endDate });
  if (filter.emptyScope) {
    const emptyPayload = buildOverviewSnapshotFromRows([], []);
    queryCache.set(cacheKey, [], emptyPayload, { tag: 'rfqs', ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_OVERVIEW_TTL_MS });
    return emptyPayload;
  }

  const isAllCategories = !catKey || catKey === 'all' || catKey === 'all categories';
  const limitClause = scope.isGlobal ? 'LIMIT 500' : 'LIMIT 1000';

  const overviewStmt = {
    pgText: `SELECT
        id,
        rfq_number,
        category,
        status,
        sourcing_mode,
        budget,
        created_at,
        updated_at,
        raw->>'title' AS title,
        raw->>'division' AS division,
        raw->>'source' AS source,
        raw->>'targetDeliveryDate' AS target_delivery_date,
        raw->>'closingDeadline' AS closing_deadline,
        raw->>'poFinalised' AS po_finalised,
        raw->>'poNumber' AS po_number,
        raw->>'quotesHidden' AS quotes_hidden,
        raw->>'quotesCount' AS quotes_count,
        raw->'quotes' AS quotes_json,
        raw->'followUpData'->>'totalInvited' AS follow_up_total_invited,
        raw->'followUpData'->>'respondedCount' AS follow_up_responded_count,
        raw->'followUpData'->'vendors' AS follow_up_vendors_json,
        raw->'assignedVendors' AS assigned_vendors_json,
        raw->'invitedVendors' AS invited_vendors_json,
        raw->>'empanelledVendorsCount' AS empanelled_vendors_count,
        raw->>'procucevVendorCount' AS procucev_vendor_count,
        raw->'vendorIds' AS vendor_ids_json
      FROM rfqs
      ${filter.pgWhere}
      ORDER BY created_at DESC ${limitClause}`,
    pgParams: filter.pgParams,
    d1Text: `SELECT
        id,
        rfq_number,
        category,
        status,
        sourcing_mode,
        budget,
        created_at,
        updated_at,
        json_extract(raw, '$.title') AS title,
        json_extract(raw, '$.division') AS division,
        json_extract(raw, '$.source') AS source,
        json_extract(raw, '$.targetDeliveryDate') AS target_delivery_date,
        json_extract(raw, '$.closingDeadline') AS closing_deadline,
        json_extract(raw, '$.poFinalised') AS po_finalised,
        json_extract(raw, '$.poNumber') AS po_number,
        json_extract(raw, '$.quotesHidden') AS quotes_hidden,
        json_extract(raw, '$.quotesCount') AS quotes_count,
        json_extract(raw, '$.quotes') AS quotes_json,
        json_extract(raw, '$.followUpData.totalInvited') AS follow_up_total_invited,
        json_extract(raw, '$.followUpData.respondedCount') AS follow_up_responded_count,
        json_extract(raw, '$.followUpData.vendors') AS follow_up_vendors_json,
        json_extract(raw, '$.assignedVendors') AS assigned_vendors_json,
        json_extract(raw, '$.invitedVendors') AS invited_vendors_json,
        json_extract(raw, '$.empanelledVendorsCount') AS empanelled_vendors_count,
        json_extract(raw, '$.procucevVendorCount') AS procucev_vendor_count,
        json_extract(raw, '$.vendorIds') AS vendor_ids_json
      FROM rfqs
      ${filter.d1Where}
      ${filter.d1OrderBy} ${limitClause}`,
    d1Params: filter.d1Params,
  };

  let overviewRes;
  let categoryRows;
  if (isAllCategories) {
    [overviewRes] = await runParallelStatements([overviewStmt]);
  } else {
    const allCatFilter = buildRfqScopeFilter(scope, { excludeCancelled: true, category: '', sourcingMode, startDate, endDate });
    const categoriesStmt = {
      pgText: `SELECT
          COALESCE(NULLIF(TRIM(category), ''), NULLIF(TRIM(raw->>'category'), ''), '') AS cat,
          COUNT(*)::int AS cnt
        FROM rfqs
        ${allCatFilter.pgWhere}
        GROUP BY cat`,
      pgParams: allCatFilter.pgParams,
      d1Text: `SELECT
          COALESCE(NULLIF(TRIM(category), ''), NULLIF(TRIM(json_extract(raw, '$.category')), ''), '') AS cat,
          CAST(COUNT(*) AS INTEGER) AS cnt
        FROM rfqs
        ${allCatFilter.d1Where}
        GROUP BY cat`,
      d1Params: allCatFilter.d1Params,
    };
    const [ovRes, catRes] = await runParallelStatements([overviewStmt, categoriesStmt]);
    overviewRes = ovRes;
    categoryRows = catRes?.rows || [];
  }

  const payload = buildOverviewSnapshotFromRows(overviewRes?.rows || [], categoryRows);

  queryCache.set(cacheKey, [], payload, {
    tag: 'rfqs',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_OVERVIEW_TTL_MS,
  });

  return payload;
}

/**
 * Queries the RFQ Portfolio Summary for /api/rfqs/summary from the exact same scoped SQL projection
 * and shared aggregation helpers used by /buyer/dashboard Overview and Suppliers.
 */
async function getBuyerPortfolioSummaryFromDB(scope, { dateRange = 'all', category = 'All categories', sourcingMode = '', startDate = '', endDate = '' } = {}) {
  const catKey = normalizeLower(category) || 'all';
  const modeKey = normalizeLower(sourcingMode) || 'all';
  const cacheKey = `buyer_portfolio_summary:${scope.scopeKey}:${dateRange}:${catKey}:${modeKey}:${startDate}:${endDate}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const filter = buildRfqScopeFilter(scope, { excludeCancelled: true, category, sourcingMode, startDate, endDate });
  if (filter.emptyScope) {
    const empty = buildPortfolioSummaryFromRows([]);
    queryCache.set(cacheKey, [], empty, { tag: 'rfqs', ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS });
    return empty;
  }

  const limitClause = scope.isGlobal ? 'LIMIT 500' : 'LIMIT 1000';
  const summaryStmt = {
    pgText: `SELECT
        id,
        rfq_number,
        category,
        status,
        sourcing_mode,
        budget,
        created_at,
        updated_at,
        raw->>'title' AS title,
        raw->>'division' AS division,
        raw->>'source' AS source,
        raw->>'chasingActive' AS chasing_active,
        CASE WHEN jsonb_typeof(raw->'extractedEntities') = 'array' THEN jsonb_array_length(raw->'extractedEntities') ELSE 0 END AS line_items_count,
        raw->>'poFinalised' AS po_finalised,
        raw->>'poNumber' AS po_number,
        raw->>'closingDeadline' AS closing_deadline,
        raw->>'quotesHidden' AS quotes_hidden,
        raw->>'quotesCount' AS quotes_count,
        raw->'quotes' AS quotes_json,
        raw->'followUpData'->>'totalInvited' AS follow_up_total_invited,
        raw->'followUpData'->>'respondedCount' AS follow_up_responded_count,
        raw->'followUpData'->'vendors' AS follow_up_vendors_json,
        raw->'assignedVendors' AS assigned_vendors_json,
        raw->'invitedVendors' AS invited_vendors_json,
        raw->>'empanelledVendorsCount' AS empanelled_vendors_count,
        raw->>'procucevVendorCount' AS procucev_vendor_count,
        raw->'vendorIds' AS vendor_ids_json
      FROM rfqs
      ${filter.pgWhere}
      ORDER BY created_at DESC ${limitClause}`,
    pgParams: filter.pgParams,
    d1Text: `SELECT
        id,
        rfq_number,
        category,
        status,
        sourcing_mode,
        budget,
        created_at,
        updated_at,
        json_extract(raw, '$.title') AS title,
        json_extract(raw, '$.division') AS division,
        json_extract(raw, '$.source') AS source,
        json_extract(raw, '$.chasingActive') AS chasing_active,
        CASE WHEN json_type(raw, '$.extractedEntities') = 'array' THEN json_array_length(raw, '$.extractedEntities') ELSE 0 END AS line_items_count,
        json_extract(raw, '$.poFinalised') AS po_finalised,
        json_extract(raw, '$.poNumber') AS po_number,
        json_extract(raw, '$.closingDeadline') AS closing_deadline,
        json_extract(raw, '$.quotesHidden') AS quotes_hidden,
        json_extract(raw, '$.quotesCount') AS quotes_count,
        json_extract(raw, '$.quotes') AS quotes_json,
        json_extract(raw, '$.followUpData.totalInvited') AS follow_up_total_invited,
        json_extract(raw, '$.followUpData.respondedCount') AS follow_up_responded_count,
        json_extract(raw, '$.followUpData.vendors') AS follow_up_vendors_json,
        json_extract(raw, '$.assignedVendors') AS assigned_vendors_json,
        json_extract(raw, '$.invitedVendors') AS invited_vendors_json,
        json_extract(raw, '$.empanelledVendorsCount') AS empanelled_vendors_count,
        json_extract(raw, '$.procucevVendorCount') AS procucev_vendor_count,
        json_extract(raw, '$.vendorIds') AS vendor_ids_json
      FROM rfqs
      ${filter.d1Where}
      ${filter.d1OrderBy} ${limitClause}`,
    d1Params: filter.d1Params,
  };

  const result = await pool.query(summaryStmt.pgText, summaryStmt.pgParams, {
    d1: true,
    d1Text: summaryStmt.d1Text,
    ...(summaryStmt.d1Params ? { d1Params: summaryStmt.d1Params } : {}),
  });

  const summary = buildPortfolioSummaryFromRows(result?.rows || []);
  queryCache.set(cacheKey, [], summary, {
    tag: 'rfqs',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS,
  });
  return summary;
}

/**
 * Verifies exact mathematical count parity across Overview, Suppliers, RFQ Summary, and Vendor Directory.
 * Throws immediately when any aggregate count diverges.
 */
function verifyBuyerCountParity({ overview = null, suppliers = null, rfqSummary = null, vendorSummary = null } = {}) {
  const failures = [];
  const check = (label, a, b) => {
    if (a !== b) failures.push(`${label}: expected ${a} === ${b}`);
  };

  const snap = overview?.snapshot || null;
  const supRfq = suppliers?.suppliersRfqMetrics || null;

  if (snap) {
    check('Overview awaiting+quoted+ready === activeRfqs', snap.awaitingCount + snap.quotedCount + snap.readyCount, snap.activeRfqs);
    check(
      'Overview vendorComparison quotesReceivedOwn+Network === totalQuotations',
      snap.vendorComparison.quotesReceivedOwn + snap.vendorComparison.quotesReceivedNetwork,
      snap.totalQuotations
    );
    const firstStage = (snap.funnelStages || []).find((s) => s.id === 'first_quote');
    const multiStage = (snap.funnelStages || []).find((s) => s.id === 'three_plus');
    if (firstStage) {
      check('Funnel first_quote === quotedCount+readyCount', firstStage.count, snap.quotedCount + snap.readyCount);
    }
    if (multiStage && firstStage && multiStage.count > firstStage.count) {
      failures.push(`Funnel multiple_quotes (${multiStage.count}) > first_quote (${firstStage.count})`);
    }
    if (multiStage && multiStage.count < snap.readyCount) {
      failures.push(`Funnel multiple_quotes (${multiStage.count}) < readyCount (${snap.readyCount})`);
    }
  }

  if (snap && supRfq) {
    check('Overview activeRfqs === Suppliers activeRfqsCount', snap.activeRfqs, supRfq.activeRfqsCount);
    check(
      'Overview totalQuotations === Suppliers yourQuotesReceived+procucevQuotesSourced',
      snap.totalQuotations,
      supRfq.yourQuotesReceived + supRfq.procucevQuotesSourced
    );
    check('Overview quotesReceivedOwn === Suppliers yourQuotesReceived', snap.vendorComparison.quotesReceivedOwn, supRfq.yourQuotesReceived);
    check('Overview quotesReceivedNetwork === Suppliers procucevQuotesSourced', snap.vendorComparison.quotesReceivedNetwork, supRfq.procucevQuotesSourced);
  }

  if (supRfq && Array.isArray(supRfq.rfqInvitedBreakdown)) {
    const sumOwn = supRfq.rfqInvitedBreakdown.reduce((acc, r) => acc + (Number(r.yourVendorsInvited) || 0), 0);
    const sumNet = supRfq.rfqInvitedBreakdown.reduce((acc, r) => acc + (Number(r.procucevVendorsInvited) || 0), 0);
    check('Suppliers popup own sum === yourVendorsInvited', sumOwn, supRfq.yourVendorsInvited);
    check('Suppliers popup network sum === procucevVendorsInvited', sumNet, supRfq.procucevVendorsInvited);
  }

  if (rfqSummary && snap) {
    check('RFQ Summary totalRFQs === Overview activeRfqs', rfqSummary.totalRFQs, snap.activeRfqs);
    check('RFQ Summary totalQuotesReceived === Overview totalQuotations', rfqSummary.totalQuotesReceived, snap.totalQuotations);
    check('RFQ Summary awaitingQuotes === Overview awaitingCount', rfqSummary.awaitingQuotes, snap.awaitingCount);
  }

  if (rfqSummary && supRfq) {
    check(
      'RFQ Summary vendorsInvited === Suppliers own+network invited',
      rfqSummary.followUps?.vendorsInvited ?? 0,
      supRfq.yourVendorsInvited + supRfq.procucevVendorsInvited
    );
  }

  if (suppliers && vendorSummary) {
    check('Suppliers yourVendorsCount === Vendor Directory yourVendorsCount', suppliers.yourVendorsCount, vendorSummary.yourVendorsCount);
    check(
      'Vendor Directory active+inactive === total',
      (vendorSummary.yourVendorsActiveCount ?? 0) + (vendorSummary.yourVendorsInactiveCount ?? 0),
      vendorSummary.yourVendorsCount
    );
  }

  if (failures.length > 0) {
    throw new Error(`Buyer count parity assertion failed: ${failures.join('; ')}`);
  }
  return true;
}

function projectRfqObjectToDashboardRow(r) {
  return {
    id: r.id,
    rfq_number: r.rfqNumber || r.id,
    category: r.category || '',
    status: r.status || 'OPEN',
    sourcing_mode: r.sourcingMode || 'mode_2',
    source: r.source || '',
    chasing_active: Boolean(r.chasingActive),
    line_items_count: Array.isArray(r.extractedEntities) ? r.extractedEntities.length : 0,
    created_at: r.createdAt,
    updated_at: r.updatedAt || null,
    budget: r.budget ?? r.estimatedValue ?? null,
    title: r.title || r.rfqNumber || r.id,
    division: r.division || '',
    po_finalised: r.poFinalised ? 1 : 0,
    po_number: r.poNumber || null,
    closing_deadline: r.closingDeadline || r.deadline || null,
    quotes_hidden: r.quotesHidden ? 1 : 0,
    quotes_count: r.quotesCount ?? (Array.isArray(r.quotes) ? r.quotes.length : 0),
    quotes_json: Array.isArray(r.quotes) ? r.quotes : [],
    follow_up_total_invited: r.followUpData?.totalInvited ?? null,
    follow_up_responded_count: r.followUpData?.respondedCount ?? null,
    follow_up_vendors_json: Array.isArray(r.followUpData?.vendors) ? r.followUpData.vendors : [],
    assigned_vendors_json: Array.isArray(r.assignedVendors) ? r.assignedVendors : [],
    invited_vendors_json: Array.isArray(r.invitedVendors) ? r.invitedVendors : [],
    empanelled_vendors_count: r.empanelledVendorsCount ?? null,
    procucev_vendor_count: r.procucevVendorCount ?? null,
    vendor_ids_json: Array.isArray(r.vendorIds) ? r.vendorIds : [],
  };
}

function filterInMemoryRfqsForScope(allRfqs = [], scope = { isGlobal: true, rfqBuyerIds: [] }, { excludeCancelled = false, category = '', sourcingMode = '', startDate = '', endDate = '' } = {}) {
  const scopeIdSet = new Set((scope.rfqBuyerIds || []).map((v) => String(v).toLowerCase()));
  const catFilterLower = normalizeLower(category);
  const modeFilterLower = normalizeLower(sourcingMode);
  const startMs = startDate ? new Date(startDate).getTime() : Number.NaN;
  const endMs = endDate ? new Date(endDate).getTime() : Number.NaN;
  return allRfqs.filter((r) => {
    if (!r) return false;
    if (excludeCancelled && String(r.status || '').toUpperCase() === 'CANCELLED') return false;
    if (!scope.isGlobal) {
      const bAcct = String(r.buyerAccountId || '').toLowerCase();
      const bId = String(r.buyerId || '').toLowerCase();
      const inShared = Array.isArray(r.sharedBuyerAccountIds)
        && r.sharedBuyerAccountIds.some((sid) => scopeIdSet.has(String(sid || '').toLowerCase()));
      if (!((bAcct && scopeIdSet.has(bAcct)) || (bId && scopeIdSet.has(bId)) || inShared)) {
        return false;
      }
    }
    if (catFilterLower && catFilterLower !== 'all' && catFilterLower !== 'all categories') {
      const div = String(r.division || r.category || '').trim().toLowerCase();
      if (div !== catFilterLower) return false;
    }
    if (ALLOWED_SOURCING_MODE_FILTER.has(modeFilterLower)) {
      const mode = String(r.sourcingMode || '').trim().toLowerCase();
      if (mode !== modeFilterLower) return false;
    }
    if (!Number.isNaN(startMs) || !Number.isNaN(endMs)) {
      const createdMs = r.createdAt ? new Date(r.createdAt).getTime() : Number.NaN;
      if (Number.isNaN(createdMs)) return false;
      if (!Number.isNaN(startMs) && createdMs < startMs) return false;
      if (!Number.isNaN(endMs) && createdMs > endMs) return false;
    }
    return true;
  });
}

module.exports = {
  BUYER_SOURCE_KEYS,
  mapCanonicalMasterRowToVendor,
  isD1Runtime,
  resolveBuyerScope,
  runParallelStatements,
  normalizeBuyerVendorFilters,
  buildBuyerVendorsFilterParts,
  buildBuyerVendorsCountStatement,
  buildUnpromotedMasterVendorsFilterParts,
  buildUnpromotedMasterVendorsCountStatement,
  getBuyerVendorSummaryMetricsFromDB,
  getCanonicalBuyerUploadedVendorsPageFromDB,
  getSuppliersRfqMetricsFromDB,
  getBuyerDashboardOverviewFromDB,
  getBuyerPortfolioSummaryFromDB,
  computeRfqQuoteStats,
  aggregateBuyerRfqRows,
  buildSuppliersRfqMetricsFromRows,
  buildOverviewSnapshotFromRows,
  buildPortfolioSummaryFromRows,
  verifyBuyerCountParity,
  projectRfqObjectToDashboardRow,
  filterInMemoryRfqsForScope,
  isBuyerOwnedRfqEntry,
  isRfqQuotesSealedForBuyer,
};
