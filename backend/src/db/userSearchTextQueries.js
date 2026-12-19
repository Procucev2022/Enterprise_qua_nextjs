// ==============================================================================
// USER SEARCH TEXT & NORMALIZED PHONE BACKFILL (Cloudflare D1)
// ==============================================================================
// Trigger-maintained compact search index (`user_search_text`) + normalized
// `phone_digits` / `phone_last10` columns on `"user"` (migration 0062).
// Mirrors db/vendorSearchTextQueries.js: runs in bounded rowid batches inside
// the 10-minute cron so historical `"user"` rows are backfilled safely without
// D1 CPU timeouts or fragile FTS5 virtual tables.
// ==============================================================================
const pool = require('./pool');
const d1Bridge = require('./d1Bridge');
const identityQueries = require('./identityQueries');
const { logger } = require('../services/loggerService');
const { VENDOR_SEARCH_TEXT_CONFIG } = require('../config/constants');

const USER_SEARCH_TEXT_FROM = 'user_search_text AS s CROSS JOIN "user" u ON u.uuid = s.user_uuid';
const READ_STATE_SQL = 'SELECT last_user_rowid, completed_at FROM user_search_text_backfill WHERE id = 1';
const MAX_USER_ROWID_SQL = 'SELECT CAST(coalesce(MAX(rowid), 0) AS INTEGER) AS max_rowid FROM "user"';

const BACKFILL_PHONE_SQL = `UPDATE "user"
   SET phone_digits = replace(replace(replace(replace(replace(coalesce(phone, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''),
       phone_last10 = CASE
         WHEN length(replace(replace(replace(replace(replace(coalesce(phone, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')) >= 10
         THEN substr(replace(replace(replace(replace(replace(coalesce(phone, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', ''), -10)
         ELSE replace(replace(replace(replace(replace(coalesce(phone, ''), '+', ''), '-', ''), ' ', ''), '(', ''), ')', '')
       END
 WHERE rowid > $1 AND rowid <= $2 AND (phone_digits IS NULL OR phone_last10 IS NULL)`;

const BACKFILL_SEARCH_TEXT_SQL = `INSERT OR IGNORE INTO user_search_text (created_ts, user_uuid, search_text)
  SELECT coalesce(u.created_ts, ''),
         u.uuid,
         lower(
           coalesce(u.email, '') || char(31) ||
           coalesce(u.username, '') || char(31) ||
           coalesce(u.full_name, '') || char(31) ||
           coalesce(u.first_name, '') || char(31) ||
           coalesce(u.organization_name, '') || char(31) ||
           coalesce(u.phone, '') || char(31) ||
           coalesce(u.phone_digits, '') || char(31) ||
           coalesce(u.phone_last10, '') || char(31) ||
           coalesce(o.organization_name, '') || char(31) ||
           coalesce(o.city, '')
         )
    FROM "user" u
    LEFT JOIN organization o ON o.uuid = u.org_uuid
   WHERE u.rowid > $1 AND u.rowid <= $2 AND u.uuid IS NOT NULL`;

const ADVANCE_CURSOR_SQL = `UPDATE user_search_text_backfill
  SET last_user_rowid = $1, updated_at = $2
  WHERE id = 1 AND last_user_rowid < $1`;

const COMPLETE_SQL = `UPDATE user_search_text_backfill
  SET completed_at = $1, updated_at = $1
  WHERE id = 1 AND completed_at IS NULL AND last_user_rowid >= $2`;

const STOP_BACKFILL_ERROR_PATTERN = /exceeded its CPU time limit|isolate was reset/i;

let userSearchReady = false;
let readyCheckedAt = 0;
let readyCheckInFlight = null;
let notMigratedLogged = false;

const deriveUserPhoneColumns = identityQueries.deriveUserPhoneColumns;

function isD1Runtime() {
  return Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
}

function isMissingTableError(err) {
  return /no such table:\s*user_search_text/i.test(String(err?.message || ''));
}

async function readBackfillState() {
  let result;
  try {
    result = await pool.query(READ_STATE_SQL, [], { d1: true });
  } catch (err) {
    if (isMissingTableError(err)) return null;
    throw err;
  }
  const row = result.rows?.[0];
  if (!row) return null;
  return {
    lastUserRowid: Number(row.last_user_rowid) || 0,
    completedAt: row.completed_at || null,
  };
}

