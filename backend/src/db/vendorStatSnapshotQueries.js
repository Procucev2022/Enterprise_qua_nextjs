// ==============================================================================
// VENDOR STAT SNAPSHOTS (Cloudflare D1)
// ==============================================================================
// Whole-table vendor aggregates read every vendor row. On the prod clone (~634k vendors) the
// supplier KPI cards read 1.27M rows and ran for 6.7 s, the vendor growth chart read 634k rows,
// and a buyer's category total in the vendor directory read every vendor in that category.
// D1 runs one query at a time, so each of those held up every other request.
//
// The daily cron (30 0 * * * in worker.mjs) stores those aggregates for the vendors created
// before a cutoff date (that day, UTC) in vendor_stat_snapshots. A request adds the vendors
// created since the cutoff, which it reads through the created_at indexes, so it reads only the
// newest vendors.
//
// Trade-off: a vendor that existed before the cutoff and changed later (status, category, owner,
// plan) or was deleted is counted as it was at the cutoff until the next daily refresh. New
// vendors are counted at once.
//
// The snapshot is written only by the crons: the daily run refreshes it, and the 10-minute run
// writes any snapshot that is missing or too old (refreshMissingVendorStatSnapshots), so a new
// database or a missed daily run is filled within ten minutes. Without a usable snapshot (not
// written yet, older than VENDOR_STAT_SNAPSHOT_CONFIG.MAX_AGE_DAYS, or not on D1) every reader
// here returns null and the caller runs its full live query, as before.
// ==============================================================================

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { logger } = require('../services/loggerService');
const { VENDOR_STAT_SNAPSHOT_CONFIG } = require('../config/constants');
const { SELLER_KPI_COLUMNS_D1 } = require('./vendorKpiSql');

const DAY_MS = 24 * 60 * 60 * 1000;
const SNAPSHOT_TABLE_TAG = 'vendor_stat_snapshots';

// No buyer owns the vendor: the public half of the buyer-scoped directory filter in
// domainQueries.buildVendorsPageQuerySpec, which matches the same rows. The unary + keeps
// SQLite off the buyer-id indexes: almost every vendor is public, so reading them through an
// index costs an index row and a table row each.
const PUBLIC_VENDOR_SQL = "(+lower(json_extract(raw,'$.buyerId')) IS NULL AND +lower(json_extract(raw,'$.buyerAccountId')) IS NULL)";
const OWNED_VENDOR_SQL = "NOT (lower(json_extract(raw,'$.buyerId')) IS NULL AND lower(json_extract(raw,'$.buyerAccountId')) IS NULL)";
// The activeOnly / publicOnly status filter of the vendor directory.
const ACTIVE_VENDOR_SQL = "(status IS NULL OR upper(status) != 'INACTIVE')";
// Public listing predicate matching migration 0032's idx_vendors_public_created_at.
const PUBLIC_LISTING_ACTIVE_SQL = `((source IS NULL OR source NOT IN ('buyer_manual', 'buyer_uploaded', 'buyer_excel', 'historical_purchase_dump')) AND +json_extract(raw,'$.buyerId') IS NULL AND +json_extract(raw,'$.buyerAccountId') IS NULL AND ${ACTIVE_VENDOR_SQL})`;

/**
 * Supplier KPI counts and per-month vendor counts for one created_at range, in one statement.
 * The snapshot passes the rows before the cutoff, a request the rows from the cutoff on.
 */
function totalsStatement(rowRangeSql, monthRangeSql) {
  return `SELECT
      ${SELLER_KPI_COLUMNS_D1},
      CAST(COUNT(CASE WHEN ${PUBLIC_LISTING_ACTIVE_SQL} THEN 1 END) AS INTEGER) AS public_active,
      (SELECT json_group_object(ym, cnt) FROM (
        SELECT substr(created_at, 1, 7) AS ym, CAST(COUNT(*) AS INTEGER) AS cnt
          FROM vendors WHERE ${monthRangeSql} GROUP BY ym
      )) AS monthly_json
    FROM vendors WHERE ${rowRangeSql}`;
}

