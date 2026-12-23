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
  // Most numbers put in one campaign. ICS limits campaigns per hour, so due
  // calls that share a voice file go out together, up to this many per campaign.
  get MAX_CONTACTS_PER_CAMPAIGN() { return Math.min(1000, Math.max(1, getIntEnv('OBD_MAX_CONTACTS_PER_CAMPAIGN', 100))); },
  // Most campaigns the automatic calls may create in any 60 minutes. ICS refuses
  // new campaigns after about 50 an hour; the margin leaves room for manual calls.
  get MAX_CAMPAIGNS_PER_HOUR() { return Math.min(1000, Math.max(1, getIntEnv('OBD_MAX_CAMPAIGNS_PER_HOUR', 40))); },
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

// ICS answers "Campaign Hourly Limit Reached. Please try after sometime!!" when
// the account has created too many campaigns in the current hour.
const HOURLY_LIMIT_PATTERN = /hourly\s*limit/i;

/** True when a gateway error means the account's campaign-per-hour limit was reached. */
function isHourlyLimitError(message) {
  return HOURLY_LIMIT_PATTERN.test(String(message || ''));
}

/**
 * Checks each contact of a campaign: a valid 10-digit number, not called in the
 * last 30 seconds, and not already in this campaign.
 * @returns {{ accepted: object[], checks: object[] }} checks[i] is { ok } or { ok: false, status, error }
 */
function _checkContacts(contacts) {
  const seen = new Set();
  const accepted = [];
  const checks = contacts.map((contact) => {
    const cleanPhone = cleanPhoneNumber(contact && contact.phone);
    if (cleanPhone.length !== 10) {
      return { ok: false, status: 'skipped', error: 'Invalid 10-digit Indian phone number' };
    }
    const lastSent = _recentDispatches.get(cleanPhone) || 0;
    if (Date.now() - lastSent < THROTTLE_WINDOW_MS) {
      return { ok: false, status: 'throttled', error: 'Voice call to this number was initiated within the last 30 seconds' };
    }
    if (seen.has(cleanPhone)) {
      return { ok: false, status: 'skipped', error: 'This number is already called in the same campaign' };
    }
    seen.add(cleanPhone);
    accepted.push({ ...contact, phone: cleanPhone });
    return { ok: true, phone: cleanPhone };
  });
  return { accepted, checks };
}

/**
 * Creates ONE OBD campaign that calls one or more numbers with the same voice file.
 * Action 2 (inline contact list); template 0/1 for recorded prompts, 7/8 for TTS.
 * ICS limits how many campaigns an account may create per hour, so calls that
 * share a voice file should share a campaign.
 *
 * Pass either `phone` (one call) or `contacts` (several calls in one campaign).
 *
 * @param {object} params
 * @param {string} [params.phone] - Vendor mobile number (10 digits), for a single call
 * @param {string} [params.vendorName] - Vendor name (single call)
 * @param {string} [params.rfqNumber] - RFQ Number (single call)
 * @param {{phone: string, vendorName?: string, rfqNumber?: string}[]} [params.contacts] - Several numbers in one campaign
 * @param {string} [params.campaignLabel] - Short label for the campaign name
 * @param {string} [params.promptId] - Pre-approved voice prompt ID
 * @param {string} [params.dtmf] - DTMF expected input (e.g., '1' for Template 8)
 * @param {string} [params.language] - Language ('en-IN' or 'hi-IN')
 * @param {string} [params.gender] - Voice gender ('FEMALE' or 'MALE')
 * @returns {Promise<{ success: boolean, status: string, campaignId?: string, error?: string, message?: string, contactResults: object[] }>}
 *   status is 'rate_limited' when ICS refused the campaign because of its hourly limit.
 *   contactResults[i] tells, per contact, whether it was put in the campaign.
 */
