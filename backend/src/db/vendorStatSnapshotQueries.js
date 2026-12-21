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
// To stay well inside D1's sliding 10-second resource window (a single monolithic scan of ~634k
// vendors read 3.17M rows in ~7.5 s and tripped "D1 DB is overloaded" before the snapshot INSERT
// could execute), each refresh walks `vendors` in small rowid chunks (`SEARCH vendors USING
// INTEGER PRIMARY KEY (rowid>? AND rowid<?)`), pauses between chunks, and checkpoints partial
// aggregates under `<snapshot_key>:progress` in `vendor_stat_snapshots`. If a run reaches its
// chunk/time budget or D1 reports overload, the next cron run resumes from the saved rowid cursor.
//
// Trade-off: a vendor that existed before the cutoff and changed later (status, category, owner,
// plan) or was deleted is counted as it was at the cutoff until the next daily refresh. New
// vendors are counted at once.
//
// The snapshot is written only by the crons: the daily run refreshes it, and the 10-minute run
// writes any snapshot that is missing or too old (refreshMissingVendorStatSnapshots), so a new
// database or a missed daily run is filled progressively without overloading D1. Without a usable
// snapshot (not written yet, older than VENDOR_STAT_SNAPSHOT_CONFIG.MAX_AGE_DAYS, or not on D1)
// every reader here returns null and the caller runs its full live query, as before.
// ==============================================================================

const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { queryCache } = require('./queryCache');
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
 * Used on the request path for the small tail of vendors created since the snapshot cutoff.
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

// Served by idx_vendors_created_at: reads only the vendors created since the cutoff.
const RECENT_TOTALS_SQL = totalsStatement('created_at >= $1', 'created_at >= $1');

// Single-pass rowid-chunked totals + monthly counts. Eliminates the second index scan and
// 634k-row scalar subquery temp B-tree while bounding each statement to REFRESH_CHUNK_ROWS rows.
const SNAPSHOT_TOTALS_CHUNK_SQL = `SELECT
      CASE WHEN created_at < $3 THEN substr(created_at, 1, 7) ELSE NULL END AS ym,
      ${SELLER_KPI_COLUMNS_D1},
      CAST(COUNT(CASE WHEN ${PUBLIC_LISTING_ACTIVE_SQL} THEN 1 END) AS INTEGER) AS public_active
    FROM vendors
    WHERE rowid > $1 AND rowid <= $2 AND (+created_at < $3 OR +created_at IS NULL)
    GROUP BY ym`;

// Rowid-chunked public vendors per category, for the vendor directory's category totals.
// lower() and the directory's COLLATE NOCASE comparison both fold ASCII letters only.
const SNAPSHOT_PUBLIC_CATEGORY_CHUNK_SQL = `SELECT lower(major_category) AS category_key,
      CAST(COUNT(*) AS INTEGER) AS public_all,
      CAST(COUNT(CASE WHEN ${ACTIVE_VENDOR_SQL} THEN 1 END) AS INTEGER) AS public_active,
      MIN(TRIM(major_category)) AS display_name
    FROM vendors
    WHERE rowid > $1 AND rowid <= $2
      AND (+created_at < $3 OR +created_at IS NULL)
      AND +major_category IS NOT NULL
      AND ${PUBLIC_VENDOR_SQL}
    GROUP BY category_key`;

const MAX_VENDOR_ROWID_SQL = 'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS max_rowid FROM vendors';
const STOP_REFRESH_ERROR_PATTERN = /exceeded its CPU time limit|isolate was reset/i;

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
const DELETE_SNAPSHOT_SQL = 'DELETE FROM vendor_stat_snapshots WHERE snapshot_key = $1';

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

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isPausableRefreshError(err) {
  return d1Bridge.isRetryableD1Error(err) || STOP_REFRESH_ERROR_PATTERN.test(String(err?.message || ''));
}

