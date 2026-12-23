// ─────────────────────────────────────────────────────────────────────────────
// Automatic vendor call rules (OBD voice reminders)
//
// Which vendors get an automatic reminder call, when, with which recorded
// message, and whether a missed call is retried, all come from one setting:
// OBD_CALL_RULES (a JSON array). Changing that setting changes the behaviour
// without a code change or deploy. When it is not set, DEFAULT_RULES apply.
//
// A broken OBD_CALL_RULES never falls back to the defaults: automatic calls
// stop and the problem is logged, so a typo can never call vendors at random.
// ─────────────────────────────────────────────────────────────────────────────

const VENDOR_TYPES = Object.freeze(['buyer_uploaded', 'auto_matched_network', 'cm_assigned', 'cm_created']);

// Every condition means "the vendor has not submitted a quotation yet".
// not_downloaded / downloaded_no_quote further split on whether the vendor
// has downloaded (unlocked) the RFQ.
//
// rfq_raised is a separate, earlier call: it tells the vendor a new RFQ has
// been raised for them (delayMinutes counted from when the vendor was added to
// the RFQ). It runs alongside the reminder rules, so a vendor can get both the
// "RFQ raised" call and, later, the "quotation not submitted" reminder.
const CONDITIONS = Object.freeze(['quote_pending', 'not_downloaded', 'downloaded_no_quote', 'rfq_raised']);
const RAISED_CONDITION = 'rfq_raised';

// Call stages. Each stage is its own call job per vendor and RFQ.
const STAGE_REMINDER = 'reminder';
const STAGE_RAISED = 'raised';
// Job ID channel suffix of the "RFQ raised" call ("chaser-<rfq>-<vendor>-call-raised").
const RAISED_JOB_CHANNEL = 'call-raised';

// RFQs in these states never get a reminder call.
const STOPPED_RFQ_STATUSES = new Set(['closed', 'expired', 'po generated', 'cancelled', 'awarded', 'deleted']);

// Call results after which a retry is allowed. "answered" and an unknown
// result never trigger a second call. "ringing" is how ICS reports a call that
// rang out unanswered; it is listed for results stored before it was mapped
// to no_answer.
const RETRYABLE_CALL_STATUSES = new Set(['no_answer', 'busy', 'failed', 'ringing']);

const MAX_RETRIES_LIMIT = 3;
const DEFAULT_CALL_HOURS = '09:00-21:00';

const DEFAULT_RULES = Object.freeze([
  { name: 'client_vendor_no_quote', vendorTypes: ['buyer_uploaded'], when: 'quote_pending', delayMinutes: 360, retryAfterMinutes: 30, maxRetries: 1, promptId: '', enabled: true },
  { name: 'procucev_vendor_not_downloaded', vendorTypes: ['auto_matched_network'], when: 'not_downloaded', delayMinutes: 360, retryAfterMinutes: 30, maxRetries: 1, promptId: '', enabled: true },
  { name: 'procucev_vendor_downloaded_no_quote', vendorTypes: ['auto_matched_network'], when: 'downloaded_no_quote', delayMinutes: 360, retryAfterMinutes: 30, maxRetries: 1, promptId: '', enabled: true },
  { name: 'cm_invited_vendor_no_quote', vendorTypes: ['cm_assigned', 'cm_created'], when: 'quote_pending', delayMinutes: 60, retryAfterMinutes: 30, maxRetries: 1, promptId: '', enabled: true },
]);

function readEnv(key) {
  const val = process.env[key];
  if (val !== undefined && val !== '') return val;
  if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[key]) {
    return globalThis.__CF_ENV__[key];
  }
  return '';
}

function toVendorTypes(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(',').map((v) => v.trim()).filter(Boolean);
  return [];
}

function isNonNegativeNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/**
 * Checks and normalises one rule. Returns { rule } or { error }.
 * Accepts `vendorType` (string, comma separated) or `vendorTypes` (array).
 */
