// ==============================================================================
// DIRECTORY KPI QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Live database aggregate queries for Buyers Directory and Sellers Directory KPI cards.
// ==============================================================================

const pool = require('./pool');
const { queryCache } = require('./queryCache');
const { BUYER_ROLE_NAMES } = require('./identityQueries');
const storeService = require('../services/storeService');
const r2Client = require('../services/r2Client');
const { logger } = require('../services/loggerService');
const vendorStatSnapshotQueries = require('./vendorStatSnapshotQueries');
const adminAccountsQueries = require('./adminAccountsQueries');
const {
  PAID_VENDOR_SQL_PG,
  PAID_VENDOR_SQL_D1,
  BUYER_UPLOADED_SQL_PG,
  NETWORK_SUPPLIER_SQL_PG,
  SELLER_KPI_COLUMNS_D1,
  buildEffectiveBuyerModeSql,
} = require('./vendorKpiSql');
const {
  reconcileBuyerSubscriptionFields,
  resolveBuyerSourcingMode,
} = require('../config/constants');

const KPI_LOCAL_CACHE_TTL_MS = 5 * 60 * 1000;
const RFQ_KPI_CACHE_TTL_MS = 30 * 1000;
const KPI_SHARED_CACHE_TTL_MS = 10 * 60 * 1000;
const KPI_R2_KEYS = Object.freeze({
  BUYER: 'cache/directory-kpi/buyer-counts-v1.json',
  SELLER: 'cache/directory-kpi/seller-counts-v1.json',
});
const inFlightKpiQueries = new Map();

async function invalidateDirectoryKpiCache() {
  inFlightKpiQueries.clear();
  queryCache.invalidate('user');
  queryCache.invalidate('buyer_accounts');
  queryCache.invalidate('vendors');
  queryCache.invalidate('vendor_stat_snapshots');
  queryCache.invalidate('rfqs');
  const binding = r2Client.getBinding();
  if (binding && typeof binding.delete === 'function') {
    for (const key of Object.values(KPI_R2_KEYS)) {
      try {
        await binding.delete(key);
      } catch {
        // Non-fatal R2 cache invalidation
      }
    }
  }
}

/**
 * Reads cached directory KPI counts from the native Workers R2 binding when fresh.
 * Returns null when R2 is unbound (Node/tests), missing, expired, or unreadable.
 */
async function readKpiCountsFromR2(key) {
  const binding = r2Client.getBinding();
  if (!binding || typeof binding.get !== 'function') return null;
  try {
    const obj = await binding.get(key);
    if (!obj) return null;
    const text = typeof obj.text === 'function' ? await obj.text() : null;
    if (!text) return null;
    const parsed = JSON.parse(text);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.counts ||
      !Number.isFinite(parsed.cachedAt) ||
      Date.now() - parsed.cachedAt >= KPI_SHARED_CACHE_TTL_MS
    ) {
      return null;
    }
    return parsed.counts;
  } catch (err) {
    logger.warn(
      'Failed to read directory KPI counts from R2',
      { key, errorMessage: err?.message || String(err) },
      'DIRECTORY_KPI',
    );
    return null;
  }
}

/**
 * Persists directory KPI counts to the native Workers R2 binding so cold-started
 * isolates share the aggregated result instead of rescanning the full table.
 */
async function writeKpiCountsToR2(key, counts) {
  const binding = r2Client.getBinding();
  if (!binding || typeof binding.put !== 'function') return;
  try {
    const payload = JSON.stringify({ cachedAt: Date.now(), counts });
    const putPromise = binding.put(key, payload, {
      httpMetadata: { contentType: 'application/json' },
    });
    if (typeof globalThis.__CF_WAIT_UNTIL__ === 'function') {
      globalThis.__CF_WAIT_UNTIL__(Promise.resolve(putPromise).catch(() => {}));
    } else {
      await putPromise;
    }
  } catch {
    // Non-fatal: R2 cache write failures must never break KPI responses.
  }
}

/**
 * Resolves directory KPI counts via R2 shared cache, per-isolate deduplication,
 * and finally the provided DB query loader.
 */
async function getCachedKpiCounts(r2Key, loader) {
  const existing = inFlightKpiQueries.get(r2Key);
  if (existing) return existing;

  const task = (async () => {
    const cached = await readKpiCountsFromR2(r2Key);
    if (cached) return cached;
    const fresh = await loader();
    await writeKpiCountsToR2(r2Key, fresh);
    return fresh;
  })().finally(() => {
    inFlightKpiQueries.delete(r2Key);
  });

  inFlightKpiQueries.set(r2Key, task);
  return task;
}

