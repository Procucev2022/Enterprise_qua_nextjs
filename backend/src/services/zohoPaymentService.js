// ==============================================================================
// ZOHO PAYMENTS
// ==============================================================================
// Ported from the reference p2pservices Java app's ZohoOAuthService (token
// caching/refresh), ZohoApiClient (the generic Zoho HTTP client) and
// PaymentLinkService (payment-link creation) collapsed into one module — this
// backend has no equivalent of Spring's separate service/config split, and the
// three responsibilities are small enough to stay together and still be
// independently testable via the exported functions below.
// ==============================================================================

const crypto = require('crypto');
const { ZOHO_CONFIG } = require('../config/constants');
const domainQueries = require('../db/domainQueries');
const { logger } = require('./loggerService');

const DEFAULT_REQUEST_TIMEOUT_MS = 15000;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const SNIPPET_MAX_CHARS = 300;
const PRE_RESPONSE_NETWORK_ERROR_PATTERN = /fetch failed|network connection lost|connection reset|econnreset|socket hang up/i;
const TRANSIENT_NETWORK_ERROR_PATTERN = /fetch failed|network connection lost|connection reset|econnreset|socket hang up|etimedout|timed out/i;

function sanitizeZohoSnippet(rawText) {
  if (!rawText) return '';
  return String(rawText)
    .replace(/\s+/g, ' ')
    .replace(/("(?:access_token|refresh_token|client_secret|authorization|signing_key)"\s*:\s*")[^"]*(")/gi, '$1[REDACTED]$2')
    .replace(/\b(access_token|refresh_token|client_secret|authorization)=[^&\s]+/gi, '$1=[REDACTED]')
    .replace(/\b(Zoho-oauthtoken|Bearer)\s+[^\s"']+/gi, '$1 [REDACTED]')
    .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, '[EMAIL]')
    .replace(/\+?\d[\d\s.-]{8,}\d/g, '[PHONE]')
    .trim()
    .slice(0, SNIPPET_MAX_CHARS);
}

async function readZohoResponse(res) {
  const rawText = typeof res?.text === 'function'
    ? await res.text().catch(() => '')
    : '';
  let data = {};
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText);
      data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      data = {};
    }
  } else if (typeof res?.json === 'function') {
    const parsed = await res.json().catch(() => ({}));
    data = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  }
  const responseSnippet = sanitizeZohoSnippet(rawText);
  return { data, responseSnippet };
}

function buildZohoError(message, { status, zohoCode = null, zohoMessage = null, responseSnippet = '', rawResponse = undefined } = {}) {
  const error = new Error(message);
  if (status !== undefined) {
    error.status = status;
    error.statusCode = status;
  }
  if (zohoCode !== null && zohoCode !== undefined) error.zohoCode = zohoCode;
  if (zohoMessage !== null && zohoMessage !== undefined) error.zohoMessage = zohoMessage;
  if (responseSnippet) error.responseSnippet = responseSnippet;
  if (rawResponse !== undefined) error.rawResponse = rawResponse;
  return error;
}

function markTokenStorageError(operation, err) {
  const message = operation === 'read'
    ? 'Zoho OAuth token cache could not be read from storage.'
    : 'Zoho OAuth token cache could not be saved to storage.';
  const storageError = new Error(message);
  storageError.status = 503;
  storageError.statusCode = 503;
  storageError.code = 'ZOHO_TOKEN_STORAGE_UNAVAILABLE';
  storageError.cause = err;
  return storageError;
}

function computeExpiresAtIst(nowMs = Date.now()) {
  // Tomorrow's calendar date in Asia/Kolkata (+05:30), so 00:00-05:29 IST never resolves to today.
  return new Date(nowMs + 24 * 60 * 60 * 1000 + IST_OFFSET_MS).toISOString().slice(0, 10);
}

function isRetryableNetworkError(err, { retryOnTimeout = true } = {}) {
  if (!err) return false;
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return retryOnTimeout;
  }
  if (!(err instanceof TypeError)) return false;
  const pattern = retryOnTimeout ? TRANSIENT_NETWORK_ERROR_PATTERN : PRE_RESPONSE_NETWORK_ERROR_PATTERN;
  return pattern.test(err.message || '');
}

function resolveRequestTimeoutMs() {
  const configured = Number(ZOHO_CONFIG.REQUEST_TIMEOUT_MS);
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_REQUEST_TIMEOUT_MS;
}

/**
 * `fetch`, retried on transient network failures with a bounded request timeout.
 *
 * Non-idempotent calls (POST /paymentlinks) pass `{ retryOnTimeout: false }` so
 * a timeout after the request may already have reached Zoho never creates a
 * duplicate payment link.
 */
