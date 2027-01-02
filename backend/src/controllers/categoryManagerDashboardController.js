// ==============================================================================
// CATEGORY MANAGER DASHBOARD CONTROLLER
// ==============================================================================
// Provides real-time live database metrics, monthly telemetry trends, and
// drill-down records for the Category Manager Operational Desk.
// ==============================================================================

const storeService = require('../services/storeService');
const pool = require('../db/pool');
const d1Bridge = require('../db/d1Bridge');
const domainQueries = require('../db/domainQueries');
const directoryKPIQueries = require('../db/directoryKPIQueries');
const adminAccountsQueries = require('../db/adminAccountsQueries');
const identityQueries = require('../db/identityQueries');
const vendorStatSnapshotQueries = require('../db/vendorStatSnapshotQueries');
const buyerProfileQueries = require('../db/buyerProfileQueries');
const loginLogsQueries = require('../db/loginLogsQueries');
const { D1_OVERLOAD_CONFIG, DEFAULT_CATEGORY_TAXONOMY, MAJOR_CATEGORY_ALIASES } = require('../config/constants');
const { validatePayload, VALIDATION_SCHEMAS } = require('../config/validationSchemas');
const { logger } = require('../services/loggerService');

const LOG_CATEGORY = 'CM_DASHBOARD_CONTROLLER';
const MAX_POPUP_RECORDS_DEFAULT = 2000;
const MAX_VENDOR_POPUP_RECORDS = 500;
const DAY_MS = 24 * 60 * 60 * 1000;

const RFQ_COL_PG = "CASE WHEN created_at IS NOT NULL THEN created_at WHEN NULLIF(trim(raw->>'createdAt'), '') ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (raw->>'createdAt')::timestamptz END";
const RFQ_COL_D1 = "COALESCE(NULLIF(created_at, ''), CASE WHEN json_valid(raw) THEN json_extract(raw, '$.createdAt') END)";
const BUYER_COL_PG = "COALESCE(b.created_at, CASE WHEN NULLIF(trim(b.raw->>'createdAt'), '') ~ '^\\d{4}-\\d{2}-\\d{2}' THEN (b.raw->>'createdAt')::timestamptz END, u.created_ts)";
const BUYER_COL_D1 = "COALESCE(NULLIF(b.created_at, ''), CASE WHEN json_valid(b.raw) THEN NULLIF(json_extract(b.raw, '$.createdAt'), '') END, NULLIF(u.created_ts, ''))";
const USER_TS_COL_PG = 'u.created_ts';
const USER_TS_COL_D1 = "COALESCE(NULLIF(u.created_ts, ''), '')";
const OPEN_CLAUSE_PG = "upper(COALESCE(status, raw->>'status', '')) NOT IN ('CLOSED', 'EXPIRED', 'AWARDED', 'CANCELLED', 'REJECTED')";
const OPEN_CLAUSE_D1 = "upper(COALESCE(status, CASE WHEN json_valid(raw) THEN json_extract(raw, '$.status') END, '')) NOT IN ('CLOSED', 'EXPIRED', 'AWARDED', 'CANCELLED', 'REJECTED')";
const QUOTE_LEN_PG = "COALESCE(CASE WHEN jsonb_typeof(raw->'quotes') = 'array' THEN jsonb_array_length(raw->'quotes') END, CASE WHEN jsonb_typeof(raw->'vendorQuotes') = 'array' THEN jsonb_array_length(raw->'vendorQuotes') END, CASE WHEN (raw->>'quotesReceivedCount') ~ '^\\d+$' THEN (raw->>'quotesReceivedCount')::int END, 0)";
const QUOTE_LEN_D1 = "COALESCE(CASE WHEN json_valid(raw) AND json_type(raw, '$.quotes') = 'array' THEN json_array_length(raw, '$.quotes') END, CASE WHEN json_valid(raw) AND json_type(raw, '$.vendorQuotes') = 'array' THEN json_array_length(raw, '$.vendorQuotes') END, CASE WHEN json_valid(raw) AND typeof(json_extract(raw, '$.quotesReceivedCount')) IN ('integer', 'real') THEN CAST(json_extract(raw, '$.quotesReceivedCount') AS INTEGER) WHEN json_valid(raw) AND typeof(json_extract(raw, '$.quotesReceivedCount')) = 'text' AND length(json_extract(raw, '$.quotesReceivedCount')) > 0 AND json_extract(raw, '$.quotesReceivedCount') GLOB '[0-9]*' AND json_extract(raw, '$.quotesReceivedCount') NOT GLOB '*[^0-9]*' THEN CAST(json_extract(raw, '$.quotesReceivedCount') AS INTEGER) END, 0)";