async function sendRfqVoiceReminder(params = {}) {
  const single = !Array.isArray(params.contacts);
  const contacts = single
    ? [{ phone: params.phone, vendorName: params.vendorName, rfqNumber: params.rfqNumber }]
    : params.contacts;

  if (process.env.NODE_ENV === 'test' && !process.env.OBD_TEST_LIVE) {
    return {
      success: true,
      status: 'sent',
      campaignId: 'obd-test-camp-id',
      contactResults: contacts.map((c) => ({ ok: true, phone: cleanPhoneNumber(c && c.phone) })),
    };
  }

  const configProblem = getConfigProblem();
  if (configProblem) {
    const error = `OBD gateway is not configured: ${configProblem}`;
    return {
      success: false,
      status: 'not_configured',
      error,
      contactResults: contacts.map(() => ({ ok: false, status: 'not_configured', error })),
    };
  }

  const { accepted, checks: contactResults } = _checkContacts(contacts);
  if (accepted.length === 0) {
    const first = contactResults[0] || { status: 'skipped', error: 'No number to call' };
    return { success: false, status: first.status, error: first.error, contactResults };
  }
  const cleanPhone = accepted.length === 1 ? accepted[0].phone : `${accepted.length} numbers`;

  // Every contact that was going into the campaign shares a campaign-level failure.
  const failAll = (status, error) => ({
    success: false,
    status,
    error,
    contactResults: contactResults.map((c) => (c.ok ? { ok: false, phone: c.phone, status, error } : c)),
  });

  try {
    await getAuthToken();
    const userId = getUserId();
    if (!userId) {
      return failAll('not_configured', 'OBD user ID is unknown (set OBD_USER_ID)');
    }

    if (OBD_CONFIG.BALANCE_CHECK_ENABLED) {
      const balance = await checkBalance();
      if (balance.ok && balance.balance !== null && balance.balance <= OBD_CONFIG.MIN_BALANCE) {
        logger.warn(`[OBD_SERVICE] Call not placed: account balance ${balance.balance} is at or below ${OBD_CONFIG.MIN_BALANCE}`, {}, 'OBD_SERVICE');
        return failAll('insufficient_balance', `OBD account balance (${balance.balance}) is too low to place calls`);
      }
      if (!balance.ok) {
        logger.warn(`[OBD_SERVICE] Balance check unavailable, placing the call anyway: ${balance.error}`, {}, 'OBD_SERVICE');
      }
    }

    const safeVendorOf = (c) => String(c.vendorName || 'Partner').replace(/[^a-zA-Z0-9 ]/g, '').slice(0, 30);
    const safeRfqOf = (c) => String(c.rfqNumber || 'RFQ').replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30);
    const safeRfq = String(params.campaignLabel || safeRfqOf(accepted[0])).replace(/[^a-zA-Z0-9-]/g, '').slice(0, 30) || 'RFQ';
    const promptId = String(params.promptId || OBD_CONFIG.DEFAULT_PROMPT_ID || '').trim();
    if (!promptId) {
      return failAll('skipped', 'No voice file for this call: set "promptId" on the matching rule in OBD_CALL_RULES');
    }
    const isDtmf = Boolean(params.dtmf);
    const useTts = Boolean(params.useTts || (getEnv('OBD_USE_TTS') === 'true'));
    const templateId = useTts ? (isDtmf ? '8' : '7') : (isDtmf ? '1' : '0');
    const language = params.language || OBD_CONFIG.DEFAULT_LANGUAGE;
    const gender = String(params.gender || OBD_CONFIG.DEFAULT_GENDER).toUpperCase();
    const webhookId = OBD_CONFIG.WEBHOOK_ID;

    // One line per number: ICS calls every number in the list with this campaign's voice file.
    const contactList = useTts
      ? `mobile_number,tts_1,tts_2\n${accepted.map((c) => `${c.phone},${safeVendorOf(c)},${safeRfqOf(c)}`).join('\n')}`
      : `mobile_number\n${accepted.map((c) => c.phone).join('\n')}`;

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
      const sentAt = Date.now();
      accepted.forEach((c) => _recentDispatches.set(c.phone, sentAt));
      const voiceFileName = params.voiceFileName ? String(params.voiceFileName) : null;
      logger.info(
        `[OBD_SERVICE] Voice call queued for ${cleanPhone} (RFQ: ${safeRfq}, Campaign: ${data.campaignId}, voice ${promptId}${voiceFileName ? ` / ${voiceFileName}` : ''})`,
        { rfqNumber: safeRfq, campaignId: data.campaignId, phone: cleanPhone, contacts: accepted.length, promptId, ...(voiceFileName ? { voiceFileName } : {}) },
        'OBD_SERVICE'
      );
      return {
        success: true,
        status: 'sent',
        campaignId: String(data.campaignId),
        ...(voiceFileName ? { voiceFileName } : {}),
        message: data.message || 'Campaign Created Successfully',
        contactResults,
      };
    }

    const errorMsg = (data && data.message) || `HTTP ${res.status}`;
    const status = isHourlyLimitError(errorMsg) ? 'rate_limited' : 'failed';
    logger.warn(`[OBD_SERVICE] Outdial rejected (${status}): ${errorMsg}`, { rfqNumber: safeRfq, phone: cleanPhone }, 'OBD_SERVICE');
    return failAll(status, errorMsg);
  } catch (error) {
    logger.error(`[OBD_SERVICE] Outdial failed for ${cleanPhone}: ${error.message}`, error, 'OBD_SERVICE');
    return failAll('failed', error.message);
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

/**
 * Key of one call in the call log. One ICS campaign can call several numbers,
 * so each call is stored as "<ICS campaign ID>:<phone>". Rows written before
 * campaigns held several numbers use the bare campaign ID.
 */
function callRowId(campaignId, phone) {
  return `${campaignId}:${cleanPhoneNumber(phone)}`;
}

/** The ICS campaign ID inside a call-log key ("1406366:9876543210" → "1406366"). */
function icsCampaignIdOf(rowId) {
  return String(rowId || '').split(':')[0];
}

async function _storeCall(record) {
  const rowId = callRowId(record.campaignId, record.phone);
  try {
    const obdCallQueries = require('../db/obdCallQueries');
    const stored = await obdCallQueries.insertCallCampaign({ ...record, campaignId: rowId });
    if (stored) return true;
    _memoryCampaigns.set(rowId, {
      campaign_id: rowId,
      rfq_id: record.rfqId,
      rfq_number: record.rfqNumber,
      vendor_id: record.vendorId,
      vendor_name: record.vendorName,
      phone: record.phone,
      status: 'queued',
      created_at: new Date().toISOString(),
    });
    return true;
  } catch (err) {
    logger.error(
      `[OBD_SERVICE] Call placed but it could not be stored; its result will not be matched (campaign ${record.campaignId}, phone ${record.phone})`,
      err,
      'OBD_SERVICE'
    );
    return false;
  }
}

/**
 * Calls several vendors in ONE ICS campaign, all with the same voice file, and
 * stores each call so the gateway's per-number results can be matched.
 * ICS limits how many campaigns may be created per hour, so the scheduler
 * groups the calls that are due together.
 *
 * @param {{ rfq: object, vendor: object }[]} items
 * @param {object} [options]
 * @param {string} [options.source] 'manual' | 'batch' | 'scheduler'
 * @param {string} [options.promptId] voice file for every call (falls back to OBD_DEFAULT_PROMPT_ID)
 * @param {string} [options.dtmf]
 * @returns {Promise<object[]>} one result per item, in order: sendRfqVoiceReminder's fields plus `tracked`
 */
async function dispatchVendorCalls(items, { source, promptId, voiceFileName, dtmf } = {}) {
  const list = Array.isArray(items) ? items : [];
  const results = list.map(() => null);
  const contacts = [];
  list.forEach((item, index) => {
    const vendor = (item && item.vendor) || {};
    const phone = cleanPhoneNumber(vendor.phone || vendor.mobile || vendor.mobileNumber);
    if (!phone || !item.rfq) {
      results[index] = { success: false, status: 'skipped', error: 'No phone number on record for this vendor', tracked: false };
      return;
    }
    contacts.push({ index, phone, vendorName: vendor.name || vendor.vendorName, rfqNumber: item.rfq.rfqNumber });
  });
  if (contacts.length === 0) return results;

  const rfqNumbers = [...new Set(contacts.map((c) => list[c.index].rfq.rfqNumber).filter(Boolean))];
  const sent = await sendRfqVoiceReminder({
    contacts,
    campaignLabel: rfqNumbers.length === 1 ? rfqNumbers[0] : 'RFQ-REMINDERS',
    dtmf,
    ...(promptId ? { promptId } : {}),
    ...(voiceFileName ? { voiceFileName } : {}),
  });

  for (let i = 0; i < contacts.length; i += 1) {
    const { index, phone } = contacts[i];
    const check = (sent.contactResults && sent.contactResults[i]) || {};
    if (!sent.success || !sent.campaignId || !check.ok) {
      const status = check.ok === false && check.status ? check.status : sent.status;
      const error = check.ok === false && check.error ? check.error : sent.error;
      results[index] = { success: false, status, error, tracked: false };
      continue;
    }
    const { rfq, vendor } = list[index];
    const tracked = await _storeCall({
      campaignId: sent.campaignId,
      rfqId: rfq.id || rfq.rfqNumber,
      rfqNumber: rfq.rfqNumber,
      vendorId: vendor.id || vendor.vendorId || null,
      vendorName: vendor.name || vendor.vendorName || null,
      phone,
      buyerAccountId: rfq.buyerAccountId || null,
      source: source || 'manual',
    });
    results[index] = { success: true, status: 'sent', campaignId: sent.campaignId, message: sent.message, tracked };
  }
  return results;
}

/**
 * Calls several vendors with as few ICS campaigns as possible: the vendors are
 * grouped by the voice file their OBD_CALL_RULES rule gives (or `promptId` when
 * given per item), and each group goes out as one campaign of at most
 * OBD_MAX_CONTACTS_PER_CAMPAIGN numbers.
 *
 * @param {{ rfq: object, vendor: object, promptId?: string }[]} items
 * @param {object} [options] { source, dtmf }
 * @returns {Promise<object[]>} one result per item, in order
 */
async function dispatchVendorCallsGrouped(items, { source, dtmf } = {}) {
  const list = Array.isArray(items) ? items : [];
  const groups = new Map();
  const results = list.map(() => null);
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index] || {};
    let voice;
    try {
      voice = item.promptId !== undefined ? String(item.promptId || '') : await _voiceForVendor(item.rfq, item.vendor || {});
    } catch (err) {
      // One vendor whose rule cannot be resolved fails on its own; the rest are still called.
      logger.error(`[OBD_SERVICE] Could not choose a voice file for a vendor: ${err.message}`, err, 'OBD_SERVICE');
      results[index] = failedCallResult(err.message || 'Could not choose a voice file');
      continue;
    }
    if (!groups.has(voice)) groups.set(voice, []);
    groups.get(voice).push(index);
  }
  const max = OBD_CONFIG.MAX_CONTACTS_PER_CAMPAIGN;
  for (const [voice, indexes] of groups) {
    for (let start = 0; start < indexes.length; start += max) {
      const chunk = indexes.slice(start, start + max);
      let chunkResults;
      try {
        chunkResults = await dispatchVendorCalls(chunk.map((i) => list[i]), { source, dtmf, promptId: voice });
      } catch (err) {
        logger.error(`[OBD_SERVICE] Grouped call campaign failed: ${err.message}`, err, 'OBD_SERVICE');
        chunkResults = chunk.map(() => failedCallResult(err.message));
      }
      // A malformed or short result from one campaign must not lose the results
      // of campaigns already placed, so every slot gets an object.
      const normalized = normalizeCallResults(chunkResults, chunk.length);
      chunk.forEach((i, k) => { results[i] = normalized[k]; });
    }
  }
  return results.map((r) => r || failedCallResult('No result returned for this call'));
}