async function fetchWithRetry(url, init = {}, options = {}, attempt = 1) {
  const MAX_ATTEMPTS = 3;
  const RETRY_DELAY_MS = 400;
  const retryOnTimeout = options.retryOnTimeout !== false;
  const timeoutMs = resolveRequestTimeoutMs();
  const hasAbortTimeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function';
  const fetchInit = init.signal || !hasAbortTimeout
    ? init
    : { ...init, signal: AbortSignal.timeout(timeoutMs) };

  try {
    return await fetch(url, fetchInit);
  } catch (err) {
    if (!isRetryableNetworkError(err, { retryOnTimeout }) || attempt >= MAX_ATTEMPTS) {
      throw err;
    }
    logger.warn(
      `Zoho fetch failed (attempt ${attempt}/${MAX_ATTEMPTS}), retrying with a fresh connection`,
      { url, errorName: err.name, errorMessage: err.message, retryOnTimeout },
      'ZOHO_PAYMENT_SERVICE'
    );
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    return fetchWithRetry(url, init, options, attempt + 1);
  }
}

/**
 * Fetch (and cache in Postgres/D1) a valid Zoho OAuth access token.
 *
 * Mirrors ZohoOAuthService.getValidAccessToken: reuse the cached token while it
 * has more than TOKEN_REFRESH_BUFFER_MS left, otherwise exchange the one
 * long-lived refresh token (ZOHO_CONFIG.REFRESH_TOKEN, never rotated here) for a
 * fresh access token and persist it. The cache is a single row (id='default')
 * so every request in the process shares one token instead of each caller
 * refreshing independently.
 */
async function getValidAccessToken() {
  if (!ZOHO_CONFIG.REFRESH_TOKEN) {
    logger.error(
      'Zoho refresh token not configured for active mode',
      { mode: ZOHO_CONFIG.MODE },
      'ZOHO_PAYMENT_SERVICE'
    );
    throw new Error(`Zoho refresh token not configured (ZOHO_REFRESH_TOKEN) for mode '${ZOHO_CONFIG.MODE}'.`);
  }

  let cached;
  try {
    cached = await domainQueries.getZohoOAuthTokenFromDB();
  } catch (err) {
    throw markTokenStorageError('read', err);
  }
  if (cached && cached.access_token && cached.expiry_time) {
    const expiresAt = new Date(cached.expiry_time).getTime();
    if (expiresAt - Date.now() > ZOHO_CONFIG.TOKEN_REFRESH_BUFFER_MS) {
      return cached.access_token;
    }
  }

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: ZOHO_CONFIG.CLIENT_ID,
    client_secret: ZOHO_CONFIG.CLIENT_SECRET,
    refresh_token: ZOHO_CONFIG.REFRESH_TOKEN,
  });

  const res = await fetchWithRetry(ZOHO_CONFIG.OAUTH_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
  }, { retryOnTimeout: true });

  const { data, responseSnippet } = await readZohoResponse(res);
  if (!res.ok || !data.access_token) {
    const zohoCode = data.error ?? data.code ?? null;
    const zohoMessage = data.error_description || data.message || data.error || null;
    const detail = zohoMessage || responseSnippet || 'unknown error';
    throw buildZohoError(`Zoho OAuth token refresh failed (${res.status}): ${detail}`, {
      status: res.status,
      zohoCode,
      zohoMessage,
      responseSnippet,
    });
  }

  const expiryTime = new Date(Date.now() + Number(data.expires_in || 0) * 1000).toISOString();
  try {
    await domainQueries.upsertZohoOAuthTokenInDB({ accessToken: data.access_token, expiryTime });
  } catch (err) {
    throw markTokenStorageError('write', err);
  }
  return data.access_token;
}

/** Zoho's own auth scheme — `Zoho-oauthtoken`, not `Bearer`. */
async function zohoAuthHeader() {
  const token = await getValidAccessToken();
  return { Authorization: `Zoho-oauthtoken ${token}` };
}

/**
 * Create a Zoho payment link for a vendor's or buyer's subscription upgrade.
 *
 * `amountInr` is expected pre-computed (GST-inclusive) by the caller —
 * config.computeZohoPlanAmount / computeZohoBuyerPlanAmount — so this module
 * stays a pure Zoho API client with no pricing logic of its own.
 */