const MONTH_NAMES = Object.freeze(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']);

function parseSafeJson(str) {
  if (!str) return {};
  try {
    return typeof str === 'string' ? JSON.parse(str) : str;
  } catch {
    return {};
  }
}

/**
 * Extracts a normalized Date instance from various timestamp representations across DB entities.
 */
function getItemDate(item) {
  if (!item) return null;
  const raw = typeof item.raw === 'string' ? parseSafeJson(item.raw) : (item.raw || {});
  const val =
    item.createdAt ||
    item.created_at ||
    item.creationDate ||
    item.creation_date ||
    item.timestamp ||
    item.loginAt ||
    item.login_at ||
    raw.createdAt ||
    raw.created_at ||
    raw.creationDate ||
    raw.timestamp;
  if (!val) return null;
  const d = new Date(val);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Normalizes query string bounds into UTC Date instances.
 */
function resolveDateBounds(preset, startDateStr, endDateStr) {
  const now = new Date();
  const normalizedPreset = String(preset || '').trim().toLowerCase();

  if (normalizedPreset === 'today') {
    const fromDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    return { fromDate, toDate };
  }

  if (normalizedPreset === 'this_week') {
    const day = now.getDay();
    const diff = (day === 0 ? 6 : day - 1); // Monday is start of week
    const monday = new Date(now);
    monday.setDate(now.getDate() - diff);
    const fromDate = new Date(monday.getFullYear(), monday.getMonth(), monday.getDate(), 0, 0, 0, 0);
    const toDate = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
    return { fromDate, toDate };
  }

  if (normalizedPreset === 'this_month') {
    const fromDate = new Date(now.getFullYear(), now.getMonth(), 1, 0, 0, 0, 0);
    const toDate = new Date(now.getFullYear(), now.getMonth() + 1, 0, 23, 59, 59, 999);
    return { fromDate, toDate };
  }

  const hasStart = Boolean(startDateStr && String(startDateStr).trim() !== '' && String(startDateStr).toLowerCase() !== 'all');
  const hasEnd = Boolean(endDateStr && String(endDateStr).trim() !== '' && String(endDateStr).toLowerCase() !== 'all');

  if (!hasStart && !hasEnd) {
    return { fromDate: null, toDate: null };
  }

  let fromDate = null;
  let toDate = null;

  const parseFlexibleDate = (rawStr) => {
    const s = String(rawStr || '').trim();
    const ddmmyyyy = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
    if (ddmmyyyy) {
      return new Date(Number(ddmmyyyy[3]), Number(ddmmyyyy[2]) - 1, Number(ddmmyyyy[1]));
    }
    return new Date(s);
  };

  if (hasStart) {
    const parsedStart = parseFlexibleDate(startDateStr);
    if (!isNaN(parsedStart.getTime())) {
      fromDate = new Date(parsedStart.getFullYear(), parsedStart.getMonth(), parsedStart.getDate(), 0, 0, 0, 0);
    }
  }

  if (hasEnd) {
    const parsedEnd = parseFlexibleDate(endDateStr);
    if (!isNaN(parsedEnd.getTime())) {
      toDate = new Date(parsedEnd.getFullYear(), parsedEnd.getMonth(), parsedEnd.getDate(), 23, 59, 59, 999);
    }
  }

  return { fromDate, toDate };
}

/**
 * Checks if a timestamp falls within the resolved from/to boundaries.
 */
function isWithinBounds(dateVal, fromDate, toDate) {
  if (!dateVal) return false;
  const d = dateVal instanceof Date ? dateVal : new Date(dateVal);
  const t = d.getTime();
  if (isNaN(t)) return false;
  if (!fromDate && !toDate) return true;
  if (fromDate && t < fromDate.getTime()) return false;
  if (toDate && t > toDate.getTime()) return false;
  return true;
}

/**
 * Helper to determine if an RFQ is currently open.
 */
function isRfqOpen(rfq) {
  if (!rfq) return false;
  const status = String(rfq.status || '').toUpperCase();
  return !['CLOSED', 'EXPIRED', 'AWARDED', 'CANCELLED', 'REJECTED'].includes(status);
}

/**
 * Helper to determine quote count for an RFQ.
 */
function getQuoteCount(rfq) {
  if (!rfq) return 0;
  if (Array.isArray(rfq.quotes)) return rfq.quotes.length;
  if (typeof rfq.quotesReceivedCount === 'number') return rfq.quotesReceivedCount;
  if (Array.isArray(rfq.vendorQuotes)) return rfq.vendorQuotes.length;
  return 0;
}

/**
 * Helper to determine if a buyer account holds a paid/active subscription (excludes Free_trial / free).
 */
function isBuyerSubscribed(buyer) {
  if (!buyer) return false;
  const normalized = typeof buyer.raw === 'string' ? { ...buyer, raw: parseSafeJson(buyer.raw) } : buyer;
  return directoryKPIQueries.isPaidBuyerRecord(normalized);
}

/**
 * Helper to determine if a vendor account holds a paid subscription (excludes free / premium roster-uploaded).
 */
function isVendorSubscribed(vendor) {
  if (!vendor) return false;
  const normalized = typeof vendor.raw === 'string' ? { ...vendor, raw: parseSafeJson(vendor.raw) } : vendor;
  return directoryKPIQueries.isPaidVendorRecord(normalized);
}

/**
 * Flattens a DB row with JSON `raw` payload into a normalized domain object.
 */
function normalizeDbRow(row) {
  if (!row) return {};
  const rawObj = typeof row.raw === 'string' ? parseSafeJson(row.raw) : (row.raw || {});
  return { ...rawObj, ...row, raw: rawObj };
}

/**
 * Builds Postgres & D1 date filter clauses and normalized ISO parameter bindings.
 * When filtering on an indexed bare `created_at` column in D1, pairs the exact
 * `datetime()` check with coarse `YYYY-MM-DD` range bounds so SQLite uses
 * `idx_vendors_created_at` / partial indexes across both space- and `T`-separated timestamps.
 */
function buildSqlDateFilter(colPg, colD1, fromDate, toDate) {
  const pgConds = [];
  const d1Conds = [];
  const params = [];
  const d1Params = [];
  const isBareColumn = colD1 === 'created_at';
  const pgExpr = colPg === 'created_at' ? 'created_at::timestamptz' : colPg;

  const appendBound = (boundDate, op, coarseOffsetDays) => {
    const iso = boundDate.toISOString();
    params.push(iso);
    const pgIdx = params.length;
    pgConds.push(`${pgExpr} ${op} $${pgIdx}::timestamptz`);

    if (isBareColumn) {
      const coarse = new Date(boundDate.getTime() + coarseOffsetDays * DAY_MS).toISOString().slice(0, 10);
      d1Params.push(coarse);
      const coarseIdx = d1Params.length;
      d1Params.push(iso);
      const exactIdx = d1Params.length;
      d1Conds.push(`created_at ${op} $${coarseIdx} AND datetime(created_at) ${op} datetime($${exactIdx})`);
    } else {
      d1Params.push(iso);
      const exactIdx = d1Params.length;
      d1Conds.push(`datetime(${colD1}) ${op} datetime($${exactIdx})`);
    }
  };

  if (fromDate) appendBound(fromDate, '>=', -1);
  if (toDate) appendBound(toDate, '<=', 2);
  return {
    pgWhere: pgConds.length ? `WHERE ${pgConds.join(' AND ')}` : '',
    d1Where: d1Conds.length ? `WHERE ${d1Conds.join(' AND ')}` : '',
    pgAnd: pgConds.length ? `AND ${pgConds.join(' AND ')}` : '',
    d1And: d1Conds.length ? `AND ${d1Conds.join(' AND ')}` : '',
    params,
    d1Params,
  };
}

/**
 * Executes DB tasks sequentially when Cloudflare D1 is active so multiple queries
 * never saturate D1's 10-second sliding resource window in one parallel burst,
 * while preserving concurrent execution on PostgreSQL.
 */
async function executeQueries(tasks) {
  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  if (isD1) {
    const results = [];
    for (const task of tasks) {
      results.push(await task());
    }
    return results;
  }
  const results = await Promise.all(tasks.map((task) => task()));
  return results;
}

/**
 * Computes the last 6 calendar months metadata ({ ym: 'YYYY-MM', label: 'Nov', startOfMonth, endOfMonth }).
 */
function buildLast6MonthsMeta(now = new Date()) {
  const monthsMeta = [];
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const year = d.getFullYear();
    const month = d.getMonth();
    monthsMeta.push({
      year,
      month,
      ym: `${year}-${String(month + 1).padStart(2, '0')}`,
      label: MONTH_NAMES[month],
      startOfMonth: new Date(year, month, 1, 0, 0, 0, 0),
      endOfMonth: new Date(year, month + 1, 0, 23, 59, 59, 999),
    });
  }
  return monthsMeta;
}

/**
 * The all-time vendor total and the vendors created in each of the six chart months, as one row
 * { total_vendors, m0..m5 }. On D1 it comes from the daily vendor snapshot plus the vendors created
 * since its cutoff; the full COUNT over every vendor (634k rows per dashboard load) runs only when
 * no usable snapshot exists.
 */
async function loadVendorStatsRow(monthsMeta, liveQuery) {
  const totals = await vendorStatSnapshotQueries.getVendorTotals();
  if (!totals) return liveQuery();
  const row = { total_vendors: totals.totalVendors };
  monthsMeta.forEach((m, i) => {
    row[`m${i}`] = Number(totals.monthly[m.ym]) || 0;
  });
  return { rows: [row] };
}

/**
 * Fetches internal Category Manager Portal logins (scoped strictly to category_manager role/staff).
 */
async function loadCmPortalLogins(fromDate, toDate) {
  try {
    const logsResult = await loginLogsQueries.listLoginLogs({
      userType: 'category_manager',
      role: 'category_manager',
      portal: 'category_manager',
      excludeRoles: ['admin', 'buyer', 'vendor'],
      syncDb: pool.hasStorage(),
      limit: 1000,
    });
    const allCmLogs = logsResult && Array.isArray(logsResult.logs)
      ? logsResult.logs.filter(
          (log) => log.userType === 'category_manager' && (!log.role || log.role === 'category_manager')
        )
      : [];
    if (!fromDate && !toDate) {
      return allCmLogs;
    }
    return allCmLogs.filter((l) => isWithinBounds(getItemDate(l), fromDate, toDate));
  } catch {
    return [];
  }
}

/**
 * Queries full-table SQL aggregates (zero 200/1000 row truncation) and 6-month chart series from DB.
 */
async function loadDashboardMetricsFromDB({ fromDate, toDate }) {
  const rfqFilter = buildSqlDateFilter(RFQ_COL_PG, RFQ_COL_D1, fromDate, toDate);
  const buyerFilter = buildSqlDateFilter(BUYER_COL_PG, BUYER_COL_D1, fromDate, toDate);
  const vendorFilter = buildSqlDateFilter('created_at', 'created_at', fromDate, toDate);
  const vendorLoginFilter = buildSqlDateFilter(USER_TS_COL_PG, USER_TS_COL_D1, fromDate, toDate);

  const rfqKpiPg = `
    SELECT
      COUNT(*)::int AS total_rfqs,
      COUNT(CASE WHEN ${OPEN_CLAUSE_PG} THEN 1 END)::int AS open_rfqs,
      COUNT(CASE WHEN ${OPEN_CLAUSE_PG} AND ${QUOTE_LEN_PG} = 0 THEN 1 END)::int AS rfqs_without_quotes
    FROM rfqs ${rfqFilter.pgWhere}`;
  const rfqKpiD1 = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS total_rfqs,
      CAST(COUNT(CASE WHEN ${OPEN_CLAUSE_D1} THEN 1 END) AS INTEGER) AS open_rfqs,
      CAST(COUNT(CASE WHEN ${OPEN_CLAUSE_D1} AND ${QUOTE_LEN_D1} = 0 THEN 1 END) AS INTEGER) AS rfqs_without_quotes
    FROM rfqs ${rfqFilter.d1Where}`;

  const buyerRoleClause = `lower(r.role_name) IN (${identityQueries.BUYER_ROLE_SQL_LIST})`;
  const paidBuyerPgAliased = `b.id IS NOT NULL AND ${directoryKPIQueries.PAID_BUYER_SQL_PG.replace(/\braw\b/g, 'b.raw')}`;
  const paidBuyerD1Aliased = `b.id IS NOT NULL AND ${directoryKPIQueries.PAID_BUYER_SQL_D1.replace(/\braw\b/g, 'b.raw')}`;
  const buyerKpiPg = `
    SELECT
      COUNT(*)::int AS total_buyers,
      COUNT(CASE WHEN ${paidBuyerPgAliased} THEN 1 END)::int AS buyer_subscriptions
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE ${buyerRoleClause}${buyerFilter.pgAnd ? ` ${buyerFilter.pgAnd}` : ''}`;
  const buyerKpiD1 = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS total_buyers,
      CAST(COUNT(CASE WHEN ${paidBuyerD1Aliased} THEN 1 END) AS INTEGER) AS buyer_subscriptions
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE ${buyerRoleClause}${buyerFilter.d1And ? ` ${buyerFilter.d1And}` : ''}`;

  const hasDateBounds = Boolean(fromDate || toDate);

  const rfqMonthlyPg = `
    SELECT to_char(date_trunc('month', ${RFQ_COL_PG}), 'YYYY-MM') AS ym,
      COUNT(*)::int AS rfqs,
      COALESCE(SUM(${QUOTE_LEN_PG}), 0)::int AS quotes,
      COUNT(CASE WHEN ${OPEN_CLAUSE_PG} THEN 1 END)::int AS open_rfqs,
      COUNT(CASE WHEN ${OPEN_CLAUSE_PG} AND ${QUOTE_LEN_PG} = 0 THEN 1 END)::int AS rfqs_without_quotes
    FROM rfqs GROUP BY ym ORDER BY ym ASC`;
  const rfqMonthlyD1 = `
    SELECT strftime('%Y-%m', datetime(${RFQ_COL_D1})) AS ym,
      CAST(COUNT(*) AS INTEGER) AS rfqs,
      CAST(COALESCE(SUM(${QUOTE_LEN_D1}), 0) AS INTEGER) AS quotes,
      CAST(COUNT(CASE WHEN ${OPEN_CLAUSE_D1} THEN 1 END) AS INTEGER) AS open_rfqs,
      CAST(COUNT(CASE WHEN ${OPEN_CLAUSE_D1} AND ${QUOTE_LEN_D1} = 0 THEN 1 END) AS INTEGER) AS rfqs_without_quotes
    FROM rfqs GROUP BY ym ORDER BY ym ASC`;

  const buyerMonthlyPg = `
    SELECT to_char(date_trunc('month', ${BUYER_COL_PG}), 'YYYY-MM') AS ym,
      COUNT(*)::int AS cnt,
      COUNT(CASE WHEN ${paidBuyerPgAliased} THEN 1 END)::int AS subs
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE ${buyerRoleClause}
    GROUP BY ym ORDER BY ym ASC`;
  const buyerMonthlyD1 = `
    SELECT strftime('%Y-%m', datetime(${BUYER_COL_D1})) AS ym,
      CAST(COUNT(*) AS INTEGER) AS cnt,
      CAST(COUNT(CASE WHEN ${paidBuyerD1Aliased} THEN 1 END) AS INTEGER) AS subs
    FROM "user" u
    JOIN role r ON r.uuid = u.role_uuid
    LEFT JOIN buyer_accounts b ON b.id = u.uuid
    WHERE ${buyerRoleClause}
    GROUP BY ym ORDER BY ym ASC`;

  const vendorLoginRoleClause = `lower(r.role_name) IN (${identityQueries.VENDOR_ROLE_SQL_LIST})`;
  const loadVendorLoginsCount = async () => {
    try {
      if (!hasDateBounds) {
        const liveCounts = await adminAccountsQueries.getLiveAdminCounts();
        return Number(liveCounts?.vendorsCount || 0);
      }
      const res = await pool.query(
        `SELECT COUNT(*)::int AS vendor_logins FROM "user" u JOIN role r ON r.uuid = u.role_uuid WHERE ${vendorLoginRoleClause}${vendorLoginFilter.pgAnd ? ` ${vendorLoginFilter.pgAnd}` : ''}`,
        vendorLoginFilter.params,
        {
          d1: true,
          d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS vendor_logins FROM "user" u JOIN role r ON r.uuid = u.role_uuid WHERE ${vendorLoginRoleClause}${vendorLoginFilter.d1And ? ` ${vendorLoginFilter.d1And}` : ''}`,
          d1Params: vendorLoginFilter.d1Params,
          useCache: true,
          tag: 'user',
          ttlMs: 30000,
        }
      );
      return Number(res?.rows?.[0]?.vendor_logins || 0);
    } catch {
      return 0;
    }
  };

  const monthsMeta = buildLast6MonthsMeta();
  const vendorStatsPgParams = [];
  const vendorStatsD1Params = [];
  const vendorStatsPgCols = [];
  const vendorStatsD1Cols = [];
  monthsMeta.forEach((m, i) => {
    const nextPg = new Date(m.year, m.month + 1, 1, 0, 0, 0, 0).toISOString();
    const nextD1 = new Date(Date.UTC(m.year, m.month + 1, 1)).toISOString().slice(0, 10);
    vendorStatsPgParams.push(m.startOfMonth.toISOString());
    const pgStartIdx = vendorStatsPgParams.length;
    vendorStatsPgParams.push(nextPg);
    const pgEndIdx = vendorStatsPgParams.length;

    vendorStatsD1Params.push(`${m.ym}-01`);
    const d1StartIdx = vendorStatsD1Params.length;
    vendorStatsD1Params.push(nextD1);
    const d1EndIdx = vendorStatsD1Params.length;

    // Each m${i} column reads the exact [start, nextMonth) bounds for monthsMeta[i], independent of sort order.
    vendorStatsPgCols.push(`COUNT(*) FILTER (WHERE created_at >= $${pgStartIdx}::timestamptz AND created_at < $${pgEndIdx}::timestamptz)::int AS m${i}`);
    vendorStatsD1Cols.push(`CAST(COALESCE(SUM(CASE WHEN created_at >= $${d1StartIdx} AND created_at < $${d1EndIdx} THEN 1 ELSE 0 END), 0) AS INTEGER) AS m${i}`);
  });

  // Single covering-index scan over idx_vendors_created_at computes both total_vendors and the 6-month counts.
  const vendorStatsPg = `
    SELECT
      COUNT(*)::int AS total_vendors,
      ${vendorStatsPgCols.join(',\n      ')}
    FROM vendors`;
  const vendorStatsD1 = `
    SELECT
      CAST(COUNT(*) AS INTEGER) AS total_vendors,
      ${vendorStatsD1Cols.join(',\n      ')}
    FROM vendors`;

  const paidVendorsPg = `SELECT id, created_at, raw FROM vendors WHERE ${directoryKPIQueries.PAID_VENDOR_SQL_PG}`;
  const paidVendorsD1 = `SELECT id, created_at, raw FROM vendors WHERE ${directoryKPIQueries.PAID_VENDOR_SQL_D1}`;

  // For the default all-time view (no date bounds), rfqMonthly and buyerMonthly already aggregate
  // every row across all months, so skip the duplicate whole-table rfqKpi and buyerKpi scans.
  const [
    rfqKpiRes,
    buyerKpiRes,
    rfqMonthlyRes,
    buyerMonthlyRes,
    vendorStatsRes,
    paidVendorsRes,
    vendorBoundedRes,
    vendorLoginsCount,
    cmLogins,
  ] = await executeQueries([
    () => (hasDateBounds
      ? pool.query(rfqKpiPg, rfqFilter.params, { d1: true, d1Text: rfqKpiD1, d1Params: rfqFilter.d1Params, useCache: true, tag: 'rfqs', ttlMs: 15000 })
      : Promise.resolve(null)),
    () => (hasDateBounds
      ? pool.query(buyerKpiPg, buyerFilter.params, { d1: true, d1Text: buyerKpiD1, d1Params: buyerFilter.d1Params, useCache: true, tag: 'user', ttlMs: 15000 })
      : Promise.resolve(null)),
    () => pool.query(rfqMonthlyPg, [], { d1: true, d1Text: rfqMonthlyD1, useCache: true, tag: 'rfqs', ttlMs: 30000 }),
    () => pool.query(buyerMonthlyPg, [], { d1: true, d1Text: buyerMonthlyD1, useCache: true, tag: 'user', ttlMs: 30000 }),
    () => loadVendorStatsRow(monthsMeta, () => pool.query(vendorStatsPg, vendorStatsPgParams, { d1: true, d1Text: vendorStatsD1, d1Params: vendorStatsD1Params, useCache: true, tag: 'vendors', ttlMs: 30000 })),
    () => pool.query(paidVendorsPg, [], { d1: true, d1Text: paidVendorsD1, useCache: true, tag: 'vendors', ttlMs: 30000 }),
    () => (hasDateBounds
      ? pool.query(
          `SELECT COUNT(*)::int AS total_vendors FROM vendors ${vendorFilter.pgWhere}`,
          vendorFilter.params,
          {
            d1: true,
            d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total_vendors FROM vendors ${vendorFilter.d1Where}`,
            d1Params: vendorFilter.d1Params,
            useCache: true,
            tag: 'vendors',
            ttlMs: 30000,
          }
        )
      : Promise.resolve(null)),
    () => loadVendorLoginsCount(),
    () => loadCmPortalLogins(fromDate, toDate),
  ]);

  const rfqMonthlyRows = rfqMonthlyRes?.rows || [];
  const buyerMonthlyRows = buyerMonthlyRes?.rows || [];
  const rfqRow = rfqKpiRes
    ? (rfqKpiRes.rows?.[0] || {})
    : rfqMonthlyRows.reduce(
        (acc, row) => ({
          total_rfqs: acc.total_rfqs + Number(row.rfqs || 0),
          open_rfqs: acc.open_rfqs + Number(row.open_rfqs || 0),
          rfqs_without_quotes: acc.rfqs_without_quotes + Number(row.rfqs_without_quotes || 0),
        }),
        { total_rfqs: 0, open_rfqs: 0, rfqs_without_quotes: 0 }
      );
  const buyerRow = buyerKpiRes
    ? (buyerKpiRes.rows?.[0] || {})
    : buyerMonthlyRows.reduce(
        (acc, row) => ({
          total_buyers: acc.total_buyers + Number(row.cnt || 0),
          buyer_subscriptions: acc.buyer_subscriptions + Number(row.subs || 0),
        }),
        { total_buyers: 0, buyer_subscriptions: 0 }
      );
  const vendorStatsRow = vendorStatsRes?.rows?.[0] || {};
  const allTimeVendorTotal = Number(vendorStatsRow.total_vendors || 0);
  const totalVendorsCount = vendorBoundedRes
    ? Number(vendorBoundedRes.rows?.[0]?.total_vendors || 0)
    : allTimeVendorTotal;

  const paidVendors = (paidVendorsRes?.rows || []).map(normalizeDbRow);
  const filteredPaidVendors = (fromDate || toDate)
    ? paidVendors.filter((v) => isWithinBounds(getItemDate(v), fromDate, toDate))
    : paidVendors;

  const totalBuyersCount = Number(buyerRow.total_buyers || 0);
  const kpi = {
    totalRfqs: Number(rfqRow.total_rfqs || 0),
    openRfqs: Number(rfqRow.open_rfqs || 0),
    rfqsWithoutQuotes: Number(rfqRow.rfqs_without_quotes || 0),
    buyerSubscriptions: Number(buyerRow.buyer_subscriptions || 0),
    vendorSubscriptions: filteredPaidVendors.length,
    totalBuyers: totalBuyersCount,
    totalVendors: totalVendorsCount,
    vendorLogins: Number(vendorLoginsCount || 0),
    buyerRegistration: totalBuyersCount,
    vendorRegistration: totalVendorsCount,
    totalLogins: cmLogins.length,
  };

  const rfqByMonth = new Map((rfqMonthlyRes?.rows || []).map((r) => [r.ym, r]));
  const buyerByMonth = new Map((buyerMonthlyRes?.rows || []).map((r) => [r.ym, r]));

  const totalRfqsAndSubs = [];
  const newRegistrations = [];
  const activityRfqsVsQuotes = [];

  monthsMeta.forEach((m, i) => {
    const rStats = rfqByMonth.get(m.ym) || {};
    const bStats = buyerByMonth.get(m.ym) || {};
    const vCount = Number(vendorStatsRow[`m${i}`] || 0);
    const monthPaidVendors = paidVendors.filter((v) => isWithinBounds(getItemDate(v), m.startOfMonth, m.endOfMonth)).length;

    const monthRfqs = Number(rStats.rfqs || 0);
    const monthQuotes = Number(rStats.quotes || 0);
    const monthBuyerSubs = Number(bStats.subs || 0);
    const monthNewBuyers = Number(bStats.cnt || 0);

    totalRfqsAndSubs.push({
      month: m.label,
      rfqs: monthRfqs,
      buyerSubs: monthBuyerSubs,
      vendorSubs: monthPaidVendors,
    });
    newRegistrations.push({
      month: m.label,
      newBuyers: monthNewBuyers,
      newVendors: vCount,
    });
    activityRfqsVsQuotes.push({
      month: m.label,
      rfqsRaised: monthRfqs,
      vendorQuotes: monthQuotes,
    });
  });

  return {
    kpi,
    charts: {
      months: monthsMeta.map((m) => m.label),
      totalRfqsAndSubs,
      newRegistrations,
      activityRfqsVsQuotes,
    },
  };
}