const FREE_VENDOR_PLANS = Object.freeze(['none', 'free', 'free_tier', 'free_trial', 'premium']);
const FREE_BUYER_PLANS = Object.freeze(['free_trial', 'free_tier', 'free', 'none']);

function isPaidVendorRecord(v) {
  if (!v) return false;
  const raw = v.raw && typeof v.raw === 'object' ? v.raw : {};
  const plan = String(
    v.subscriptionPlan || v.subscribedPlan || v.plan || raw.subscriptionPlan || raw.subscribedPlan || raw.plan || ''
  ).toLowerCase().trim();
  const isSub =
    v.isSubscribed === true ||
    v.isSubscribed === 'true' ||
    raw.isSubscribed === true ||
    raw.isSubscribed === 'true' ||
    raw.isSubscribed === 1;
  return Boolean((plan && !FREE_VENDOR_PLANS.includes(plan)) || isSub);
}

function isPaidBuyerRecord(b) {
  if (!b) return false;
  const raw = b.raw && typeof b.raw === 'object' ? b.raw : {};
  const subStatus = String(b.subscriptionStatus || raw.subscriptionStatus || '').toLowerCase().trim();
  if (subStatus === 'expired' || subStatus === 'inactive') return false;
  const plan = String(b.subscriptionPlan || raw.subscriptionPlan || b.plan || raw.plan || '').toLowerCase().trim();
  const tier = String(b.subscriptionTier || raw.subscriptionTier || '').toLowerCase().trim();
  const isSub =
    b.isSubscribed === true ||
    b.isSubscribed === 'true' ||
    raw.isSubscribed === true ||
    raw.isSubscribed === 'true' ||
    raw.isSubscribed === 1;
  return Boolean(
    (plan && !FREE_BUYER_PLANS.includes(plan)) ||
    (tier && !tier.includes('free')) ||
    isSub
  );
}

function computeBuyerKPIStatsFromAccounts(buyers = []) {
  const list = Array.isArray(buyers) ? buyers.filter(Boolean) : [];
  const modeCounts = { Mode_0: 0, Mode_1: 0, Mode_2: 0, Mode_3: 0 };
  for (const b of list) {
    const effective = resolveBuyerSourcingMode(b, b.sourcingMode);
    const key =
      effective === 'mode_1'
        ? 'Mode_1'
        : effective === 'mode_2'
          ? 'Mode_2'
          : effective === 'mode_3'
            ? 'Mode_3'
            : 'Mode_0';
    modeCounts[key]++;
  }
  return {
    totalBuyers: list.length,
    verifiedBuyers: list.filter((b) => b.status === 'ACTIVE_VERIFIED' || b.status === 'VERIFIED').length,
    subscriptionBuyers: list.filter(isPaidBuyerRecord).length,
    modeCounts,
  };
}

function isBuyerUploadedVendorRecord(v) {
  return Boolean(v && (v.source === 'buyer_uploaded' || v.buyerId || v.buyerAccountId));
}

function computeSellerKPIStatsFromVendors(vendors = []) {
  const list = Array.isArray(vendors) ? vendors.filter(Boolean) : [];
  const subscriptionVendors = list.filter(isPaidVendorRecord).length;
  const buyerUploaded = list.filter(isBuyerUploadedVendorRecord).length;
  const networkSuppliers = Math.max(0, list.length - buyerUploaded);
  const vendorLoginsCount = list.filter((v) => Boolean(v.userId || v.hasLoginAccount)).length;
  return {
    totalSuppliers: list.length,
    subscriptionVendors,
    subscriptionVendorsCount: subscriptionVendors,
    networkSuppliers,
    buyerUploaded,
    verifiedActive: list.filter((v) => String(v.status || '').toUpperCase().includes('ACTIVE') || String(v.status || '').toUpperCase().includes('VERIFIED')).length,
    vendorLoginsCount,
    catalogOnlySuppliersCount: Math.max(0, list.length - vendorLoginsCount),
  };
}

