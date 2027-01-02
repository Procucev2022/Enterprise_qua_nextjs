'use strict';

const pool = require('../db/pool');
const mailerService = require('./mailerService');
const eventOutboxService = require('./eventOutboxService');
const { logger } = require('./loggerService');
const {
  EVENT_OUTBOX_TYPES,
  PORTAL_DAILY_RFQ_SUMMARY_CONFIG,
} = require('../config/constants');

const LOG_CATEGORY = 'PORTAL_DAILY_RFQ_SUMMARY';
const EXCLUDED_SOURCES = new Set(PORTAL_DAILY_RFQ_SUMMARY_CONFIG.EXCLUDED_SOURCES);
const SENT_KEYS_IN_MEMORY = new Set();

function formatIstDateStr(date, timeZone = PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date)) {
    parts[p.type] = p.value;
  }
  return `${parts.year}-${parts.month}-${parts.day}`;
}

function getPreviousIstDateStr(referenceTime, timeZone = PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE) {
  const todayIst = formatIstDateStr(referenceTime, timeZone);
  const [y, m, d] = todayIst.split('-').map(Number);
  const prevUtc = new Date(Date.UTC(y, m - 1, d - 1));
  return prevUtc.toISOString().slice(0, 10);
}

const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function formatUtcSpaceTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

/**
 * Converts an IST calendar date (YYYY-MM-DD) into exact UTC ISO bounds
 * covering 00:00:00.000+05:30 through 23:59:59.999+05:30.
 */
