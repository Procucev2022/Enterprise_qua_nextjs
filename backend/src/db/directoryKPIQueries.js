// ==============================================================================
// DIRECTORY KPI QUERIES (Cloudflare D1 & PostgreSQL)
// ==============================================================================
// Live database aggregate queries for Buyers Directory and Sellers Directory KPI cards.
// ==============================================================================

const pool = require('./pool');
const { queryCache } = require('./queryCache');
const { BUYER_ROLE_SQL_LIST } = require('./identityQueries');
const storeService = require('../services/storeService');
const r2Client = require('../services/r2Client');
const vendorStatSnapshotQueries = require('./vendorStatSnapshotQueries');
const { PAID_VENDOR_SQL_PG, PAID_VENDOR_SQL_D1, SELLER_KPI_COLUMNS_D1 } = require('./vendorKpiSql');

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
  } catch {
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

function computeSellerKPIStatsFromVendors(vendors = []) {
  const list = Array.isArray(vendors) ? vendors.filter(Boolean) : [];
  const subscriptionVendors = list.filter(isPaidVendorRecord).length;
  return {
    totalSuppliers: list.length,
    subscriptionVendors,
    subscriptionVendorsCount: subscriptionVendors,
    networkSuppliers: list.filter((v) => v.source === 'procucev_network' || (!v.buyerId && !v.buyerAccountId)).length,
    buyerUploaded: list.filter((v) => v.source === 'buyer_uploaded' || v.buyerId || v.buyerAccountId).length,
    verifiedActive: list.filter((v) => String(v.status || '').toUpperCase().includes('ACTIVE') || String(v.status || '').toUpperCase().includes('VERIFIED')).length,
  };
}

const PAID_BUYER_SQL_PG = `((raw->>'subscriptionPlan' IS NOT NULL AND lower(raw->>'subscriptionPlan') NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (raw->>'subscriptionTier' IS NOT NULL AND lower(raw->>'subscriptionTier') NOT LIKE '%free%') OR raw->>'isSubscribed' = 'true')`;
const PAID_BUYER_SQL_D1 = `((json_extract(raw, '$.subscriptionPlan') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionPlan')) NOT IN ('free_trial', 'free_tier', 'free', 'none', '')) OR (json_extract(raw, '$.subscriptionTier') IS NOT NULL AND lower(json_extract(raw, '$.subscriptionTier')) NOT LIKE '%free%') OR json_extract(raw, '$.isSubscribed') = 1 OR json_extract(raw, '$.isSubscribed') = 'true')`;

function buildPaidBuyerAliasSql(dialect, alias) {
  const base = dialect === 'd1' ? PAID_BUYER_SQL_D1 : PAID_BUYER_SQL_PG;
  return base.replace(/\braw\b/g, `${alias}.raw`);
}

async function getRfqKPIStatsFromDB() {
  if (!pool.hasStorage()) return null;
  const paidBuyerPg = buildPaidBuyerAliasSql('pg', 'pb');
  const paidBuyerD1 = buildPaidBuyerAliasSql('d1', 'pb');
  const pgSql = `
    SELECT
      COUNT(*)::int AS total_rfqs,
      COUNT(CASE
        WHEN rf.raw->>'isPaid' = 'true'
          OR rf.raw->>'isPaidPlan' = 'true'
          OR rf.raw->>'isPaidRfq' = 'true'
          OR EXISTS (
            SELECT 1 FROM buyer_accounts pb
            WHERE ${paidBuyerPg}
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
  const d1Sql = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS total_rfqs,
      CAST(COUNT(CASE
        WHEN json_extract(rf.raw, '$.isPaid') IN (1, 'true')
          OR json_extract(rf.raw, '$.isPaidPlan') IN (1, 'true')
          OR json_extract(rf.raw, '$.isPaidRfq') IN (1, 'true')
          OR EXISTS (
            SELECT 1 FROM buyer_accounts pb
            WHERE ${paidBuyerD1}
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
  try {
    const result = await pool.query(pgSql, [], {
      d1: true,
      d1Text: d1Sql,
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
  } catch {
    return null;
  }
}

async function getBuyerDirectoryKPIStatsFromDB() {
  if (!pool.hasStorage()) {
    return computeBuyerKPIStatsFromAccounts(storeService.getBuyerAccounts() || []);
  }
  const paidBuyerPg = buildPaidBuyerAliasSql('pg', 'b');
  const paidBuyerD1 = buildPaidBuyerAliasSql('d1', 'b');
  const pgSql = `
    SELECT
      COUNT(*)::int AS total_buyers,
      COUNT(CASE
        WHEN b.status IN ('ACTIVE_VERIFIED', 'VERIFIED')
          OR b.raw->>'status' IN ('ACTIVE_VERIFIED', 'VERIFIED')
          OR (b.id IS NULL AND COALESCE(u.is_active, true) = true)
        THEN 1
      END)::int AS verified_buyers,
      COUNT(CASE WHEN b.id IS NOT NULL AND ${paidBuyerPg} THEN 1 END)::int AS subscription_buyers,
      COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_0' OR b.raw->>'sourcingMode' IS NULL THEN 1 END)::int AS mode_0,
      COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_1' THEN 1 END)::int AS mode_1,
      COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_2' THEN 1 END)::int AS mode_2,
      COUNT(CASE WHEN b.raw->>'sourcingMode' = 'Mode_3' THEN 1 END)::int AS mode_3
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE lower(r.role_name) IN (${BUYER_ROLE_SQL_LIST})
  `;
  const d1Sql = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS total_buyers,
      CAST(COUNT(CASE
        WHEN b.status IN ('ACTIVE_VERIFIED', 'VERIFIED')
          OR json_extract(b.raw, '$.status') IN ('ACTIVE_VERIFIED', 'VERIFIED')
          OR (b.id IS NULL AND COALESCE(u.is_active, 1) = 1)
        THEN 1
      END) AS INTEGER) AS verified_buyers,
      CAST(COUNT(CASE WHEN b.id IS NOT NULL AND ${paidBuyerD1} THEN 1 END) AS INTEGER) AS subscription_buyers,
      CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_0' OR json_extract(b.raw, '$.sourcingMode') IS NULL THEN 1 END) AS INTEGER) AS mode_0,
      CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_1' THEN 1 END) AS INTEGER) AS mode_1,
      CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_2' THEN 1 END) AS INTEGER) AS mode_2,
      CAST(COUNT(CASE WHEN json_extract(b.raw, '$.sourcingMode') = 'Mode_3' THEN 1 END) AS INTEGER) AS mode_3
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE lower(r.role_name) IN (${BUYER_ROLE_SQL_LIST})
  `;
  try {
    const counts = await getCachedKpiCounts(KPI_R2_KEYS.BUYER, async () => {
      const result = await pool.query(pgSql, [], {
        d1: true,
        d1Text: d1Sql,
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

async function getSellerDirectoryKPIStatsFromDB() {
  if (!pool.hasStorage()) {
    return computeSellerKPIStatsFromVendors(storeService.getVendors() || []);
  }
  const pgSql = `
    SELECT 
      COUNT(*)::int AS total_suppliers,
      COUNT(CASE WHEN (raw->>'subscriptionPlan' IS NOT NULL AND raw->>'subscriptionPlan' NOT IN ('none', 'free_tier')) OR (raw->>'subscribedPlan' IS NOT NULL AND raw->>'subscribedPlan' NOT IN ('none', 'free_tier')) OR (raw->>'plan' IS NOT NULL AND raw->>'plan' NOT IN ('none', 'free_tier')) OR raw->>'isSubscribed' = 'true' THEN 1 END)::int AS subscription_vendors,
      COUNT(CASE WHEN ${PAID_VENDOR_SQL_PG} THEN 1 END)::int AS subscription_vendors,
      COUNT(CASE WHEN raw->>'source' = 'procucev_network' OR (raw->>'buyerId' IS NULL AND raw->>'buyerAccountId' IS NULL) THEN 1 END)::int AS network_suppliers,
      COUNT(CASE WHEN raw->>'source' = 'buyer_uploaded' OR raw->>'buyerId' IS NOT NULL OR raw->>'buyerAccountId' IS NOT NULL THEN 1 END)::int AS buyer_uploaded,
      COUNT(CASE WHEN status IN ('ACTIVE_VERIFIED', 'VERIFIED', 'ACTIVE') OR raw->>'status' ILIKE '%ACTIVE%' OR raw->>'status' ILIKE '%VERIFIED%' THEN 1 END)::int AS verified_active
    FROM vendors
  `;
  // The paid count is the only subscription_vendors column: with two columns of that name the
  // row kept the second one, so the first never reached a KPI card.
  const d1Sql = `
    SELECT
      ${SELLER_KPI_COLUMNS_D1}
    FROM vendors
  `;
  try {
    const counts = await getCachedKpiCounts(KPI_R2_KEYS.SELLER, async () => {
      // On D1 the daily snapshot plus the vendors created since its cutoff replaces a scan of
      // every vendor (about 1.27M rows read and 6.7 s per run on the prod clone).
      const snapshotTotals = await vendorStatSnapshotQueries.getVendorTotals();
      if (snapshotTotals) {
        return {
          totalSuppliers: snapshotTotals.totalVendors,
          subscriptionVendors: snapshotTotals.subscriptionVendors,
          subscriptionVendorsCount: snapshotTotals.subscriptionVendors,
          networkSuppliers: snapshotTotals.networkSuppliers,
          buyerUploaded: snapshotTotals.buyerUploaded,
          verifiedActive: snapshotTotals.verifiedActive,
        };
      }
      const result = await pool.query(pgSql, [], {
        d1: true,
        d1Text: d1Sql,
        useCache: true,
        tag: 'vendors',
        ttlMs: KPI_LOCAL_CACHE_TTL_MS,
      });
      const row = result.rows?.[0] || {};
      return {
        totalSuppliers: Number(row.total_suppliers) || 0,
        subscriptionVendors: Number(row.subscription_vendors) || 0,
        subscriptionVendorsCount: Number(row.subscription_vendors) || 0,
        networkSuppliers: Number(row.network_suppliers) || 0,
        buyerUploaded: Number(row.buyer_uploaded) || 0,
        verifiedActive: Number(row.verified_active) || 0,
      };
    });
    return { ...counts };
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