const PAID_BUYER_SQL_PG = `(lower(coalesce(raw->>'subscriptionStatus', '')) NOT IN ('expired', 'inactive') AND ((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (raw->>'subscriptionTier' IS NOT NULL AND lower(raw->>'subscriptionTier') NOT LIKE '%free%') OR raw->>'isSubscribed' = 'true' OR raw->>'unlimitedRfqAccess' = 'true' OR raw->>'unlimitedAccess' = 'true'))`;
const PAID_BUYER_SQL_D1 = `(lower(coalesce(json_extract(raw, '$.subscriptionStatus'), '')) NOT IN ('expired', 'inactive') AND ((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (json_extract(raw, '$.subscriptionTier') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionTier')) NOT LIKE '%free%') OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true' OR json_extract(raw, '$.unlimitedRfqAccess') = 1 OR json_extract(raw, '$.unlimitedRfqAccess') = 'true' OR json_extract(raw, '$.unlimitedAccess') = 1 OR json_extract(raw, '$.unlimitedAccess') = 'true'))`;

function buildPaidBuyerAliasSql(dialect, alias) {
  const base = dialect === 'd1' ? PAID_BUYER_SQL_D1 : PAID_BUYER_SQL_PG;
  return base.replace(/\braw\b/g, `${alias}.raw`);
}

// Strict ID-scoped RFQ paid classification: an RFQ is Paid iff its own flag is set OR
// its buyerAccountId / organizationId matches a subscribed buyer_accounts row by ID.
// Never matches on bare raisedByEmail or buyerAccountName so shared-email / similar-name
// organizations never bleed into each other's Paid/Free RFQ counts.
function buildPaidRfqPredicateSql(dialect, alias = 'rf') {
  if (dialect === 'd1') {
    return `(
      COALESCE(json_extract(${alias}.raw, '$.isPaid'), 0) IN (1, 'true')
      OR COALESCE(json_extract(${alias}.raw, '$.isPaidPlan'), 0) IN (1, 'true')
      OR COALESCE(json_extract(${alias}.raw, '$.isPaidRfq'), 0) IN (1, 'true')
      OR EXISTS (
        SELECT 1 FROM buyer_accounts pb
        WHERE ${buildPaidBuyerAliasSql('d1', 'pb')}
          AND (
            (json_extract(${alias}.raw, '$.buyerAccountId') IS NOT NULL AND pb.id = json_extract(${alias}.raw, '$.buyerAccountId'))
            OR (json_extract(${alias}.raw, '$.organizationId') IS NOT NULL AND json_extract(pb.raw, '$.organizationId') = json_extract(${alias}.raw, '$.organizationId'))
          )
      )
    )`;
  }
  return `(
    COALESCE(${alias}.raw->>'isPaid', '') = 'true'
    OR COALESCE(${alias}.raw->>'isPaidPlan', '') = 'true'
    OR COALESCE(${alias}.raw->>'isPaidRfq', '') = 'true'
    OR EXISTS (
      SELECT 1 FROM buyer_accounts pb
      WHERE ${buildPaidBuyerAliasSql('pg', 'pb')}
        AND (
          (${alias}.raw->>'buyerAccountId' IS NOT NULL AND pb.id = ${alias}.raw->>'buyerAccountId')
          OR (${alias}.raw->>'organizationId' IS NOT NULL AND pb.raw->>'organizationId' = ${alias}.raw->>'organizationId')
        )
    )
  )`;
}

const RFQ_KPI_PG_SQL = `
  SELECT
    COUNT(*)::int AS total_rfqs,
    COUNT(CASE WHEN ${buildPaidRfqPredicateSql('pg', 'rf')} THEN 1 END)::int AS paid_rfqs
  FROM rfqs rf
`;
const RFQ_KPI_D1_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_rfqs,
    CAST(COUNT(CASE WHEN ${buildPaidRfqPredicateSql('d1', 'rf')} THEN 1 END) AS INTEGER) AS paid_rfqs
  FROM rfqs rf
