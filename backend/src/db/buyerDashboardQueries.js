// ==============================================================================
// BUYER DASHBOARD DISPLAY QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Lean, indexed SQL projections and aggregates for:
//   1. Buyer Dashboard Overview (/api/rfqs/buyer-dashboard-overview)
//   2. Buyer Dashboard Suppliers (/api/vendors/buyer-dashboard-summary)
//
// Designed to stay well inside D1's single-query resource window and sub-5s
// render budgets:
//   - Zero SELECT * or unindexed full-table scans on vendors or rfqs.
//   - Multi-identifier buyer ownership resolved via indexed UNION on rowid.
//   - Independent read statements batched in one round trip on D1 (batchD1)
//     or executed concurrently on PostgreSQL (Promise.all).
//   - Short-TTL queryCache entries (30s) keyed by buyer scope, dateRange, and
//     category, tagged by underlying table ('vendors' / 'rfqs') for write
//     invalidation.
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
} = require('../config/constants');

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
async function resolveBuyerScope(user, buyerIdParam = '', { resolveBuyerAccount } = {}) {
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
  if (isBuyer && user?.email && pool.hasStorage() && typeof domainQueries.getBuyerAccountsByEmailFromDB === 'function') {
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

  const orgIds = uniqueStrings(
    isBuyer
      ? [
          buyerAccount?.organizationId,
          user?.orgId,
          user?.organizationId,
          ...allOwnAccounts.map((acc) => acc.organizationId),
        ]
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

function buildBuyerVendorsCountStatement(scope) {
  const d1Branches = [];
  const d1Params = [];
  const pgClauses = [];
  const pgParams = [];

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

  if (scope.orgNames.length > 0) {
    const d1Placeholders = appendSequentialPlaceholders(d1Params, scope.orgNames);
    d1Branches.push(
      `SELECT rowid FROM vendors
         WHERE json_extract(raw, '$.addedByBuyerCompany') IS NOT NULL
           AND lower(json_extract(raw, '$.addedByBuyerCompany')) IN (${d1Placeholders})
           AND json_extract(raw, '$.buyerId') IS NULL
           AND json_extract(raw, '$.buyerAccountId') IS NULL`
    );

    const pgPlaceholders = appendSequentialPlaceholders(pgParams, scope.orgNames);
    pgClauses.push(
      `(raw->>'addedByBuyerCompany' IS NOT NULL
        AND lower(raw->>'addedByBuyerCompany') IN (${pgPlaceholders})
        AND raw->>'buyerId' IS NULL
        AND raw->>'buyerAccountId' IS NULL)`
    );
  }

  if (d1Branches.length === 0) return null;

  const d1Text = `SELECT CAST(COUNT(DISTINCT id) AS INTEGER) AS total
    FROM vendors
    WHERE rowid IN (${d1Branches.join(' UNION ')})
      AND COALESCE(json_extract(raw, '$.isProcucevNetwork'), 0) NOT IN (1, 'true', 'TRUE')
      AND COALESCE(json_extract(raw, '$.isBuyerUploaded'), 1) NOT IN (0, 'false', 'FALSE')
      AND lower(COALESCE(json_extract(raw, '$.vendorCategory'), '')) NOT IN ('procucev network', 'procucev - ai rec')`;

  const pgText = `SELECT COUNT(DISTINCT id)::int AS total
    FROM vendors
    WHERE (${pgClauses.join(' OR ')})
      AND COALESCE(raw->>'isProcucevNetwork', 'false') NOT IN ('1', 'true', 'TRUE')
      AND COALESCE(raw->>'isBuyerUploaded', 'true') NOT IN ('0', 'false', 'FALSE')
      AND lower(COALESCE(raw->>'vendorCategory', '')) NOT IN ('procucev network', 'procucev - ai rec')`;

  return { pgText, pgParams, d1Text, d1Params };
}

function buildUnpromotedMasterVendorsCountStatement(orgIds) {
  if (!Array.isArray(orgIds) || orgIds.length === 0) return null;
  const placeholders = orgIds.map((_, i) => `$${i + 1}`).join(', ');
  const d1Text = `SELECT CAST(COUNT(DISTINCT vmr.id) AS INTEGER) AS total
    FROM vendor_master_records vmr
    WHERE vmr.organization_id IN (${placeholders})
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
      )`;

  const pgText = `SELECT COUNT(DISTINCT vmr.id)::int AS total
    FROM vendor_master_records vmr
    WHERE vmr.organization_id IN (${placeholders})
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
      )`;

  return { pgText, pgParams: orgIds, d1Text, d1Params: orgIds };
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
 * Returns { yourVendorsCount, procucevNetworkVendorsCount, networkCategoryCounts, snapshotCutoffDate }.
 */
async function getBuyerVendorSummaryMetricsFromDB(scope) {
  const cacheKey = `buyer_dashboard_vendor_counts:${scope.scopeKey}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  let totalsSnapshot = null;
  let categorySnapshot = null;
  if (typeof vendorStatSnapshotQueries.getVendorTotals === 'function') {
    totalsSnapshot = await vendorStatSnapshotQueries.getVendorTotals();
  }
  if (typeof vendorStatSnapshotQueries.getPublicVendorCategoryCounts === 'function') {
    categorySnapshot = await vendorStatSnapshotQueries.getPublicVendorCategoryCounts({ activeOnly: true });
  }

  const statements = [];
  const keys = [];

  if (scope.isGlobal) {
    if (!totalsSnapshot) {
      statements.push({
        pgText: `SELECT COUNT(*)::int AS total FROM vendors
          WHERE source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
             OR raw->>'source' IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
             OR COALESCE(raw->>'buyerId', '') <> ''
             OR COALESCE(raw->>'buyerAccountId', '') <> ''`,
        pgParams: [],
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors
          WHERE source IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
             OR json_extract(raw, '$.source') IN ('buyer_uploaded', 'buyer_manual', 'buyer_excel', 'vendor_master_ingestion', 'historical_purchase_dump')
             OR COALESCE(json_extract(raw, '$.buyerId'), '') <> ''
             OR COALESCE(json_extract(raw, '$.buyerAccountId'), '') <> ''
             OR COALESCE(json_extract(raw, '$.buyerEmail'), '') <> ''
             OR COALESCE(json_extract(raw, '$.addedByBuyerCompany'), '') <> ''`,
        d1Params: [],
      });
      keys.push('globalBuyerUploaded');
    }
  } else {
    const ownStmt = buildBuyerVendorsCountStatement(scope);
    if (ownStmt) {
      statements.push(ownStmt);
      keys.push('ownVendors');
    }
    const masterStmt = buildUnpromotedMasterVendorsCountStatement(scope.orgIds);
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
  if (scope.isGlobal) {
    yourVendorsCount = totalsSnapshot
      ? Number(totalsSnapshot.buyerUploaded) || 0
      : Number(byKey.get('globalBuyerUploaded')?.[0]?.total) || 0;
  } else {
    const ownCount = Number(byKey.get('ownVendors')?.[0]?.total) || 0;
    const unpromotedCount = Number(byKey.get('unpromotedMaster')?.[0]?.total) || 0;
    yourVendorsCount = ownCount + unpromotedCount;
  }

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
    procucevNetworkVendorsCount,
    networkCategoryCounts,
    snapshotCutoffDate: totalsSnapshot?.cutoffDate || null,
  };

  queryCache.set(cacheKey, [], payload, {
    tag: 'vendors',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_SUMMARY_TTL_MS,
  });

  return payload;
}