async function createPaymentLink({ planId, planLabel, amountInr, email, phone, returnUrl }) {
  const authHeader = await zohoAuthHeader();
  const expiresAt = computeExpiresAtIst();

  const requestBody = {
    amount: amountInr,
    currency: 'INR',
    email,
    phone,
    description: `Subscription plan name : ${planLabel}`,
    reference_id: `PLAN-${planId}-${Date.now()}`,
    notify_user: true,
    return_url: returnUrl,
    expires_at: expiresAt,
  };

  const url = `${ZOHO_CONFIG.PAYMENTS_BASE_URL}/paymentlinks?account_id=${encodeURIComponent(ZOHO_CONFIG.ACCOUNT_ID)}`;
  // Do not retry POST /paymentlinks after a timeout to avoid duplicate payment links.
  const res = await fetchWithRetry(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeader },
    body: JSON.stringify(requestBody),
  }, { retryOnTimeout: false });
  const { data, responseSnippet } = await readZohoResponse(res);
  const hasNonZeroCode = data.code !== undefined && data.code !== null && Number(data.code) !== 0;
  const linkObj = data.payment_links;
  const hasValidLink = Boolean(linkObj && linkObj.payment_link_id && linkObj.url);
  if (!res.ok || hasNonZeroCode || !hasValidLink) {
    const zohoCode = data.code ?? data.error ?? null;
    const zohoMessage = data.message || data.error_description || data.error || (res.ok && !hasNonZeroCode ? 'missing payment_link_id or url' : null);
    const detail = zohoMessage || responseSnippet || 'unknown error';
    throw buildZohoError(`Zoho payment-link creation failed (${res.status}): ${detail}`, {
      status: res.status,
      zohoCode,
      zohoMessage,
      responseSnippet,
    });
  }

  return {
    zohoPaymentLinkId: linkObj.payment_link_id,
    paymentUrl: linkObj.url,
    status: linkObj.status,
    rawResponse: data,
  };
}

/** Poll Zoho for a payment link's current status — used by the reconciliation job. */
async function getPaymentLinkStatus(zohoPaymentLinkId) {
  const authHeader = await zohoAuthHeader();
  const url = `${ZOHO_CONFIG.PAYMENTS_BASE_URL}/paymentlinks/${encodeURIComponent(zohoPaymentLinkId)}?account_id=${encodeURIComponent(ZOHO_CONFIG.ACCOUNT_ID)}`;
  const res = await fetchWithRetry(url, { method: 'GET', headers: { Accept: 'application/json', ...authHeader } }, { retryOnTimeout: true });
  const { data, responseSnippet } = await readZohoResponse(res);
  if (!res.ok || !data.payment_links) {
    const zohoCode = data.code ?? data.error ?? null;
    const zohoMessage = data.message || data.error_description || data.error || null;
    const detail = zohoMessage || responseSnippet || 'unknown error';
    throw buildZohoError(`Zoho payment-link status fetch failed (${res.status}): ${detail}`, {
      status: res.status,
      zohoCode,
      zohoMessage,
      responseSnippet,
      rawResponse: data,
    });
  }
  return {
    status: data.payment_links.status,
    amountPaid: data.payment_links.amount_paid,
    rawResponse: data,
  };
}

/**
 * Verify `X-Zoho-Webhook-Signature: t=<ts>,v=<sig>` against the raw request body.
 *
 * Canonical form: hex(HMAC-SHA256(signing_key_utf8_bytes, "<ts>." + rawBody)),
 * compared case-insensitively via a constant-time comparison. The reference
 * Java implementation tries six key/encoding combinations because the correct
 * one was never conclusively confirmed there; this implements the single
 * documented Zoho convention. If a real webhook delivery fails verification,
 * capture the raw header/body and re-check this against Zoho's docs before
 * assuming the payload is fraudulent.
 */
function verifyWebhookSignature(header, rawBody) {
  if (!header || typeof header !== 'string' || !ZOHO_CONFIG.WEBHOOK_SIGNING_KEY) return false;

  const parts = Object.fromEntries(
    header
      .split(',')
      .map((p) => p.trim().split('='))
      .filter((pair) => pair.length === 2)
      .map(([k, v]) => [k, v])
  );
  const { t: timestamp, v: signature } = parts;
  if (!timestamp || !signature) return false;

  const expected = crypto
    .createHmac('sha256', Buffer.from(ZOHO_CONFIG.WEBHOOK_SIGNING_KEY, 'utf8'))
    .update(`${timestamp}.${rawBody}`)
    .digest('hex');

  const expectedBuf = Buffer.from(expected.toLowerCase(), 'utf8');
  const actualBuf = Buffer.from(String(signature).toLowerCase(), 'utf8');
  if (expectedBuf.length !== actualBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, actualBuf);
}

module.exports = {
  getValidAccessToken,
  createPaymentLink,
  getPaymentLinkStatus,
  verifyWebhookSignature,
};