`;

async function getRfqKPIStatsFromDB() {
  if (!pool.hasStorage()) return null;
  try {
    const result = await pool.query(RFQ_KPI_PG_SQL, [], {
      d1: true,
      d1Text: RFQ_KPI_D1_SQL,
      useCache: true,
      tag: 'rfqs',
      ttlMs: RFQ_KPI_CACHE_TTL_MS,
    });
    const row = result?.rows?.[0];
    if (!row || (row.total_rfqs === undefined && row.paid_rfqs === undefined)) {
      return null;
    }
    const totalRfqs = Number(row.total_rfqs) || 0;
    const paidRfqs = Math.min(totalRfqs, Number(row.paid_rfqs) || 0);
    return {
      totalRfqs,
      paidRfqs,
      freeRfqs: Math.max(0, totalRfqs - paidRfqs),
    };
  } catch (err) {
    logger.warn(
      'Failed to query RFQ KPI stats from DB',
      { errorMessage: err?.message || String(err) },
      'DIRECTORY_KPI',
    );
    return null;
  }
}

const BUYER_ROLE_PLACEHOLDERS = BUYER_ROLE_NAMES.map((_, idx) => `$${idx + 1}`).join(', ');
const BUYER_KPI_PG_SQL = `
  SELECT
    COUNT(*)::int AS total_buyers,
    COUNT(CASE
      WHEN b.status IN ('ACTIVE_VERIFIED', 'VERIFIED')
        OR b.raw->>'status' IN ('ACTIVE_VERIFIED', 'VERIFIED')
        OR (b.id IS NULL AND COALESCE(u.is_active, true) = true)
      THEN 1
    END)::int AS verified_buyers,
    (SELECT COUNT(*)::int FROM buyer_accounts sb WHERE ${buildPaidBuyerAliasSql('pg', 'sb')}) AS subscription_buyers,
    COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('pg', 'b')} = 'mode_0' THEN 1 END)::int AS mode_0,
    COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('pg', 'b')} = 'mode_1' THEN 1 END)::int AS mode_1,
    COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('pg', 'b')} = 'mode_2' THEN 1 END)::int AS mode_2,
    COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('pg', 'b')} = 'mode_3' THEN 1 END)::int AS mode_3
  FROM "user" u
  JOIN role r ON r.uuid = u.role_uuid
  LEFT JOIN buyer_accounts b ON b.id = u.uuid
  WHERE lower(r.role_name) IN (${BUYER_ROLE_PLACEHOLDERS})
`;
const BUYER_KPI_D1_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_buyers,
    CAST(COUNT(CASE
      WHEN b.status IN ('ACTIVE_VERIFIED', 'VERIFIED')
        OR json_extract(b.raw, '$.status') IN ('ACTIVE_VERIFIED', 'VERIFIED')
        OR (b.id IS NULL AND COALESCE(u.is_active, 1) = 1)
      THEN 1
    END) AS INTEGER) AS verified_buyers,
    (SELECT CAST(COUNT(*) AS INTEGER) FROM buyer_accounts sb WHERE ${buildPaidBuyerAliasSql('d1', 'sb')}) AS subscription_buyers,
    CAST(COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('d1', 'b')} = 'mode_0' THEN 1 END) AS INTEGER) AS mode_0,
    CAST(COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('d1', 'b')} = 'mode_1' THEN 1 END) AS INTEGER) AS mode_1,
    CAST(COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('d1', 'b')} = 'mode_2' THEN 1 END) AS INTEGER) AS mode_2,
    CAST(COUNT(CASE WHEN ${buildEffectiveBuyerModeSql('d1', 'b')} = 'mode_3' THEN 1 END) AS INTEGER) AS mode_3
  FROM "user" u
  JOIN role r ON r.uuid = u.role_uuid
  LEFT JOIN buyer_accounts b ON b.id = u.uuid
  WHERE lower(r.role_name) IN (${BUYER_ROLE_PLACEHOLDERS})
`;

async function getBuyerDirectoryKPIStatsFromDB() {
  if (!pool.hasStorage()) {
    return computeBuyerKPIStatsFromAccounts(storeService.getBuyerAccounts() || []);
  }
  try {
    const counts = await getCachedKpiCounts(KPI_R2_KEYS.BUYER, async () => {
      const result = await pool.query(BUYER_KPI_PG_SQL, [...BUYER_ROLE_NAMES], {
        d1: true,
        d1Text: BUYER_KPI_D1_SQL,
        useCache: true,
        tag: 'user',
        ttlMs: KPI_LOCAL_CACHE_TTL_MS,
      });
      const row = result.rows?.[0] || {};
      return {
        totalBuyers: Number(row.total_buyers) || 0,
        verifiedBuyers: Number(row.verified_buyers) || 0,
        subscriptionBuyers: Number(row.subscription_buyers) || 0,
        modeCounts: {
          Mode_0: Number(row.mode_0) || 0,
          Mode_1: Number(row.mode_1) || 0,
          Mode_2: Number(row.mode_2) || 0,
          Mode_3: Number(row.mode_3) || 0,
        },
      };
    });
    const rfqCounts = await getRfqKPIStatsFromDB();
    return rfqCounts ? { ...counts, ...rfqCounts } : { ...counts };
  } catch {
    return computeBuyerKPIStatsFromAccounts(storeService.getBuyerAccounts() || []);
  }
}