function normalizeRule(raw, index) {
  const label = `rule ${index + 1}${raw && raw.name ? ` (${raw.name})` : ''}`;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: `${label} must be an object` };

  const name = String(raw.name || '').trim();
  if (!name) return { error: `${label} needs a "name"` };

  const vendorTypes = toVendorTypes(raw.vendorTypes !== undefined ? raw.vendorTypes : raw.vendorType);
  if (vendorTypes.length === 0) return { error: `${label} needs "vendorType" (one of ${VENDOR_TYPES.join(', ')})` };
  const unknownType = vendorTypes.find((t) => !VENDOR_TYPES.includes(t));
  if (unknownType) return { error: `${label} has unknown vendorType "${unknownType}" (use ${VENDOR_TYPES.join(', ')})` };

  const when = String(raw.when || '').trim();
  if (!CONDITIONS.includes(when)) return { error: `${label} has unknown "when" value "${when}" (use ${CONDITIONS.join(', ')})` };

  if (!isNonNegativeNumber(raw.delayMinutes)) return { error: `${label} needs "delayMinutes" as a number of minutes (0 or more)` };

  const maxRetries = raw.maxRetries === undefined ? 0 : raw.maxRetries;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > MAX_RETRIES_LIMIT) {
    return { error: `${label} needs "maxRetries" as a whole number from 0 to ${MAX_RETRIES_LIMIT}` };
  }
  const retryAfterMinutes = raw.retryAfterMinutes === undefined ? 30 : raw.retryAfterMinutes;
  if (maxRetries > 0 && (!isNonNegativeNumber(retryAfterMinutes) || retryAfterMinutes < 1)) {
    return { error: `${label} needs "retryAfterMinutes" of at least 1 when maxRetries is above 0` };
  }

  const promptId = raw.promptId === undefined || raw.promptId === null ? '' : String(raw.promptId).trim();
  if (promptId && !/^\d+$/.test(promptId)) return { error: `${label} has "promptId" "${promptId}"; it must be the numeric voice file ID from ICS, or empty` };

  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') return { error: `${label} has "enabled" that is not true or false` };

  return {
    rule: {
      name,
      vendorTypes,
      when,
      delayMinutes: raw.delayMinutes,
      retryAfterMinutes,
      maxRetries,
      promptId,
      enabled: raw.enabled !== false,
    },
  };
}

/**
 * Parses an OBD_CALL_RULES value. Empty → DEFAULT_RULES.
 * @param {string} rawValue
 * @returns {{ rules: object[], error: string|null, source: 'default'|'setting' }}
 */
function parseRules(rawValue) {
  const text = String(rawValue || '').trim();
  if (!text) return { rules: DEFAULT_RULES.map((r) => ({ ...r, vendorTypes: [...r.vendorTypes] })), error: null, source: 'default' };

  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    return { rules: [], error: `OBD_CALL_RULES is not valid JSON: ${err.message}`, source: 'setting' };
  }
  if (!Array.isArray(parsed)) return { rules: [], error: 'OBD_CALL_RULES must be a JSON array of rules', source: 'setting' };

  const rules = [];
  const names = new Set();
  for (let i = 0; i < parsed.length; i += 1) {
    const { rule, error } = normalizeRule(parsed[i], i);
    if (error) return { rules: [], error: `OBD_CALL_RULES ${error}`, source: 'setting' };
    if (names.has(rule.name)) return { rules: [], error: `OBD_CALL_RULES has two rules named "${rule.name}"`, source: 'setting' };
    names.add(rule.name);
    rules.push(rule);
  }
  return { rules, error: null, source: 'setting' };
}

let _cache = { raw: null, result: null };

/** The current rules, re-read whenever OBD_CALL_RULES changes. */
function getRules() {
  const raw = readEnv('OBD_CALL_RULES');
  if (_cache.result && _cache.raw === raw) return _cache.result;
  _cache = { raw, result: parseRules(raw) };
  return _cache.result;
}

function clearRulesCache() {
  _cache = { raw: null, result: null };
}

function parseClock(text) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(text).trim());
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 24 || minutes > 59 || (hours === 24 && minutes !== 0)) return null;
  return hours * 60 + minutes;
}

/**
 * Parses OBD_CALL_HOURS ("09:00-21:00", Indian time). "any" or "always"
 * allows calls at any hour. Empty → DEFAULT_CALL_HOURS.
 * @returns {{ window: {start:number,end:number}|null, error: string|null }}
 */
function parseCallHours(rawValue) {
  const text = String(rawValue || '').trim().toLowerCase() || DEFAULT_CALL_HOURS;
  if (text === 'any' || text === 'always') return { window: null, error: null };
  const parts = text.split('-');
  const start = parts.length === 2 ? parseClock(parts[0]) : null;
  const end = parts.length === 2 ? parseClock(parts[1]) : null;
  if (start === null || end === null || start >= end) {
    return { window: null, error: `OBD_CALL_HOURS "${rawValue}" must look like 09:00-21:00 (start before end), or "any"` };
  }
  return { window: { start, end }, error: null };
}