// A full scan once a day. The unary + on created_at (and on major_category below) makes it one pass
// over the table instead of an index range plus a table lookup per row.
const SNAPSHOT_TOTALS_SQL = totalsStatement('(+created_at < $1 OR +created_at IS NULL)', 'created_at < $1');
// Served by idx_vendors_created_at: reads only the vendors created since the cutoff.
const RECENT_TOTALS_SQL = totalsStatement('created_at >= $1', 'created_at >= $1');

// Public vendors per category, for the vendor directory's category totals. lower() and the
// directory's COLLATE NOCASE comparison both fold ASCII letters only, so they group alike.
const SNAPSHOT_PUBLIC_CATEGORY_SQL = `SELECT lower(major_category) AS category_key,
      CAST(COUNT(*) AS INTEGER) AS public_all,
      CAST(COUNT(CASE WHEN ${ACTIVE_VENDOR_SQL} THEN 1 END) AS INTEGER) AS public_active,
      MIN(TRIM(major_category)) AS display_name
    FROM vendors
    WHERE (+created_at < $1 OR +created_at IS NULL) AND +major_category IS NOT NULL AND ${PUBLIC_VENDOR_SQL}
    GROUP BY category_key`;

/**
 * The live part of a buyer's category total: public vendors in the category created since the
 * cutoff (idx_vendors_major_category_created_at), plus the buyer's own vendors in it. The own
 * vendors are found through the three buyer-id indexes; the unary + on major_category keeps
 * SQLite from walking every vendor in the category instead.
 */
function scopedCategoryRecentSql(activeOnly) {
  const activeSql = activeOnly ? ` AND ${ACTIVE_VENDOR_SQL}` : '';
  return `SELECT
      (SELECT CAST(COUNT(*) AS INTEGER) FROM vendors
        WHERE major_category = $1 COLLATE NOCASE AND created_at >= $2 AND ${PUBLIC_VENDOR_SQL}${activeSql}) AS recent_public,
      (SELECT CAST(COUNT(*) AS INTEGER) FROM vendors
        WHERE rowid IN (
          SELECT rowid FROM vendors WHERE lower(json_extract(raw,'$.buyerId')) = lower($3)
          UNION SELECT rowid FROM vendors WHERE lower(json_extract(raw,'$.buyerAccountId')) = lower($3)
          UNION SELECT rowid FROM vendors WHERE lower(json_extract(raw,'$.buyerEmail')) = lower($3)
        )
        AND +major_category = $1 COLLATE NOCASE AND ${OWNED_VENDOR_SQL}${activeSql}) AS own_vendors`;
}

const READ_SNAPSHOT_SQL = 'SELECT cutoff_date, payload FROM vendor_stat_snapshots WHERE snapshot_key = $1';
const WRITE_SNAPSHOT_SQL = `INSERT INTO vendor_stat_snapshots (snapshot_key, cutoff_date, computed_at, payload)
  VALUES ($1, $2, $3, $4)
  ON CONFLICT (snapshot_key) DO UPDATE SET
    cutoff_date = excluded.cutoff_date,
    computed_at = excluded.computed_at,
    payload = excluded.payload`;

// Set when the snapshot table was missing; until then this isolate does not query it.
let snapshotTableMissingUntil = 0;

function isD1Runtime() {
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
}

function canWriteSnapshots() {
  return pool.hasStorage() && isD1Runtime();
}

function canUseSnapshots() {
  return canWriteSnapshots() && Date.now() >= snapshotTableMissingUntil;
}