/**
 * Queries popup drilldown records directly from SQL using the exact same predicates as KPI metrics.
 */
async function loadDashboardRecordsFromDB({ type, fromDate, toDate, search }) {
  if (type === 'total_rfqs' || type === 'open_rfqs' || type === 'rfqs_without_quotes') {
    const df = buildSqlDateFilter(RFQ_COL_PG, RFQ_COL_D1, fromDate, toDate);
    const pgConds = [...(df.pgWhere ? [df.pgWhere.replace(/^WHERE /, '')] : [])];
    const d1Conds = [...(df.d1Where ? [df.d1Where.replace(/^WHERE /, '')] : [])];

    if (type === 'open_rfqs' || type === 'rfqs_without_quotes') {
      pgConds.push(OPEN_CLAUSE_PG);
      d1Conds.push(OPEN_CLAUSE_D1);
    }
    if (type === 'rfqs_without_quotes') {
      pgConds.push(`${QUOTE_LEN_PG} = 0`);
      d1Conds.push(`${QUOTE_LEN_D1} = 0`);
    }

    const pgWhere = pgConds.length ? `WHERE ${pgConds.join(' AND ')}` : '';
    const d1Where = d1Conds.length ? `WHERE ${d1Conds.join(' AND ')}` : '';
    const res = await pool.query(
      `SELECT id, rfq_number, category, status, created_at, raw FROM rfqs ${pgWhere} ORDER BY created_at DESC LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
      df.params,
      {
        d1: true,
        d1Text: `SELECT id, rfq_number, category, status, created_at, raw FROM rfqs ${d1Where} ORDER BY created_at DESC LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
        d1Params: df.d1Params,
      }
    );
    return { rows: (res?.rows || []).map(normalizeDbRow), exactTotal: null };
  }

  if (type === 'buyer_subscriptions' || type === 'total_buyers' || type === 'buyer_registration') {
    const df = buildSqlDateFilter(BUYER_COL_PG, BUYER_COL_D1, fromDate, toDate);
    const buyerRoleClause = `lower(r.role_name) IN (${identityQueries.BUYER_ROLE_SQL_LIST})`;
    const paidBuyerPgAliased = `b.id IS NOT NULL AND ${directoryKPIQueries.PAID_BUYER_SQL_PG.replace(/\braw\b/g, 'b.raw')}`;
    const paidBuyerD1Aliased = `b.id IS NOT NULL AND ${directoryKPIQueries.PAID_BUYER_SQL_D1.replace(/\braw\b/g, 'b.raw')}`;
    const pgConds = [buyerRoleClause, ...(df.pgWhere ? [df.pgWhere.replace(/^WHERE /, '')] : [])];
    const d1Conds = [buyerRoleClause, ...(df.d1Where ? [df.d1Where.replace(/^WHERE /, '')] : [])];
    if (type === 'buyer_subscriptions') {
      pgConds.push(paidBuyerPgAliased);
      d1Conds.push(paidBuyerD1Aliased);
    }
    const pgWhere = pgConds.length ? `WHERE ${pgConds.join(' AND ')}` : '';
    const d1Where = d1Conds.length ? `WHERE ${d1Conds.join(' AND ')}` : '';
    const res = await pool.query(
      `SELECT u.uuid AS id,
              COALESCE(b.corporate_email, u.email, u.username) AS corporate_email,
              COALESCE(b.status, CASE WHEN COALESCE(u.is_active, true) THEN 'ACTIVE_VERIFIED' ELSE 'INACTIVE' END) AS status,
              ${BUYER_COL_PG} AS created_at,
              b.raw,
              u.full_name,
              u.organization_name,
              u.phone
         FROM "user" u
         JOIN role r ON r.uuid = u.role_uuid
         LEFT JOIN buyer_accounts b ON b.id = u.uuid
         ${pgWhere}
         ORDER BY ${BUYER_COL_PG} DESC
         LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
      df.params,
      {
        d1: true,
        d1Text: `SELECT u.uuid AS id,
              COALESCE(b.corporate_email, u.email, u.username) AS corporate_email,
              COALESCE(b.status, CASE WHEN COALESCE(u.is_active, 1) = 1 THEN 'ACTIVE_VERIFIED' ELSE 'INACTIVE' END) AS status,
              ${BUYER_COL_D1} AS created_at,
              b.raw,
              u.full_name,
              u.organization_name,
              u.phone
         FROM "user" u
         JOIN role r ON r.uuid = u.role_uuid
         LEFT JOIN buyer_accounts b ON b.id = u.uuid
         ${d1Where}
         ORDER BY ${BUYER_COL_D1} DESC
         LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
        d1Params: df.d1Params,
      }
    );
    const normalizedBuyers = (res?.rows || []).map((row) => {
      const base = normalizeDbRow(row);
      return {
        ...base,
        companyName: base.companyName || base.organizationName || row.organization_name || undefined,
        contactPerson: base.contactPerson || row.full_name || undefined,
        phone: base.phone || base.mobileNumber || row.phone || undefined,
      };
    });
    return { rows: normalizedBuyers, exactTotal: null };
  }

  if (type === 'vendor_subscriptions') {
    const df = buildSqlDateFilter('created_at', 'created_at', fromDate, toDate);
    const pgWhere = `WHERE ${directoryKPIQueries.PAID_VENDOR_SQL_PG}${df.pgAnd ? ` ${df.pgAnd}` : ''}`;
    const d1Where = `WHERE ${directoryKPIQueries.PAID_VENDOR_SQL_D1}${df.d1And ? ` ${df.d1And}` : ''}`;
    const res = await pool.query(
      `SELECT id, email, major_category, status, created_at, raw FROM vendors ${pgWhere} ORDER BY created_at DESC LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
      df.params,
      {
        d1: true,
        d1Text: `SELECT id, email, major_category, status, created_at, raw FROM vendors ${d1Where} ORDER BY created_at DESC LIMIT ${MAX_POPUP_RECORDS_DEFAULT}`,
        d1Params: df.d1Params,
      }
    );
    return { rows: (res?.rows || []).map(normalizeDbRow), exactTotal: null };
  }

  if (type === 'total_vendors' || type === 'vendor_registration') {
    const df = buildSqlDateFilter('created_at', 'created_at', fromDate, toDate);
    const pgConds = [...(df.pgWhere ? [df.pgWhere.replace(/^WHERE /, '')] : [])];
    const d1Conds = [...(df.d1Where ? [df.d1Where.replace(/^WHERE /, '')] : [])];
    const pgParams = [...df.params];
    const d1Params = [...df.d1Params];
    const q = search && String(search).trim() !== '' ? `%${String(search).toLowerCase().trim()}%` : '';
    if (q) {
      pgParams.push(q);
      const pPg = `$${pgParams.length}`;
      pgConds.push(`(LOWER(COALESCE(email, '')) LIKE ${pPg} OR LOWER(COALESCE(major_category, '')) LIKE ${pPg} OR LOWER(raw::text) LIKE ${pPg})`);
      d1Params.push(q);
      const pD1 = `$${d1Params.length}`;
      d1Conds.push(`(LOWER(COALESCE(email, '')) LIKE ${pD1} OR LOWER(COALESCE(major_category, '')) LIKE ${pD1} OR LOWER(COALESCE(raw, '')) LIKE ${pD1})`);
    }
    const pgWhere = pgConds.length ? `WHERE ${pgConds.join(' AND ')}` : '';
    const d1Where = d1Conds.length ? `WHERE ${d1Conds.join(' AND ')}` : '';

    // Reuse the daily vendor stat snapshot when unfiltered so opening the KPI drilldown does
    // not run a 630k-row COUNT(*) scan on D1.
    const snapshotTotals = !pgWhere ? await vendorStatSnapshotQueries.getVendorTotals() : null;
    if (snapshotTotals) {
      const dataRes = await pool.query(
        `SELECT id, email, major_category, status, created_at, raw FROM vendors ORDER BY created_at DESC LIMIT ${MAX_VENDOR_POPUP_RECORDS}`,
        [],
        { d1: true, d1Text: `SELECT id, email, major_category, status, created_at, raw FROM vendors ORDER BY created_at DESC LIMIT ${MAX_VENDOR_POPUP_RECORDS}` }
      );
      return {
        rows: (dataRes?.rows || []).map(normalizeDbRow),
        exactTotal: Number(snapshotTotals.totalVendors || 0),
      };
    }

    const [countRes, dataRes] = await executeQueries([
      () => pool.query(
        `SELECT COUNT(*)::int AS total FROM vendors ${pgWhere}`,
        pgParams,
        { d1: true, d1Text: `SELECT CAST(COUNT(*) AS INTEGER) AS total FROM vendors ${d1Where}`, d1Params }
      ),
      () => pool.query(
        `SELECT id, email, major_category, status, created_at, raw FROM vendors ${pgWhere} ORDER BY created_at DESC LIMIT ${MAX_VENDOR_POPUP_RECORDS}`,
        pgParams,
        { d1: true, d1Text: `SELECT id, email, major_category, status, created_at, raw FROM vendors ${d1Where} ORDER BY created_at DESC LIMIT ${MAX_VENDOR_POPUP_RECORDS}`, d1Params }
      ),
    ]);
    return {
      rows: (dataRes?.rows || []).map(normalizeDbRow),
      exactTotal: Number(countRes?.rows?.[0]?.total || 0),
    };
  }

  // total_logins
  const logs = await loadCmPortalLogins(fromDate, toDate);
  return { rows: logs, exactTotal: null };
}

/**
 * Load domain collections with DB-first and storeService-fallback logic (used for in-memory test paths & exports).
 */
async function loadCollections() {
  if (pool.hasStorage()) {
    try {
      await Promise.all([
        storeService.syncRFQsFromDB(true),
        storeService.syncBuyerAccountsFromDB(1000),
      ]);
    } catch (err) {
      logger.warn('Failed to sync domain collections for dashboard', { error: err?.message }, LOG_CATEGORY);
    }
  }

  let rfqs = (typeof storeService.getRFQs === 'function' ? storeService.getRFQs() : storeService.rfqs) || [];
  if (pool.hasStorage() && rfqs.length === 0) {
    try {
      const dbRfqs = await domainQueries.getRFQsFromDB(null, 1000);
      if (Array.isArray(dbRfqs) && dbRfqs.length > 0) {
        rfqs = dbRfqs;
      }
    } catch {
      // Non-fatal fallback
    }
  }

  let buyers = (typeof storeService.getBuyerAccounts === 'function' ? storeService.getBuyerAccounts() : storeService.buyerAccounts) || [];
  if (pool.hasStorage()) {
    try {
      const dbBuyersRes = await domainQueries.getBuyerAccountsFromDB(1000);
      if (Array.isArray(dbBuyersRes) && dbBuyersRes.length > 0) {
        buyers = dbBuyersRes;
      } else if (dbBuyersRes && Array.isArray(dbBuyersRes.accounts) && dbBuyersRes.accounts.length > 0) {
        buyers = dbBuyersRes.accounts;
      }
    } catch {
      // Non-fatal fallback
    }
  }

  let vendors = [];
  let totalVendorsCount = 0;
  if (pool.hasStorage()) {
    try {
      const vRes = await domainQueries.getVendorsPageFromDB({ limit: 1000, offset: 0 });
      if (Array.isArray(vRes)) {
        vendors = vRes;
        totalVendorsCount = vRes.length;
      } else if (vRes && Array.isArray(vRes.rows)) {
        vendors = vRes.rows;
        totalVendorsCount = typeof vRes.total === 'number' ? vRes.total : vRes.rows.length;
      }
    } catch {
      // Non-fatal fallback
    }
  }
  if (vendors.length === 0 && Array.isArray(storeService.vendors)) {
    vendors = storeService.vendors;
    totalVendorsCount = vendors.length;
  }

  return { rfqs, buyers, vendors, totalVendorsCount };
}

/**
 * Sends a structured error response for dashboard endpoints, surfacing Cloudflare D1
 * resource overload as a retryable 503 instead of masking it as an internal 500.
 */
function sendDashboardError(res, actionLabel, err, fallbackMessage) {
  const overload = d1Bridge.isD1OverloadError(err);
  const statusCode = overload ? 503 : 500;
  logger.error(`Failed to get Category Manager dashboard ${actionLabel}`, {
    error: err,
    errorName: err?.name,
    errorCode: err?.code,
    databaseOverloaded: overload,
    retryable: overload || d1Bridge.isRetryableD1Error(err),
  }, LOG_CATEGORY);
  if (overload && typeof res.setHeader === 'function') {
    res.setHeader('Retry-After', String(D1_OVERLOAD_CONFIG.RETRY_AFTER_SECONDS));
  }
  return res.status(statusCode).json({
    success: false,
    ...(overload ? { retryable: true } : {}),
    error: overload ? D1_OVERLOAD_CONFIG.MESSAGE : fallbackMessage,
  });
}

/**
 * GET /api/category-manager/dashboard/metrics
 */
async function getMetrics(req, res) {
  try {
    const { startDate, endDate, preset } = req.query || {};
    const validation = validatePayload(VALIDATION_SCHEMAS.categoryManagerDashboardMetrics, req.query || {});
    if (!validation.isValid) {
      const errMsg = Object.values(validation.errors).join('; ');
      return res.status(400).json({ success: false, error: errMsg });
    }

    const { fromDate, toDate } = resolveDateBounds(preset, startDate, endDate);

    if (pool.hasStorage()) {
      const dbPayload = await loadDashboardMetricsFromDB({ fromDate, toDate });
      return res.json({
        success: true,
        ...dbPayload,
      });
    }

    const { rfqs, buyers, vendors } = await loadCollections();
    const cmLogins = await loadCmPortalLogins(fromDate, toDate);
    const hasFilter = Boolean(fromDate || toDate);

    const filteredRfqs = hasFilter ? rfqs.filter((r) => isWithinBounds(getItemDate(r), fromDate, toDate)) : rfqs;
    const openRfqs = filteredRfqs.filter(isRfqOpen);
    const rfqsWithoutQuotes = openRfqs.filter((r) => getQuoteCount(r) === 0);

    const filteredBuyers = hasFilter ? buyers.filter((b) => isWithinBounds(getItemDate(b), fromDate, toDate)) : buyers;
    const filteredVendors = hasFilter ? vendors.filter((v) => isWithinBounds(getItemDate(v), fromDate, toDate)) : vendors;

    const kpi = {
      totalRfqs: filteredRfqs.length,
      openRfqs: openRfqs.length,
      rfqsWithoutQuotes: rfqsWithoutQuotes.length,
      buyerSubscriptions: filteredBuyers.filter(isBuyerSubscribed).length,
      vendorSubscriptions: filteredVendors.filter(isVendorSubscribed).length,
      totalBuyers: filteredBuyers.length,
      totalVendors: filteredVendors.length,
      vendorLogins: filteredVendors.filter((v) => Boolean(v.userId || v.hasLoginAccount)).length,
      buyerRegistration: filteredBuyers.length,
      vendorRegistration: filteredVendors.length,
      totalLogins: cmLogins.length,
    };

    const monthsMeta = buildLast6MonthsMeta();
    const totalRfqsAndSubs = [];
    const newRegistrations = [];
    const activityRfqsVsQuotes = [];

    for (const m of monthsMeta) {
      const monthRfqs = rfqs.filter((r) => isWithinBounds(getItemDate(r), m.startOfMonth, m.endOfMonth));
      const monthQuotesCount = monthRfqs.reduce((acc, r) => acc + getQuoteCount(r), 0);
      const monthNewBuyers = buyers.filter((b) => isWithinBounds(getItemDate(b), m.startOfMonth, m.endOfMonth));
      const monthNewVendors = vendors.filter((v) => isWithinBounds(getItemDate(v), m.startOfMonth, m.endOfMonth));

      totalRfqsAndSubs.push({
        month: m.label,
        rfqs: monthRfqs.length,
        buyerSubs: monthNewBuyers.filter(isBuyerSubscribed).length,
        vendorSubs: monthNewVendors.filter(isVendorSubscribed).length,
      });

      newRegistrations.push({
        month: m.label,
        newBuyers: monthNewBuyers.length,
        newVendors: monthNewVendors.length,
      });

      activityRfqsVsQuotes.push({
        month: m.label,
        rfqsRaised: monthRfqs.length,
        vendorQuotes: monthQuotesCount,
      });
    }

    const charts = {
      months: monthsMeta.map((m) => m.label),
      totalRfqsAndSubs,
      newRegistrations,
      activityRfqsVsQuotes,
    };

    return res.json({
      success: true,
      kpi,
      charts,
    });
  } catch (err) {
    return sendDashboardError(res, 'metrics', err, 'Failed to retrieve dashboard metrics');
  }
}

/**
 * Selects the first non-empty, non-null value from an argument list.
 */
function pickFirst(...values) {
  for (const v of values) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}

/**
 * Maps raw records into uniform popup table items.
 */
function mapRecord(type, item) {
  const raw = typeof item.raw === 'string' ? parseSafeJson(item.raw) : (item.raw || {});

  if (type === 'total_rfqs' || type === 'open_rfqs' || type === 'rfqs_without_quotes') {
    return {
      id: String(pickFirst(item.id, item.rfq_number, raw.id, raw.rfqNumber)),
      rfqNumber: pickFirst(item.rfq_number, item.rfqNumber, raw.rfqNumber, item.id),
      title: pickFirst(item.title, raw.title, item.material_description, 'RFQ Request'),
      category: pickFirst(item.category, raw.category, item.major_category, 'General'),
      status: pickFirst(item.status, raw.status, 'OPEN'),
      targetBudget: Number(pickFirst(item.target_budget, item.targetBudget, item.budget, raw.budget, 0)),
      quotesCount: getQuoteCount(item),
      createdAt: pickFirst(item.createdAt, item.created_at, raw.createdAt, raw.created_at),
    };
  }

  if (type === 'buyer_subscriptions' || type === 'total_buyers' || type === 'buyer_registration') {
    return {
      id: String(pickFirst(item.id, item.corporate_email, raw.id)),
      name: pickFirst(raw.contactPerson, item.contactPerson, raw.companyName, item.company_name, item.organizationName, raw.organizationName, 'Enterprise Buyer'),
      email: pickFirst(item.corporate_email, item.email, raw.corporateEmail, raw.email),
      organizationName: pickFirst(raw.companyName, item.company_name, item.organizationName, raw.organizationName, 'Procucev Buyer'),
      subscriptionPlan: pickFirst(item.subscriptionPlan, raw.subscriptionPlan, item.trialActive ? 'Trial Period' : 'Free_trial'),
      location: raw.city ? `${raw.city}, ${pickFirst(raw.state, 'India')}` : pickFirst(item.city, 'India'),
      createdAt: pickFirst(item.createdAt, item.created_at, raw.createdAt, raw.created_at),
    };
  }

  if (type === 'vendor_subscriptions' || type === 'total_vendors' || type === 'vendor_registration') {
    return {
      id: String(pickFirst(item.id, item.email, raw.id)),
      name: pickFirst(item.name, raw.name, raw.contactPerson, 'Enterprise Supplier'),
      email: pickFirst(item.email, raw.email),
      companyName: pickFirst(item.name, raw.name, 'Enterprise Supplier'),
      category: pickFirst(item.major_category, item.majorCategory, raw.majorCategory, 'Multi-Category'),
      subscriptionPlan: pickFirst(item.subscriptionPlan, raw.subscriptionPlan, 'premium'),
      location: pickFirst(item.location, raw.location, raw.city, 'India'),
      createdAt: pickFirst(item.createdAt, item.created_at, raw.createdAt, raw.created_at),
    };
  }

  // total_logins
  return {
    id: String(pickFirst(item.id)),
    userName: pickFirst(item.userName, item.user_name, 'Category Manager Staff'),
    email: pickFirst(item.email),
    role: 'Category Manager (Internal)',
    loginAt: pickFirst(item.loginAt, item.login_at, item.createdAt, item.created_at),
    logoutAt: pickFirst(item.logoutAt, item.logout_at),
    durationSeconds: Number(pickFirst(item.durationSeconds, item.duration_seconds, 0)),
    status: pickFirst(item.status, 'LOGGED_OUT'),
    deviceInfo: pickFirst(item.deviceInfo, item.device_info, 'Desktop (Chrome)'),
    ipAddress: pickFirst(item.ipAddress, item.ip_address, '106.51.72.10'),
  };
}

const VALID_RECORD_TYPES = Object.freeze([
  'total_rfqs',
  'open_rfqs',
  'rfqs_without_quotes',
  'buyer_subscriptions',
  'total_buyers',
  'buyer_registration',
  'vendor_subscriptions',
  'total_vendors',
  'vendor_registration',
  'total_logins',
]);

/**
 * GET /api/category-manager/dashboard/records
 */
async function getRecords(req, res) {
  try {
    const { type, startDate, endDate, preset, search } = req.query || {};
    const validation = validatePayload(VALIDATION_SCHEMAS.categoryManagerDashboardRecords, req.query || {});
    if (!validation.isValid) {
      const errMsg = Object.values(validation.errors).join('; ');
      return res.status(400).json({ success: false, error: errMsg });
    }

    if (!VALID_RECORD_TYPES.includes(type)) {
      return res.status(400).json({ success: false, error: `Invalid record type: ${type}` });
    }

    const { fromDate, toDate } = resolveDateBounds(preset, startDate, endDate);
    const hasFilter = Boolean(fromDate || toDate);

    let rawList = [];
    let exactTotal = null;

    if (pool.hasStorage()) {
      const dbRes = await loadDashboardRecordsFromDB({ type, fromDate, toDate, search });
      rawList = dbRes.rows;
      exactTotal = dbRes.exactTotal;
    } else {
      const { rfqs, buyers, vendors } = await loadCollections();
      const filteredRfqs = hasFilter ? rfqs.filter((r) => isWithinBounds(getItemDate(r), fromDate, toDate)) : rfqs;
      const filteredBuyers = hasFilter ? buyers.filter((b) => isWithinBounds(getItemDate(b), fromDate, toDate)) : buyers;
      const filteredVendors = hasFilter ? vendors.filter((v) => isWithinBounds(getItemDate(v), fromDate, toDate)) : vendors;

      if (type === 'total_rfqs') {
        rawList = filteredRfqs;
      } else if (type === 'open_rfqs') {
        rawList = filteredRfqs.filter(isRfqOpen);
      } else if (type === 'rfqs_without_quotes') {
        rawList = filteredRfqs.filter((r) => isRfqOpen(r) && getQuoteCount(r) === 0);
      } else if (type === 'buyer_subscriptions') {
        rawList = filteredBuyers.filter(isBuyerSubscribed);
      } else if (type === 'total_buyers' || type === 'buyer_registration') {
        rawList = filteredBuyers;
      } else if (type === 'vendor_subscriptions') {
        rawList = filteredVendors.filter(isVendorSubscribed);
      } else if (type === 'total_vendors' || type === 'vendor_registration') {
        rawList = filteredVendors;
      } else {
        rawList = await loadCmPortalLogins(fromDate, toDate);
      }
    }

    let records = rawList.map((item) => mapRecord(type, item));

    // Optional quick search filter across mapped records
    if (search && String(search).trim() !== '' && exactTotal === null) {
      const q = String(search).toLowerCase().trim();
      records = records.filter((r) => {
        return Object.values(r).some((v) => v !== null && v !== undefined && String(v).toLowerCase().includes(q));
      });
    }

    return res.json({
      success: true,
      type,
      total: exactTotal !== null ? exactTotal : records.length,
      records,
    });
  } catch (err) {
    return sendDashboardError(res, 'records', err, 'Failed to retrieve dashboard records');
  }
}

function foldCategoryText(value) {
  return String(value || '').trim().toLowerCase().replace(/[–—]/g, '-');
}

function computeDemandStatus(rfqCount) {
  if (rfqCount === 0) return 'No Activity';
  if (rfqCount >= 10) return 'High Demand';
  if (rfqCount >= 5) return 'Optimal';
  if (rfqCount >= 2) return 'Growing';
  return 'Emerging';
}

function computeGrowthPct(currentCount, priorCount) {
  if (priorCount === 0) return currentCount > 0 ? null : 0;
  return Math.round(((currentCount - priorCount) / priorCount) * 1000) / 10;
}

function buildCanonicalDivisionResolver(taxonomy) {
  const canonicalByFolded = new Map();
  for (const group of taxonomy) {
    const major = String(group.majorCategory || '').trim();
    if (!major) continue;
    canonicalByFolded.set(foldCategoryText(major), major);
  }
  for (const [alias, target] of Object.entries(MAJOR_CATEGORY_ALIASES || {})) {
    const resolvedTarget = canonicalByFolded.get(foldCategoryText(target)) || String(target || '').trim();
    if (resolvedTarget) {
      canonicalByFolded.set(foldCategoryText(alias), resolvedTarget);
    }
  }
  return (rawCategory) => {
    const folded = foldCategoryText(rawCategory);
    if (!folded) return null;
    if (canonicalByFolded.has(folded)) return canonicalByFolded.get(folded);
    for (const [key, canonical] of canonicalByFolded.entries()) {
      if (folded.includes(key) || key.includes(folded)) {
        return canonical;
      }
    }
    return null;
  };
}

/**
 * Loads division and sub-category vendor counts using the Vendor Directory snapshot/DB
 * aggregation first, falling back to in-memory storeService vendors in test/memory mode.
 */
async function loadVendorCategoryCounts(taxonomy, resolveDivision) {
  const divisionVendorCounts = new Map();
  const minorVendorCounts = new Map();
  for (const g of taxonomy) {
    divisionVendorCounts.set(g.majorCategory, 0);
  }

  let usedDbCounts = false;
  if (pool.hasStorage()) {
    try {
      let countsByKey = await vendorStatSnapshotQueries.getPublicVendorCategoryCounts({ activeOnly: true });
      if (!countsByKey) {
        const sqlPg = `SELECT lower(TRIM(major_category)) AS category_key, COUNT(*)::int AS cnt
          FROM vendors
          WHERE major_category IS NOT NULL AND TRIM(major_category) != ''
            AND (status IS NULL OR upper(status) != 'INACTIVE')
          GROUP BY 1`;
        const sqlD1 = `SELECT lower(TRIM(major_category)) AS category_key, CAST(COUNT(*) AS INTEGER) AS cnt
          FROM vendors
          WHERE major_category IS NOT NULL AND TRIM(major_category) != ''
            AND (status IS NULL OR upper(status) != 'INACTIVE')
          GROUP BY category_key`;
        const res = await pool.query(sqlPg, [], { d1: true, d1Text: sqlD1, useCache: true, tag: 'vendors', ttlMs: 30000 });
        countsByKey = {};
        for (const row of res?.rows || []) {
          if (row.category_key) countsByKey[String(row.category_key).trim().toLowerCase()] = Number(row.cnt || 0);
        }
      }

      for (const [rawKey, cnt] of Object.entries(countsByKey || {})) {
        const count = Number(cnt || 0);
        if (count <= 0) continue;
        const canonical = resolveDivision(rawKey);
        if (canonical) {
          usedDbCounts = true;
          divisionVendorCounts.set(canonical, (divisionVendorCounts.get(canonical) || 0) + count);
        }
      }

      try {
        const minorSqlPg = `SELECT lower(TRIM(category_name)) AS cat_key, COUNT(DISTINCT vendor_id)::int AS cnt
          FROM vendor_categories_indexed
          GROUP BY 1`;
        const minorSqlD1 = `SELECT lower(TRIM(category_name)) AS cat_key, CAST(COUNT(DISTINCT vendor_id) AS INTEGER) AS cnt
          FROM vendor_categories_indexed
          GROUP BY cat_key`;
        const minorRes = await pool.query(minorSqlPg, [], { d1: true, d1Text: minorSqlD1, useCache: true, tag: 'vendors', ttlMs: 30000 });
        for (const row of minorRes?.rows || []) {
          const key = foldCategoryText(row.cat_key);
          if (key) minorVendorCounts.set(key, Number(row.cnt || 0));
        }
      } catch {
        // vendor_categories_indexed may not exist in minimal test schemas
      }
    } catch (err) {
      logger.warn('Failed to load DB vendor category counts; falling back if in-memory available', { error: err }, LOG_CATEGORY);
    }
  }

  const memoryVendors = Array.isArray(storeService.vendors) ? storeService.vendors : [];
  if ((!pool.hasStorage() || !usedDbCounts) && memoryVendors.length > 0) {
    const activeVendors = memoryVendors.filter((v) => String(v?.status || '').toUpperCase() !== 'INACTIVE');
    for (const group of taxonomy) {
      const divCount = activeVendors.filter((v) =>
        typeof storeService.vendorCoversCategory === 'function'
          ? storeService.vendorCoversCategory(v, group.majorCategory)
          : foldCategoryText(v.majorCategory) === foldCategoryText(group.majorCategory)
      ).length;
      if (divCount > (divisionVendorCounts.get(group.majorCategory) || 0)) {
        divisionVendorCounts.set(group.majorCategory, divCount);
      }
      for (const minor of group.minorCategories || []) {
        const minorKey = foldCategoryText(minor);
        if (!minorVendorCounts.has(minorKey)) {
          const mCount = activeVendors.filter((v) =>
            typeof storeService.vendorCoversCategory === 'function'
              ? storeService.vendorCoversCategory(v, minor)
              : false
          ).length;
          minorVendorCounts.set(minorKey, mCount);
        }
      }
    }
  }

  return { divisionVendorCounts, minorVendorCounts };
}

/**
 * Computes Categories & Trends metrics, division/sub-category counts, Top 10 RFQ categories,
 * and drill-down RFQ/quote records from the database (or storeService in memory mode).
 */
async function loadCategorySummaryFromDB({ startDate, endDate } = {}) {
  const { fromDate, toDate } = resolveDateBounds('', startDate, endDate);

  let taxonomy = DEFAULT_CATEGORY_TAXONOMY;
  if (pool.hasStorage() && typeof buyerProfileQueries.findCategoryTaxonomy === 'function') {
    try {
      const dbTax = await buyerProfileQueries.findCategoryTaxonomy();
      if (Array.isArray(dbTax) && dbTax.length > 0) taxonomy = dbTax;
    } catch {
      taxonomy = DEFAULT_CATEGORY_TAXONOMY;
    }
  }

  const resolveDivision = buildCanonicalDivisionResolver(taxonomy);
  const { divisionVendorCounts, minorVendorCounts } = await loadVendorCategoryCounts(taxonomy, resolveDivision);

  let rfqs = [];
  let buyerAccounts = [];
  if (pool.hasStorage()) {
    const [rfqRes, buyerRes] = await executeQueries([
      () => pool.query('SELECT id, rfq_number, category, status, created_at, raw FROM rfqs ORDER BY created_at DESC LIMIT 1000', [], { d1: true, useCache: true, tag: 'rfqs', ttlMs: 15000 }),
      () => pool.query('SELECT id, corporate_email, raw FROM buyer_accounts LIMIT 500', [], { d1: true, useCache: true, tag: 'buyer_accounts', ttlMs: 30000 }),
    ]);
    rfqs = (rfqRes?.rows || []).map((row) => {
      const raw = parseSafeJson(row.raw);
      return {
        ...raw,
        id: row.id || raw.id,
        rfqNumber: row.rfq_number || raw.rfqNumber,
        category: row.category || raw.category,
        status: row.status || raw.status,
        createdAt: row.created_at || raw.createdAt,
      };
    });
    buyerAccounts = (buyerRes?.rows || []).map((row) => {
      const raw = parseSafeJson(row.raw);
      return {
        ...raw,
        id: row.id || raw.id,
        organizationName: raw.organizationName || '',
        corporateEmail: row.corporate_email || raw.corporateEmail,
      };
    });
  } else {
    rfqs = Array.isArray(storeService.rfqs) ? storeService.rfqs : [];
    buyerAccounts = Array.isArray(storeService.buyerAccounts) ? storeService.buyerAccounts : [];
  }

  const buyerNameById = new Map();
  const buyerNameByEmail = new Map();
  for (const b of buyerAccounts) {
    const org = String(b.organizationName || b.contactPerson || '').trim();
    if (!org) continue;
    if (b.id) buyerNameById.set(String(b.id).toLowerCase(), org);
    if (b.corporateEmail) buyerNameByEmail.set(String(b.corporateEmail).toLowerCase(), org);
  }
  const resolveBuyerName = (rfq) => {
    if (rfq.buyerAccountName && String(rfq.buyerAccountName).trim()) return String(rfq.buyerAccountName).trim();
    if (rfq.buyerAccountId && buyerNameById.has(String(rfq.buyerAccountId).toLowerCase())) {
      return buyerNameById.get(String(rfq.buyerAccountId).toLowerCase());
    }
    if (rfq.raisedByEmail && buyerNameByEmail.has(String(rfq.raisedByEmail).toLowerCase())) {
      return buyerNameByEmail.get(String(rfq.raisedByEmail).toLowerCase());
    }
    return '';
  };

  const hasDateBounds = Boolean(fromDate || toDate);
  const filteredRfqs = hasDateBounds
    ? rfqs.filter((r) => isWithinBounds(getItemDate(r), fromDate, toDate))
    : rfqs;

  const nowMs = Date.now();
  let currentWindowStart = nowMs - 30 * DAY_MS;
  let currentWindowEnd = nowMs;
  let priorWindowStart = nowMs - 60 * DAY_MS;
  let priorWindowEnd = nowMs - 30 * DAY_MS;
  if (fromDate || toDate) {
    const endMs = toDate ? toDate.getTime() : nowMs;
    const startMs = fromDate ? fromDate.getTime() : endMs - 30 * DAY_MS;
    const spanMs = Math.max(DAY_MS, endMs - startMs);
    currentWindowStart = startMs;
    currentWindowEnd = endMs;
    priorWindowStart = startMs - spanMs;
    priorWindowEnd = startMs - 1;
  }

  const isInRange = (item, startMs, endMs) => {
    const d = getItemDate(item);
    if (!d) return false;
    const t = d.getTime();
    return t >= startMs && t <= endMs;
  };

  const divCurrGrowthCount = new Map();
  const divPriorGrowthCount = new Map();
  let totalCurrGrowthCount = 0;
  let totalPriorGrowthCount = 0;

  for (const r of rfqs) {
    const div = resolveDivision(r.category || r.procurementCategory);
    if (isInRange(r, currentWindowStart, currentWindowEnd)) {
      totalCurrGrowthCount += 1;
      if (div) divCurrGrowthCount.set(div, (divCurrGrowthCount.get(div) || 0) + 1);
    } else if (isInRange(r, priorWindowStart, priorWindowEnd)) {
      totalPriorGrowthCount += 1;
      if (div) divPriorGrowthCount.set(div, (divPriorGrowthCount.get(div) || 0) + 1);
    }
  }

  const divStats = new Map();
  const minorStats = new Map();
  for (const group of taxonomy) {
    divStats.set(group.majorCategory, {
      rfqsCount: 0,
      quotesCount: 0,
      buyers: new Set(),
    });
    for (const minor of group.minorCategories || []) {
      const mKey = `${group.majorCategory}::${foldCategoryText(minor)}`;
      minorStats.set(mKey, {
        categoryName: minor,
        division: group.majorCategory,
        rfqsCount: 0,
        quotesCount: 0,
        buyers: new Set(),
        availableVendorsCount: minorVendorCounts.get(foldCategoryText(minor)) || 0,
      });
    }
  }

  const rfqRecords = [];
  const quoteRecords = [];
  let totalQuotes = 0;

  for (const r of filteredRfqs) {
    const div = resolveDivision(r.category || r.procurementCategory);
    const buyerName = resolveBuyerName(r);
    const qArr = Array.isArray(r.quotes) ? r.quotes : (Array.isArray(r.quoteComparison) ? r.quoteComparison : (Array.isArray(r.vendorQuotes) ? r.vendorQuotes : []));
    const qCount = qArr.length > 0 ? qArr.length : getQuoteCount(r);
    totalQuotes += qCount;

    if (div && divStats.has(div)) {
      const ds = divStats.get(div);
      ds.rfqsCount += 1;
      ds.quotesCount += qCount;
      if (buyerName) ds.buyers.add(buyerName);

      const seenMinors = new Set();
      if (Array.isArray(r.extractedEntities)) {
        for (const ent of r.extractedEntities) {
          if (ent?.minorCategory) seenMinors.add(foldCategoryText(ent.minorCategory));
        }
      }
      if (r.minorCategory) seenMinors.add(foldCategoryText(r.minorCategory));
      for (const mFolded of seenMinors) {
        const mKey = `${div}::${mFolded}`;
        const ms = minorStats.get(mKey);
        if (ms) {
          ms.rfqsCount += 1;
          ms.quotesCount += qCount;
          if (buyerName) ms.buyers.add(buyerName);
        }
      }
    }

    rfqRecords.push({
      id: r.id || r.rfqNumber,
      rfqNumber: r.rfqNumber || '',
      title: r.title || 'Untitled RFQ',
      category: r.category || div || '',
      division: div || r.category || '',
      buyerAccountName: buyerName,
      status: r.status || 'Open',
      quotesCount: qCount,
      createdAt: r.createdAt || '',
    });

    for (const q of qArr) {
      quoteRecords.push({
        rfqId: r.id || r.rfqNumber,
        rfqNumber: r.rfqNumber || '',
        category: r.category || div || '',
        division: div || r.category || '',
        vendorName: q.vendorName || r.bestQuoteVendor || '',
        vendorId: q.vendorId || '',
        unitPrice: q.unitPrice ?? r.lowestQuote ?? null,
        totalPrice: q.totalPrice ?? q.unitPrice ?? r.lowestQuote ?? null,
        leadTimeDays: q.leadTimeDays ?? null,
        complianceStatus: q.complianceStatus || '',
        createdAt: r.createdAt || '',
      });
    }
  }

  const divisions = taxonomy.map((group) => {
    const ds = divStats.get(group.majorCategory) || { rfqsCount: 0, quotesCount: 0, buyers: new Set() };
    const minorCategories = (group.minorCategories || []).map((minor) => {
      const ms = minorStats.get(`${group.majorCategory}::${foldCategoryText(minor)}`);
      return {
        name: minor,
        rfqsCount: ms ? ms.rfqsCount : 0,
        quotesCount: ms ? ms.quotesCount : 0,
        availableVendorsCount: ms ? ms.availableVendorsCount : 0,
      };
    });
    const currG = divCurrGrowthCount.get(group.majorCategory) || 0;
    const priorG = divPriorGrowthCount.get(group.majorCategory) || 0;
    return {
      division: group.majorCategory,
      categoriesCount: minorCategories.length,
      rfqsCount: ds.rfqsCount,
      quotesCount: ds.quotesCount,
      growthPercentage: computeGrowthPct(currG, priorG),
      demandStatus: computeDemandStatus(currG),
      activeBuyers: Array.from(ds.buyers),
      availableVendorsCount: divisionVendorCounts.get(group.majorCategory) || 0,
      minorCategories,
    };
  });

  const allCategories = Array.from(minorStats.values()).map((ms) => ({
    categoryName: ms.categoryName,
    division: ms.division,
    rfqsCount: ms.rfqsCount,
    quotesCount: ms.quotesCount,
    activeBuyersCount: ms.buyers.size,
    availableVendorsCount: ms.availableVendorsCount,
  }));

  const topCategories = [...allCategories]
    .sort((a, b) =>
      b.rfqsCount - a.rfqsCount ||
      b.quotesCount - a.quotesCount ||
      b.availableVendorsCount - a.availableVendorsCount ||
      a.categoryName.localeCompare(b.categoryName)
    )
    .slice(0, 10)
    .map((item, idx) => ({ rank: idx + 1, ...item }));

  const totalDivisions = divisions.length;
  const totalCategories = allCategories.length;
  const totalRfqs = filteredRfqs.length;
  const responseRate = totalRfqs > 0 ? Math.round((totalQuotes / totalRfqs) * 1000) / 10 : 0;
  const topRfq = topCategories[0] || null;

  return {
    kpi: {
      totalDivisions,
      totalCategories,
      topRfqCategory: topRfq
        ? {
            name: topRfq.categoryName,
            division: topRfq.division,
            rfqsCount: topRfq.rfqsCount,
            quotesCount: topRfq.quotesCount,
          }
        : null,
      totalRfqs,
      rfqsGrowth: computeGrowthPct(totalCurrGrowthCount, totalPriorGrowthCount),
      totalQuotes,
      responseRate,
    },
    divisions,
    allCategories,
    topCategories,
    rfqRecords,
    quoteRecords,
  };
}

/**
 * GET /api/category-manager/category-summary
 */
async function getCategorySummary(req, res) {
  try {
    const { startDate = '', endDate = '' } = req.query || {};
    const data = await loadCategorySummaryFromDB({ startDate, endDate });
    return res.json({ success: true, ...data });
  } catch (err) {
    return sendDashboardError(res, 'category-summary', err, 'Failed to load category summary metrics');
  }
}

module.exports = {
  resolveDateBounds,
  isWithinBounds,
  isRfqOpen,
  getQuoteCount,
  isBuyerSubscribed,
  isVendorSubscribed,
  getItemDate,
  loadCollections,
  loadDashboardMetricsFromDB,
  loadDashboardRecordsFromDB,
  loadCategorySummaryFromDB,
  getMetrics,
  getRecords,
  getCategorySummary,
};