function getCallHours() {
  return parseCallHours(readEnv('OBD_CALL_HOURS'));
}

function getTimezoneOffsetMinutes() {
  const parsed = Number.parseInt(readEnv('OBD_TIMEZONE_OFFSET_MINUTES'), 10);
  return Number.isFinite(parsed) ? parsed : 330;
}

/**
 * The earliest time at or after `date` that falls inside the call window.
 * @param {Date} date
 * @param {{start:number,end:number}|null} window minutes after local midnight
 * @param {number} offsetMinutes local time offset from UTC
 * @returns {Date}
 */
function nextAllowedCallTime(date, window, offsetMinutes = getTimezoneOffsetMinutes()) {
  if (!window) return date;
  const local = new Date(date.getTime() + offsetMinutes * 60000);
  const minuteOfDay = local.getUTCHours() * 60 + local.getUTCMinutes();
  if (minuteOfDay >= window.start && minuteOfDay < window.end) return date;
  const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const dayOffset = minuteOfDay < window.start ? 0 : 1;
  const nextLocalStart = localMidnight + dayOffset * 86400000 + window.start * 60000;
  return new Date(nextLocalStart - offsetMinutes * 60000);
}

// Daily limit per vendor phone, across all RFQs: the first automatic call,
// then one more only if that call was not picked up; other calls wait for the
// next day. Set with
// OBD_MAX_CALLS_PER_VENDOR_PER_DAY (default 2, at least 1).
const DEFAULT_MAX_CALLS_PER_VENDOR_PER_DAY = 2;
// A call whose result has not come back yet blocks the next call to the same
// phone: the next one waits this long, and is dropped once the earlier call is
// older than RESULT_WAIT_LIMIT_MINUTES without a result.
const RESULT_WAIT_MINUTES = 30;
const RESULT_WAIT_LIMIT_MINUTES = 120;
// Stored states of a call whose final result has not come back yet
// ("initiated" is what ICS reports while the call is still going on).
const PENDING_CALL_STATUSES = new Set(['queued', 'sent', 'initiated']);

function getMaxCallsPerVendorPerDay() {
  const parsed = Number.parseInt(readEnv('OBD_MAX_CALLS_PER_VENDOR_PER_DAY'), 10);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.min(parsed, 10) : DEFAULT_MAX_CALLS_PER_VENDOR_PER_DAY;
}

/** Start of the local (IST by default) calendar day that `date` falls in. */
function startOfCallDay(date, offsetMinutes = getTimezoneOffsetMinutes()) {
  const local = new Date(date.getTime() + offsetMinutes * 60000);
  const localMidnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  return new Date(localMidnight - offsetMinutes * 60000);
}

/**
 * Whether one more automatic call may go to a vendor's phone today, given the
 * calls already placed to that phone since the start of the day (any RFQ).
 * One call per day; a second only when the previous call was not picked up.
 * A call that may not go today is moved to the start of the next day, where
 * the rules are checked again (a vendor who has quoted by then is not called).
 *
 * @param {{ status?: string, created_at?: string }[]} callsToday
 * @param {object} [options] { now: Date, maxPerDay: number }
 * @returns {{ action: 'call' } | { action: 'defer', reason: string, fireAt: Date }}
 */
function decideDailyVendorCall(callsToday, { now = new Date(), maxPerDay = getMaxCallsPerVendorPerDay() } = {}) {
  const tomorrow = (reason) => ({ action: 'defer', reason, fireAt: new Date(startOfCallDay(now).getTime() + 86400000) });
  const calls = (Array.isArray(callsToday) ? callsToday : [])
    .filter(Boolean)
    .slice()
    .sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
  if (calls.length === 0) return { action: 'call' };
  const statuses = calls.map((c) => String(c.status || '').toLowerCase());
  if (statuses.includes('answered')) return tomorrow('vendor_answered_today');
  if (calls.length >= maxPerDay) return tomorrow('vendor_daily_call_limit');
  const latest = statuses[0];
  if (PENDING_CALL_STATUSES.has(latest)) {
    const placedAt = Date.parse(calls[0].created_at || '');
    if (Number.isFinite(placedAt) && now.getTime() - placedAt < RESULT_WAIT_LIMIT_MINUTES * 60000) {
      return { action: 'defer', reason: 'waiting_for_previous_call_result', fireAt: new Date(now.getTime() + RESULT_WAIT_MINUTES * 60000) };
    }
    return tomorrow('previous_call_result_unknown');
  }
  if (RETRYABLE_CALL_STATUSES.has(latest)) return { action: 'call' };
  return tomorrow(`previous_call_${latest || 'unknown'}`);
}