/** 'YYYY-MM-DD' in UTC. created_at values ('YYYY-MM-DD HH:MM:SS' or ISO 8601) compare with it as text. */
function utcDate(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Folds ASCII letters only, as SQLite's lower() and COLLATE NOCASE do. */
function asciiLower(value) {
  return String(value).replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

function toCount(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function parseMonthly(json) {
  if (!json) return {};
  try {
    const parsed = JSON.parse(json);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function isMissingSnapshotTableError(err) {
  return /no such table:\s*vendor_stat_snapshots|relation "?vendor_stat_snapshots"? does not exist/i.test(String(err?.message || ''));
}

/**
 * The stored snapshot if it is recent enough to build on, else null. `useCache: false` reads the
 * row itself, so a snapshot another isolate wrote within the cache TTL is seen.
 */
async function readUsableSnapshot(snapshotKey, now, { useCache = true } = {}) {
  let result;
  try {
    result = await pool.query(READ_SNAPSHOT_SQL, [snapshotKey], {
      d1: true,
      useCache,
      tag: SNAPSHOT_TABLE_TAG,
      ttlMs: VENDOR_STAT_SNAPSHOT_CONFIG.READ_CACHE_TTL_MS,
    });
  } catch (err) {
    // Before migration 0052 the table does not exist yet: the caller counts live, as before.
    if (isMissingSnapshotTableError(err)) {
      snapshotTableMissingUntil = Date.now() + VENDOR_STAT_SNAPSHOT_CONFIG.MISSING_TABLE_RECHECK_MS;
      logger.warn('vendor_stat_snapshots does not exist yet (migration 0052); counting vendors live', {
        recheckInMs: VENDOR_STAT_SNAPSHOT_CONFIG.MISSING_TABLE_RECHECK_MS,
      }, 'DATABASE_QUERY');
      return null;
    }
    throw err;
  }
  const row = result.rows?.[0];
  if (!row) return null;
  const oldestUsable = utcDate(now - VENDOR_STAT_SNAPSHOT_CONFIG.MAX_AGE_DAYS * DAY_MS);
  if (typeof row.cutoff_date !== 'string' || row.cutoff_date < oldestUsable) return null;
  try {
    const payload = JSON.parse(row.payload);
    return payload && typeof payload === 'object' ? { cutoffDate: row.cutoff_date, payload } : null;
  } catch {
    logger.warn('Ignoring a vendor stat snapshot whose payload is not valid JSON', { snapshotKey }, 'DATABASE_QUERY');
    return null;
  }
}

async function writeSnapshot(snapshotKey, cutoffDate, now, payload) {
  await pool.query(
    WRITE_SNAPSHOT_SQL,
    [snapshotKey, cutoffDate, new Date(now).toISOString(), JSON.stringify(payload)],
    { d1: true }
  );
}

function totalsFromRow(row = {}) {
  return {
    totalVendors: toCount(row.total_suppliers),
    subscriptionVendors: toCount(row.subscription_vendors),
    networkSuppliers: toCount(row.network_suppliers),
    buyerUploaded: toCount(row.buyer_uploaded),
    verifiedActive: toCount(row.verified_active),
    publicActive: toCount(row.public_active),
    monthly: parseMonthly(row.monthly_json),
  };
}

/**
 * Vendor totals as of now: the snapshot plus the vendors created since its cutoff.
 * Returns { totalVendors, subscriptionVendors, networkSuppliers, buyerUploaded, verifiedActive,
 * monthly: { 'YYYY-MM': count }, cutoffDate }, or null when there is no usable snapshot.
 */
async function getVendorTotals({ now = Date.now() } = {}) {
  if (!canUseSnapshots()) return null;
  const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, now);
  if (!snapshot) return null;
  const recentResult = await pool.query(RECENT_TOTALS_SQL, [snapshot.cutoffDate], { d1: true });
  const recent = totalsFromRow(recentResult.rows?.[0]);
  const base = snapshot.payload;
  const monthly = { ...(base.monthly || {}) };
  for (const [month, count] of Object.entries(recent.monthly)) {
    monthly[month] = toCount(monthly[month]) + toCount(count);
  }
  return {
    totalVendors: toCount(base.totalVendors) + recent.totalVendors,
    subscriptionVendors: toCount(base.subscriptionVendors) + recent.subscriptionVendors,
    networkSuppliers: toCount(base.networkSuppliers) + recent.networkSuppliers,
    buyerUploaded: toCount(base.buyerUploaded) + recent.buyerUploaded,
    verifiedActive: toCount(base.verifiedActive) + recent.verifiedActive,
    publicActive: typeof base.publicActive === 'number' ? base.publicActive + recent.publicActive : null,
    monthly,
    cutoffDate: snapshot.cutoffDate,
  };
}

/**
 * Vendors a buyer's directory lists in one category: public vendors in the category plus the
 * buyer's own, with the directory's optional active-only filter. The same count as the directory's
 * live COUNT(*) for a category filter with no other filter; null when there is no usable snapshot.
 */
async function countScopedVendorsInCategory({ category, buyerId, activeOnly = false, now = Date.now() } = {}) {
  const trimmedCategory = String(category || '').trim();
  const trimmedBuyerId = String(buyerId || '').trim();
  if (!trimmedCategory || !trimmedBuyerId || !canUseSnapshots()) return null;
  const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, now);
  if (!snapshot) return null;
  const counts = Array.isArray(snapshot.payload[asciiLower(trimmedCategory)])
    ? snapshot.payload[asciiLower(trimmedCategory)]
    : [];
  const snapshotPublic = toCount(activeOnly ? counts[1] : counts[0]);
  const recentResult = await pool.query(
    scopedCategoryRecentSql(activeOnly),
    [trimmedCategory, snapshot.cutoffDate, trimmedBuyerId],
    { d1: true }
  );
  const row = recentResult.rows?.[0] || {};
  return snapshotPublic + toCount(row.recent_public) + toCount(row.own_vendors);
}

/**
 * Public vendors in one category from the daily snapshot plus recent public vendors created
 * since its cutoff. Returns null when no usable snapshot exists so the caller counts live.
 */
async function countPublicVendorsInCategory({ category, activeOnly = false, now = Date.now() } = {}) {
  const trimmedCategory = String(category || '').trim();
  if (!trimmedCategory || !canUseSnapshots()) return null;
  const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, now);
  if (!snapshot) return null;
  const counts = Array.isArray(snapshot.payload[asciiLower(trimmedCategory)])
    ? snapshot.payload[asciiLower(trimmedCategory)]
    : [];
  const snapshotPublic = toCount(activeOnly ? counts[1] : counts[0]);
  const activeSql = activeOnly ? ` AND ${ACTIVE_VENDOR_SQL}` : '';
  const recentResult = await pool.query(
    `SELECT CAST(COUNT(*) AS INTEGER) AS recent_public FROM vendors
      WHERE major_category = $1 COLLATE NOCASE AND created_at >= $2 AND ${PUBLIC_VENDOR_SQL}${activeSql}`,
    [trimmedCategory, snapshot.cutoffDate],
    { d1: true }
  );
  const row = recentResult.rows?.[0] || {};
  return snapshotPublic + toCount(row.recent_public);
}

/**
 * Distinct non-empty public major categories from the daily snapshot (1 row read instead of
 * scanning all ~630k rows in idx_vendors_major_category). Returns null when no usable snapshot exists.
 */
async function getPublicVendorCategories({ now = Date.now() } = {}) {
  if (!canUseSnapshots()) return null;
  const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, now);
  if (!snapshot) return null;
  const categories = Object.values(snapshot.payload || {})
    .map((entry) => (Array.isArray(entry) && typeof entry[2] === 'string' ? entry[2].trim() : ''))
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  return categories.length > 0 ? categories : null;
}

/** Recomputes the vendor totals snapshot (one full read of vendors). Run by the daily cron. */
async function refreshVendorTotalsSnapshot({ now = Date.now() } = {}) {
  if (!canWriteSnapshots()) return null;
  const cutoffDate = utcDate(now);
  const startedAt = Date.now();
  const result = await pool.query(SNAPSHOT_TOTALS_SQL, [cutoffDate], { d1: true });
  const payload = totalsFromRow(result.rows?.[0]);
  await writeSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, cutoffDate, now, payload);
  logger.info('Vendor totals snapshot refreshed', {
    cutoffDate,
    totalVendors: payload.totalVendors,
    months: Object.keys(payload.monthly).length,
    durationMs: Date.now() - startedAt,
  }, 'DATABASE_QUERY');
  return { cutoffDate, totalVendors: payload.totalVendors };
}

