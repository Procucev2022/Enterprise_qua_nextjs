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
} = require('./vendorKpiSql');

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
    const m = b.sourcingMode || 'Mode_0';
    if (modeCounts[m] !== undefined) modeCounts[m]++;
    else modeCounts.Mode_0++;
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

const PAID_BUYER_SQL_PG = `((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (raw->>'subscriptionTier' IS NOT NULL AND lower(raw->>'subscriptionTier') NOT LIKE '%free%') OR raw->>'isSubscribed' = 'true')`;
const PAID_BUYER_SQL_D1 = `((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (json_extract(raw, '$.subscriptionTier') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionTier')) NOT LIKE '%free%') OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true')`;

function buildPaidBuyerAliasSql(dialect, alias) {
  const base = dialect === 'd1' ? PAID_BUYER_SQL_D1 : PAID_BUYER_SQL_PG;
  return base.replace(/\braw\b/g, `${alias}.raw`);
}

const RFQ_PAID_FLAG_VALUE = 'true';
const RFQ_KPI_PG_SQL = `
  SELECT
    COUNT(*)::int AS total_rfqs,
    COUNT(CASE
      WHEN rf.raw->>'isPaid' = $1
        OR rf.raw->>'isPaidPlan' = $1
        OR rf.raw->>'isPaidRfq' = $1
        OR EXISTS (
          SELECT 1 FROM buyer_accounts pb
          WHERE ${buildPaidBuyerAliasSql('pg', 'pb')}
            AND (
              pb.id = rf.raw->>'buyerAccountId'
              OR (rf.raw->>'raisedByEmail' IS NOT NULL AND lower(trim(pb.corporate_email)) = lower(trim(rf.raw->>'raisedByEmail')))
              OR (rf.raw->>'buyerAccountName' IS NOT NULL AND lower(trim(pb.raw->>'organizationName')) = lower(trim(rf.raw->>'buyerAccountName')))
            )
        )
      THEN 1
    END)::int AS paid_rfqs
  FROM rfqs rf
`;
const RFQ_KPI_D1_SQL = `
  SELECT
    CAST(COUNT(*) AS INTEGER) AS total_rfqs,
    CAST(COUNT(CASE
      WHEN json_extract(rf.raw, '$.isPaid') IN (1, $1)
        OR json_extract(rf.raw, '$.isPaidPlan') IN (1, $1)
        OR json_extract(rf.raw, '$.isPaidRfq') IN (1, $1)
        OR EXISTS (
          SELECT 1 FROM buyer_accounts pb
          WHERE ${buildPaidBuyerAliasSql('d1', 'pb')}
            AND (
              pb.id = json_extract(rf.raw, '$.buyerAccountId')
              OR (json_extract(rf.raw, '$.raisedByEmail') IS NOT NULL AND pb.corporate_email = lower(trim(json_extract(rf.raw, '$.raisedByEmail'))) COLLATE NOCASE)
              OR (json_extract(rf.raw, '$.buyerAccountName') IS NOT NULL AND lower(trim(json_extract(pb.raw, '$.organizationName'))) = lower(trim(json_extract(rf.raw, '$.buyerAccountName'))))
            )
        )
      THEN 1
    END) AS INTEGER) AS paid_rfqs
  FROM rfqs rf
`;

async function getRfqKPIStatsFromDB() {
  if (!pool.hasStorage()) return null;
  try {
    const result = await pool.query(RFQ_KPI_PG_SQL, [RFQ_PAID_FLAG_VALUE], {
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
    COUNT(CASE WHEN b.id IS NOT NULL AND ${buildPaidBuyerAliasSql('pg', 'b')} THEN 1 END)::int AS subscription_buyers,
    COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_0' OR b.raw->>'sourcingMode' IS NULL THEN 1 END)::int AS mode_0,
    COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_1' THEN 1 END)::int AS mode_1,
    COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_2' THEN 1 END)::int AS mode_2,
    COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_3' THEN 1 END)::int AS mode_3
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
    CAST(COUNT(CASE WHEN b.id IS NOT NULL AND ${buildPaidBuyerAliasSql('d1', 'b')} THEN 1 END) AS INTEGER) AS subscription_buyers,
    CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_0' OR json_extract(b.raw, '$.sourcingMode') IS NULL THEN 1 END) AS INTEGER) AS mode_0,
    CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_1' THEN 1 END) AS INTEGER) AS mode_1,
    CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_2' THEN 1 END) AS INTEGER) AS mode_2,
    CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_3' THEN 1 END) AS INTEGER) AS mode_3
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

module.exports = {
  FREE_VENDOR_PLANS,
  FREE_BUYER_PLANS,
  PAID_BUYER_SQL_PG,
  PAID_BUYER_SQL_D1,
  PAID_VENDOR_SQL_PG,
  PAID_VENDOR_SQL_D1,
  isPaidBuyerRecord,
  isPaidVendorRecord,
  computeBuyerKPIStatsFromAccounts,
  computeSellerKPIStatsFromVendors,
  getBuyerDirectoryKPIStatsFromDB,
  getRfqKPIStatsFromDB,
  getSellerDirectoryKPIStatsFromDB,
  invalidateDirectoryKpiCache,
};