function _matchVendor(entry, vendor) {
  if (!entry || !vendor) return false;
  const ids = [vendor.id, vendor.vendorId].filter(Boolean).map(String);
  if (ids.length && [entry.id, entry.vendorId].filter(Boolean).map(String).some((id) => ids.includes(id))) return true;
  const email = String(vendor.email || '').trim().toLowerCase();
  if (email && String(entry.email || '').trim().toLowerCase() === email) return true;
  const phone = String(vendor.phone || '').replace(/\D/g, '').slice(-10);
  const entryPhone = String(entry.phone || entry.mobile || '').replace(/\D/g, '').slice(-10);
  return Boolean(phone && phone.length === 10 && entryPhone === phone);
}

/**
 * The vendor merged with what the RFQ records about it (invite origin, CM
 * flags, bid status). The chaser queue only stores contact details.
 */
function mergeVendorWithRfq(rfq, vendor) {
  const lists = [
    Array.isArray(rfq?.assignedVendors) ? rfq.assignedVendors : [],
    Array.isArray(rfq?.followUpData?.vendors) ? rfq.followUpData.vendors : [],
  ];
  const merged = {};
  lists.forEach((list) => {
    const entry = list.find((item) => _matchVendor(item, vendor));
    if (entry) Object.assign(merged, entry);
  });
  Object.entries(vendor || {}).forEach(([key, value]) => {
    if (value !== null && value !== undefined && value !== '') merged[key] = value;
  });
  return merged;
}

/**
 * Which kind of vendor this is for the call rules:
 * cm_created / cm_assigned (category manager), buyer_uploaded (the client's own
 * vendor) or auto_matched_network (Procucev network vendor).
 */
function classifyVendor(rfq, vendor) {
  const v = mergeVendorWithRfq(rfq, vendor);
  const origin = String(v.inviteOrigin || '').trim();
  if (VENDOR_TYPES.includes(origin)) return origin;
  if (v.isCmCreated === true || v.createdByCategoryManager === true
    || String(v.createdByRole || '').toLowerCase() === 'category_manager') return 'cm_created';
  if (v.isCmAssigned === true || v.assignedByCm === true) return 'cm_assigned';
  const mailerService = require('./mailerService');
  if (typeof mailerService.isBuyerUploadedVendor === 'function' && mailerService.isBuyerUploadedVendor(v, {}, rfq || {})) {
    return 'buyer_uploaded';
  }
  return 'auto_matched_network';
}

/** True when the vendor has a quotation on the RFQ. */
function hasVendorQuoted(rfq, vendor) {
  const v = mergeVendorWithRfq(rfq, vendor);
  if (v.bidStatus === 'Submitted' || v.bidStatus === 'Quote Submitted' || v.overallStatus === 'Responded') return true;
  const quotes = Array.isArray(rfq?.quotes) ? rfq.quotes : [];
  const ids = [vendor?.id, vendor?.vendorId, v.id, v.vendorId]
    .filter(Boolean)
    .map((id) => String(id).trim().toLowerCase());
  const emails = [vendor?.email, vendor?.corporateEmail, v.email, v.corporateEmail]
    .filter(Boolean)
    .map((email) => String(email).trim().toLowerCase());
  return quotes.some((q) => q && (
    (q.vendorId && ids.includes(String(q.vendorId).trim().toLowerCase()))
    || (q.vendorEmail && emails.includes(String(q.vendorEmail).trim().toLowerCase()))
  ));
}

function isRfqStopped(rfq) {
  if (!rfq) return true;
  if (rfq.isDeleted || rfq.deletedAt) return true;
  return STOPPED_RFQ_STATUSES.has(String(rfq.status || '').trim().toLowerCase());
}

/** The stage a rule belongs to: 'raised' for rfq_raised rules, 'reminder' for the rest. */
function ruleStage(rule) {
  return rule && rule.when === RAISED_CONDITION ? STAGE_RAISED : STAGE_REMINDER;
}