/** A call outcome for a vendor that was not called. */
function failedCallResult(error) {
  return { success: false, status: 'failed', error: error || 'Call failed', tracked: false };
}

/**
 * Exactly `count` call outcomes, one per vendor in order, whatever the gateway
 * layer returned: a non-array, a short array or a non-object entry becomes a
 * failed outcome instead of an error part-way through recording.
 */
function normalizeCallResults(raw, count, fallbackError = 'No result returned for this call') {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (let i = 0; i < count; i += 1) {
    const entry = list[i];
    out.push(entry && typeof entry === 'object' ? entry : failedCallResult(fallbackError));
  }
  return out;
}

/**
 * Places a reminder call to one vendor of an RFQ (its own campaign) and stores
 * which RFQ and vendor it belongs to. The phone number always comes from the
 * vendor record, never from a caller. Without `promptId`, the voice file is the
 * one of the OBD_CALL_RULES rule that fits the vendor.
 */
async function dispatchVendorCall({ rfq, vendor, source, dtmf, promptId, voiceFileName } = {}) {
  const phone = cleanPhoneNumber(vendor?.phone || vendor?.mobile || vendor?.mobileNumber);
  if (!phone) {
    return { success: false, status: 'skipped', error: 'No phone number on record for this vendor', tracked: false };
  }
  // The scheduler always passes its rule's file (possibly ''); other callers pass none.
  const voice = promptId !== undefined ? promptId : await _voiceForVendor(rfq, vendor);
  const [result] = await dispatchVendorCalls([{ rfq, vendor }], { source, dtmf, promptId: voice, voiceFileName });
  return result;
}