function getIstDayUtcBounds(dateStr) {
  if (typeof dateStr !== 'string' || !ISO_DATE_PATTERN.test(dateStr)) {
    throw new Error(`Invalid IST calendar date: ${String(dateStr)}. Expected YYYY-MM-DD.`);
  }
  const start = new Date(`${dateStr}T00:00:00.000+05:30`);
  const end = new Date(`${dateStr}T23:59:59.999+05:30`);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime())) {
    throw new Error(`Invalid IST calendar date value: ${dateStr}.`);
  }
  const displayDate = new Intl.DateTimeFormat('en-IN', {
    timeZone: PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(start);

  return {
    dateStr,
    displayDate,
    startIso: start.toISOString(),
    endIso: end.toISOString(),
    d1SpaceStart: formatUtcSpaceTimestamp(start),
  };
}

function formatIstTime(isoValue) {
  if (!isoValue) return '—';
  const parsed = new Date(isoValue);
  if (Number.isNaN(parsed.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE,
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(parsed);
}

function formatDeliveryDateIst(value) {
  const str = typeof value === 'string' ? value.trim() : '';
  if (!str) return 'Not specified';
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(str) ? new Date(`${str}T00:00:00.000+05:30`) : new Date(str);
  if (Number.isNaN(parsed.getTime())) return str;
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(parsed);
}

function isPortalCreatedRfq(rfq) {
  if (!rfq || typeof rfq !== 'object') return false;
  return !EXCLUDED_SOURCES.has(String(rfq.source || '').trim().toLowerCase());
}

function resolveBuyerKey(rfq) {
  return String(rfq.buyerAccountId || '').trim() || String(rfq.buyerEmail || rfq.raisedByEmail || rfq.sourceEmail || '').trim().toLowerCase();
}

function resolveDeliveryLocation(rfq) {
  const direct = String(rfq.deliveryLocation || '').trim();
  if (direct) return direct;
  const parts = [rfq.deliveryCity, rfq.deliveryState, rfq.deliveryPincode].filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : 'Not specified';
}

function toSummaryRow(rfq) {
  const items = Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : (rfq.items || []);
  return {
    id: rfq.id,
    rfqNumber: rfq.rfqNumber || rfq.id,
    title: String(rfq.title || '').trim() || 'Untitled RFQ',
    deliveryLocation: resolveDeliveryLocation(rfq),
    deliveryDateIst: formatDeliveryDateIst(rfq.targetDeliveryDate),
    itemCount: items.length,
    createdTimeIst: formatIstTime(rfq.createdAt),
    createdAt: rfq.createdAt,
  };
}

function isValidIdentifier(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  return lower !== 'null' && lower !== 'undefined';
}

function groupPortalRfqsByBuyer(rfqs) {
  const groups = new Map();
  let skippedInvalidIdentity = 0;
  for (const rfq of rfqs) {
    if (!isPortalCreatedRfq(rfq)) continue;
    const buyerKey = resolveBuyerKey(rfq);
    const buyerEmail = String(rfq.buyerEmail || rfq.raisedByEmail || rfq.sourceEmail || '').trim().toLowerCase();
    if (!isValidIdentifier(buyerKey) || !isValidIdentifier(buyerEmail)) {
      skippedInvalidIdentity += 1;
      continue;
    }
    if (!groups.has(buyerKey)) {
      groups.set(buyerKey, {
        buyerKey,
        buyerEmail,
        buyerName: String(rfq.raisedByName || rfq.buyerAccountName || rfq.buyerName || '').trim() || null,
        rfqs: [],
      });
    }
    groups.get(buyerKey).rfqs.push(rfq);
  }
  if (skippedInvalidIdentity > 0) {
    logger.warn('Skipped portal RFQs missing valid buyerKey or buyerEmail during daily summary grouping', {
      skippedCount: skippedInvalidIdentity,
    }, LOG_CATEGORY);
  }
  return Array.from(groups.values());
}

function buildIdempotencyKey(buyerKey, reportDate) {
  return `${PORTAL_DAILY_RFQ_SUMMARY_CONFIG.IDEMPOTENCY_PREFIX}:${buyerKey}:${reportDate}`;
}

function parseUtcTimestampMs(value) {
  if (!value) return NaN;
  const str = String(value).trim();
  if (!str) return NaN;
  // SQLite DEFAULT CURRENT_TIMESTAMP stores "YYYY-MM-DD HH:MM:SS" in UTC without "T"/"Z".
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(str)
    ? `${str.replace(' ', 'T')}Z`
    : str;
  return new Date(normalized).getTime();
}

function parseRawRow(row) {
  let raw = row.raw;
  if (typeof raw === 'string') {
    try {
      raw = JSON.parse(raw);
    } catch {
      raw = {};
    }
  }
  const obj = raw && typeof raw === 'object' ? raw : {};
  return {
    ...obj,
    id: row.id || obj.id,
    rfqNumber: row.rfq_number || obj.rfqNumber || row.id,
    createdAt: row.created_at || obj.createdAt,
  };
}

/**
 * Fetches portal-created RFQs within the IST day's UTC bounds using the
 * indexed `created_at` column (`idx_rfqs_created_at`) on both D1 and PostgreSQL.
 *
 * D1's DEFAULT CURRENT_TIMESTAMP stores "YYYY-MM-DD HH:MM:SS" (space < 'T' in ASCII),
 * while tests/legacy rows may store ISO "YYYY-MM-DDTHH:MM:SS.sssZ". Bounding D1 with
 * `[d1SpaceStart, endIso]` keeps the index scan tight while capturing both formats,
 * then JS filters to exact UTC millisecond bounds.
 */
async function getPortalRfqsForIstDay(dateStr) {
  const { startIso, endIso, d1SpaceStart } = getIstDayUtcBounds(dateStr);
  const startMs = new Date(startIso).getTime();
  const endMs = new Date(endIso).getTime();
  const excludedList = PORTAL_DAILY_RFQ_SUMMARY_CONFIG.EXCLUDED_SOURCES.map((s) => `'${s}'`).join(', ');
  const pgSql = `
    SELECT id, rfq_number, created_at, raw
    FROM rfqs
    WHERE created_at >= $1 AND created_at <= $2
      AND COALESCE(LOWER(TRIM(raw->>'source')), '') NOT IN (${excludedList})
    ORDER BY created_at ASC
  `;
  const d1Sql = `
    SELECT id, rfq_number, created_at, raw
    FROM rfqs
    WHERE created_at >= ? AND created_at <= ?
      AND COALESCE(LOWER(TRIM(json_extract(raw, '$.source'))), '') NOT IN (${excludedList})
    ORDER BY created_at ASC
  `;
  const result = await pool.query(pgSql, [startIso, endIso], {
    d1: true,
    d1Text: d1Sql,
    d1Params: [d1SpaceStart, endIso],
  });
  return result.rows
    .map(parseRawRow)
    .filter((rfq) => {
      if (!isPortalCreatedRfq(rfq)) return false;
      const ts = parseUtcTimestampMs(rfq.createdAt);
      return Number.isFinite(ts) && ts >= startMs && ts <= endMs;
    });
}

/**
 * Dispatches one consolidated daily summary email per buyer who created > 5
 * portal RFQs on the target IST calendar day (default: previous complete IST day).
 */
async function runScheduledPortalDailyRfqSummary(scheduledTime, options = {}) {
  const reportDate = options.reportDate || getPreviousIstDateStr(scheduledTime, PORTAL_DAILY_RFQ_SUMMARY_CONFIG.TIMEZONE);
  const { startIso, endIso, displayDate } = getIstDayUtcBounds(reportDate);
  const minExclusive = PORTAL_DAILY_RFQ_SUMMARY_CONFIG.MIN_RFQ_COUNT_EXCLUSIVE;

  const rfqs = Array.isArray(options.rfqs)
    ? options.rfqs.filter((rfq) => {
        if (!isPortalCreatedRfq(rfq)) return false;
        const ts = parseUtcTimestampMs(rfq.createdAt);
        return Number.isFinite(ts) && ts >= new Date(startIso).getTime() && ts <= new Date(endIso).getTime();
      })
    : await getPortalRfqsForIstDay(reportDate);

  const buyerGroups = groupPortalRfqsByBuyer(rfqs);
  const outcomes = [];

  for (const group of buyerGroups) {
    if (group.rfqs.length <= minExclusive) {
      outcomes.push({ buyerKey: group.buyerKey, status: 'skipped', reason: 'below_threshold', count: group.rfqs.length });
      continue;
    }

    const idempotencyKey = buildIdempotencyKey(group.buyerKey, reportDate);
    const summaryRows = [...group.rfqs]
      .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime())
      .map(toSummaryRow);

    try {
      if (pool.hasStorage() && !options.directSend) {
        const queued = await eventOutboxService.enqueueEventOutbox(
          EVENT_OUTBOX_TYPES.PORTAL_DAILY_RFQ_SUMMARY_EMAIL,
          idempotencyKey,
          {
            buyerKey: group.buyerKey,
            to: group.buyerEmail,
            buyerName: group.buyerName,
            reportDate,
            displayDate,
            rfqs: summaryRows,
          }
        );
        logger.info('Portal daily RFQ summary durably queued', {
          reportDate,
          buyerKey: group.buyerKey,
          rfqCount: summaryRows.length,
          outboxId: queued?.id || null,
        }, LOG_CATEGORY);
        outcomes.push({ buyerKey: group.buyerKey, status: 'queued', count: summaryRows.length, idempotencyKey });
        continue;
      }

      if (SENT_KEYS_IN_MEMORY.has(idempotencyKey)) {
        outcomes.push({ buyerKey: group.buyerKey, status: 'skipped', reason: 'duplicate', count: summaryRows.length, idempotencyKey });
        continue;
      }

      const delivery = await mailerService.sendPortalDailyRfqSummaryEmail({
        to: group.buyerEmail,
        buyerName: group.buyerName,
        reportDate,
        displayDate,
        rfqs: summaryRows,
      });

      if (delivery?.sent) {
        SENT_KEYS_IN_MEMORY.add(idempotencyKey);
        logger.info('Portal daily RFQ summary sent', {
          reportDate,
          buyerKey: group.buyerKey,
          rfqCount: summaryRows.length,
        }, LOG_CATEGORY);
        outcomes.push({ buyerKey: group.buyerKey, status: 'sent', count: summaryRows.length, idempotencyKey });
      } else {
        logger.warn('Portal daily RFQ summary was not accepted by mail provider', {
          reportDate,
          buyerKey: group.buyerKey,
          rfqCount: summaryRows.length,
        }, LOG_CATEGORY);
        outcomes.push({ buyerKey: group.buyerKey, status: 'failed', reason: 'not_accepted', count: summaryRows.length, idempotencyKey });
      }
    } catch (error) {
      logger.error('Portal daily RFQ summary failed for buyer', {
        error,
        reportDate,
        buyerKey: group.buyerKey,
        rfqCount: summaryRows.length,
      }, LOG_CATEGORY);
      outcomes.push({ buyerKey: group.buyerKey, status: 'failed', error: error.message, count: summaryRows.length, idempotencyKey });
    }
  }

  return { reportDate, displayDate, outcomes };
}

function resetInMemorySentKeys() {
  SENT_KEYS_IN_MEMORY.clear();
}

module.exports = {
  formatIstDateStr,
  getPreviousIstDateStr,
  getIstDayUtcBounds,
  isPortalCreatedRfq,
  groupPortalRfqsByBuyer,
  buildIdempotencyKey,
  getPortalRfqsForIstDay,
  runScheduledPortalDailyRfqSummary,
  resetInMemorySentKeys,
};
