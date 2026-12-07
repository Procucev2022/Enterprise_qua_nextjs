// ==============================================================================
// VENDOR SEARCH TEXT (Cloudflare D1)
// ==============================================================================
// The vendor directory's free-text search on D1 tested every vendor's raw JSON with LIKE
// (domainQueries.getVendorsPageFromDB). A term that matched few vendors read all ~634k rows and
// ran for about 2.3 s on the test environment (2026-12-05). vendor_search_text (migration 0055)
// holds, per vendor, its created_at and one lower-cased string of exactly the fields that search
// compares: about 50 to 80 bytes instead of about 1 KB of JSON. The search walks that table newest
// first and looks a vendor up only when its search text contains the term.
//
// For a rare term it still reads one row per vendor, so D1's rows-read figure stays the same. The
// time drops: on workerd's D1 (Miniflare) with 634k synthetic vendors, D1's SQL time for a term
// matching 4 vendors fell from 2,655 ms to 669 ms, and for one matching none from 2,936 ms to
// 701 ms. Real vendors have a shorter search text than those synthetic ones (170 bytes).
//
// Three triggers on vendors keep the table current from the moment the migration runs. The vendors
// that existed before it are copied by backfillVendorSearchText, which the 10-minute cron runs in
// rowid batches with pauses, stopping at the first sign of D1 overload. The search uses the table
// only once the copy has finished (isVendorSearchTextReady); until then it searches raw JSON as
// before. The migration reads no vendor rows: it creates empty tables and the triggers. The earlier
// FTS5 index (migration 0001) rebuilt itself over every vendor in one statement and hit D1's CPU
// limit, which is why this copy runs outside the migration.
//
// vendorSearchTextSql must produce the same expression as the triggers of migration 0055 (a test
// compares them). Searching more fields takes a new migration that recreates the triggers and
// resets the backfill state. A migration that changes searched fields on many vendors also rewrites
// their search rows through the update trigger, so it runs in batches like any large update. The
// header of migration 0055 says how to switch the table off.
// ==============================================================================
const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const { logger } = require('../services/loggerService');
const { VENDOR_SEARCH_TEXT_CONFIG } = require('../config/constants');

/**
 * The search text of one vendor row: every field the directory's D1 search compares, lower-cased
 * and joined by a unit separator (char 31). `row` is '' for the vendors table's own columns, and
 * 'NEW.' or 'OLD.' inside a trigger. raw.majorCategory appears a second time only when it differs
 * from the major_category column, which the short-token category test also reads.
 */
function vendorSearchTextSql(row = '') {
  const json = (path) => `json_extract(${row}raw, '$.${path}')`;
  const fields = [
    `coalesce(${row}major_category, ${json('majorCategory')}, ${json('category')}, '')`,
    `coalesce(nullif(${json('majorCategory')}, ${row}major_category), '')`,
    `coalesce(${row}email, '')`,
    `coalesce(${json('name')}, '')`,
    `coalesce(${json('minorCategories')}, '')`,
    `coalesce(${json('contactPerson')}, '')`,
    `coalesce(${json('contact')}, '')`,
    `coalesce(${json('location')}, '')`,
    `coalesce(${json('city')}, '')`,
    `coalesce(${json('deliveryLocation')}, '')`,
  ];
  return `lower(${fields.join(' || char(31) || ')})`;
}

/**
 * The directory search's FROM clause on the search table. CROSS JOIN keeps vendor_search_text as
 * the outer loop: SQLite walks it newest first (its primary key starts with created_at), tests
 * search_text, and reads a vendor row by id only for the rows that pass.
 */
const VENDOR_SEARCH_TEXT_FROM = 'vendor_search_text AS s CROSS JOIN vendors ON vendors.id = s.vendor_id';

const READ_STATE_SQL = 'SELECT last_vendor_rowid, completed_at FROM vendor_search_text_backfill WHERE id = 1';
const MAX_VENDOR_ROWID_SQL = 'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS max_rowid FROM vendors';
// A rowid range of vendors. OR IGNORE keeps the rows the triggers already wrote for vendors changed
// since the migration; those rows hold the same text. The insert trigger skips a vendor without an
// id, and so does this copy.
const BACKFILL_BATCH_SQL = `INSERT OR IGNORE INTO vendor_search_text (created_at, vendor_id, search_text)
  SELECT created_at, id, ${vendorSearchTextSql()}
  FROM vendors
  WHERE rowid > $1 AND rowid <= $2 AND id IS NOT NULL`;