function buildRfqScopeFilter(scope, { excludeCancelled = false, category = '' } = {}) {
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
    const pD1 = `$${d1Params.length}`;
    const pPg = `$${pgParams.length}`;
    d1WhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(json_extract(raw, '$.division')), ''), NULLIF(TRIM(category), ''), NULLIF(TRIM(json_extract(raw, '$.category')), ''), '')) = lower(${pD1})`
    );
    pgWhereParts.push(
      `lower(COALESCE(NULLIF(TRIM(raw->>'division'), ''), NULLIF(TRIM(category), ''), NULLIF(TRIM(raw->>'category'), ''), '')) = lower(${pPg})`
    );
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
  if (mode === 'mode_0' || mode === 'v0' || mode === 'version_0') return true;
  const rfqShape = {
    status: row.status,
    poFinalised: Boolean(row.po_finalised === 1 || row.po_finalised === true || row.po_finalised === 'true'),
    poNumber: row.po_number || null,
    createdAt: row.created_at,
    closingDeadline: row.closing_deadline,
    quotesHidden: row.quotes_hidden === 1 || row.quotes_hidden === true || row.quotes_hidden === 'true',
  };
  if (isRfqConcluded(rfqShape)) return false;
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

function buildSuppliersRfqMetricsFromRows(rows) {
  let activeRfqsCount = 0;
  let yourQuotesReceived = 0;
  let procucevQuotesSourced = 0;
  let yourVendorsInvited = 0;
  let procucevVendorsInvited = 0;

  const rfqCategoryCounts = {};
  const invitedCategoryCounts = {};
  const rfqInvitedBreakdown = [];

  for (const row of rows) {
    activeRfqsCount += 1;
    const rfqCat = normalizeText(row.division) || normalizeText(row.category) || 'Others';
    rfqCategoryCounts[rfqCat] = (rfqCategoryCounts[rfqCat] || 0) + 1;

    const sealed = isRfqQuotesSealedForBuyer(row);
    const parsedQuotes = sealed ? [] : parseJsonSafe(row.quotes_json, []);
    const quotes = Array.isArray(parsedQuotes) ? parsedQuotes : [];

    for (const q of quotes) {
      if (isBuyerOwnedRfqEntry(q, row.sourcing_mode)) {
        yourQuotesReceived += 1;
      } else {
        procucevQuotesSourced += 1;
      }
    }

    const { yourVendorsInvited: ownInv, procucevVendorsInvited: netInv } = computeRowInvitedCounts(row, quotes);
    yourVendorsInvited += ownInv;
    procucevVendorsInvited += netInv;

    const totalRfqInvited = ownInv + netInv;
    if (totalRfqInvited > 0) {
      invitedCategoryCounts[rfqCat] = (invitedCategoryCounts[rfqCat] || 0) + totalRfqInvited;
    }

    rfqInvitedBreakdown.push({
      rfqId: row.id,
      rfqNumber: row.rfq_number || row.id,
      title: normalizeText(row.title) || row.rfq_number || row.id,
      category: rfqCat,
      yourVendorsInvited: ownInv,
      procucevVendorsInvited: netInv,
    });
  }

  rfqInvitedBreakdown.sort(
    (a, b) => (b.yourVendorsInvited + b.procucevVendorsInvited) - (a.yourVendorsInvited + a.procucevVendorsInvited)
  );

  return {
    activeRfqsCount,
    yourQuotesReceived,
    procucevQuotesSourced,
    yourVendorsInvited,
    procucevVendorsInvited,
    rfqInvitedBreakdown,
    rfqCategoryCounts,
    invitedCategoryCounts,
  };
}

/**
 * Queries the RFQ-backed metrics for the Suppliers tab (invited counts, quotes received/sourced,
 * RFQ-wise invited popup breakdown, and category distributions) with 30s caching.
 */
async function getSuppliersRfqMetricsFromDB(scope, { dateRange = '7d', category = 'All categories' } = {}) {
  const catKey = normalizeLower(category) || 'all';
  const cacheKey = `buyer_dashboard_suppliers_rfq:${scope.scopeKey}:${dateRange}:${catKey}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const filter = buildRfqScopeFilter(scope, { excludeCancelled: true, category });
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
  const activeRfqs = rows.length;
  let readyCount = 0;
  let quotedCount = 0;
  let totalQuotes = 0;
  let totalInvited = 0;
  let totalResponded = 0;
  let sentCount = 0;
  let poCount = 0;
  let singleSourceRfqs = 0;

  let ownInvitedTotal = 0;
  let networkInvitedTotal = 0;
  let ownQuotesTotal = 0;
  let networkQuotesTotal = 0;
  let timesL1Own = 0;
  let timesL1Network = 0;

  const categoryBuckets = new Map();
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

  for (const row of rows) {
    const sealed = isRfqQuotesSealedForBuyer(row);
    const parsedQuotes = sealed ? [] : parseJsonSafe(row.quotes_json, []);
    const quotes = Array.isArray(parsedQuotes) ? parsedQuotes : [];
    const effectiveQuotesCount = sealed ? 0 : (quotes.length > 0 ? quotes.length : (Number(row.quotes_count) || 0));

    if (effectiveQuotesCount >= 3) readyCount += 1;
    else if (effectiveQuotesCount > 0) quotedCount += 1;
    if (effectiveQuotesCount === 1) singleSourceRfqs += 1;

    totalQuotes += effectiveQuotesCount;
    if (row.status !== 'Parsing') sentCount += 1;
    if (row.status === 'PO Generated' || row.status === 'AI Recommended') poCount += 1;

    const { yourVendorsInvited, procucevVendorsInvited } = computeRowInvitedCounts(row, quotes);
    ownInvitedTotal += yourVendorsInvited;
    networkInvitedTotal += procucevVendorsInvited;
    const rowInvited = Number(row.follow_up_total_invited) || (yourVendorsInvited + procucevVendorsInvited);
    totalInvited += rowInvited;
    totalResponded += Number(row.follow_up_responded_count) || effectiveQuotesCount;

    let minQuote = Infinity;
    let maxQuote = -Infinity;
    let minQuoteIsOwn = true;
    let validQuoteAmounts = 0;

    for (const q of quotes) {
      if (!q || typeof q !== 'object') continue;
      const isOwn = isBuyerOwnedRfqEntry(q, row.sourcing_mode);
      if (isOwn) ownQuotesTotal += 1;
      else networkQuotesTotal += 1;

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

    totalSpendAmount += l1Amount !== null ? l1Amount : (Number(row.budget) || 0);

    const catKey = normalizeText(row.category) || 'General';
    const catBucket = categoryBuckets.get(catKey) || { count: 0, budgetSum: 0 };
    catBucket.count += 1;
    catBucket.budgetSum += Number(row.budget) || 0;
    categoryBuckets.set(catKey, catBucket);

    const createdMs = row.created_at ? new Date(row.created_at).getTime() : Number.NaN;
    if (!Number.isNaN(createdMs)) {
      const ageDays = Math.max(0, Math.floor((nowMs - createdMs) / dayMs));
      if (ageDays <= 3) age0to3 += 1;
      else if (ageDays <= 7) age4to7 += 1;
      else if (ageDays <= 14) age8to14 += 1;
      else age15Plus += 1;

      const firstQuoteRaw = quotes[0];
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

  priceSpreadRows.sort((a, b) => b.spreadAmount - a.spreadAmount);

  const awaitingCount = Math.max(0, activeRfqs - readyCount - quotedCount);
  const firstQuoteCount = readyCount + quotedCount;
  const avgQuotesPerRfq = activeRfqs > 0 ? Number((totalQuotes / activeRfqs).toFixed(1)) : 0;
  const supplierResponseRate = totalInvited > 0
    ? Math.min(100, Math.round((totalResponded / totalInvited) * 100))
    : activeRfqs > 0
      ? Math.min(100, Math.round((firstQuoteCount / activeRfqs) * 100))
      : 0;
  const yourVendorsResponseRate = ownInvitedTotal > 0
    ? Math.min(100, Math.round((ownQuotesTotal / ownInvitedTotal) * 100))
    : supplierResponseRate;
  const procucevNetworkResponseRate = networkInvitedTotal > 0
    ? Math.min(100, Math.round((networkQuotesTotal / networkInvitedTotal) * 100))
    : 0;

  const comparedRfqsCount = timesL1Own + timesL1Network;
  const networkLowestSharePercent = comparedRfqsCount > 0
    ? Math.round((timesL1Network / comparedRfqsCount) * 100)
    : 0;

  const categories = Array.from(categoryBuckets.entries())
    .map(([name, info], idx) => ({
      id: `live-cat-${idx}`,
      name,
      count: info.count,
      quotedValueLakhs: Math.max(1, Math.round(info.budgetSum / 100000)),
    }))
    .sort((a, b) => b.count - a.count)
    .slice(0, 4);

  const needsActionCount = readyCount + awaitingCount + singleSourceRfqs;
  const totalSpendLakhs = Number((totalSpendAmount / 100000).toFixed(1));
  const totalSpreadLakhs = Number((totalSpreadAmount / 100000).toFixed(1));
  const timeToFirstQuoteHours = firstQuoteSamples > 0 ? Math.round(firstQuoteHoursSum / firstQuoteSamples) : 0;
  const avgCycleTimeDays = cycleSamples > 0 ? Number((cycleDaysSum / cycleSamples).toFixed(1)) : 0;
  const aiContactedVendors = totalInvited;
  const aiSavedHours = aiContactedVendors > 0 ? Math.max(1, Math.round(aiContactedVendors * 0.15)) : 0;

  const dynamicCategoryOptions = (categoryRows || [])
    .map((r) => normalizeText(r.cat))
    .filter(Boolean);

  return {
    snapshot: {
      activeRfqs,
      awaitingCount,
      quotedCount,
      readyCount,
      totalSpendLakhs,
      totalQuotations: totalQuotes,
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
        { id: 'sent', label: 'Sent to vendors', count: sentCount, barClassName: 'bg-[#1D4ED8] dark:bg-blue-600' },
        { id: 'first_quote', label: 'First quote received', count: firstQuoteCount, barClassName: 'bg-[#3B82F6] dark:bg-blue-500' },
        { id: 'three_plus', label: 'Multiple quotes received', count: readyCount, barClassName: 'bg-[#60A5FA] dark:bg-blue-400' },
        { id: 'downloaded', label: 'Comparison downloaded', count: poCount, barClassName: 'bg-[#0F766E] dark:bg-teal-500' },
      ],
      biggestDropLabel: 'Sent → First quote',
      biggestDropPercent: sentCount > 0 ? Math.max(0, Math.round(((sentCount - firstQuoteCount) / sentCount) * 100)) : 0,
      noResponseYetCount: awaitingCount,
      totalSpreadLakhs,
      spreadAcrossRfqsCount: priceSpreadRows.length,
      priceSpreadRows: priceSpreadRows.slice(0, 50),
      vendorComparison: {
        yourVendorsResponseRate,
        procucevNetworkResponseRate,
        quotesReceivedOwn: ownQuotesTotal,
        quotesReceivedNetwork: networkQuotesTotal,
        timesL1Own,
        timesL1Network,
        newVendorsDiscovered: networkInvitedTotal,
        networkLowestSharePercent,
      },
      actionQueue: [
        {
          id: 'act-compare',
          badge: 'COMPARE',
          title: `${readyCount} RFQs ready to compare`,
          subtitle: '3+ quotes in, report not downloaded',
          count: readyCount,
          targetTab: 'quote_intelligence',
        },
        {
          id: 'act-escalate',
          badge: 'STEP IN',
          title: `${awaitingCount} RFQs with zero responses`,
          subtitle: 'Older than 5 days • add Procucev vendors',
          count: awaitingCount,
          targetTab: 'rfqs',
        },
        {
          id: 'act-weak',
          badge: 'FOLLOWUP',
          title: `${singleSourceRfqs} single-quote RFQs`,
          subtitle: 'Only one vendor quoted, little competition',
          count: singleSourceRfqs,
          targetTab: 'rfqs',
        },
        {
          id: 'act-expiring',
          badge: 'EXPIRING',
          title: `${expiringThisWeekCount} quotes expire this week`,
          subtitle: 'Quote validity ends within 7 days',
          count: expiringThisWeekCount,
          targetTab: 'quote_intelligence',
        },
      ],
      categories,
      agingBuckets: [
        { id: 'age-0-3', label: '0-3 days', count: age0to3, tone: 'emerald' },
        { id: 'age-4-7', label: '4-7 days', count: age4to7, tone: 'slate' },
        { id: 'age-8-14', label: '8-14 days', count: age8to14, tone: 'amber' },
        { id: 'age-15-plus', label: '15+ days', count: age15Plus, tone: 'rose' },
      ],
      deadlinesNext48h,
      singleSourceRfqs,
      sameVendorL1Count: 0,
      aiContactedVendors,
      aiSavedHours,
    },
    categoryOptions: dynamicCategoryOptions,
  };
}

/**
 * Fetches the Overview tab KPIs, funnel, price spread, aging, and category options via batched,
 * indexed SQL projections with 30s caching.
 */
async function getBuyerDashboardOverviewFromDB(scope, { dateRange = '7d', category = 'All categories' } = {}) {
  const catKey = normalizeLower(category) || 'all';
  const cacheKey = `buyer_dashboard_overview:${scope.scopeKey}:${dateRange}:${catKey}`;
  const cached = queryCache.get(cacheKey, []);
  if (cached) return cached;

  const filter = buildRfqScopeFilter(scope, { excludeCancelled: false, category });
  if (filter.emptyScope) {
    const emptyPayload = buildOverviewSnapshotFromRows([], []);
    queryCache.set(cacheKey, [], emptyPayload, { tag: 'rfqs', ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_OVERVIEW_TTL_MS });
    return emptyPayload;
  }

  const allCatFilter = buildRfqScopeFilter(scope, { excludeCancelled: false, category: '' });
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

  const [overviewRes, categoriesRes] = await runParallelStatements([overviewStmt, categoriesStmt]);
  const payload = buildOverviewSnapshotFromRows(overviewRes?.rows || [], categoriesRes?.rows || []);

  queryCache.set(cacheKey, [], payload, {
    tag: 'rfqs',
    ttlMs: DATABASE_QUERY_CACHE.BUYER_DASHBOARD_OVERVIEW_TTL_MS,
  });

  return payload;
}

function projectRfqObjectToDashboardRow(r) {
  return {
    id: r.id,
    rfq_number: r.rfqNumber || r.id,
    category: r.category || '',
    status: r.status || 'OPEN',
    sourcing_mode: r.sourcingMode || 'mode_2',
    created_at: r.createdAt,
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
    follow_up_vendors_json: Array.isArray(r.followUpData?.vendors) ? r.followUpData.vendors : [],
    assigned_vendors_json: Array.isArray(r.assignedVendors) ? r.assignedVendors : [],
    invited_vendors_json: Array.isArray(r.invitedVendors) ? r.invitedVendors : [],
    empanelled_vendors_count: r.empanelledVendorsCount ?? null,
    procucev_vendor_count: r.procucevVendorCount ?? null,
    vendor_ids_json: Array.isArray(r.vendorIds) ? r.vendorIds : [],
  };
}

function filterInMemoryRfqsForScope(allRfqs = [], scope = { isGlobal: true, rfqBuyerIds: [] }, { excludeCancelled = false, category = '' } = {}) {
  const scopeIdSet = new Set((scope.rfqBuyerIds || []).map((v) => String(v).toLowerCase()));
  const catFilterLower = normalizeLower(category);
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
    return true;
  });
}

module.exports = {
  isD1Runtime,
  resolveBuyerScope,
  runParallelStatements,
  buildBuyerVendorsCountStatement,
  buildUnpromotedMasterVendorsCountStatement,
  getBuyerVendorSummaryMetricsFromDB,
  getSuppliersRfqMetricsFromDB,
  getBuyerDashboardOverviewFromDB,
  buildSuppliersRfqMetricsFromRows,
  buildOverviewSnapshotFromRows,
  projectRfqObjectToDashboardRow,
  filterInMemoryRfqsForScope,
  isBuyerOwnedRfqEntry,
  isRfqQuotesSealedForBuyer,
};