const SELLER_KPI_PG_SQL = `
  SELECT
    COUNT(*)::int AS total_suppliers,
    COUNT(CASE WHEN ${PAID_VENDOR_SQL_PG} THEN 1 END)::int AS subscription_vendors,
    COUNT(CASE WHEN ${NETWORK_SUPPLIER_SQL_PG} THEN 1 END)::int AS network_suppliers,
    COUNT(CASE WHEN ${BUYER_UPLOADED_SQL_PG} THEN 1 END)::int AS buyer_uploaded,
    COUNT(CASE WHEN status IN ('ACTIVE_VERIFIED', 'VERIFIED', 'ACTIVE') OR raw->>'status' ILIKE '%ACTIVE%' OR raw->>'status' ILIKE '%VERIFIED%' THEN 1 END)::int AS verified_active
  FROM vendors
`;
const SELLER_KPI_D1_SQL = `
  SELECT
    ${SELLER_KPI_COLUMNS_D1}
  FROM vendors
`;

async function getVendorLoginsCountSafe() {
  try {
    const liveCounts = await adminAccountsQueries.getLiveAdminCounts();
    return Number(liveCounts?.vendorsCount || 0);
  } catch {
    return 0;
  }
}

function reconcileSupplierSourcePartition(counts) {
  const totalSuppliers = Number(counts?.totalSuppliers) || 0;
  const buyerUploaded = Math.min(totalSuppliers, Number(counts?.buyerUploaded) || 0);
  const rawNetwork = Number(counts?.networkSuppliers) || 0;
  // Eliminate legacy 2-row overlap where buyer_uploaded rows with NULL buyerId/buyerAccountId were counted twice.
  const networkSuppliers = rawNetwork + buyerUploaded !== totalSuppliers
    ? Math.max(0, totalSuppliers - buyerUploaded)
    : rawNetwork;
  return {
    ...counts,
    totalSuppliers,
    networkSuppliers,
    buyerUploaded,
  };
}

async function getSellerDirectoryKPIStatsFromDB() {
  if (!pool.hasStorage()) {
    return computeSellerKPIStatsFromVendors(storeService.getVendors() || []);
  }
  try {
    const counts = await getCachedKpiCounts(KPI_R2_KEYS.SELLER, async () => {
      // On D1 the daily snapshot plus the vendors created since its cutoff replaces a scan of
      // every vendor (about 1.27M rows read and 6.7 s per run on the prod clone).
      const snapshotTotals = await vendorStatSnapshotQueries.getVendorTotals();
      if (snapshotTotals) {
        const base = reconcileSupplierSourcePartition({
          totalSuppliers: snapshotTotals.totalVendors,
          subscriptionVendors: snapshotTotals.subscriptionVendors,
          subscriptionVendorsCount: snapshotTotals.subscriptionVendors,
          networkSuppliers: snapshotTotals.networkSuppliers,
          buyerUploaded: snapshotTotals.buyerUploaded,
          verifiedActive: snapshotTotals.verifiedActive,
        });
        const vendorLoginsCount = await getVendorLoginsCountSafe();
        return {
          ...base,
          vendorLoginsCount,
          catalogOnlySuppliersCount: Math.max(0, base.totalSuppliers - vendorLoginsCount),
        };
      }
      const result = await pool.query(SELLER_KPI_PG_SQL, [], {
        d1: true,
        d1Text: SELLER_KPI_D1_SQL,
        useCache: true,
        tag: 'vendors',
        ttlMs: KPI_LOCAL_CACHE_TTL_MS,
      });
      const row = result.rows?.[0] || {};
      const liveBase = reconcileSupplierSourcePartition({
        totalSuppliers: Number(row.total_suppliers) || 0,
        subscriptionVendors: Number(row.subscription_vendors) || 0,
        subscriptionVendorsCount: Number(row.subscription_vendors) || 0,
        networkSuppliers: Number(row.network_suppliers) || 0,
        buyerUploaded: Number(row.buyer_uploaded) || 0,
        verifiedActive: Number(row.verified_active) || 0,
      });
      const vendorLoginsCount = await getVendorLoginsCountSafe();
      return {
        ...liveBase,
        vendorLoginsCount,
        catalogOnlySuppliersCount: Math.max(0, liveBase.totalSuppliers - vendorLoginsCount),
      };
    });
    const totalSuppliers = Number(counts.totalSuppliers) || 0;
    const vendorLoginsCount = typeof counts.vendorLoginsCount === 'number' ? counts.vendorLoginsCount : 0;
    const catalogOnlySuppliersCount = typeof counts.catalogOnlySuppliersCount === 'number'
      ? counts.catalogOnlySuppliersCount
      : Math.max(0, totalSuppliers - vendorLoginsCount);
    return {
      ...counts,
      vendorLoginsCount,
      catalogOnlySuppliersCount,
    };
  } catch {
    return computeSellerKPIStatsFromVendors(storeService.getVendors() || []);
  }
}