// The cursor only moves forward, so an overlapping run cannot send it back.
const ADVANCE_CURSOR_SQL = `UPDATE vendor_search_text_backfill
  SET last_vendor_rowid = $1, updated_at = $2
  WHERE id = 1 AND last_vendor_rowid < $1`;
const COMPLETE_SQL = `UPDATE vendor_search_text_backfill
  SET completed_at = $1, updated_at = $1
  WHERE id = 1 AND completed_at IS NULL AND last_vendor_rowid >= $2`;

// Errors after which a run stops and leaves the rest to the next cron run.
const STOP_BACKFILL_ERROR_PATTERN = /exceeded its CPU time limit|isolate was reset/i;

let searchTextReady = false;
let readyCheckedAt = 0;
let readyCheckInFlight = null;
let notMigratedLogged = false;

function isD1Runtime() {
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
}

function isMissingSearchTextTableError(err) {
  return /no such table:\s*vendor_search_text/i.test(String(err?.message || ''));
}

/** The backfill state row, or null before migration 0055 has run. */
async function readBackfillState() {
  let result;
  try {
    result = await pool.query(READ_STATE_SQL, [], { d1: true });
  } catch (err) {
    if (isMissingSearchTextTableError(err)) return null;
    throw err;
  }
  const row = result.rows?.[0];
  if (!row) return null;
  return {
    lastVendorRowid: Number(row.last_vendor_rowid) || 0,
    completedAt: row.completed_at || null,
  };
}

/**
 * Whether the D1 directory search may read vendor_search_text: the table exists and the backfill
 * has copied every vendor. Reads the state row at most once per READY_RECHECK_MS per isolate until
 * the copy is complete, then never again. Off D1, or on any error, the answer is false and the
 * search reads raw JSON as before.
 */