/** Recomputes the public vendors per category snapshot (one full read of vendors). Run by the daily cron. */
async function refreshVendorCategorySnapshot({ now = Date.now() } = {}) {
  if (!canWriteSnapshots()) return null;
  const cutoffDate = utcDate(now);
  const startedAt = Date.now();
  const result = await pool.query(SNAPSHOT_PUBLIC_CATEGORY_SQL, [cutoffDate], { d1: true });
  const payload = {};
  for (const row of result.rows || []) {
    if (typeof row.category_key !== 'string') continue;
    const displayName = typeof row.display_name === 'string' ? row.display_name.trim() : '';
    payload[row.category_key] = displayName
      ? [toCount(row.public_all), toCount(row.public_active), displayName]
      : [toCount(row.public_all), toCount(row.public_active)];
  }
  await writeSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, cutoffDate, now, payload);
  logger.info('Vendor category snapshot refreshed', {
    cutoffDate,
    categories: Object.keys(payload).length,
    durationMs: Date.now() - startedAt,
  }, 'DATABASE_QUERY');
  return { cutoffDate, categories: Object.keys(payload).length };
}

/**
 * Writes each vendor snapshot that has no usable row. Run by the 10-minute cron (worker.mjs).
 *
 * Without it, a database that had no snapshot yet (every environment right after migration 0052)
 * waited for the next 00:30 UTC run, and until then every supplier KPI request counted all vendors
 * live: on the test environment (2026-12-05) that read 1,267,703 rows for 6.7 s, and D1 rejected the
 * vendor searches queued behind it as overloaded. Each check is one primary-key read that skips the
 * read cache, so a snapshot another isolate just wrote is not computed again.
 * Returns { refreshed: [snapshot keys written] }.
 */