function _conditionMatches(when, downloaded) {
  if (when === 'quote_pending' || when === RAISED_CONDITION) return true;
  if (when === 'not_downloaded') return !downloaded;
  if (when === 'downloaded_no_quote') return Boolean(downloaded);
  return false;
}

/** The first enabled rule of this stage for this vendor type and download state, or null. */
function findRule(rules, vendorType, downloaded, stage = STAGE_REMINDER) {
  return (rules || []).find((r) => r.enabled
    && ruleStage(r) === stage
    && r.vendorTypes.includes(vendorType)
    && _conditionMatches(r.when, downloaded)) || null;
}

/**
 * Minutes to wait before the first call of this stage for a vendor of this
 * type: the shortest delay among its enabled rules of that stage.
 * null → no rule of that stage calls this type.
 */
function firstCallDelayMinutes(rules, vendorType, stage = STAGE_REMINDER) {
  const delays = (rules || [])
    .filter((r) => r.enabled && ruleStage(r) === stage && r.vendorTypes.includes(vendorType))
    .map((r) => r.delayMinutes);
  return delays.length ? Math.min(...delays) : null;
}

/**
 * Decides what a due call job should do.
 * @param {object} input
 * @param {object[]} input.rules
 * @param {object} input.rfq
 * @param {string} input.vendorType
 * @param {boolean} input.quoted
 * @param {boolean} input.downloaded
 * @param {number} input.retryNumber 0 for the first call
 * @param {string|null} [input.lastCallStatus] result of the previous call (retries only)
 * @param {Date|null} [input.scheduledFrom] when the vendor was added (first call only)
 * @param {{start:number,end:number}|null} [input.callWindow]
 * @param {Date} [input.now]
 * @param {string} [input.stage] 'reminder' (default) or 'raised'
 * @returns {{ action: 'call'|'skip'|'defer', reason?: string, rule?: object, fireAt?: Date }}
 */
function decideCall(input) {
  const now = input.now || new Date();
  if (isRfqStopped(input.rfq)) return { action: 'skip', reason: 'rfq_closed' };
  if (input.quoted) return { action: 'skip', reason: 'quote_submitted' };

  const rule = findRule(input.rules, input.vendorType, input.downloaded, input.stage || STAGE_REMINDER);
  if (!rule) return { action: 'skip', reason: 'no_matching_rule' };

  const retryNumber = Number(input.retryNumber) || 0;
  if (retryNumber > 0) {
    if (retryNumber > rule.maxRetries) return { action: 'skip', reason: 'retries_used', rule };
    if (!RETRYABLE_CALL_STATUSES.has(String(input.lastCallStatus || '').toLowerCase())) {
      return { action: 'skip', reason: input.lastCallStatus ? `previous_call_${String(input.lastCallStatus).toLowerCase()}` : 'previous_call_result_unknown', rule };
    }
  } else if (input.scheduledFrom instanceof Date && !Number.isNaN(input.scheduledFrom.getTime())) {
    const due = new Date(input.scheduledFrom.getTime() + rule.delayMinutes * 60000);
    if (due.getTime() > now.getTime() + 1000) return { action: 'defer', reason: 'rule_delay', rule, fireAt: nextAllowedCallTime(due, input.callWindow || null) };
  }

  const allowed = nextAllowedCallTime(now, input.callWindow || null);
  if (allowed.getTime() > now.getTime()) return { action: 'defer', reason: 'outside_call_hours', rule, fireAt: allowed };
  return { action: 'call', rule };
}

/** Retry number encoded in a call job ID ("…-call-retry1" → 1). */
function retryNumberFromJobId(jobId) {
  const match = /-retry(\d+)$/.exec(String(jobId || ''));
  return match ? Number(match[1]) : 0;
}

const RAISED_JOB_ID_PATTERN = new RegExp(`-${RAISED_JOB_CHANNEL}(-retry\\d+)?$`);

/** Call stage encoded in a call job ID ("…-call-raised" or "…-call-raised-retry1" → 'raised'). */
function callStageFromJobId(jobId) {
  return RAISED_JOB_ID_PATTERN.test(String(jobId || '')) ? STAGE_RAISED : STAGE_REMINDER;
}

/**
 * Voice file for a call placed outside the scheduler (the manual "Call" button
 * or a batch chaser): the promptId of the reminder rule that fits the vendor's
 * type and download state now. '' when no enabled rule with a voice file fits.
 */
function voiceForVendor(rules, vendorType, downloaded) {
  const rule = findRule(rules, vendorType, downloaded, STAGE_REMINDER);
  return rule && rule.promptId ? rule.promptId : '';
}