async function getSubscriptionBuyersPageFromDB({
  search = '',
  limit = 10,
  offset = 0,
} = {}) {
  if (!pool.hasStorage()) {
    const all = (storeService.getBuyerAccounts() || []).filter(isPaidBuyerRecord);
    return { rows: all.slice(offset, offset + limit), totalCount: all.length };
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const cleanSearch = String(search || '').trim().toLowerCase();
  const params = [];
  let pgSearchClause = '';
  let d1SearchClause = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    pgSearchClause = ` AND (lower(COALESCE(b.raw->>'organizationName', '')) LIKE $1 OR lower(COALESCE(b.corporate_email, '')) LIKE $1 OR lower(COALESCE(b.raw->>'contactPerson', '')) LIKE $1 OR lower(COALESCE(b.raw->>'subscriptionPlan', '')) LIKE $1)`;
    d1SearchClause = ` AND (lower(COALESCE(json_extract(b.raw, '$.organizationName'), '')) LIKE $1 OR lower(COALESCE(b.corporate_email, '')) LIKE $1 OR lower(COALESCE(json_extract(b.raw, '$.contactPerson'), '')) LIKE $1 OR lower(COALESCE(json_extract(b.raw, '$.subscriptionPlan'), '')) LIKE $1)`;
  }
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const queryParams = [...params, safeLimit, safeOffset];

  const pgSql = `SELECT b.id, b.corporate_email, b.status, b.raw, COUNT(*) OVER()::int AS total_count
    FROM buyer_accounts b
    WHERE ${buildPaidBuyerAliasSql('pg', 'b')}${pgSearchClause}
    ORDER BY b.updated_at DESC, b.id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const d1Sql = `SELECT b.id, b.corporate_email, b.status, b.raw, CAST(COUNT(*) OVER() AS INTEGER) AS total_count
    FROM buyer_accounts b
    WHERE ${buildPaidBuyerAliasSql('d1', 'b')}${d1SearchClause}
    ORDER BY b.updated_at DESC, b.id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const result = await pool.query(pgSql, queryParams, {
    d1: true,
    d1Text: d1Sql,
    useCache: !cleanSearch,
    tag: 'buyer_accounts',
    ttlMs: RFQ_KPI_CACHE_TTL_MS,
  });
  const rawRows = result?.rows || [];
  let totalCount = rawRows.length > 0 && rawRows[0].total_count !== undefined
    ? Number(rawRows[0].total_count)
    : 0;
  if (rawRows.length === 0 && safeOffset > 0) {
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count FROM buyer_accounts b WHERE ${buildPaidBuyerAliasSql('pg', 'b')}${pgSearchClause}`,
      params,
      {
        d1: true,
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total_count FROM buyer_accounts b WHERE ${buildPaidBuyerAliasSql('d1', 'b')}${d1SearchClause}`,
        useCache: !cleanSearch,
        tag: 'buyer_accounts',
        ttlMs: RFQ_KPI_CACHE_TTL_MS,
      }
    );
    totalCount = Number(countRes?.rows?.[0]?.total_count) || 0;
  }
  const rows = rawRows.map((r) => {
    const parsed = typeof r.raw === 'string' ? JSON.parse(r.raw) : (r.raw || {});
    return reconcileBuyerSubscriptionFields({
      ...parsed,
      id: parsed.id || r.id,
      corporateEmail: parsed.corporateEmail || r.corporate_email || '',
      status: parsed.status || r.status || '',
    });
  });
  return { rows, totalCount };
}