async function refreshMissingVendorStatSnapshots({ now = Date.now() } = {}) {
  const refreshed = [];
  const snapshots = [
    [VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, refreshVendorTotalsSnapshot],
    [VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, refreshVendorCategorySnapshot],
  ];
  for (const [snapshotKey, refresh] of snapshots) {
    // Off D1, or while the table is missing (migration 0052 not applied), nothing can be written.
    if (!canUseSnapshots()) break;
    const usable = await readUsableSnapshot(snapshotKey, now, { useCache: false });
    if (usable || !canUseSnapshots()) continue;
    await refresh({ now });
    refreshed.push(snapshotKey);
  }
  if (refreshed.length > 0) {
    logger.info('Wrote missing vendor stat snapshots', { refreshed }, 'DATABASE_QUERY');
  }
  return { refreshed };
}

/** Tests only: forget a missing-table result so the next reader queries again. */
function __resetForTests() {
  snapshotTableMissingUntil = 0;
}

module.exports = {
  getVendorTotals,
  countScopedVendorsInCategory,
  countPublicVendorsInCategory,
  getPublicVendorCategories,
  refreshVendorTotalsSnapshot,
  refreshVendorCategorySnapshot,
  refreshMissingVendorStatSnapshots,
  __resetForTests,
  SNAPSHOT_TOTALS_SQL,
  RECENT_TOTALS_SQL,
  SNAPSHOT_PUBLIC_CATEGORY_SQL,
  scopedCategoryRecentSql,
};