/**
 * Finds the stored call a gateway callback refers to: by campaign ID and phone
 * (one campaign may call several numbers), then by campaign ID alone when that
 * campaign called a single number. With only a phone number, it matches when
 * exactly one call to that number in the last two days is still waiting for a
 * result; otherwise it returns null.
 * @returns {Promise<{ campaign: object|null, reason?: string }>}
 */
async function findCallCampaign({ campaignId, phone }) {
  const obdCallQueries = require('../db/obdCallQueries');
  if (campaignId) {
    const cid = icsCampaignIdOf(campaignId);
    const cleanCallPhone = cleanPhoneNumber(phone);
    if (cleanCallPhone) {
      const rowId = callRowId(cid, cleanCallPhone);
      const row = await obdCallQueries.getCallCampaign(rowId) || _memoryCampaigns.get(rowId) || null;
      if (row) return { campaign: row };
    }
    const legacy = await obdCallQueries.getCallCampaign(cid) || _memoryCampaigns.get(cid) || null;
    if (legacy) return { campaign: legacy };
    let rows = await obdCallQueries.getCallsForCampaign(cid);
    if (rows.length === 0) {
      rows = Array.from(_memoryCampaigns.values()).filter((row) => icsCampaignIdOf(row.campaign_id) === cid);
    }
    if (rows.length === 1) return { campaign: rows[0] };
    return { campaign: null, reason: rows.length === 0 ? 'unknown_campaign' : 'ambiguous_campaign' };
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

/** Every call placed to a phone since a time, for any RFQ (stored calls, or in-memory ones without storage). */
async function getCallsToPhoneSince(phone, sinceIso) {
  const cleanCallPhone = cleanPhoneNumber(phone);
  if (!cleanCallPhone || !sinceIso) return [];
  const obdCallQueries = require('../db/obdCallQueries');
  const rows = await obdCallQueries.getCallsForPhoneSince(cleanCallPhone, sinceIso);
  if (rows.length > 0) return rows;
  return Array.from(_memoryCampaigns.values())
    .filter((r) => r.phone === cleanCallPhone && String(r.created_at) >= sinceIso);
}

/**
 * The ICS campaigns created since a time (manual, batch and automatic calls):
 * how many, and when the oldest of them was created.
 * @returns {Promise<{ count: number, oldestAt: Date|null }>}
 */
async function getCampaignsCreatedSince(sinceIso) {
  const obdCallQueries = require('../db/obdCallQueries');
  const rows = (await obdCallQueries.getCallsCreatedSince(sinceIso))
    .concat(Array.from(_memoryCampaigns.values()).filter((r) => String(r.created_at) >= sinceIso));
  const firstSeen = new Map();
  rows.forEach((r) => {
    const id = icsCampaignIdOf(r.campaign_id);
    const at = Date.parse(r.created_at);
    if (!id || !Number.isFinite(at)) return;
    if (!firstSeen.has(id) || at < firstSeen.get(id)) firstSeen.set(id, at);
  });
  const times = Array.from(firstSeen.values());
  return { count: times.length, oldestAt: times.length ? new Date(Math.min(...times)) : null };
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
  isHourlyLimitError,
  callRowId,
  icsCampaignIdOf,
  dispatchVendorCalls,
  dispatchVendorCallsGrouped,
  normalizeCallResults,
  normalizeCallStatus,
  summarizeCallStats,
  recordCallAttempt,
  recordCallOutcome,
  dispatchVendorCall,
  getLatestCallStatus,
  getCallsToPhoneSince,
  getCampaignsCreatedSince,
  findCallCampaign,
  completeCallCampaign,
  cleanPhoneNumber,
  clearTokenCache,
  OBD_CONFIG,
};