async function isVendorSearchTextReady({ now = Date.now() } = {}) {
  if (searchTextReady) return true;
  if (!pool.hasStorage() || !isD1Runtime()) return false;
  if (readyCheckInFlight) return readyCheckInFlight;
  if (readyCheckedAt && now - readyCheckedAt < VENDOR_SEARCH_TEXT_CONFIG.READY_RECHECK_MS) return false;
  readyCheckedAt = now;
  readyCheckInFlight = readBackfillState()
    .then((state) => {
      searchTextReady = Boolean(state && state.completedAt);
      return searchTextReady;
    })
    .catch((err) => {
      logger.warn('Could not read the vendor search text state; the directory search reads vendor JSON', {
        error: err,
        operation: 'vendor-search-text-ready',
      }, 'DATABASE_QUERY');
      return false;
    })
    .finally(() => {
      readyCheckInFlight = null;
    });
  return readyCheckInFlight;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Copies the vendors that existed before migration 0055 into vendor_search_text, one rowid range of
 * BACKFILL_BATCH_ROWS per statement. Each batch and its cursor update commit together. A run stops
 * after BACKFILL_MAX_BATCHES_PER_RUN batches or BACKFILL_RUN_BUDGET_MS, when D1 reports overload
 * (now or earlier in this isolate), or when a statement hits D1's CPU limit; the next cron run
 * continues from the stored cursor. Once the cursor reaches the highest vendor rowid the copy is
 * marked complete: vendors added since the migration were already written by its insert trigger.
 * Returns { completed, batches, cursor, maxRowid, stoppedBy }.
 */
function isPausableBackfillError(err) {
  return d1Bridge.isRetryableD1Error(err) || STOP_BACKFILL_ERROR_PATTERN.test(String(err?.message || ''));
}

function backfillPauseReason(err) {
  return d1Bridge.isRetryableD1Error(err) ? 'd1-overloaded' : 'd1-cpu-limit';
}

async function backfillVendorSearchText({ now = Date.now, sleep = defaultSleep } = {}) {
  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (!pool.hasStorage() || !d1) return { completed: false, batches: 0, stoppedBy: 'no-d1' };
  if (d1Bridge.isD1Overloaded()) return { completed: false, batches: 0, stoppedBy: 'd1-overloaded' };
  let state;
  try {
    state = await readBackfillState();
  } catch (err) {
    if (!isPausableBackfillError(err)) throw err;
    const stoppedBy = backfillPauseReason(err);
    logger.warn('Vendor search text copy paused: D1 rejected state read; the next cron run continues', {
      error: err,
      stoppedBy,
    }, 'DATABASE_QUERY');
    return { completed: false, batches: 0, stoppedBy };
  }
  if (!state) {
    // Stage applies D1 migrations by hand, so this can repeat every 10 minutes: log it once per isolate.
    if (!notMigratedLogged) {
      notMigratedLogged = true;
      logger.info('vendor_search_text does not exist yet (migration 0055); nothing to copy', {}, 'DATABASE_QUERY');
    }
    return { completed: false, batches: 0, stoppedBy: 'not-migrated' };
  }
  if (state.completedAt) {
    searchTextReady = true;
    return { completed: true, batches: 0, cursor: state.lastVendorRowid };
  }

  const startedAt = now();
  let maxRowidResult;
  try {
    maxRowidResult = await pool.query(MAX_VENDOR_ROWID_SQL, [], { d1: true });
  } catch (err) {
    if (!isPausableBackfillError(err)) throw err;
    const stoppedBy = backfillPauseReason(err);
    logger.warn('Vendor search text copy paused: D1 rejected max rowid read; the next cron run continues', {
      error: err,
      cursor: state.lastVendorRowid,
      stoppedBy,
    }, 'DATABASE_QUERY');
    return { completed: false, batches: 0, cursor: state.lastVendorRowid, stoppedBy };
  }
  const maxRowid = Number(maxRowidResult.rows?.[0]?.max_rowid) || 0;
  let cursor = state.lastVendorRowid;
  let batches = 0;
  let stoppedBy = null;
  while (cursor < maxRowid) {
    if (batches >= VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_MAX_BATCHES_PER_RUN) { stoppedBy = 'batch-limit'; break; }
    if (now() - startedAt >= VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_RUN_BUDGET_MS) { stoppedBy = 'time-budget'; break; }
    if (d1Bridge.isD1Overloaded()) { stoppedBy = 'd1-overloaded'; break; }
    const upper = Math.min(cursor + VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_BATCH_ROWS, maxRowid);
    try {
      await d1Bridge.batchD1(d1, [
        { text: BACKFILL_BATCH_SQL, params: [cursor, upper] },
        { text: ADVANCE_CURSOR_SQL, params: [upper, new Date(now()).toISOString()] },
      ]);
    } catch (err) {
      if (!isPausableBackfillError(err)) throw err;
      stoppedBy = backfillPauseReason(err);
      logger.warn('Vendor search text copy paused: D1 rejected a batch; the next cron run continues', {
        error: err,
        cursor,
        maxRowid,
        batches,
      }, 'DATABASE_QUERY');
      break;
    }
    cursor = upper;
    batches += 1;
    if (cursor < maxRowid && batches < VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_MAX_BATCHES_PER_RUN) {
      await sleep(VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_PAUSE_MS);
    }
  }

  let completed = cursor >= maxRowid;
  if (completed) {
    try {
      await pool.query(COMPLETE_SQL, [new Date(now()).toISOString(), maxRowid], { d1: true });
      searchTextReady = true;
    } catch (err) {
      if (!isPausableBackfillError(err)) throw err;
      completed = false;
      stoppedBy = backfillPauseReason(err);
      logger.warn('Vendor search text completion mark paused: D1 rejected update; the next cron run continues', {
        error: err,
        cursor,
        maxRowid,
        batches,
      }, 'DATABASE_QUERY');
    }
  }
  logger.info(completed ? 'Vendor search text copy complete' : 'Vendor search text copy progressed', {
    batches,
    cursor,
    maxRowid,
    stoppedBy,
    durationMs: now() - startedAt,
  }, 'DATABASE_QUERY');
  return { completed, batches, cursor, maxRowid, stoppedBy };
}

/** Tests only: forget the cached readiness so the next check reads the state row. */
function __resetForTests() {
  searchTextReady = false;
  readyCheckedAt = 0;
  readyCheckInFlight = null;
  notMigratedLogged = false;
}

module.exports = {
  vendorSearchTextSql,
  VENDOR_SEARCH_TEXT_FROM,
  BACKFILL_BATCH_SQL,
  isVendorSearchTextReady,
  backfillVendorSearchText,
  __resetForTests,
};