async function getDirectoryRfqsPageFromDB({
  bucket = 'all',
  search = '',
  limit = 10,
  offset = 0,
} = {}) {
  if (!pool.hasStorage()) {
    const all = storeService.getRFQs ? storeService.getRFQs() : [];
    return { rows: all.slice(offset, offset + limit), totalCount: all.length };
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const cleanBucket = String(bucket || 'all').toLowerCase();
  const cleanSearch = String(search || '').trim().toLowerCase();
  const params = [];

  let pgBucketClause = '1=1';
  let d1BucketClause = '1=1';
  if (cleanBucket === 'paid') {
    pgBucketClause = buildPaidRfqPredicateSql('pg', 'rf');
    d1BucketClause = buildPaidRfqPredicateSql('d1', 'rf');
  } else if (cleanBucket === 'free') {
    pgBucketClause = `NOT (${buildPaidRfqPredicateSql('pg', 'rf')})`;
    d1BucketClause = `NOT (${buildPaidRfqPredicateSql('d1', 'rf')})`;
  }

  let pgSearchClause = '';
  let d1SearchClause = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    pgSearchClause = ` AND (lower(COALESCE(rf.rfq_number, rf.raw->>'rfqNumber', '')) LIKE $1 OR lower(COALESCE(rf.raw->>'title', '')) LIKE $1 OR lower(COALESCE(rf.raw->>'buyerAccountName', '')) LIKE $1)`;
    d1SearchClause = ` AND (lower(COALESCE(rf.rfq_number, json_extract(rf.raw, '$.rfqNumber'), '')) LIKE $1 OR lower(COALESCE(json_extract(rf.raw, '$.title'), '')) LIKE $1 OR lower(COALESCE(json_extract(rf.raw, '$.buyerAccountName'), '')) LIKE $1)`;
  }

  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const queryParams = [...params, safeLimit, safeOffset];

  const pgSql = `SELECT rf.id, rf.rfq_number, rf.status, rf.created_at, rf.raw, COUNT(*) OVER()::int AS total_count
    FROM rfqs rf
    WHERE ${pgBucketClause}${pgSearchClause}
    ORDER BY rf.created_at DESC, rf.id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const d1Sql = `SELECT rf.id, rf.rfq_number, rf.status, rf.created_at, rf.raw, CAST(COUNT(*) OVER() AS INTEGER) AS total_count
    FROM rfqs rf
    WHERE ${d1BucketClause}${d1SearchClause}
    ORDER BY rf.created_at DESC, rf.id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const result = await pool.query(pgSql, queryParams, {
    d1: true,
    d1Text: d1Sql,
    useCache: !cleanSearch,
    tag: 'rfqs',
    ttlMs: RFQ_KPI_CACHE_TTL_MS,
  });
  const rawRows = result?.rows || [];
  let totalCount = rawRows.length > 0 && rawRows[0].total_count !== undefined
    ? Number(rawRows[0].total_count)
    : 0;
  if (rawRows.length === 0 && safeOffset > 0) {
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count FROM rfqs rf WHERE ${pgBucketClause}${pgSearchClause}`,
      params,
      {
        d1: true,
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total_count FROM rfqs rf WHERE ${d1BucketClause}${d1SearchClause}`,
        useCache: !cleanSearch,
        tag: 'rfqs',
        ttlMs: RFQ_KPI_CACHE_TTL_MS,
      }
    );
    totalCount = Number(countRes?.rows?.[0]?.total_count) || 0;
  }
  const rows = rawRows.map((r) => {
    const parsed = typeof r.raw === 'string' ? JSON.parse(r.raw) : (r.raw || {});
    return {
      ...parsed,
      id: parsed.id || r.id,
      rfqNumber: parsed.rfqNumber || r.rfq_number || r.id,
      status: parsed.status || r.status || 'OPEN',
      createdAt: parsed.createdAt || r.created_at,
    };
  });
  return { rows, totalCount };
}