async function isUserSearchTextReady({ now = Date.now() } = {}) {
  if (userSearchReady) return true;
  if (!pool.hasStorage() || !isD1Runtime()) return false;
  if (readyCheckInFlight) return readyCheckInFlight;
  if (readyCheckedAt && now - readyCheckedAt < VENDOR_SEARCH_TEXT_CONFIG.READY_RECHECK_MS) return false;
  readyCheckedAt = now;
  readyCheckInFlight = readBackfillState()
    .then((state) => {
      userSearchReady = Boolean(state && state.completedAt);
      return userSearchReady;
    })
    .catch((err) => {
      logger.warn('Could not read user search text state; falling back to direct queries', {
        error: err,
        operation: 'user-search-text-ready',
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

function isPausableBackfillError(err) {
  return d1Bridge.isRetryableD1Error(err) || STOP_BACKFILL_ERROR_PATTERN.test(String(err?.message || ''));
}

function backfillPauseReason(err) {
  return d1Bridge.isRetryableD1Error(err) ? 'd1-overloaded' : 'd1-cpu-limit';
}

async function backfillUserSearchText({ now = Date.now, sleep = defaultSleep } = {}) {
  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (!pool.hasStorage() || !d1) return { completed: false, batches: 0, stoppedBy: 'no-d1' };
  if (d1Bridge.isD1Overloaded()) return { completed: false, batches: 0, stoppedBy: 'd1-overloaded' };

  let state;
  try {
    state = await readBackfillState();
  } catch (err) {
    if (!isPausableBackfillError(err)) throw err;
    return { completed: false, batches: 0, stoppedBy: backfillPauseReason(err) };
  }
  if (!state) {
    if (!notMigratedLogged) {
      notMigratedLogged = true;
      logger.info('user_search_text does not exist yet (migration 0062); skipping backfill', {}, 'DATABASE_QUERY');
    }
    return { completed: false, batches: 0, stoppedBy: 'not-migrated' };
  }
  if (state.completedAt) {
    userSearchReady = true;
    return { completed: true, batches: 0, cursor: state.lastUserRowid };
  }

  const startedAt = now();
  let maxRowidResult;
  try {
    maxRowidResult = await pool.query(MAX_USER_ROWID_SQL, [], { d1: true });
  } catch (err) {
    if (!isPausableBackfillError(err)) throw err;
    return { completed: false, batches: 0, cursor: state.lastUserRowid, stoppedBy: backfillPauseReason(err) };
  }
  const maxRowid = Number(maxRowidResult.rows?.[0]?.max_rowid) || 0;
  let cursor = state.lastUserRowid;
  let batches = 0;
  let stoppedBy = null;

  while (cursor < maxRowid) {
    if (batches >= VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_MAX_BATCHES_PER_RUN) { stoppedBy = 'batch-limit'; break; }
    if (now() - startedAt >= VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_RUN_BUDGET_MS) { stoppedBy = 'time-budget'; break; }
    if (d1Bridge.isD1Overloaded()) { stoppedBy = 'd1-overloaded'; break; }
    const upper = Math.min(cursor + VENDOR_SEARCH_TEXT_CONFIG.BACKFILL_BATCH_ROWS, maxRowid);
    try {
      await d1Bridge.batchD1(d1, [
        { text: BACKFILL_PHONE_SQL, params: [cursor, upper] },
        { text: BACKFILL_SEARCH_TEXT_SQL, params: [cursor, upper] },
        { text: ADVANCE_CURSOR_SQL, params: [upper, new Date(now()).toISOString()] },
      ]);
    } catch (err) {
      if (!isPausableBackfillError(err)) throw err;
      stoppedBy = backfillPauseReason(err);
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
      userSearchReady = true;
    } catch (err) {
      if (!isPausableBackfillError(err)) throw err;
      completed = false;
      stoppedBy = backfillPauseReason(err);
    }
  }
  logger.info(completed ? 'User search text copy complete' : 'User search text copy progressed', {
    batches,
    cursor,
    maxRowid,
    stoppedBy,
    durationMs: now() - startedAt,
  }, 'DATABASE_QUERY');
  return { completed, batches, cursor, maxRowid, stoppedBy };
}

function __resetForTests() {
  userSearchReady = false;
  readyCheckedAt = 0;
  readyCheckInFlight = null;
  notMigratedLogged = false;
}

module.exports = {
  USER_SEARCH_TEXT_FROM,
  BACKFILL_PHONE_SQL,
  BACKFILL_SEARCH_TEXT_SQL,
  deriveUserPhoneColumns,
  isUserSearchTextReady,
  backfillUserSearchText,
  __resetForTests,
};