function pauseReasonForError(err) {
  return d1Bridge.isRetryableD1Error(err) ? 'd1-overloaded' : 'd1-cpu-limit';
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

async function readProgressSnapshot(progressKey, cutoffDate) {
  const result = await pool.query(READ_SNAPSHOT_SQL, [progressKey], {
    d1: true,
    useCache: false,
    tag: SNAPSHOT_TABLE_TAG,
  });
  const row = result.rows?.[0];
  if (!row || row.cutoff_date !== cutoffDate) return null;
  try {
    const parsed = JSON.parse(row.payload);
    const lastRowid = Number(parsed?.lastRowid);
    if (!parsed || typeof parsed !== 'object' || !Number.isFinite(lastRowid) || lastRowid <= 0 || !parsed.acc || typeof parsed.acc !== 'object' || Array.isArray(parsed.acc)) {
      return null;
    }
    return {
      lastRowid,
      maxRowid: toCount(parsed.maxRowid),
      acc: parsed.acc,
    };
  } catch {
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

async function deleteSnapshot(snapshotKey) {
  await pool.query(DELETE_SNAPSHOT_SQL, [snapshotKey], { d1: true });
}

function emptyTotalsPayload() {
  return {
    totalVendors: 0,
    subscriptionVendors: 0,
    networkSuppliers: 0,
    buyerUploaded: 0,
    verifiedActive: 0,
    publicActive: 0,
    monthly: {},
  };
}

function mergeTotalsChunkRows(acc, rows) {
  for (const row of rows) {
    const rowTotal = toCount(row.total_suppliers);
    acc.totalVendors = toCount(acc.totalVendors) + rowTotal;
    acc.subscriptionVendors = toCount(acc.subscriptionVendors) + toCount(row.subscription_vendors);
    acc.networkSuppliers = toCount(acc.networkSuppliers) + toCount(row.network_suppliers);
    acc.buyerUploaded = toCount(acc.buyerUploaded) + toCount(row.buyer_uploaded);
    acc.verifiedActive = toCount(acc.verifiedActive) + toCount(row.verified_active);
    acc.publicActive = toCount(acc.publicActive) + toCount(row.public_active);
    if (typeof row.ym === 'string') {
      acc.monthly[row.ym] = toCount(acc.monthly[row.ym]) + rowTotal;
    }
  }
}

function mergeCategoryChunkRows(acc, rows) {
  for (const row of rows) {
    if (typeof row.category_key !== 'string') continue;
    const prev = Array.isArray(acc[row.category_key]) ? acc[row.category_key] : [0, 0, ''];
    const publicAll = toCount(prev[0]) + toCount(row.public_all);
    const publicActive = toCount(prev[1]) + toCount(row.public_active);
    const prevDisplay = typeof prev[2] === 'string' ? prev[2] : '';
    const candidate = typeof row.display_name === 'string' ? row.display_name.trim() : '';
    const displayName = !candidate
      ? prevDisplay
      : (!prevDisplay || candidate < prevDisplay ? candidate : prevDisplay);
    acc[row.category_key] = displayName ? [publicAll, publicActive, displayName] : [publicAll, publicActive];
  }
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

async function saveProgressCheckpoint(progressKey, cutoffDate, snapshotNow, state, logContext) {
  try {
    await writeSnapshot(progressKey, cutoffDate, snapshotNow, state);
    return { saved: true, stoppedBy: null };
  } catch (err) {
    if (!isPausableRefreshError(err)) throw err;
    const stoppedBy = pauseReasonForError(err);
    logger.warn('Vendor stat snapshot checkpoint paused: D1 rejected progress write', {
      ...logContext,
      stoppedBy,
      error: err,
    }, 'DATABASE_QUERY');
    return { saved: false, stoppedBy };
  }
}

/**
 * Walks `vendors` in rowid chunks for one snapshot key, pausing between chunks and checkpointing
 * partial progress in `vendor_stat_snapshots` so large tables never trip D1's 10-second overload
 * window. Small tables complete in a single chunk without writing a progress row.
 */
async function runChunkedSnapshotRefresh({
  snapshotKey,
  chunkSql,
  createEmpty,
  mergeRows,
  now = Date.now(),
  clock = Date.now,
  sleep = defaultSleep,
  maxChunks = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_DAILY_MAX_CHUNKS_PER_RUN,
  runBudgetMs = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_DAILY_RUN_BUDGET_MS,
  chunkRows = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_CHUNK_ROWS,
  pauseMs = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_PAUSE_MS,
  checkpointEvery = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_CHECKPOINT_EVERY_CHUNKS,
}) {
  if (!canWriteSnapshots()) return null;
  const snapshotNow = typeof now === 'function' ? now() : now;
  const cutoffDate = utcDate(snapshotNow);
  if (d1Bridge.isD1Overloaded()) {
    logger.warn('Vendor stat snapshot refresh deferred: D1 is cooling down after overload', {
      snapshotKey,
      cutoffDate,
    }, 'DATABASE_QUERY');
    return { completed: false, cutoffDate, chunks: 0, cursor: 0, maxRowid: 0, stoppedBy: 'd1-overloaded' };
  }

  const progressKey = `${snapshotKey}${VENDOR_STAT_SNAPSHOT_CONFIG.PROGRESS_KEY_SUFFIX}`;
  const startedAt = clock();
  let progress;
  let currentMaxRowid;
  try {
    progress = await readProgressSnapshot(progressKey, cutoffDate);
    const maxRowidResult = await pool.query(MAX_VENDOR_ROWID_SQL, [], { d1: true });
    currentMaxRowid = toCount(maxRowidResult.rows?.[0]?.max_rowid);
  } catch (err) {
    if (!isPausableRefreshError(err)) throw err;
    const stoppedBy = pauseReasonForError(err);
    logger.warn('Vendor stat snapshot refresh paused before scanning: D1 rejected setup query', {
      snapshotKey,
      cutoffDate,
      stoppedBy,
      error: err,
    }, 'DATABASE_QUERY');
    return { completed: false, cutoffDate, chunks: 0, cursor: 0, maxRowid: 0, stoppedBy };
  }

  const resuming = Boolean(progress);
  let cursor = resuming ? progress.lastRowid : 0;
  const maxRowid = Math.max(currentMaxRowid, resuming ? progress.maxRowid : 0);
  const acc = resuming ? progress.acc : createEmpty();
  let hasPersistedProgress = resuming;
  let chunks = 0;
  let chunksSinceCheckpoint = 0;
  let stoppedBy = null;

  while (cursor < maxRowid) {
    if (chunks >= maxChunks) { stoppedBy = 'chunk-limit'; break; }
    if (clock() - startedAt >= runBudgetMs) { stoppedBy = 'time-budget'; break; }
    if (d1Bridge.isD1Overloaded()) { stoppedBy = 'd1-overloaded'; break; }

    const upper = Math.min(cursor + chunkRows, maxRowid);
    try {
      const result = await pool.query(chunkSql, [cursor, upper, cutoffDate], { d1: true });
      mergeRows(acc, result.rows || []);
    } catch (err) {
      if (!isPausableRefreshError(err)) throw err;
      stoppedBy = pauseReasonForError(err);
      logger.warn('Vendor stat snapshot refresh paused: D1 rejected a chunk; the next cron run continues', {
        snapshotKey,
        cutoffDate,
        cursor,
        maxRowid,
        chunks,
        stoppedBy,
        error: err,
      }, 'DATABASE_QUERY');
      break;
    }

    cursor = upper;
    chunks += 1;
    chunksSinceCheckpoint += 1;

    if (cursor < maxRowid && chunksSinceCheckpoint >= checkpointEvery && !d1Bridge.isD1Overloaded()) {
      const saved = await saveProgressCheckpoint(
        progressKey,
        cutoffDate,
        snapshotNow,
        { lastRowid: cursor, maxRowid, acc },
        { snapshotKey, cutoffDate, cursor, maxRowid, chunks }
      );
      if (!saved.saved) {
        stoppedBy = saved.stoppedBy;
        break;
      }
      hasPersistedProgress = true;
      chunksSinceCheckpoint = 0;
    }

    if (cursor < maxRowid && chunks < maxChunks && clock() - startedAt < runBudgetMs && !d1Bridge.isD1Overloaded()) {
      await sleep(pauseMs);
    }
  }

  if (cursor < maxRowid) {
    if (chunksSinceCheckpoint > 0 && !d1Bridge.isD1Overloaded()) {
      await saveProgressCheckpoint(
        progressKey,
        cutoffDate,
        snapshotNow,
        { lastRowid: cursor, maxRowid, acc },
        { snapshotKey, cutoffDate, cursor, maxRowid, chunks }
      );
    }
    logger.info('Vendor stat snapshot refresh progressed', {
      snapshotKey,
      cutoffDate,
      chunks,
      cursor,
      maxRowid,
      stoppedBy,
      durationMs: clock() - startedAt,
    }, 'DATABASE_QUERY');
    return { completed: false, cutoffDate, chunks, cursor, maxRowid, stoppedBy };
  }

  try {
    await writeSnapshot(snapshotKey, cutoffDate, snapshotNow, acc);
  } catch (err) {
    if (!isPausableRefreshError(err)) throw err;
    const writeStoppedBy = pauseReasonForError(err);
    logger.warn('Vendor stat snapshot write paused: D1 rejected snapshot commit; the next cron run continues', {
      snapshotKey,
      cutoffDate,
      cursor,
      maxRowid,
      chunks,
      stoppedBy: writeStoppedBy,
      error: err,
    }, 'DATABASE_QUERY');
    return { completed: false, cutoffDate, chunks, cursor, maxRowid, stoppedBy: writeStoppedBy };
  }

  if (hasPersistedProgress) {
    try {
      await deleteSnapshot(progressKey);
    } catch (err) {
      if (!isPausableRefreshError(err)) throw err;
    }
  }

  return {
    completed: true,
    cutoffDate,
    chunks,
    durationMs: clock() - startedAt,
    payload: acc,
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
 * scanning all ~630k rows in vendors). Returns null when no usable snapshot exists.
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

const RECENT_PUBLIC_ALL_CATEGORIES_SQL =
  "SELECT lower(TRIM(major_category)) AS category_key, CAST(COUNT(*) AS INTEGER) AS cnt FROM vendors WHERE created_at >= $1 AND major_category IS NOT NULL AND TRIM(major_category) != '' AND (+lower(json_extract(raw,'$.buyerId')) IS NULL AND +lower(json_extract(raw,'$.buyerAccountId')) IS NULL) GROUP BY category_key";
const RECENT_PUBLIC_ACTIVE_CATEGORIES_SQL =
  "SELECT lower(TRIM(major_category)) AS category_key, CAST(COUNT(*) AS INTEGER) AS cnt FROM vendors WHERE created_at >= $1 AND major_category IS NOT NULL AND TRIM(major_category) != '' AND (+lower(json_extract(raw,'$.buyerId')) IS NULL AND +lower(json_extract(raw,'$.buyerAccountId')) IS NULL) AND (status IS NULL OR upper(status) != 'INACTIVE') GROUP BY category_key";

/**
 * Counts per lowercased major_category from the daily snapshot plus recent public vendors
 * created since its cutoff. Returns null when no usable snapshot exists.
 */
async function getPublicVendorCategoryCounts({ activeOnly = true, now = Date.now() } = {}) {
  if (!canUseSnapshots()) return null;
  const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, now);
  if (!snapshot) return null;

  const countsByKey = new Map();
  for (const [key, entry] of Object.entries(snapshot.payload || {})) {
    if (!key || !Array.isArray(entry)) continue;
    const count = toCount(activeOnly ? entry[1] : entry[0]);
    if (count > 0) {
      const normalized = asciiLower(key.trim());
      countsByKey.set(normalized, (countsByKey.get(normalized) || 0) + count);
    }
  }

  const recentSql = activeOnly ? RECENT_PUBLIC_ACTIVE_CATEGORIES_SQL : RECENT_PUBLIC_ALL_CATEGORIES_SQL;
  const recentResult = await pool.query(recentSql, [snapshot.cutoffDate], { d1: true });
  for (const row of recentResult.rows || []) {
    const key = typeof row.category_key === 'string' ? asciiLower(row.category_key.trim()) : '';
    if (!key) continue;
    countsByKey.set(key, (countsByKey.get(key) || 0) + toCount(row.cnt));
  }
  return Object.fromEntries(countsByKey);
}

/** Recomputes the vendor totals snapshot in paced rowid chunks. Run by the daily cron. */
async function refreshVendorTotalsSnapshot(options = {}) {
  const outcome = await runChunkedSnapshotRefresh({
    ...options,
    snapshotKey: VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY,
    chunkSql: SNAPSHOT_TOTALS_CHUNK_SQL,
    createEmpty: emptyTotalsPayload,
    mergeRows: mergeTotalsChunkRows,
  });
  if (!outcome) return null;
  if (!outcome.completed) return outcome;
  logger.info('Vendor totals snapshot refreshed', {
    cutoffDate: outcome.cutoffDate,
    totalVendors: outcome.payload.totalVendors,
    months: Object.keys(outcome.payload.monthly).length,
    chunks: outcome.chunks,
    durationMs: outcome.durationMs,
  }, 'DATABASE_QUERY');
  return { cutoffDate: outcome.cutoffDate, totalVendors: outcome.payload.totalVendors };
}

/** Recomputes the public vendors per category snapshot in paced rowid chunks. Run by the daily cron. */
async function refreshVendorCategorySnapshot(options = {}) {
  const outcome = await runChunkedSnapshotRefresh({
    ...options,
    snapshotKey: VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY,
    chunkSql: SNAPSHOT_PUBLIC_CATEGORY_CHUNK_SQL,
    createEmpty: () => ({}),
    mergeRows: mergeCategoryChunkRows,
  });
  if (!outcome) return null;
  if (!outcome.completed) return outcome;
  const categories = Object.keys(outcome.payload).length;
  logger.info('Vendor category snapshot refreshed', {
    cutoffDate: outcome.cutoffDate,
    categories,
    chunks: outcome.chunks,
    durationMs: outcome.durationMs,
  }, 'DATABASE_QUERY');
  return { cutoffDate: outcome.cutoffDate, categories };
}

/**
 * Progresses and writes each vendor snapshot that has no usable row. Run by the 10-minute cron.
 *
 * Each check is one primary-key read that skips the read cache, so a snapshot another isolate just
 * wrote is not computed again. Large tables progress across chunked runs without exceeding D1's
 * 10-second resource window; if a snapshot pauses mid-way or D1 is overloaded, this run stops
 * cleanly and the next 10-minute cron resumes from the checkpointed rowid.
 * Returns { refreshed: [snapshot keys written] }.
 */
async function refreshMissingVendorStatSnapshots({
  now = Date.now(),
  clock = Date.now,
  sleep = defaultSleep,
  maxChunks = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_MAX_CHUNKS_PER_RUN,
  runBudgetMs = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_RUN_BUDGET_MS,
  chunkRows = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_CHUNK_ROWS,
  pauseMs = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_PAUSE_MS,
  checkpointEvery = VENDOR_STAT_SNAPSHOT_CONFIG.REFRESH_CHECKPOINT_EVERY_CHUNKS,
} = {}) {
  const refreshed = [];
  if (d1Bridge.isD1Overloaded()) return { refreshed };
  const snapshots = [
    [VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, refreshVendorTotalsSnapshot],
    [VENDOR_STAT_SNAPSHOT_CONFIG.PUBLIC_CATEGORY_KEY, refreshVendorCategorySnapshot],
  ];
  for (let index = 0; index < snapshots.length; index += 1) {
    const [snapshotKey, refresh] = snapshots[index];
    // Off D1, or while the table is missing (migration 0052 not applied), nothing can be written.
    if (!canUseSnapshots() || d1Bridge.isD1Overloaded()) break;
    let usable;
    try {
      usable = await readUsableSnapshot(snapshotKey, now, { useCache: false });
    } catch (err) {
      if (!isPausableRefreshError(err)) throw err;
      logger.warn('Vendor stat snapshot check paused: D1 rejected snapshot lookup', {
        snapshotKey,
        stoppedBy: pauseReasonForError(err),
        error: err,
      }, 'DATABASE_QUERY');
      break;
    }
    if (usable || !canUseSnapshots()) continue;
    if (refreshed.length > 0 && pauseMs > 0) {
      await sleep(pauseMs);
    }
    const outcome = await refresh({ now, clock, sleep, maxChunks, runBudgetMs, chunkRows, pauseMs, checkpointEvery });
    if (!outcome || outcome.completed === false) break;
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

/**
 * Applies a pre-cutoff delta to the stored vendor totals snapshot when a vendor row created before
 * the snapshot's cutoff date is deleted or converted out of `vendors`, avoiding a 630k+ rescan.
 */
async function adjustVendorTotalsSnapshot({
  deltaTotal = 0,
  deltaSubscription = 0,
  deltaNetwork = 0,
  deltaBuyerUploaded = 0,
  deltaVerifiedActive = 0,
  createdAt = null,
  now = Date.now(),
} = {}) {
  if (!canUseSnapshots() || !deltaTotal) return false;
  try {
    const snapshot = await readUsableSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, now, { useCache: false });
    if (!snapshot) return false;
    const createdDay = typeof createdAt === 'string' && createdAt.length >= 10 ? createdAt.slice(0, 10) : '';
    if (createdDay && createdDay >= snapshot.cutoffDate) {
      return false;
    }
    const payload = { ...snapshot.payload };
    payload.totalVendors = Math.max(0, toCount(payload.totalVendors) + toCount(deltaTotal));
    payload.subscriptionVendors = Math.max(0, toCount(payload.subscriptionVendors) + toCount(deltaSubscription));
    payload.networkSuppliers = Math.max(0, toCount(payload.networkSuppliers) + toCount(deltaNetwork));
    payload.buyerUploaded = Math.max(0, toCount(payload.buyerUploaded) + toCount(deltaBuyerUploaded));
    payload.verifiedActive = Math.max(0, toCount(payload.verifiedActive) + toCount(deltaVerifiedActive));
    if (typeof payload.publicActive === 'number') {
      payload.publicActive = Math.max(0, toCount(payload.publicActive) + toCount(deltaNetwork));
    }
    await writeSnapshot(VENDOR_STAT_SNAPSHOT_CONFIG.TOTALS_KEY, snapshot.cutoffDate, now, payload);
    queryCache.invalidate(SNAPSHOT_TABLE_TAG);
    return true;
  } catch {
    return false;
  }
}

module.exports = {
  getVendorTotals,
  countScopedVendorsInCategory,
  countPublicVendorsInCategory,
  getPublicVendorCategories,
  getPublicVendorCategoryCounts,
  refreshVendorTotalsSnapshot,
  refreshVendorCategorySnapshot,
  refreshMissingVendorStatSnapshots,
  adjustVendorTotalsSnapshot,
  __resetForTests,
  SNAPSHOT_TOTALS_CHUNK_SQL,
  RECENT_TOTALS_SQL,
  SNAPSHOT_PUBLIC_CATEGORY_CHUNK_SQL,
  scopedCategoryRecentSql,
};