async function getSubscriptionVendorsPageFromDB({
  search = '',
  limit = 10,
  offset = 0,
} = {}) {
  if (!pool.hasStorage()) {
    const all = (storeService.getVendors() || []).filter(isPaidVendorRecord);
    return { rows: all.slice(offset, offset + limit), totalCount: all.length };
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 100);
  const safeOffset = Math.max(Number(offset) || 0, 0);
  const cleanSearch = String(search || '').trim().toLowerCase();
  const params = [];
  let pgSearchClause = '';
  let d1SearchClause = '';
  if (cleanSearch) {
    params.push(`%${cleanSearch}%`);
    pgSearchClause = ` AND (lower(COALESCE(raw->>'name', '')) LIKE $1 OR lower(COALESCE(email, '')) LIKE $1 OR lower(COALESCE(raw->>'subscriptionPlan', raw->>'subscribedPlan', raw->>'plan', '')) LIKE $1)`;
    d1SearchClause = ` AND (lower(COALESCE(json_extract(raw, '$.name'), '')) LIKE $1 OR lower(COALESCE(email, '')) LIKE $1 OR lower(COALESCE(json_extract(raw, '$.subscriptionPlan'), json_extract(raw, '$.subscribedPlan'), json_extract(raw, '$.plan'), '')) LIKE $1)`;
  }
  const limitIdx = params.length + 1;
  const offsetIdx = params.length + 2;
  const queryParams = [...params, safeLimit, safeOffset];

  // Uses PAID_VENDOR_SQL_D1 verbatim so D1 serves from migration 0044 partial index
  // idx_vendors_paid_subscriptions_created_at without scanning 600k+ vendors.
  const pgSql = `SELECT id, email, status, major_category, created_at, raw, COUNT(*) OVER()::int AS total_count
    FROM vendors
    WHERE ${PAID_VENDOR_SQL_PG}${pgSearchClause}
    ORDER BY created_at DESC, id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;
  const d1Sql = `SELECT id, email, status, major_category, created_at, raw, CAST(COUNT(*) OVER() AS INTEGER) AS total_count
    FROM vendors
    WHERE ${PAID_VENDOR_SQL_D1}${d1SearchClause}
    ORDER BY created_at DESC, id ASC
    LIMIT $${limitIdx} OFFSET $${offsetIdx}`;

  const result = await pool.query(pgSql, queryParams, {
    d1: true,
    d1Text: d1Sql,
    useCache: !cleanSearch,
    tag: 'vendors',
    ttlMs: RFQ_KPI_CACHE_TTL_MS,
  });
  const rawRows = result?.rows || [];
  let totalCount = rawRows.length > 0 && rawRows[0].total_count !== undefined
    ? Number(rawRows[0].total_count)
    : 0;
  if (rawRows.length === 0 && safeOffset > 0) {
    const countRes = await pool.query(
      `SELECT COUNT(*)::int AS total_count FROM vendors WHERE ${PAID_VENDOR_SQL_PG}${pgSearchClause}`,
      params,
      {
        d1: true,
        d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total_count FROM vendors WHERE ${PAID_VENDOR_SQL_D1}${d1SearchClause}`,
        useCache: !cleanSearch,
        tag: 'vendors',
        ttlMs: RFQ_KPI_CACHE_TTL_MS,
      }
    );
    totalCount = Number(countRes?.rows?.[0]?.total_count) || 0;
  }
  const rows = rawRows.map((r) => {
    const parsed = typeof r.raw === 'string' ? JSON.parse(r.raw) : (r.raw || {});
    return {
      ...parsed,
      id: parsed.id || r.id,
      email: parsed.email || r.email || '',
      status: parsed.status || r.status || '',
      majorCategory: parsed.majorCategory || r.major_category || '',
      createdAt: parsed.createdAt || r.created_at,
    };
  });
  return { rows, totalCount };
}

module.exports = {
  FREE_VENDOR_PLANS,
  FREE_BUYER_PLANS,
  PAID_BUYER_SQL_PG,
  PAID_BUYER_SQL_D1,
  PAID_VENDOR_SQL_PG,
  PAID_VENDOR_SQL_D1,
  buildPaidRfqPredicateSql,
  buildEffectiveBuyerModeSql,
  isPaidBuyerRecord,
  isPaidVendorRecord,
  computeBuyerKPIStatsFromAccounts,
  computeSellerKPIStatsFromVendors,
  getBuyerDirectoryKPIStatsFromDB,
  getRfqKPIStatsFromDB,
  getSubscriptionBuyersPageFromDB,
  getSubscriptionVendorsPageFromDB,
  getDirectoryRfqsPageFromDB,
  getSellerDirectoryKPIStatsFromDB,
  invalidateDirectoryKpiCache,
};
