const { logger } = require('./loggerService');

// ─────────────────────────────────────────────────────────────────────────────
// OBD (Outbound Dialer) Voice Calling Service
// Provider: ICS — ivrsms.com / cloudobd.in (telecom voice gateway)
// Spec: "OBD API Documentation" (login, campaign/compose/outdial, checkBalance)
// ─────────────────────────────────────────────────────────────────────────────

function getEnv(key, fallback = '') {
  const val = process.env[key];
  if (val) return val;
  if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[key]) {
    return globalThis.__CF_ENV__[key];
  }
  return fallback;
}

function getIntEnv(key, fallback) {
  const raw = getEnv(key, '');
  if (raw === '') return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// Account-specific values (webhook ID, prompt ID, caller numbers) have no
// defaults: a value copied from someone else's account would place calls with
// the wrong recording or post results to the wrong webhook.
const OBD_CONFIG = {
  get BASE_URL() { return getEnv('OBD_API_BASE_URL', 'https://obdapi2.ivrsms.com'); },
  // The spec serves checkBalance from a different host than the campaign APIs.
  get BALANCE_BASE_URL() { return getEnv('OBD_BALANCE_API_BASE_URL', 'https://api.cloudobd.in'); },
  get USERNAME() { return getEnv('OBD_USERNAME', ''); },
  get PASSWORD() { return getEnv('OBD_PASSWORD', ''); },
  get USER_ID() { return getEnv('OBD_USER_ID', ''); },
  get WEBHOOK_ID() { return getEnv('OBD_WEBHOOK_ID', ''); },
  get DEFAULT_PROMPT_ID() { return getEnv('OBD_DEFAULT_PROMPT_ID', ''); },
  get DEFAULT_LANGUAGE() { return getEnv('OBD_DEFAULT_LANGUAGE', 'en-IN'); },
  get DEFAULT_GENDER() { return getEnv('OBD_DEFAULT_GENDER', 'FEMALE'); },
  // `location` is a JSON string such as {"locationList":[{"locationId":1,"locationName":"ahmedabad"}]}.
  // The spec makes `clis` mandatory whenever a location is sent.
  get LOCATION() { return getEnv('OBD_LOCATION', ''); },
  get CLIS() { return getEnv('OBD_CLIS', ''); },
  get RETRIES() { return Math.max(0, getIntEnv('OBD_RETRIES', 0)); },
  get RETRY_INTERVAL() { return Math.max(0, getIntEnv('OBD_RETRY_INTERVAL', 0)); },
  // ICS reads scheduleTime as Indian time. Workers run in UTC, so the offset is explicit.
  get TIMEZONE_OFFSET_MINUTES() { return getIntEnv('OBD_TIMEZONE_OFFSET_MINUTES', 330); },
  // Opt-in: ICS has not documented the checkBalance response, and the account has
  // separate TTS and voice balances, so reading the wrong one would block every call.
  get BALANCE_CHECK_ENABLED() { return getEnv('OBD_BALANCE_CHECK', 'false').toLowerCase() === 'true'; },
  get MIN_BALANCE() { return Number(getEnv('OBD_MIN_BALANCE', '0')) || 0; },
  // Opt-in: automatic 6-hour reminders call every vendor with a pending call job,
  // which costs money and reaches real people, so an environment must turn it on.
  get AUTO_REMINDER_CALLS_ENABLED() { return getEnv('OBD_AUTO_REMINDER_CALLS', 'false').toLowerCase() === 'true'; },
};

const TOKEN_MAX_AGE_MS = 12 * 60 * 60 * 1000;
const TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const BALANCE_CACHE_MS = 5 * 60 * 1000;
const THROTTLE_WINDOW_MS = 30000;

let _cachedToken = null;
let _tokenExpiresAt = 0;
let _loginUserId = '';
let _cachedBalance = null;
let _balanceCheckedAt = 0;

// Throttle cache: phone number -> last dispatch timestamp (30-second cooldown)
const _recentDispatches = new Map();

// Campaign links kept in memory only when no database is configured (local dev
// and unit tests). With a database, obd_call_campaigns is the record.
const _memoryCampaigns = new Map();

/**
 * Why the gateway cannot be used yet, or null when it can.
 * @returns {string|null}
 */
function getConfigProblem() {
  if (!OBD_CONFIG.USERNAME || !OBD_CONFIG.PASSWORD) return 'OBD_USERNAME and OBD_PASSWORD are not set';
  // No default voice file is required: each call uses the voice file of its
  // OBD_CALL_RULES rule. OBD_DEFAULT_PROMPT_ID is only an optional fallback.
  // ICS rejects an empty location ("Parameter Incorrect : location"). An empty
  // `clis` is accepted: ICS assigns the caller number itself.
  if (!OBD_CONFIG.LOCATION) return 'OBD_LOCATION is not set';
  return null;
}

function isConfigured() {
  return getConfigProblem() === null;
}

function clearTokenCache() {
  _cachedToken = null;
  _tokenExpiresAt = 0;
  _loginUserId = '';
  _cachedBalance = null;
  _balanceCheckedAt = 0;
  _recentDispatches.clear();
  _memoryCampaigns.clear();
}

/** Drops only the login token, so the next request logs in again. */
function invalidateToken() {
  _cachedToken = null;
  _tokenExpiresAt = 0;
}

/** The account user ID: from configuration, else the one the login returned. */
function getUserId() {
  return String(OBD_CONFIG.USER_ID || _loginUserId || '');
}

/**
 * Format a moment as 'YYYY-MM-DD HH:MM:SS' in the gateway's time zone (IST by
 * default), whatever time zone the server itself runs in.
 * @param {Date} [date]
 * @param {number} [offsetMinutes]
 * @returns {string}
 */
function formatScheduleTime(date, offsetMinutes = OBD_CONFIG.TIMEZONE_OFFSET_MINUTES) {
  const base = date || new Date();
  const d = new Date(base.getTime() + offsetMinutes * 60000);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}

/**
 * Reads the `exp` claim of a JWT, in milliseconds, or null when absent.
 * @param {string} token
 * @returns {number|null}
 */
function readTokenExpiry(token) {
  try {
    const payload = String(token).split('.')[1];
    if (!payload) return null;
    const json = JSON.parse(Buffer.from(payload.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
    return Number.isFinite(json?.exp) ? json.exp * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * Log in to the OBD API for a Bearer token. The token is reused until shortly
 * before its own expiry (never longer than 12 hours).
 * @returns {Promise<string>}
 */
async function getAuthToken() {
  const now = Date.now();
  if (_cachedToken && now < _tokenExpiresAt) {
    return _cachedToken;
  }

  if (!OBD_CONFIG.USERNAME || !OBD_CONFIG.PASSWORD) {
    throw new Error('OBD credentials not configured (OBD_USERNAME, OBD_PASSWORD)');
  }

  const res = await fetch(`${OBD_CONFIG.BASE_URL}/api/obd/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      username: OBD_CONFIG.USERNAME,
      password: OBD_CONFIG.PASSWORD,
    }),
    signal: AbortSignal.timeout(10000),
  });

  if (!res.ok) {
    const errorBody = await res.text().catch(() => '');
    throw new Error(`OBD login failed with HTTP ${res.status}: ${errorBody}`);
  }

  const data = await res.json();
  if (!data || !data.token) {
    throw new Error('OBD login response missing auth token');
  }

  const maxExpiry = now + TOKEN_MAX_AGE_MS;
  const jwtExpiry = readTokenExpiry(data.token);
  _cachedToken = data.token;
  _tokenExpiresAt = jwtExpiry ? Math.min(jwtExpiry - TOKEN_EXPIRY_MARGIN_MS, maxExpiry) : maxExpiry;
  if (data.userid || data.userId) _loginUserId = String(data.userid || data.userId);
  return _cachedToken;
}

/**
 * Calls the gateway with a Bearer token. If the gateway rejects the token
 * (401/403), it logs in once more and repeats the request.
 */
async function _authorizedFetch(url, buildInit) {
  let token = await getAuthToken();
  let res = await fetch(url, buildInit(token));
  if (res.status === 401 || res.status === 403) {
    logger.warn(`[OBD_SERVICE] Gateway rejected the login token (HTTP ${res.status}); logging in again`, {}, 'OBD_SERVICE');
    invalidateToken();
    token = await getAuthToken();
    res = await fetch(url, buildInit(token));
  }
  return res;
}

function _parseBalance(data) {
  if (typeof data === 'number') return Number.isFinite(data) ? data : null;
  if (!data || typeof data !== 'object') return null;
  const candidates = [
    data.balance, data.availableBalance, data.available_balance, data.credit, data.credits,
    data.data?.balance, data.data?.availableBalance, data.data?.credits,
  ];
  for (const candidate of candidates) {
    const n = Number(candidate);
    if (candidate !== undefined && candidate !== null && candidate !== '' && Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * GET /api/obd/checkBalance/{userId}. The spec gives no response example, so
 * the balance is read from the usual field names; `balance` is null when none
 * is present. Results are cached for five minutes.
 * @param {{ force?: boolean }} [options]
 * @returns {Promise<{ ok: boolean, balance: number|null, error?: string }>}
 */
async function checkBalance({ force = false } = {}) {
  if (!force && _cachedBalance && Date.now() - _balanceCheckedAt < BALANCE_CACHE_MS) {
    return _cachedBalance;
  }
  try {
    await getAuthToken();
    const userId = getUserId();
    if (!userId) return { ok: false, balance: null, error: 'OBD user ID is unknown (set OBD_USER_ID)' };
    const res = await _authorizedFetch(
      `${OBD_CONFIG.BALANCE_BASE_URL}/api/obd/checkBalance/${encodeURIComponent(userId)}`,
      (token) => ({
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(10000),
      })
    );
    if (!res.ok) {
      return { ok: false, balance: null, error: `Balance check failed with HTTP ${res.status}` };
    }
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = Number(text); }
    const result = { ok: true, balance: _parseBalance(data) };
    _cachedBalance = result;
    _balanceCheckedAt = Date.now();
    return result;
  } catch (error) {
    return { ok: false, balance: null, error: error.message };
  }
}

function cleanPhoneNumber(phone) {
  return String(phone || '').replace(/\D/g, '').slice(-10);
}

/**
 * Dispatch an automated voice call to a vendor for an RFQ reminder.
 * Action 2 (inline contact list); template 0/1 for recorded prompts, 7/8 for TTS.
 *
 * @param {object} params
 * @param {string} params.phone - Vendor mobile number (10 digits)
 * @param {string} [params.vendorName] - Vendor name
 * @param {string} [params.rfqNumber] - RFQ Number
 * @param {string} [params.promptId] - Pre-approved voice prompt ID
 * @param {string} [params.dtmf] - DTMF expected input (e.g., '1' for Template 8)
 * @param {string} [params.language] - Language ('en-IN' or 'hi-IN')
 * @param {string} [params.gender] - Voice gender ('FEMALE' or 'MALE')
 * @returns {Promise<{ success: boolean, status: string, campaignId?: string, error?: string, message?: string }>}
 */
async function sendRfqVoiceReminder(params = {}) {
  if (process.env.NODE_ENV === 'test' && !process.env.OBD_TEST_LIVE) {
    return { success: true, status: 'sent', campaignId: 'obd-test-camp-id' };
  }

  const configProblem = getConfigProblem();
  if (configProblem) {
    return {
      success: false,
      status: 'not_configured',
      error: `OBD gateway is not configured: ${configProblem}`,
    };
  }

  const cleanPhone = cleanPhoneNumber(params.phone);
  if (cleanPhone.length !== 10) {
    return {
      success: false,
      status: 'skipped',
      error: 'Invalid 10-digit Indian phone number',
    };
  }

  const lastSent = _recentDispatches.get(cleanPhone) || 0;
  if (Date.now() - lastSent < THROTTLE_WINDOW_MS) {
    return {
      success: false,
      status: 'throttled',
      error: 'Voice call to this number was initiated within the last 30 seconds',
    };
  }

  try {
    await getAuthToken();
    const userId = getUserId();
    if (!userId) {
      return { success: false, status: 'not_configured', error: 'OBD user ID is unknown (set OBD_USER_ID)' };
    }

    if (OBD_CONFIG.BALANCE_CHECK_ENABLED) {
      const balance = await checkBalance();
      if (balance.ok && balance.balance !== null && balance.balance <= OBD_CONFIG.MIN_BALANCE) {
        logger.warn(`[OBD_SERVICE] Call not placed: account balance ${balance.balance} is at or below ${OBD_CONFIG.MIN_BALANCE}`, {}, 'OBD_SERVICE');
        return {
          success: false,
          status: 'insufficient_balance',
          error: `OBD account balance (${balance.balance}) is too low to place calls`,
        };
      }
      if (!balance.ok) {
        logger.warn(`[OBD_SERVICE] Balance check unavailable, placing the call anyway: ${balance.error}`, {}, 'OBD_SERVICE');
      }
    }

    const safeVendor = String(params.vendorName || 'Partner').replace(/[^a-zA-Z0-9 ]/g, '').slice(0, 30);
    const safeRfq = String(params.rfqNumber || 'RFQ').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30);
    const promptId = String(params.promptId || OBD_CONFIG.DEFAULT_PROMPT_ID || '').trim();
    if (!promptId) {
      return {
        success: false,
        status: 'skipped',
        error: 'No voice file for this call: set "promptId" on the matching rule in OBD_CALL_RULES',
      };
    }
    const isDtmf = Boolean(params.dtmf);
    const useTts = Boolean(params.useTts || (getEnv('OBD_USE_TTS') === 'true'));
    const templateId = useTts ? (isDtmf ? '8' : '7') : (isDtmf ? '1' : '0');
    const language = params.language || OBD_CONFIG.DEFAULT_LANGUAGE;
    const gender = String(params.gender || OBD_CONFIG.DEFAULT_GENDER).toUpperCase();
    const webhookId = OBD_CONFIG.WEBHOOK_ID;

    const contactList = useTts
      ? `mobile_number,tts_1,tts_2\n${cleanPhone},${safeVendor},${safeRfq}`
      : `mobile_number\n${cleanPhone}`;

    const ttsRows = useTts
      ? JSON.stringify({
          ttsList: [
            { ttsType: 'prompt', value: promptId, variableType: '' },
            { ttsType: 'variable', value: '1', variableType: 'text' },
            { ttsType: 'variable', value: '2', variableType: 'text' },
          ],
        })
      : '[]';

    const campaignPayload = {
      action: 2,
      userId,
      campaignName: `RFQ_${safeRfq}_${Date.now()}`.slice(0, 40),
      // ICS's own working example sends templateId, welcomePId and retries as numbers.
      templateId: Number(templateId),
      contactList,
      baseName: `Base_${safeRfq}`.slice(0, 30),
      dtmf: isDtmf ? String(params.dtmf) : '',
      baseId: '',
      welcomePId: isDtmf && useTts ? '' : Number(promptId),
      menuPId: isDtmf ? promptId : '',
      noInputPId: '',
      wrongInputPId: '',
      thanksPId: '',
      scheduleTime: formatScheduleTime(),
      smsSuccessApi: '',
      smsFailApi: '',
      smsDtmfApi: '',
      callDurationSMS: 0,
      retries: OBD_CONFIG.RETRIES,
      retryInterval: OBD_CONFIG.RETRY_INTERVAL,
      agentRows: '',
      menuWaitTime: isDtmf ? '5' : '',
      rePrompt: isDtmf ? '1' : '',
      location: OBD_CONFIG.LOCATION,
      clis: OBD_CONFIG.CLIS,
      webhook: Boolean(webhookId),
      webhookId: webhookId ? String(webhookId) : '',
      ttsRows,
      gender: useTts ? gender : '',
      language: useTts ? language : '',
      noAgentId: '',
      callPatchSuccessMessage: '',
      callPatchFailMessage: '',
      repeatMenu: '',
    };

    const res = await _authorizedFetch(`${OBD_CONFIG.BASE_URL}/api/obd/campaign/compose/outdial`, (token) => {
      const formData = new FormData();
      formData.append('campaign', JSON.stringify(campaignPayload));
      return {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: formData,
        signal: AbortSignal.timeout(15000),
      };
    });

    const data = await res.json().catch(() => null);

    if (res.ok && data && data.campaignId) {
      _recentDispatches.set(cleanPhone, Date.now());
      logger.info(
        `[OBD_SERVICE] Voice call queued for ${cleanPhone} (RFQ: ${safeRfq}, Campaign: ${data.campaignId})`,
        { rfqNumber: safeRfq, campaignId: data.campaignId, phone: cleanPhone },
        'OBD_SERVICE'
      );
      return {
        success: true,
        status: 'sent',
        campaignId: String(data.campaignId),
        message: data.message || 'Campaign Created Successfully',
      };
    }

    const errorMsg = (data && data.message) || `HTTP ${res.status}`;
    logger.warn(`[OBD_SERVICE] Outdial rejected: ${errorMsg}`, { rfqNumber: safeRfq, phone: cleanPhone }, 'OBD_SERVICE');
    return {
      success: false,
      status: 'failed',
      error: errorMsg,
    };
  } catch (error) {
    logger.error(`[OBD_SERVICE] Outdial failed for ${cleanPhone}: ${error.message}`, error, 'OBD_SERVICE');
    return {
      success: false,
      status: 'failed',
      error: error.message,
    };
  }
}

/**
 * Maps the gateway's call status wording to one of: answered, no_answer, busy,
 * failed, completed — or the lower-cased original when it is not recognised.
 */
function normalizeCallStatus(rawStatus, duration) {
  const status = String(rawStatus || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  if (['answered', 'answer', 'connected', 'success', 'successful'].includes(status)) return 'answered';
  // ICS reports a call that rang out without being picked up as answer_status "RINGING"
  // (seen on campaign 1392368, duration 0), so "ringing" means not answered.
  if (['no_answer', 'noanswer', 'not_answered', 'unanswered', 'no_response', 'ringing', 'ring', 'cancel', 'cancelled'].includes(status)) return 'no_answer';
  if (['busy', 'user_busy'].includes(status)) return 'busy';
  if (['failed', 'failure', 'congestion', 'rejected', 'not_reachable', 'unreachable'].includes(status)) return 'failed';
  if (!status || status === 'completed') return Number(duration) > 0 ? 'answered' : 'completed';
  return status.slice(0, 32);
}

const PLACED_CALL_STATUSES = new Set(['sent', 'queued', 'answered', 'no_answer', 'busy', 'failed', 'completed']);

/**
 * Call totals derived from each vendor's recorded call, so they stay right
 * however often they are recomputed.
 * @param {object[]} vendors
 */
function summarizeCallStats(vendors) {
  const list = Array.isArray(vendors) ? vendors : [];
  const placed = list.filter((v) => v?.call && (
    v.call.campaignId || v.call.messageId || PLACED_CALL_STATUSES.has(v.call.status)
  ));
  const connected = placed.filter((v) => v.call.status === 'answered');
  const durations = connected.map((v) => Number(v.call.duration)).filter((n) => Number.isFinite(n) && n > 0);
  return {
    total: placed.length,
    connected: connected.length,
    avgDuration: durations.length ? Math.round(durations.reduce((a, b) => a + b, 0) / durations.length) : null,
  };
}

function _ensureFollowUp(rfq) {
  if (!rfq.followUpData) rfq.followUpData = { vendors: [] };
  if (!Array.isArray(rfq.followUpData.vendors)) rfq.followUpData.vendors = [];
  return rfq.followUpData;
}

function _findFollowUpVendor(followUp, { vendorId, vendorName, campaignId, phone }) {
  const vendors = followUp.vendors;
  if (vendorId) {
    const byId = vendors.find((v) => v && (v.vendorId === vendorId || v.id === vendorId));
    if (byId) return byId;
  }
  if (campaignId) {
    const byCampaign = vendors.find((v) => v?.call && (
      String(v.call.campaignId || '') === String(campaignId) || String(v.call.messageId || '') === String(campaignId)
    ));
    if (byCampaign) return byCampaign;
  }
  if (vendorName) {
    const name = String(vendorName).trim().toLowerCase();
    const byName = vendors.find((v) => v && String(v.vendorName || v.name || '').trim().toLowerCase() === name);
    if (byName) return byName;
  }
  const cleanPhone = cleanPhoneNumber(phone);
  if (cleanPhone) {
    return vendors.find((v) => v && cleanPhoneNumber(v.phone || v.mobile || v.mobileNumber) === cleanPhone) || null;
  }
  return null;
}

/**
 * Writes one call attempt onto the RFQ's follow-up record for that vendor.
 * @returns {object} the vendor follow-up record
 */
function recordCallAttempt(rfq, vendor, callResult) {
  const followUp = _ensureFollowUp(rfq);
  let record = _findFollowUpVendor(followUp, { vendorId: vendor.id || vendor.vendorId, vendorName: vendor.name || vendor.vendorName });
  if (!record) {
    record = {
      id: vendor.id || vendor.vendorId,
      vendorId: vendor.id || vendor.vendorId,
      name: vendor.name || vendor.vendorName,
      vendorName: vendor.name || vendor.vendorName,
    };
    followUp.vendors.push(record);
  }
  const now = new Date().toISOString();
  record.call = {
    status: callResult.success ? 'queued' : (callResult.status || 'failed'),
    campaignId: callResult.campaignId || null,
    messageId: callResult.campaignId || null,
    lastAttempt: now,
    attempts: ((record.call && record.call.attempts) || 0) + 1,
    ...(callResult.success ? {} : { error: callResult.error || null }),
  };
  if (callResult.success) record.lastInteraction = now;
  followUp.callStats = summarizeCallStats(followUp.vendors);
  return record;
}

/**
 * Update RFQ follow-up telemetry with a call result from the gateway.
 * @param {object} rfq - The RFQ object
 * @param {object} outcome - { campaignId, vendorId, phone, status, duration, dtmf }
 * @returns {object|null} the vendor record that was updated
 */
function recordCallOutcome(rfq, outcome = {}) {
  if (!rfq) return null;
  const followUp = _ensureFollowUp(rfq);
  const vendorRecord = _findFollowUpVendor(followUp, outcome);
  if (!vendorRecord) return null;

  const now = new Date().toISOString();
  const status = normalizeCallStatus(outcome.status, outcome.duration);
  const duration = Number(outcome.duration);
  vendorRecord.call = {
    ...(vendorRecord.call || {}),
    status,
    campaignId: outcome.campaignId ? String(outcome.campaignId) : (vendorRecord.call?.campaignId || null),
    duration: Number.isFinite(duration) && duration > 0 ? duration : undefined,
    dtmf: outcome.dtmf ? String(outcome.dtmf) : undefined,
    completedAt: now,
    answeredAt: status === 'answered' ? now : undefined,
  };
  vendorRecord.lastInteraction = now;
  followUp.callStats = summarizeCallStats(followUp.vendors);
  return vendorRecord;
}

/**
 * Places a reminder call to one vendor of an RFQ and stores which RFQ and
 * vendor the campaign belongs to, so the gateway's result can be matched.
 * The phone number always comes from the vendor record, never from a caller.
 *
 * @param {object} args
 * @param {object} args.rfq
 * @param {object} args.vendor - vendor record (assigned vendor / vendor master)
 * @param {string} args.source - 'manual' | 'batch' | 'scheduler'
 * @param {string} [args.dtmf]
 * @returns {Promise<object>} sendRfqVoiceReminder result plus `tracked`
 */
/**
 * Voice file for a call that does not name one (manual "Call" button, batch
 * chaser): the reminder rule in OBD_CALL_RULES that fits this vendor now.
 * '' when the rules are broken or no rule with a voice file fits.
 */
async function _voiceForVendor(rfq, vendor) {
  const obdCallRules = require('./obdCallRules');
  const { rules, error } = obdCallRules.getRules();
  if (error) return '';
  const vendorType = obdCallRules.classifyVendor(rfq, vendor);
  let downloaded = false;
  const vendorId = vendor && (vendor.id || vendor.vendorId);
  if (vendorId && obdCallRules.needsDownloadState(rules, vendorType)) {
    const domainQueries = require('../db/domainQueries');
    downloaded = await domainQueries.hasVendorUnlockedRfqInDB(vendorId, [rfq.id, rfq.rfqNumber]).catch(() => false);
  }
  return obdCallRules.voiceForVendor(rules, vendorType, downloaded);
}

async function dispatchVendorCall({ rfq, vendor, source, dtmf, promptId } = {}) {
  const phone = cleanPhoneNumber(vendor?.phone || vendor?.mobile || vendor?.mobileNumber);
  if (!phone) {
    return { success: false, status: 'skipped', error: 'No phone number on record for this vendor', tracked: false };
  }
  // The scheduler always passes its rule's file (possibly ''); other callers pass none.
  const voice = promptId !== undefined ? promptId : await _voiceForVendor(rfq, vendor);
  const result = await sendRfqVoiceReminder({
    phone,
    vendorName: vendor.name || vendor.vendorName,
    rfqNumber: rfq.rfqNumber,
    rfqTitle: rfq.title,
    dtmf,
    ...(voice ? { promptId: voice } : {}),
  });
  if (!result.success || !result.campaignId) return { ...result, tracked: false };

  const record = {
    campaignId: result.campaignId,
    rfqId: rfq.id || rfq.rfqNumber,
    rfqNumber: rfq.rfqNumber,
    vendorId: vendor.id || vendor.vendorId || null,
    vendorName: vendor.name || vendor.vendorName || null,
    phone,
    buyerAccountId: rfq.buyerAccountId || null,
    source: source || 'manual',
  };
  let tracked = false;
  try {
    const obdCallQueries = require('../db/obdCallQueries');
    tracked = await obdCallQueries.insertCallCampaign(record);
    if (!tracked) {
      _memoryCampaigns.set(String(result.campaignId), {
        campaign_id: record.campaignId,
        rfq_id: record.rfqId,
        rfq_number: record.rfqNumber,
        vendor_id: record.vendorId,
        vendor_name: record.vendorName,
        phone,
        status: 'queued',
        created_at: new Date().toISOString(),
      });
      tracked = true;
    }
  } catch (err) {
    logger.error(
      `[OBD_SERVICE] Call placed but its campaign could not be stored; its result will not be matched (campaign ${result.campaignId})`,
      err,
      'OBD_SERVICE'
    );
  }
  return { ...result, tracked };
}

/**
 * Finds the stored campaign a gateway callback refers to. With only a phone
 * number, it matches when exactly one call to that number in the last two
 * days is still waiting for a result; otherwise it returns null.
 * @returns {Promise<{ campaign: object|null, reason?: string }>}
 */
async function findCallCampaign({ campaignId, phone }) {
  const obdCallQueries = require('../db/obdCallQueries');
  if (campaignId) {
    const row = await obdCallQueries.getCallCampaign(campaignId) || _memoryCampaigns.get(String(campaignId)) || null;
    return row ? { campaign: row } : { campaign: null, reason: 'unknown_campaign' };
  }
  const cleanPhone = cleanPhoneNumber(phone);
  if (!cleanPhone) return { campaign: null, reason: 'no_identifier' };
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  let rows = await obdCallQueries.getOpenCallCampaignsForPhone(cleanPhone, since);
  if (rows.length === 0) {
    rows = Array.from(_memoryCampaigns.values())
      .filter((row) => row.phone === cleanPhone && row.status === 'queued' && row.created_at >= since);
  }
  if (rows.length === 1) return { campaign: rows[0] };
  return { campaign: null, reason: rows.length === 0 ? 'unknown_phone' : 'ambiguous_phone' };
}

/**
 * Result of the newest call placed to one vendor on one RFQ ("queued" until
 * the gateway reports back), or null when no call is on record.
 */
async function getLatestCallStatus(rfqNumber, vendorId) {
  if (!rfqNumber || !vendorId) return null;
  const obdCallQueries = require('../db/obdCallQueries');
  const row = await obdCallQueries.getLatestCallCampaignForVendor(rfqNumber, vendorId);
  if (row) return row.status || null;
  const memoryRows = Array.from(_memoryCampaigns.values())
    .filter((r) => String(r.rfq_number) === String(rfqNumber) && String(r.vendor_id) === String(vendorId))
    .sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)));
  return memoryRows[0] ? memoryRows[0].status || null : null;
}

/** Marks a stored campaign complete with its result. */
async function completeCallCampaign(campaignId, outcome) {
  const memoryRow = _memoryCampaigns.get(String(campaignId));
  if (memoryRow) {
    Object.assign(memoryRow, { status: outcome.status, duration: outcome.duration, dtmf: outcome.dtmf });
    return true;
  }
  const obdCallQueries = require('../db/obdCallQueries');
  return obdCallQueries.completeCallCampaign(campaignId, outcome);
}

module.exports = {
  getEnv,
  getConfigProblem,
  isConfigured,
  getUserId,
  getAuthToken,
  invalidateToken,
  readTokenExpiry,
  checkBalance,
  formatScheduleTime,
  sendRfqVoiceReminder,
  normalizeCallStatus,
  summarizeCallStats,
  recordCallAttempt,
  recordCallOutcome,
  dispatchVendorCall,
  getLatestCallStatus,
  findCallCampaign,
  completeCallCampaign,
  cleanPhoneNumber,
  clearTokenCache,
  OBD_CONFIG,
};