/** True when an enabled rule for this vendor type depends on whether the RFQ was downloaded. */
function needsDownloadState(rules, vendorType) {
  return (rules || []).some((r) => r.enabled
    && r.vendorTypes.includes(vendorType)
    && (r.when === 'not_downloaded' || r.when === 'downloaded_no_quote'));
}

/** Job ID for the next retry of a call job. */
function nextRetryJobId(jobId) {
  const base = String(jobId || '').replace(/-retry\d+$/, '');
  return `${base}-retry${retryNumberFromJobId(jobId) + 1}`;
}

const DAILY_AGGREGATED_VOICE_FILES = Object.freeze([
  { count: 1, fileId: '326460', fileName: '1_One_RFQ_raised.wav' },
  { count: 2, fileId: '326461', fileName: '2_Two_RFQs_raised.wav' },
  { count: 3, fileId: '326462', fileName: '3_Three_RFQs_raised.wav' },
  { count: 4, fileId: '326463', fileName: '4_Four_RFQs_raised.wav' },
  { count: 5, fileId: '326464', fileName: '5_Five_RFQs_raised.wav' },
  { count: 6, fileId: '326465', fileName: '6_Six_RFQs_raised.wav' },
  { count: 7, fileId: '326466', fileName: '7_Seven_RFQs_raised.wav' },
  { count: 8, fileId: '326469', fileName: '8_Eight_RFQs_raised.wav' },
  { count: 9, fileId: '326470', fileName: '9_Nine_RFQs_raised.wav' },
  { count: 10, fileId: '326471', fileName: '10_Ten_RFQs_raised.wav' },
]);

const DAILY_AGGREGATED_VOICE_FILE_11_PLUS = Object.freeze({
  count: 11,
  fileId: '326472',
  fileName: '11_Ten_plus_RFQs_raised.wav',
});

/**
 * Resolves the exact approved voice file ID and `.wav` filename for a vendor's
 * daily aggregated RFQ count (1..10 and 11+).
 * @param {number} rfqCount
 * @returns {{ count: number, fileId: string, fileName: string } | null}
 */
function resolveAggregatedRfqVoiceFile(rfqCount) {
  const n = Math.floor(Number(rfqCount) || 0);
  if (n <= 0) return null;
  if (n >= 11) return { ...DAILY_AGGREGATED_VOICE_FILE_11_PLUS };
  return { ...DAILY_AGGREGATED_VOICE_FILES[n - 1] };
}

/**
 * Returns the YYYY-MM-DD day key in the configured OBD timezone (IST by default).
 * @param {Date|string|number} [date]
 * @param {number} [offsetMinutes]
 * @returns {string}
 */
function formatIstDayKey(date = new Date(), offsetMinutes = getTimezoneOffsetMinutes()) {
  const base = date instanceof Date ? date : new Date(date);
  const valid = Number.isNaN(base.getTime()) ? new Date() : base;
  const shifted = new Date(valid.getTime() + offsetMinutes * 60000);
  const pad = (v) => String(v).padStart(2, '0');
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}-${pad(shifted.getUTCDate())}`;
}

module.exports = {
  VENDOR_TYPES,
  CONDITIONS,
  RAISED_CONDITION,
  STAGE_REMINDER,
  STAGE_RAISED,
  RAISED_JOB_CHANNEL,
  DEFAULT_RULES,
  DEFAULT_CALL_HOURS,
  RETRYABLE_CALL_STATUSES,
  DAILY_AGGREGATED_VOICE_FILES,
  DAILY_AGGREGATED_VOICE_FILE_11_PLUS,
  parseRules,
  getRules,
  clearRulesCache,
  parseCallHours,
  getCallHours,
  nextAllowedCallTime,
  DEFAULT_MAX_CALLS_PER_VENDOR_PER_DAY,
  getMaxCallsPerVendorPerDay,
  startOfCallDay,
  formatIstDayKey,
  resolveAggregatedRfqVoiceFile,
  decideDailyVendorCall,
  mergeVendorWithRfq,
  classifyVendor,
  hasVendorQuoted,
  isRfqStopped,
  ruleStage,
  findRule,
  firstCallDelayMinutes,
  needsDownloadState,
  voiceForVendor,
  callStageFromJobId,
  decideCall,
  retryNumberFromJobId,
  nextRetryJobId,
};
