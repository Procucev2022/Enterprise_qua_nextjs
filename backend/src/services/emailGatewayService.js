// ==============================================================================
// AUTONOMOUS EMAIL INGESTION GATEWAY
// ==============================================================================
// Watches a mailbox and turns inbound requisitions into RFQs without anyone
// uploading a file.
//
// It owns none of the parsing or extraction logic. A fetched message goes through
// exactly the same emailIngestionService -> geminiService -> rfqIngestionService
// path as an `.eml` a buyer uploads by hand, so there is one implementation of
// "read an email into line items" and both routes cannot drift.
//
// THREE DELIBERATE CONSTRAINTS, none of which are incidental:
//
//   1. The sender must resolve to an existing buyer account. This is both the
//      security control and a functional necessity — RFQs are scoped by
//      buyerAccountId, so a requisition from an unknown address has no owner and
//      would appear on nobody's dashboard. Without this check, anyone who learns
//      the intake address could inject RFQs and reach the vendor panel.
//   2. An ingested RFQ lands in 'Parsing' and is circulated to category-matched
//      vendors immediately, the same as a web-created RFQ.
//   3. Idempotence comes from our own ledger, not from the IMAP \Seen flag. See
//      db/emailGatewayQueries.js for why the flag alone is not enough.
// ==============================================================================

const emailIngestionService = require('./emailIngestionService');
const {
  buildUniqueNameIndex,
  buildUnquotedLineItem,
  computeQuoteCompleteness,
  computeQuotedLineMath,
  matchCanonicalRfqItem,
  parseOptionalPercentToken,
  parseUnitPriceToken,
} = require('./partialQuoteHelper');
// Per-process idempotency guard so retried webhooks only send one missing-GST ack per messageId.
const missingGstAckSentKeys = new Set();
const crypto = require('crypto');
const geminiService = require('./geminiService');
const rfqIngestionService = require('./rfqIngestionService');
const pincodeService = require('./pincodeService');
const storeService = require('./storeService');
const rfqAttachmentService = require('./rfqAttachmentService');
const quoteAttachmentService = require('./quoteAttachmentService');
const quoteDocumentExtractor = require('./quoteDocumentExtractor');
const domainQueries = require('../db/domainQueries');
const mailerService = require('./mailerService');
const mailTransport = require('./mailTransport');
const cryptoService = require('./cryptoService');
const emailGatewayQueries = require('../db/emailGatewayQueries');
const buyerProfileQueries = require('../db/buyerProfileQueries');
const identityQueries = require('../db/identityQueries');
const pool = require('../db/pool');
const d1Bridge = require('../db/d1Bridge');
const { logger } = require('./loggerService');
const {
  EMAIL_GATEWAY_CONFIG,
  EMAIL_RFQ_SCENARIOS,
  GMAIL_GATEWAY_LABELS,
  VENDOR_EMAIL_GATEWAY_CONFIG,
  VENDOR_MAILBOX_CHANNELS,
  STRICT_BUYER_RFQ_MAILBOX,
  STRICT_VENDOR_INVITATION_MAILBOX,
  NON_BUYER_MAILBOX_BLOCKLIST,
  V0_QUOTES_DISPATCH_WINDOW_MS,
  EMAIL_GATEWAY_MESSAGES,
  EMAIL_GATEWAY_DELIVERY_KIND,
  EMAIL_GATEWAY_STATE,
  EMAIL_INGESTION_STATUS,
  resolveBuyerSourcingMode,
  hasUnlimitedRfqAccess,
  SYSTEM_ACTOR_EMAIL,
  VENDOR_QUOTE_SUPPORT_CC,
  QUOTE_FAILURE_ALERT,
  EXCLUDED_NOTIFICATION_RECIPIENTS,
  RFQ_MODES,
  RFQ_MODE_MAP,
  MODE3_BLOCK_REASONS,
  MODE3_MIN_EVAL_SCORE,
  MODE3_DOUBLE_BLIND_COPY,
  VENDOR_ASSIGNMENT_LIMITS,
  EMAIL_REGEX,
  BUYER_FREE_TRIAL_RFQ_CREDITS,
  PLACEHOLDER_MOBILE_NUMBER,
  resolveAttachmentContentType,
  getCurrencyHeaderTag,
  normalizeCurrencyCode,
  resolveCurrencyNameForCode,
} = require('../config/constants');

const { INGESTION_OUTCOME } = emailGatewayQueries;

// Ledger outcomes representing an email that succeeded (or was accepted for RFQ/quote delivery)
// rather than failing or being rejected/skipped. Duplicate re-encounters check this so a
// previously failed or rejected message is never mislabeled as Gmail "Processed".
const SUCCESS_LEDGER_STATUSES = new Set([
  INGESTION_OUTCOME.INGESTED,
  INGESTION_OUTCOME.QUOTE_INGESTED,
  INGESTION_OUTCOME.QUOTE_UPDATED,
  INGESTION_OUTCOME.INQUIRY_LOGGED,
  INGESTION_OUTCOME.RFQ_GROUP_CREATED,
  INGESTION_OUTCOME.ACK_PENDING,
  INGESTION_OUTCOME.ACK_SENT,
]);

// A poll that never clears its flag (a Gmail or Gemini call that hangs) must not
// block every later run on a warm Worker isolate. The flag only counts as held
// for this long; each external call is also bounded so a hang ends the poll.
// Coordinated with Gemini's 5-minute operation budget (plus headroom) so the lock
// is not abandoned mid-extraction.
const POLL_STALE_AFTER_MS = 6 * 60 * 1000;
const POLL_CALL_TIMEOUT_MS = 20 * 1000;
const EXTRACTION_TIMEOUT_MS = 5 * 60 * 1000;
// No new message is started once a poll has run this long, so a poll that hits
// slow extractions still ends well inside POLL_STALE_AFTER_MS (worst case ≈
// this + one message fetch + one extraction + creation) and never overlaps the
// next cron run. Whatever is left stays unread for the next poll.
const POLL_WORK_BUDGET_MS = 30 * 1000;
// A message whose processing throws is retried on this many polls before it is
// recorded as FAILED and marked read.
const EMAIL_GATEWAY_MAX_ATTEMPTS = 3;
// Unread messages already in the ledger are skipped without using up
// maxPerPoll, so a poll may page past them — bounded so one run stays short.
const EMAIL_GATEWAY_MAX_LIST_PAGES = 5;
const EMAIL_GATEWAY_LEDGER_UNAVAILABLE = 'LEDGER_UNAVAILABLE';

/** The Message-ID header of a raw RFC 822 message, angle brackets included, or ''. */
function extractHeaderMessageId(rawSource) {
  const text = Buffer.isBuffer(rawSource) ? rawSource.toString('utf8') : String(rawSource || '');
  const headerEnd = text.search(/\r?\n\r?\n/);
  const headers = (headerEnd === -1 ? text : text.slice(0, headerEnd)).replace(/\r?\n[ \t]+/g, ' ');
  const match = headers.match(/^message-id:\s*(<[^>\s]+>)/im);
  return match ? match[1] : '';
}

function pollInFlight(state) {
  return state.isPolling && Date.now() - state.pollStartedAt < POLL_STALE_AFTER_MS;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Live state, reported by getStatus and mutated only by the poll loop. */
const runtime = {
  pollTimer: null,
  isPolling: false,
  pollStartedAt: 0,
  // Mail older than this is never considered. Set when watching begins so an
  // existing backlog is left alone; see the search call in pollOnce.
  watchingSince: new Date().toISOString(),
  lastPollAt: null,
  lastPollDurationMs: null,
  lastError: null,
  recentErrors: [],
  lastConnectedAt: null,
  consideredThisRun: 0,
  ingestedThisRun: 0,
};

/** Live state for the dedicated vendor quotation (direct / GMT RFQ) mailbox watcher. */
const vendorRuntime = {
  pollTimer: null,
  isPolling: false,
  pollStartedAt: 0,
  watchingSince: new Date().toISOString(),
  lastPollAt: null,
  lastPollDurationMs: null,
  lastError: null,
  recentErrors: [],
  lastConnectedAt: null,
  consideredThisRun: 0,
  ingestedThisRun: 0,
};

/** Live state for the network invite-only vendor mailbox watcher. */
const vendorInviteRuntime = {
  pollTimer: null,
  isPolling: false,
  pollStartedAt: 0,
  watchingSince: new Date().toISOString(),
  lastPollAt: null,
  lastPollDurationMs: null,
  lastError: null,
  recentErrors: [],
  lastConnectedAt: null,
  consideredThisRun: 0,
  ingestedThisRun: 0,
};

/**
 * Provider key -> the cooldown end (ms) this isolate already warned about. The cron polls every
 * minute, so a warning per skipped poll wrote three lines a minute for the same revoked tokens (180
 * of the 208 warnings in an hour of test environment logs, 2026-12-05). A mailbox now warns once
 * per cooldown; the per-minute poll summary still lists every skipped mailbox.
 */
const warnedPollCooldowns = new Map();
const warnedPollNotConfigured = new Map();
const POLL_SKIP_LOG_THROTTLE_MS = 5 * 60 * 1000;

const labelIdCache = new Map();

function clearLabelCache() {
  labelIdCache.clear();
}

function recordRecentError(state, errorInfo = {}) {
  if (!state) return;
  if (!Array.isArray(state.recentErrors)) {
    state.recentErrors = [];
  }
  const summary = errorInfo.detail || errorInfo.error || errorInfo.status || 'Email processing error';
  state.lastError = summary;
  state.recentErrors.unshift({
    timestamp: new Date().toISOString(),
    ...errorInfo,
  });
  if (state.recentErrors.length > 20) {
    state.recentErrors.length = 20;
  }
}

async function getOrCreateLabelId(gmail, labelName, cacheNamespace = 'default') {
  if (!gmail?.users?.labels || !labelName) return null;
  const trimmed = String(labelName).trim();
  const labelKey = trimmed.toLowerCase();
  const ns = String(cacheNamespace || 'default').trim().toLowerCase();
  const cacheKey = `${ns}::${labelKey}`;
  if (labelIdCache.has(cacheKey)) {
    return labelIdCache.get(cacheKey);
  }

  // 1. Check existing labels
  if (typeof gmail.users.labels.list === 'function') {
    try {
      const listRes = await withTimeout(
        gmail.users.labels.list({ userId: 'me' }),
        POLL_CALL_TIMEOUT_MS,
        `Gmail label lookup (${trimmed})`
      );
      const existing = (listRes?.data?.labels || []).find(
        (l) => l.name && l.name.trim().toLowerCase() === labelKey
      );
      if (existing?.id) {
        labelIdCache.set(cacheKey, existing.id);
        return existing.id;
      }
    } catch (err) {
      if (
        typeof mailTransport.classifyDeliveryError === 'function' &&
        mailTransport.classifyDeliveryError(err) === mailTransport.DELIVERY_ERROR_KIND?.AUTH_REVOKED
      ) {
        throw err;
      }
      logger.warn(`Failed to list Gmail labels for "${trimmed}": ${err.message}`, { labelName: trimmed }, 'EMAIL_GATEWAY');
    }
  }

  // 2. If not found, attempt to create it
  if (typeof gmail.users.labels.create === 'function') {
    try {
      const createRes = await withTimeout(
        gmail.users.labels.create({
          userId: 'me',
          requestBody: {
            name: trimmed,
            labelListVisibility: 'labelShow',
            messageListVisibility: 'show',
          },
        }),
        POLL_CALL_TIMEOUT_MS,
        `Gmail label create (${trimmed})`
      );
      if (createRes?.data?.id) {
        labelIdCache.set(cacheKey, createRes.data.id);
        return createRes.data.id;
      }
    } catch (err) {
      if (
        typeof mailTransport.classifyDeliveryError === 'function' &&
        mailTransport.classifyDeliveryError(err) === mailTransport.DELIVERY_ERROR_KIND?.AUTH_REVOKED
      ) {
        throw err;
      }
      logger.warn(`Failed to create Gmail label "${trimmed}": ${err.message}`, { labelName: trimmed }, 'EMAIL_GATEWAY');
    }
  }

  return null;
}

/**
 * Resolve gateway configuration from the environment.
 *
 * Read on every call rather than captured at import, so a test can vary it and so
 * a deployment does not need a restart to change the allow-list.
 */
function resolveConfig(env = process.env) {
  const splitList = (value) =>
    String(value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);

  return {
    enabled: String(env.EMAIL_GATEWAY_ENABLED || '').toLowerCase() === 'true',
    // The Gmail API login — an operational credential, not what a buyer
    // needs to know. IMAP support was removed: Cloudflare Workers cannot
    // hold an IMAP socket open, so the Gmail REST API (GMAIL_* in
    // mailerService) is the only inbound transport.
    user: (env.EMAIL_GATEWAY_USER || '').trim(),
    // The Procucev intake address buyers actually send their requisition TO.
    // Kept separate from the IMAP login because the two are different things and
    // routinely differ: mail addressed to an alias or shared mailbox such as
    // client@procucev.com can be collected by a login of intake@procucev.com.
    // Conflating them is what put a personal Gmail login in front of buyers as
    // though it were the address to forward requisitions to.
    address: (env.EMAIL_GATEWAY_ADDRESS || env.EMAIL_GATEWAY_USER || '').trim(),
    mailbox: (env.EMAIL_GATEWAY_MAILBOX || 'INBOX').trim(),
    pollIntervalMs: Math.max(
      Number(env.EMAIL_GATEWAY_POLL_MS || EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS),
      EMAIL_GATEWAY_CONFIG.MIN_POLL_MS
    ),
    maxPerPoll: Math.max(Number(env.EMAIL_GATEWAY_MAX_PER_POLL || EMAIL_GATEWAY_CONFIG.DEFAULT_MAX_PER_POLL), 1),
    // Optional extra restriction on top of the buyer-account requirement.
    allowedDomains: splitList(env.EMAIL_GATEWAY_ALLOWED_DOMAINS),
    allowedSenders: splitList(env.EMAIL_GATEWAY_ALLOWED_SENDERS),
    trustedForwarders: splitList(
      env.EMAIL_GATEWAY_TRUSTED_FORWARDERS !== undefined
        ? env.EMAIL_GATEWAY_TRUSTED_FORWARDERS
        : (EMAIL_GATEWAY_CONFIG.DEFAULT_TRUSTED_FORWARDERS || []).join(',')
    ),
    autoRegisterUnregisteredBuyers: String(env.EMAIL_GATEWAY_AUTO_REGISTER || 'true').toLowerCase() !== 'false',
    labelProcessed: (env.GMAIL_LABEL_PROCESSED || EMAIL_GATEWAY_CONFIG.LABEL_PROCESSED).trim(),
    labelError: (env.GMAIL_LABEL_ERROR || EMAIL_GATEWAY_CONFIG.LABEL_ERROR).trim(),
  };
}

/**
 * Resolve vendor gateway configuration from the environment.
 */
function resolveVendorConfig(env = process.env) {
  const splitList = (value) =>
    String(value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);

  return {
    enabled: String(
      env.VENDOR_DIRECT_RFQ_GATEWAY_ENABLED !== undefined
        ? env.VENDOR_DIRECT_RFQ_GATEWAY_ENABLED
        : (env.EMAIL_GATEWAY_ENABLED || 'true')
    ).toLowerCase() === 'true',
    // IMAP support was removed — see resolveConfig()'s comment. The vendor
    // mailbox is read exclusively via the vendor Gmail REST API identity
    // (VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN in mailerService).
    user: (
      env.VENDOR_DIRECT_RFQ_GATEWAY_USER ||
      env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS ||
      ''
    ).trim(),
    address: (env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS || '').trim(),
    mailbox: (env.VENDOR_DIRECT_RFQ_GATEWAY_MAILBOX || env.VENDOR_EMAIL_GATEWAY_MAILBOX || 'INBOX').trim(),
    pollIntervalMs: Math.max(
      Number(
        env.VENDOR_DIRECT_RFQ_GATEWAY_POLL_MS ||
        env.VENDOR_EMAIL_GATEWAY_POLL_MS ||
        env.EMAIL_GATEWAY_POLL_MS ||
        EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS
      ),
      EMAIL_GATEWAY_CONFIG.MIN_POLL_MS
    ),
    maxPerPoll: Math.max(
      Number(
        env.VENDOR_DIRECT_RFQ_GATEWAY_MAX_PER_POLL ||
        env.VENDOR_EMAIL_GATEWAY_MAX_PER_POLL ||
        env.EMAIL_GATEWAY_MAX_PER_POLL ||
        EMAIL_GATEWAY_CONFIG.DEFAULT_MAX_PER_POLL
      ),
      1
    ),
    allowedSenders: splitList(
      env.VENDOR_DIRECT_RFQ_GATEWAY_ALLOWED_SENDERS ||
      env.VENDOR_EMAIL_GATEWAY_ALLOWED_SENDERS ||
      env.EMAIL_GATEWAY_ALLOWED_SENDERS
    ),
    allowedDomains: splitList(
      env.VENDOR_DIRECT_RFQ_GATEWAY_ALLOWED_DOMAINS ||
      env.VENDOR_EMAIL_GATEWAY_ALLOWED_DOMAINS ||
      env.EMAIL_GATEWAY_ALLOWED_DOMAINS
    ),
    // Hole 2 fix: vendor mailbox must NEVER inherit EMAIL_GATEWAY_AUTO_REGISTER or
    // auto-register unregistered senders as buyers.
    autoRegisterUnregisteredBuyers: false,
    isVendorMailbox: true,
    mailboxChannel: VENDOR_MAILBOX_CHANNELS.DIRECT,
    isInviteOnlyMailbox: false,
    labelProcessed: (
      env.VENDOR_DIRECT_RFQ_GMAIL_LABEL_PROCESSED ||
      env.VENDOR_GMAIL_LABEL_PROCESSED ||
      env.GMAIL_LABEL_PROCESSED ||
      EMAIL_GATEWAY_CONFIG.LABEL_PROCESSED
    ).trim(),
    labelError: (
      env.VENDOR_DIRECT_RFQ_GMAIL_LABEL_ERROR ||
      env.VENDOR_GMAIL_LABEL_ERROR ||
      env.GMAIL_LABEL_ERROR ||
      EMAIL_GATEWAY_CONFIG.LABEL_ERROR
    ).trim(),
  };
}

/**
 * Configuration for the network invite-only vendor mailbox (VENDOR_INVITE_EMAIL_ADDRESS).
 * Replies received here never create quotations; instead they redirect vendors to the portal.
 */
function resolveVendorInviteConfig(env = process.env) {
  const splitList = (value) =>
    String(value || '')
      .split(',')
      .map((entry) => entry.trim().toLowerCase())
      .filter(Boolean);

  return {
    enabled: String(
      env.VENDOR_INVITE_GATEWAY_ENABLED !== undefined
        ? env.VENDOR_INVITE_GATEWAY_ENABLED
        : (env.EMAIL_GATEWAY_ENABLED || 'true')
    ).toLowerCase() === 'true',
    user: (
      env.VENDOR_INVITE_GATEWAY_USER ||
      env.VENDOR_INVITE_EMAIL_ADDRESS ||
      ''
    ).trim(),
    address: (env.VENDOR_INVITE_EMAIL_ADDRESS || '').trim(),
    mailbox: (env.VENDOR_INVITE_GATEWAY_MAILBOX || env.VENDOR_EMAIL_GATEWAY_MAILBOX || 'INBOX').trim(),
    pollIntervalMs: Math.max(
      Number(
        env.VENDOR_INVITE_GATEWAY_POLL_MS ||
        env.VENDOR_EMAIL_GATEWAY_POLL_MS ||
        env.EMAIL_GATEWAY_POLL_MS ||
        EMAIL_GATEWAY_CONFIG.DEFAULT_POLL_MS
      ),
      EMAIL_GATEWAY_CONFIG.MIN_POLL_MS
    ),
    maxPerPoll: Math.max(
      Number(
        env.VENDOR_INVITE_GATEWAY_MAX_PER_POLL ||
        env.VENDOR_EMAIL_GATEWAY_MAX_PER_POLL ||
        env.EMAIL_GATEWAY_MAX_PER_POLL ||
        EMAIL_GATEWAY_CONFIG.DEFAULT_MAX_PER_POLL
      ),
      1
    ),
    allowedSenders: splitList(
      env.VENDOR_INVITE_GATEWAY_ALLOWED_SENDERS ||
      env.VENDOR_EMAIL_GATEWAY_ALLOWED_SENDERS ||
      env.EMAIL_GATEWAY_ALLOWED_SENDERS
    ),
    allowedDomains: splitList(
      env.VENDOR_INVITE_GATEWAY_ALLOWED_DOMAINS ||
      env.VENDOR_EMAIL_GATEWAY_ALLOWED_DOMAINS ||
      env.EMAIL_GATEWAY_ALLOWED_DOMAINS
    ),
    autoRegisterUnregisteredBuyers: false,
    isVendorMailbox: true,
    mailboxChannel: VENDOR_MAILBOX_CHANNELS.INVITE,
    isInviteOnlyMailbox: true,
    labelProcessed: (
      env.VENDOR_INVITE_GMAIL_LABEL_PROCESSED ||
      env.VENDOR_GMAIL_LABEL_PROCESSED ||
      env.GMAIL_LABEL_PROCESSED ||
      EMAIL_GATEWAY_CONFIG.LABEL_PROCESSED
    ).trim(),
    labelError: (
      env.VENDOR_INVITE_GMAIL_LABEL_ERROR ||
      env.VENDOR_GMAIL_LABEL_ERROR ||
      env.GMAIL_LABEL_ERROR ||
      EMAIL_GATEWAY_CONFIG.LABEL_ERROR
    ).trim(),
  };
}

function resolveVendorConfigs(env = process.env) {
  return [resolveVendorConfig(env), resolveVendorInviteConfig(env)];
}

/** True when enough is configured to attempt a connection. */
function isConfigured(config = resolveConfig()) {
  // Each mailbox has its own Gmail API identity (buyer: GMAIL_*, vendor direct:
  // VENDOR_GMAIL_*, vendor invite: VENDOR_INVITE_GMAIL_*) — checking the wrong one
  // would misreport readiness.
  if (!config.isVendorMailbox) {
    return mailerService.isGmailApiConfigured();
  }
  if (config.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE || config.isInviteOnlyMailbox === true) {
    return typeof mailerService.isVendorInviteGmailApiConfigured === 'function'
      ? mailerService.isVendorInviteGmailApiConfigured()
      : false;
  }
  return mailerService.isVendorGmailApiConfigured(VENDOR_MAILBOX_CHANNELS.DIRECT);
}

/**
 * Catch a misconfiguration that cannot be diagnosed from the API error.
 * Returns a message, or null when nothing is obviously wrong. Reserved for
 * a future Gmail-API-specific check (e.g. insufficient scope); nothing to
 * catch here today since isConfigured() already reports missing credentials.
 */
function describeConfigurationFault() {
  return null;
}

/**
 * Which of the four states the panel should show.
 *
 * A configuration fault counts as a connection error even before a connection has
 * been attempted, because the outcome is already known and the buyer needs to be
 * told the gateway is not going to work.
 */
function resolveConnectionState(config, { lastError, watching } = {}) {
  if (!emailGateway.isConfigured(config)) return EMAIL_GATEWAY_STATE.NOT_CONFIGURED;
  if (emailGateway.describeConfigurationFault(config)) return EMAIL_GATEWAY_STATE.CONNECTION_ERROR;
  if (!config.enabled) return EMAIL_GATEWAY_STATE.SWITCHED_OFF;
  if (lastError) return EMAIL_GATEWAY_STATE.CONNECTION_ERROR;
  if (watching) return EMAIL_GATEWAY_STATE.ACTIVE_LISTENING;
  return EMAIL_GATEWAY_STATE.SWITCHED_OFF;
}

/**
 * May a requisition from this address be ingested?
 *
 * Order matters. An explicit sender allow-list, when set, is the whole rule — that
 * is the tightest configuration and it should not be widened by the account lookup
 * below. Otherwise the address must belong to a buyer account, optionally narrowed
 * further to a set of domains.
 *
 * Returns `{ allowed, reason, buyerAccount }`. `buyerAccount` is needed by the
 * caller regardless, to scope the RFQ.
 */

/**
 * Normalizes email addresses from various formats (string, array of strings, array of objects).
 * Strips whitespace, casefolds to lowercase, and filters out non-email strings.
 */
function normalizeRecipientList(input) {
  if (!input) return [];
  const rawList = Array.isArray(input)
    ? input
    : (typeof input === 'string' ? input.split(/[,;]/) : [input]);

  const seen = new Set();
  const result = [];

  for (const item of rawList) {
    if (!item) continue;
    let entries = [];
    if (typeof item === 'string') {
      entries = item.split(/[,;]/).map((s) => s.trim().toLowerCase());
    } else if (typeof item === 'object') {
      const addr = String(item.address || item.value || item.email || '').trim().toLowerCase();
      entries = addr.split(/[,;]/).map((s) => s.trim().toLowerCase());
    }
    for (let addr of entries) {
      if (!addr) continue;
      const bracketMatch = addr.match(/<([^>]+)>/);
      if (bracketMatch) {
        addr = bracketMatch[1].trim().toLowerCase();
      }
      if (addr && addr.includes('@') && !seen.has(addr)) {
        seen.add(addr);
        result.push(addr);
      }
    }
  }
  return result;
}

function normalizeSingleMailbox(value) {
  if (!value) return '';
  const bracketMatch = String(value).match(/<\s*([^<>]+)\s*>/);
  return (bracketMatch ? bracketMatch[1] : String(value)).trim().toLowerCase();
}

function collectRecipientAddresses(message) {
  if (!message || typeof message !== 'object') return [];
  const fields = [
    message.toAddresses,
    message.toAddress,
    message.to,
    message.deliveredTo,
    message.originalTo,
    message.headers?.['delivered-to'],
    message.headers?.['x-original-to'],
  ];
  const flattened = [];
  for (const val of fields) {
    if (Array.isArray(val)) flattened.push(...val);
    else if (val) flattened.push(val);
  }
  return normalizeRecipientList(flattened);
}

/**
 * Strict buyer mailbox allowlist: ONLY mail addressed explicitly to the buyer
 * requisition intake address (rfq@procucev.com) and NOT originating from the
 * vendor poller or targeting non-buyer mailboxes (invitations@procucev.com,
 * gmtrfq@procucev.com) is permitted to create a Buyer RFQ or auto-register.
 */
function isStrictBuyerRfqMailbox(message, config = {}) {
  if (config?.isVendorMailbox === true) {
    return false;
  }

  const recipients = collectRecipientAddresses(message);

  const allowedBuyerMailbox =
    normalizeSingleMailbox(process.env.EMAIL_GATEWAY_ADDRESS || STRICT_BUYER_RFQ_MAILBOX) ||
    STRICT_BUYER_RFQ_MAILBOX;

  const blockedMailboxes = new Set([
    ...NON_BUYER_MAILBOX_BLOCKLIST.map(normalizeSingleMailbox),
    normalizeSingleMailbox(STRICT_VENDOR_INVITATION_MAILBOX),
    normalizeSingleMailbox(process.env.VENDOR_INVITE_EMAIL_ADDRESS),
    normalizeSingleMailbox(process.env.VENDOR_INVITE_GATEWAY_USER),
    normalizeSingleMailbox(process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS),
    normalizeSingleMailbox(process.env.VENDOR_DIRECT_RFQ_GATEWAY_USER),
  ].filter(Boolean));
  blockedMailboxes.delete(allowedBuyerMailbox);

  if (recipients.some((addr) => blockedMailboxes.has(addr))) {
    return false;
  }

  return recipients.includes(allowedBuyerMailbox);
}

function isGatewayOrSystemEmail(email, config = {}) {
  if (!email) return true;
  const lower = String(email).trim().toLowerCase();
  const gatewayAddresses = [
    config.address,
    config.user,
    process.env.EMAIL_GATEWAY_USER,
    process.env.EMAIL_GATEWAY_ADDRESS,
    process.env.SMTP_USER,
    process.env.SMTP_FROM,
    process.env.GMAIL_SENDER_EMAIL,
    process.env.VENDOR_INVITE_EMAIL_ADDRESS,
    process.env.VENDOR_INVITE_GATEWAY_USER,
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS,
    process.env.VENDOR_DIRECT_RFQ_GATEWAY_USER,
    process.env.VENDOR_SMTP_FROM,
    process.env.QUOTE_ALERT_GMAIL_SENDER_EMAIL,
  ]
    .filter(Boolean)
    .map((a) => {
      const match = String(a).match(/<([^>]+)>/);
      return (match ? match[1] : a).trim().toLowerCase();
    });

  if (gatewayAddresses.includes(lower)) return true;
  if (isSystemOrAutomatedSender(lower)) return true;
  return false;
}

/**
 * True when `email` belongs to the configured internal trusted-forwarder list
 * (e.g. invitations@procucev.com / invitations@procucev.store) allowed to forward
 * buyer requisitions to rfq@procucev.com with the buyer email in CC.
 */
function isTrustedForwarderAddress(email, config) {
  const normalized = normalizeSingleMailbox(email);
  if (!normalized) return false;
  const configured = config?.trustedForwarders || resolveConfig().trustedForwarders;
  return configured.map(normalizeSingleMailbox).includes(normalized);
}

/**
 * Extracts normalized, non-gateway, non-system CC recipient emails for a message.
 */
function collectForwarderCcCandidates(message, config) {
  const senderAddress = normalizeSingleMailbox(message?.fromAddress);
  const toSet = new Set(collectRecipientAddresses(message));
  const rawCcList = [
    ...(Array.isArray(message?.ccAddresses) ? message.ccAddresses : []),
    ...(Array.isArray(message?.cc) ? message.cc : (message?.cc ? [message.cc] : [])),
  ];
  return normalizeRecipientList(rawCcList).filter(
    (addr) =>
      addr !== senderAddress &&
      !toSet.has(addr) &&
      !isGatewayOrSystemEmail(addr, config) &&
      !isTrustedForwarderAddress(addr, config)
  );
}

/**
 * True only when a trusted internal forwarder sends a non-automated, non-notice
 * email directly to the buyer RFQ mailbox with at least one eligible buyer in CC.
 */
function hasTrustedForwarderBuyerContext(message, config) {
  if (!message || config?.isVendorMailbox === true) return false;
  if (!isTrustedForwarderAddress(message.fromAddress, config)) return false;
  if (message.automatedReason || isBounceOrAutoReplyMessage(message) || isOwnNoticeSubject(message.subject)) {
    return false;
  }
  if (!isStrictBuyerRfqMailbox(message, config)) return false;
  return collectForwarderCcCandidates(message, config).length > 0;
}

function trustedForwarderDenied(reason, forwardedByEmail, extra = {}) {
  return {
    allowed: false,
    reason,
    scenario: EMAIL_RFQ_SCENARIOS.TRUSTED_FORWARDER_CC,
    primaryBuyerAccount: null,
    sharedBuyerAccounts: [],
    sharedBuyerAccountIds: [],
    sharedBuyerEmails: [],
    shouldAutoRegisterSender: false,
    isTrustedForwarder: true,
    forwardedByEmail,
    ...extra,
  };
}

/**
 * Look up a registered buyer account by email address.
 * An account is considered "registered" if it exists in storeService or identity DB
 * and is NOT an unverified auto-registered placeholder waiting for initial onboarding.
 */
async function resolveRegisteredBuyerAccount(email) {
  if (!email) return null;
  const address = String(email).trim().toLowerCase();
  if (!address || !address.includes('@')) return null;

  let account = await storeService.getBuyerAccountByEmail(address);
  if (!account) {
    const linked = await linkExistingIdentityBuyer(address);
    if (linked && linked.buyerAccount) {
      account = linked.buyerAccount;
    }
  }

  if (!account) return null;

  const isPendingOnboarding = Boolean(
    account.status === 'PENDING_ONBOARDING' ||
    account.onboardingRequired === true ||
    account.tempPasswordRequired === true ||
    account.isAutoRegistered === true
  );

  return isPendingOnboarding ? null : account;
}

/**
 * Resolves the buyer attribution and multi-buyer routing for an inbound email.
 * Evaluates TO sender and CC recipients across the 4 business scenarios:
 *
 * 1. Registered Buyer in CC: Handled when TO is unregistered but CC is registered.
 * 2. Registered TO + Registered CC: Creates one logical shared RFQ accessible to both.
 * 3. Unregistered TO + Registered CC: Creates RFQ only under registered CC buyer.
 * 4. Unregistered TO + Unregistered CC: Follows existing unregistered flow for TO only.
 *
 * @param {Object} message The parsed email message
 * @param {Object} config The email gateway configuration
 * @param {Object|null} preloadedSenderAccount Optional preloaded account for sender
 * @returns {Promise<Object>} Attribution result object
 */
async function resolveMultiBuyerAttribution(message, config = resolveConfig(), preloadedSenderAccount = undefined) {
  const senderAddress = String(message?.fromAddress || '').trim().toLowerCase();

  const rawToList = [
    ...(Array.isArray(message?.toAddresses) ? message.toAddresses : []),
    ...(message?.toAddress ? [message.toAddress] : []),
    ...(message?.to ? [message.to] : []),
  ];
  const toRecipients = normalizeRecipientList(rawToList).filter(
    (addr) => addr !== senderAddress && !isGatewayOrSystemEmail(addr, config)
  );

  const rawCcList = [
    ...(Array.isArray(message?.ccAddresses) ? message.ccAddresses : []),
    ...(Array.isArray(message?.cc) ? message.cc : [message?.cc]),
  ];
  const ccRecipients = normalizeRecipientList(rawCcList).filter(
    (addr) => addr !== senderAddress && !toRecipients.includes(addr) && !isGatewayOrSystemEmail(addr, config)
  );

  const allowedSenders = Array.isArray(config?.allowedSenders) ? config.allowedSenders : [];
  const allowedDomains = Array.isArray(config?.allowedDomains) ? config.allowedDomains : [];
  const isTrustedForwarderSender =
    config?.isVendorMailbox !== true &&
    isTrustedForwarderAddress(senderAddress, config);

  if (!isTrustedForwarderSender && allowedSenders.length > 0 && !allowedSenders.includes(senderAddress)) {
    return {
      allowed: false,
      reason: EMAIL_GATEWAY_MESSAGES.SENDER_NOT_LISTED.replace('{address}', senderAddress),
      scenario: null,
      primaryBuyerAccount: null,
      sharedBuyerAccounts: [],
      sharedBuyerAccountIds: [],
      sharedBuyerEmails: [],
      shouldAutoRegisterSender: false,
    };
  }

  if (!isTrustedForwarderSender && allowedDomains.length > 0) {
    const domain = senderAddress.split('@')[1] || '';
    if (!allowedDomains.includes(domain)) {
      return {
        allowed: false,
        reason: EMAIL_GATEWAY_MESSAGES.DOMAIN_NOT_LISTED.replace('{domain}', domain || senderAddress),
        scenario: null,
        primaryBuyerAccount: null,
        sharedBuyerAccounts: [],
        sharedBuyerAccountIds: [],
        sharedBuyerEmails: [],
        shouldAutoRegisterSender: false,
      };
    }
  }

  let senderAccount = null;
  if (!isTrustedForwarderSender) {
    senderAccount = preloadedSenderAccount !== undefined
      ? preloadedSenderAccount
      : (await storeService.getBuyerAccountByEmail(senderAddress));

    if (!senderAccount) {
      const linked = await linkExistingIdentityBuyer(senderAddress);
      if (linked && linked.buyerAccount) {
        senderAccount = linked.buyerAccount;
      }
    }
  }

  const isSenderRegistered = Boolean(
    senderAccount &&
    !senderAccount.isAutoRegistered &&
    senderAccount.status !== 'PENDING_ONBOARDING' &&
    !senderAccount.onboardingRequired &&
    !senderAccount.tempPasswordRequired
  );

  const registeredCcBuyers = [];
  for (const ccEmail of ccRecipients) {
    const ccAccount = await resolveRegisteredBuyerAccount(ccEmail);
    if (ccAccount && (!senderAccount || ccAccount.id !== senderAccount.id)) {
      if (!registeredCcBuyers.some((b) => b.id === ccAccount.id)) {
        registeredCcBuyers.push(ccAccount);
      }
    }
  }

  // Scenario 2: Registered TO + Registered CC
  if (isSenderRegistered && registeredCcBuyers.length > 0) {
    return {
      allowed: true,
      reason: null,
      scenario: EMAIL_RFQ_SCENARIOS.REGISTERED_TO_REGISTERED_CC,
      primaryBuyerAccount: senderAccount,
      sharedBuyerAccounts: registeredCcBuyers,
      sharedBuyerAccountIds: registeredCcBuyers.map((b) => b.id),
      sharedBuyerEmails: registeredCcBuyers.map((b) => b.corporateEmail).filter(Boolean),
      isSharedRfq: true,
      shouldAutoRegisterSender: false,
      authorisation: {
        allowed: true,
        reason: null,
        buyerAccount: senderAccount,
        isOnboardingPending: false,
        tempPassword: null,
      },
      eligibleNotificationRecipients: [
        { email: senderAccount.corporateEmail || senderAddress, buyer: senderAccount, isPrimary: true },
        ...registeredCcBuyers.map((b) => ({ email: b.corporateEmail, buyer: b, isPrimary: false })),
      ],
      senderAddress,
      toAddresses: toRecipients,
      ccAddresses: ccRecipients,
    };
  }

  // Scenario 3 (and 1): Unregistered TO + Registered CC
  if (!isSenderRegistered && registeredCcBuyers.length > 0) {
    const primaryCcBuyer = registeredCcBuyers[0];
    const additionalCcBuyers = registeredCcBuyers.slice(1);
    return {
      allowed: true,
      reason: null,
      scenario: EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_REGISTERED_CC,
      primaryBuyerAccount: primaryCcBuyer,
      sharedBuyerAccounts: additionalCcBuyers,
      sharedBuyerAccountIds: additionalCcBuyers.map((b) => b.id),
      sharedBuyerEmails: additionalCcBuyers.map((b) => b.corporateEmail).filter(Boolean),
      isSharedRfq: additionalCcBuyers.length > 0,
      shouldAutoRegisterSender: false,
      ...(isTrustedForwarderSender ? { isTrustedForwarder: true, forwardedByEmail: senderAddress } : {}),
      authorisation: {
        allowed: true,
        reason: null,
        buyerAccount: primaryCcBuyer,
        isOnboardingPending: false,
        tempPassword: null,
      },
      eligibleNotificationRecipients: [
        { email: primaryCcBuyer.corporateEmail, buyer: primaryCcBuyer, isPrimary: true },
        ...additionalCcBuyers.map((b) => ({ email: b.corporateEmail, buyer: b, isPrimary: false })),
      ],
      senderAddress: isTrustedForwarderSender ? (primaryCcBuyer.corporateEmail || senderAddress) : senderAddress,
      toAddresses: toRecipients,
      ccAddresses: ccRecipients,
    };
  }

  // Scenario 3b: Trusted internal forwarder (e.g. invitations@procucev.com) -> rfq@procucev.com
  // with an unregistered or pending-onboarding buyer email in CC.
  if (isTrustedForwarderSender && registeredCcBuyers.length === 0) {
    const ccCandidates = ccRecipients.filter((addr) => !isTrustedForwarderAddress(addr, config));
    if (
      !isStrictBuyerRfqMailbox(message, config) ||
      message?.automatedReason ||
      ccCandidates.length === 0 ||
      config?.autoRegisterUnregisteredBuyers === false
    ) {
      return trustedForwarderDenied(
        EMAIL_GATEWAY_MESSAGES.TRUSTED_FORWARDER_NO_CC_BUYER.replace('{address}', senderAddress),
        senderAddress
      );
    }

    let primaryCcEmail = null;
    for (const candidate of ccCandidates) {
      const candidateVendor = await emailGateway.resolveVendorFromEmail(candidate, null).catch(() => null);
      if (!candidateVendor) {
        primaryCcEmail = candidate;
        break;
      }
    }

    if (!primaryCcEmail) {
      return trustedForwarderDenied(EMAIL_GATEWAY_MESSAGES.EXISTING_VENDOR_BLOCKED, senderAddress);
    }

    if (allowedSenders.length > 0 && !allowedSenders.includes(primaryCcEmail)) {
      return trustedForwarderDenied(
        EMAIL_GATEWAY_MESSAGES.SENDER_NOT_LISTED.replace('{address}', primaryCcEmail),
        senderAddress
      );
    }

    if (allowedDomains.length > 0) {
      const ccDomain = primaryCcEmail.split('@')[1] || '';
      if (!allowedDomains.includes(ccDomain)) {
        return trustedForwarderDenied(
          EMAIL_GATEWAY_MESSAGES.DOMAIN_NOT_LISTED.replace('{domain}', ccDomain),
          senderAddress
        );
      }
    }

    const onboardResult = await emailGateway.getOrCreateBuyerAccount(primaryCcEmail, {
      isStrictBuyerMailbox: true,
    });
    if (onboardResult?.blocked) {
      return trustedForwarderDenied(
        onboardResult.reason === 'existing_vendor'
          ? EMAIL_GATEWAY_MESSAGES.EXISTING_VENDOR_BLOCKED
          : EMAIL_GATEWAY_MESSAGES.SKIPPED_NON_BUYER_MAILBOX,
        senderAddress,
        { blocked: true, blockReason: onboardResult.reason }
      );
    }
    return {
      allowed: true,
      reason: null,
      scenario: EMAIL_RFQ_SCENARIOS.TRUSTED_FORWARDER_CC,
      primaryBuyerAccount: onboardResult.buyerAccount,
      sharedBuyerAccounts: [],
      sharedBuyerAccountIds: [],
      sharedBuyerEmails: [],
      isSharedRfq: false,
      shouldAutoRegisterSender: true,
      isTrustedForwarder: true,
      forwardedByEmail: senderAddress,
      authorisation: {
        allowed: true,
        reason: null,
        buyerAccount: onboardResult.buyerAccount,
        isAutoRegistered: Boolean(onboardResult.isNew || onboardResult.isAutoRegistered),
        isOnboardingPending: Boolean(onboardResult.isNew || onboardResult.isOnboardingPending),
        tempPassword: onboardResult.tempPassword,
      },
      eligibleNotificationRecipients: [
        { email: primaryCcEmail, buyer: onboardResult.buyerAccount, isPrimary: true },
      ],
      senderAddress: primaryCcEmail,
      toAddresses: toRecipients,
      ccAddresses: ccRecipients,
    };
  }

  // Scenario 4: Unregistered TO + Unregistered CC
  if (!isSenderRegistered && registeredCcBuyers.length === 0) {
    const isDomainOrSenderRestricted =
      (allowedSenders.length > 0 && !allowedSenders.includes(senderAddress)) ||
      (allowedDomains.length > 0 && !allowedDomains.includes((senderAddress.split('@')[1] || '').toLowerCase())) ||
      !senderAddress;

    const senderVendorRecord = senderAddress
      ? await emailGateway.resolveVendorFromEmail(senderAddress, null).catch(() => null)
      : null;

    const isUnregisteredSender =
      isStrictBuyerRfqMailbox(message, config) &&
      !isDomainOrSenderRestricted &&
      !message?.automatedReason &&
      !isSystemOrAutomatedSender(senderAddress) &&
      !senderVendorRecord &&
      !config?.isVendorMailbox &&
      config?.autoRegisterUnregisteredBuyers !== false;

    if (!isUnregisteredSender) {
      return {
        allowed: false,
        reason: senderVendorRecord
          ? EMAIL_GATEWAY_MESSAGES.EXISTING_VENDOR_BLOCKED
          : EMAIL_GATEWAY_MESSAGES.SENDER_NO_ACCOUNT.replace('{address}', senderAddress),
        scenario: EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC,
        primaryBuyerAccount: null,
        sharedBuyerAccounts: [],
        sharedBuyerAccountIds: [],
        sharedBuyerEmails: [],
        shouldAutoRegisterSender: false,
      };
    }

    const onboardResult = await emailGateway.getOrCreateBuyerAccount(senderAddress, {
      isStrictBuyerMailbox: true,
    });
    if (onboardResult?.blocked) {
      return {
        allowed: false,
        reason: onboardResult.reason === 'existing_vendor'
          ? EMAIL_GATEWAY_MESSAGES.EXISTING_VENDOR_BLOCKED
          : EMAIL_GATEWAY_MESSAGES.SKIPPED_NON_BUYER_MAILBOX,
        scenario: EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC,
        primaryBuyerAccount: null,
        sharedBuyerAccounts: [],
        sharedBuyerAccountIds: [],
        sharedBuyerEmails: [],
        shouldAutoRegisterSender: false,
        blocked: true,
        blockReason: onboardResult.reason,
      };
    }
    return {
      allowed: true,
      reason: null,
      scenario: EMAIL_RFQ_SCENARIOS.UNREGISTERED_TO_UNREGISTERED_CC,
      primaryBuyerAccount: onboardResult.buyerAccount,
      sharedBuyerAccounts: [],
      sharedBuyerAccountIds: [],
      sharedBuyerEmails: [],
      isSharedRfq: false,
      shouldAutoRegisterSender: true,
      authorisation: {
        allowed: true,
        reason: null,
        buyerAccount: onboardResult.buyerAccount,
        isAutoRegistered: Boolean(onboardResult.isNew || onboardResult.isAutoRegistered),
        isOnboardingPending: Boolean(onboardResult.isNew || onboardResult.isOnboardingPending),
        tempPassword: onboardResult.tempPassword,
      },
      eligibleNotificationRecipients: [
        { email: senderAddress, buyer: onboardResult.buyerAccount, isPrimary: true },
      ],
      senderAddress,
      toAddresses: toRecipients,
      ccAddresses: ccRecipients,
    };
  }

  // Baseline Scenario: Registered TO + Unregistered CC (or no CC)
  return {
    allowed: true,
    reason: null,
    scenario: EMAIL_RFQ_SCENARIOS.REGISTERED_TO_ONLY,
    primaryBuyerAccount: senderAccount,
    sharedBuyerAccounts: [],
    sharedBuyerAccountIds: [],
    sharedBuyerEmails: [],
    isSharedRfq: false,
    shouldAutoRegisterSender: false,
    authorisation: {
      allowed: true,
      reason: null,
      buyerAccount: senderAccount,
      isOnboardingPending: false,
      tempPassword: null,
    },
    eligibleNotificationRecipients: [
      { email: senderAccount.corporateEmail || senderAddress, buyer: senderAccount, isPrimary: true },
    ],
    senderAddress,
    toAddresses: toRecipients,
    ccAddresses: ccRecipients,
  };
}

async function resolveSenderAuthorisation(fromAddress, config = resolveConfig(), preloadedBuyerAccount = undefined) {
  const address = String(fromAddress || '').trim().toLowerCase();
  if (!address) {
    return { allowed: false, reason: EMAIL_GATEWAY_MESSAGES.SENDER_MISSING, buyerAccount: null };
  }

  const buyerAccount = preloadedBuyerAccount !== undefined
    ? preloadedBuyerAccount
    : ((await storeService.getBuyerAccountByEmail(address)) || null);
  const allowedSenders = Array.isArray(config && config.allowedSenders) ? config.allowedSenders : [];
  const allowedDomains = Array.isArray(config && config.allowedDomains) ? config.allowedDomains : [];

  const isOnboardingPending = Boolean(
    buyerAccount &&
    (buyerAccount.status === 'PENDING_ONBOARDING' ||
      buyerAccount.onboardingRequired === true ||
      buyerAccount.tempPasswordRequired === true ||
      buyerAccount.isAutoRegistered === true)
  );

  let tempPassword = null;
  if (isOnboardingPending) {
    // Always generate a fresh password while the buyer is still PENDING_ONBOARDING,
    // so every subsequent RFQ email carries a valid, up-to-date credential.
    let idUser = null;
    try {
      idUser = await identityQueries.findUserByEmail(address);
    } catch (err) {
      logger.warn('Failed to query identity user in resolveSenderAuthorisation', { address, error: err.message }, 'EMAIL_GATEWAY');
    }
    // A login that has finished onboarding holds the buyer's real password:
    // never overwrite it or mail out a fresh one.
    if (!hasCompletedIdentity(idUser)) {
      tempPassword = storeService._generateTempPassword();
      try {
        await identityQueries.updateUserPassword(address, tempPassword);
      } catch (pwErr) {
        logger.warn('Failed to persist fresh temp password in resolveSenderAuthorisation', { address, error: pwErr.message }, 'EMAIL_GATEWAY');
        // Fall back to the stored password rather than sending nothing.
        if (idUser && isIdentityOnboardingPending(idUser)) {
          tempPassword = idUser.password || tempPassword;
        }
      }
    }
  }

  if (allowedSenders.length > 0) {
    if (!allowedSenders.includes(address)) {
      return {
        allowed: false,
        reason: EMAIL_GATEWAY_MESSAGES.SENDER_NOT_LISTED.replace('{address}', address),
        buyerAccount,
        isOnboardingPending,
        tempPassword,
      };
    }
    // Still needs an owning account: an RFQ with no buyerAccountId is invisible.
    if (!buyerAccount) {
      return {
        allowed: false,
        reason: EMAIL_GATEWAY_MESSAGES.SENDER_NO_ACCOUNT.replace('{address}', address),
        buyerAccount: null,
      };
    }
    return { allowed: true, reason: null, buyerAccount, isOnboardingPending, tempPassword };
  }

  if (allowedDomains.length > 0) {
    const domain = address.split('@')[1] || '';
    if (!allowedDomains.includes(domain)) {
      return {
        allowed: false,
        reason: EMAIL_GATEWAY_MESSAGES.DOMAIN_NOT_LISTED.replace('{domain}', domain || address),
        buyerAccount,
        isOnboardingPending,
        tempPassword,
      };
    }
  }

  if (!buyerAccount) {
    return {
      allowed: false,
      reason: EMAIL_GATEWAY_MESSAGES.SENDER_NO_ACCOUNT.replace('{address}', address),
      buyerAccount: null,
    };
  }

  return { allowed: true, reason: null, buyerAccount, isOnboardingPending, tempPassword };
}

/** Is this identity login still waiting on its first sign-in (temp password)? */
function isIdentityOnboardingPending(idUser) {
  return Boolean(idUser && (idUser.verificationStatus === 'PENDING_ONBOARDING' || idUser.resetPasswordRequired));
}

/** Does a login exist that has finished onboarding, i.e. holds a real password? */
function hasCompletedIdentity(idUser) {
  return Boolean(idUser) && !isIdentityOnboardingPending(idUser);
}

/**
 * Resolve the buyer account for a sender whose onboarded buyer login exists
 * but who has no buyer_accounts row, exactly as their first sign-in would
 * (storeService.ensureBuyerAccountForUser). Null when that does not apply.
 */
async function linkExistingIdentityBuyer(email) {
  let idUser = null;
  try {
    idUser = await identityQueries.findUserByEmail(email);
  } catch (err) {
    logger.warn('Failed to look up identity user in linkExistingIdentityBuyer', { email, error: err.message }, 'EMAIL_GATEWAY');
    return null;
  }
  if (!hasCompletedIdentity(idUser) || idUser.role !== 'buyer') return null;

  const buyerAccount = await storeService.ensureBuyerAccountForUser({
    id: idUser.id,
    sub: idUser.id,
    email: idUser.email || email,
    role: 'buyer',
    name: idUser.name,
    orgId: idUser.orgId,
    orgName: idUser.orgName,
    phone: idUser.mobile,
  });
  if (!buyerAccount) return null;

  logger.info(
    `Linked existing buyer login for sender ${email}; no onboarding credentials issued`,
    { buyerAccountId: buyerAccount.id },
    'EMAIL_GATEWAY'
  );
  return { buyerAccount, isNew: false, isOnboardingPending: false, tempPassword: null, user: idUser };
}

const inFlightBuyerRegistrations = new Map();

/**
 * Concurrency-safe retrieval or autonomous creation of a buyer account for an unregistered sender.
 */
async function getOrCreateBuyerAccount(email, { isStrictBuyerMailbox = false } = {}) {
  const normEmail = String(email || '').trim().toLowerCase();
  if (!normEmail) {
    throw new Error('Email address is required for buyer onboarding.');
  }

  // Hole 3 defense-in-depth: never auto-create buyer accounts outside rfq@procucev.com
  if (isStrictBuyerMailbox !== true) {
    logger.warn('Blocked buyer account creation from non-buyer mailbox path', {
      email: normEmail,
      isStrictBuyerMailbox,
    }, 'EMAIL_GATEWAY');
    return {
      blocked: true,
      reason: 'non_buyer_mailbox',
      buyerAccount: null,
      isNew: false,
      isOnboardingPending: false,
      tempPassword: null,
    };
  }

  // Hole 3 guard: check vendors table BEFORE buyer creation (covers CM-added/bulk/GraphQL
  // vendors that have a `vendors` row even when the identity `"user"` row is missing).
  const checkExistingVendor = async () => {
    const inMemoryVendor = storeService.getVendorById(normEmail, 'all');
    if (inMemoryVendor) return inMemoryVendor;
    if (typeof domainQueries.getVendorByEmailFromDB === 'function') {
      const dbVendor = await domainQueries.getVendorByEmailFromDB(normEmail).catch(() => null);
      if (dbVendor) return dbVendor;
    }
    return null;
  };

  const resolvePendingTempPassword = async (account) => {
    const isPending = Boolean(
      account &&
      (account.status === 'PENDING_ONBOARDING' ||
        account.onboardingRequired === true ||
        account.tempPasswordRequired === true ||
        account.isAutoRegistered === true)
    );
    let tempPassword = null;
    if (isPending) {
      // Always generate a fresh password for every subsequent RFQ email while
      // the buyer is still PENDING_ONBOARDING. This ensures the buyer always
      // receives a valid, up-to-date credential with each new RFQ notification
      // until they complete onboarding (set their own password / verify profile).
      let idUser = null;
      try {
        idUser = await identityQueries.findUserByEmail(normEmail);
      } catch (err) {
        logger.warn('Failed to resolve identity user in getOrCreateBuyerAccount', { email: normEmail, error: err.message }, 'EMAIL_GATEWAY');
      }
      if (!hasCompletedIdentity(idUser)) {
        // Always mint a new password so each re-send carries a fresh credential.
        tempPassword = storeService._generateTempPassword();
        try {
          await identityQueries.updateUserPassword(normEmail, tempPassword);
        } catch (pwErr) {
          logger.warn('Failed to persist fresh temp password in getOrCreateBuyerAccount', { email: normEmail, error: pwErr.message }, 'EMAIL_GATEWAY');
          // Fall back to the stored password rather than sending nothing.
          if (idUser && isIdentityOnboardingPending(idUser)) {
            tempPassword = idUser.password || tempPassword;
          }
        }
      }
    }
    return { isPending, tempPassword };
  };

  // 1. Check if sender already exists in vendors (block before buyer lookup/creation)
  const existingVendorBeforeLock = await checkExistingVendor();
  if (existingVendorBeforeLock) {
    logger.warn('Blocked vendor email from getOrCreateBuyerAccount (vendors match)', {
      email: normEmail,
      vendorId: existingVendorBeforeLock.id || null,
    }, 'EMAIL_GATEWAY');
    return {
      blocked: true,
      reason: 'existing_vendor',
      buyerAccount: null,
      isNew: false,
      isOnboardingPending: false,
      tempPassword: null,
    };
  }

  // 2. Check if already exists in storeService
  let existing = await storeService.getBuyerAccountByEmail(normEmail);
  if (existing) {
    const { isPending, tempPassword } = await resolvePendingTempPassword(existing);
    return { buyerAccount: existing, isNew: false, isOnboardingPending: isPending, tempPassword };
  }

  // 3. Concurrency lock per email
  if (inFlightBuyerRegistrations.has(normEmail)) {
    return await inFlightBuyerRegistrations.get(normEmail);
  }

  const creationPromise = (async () => {
    // Re-check vendors and existing buyer account after acquiring promise
    const vendorDuringLock = await checkExistingVendor();
    if (vendorDuringLock) {
      logger.warn('Blocked vendor email inside getOrCreateBuyerAccount lock (vendors match)', {
        email: normEmail,
        vendorId: vendorDuringLock.id || null,
      }, 'EMAIL_GATEWAY');
      return {
        blocked: true,
        reason: 'existing_vendor',
        buyerAccount: null,
        isNew: false,
        isOnboardingPending: false,
        tempPassword: null,
      };
    }

    existing = await storeService.getBuyerAccountByEmail(normEmail);
    if (existing) {
      const { isPending, tempPassword } = await resolvePendingTempPassword(existing);
      return { buyerAccount: existing, isNew: false, isOnboardingPending: isPending, tempPassword };
    }

    // A sender who already has a fully onboarded buyer login — typically a
    // bulk-imported buyer who has never signed in, so has no buyer_accounts
    // row yet — is not a new sign-up: give them the same account a login
    // would, and never mint or mail credentials.
    const linked = await linkExistingIdentityBuyer(normEmail);
    if (linked) return linked;

    const tempPassword = storeService._generateTempPassword();
    const displayName = normEmail.split('@')[0];
    const orgName = `${displayName} Enterprises`;

    // Create in identity database
    let userResult = null;
    try {
      userResult = await identityQueries.insertBuyerAccount({
        email: normEmail,
        password: tempPassword,
        phone: PLACEHOLDER_MOBILE_NUMBER,
        fullName: displayName,
        organizationName: orgName,
        resetPasswordRequired: true,
        verificationStatus: 'PENDING_ONBOARDING',
        createdBy: 'email-gateway-autonomous',
        sourceType: 'Email',
        isolateOrganization: true,
      });
    } catch (dbErr) {
      logger.error('Failed to create identity user for unregistered buyer', {
        error: dbErr,
        email: normEmail,
        operation: 'email-gateway-buyer-onboarding',
        retryable: pool.hasStorage(),
      }, 'EMAIL_GATEWAY');
      if (pool.hasStorage()) {
        throw new RetryableIngestionError(
          'Buyer identity storage is unavailable; the incoming request will be retried.',
          { message: { fromAddress: normEmail } }
        );
      }
    }

    if (pool.hasStorage() && (!userResult || !userResult.user || !userResult.user.id)) {
      logger.error('Buyer identity creation returned no durable user record', {
        email: normEmail,
        operation: 'email-gateway-buyer-onboarding',
        retryable: true,
      }, 'EMAIL_GATEWAY');
      throw new RetryableIngestionError(
        'Buyer identity storage returned no user record; the incoming request will be retried.',
        { message: { fromAddress: normEmail } }
      );
    }

    if (userResult && userResult.created === false && userResult.user && userResult.user.role === 'vendor') {
      logger.warn('Rejected vendor identity as an email-gateway buyer', {
        email: normEmail,
        userId: userResult.user.id,
        actualRole: userResult.user.role,
      }, 'EMAIL_GATEWAY');
      throw new Error('This sender address belongs to a vendor account and cannot create buyer RFQs.');
    }

    const userId = userResult?.user?.id || `buyer-user-${Date.now()}`;
    const orgId = userResult?.user?.orgId || `org-${Date.now()}`;

    // Create in buyer_accounts before RFQ processing. When configured storage
    // is unavailable, preserve the email for retry and do not invent an
    // isolate-only buyer identity that no future request can resolve.
    let newBuyerAccount;
    try {
      newBuyerAccount = await storeService.addBuyerAccountDurably({
        id: userId,
        organizationName: orgName,
        brandName: displayName,
        corporateEmail: normEmail,
        contactPerson: displayName,
        mobileNumber: `+91${PLACEHOLDER_MOBILE_NUMBER}`,
        organizationId: orgId,
        sourcingMode: 'mode_0',
        subscriptionPlan: 'free_trial',
        remainingFreeRFQs: BUYER_FREE_TRIAL_RFQ_CREDITS,
        status: 'PENDING_ONBOARDING',
        onboardingRequired: true,
        profileVerified: false,
        emailVerified: false,
        phoneVerified: false,
        tempPasswordRequired: true,
        isAutoRegistered: true,
        sourceType: 'Email',
        accountSource: 'Email',
      });
    } catch (accountError) {
      logger.error('Buyer identity exists but its buyer-account mirror could not be persisted', {
        error: accountError,
        email: normEmail,
        userId,
        operation: 'email-gateway-buyer-onboarding',
        retryable: true,
      }, 'EMAIL_GATEWAY');
      throw new RetryableIngestionError(
        'Buyer account storage is unavailable; the incoming request will be retried.',
        { message: { fromAddress: normEmail } }
      );
    }

    logger.info(
      `Autonomous buyer account created for unregistered sender ${normEmail}`,
      { buyerAccountId: newBuyerAccount.id, sourcingMode: newBuyerAccount.sourcingMode },
      'EMAIL_GATEWAY'
    );

    // insertBuyerAccount leaves an existing login untouched, so the password
    // generated above was never saved: mail the stored one only while that
    // login is itself still pending onboarding, otherwise mail none.
    let issuedPassword = tempPassword;
    if (userResult && userResult.created === false) {
      issuedPassword = isIdentityOnboardingPending(userResult.user) ? userResult.user.password || null : null;
    }

    return {
      buyerAccount: newBuyerAccount,
      isNew: true,
      isOnboardingPending: true,
      tempPassword: issuedPassword,
      user: userResult?.user || null,
    };
  })();

  inFlightBuyerRegistrations.set(normEmail, creationPromise);
  try {
    return await creationPromise;
  } finally {
    inFlightBuyerRegistrations.delete(normEmail);
  }
}

/**
 * Resolves the registered buyer's default delivery location (city, state, pincode)
 * dynamically from the validated buyer account or linked organization profile.
 */
async function resolveBuyerRegisteredLocation(buyerAccount) {
  if (!buyerAccount) {
    return { city: '', state: '', pincode: '' };
  }

  // 1. Direct fields on buyerAccount or linked organization object
  const org = buyerAccount.organization || {};
  let city = String(buyerAccount.city || buyerAccount.deliveryCity || org.city || '').trim();
  let state = String(buyerAccount.state || buyerAccount.deliveryState || org.state || '').trim();
  let pincode = String(buyerAccount.pincode || buyerAccount.zipCode || buyerAccount.deliveryPincode || org.pincode || org.zip_code || '').trim();
  let location = String(
    buyerAccount.location ||
    buyerAccount.deliveryLocation ||
    buyerAccount.primaryPlantLocation ||
    buyerAccount.street ||
    buyerAccount.address1 ||
    org.location ||
    org.deliveryLocation ||
    org.primaryPlantLocation ||
    org.address1 ||
    org.street ||
    ''
  ).trim();

  // 2. Query Neon PostgreSQL / D1 buyer profile if any location detail is missing
  const hasStorage = pool && (typeof pool.hasStorage === 'function' ? pool.hasStorage() : Boolean(pool.pool));
  const hasIdentifier = Boolean(buyerAccount.corporateEmail || buyerAccount.email || buyerAccount.id || buyerAccount.organizationId);

  if ((!city || !state || !pincode || !location) && hasStorage && hasIdentifier) {
    try {
      const email = String(buyerAccount.corporateEmail || buyerAccount.email || '').trim().toLowerCase();
      const res = await buyerProfileQueries.findProfileByIdentifier({
        email: email || undefined,
        userId: buyerAccount.id || undefined,
        organizationId: buyerAccount.organizationId || undefined,
      });
      if (res && res.found && res.profile) {
        const mapped = res.profile;
        if (!city && mapped.city) city = String(mapped.city).trim();
        if (!state && mapped.state) state = String(mapped.state).trim();
        if (!pincode && mapped.pincode) pincode = String(mapped.pincode).trim();
        if (!location && mapped.street) location = String(mapped.street).trim();
      }
    } catch (dbErr) {
      logger.error('Failed to query buyer profile for location fallback', dbErr, 'EMAIL_GATEWAY');
    }
  }

  const result = {
    city,
    state,
    pincode,
  };

  if (location && location !== [city, state, pincode].filter(Boolean).join(', ')) {
    result.location = location;
  }

  return result;
}

/**
 * Processes extracted line items, applies deterministic defaults (delivery date and location),
 * and groups items by (delivery_date + delivery_city + delivery_state + delivery_pincode).
 *
 * @param {Array<Object>} lineItems Extracted line items from geminiService
 * @param {Object} extraction Document-level extraction metadata
 * @param {Object} buyerLocation Registered buyer location ({ city, state, pincode })
 * @returns {Array<{ groupKey: string, targetDate: string, deliveryCity: string, deliveryState: string, deliveryPincode: string, deliveryLocation: string, items: Array<Object> }>}
 */
async function processLineItemsAndGroups(lineItems, extraction = {}, buyerLocation = {}) {
  const items = Array.isArray(lineItems) ? lineItems : [];

  const groupsMap = new Map();

  for (const item of items) {
    // 1. Delivery Date: Explicit on item -> Explicit on document -> Default (today IST + 5 days)
    const rawTargetDate =
      item.targetDate ||
      item.deliveryDate ||
      item.delivery_date ||
      extraction.deliveryDate ||
      extraction.targetDeliveryDate;

    const targetDate = rfqIngestionService.ensureFutureDeliveryDate(rawTargetDate, 5);

    // 2. Location Handling (5-step priority via pincodeService):
    const explicitCity = String(item.deliveryCity || item.delivery_city || extraction.deliveryCity || '').trim();
    const explicitState = String(item.deliveryState || item.delivery_state || extraction.deliveryState || '').trim();
    const explicitPincode = String(item.deliveryPincode || item.delivery_pincode || extraction.deliveryPincode || '').replace(/\s+/g, '').trim();
    const explicitLocation = String(item.deliveryLocation || item.delivery_location || extraction.deliveryLocation || '').trim();

    const resolved = await pincodeService.resolveEmailDeliveryLocation(
      {
        city: explicitCity,
        state: explicitState,
        pincode: explicitPincode,
        location: explicitLocation,
      },
      buyerLocation
    );

    const deliveryCity = String(resolved.city || '').trim();
    const deliveryState = String(resolved.state || '').trim();
    const deliveryPincode = String(resolved.pincode || '').replace(/\s+/g, '').trim();
    const deliveryLocation = String(resolved.location || '').trim();
    const hasExplicitLocation = Boolean(resolved.hasExplicitLocation);

    const processedItem = {
      ...item,
      targetDate,
      deliveryCity,
      deliveryState,
      deliveryPincode,
      deliveryLocation,
    };

    // Group key: (delivery_date + delivery_city + delivery_state + delivery_pincode)
    const groupKey = [
      targetDate,
      deliveryCity.toLowerCase(),
      deliveryState.toLowerCase(),
      deliveryPincode.toLowerCase(),
    ].join('|');

    if (!groupsMap.has(groupKey)) {
      groupsMap.set(groupKey, {
        groupKey,
        targetDate,
        deliveryCity,
        deliveryState,
        deliveryPincode,
        deliveryLocation,
        hasExplicitLocation,
        items: [],
      });
    }

    groupsMap.get(groupKey).items.push(processedItem);
  }

  return Array.from(groupsMap.values());
}

/**
 * Detects a mail-system bounce/auto-reply (a delivery-failure notice for
 * something the gateway itself sent), so it is never mistaken for a genuine
 * unauthorized sender.
 *
 * This matters beyond mislabeling: treating a bounce as an unauthorized
 * sender makes resolveSenderAuthorisation's rejection path fire another
 * outbound "unauthorized buyer" notification email BACK to the bounce
 * address — which bounces again, generating another copy of the same
 * message. Confirmed live: since SENDER_NOT_ALLOWED is deliberately never
 * marked read (so a human can review a genuine unauthorized sender), an
 * unrecognized bounce is never marked read either, so the exact same
 * handful of bounce messages got reprocessed and re-notified on every
 * single poll cycle indefinitely — sending far more mail than any real
 * traffic would, which is what actually rate-limited the Gmail API account
 * this ran under, blocking every other outbound/poll operation behind it.
 */
function isBounceOrAutoReplyMessage(message) {
  if (!message) return false;
  const fromAddress = String(message.fromAddress || '').trim().toLowerCase();
  if (/^(postmaster|mailer-daemon|mail-daemon|bounce[s]?)@/.test(fromAddress)) return true;
  const subject = String(message.subject || '').trim().toLowerCase();
  if (/^(undeliverable|delivery status notification|mail delivery failed|returned mail|failure notice)/.test(subject)) {
    return true;
  }
  return false;
}

function extractRfqCandidatesFromText(text) {
  if (!text) return [];
  const rfqRegex = /#?(RFQ[-\w\d]+)/gi;
  const rawMatches = [];
  let match;
  while ((match = rfqRegex.exec(String(text))) !== null) {
    rawMatches.push(match[1]);
  }
  const candidates = [];
  for (const raw of rawMatches) {
    const trimmed = raw.trim();
    // Ignore generic English words like "RFQ", "RFQs", "RFQ's" that do not contain numbers or sub-identifiers
    if (/^RFQs?['’]?s?$/i.test(trimmed)) {
      continue;
    }
    const standardMatch = trimmed.match(/RFQ-?\d{4}-\d{4,6}/i) || trimmed.match(/RFQ\d{10,14}/i);
    if (standardMatch) {
      candidates.push(standardMatch[0].toUpperCase());
    }
    const stripped = trimmed.replace(/-(?:dispatch|reply|notification|mailer|inbound|gateway|update)$/i, '');
    if (/^rfq-\d+$/i.test(stripped)) {
      candidates.push(stripped.toLowerCase());
    }
    candidates.push(stripped.toUpperCase());
    candidates.push(trimmed.toUpperCase());
  }
  return Array.from(new Set(candidates));
}

function extractThreadMessageIdTokens(message) {
  const combined = [message?.inReplyTo || '', message?.references || ''].filter(Boolean).join(' ');
  const tokens = [];
  const bracketRegex = /<[^>]+>/g;
  let m;
  while ((m = bracketRegex.exec(combined)) !== null) {
    tokens.push(m[0].trim());
  }
  if (tokens.length === 0 && combined.trim()) {
    combined.split(/\s+/).filter(Boolean).forEach((tok) => tokens.push(tok.trim()));
  }
  return Array.from(new Set(tokens));
}

function extractRfqFromThreadMessageIds(tokens) {
  const results = [];
  for (const token of tokens) {
    const inviteIdMatch = token.match(/^<rfq-([^-@\s]+(?:-[^-@\s]+)*?)-v[A-Za-z0-9._-]+-\d+@/i);
    if (inviteIdMatch && inviteIdMatch[1]) {
      results.push(inviteIdMatch[1].toUpperCase());
    }
    extractRfqCandidatesFromText(token).forEach((cand) => results.push(cand));
  }
  return Array.from(new Set(results));
}

/**
 * Extract referenced RFQ number and lookup target RFQ in priority order:
 * 1. Thread headers (In-Reply-To / References -> stored invite_message_id or rfq-<RFQNUMBER>- pattern)
 * 2. Subject & stripped body text, falling back to unstripped rawBodyText & bodyHtml
 * 3. Single unambiguous open invite within the last 48 hours for the vendor
 */
async function extractRfqReferenceFromEmail(message, { vendorRecord = null, allowInviteFallback = false } = {}) {
  if (!message) return { targetRfq: null, referencedNumber: null };

  // Priority 1: Thread headers -> DB/memory invite lookup & embedded Message-ID pattern
  const threadTokens = extractThreadMessageIdTokens(message);
  if (threadTokens.length > 0) {
    let trackedInvite = storeService.findVendorInviteByMessageId(threadTokens);
    if (!trackedInvite && pool.hasStorage() && typeof domainQueries.findRfqVendorInviteByMessageIdsFromDB === 'function') {
      trackedInvite = await domainQueries.findRfqVendorInviteByMessageIdsFromDB(threadTokens).catch(() => null);
    }
    const trackedRfqNumber = trackedInvite && (trackedInvite.rfq_number || trackedInvite.rfqNumber || trackedInvite.rfq_id || trackedInvite.rfqId);
    if (trackedRfqNumber) {
      const foundViaInvite = await storeService.getRFQByIdAsync(trackedRfqNumber);
      if (foundViaInvite) {
        return { targetRfq: foundViaInvite, referencedNumber: foundViaInvite.rfqNumber || trackedRfqNumber };
      }
    }
    const threadCandidates = extractRfqFromThreadMessageIds(threadTokens);
    for (const cand of threadCandidates) {
      const foundRfq = await storeService.getRFQByIdAsync(cand);
      if (foundRfq) return { targetRfq: foundRfq, referencedNumber: foundRfq.rfqNumber || cand };
    }
  }

  // Priority 2a: Subject, stripped bodyText, attachment filenames, and headers
  const attachmentFileNames = Array.isArray(message.attachments)
    ? message.attachments.map((att) => att && (att.fileName || att.filename)).filter(Boolean)
    : [];
  const primarySources = [
    message.subject || '',
    message.bodyText || '',
    message.textBody || '',
    message.text || '',
    message.inReplyTo || '',
    message.references || '',
    ...attachmentFileNames,
  ].join(' ');
  const primaryCandidates = extractRfqCandidatesFromText(primarySources);
  for (const cand of primaryCandidates) {
    const foundRfq = await storeService.getRFQByIdAsync(cand);
    if (foundRfq) return { targetRfq: foundRfq, referencedNumber: foundRfq.rfqNumber || cand };
  }

  // Priority 2b: Fall back to unstripped rawBodyText, bodyHtml, and attachment document text
  // (e.g. when vendor changed subject to "Offer" and quoted invite or put RFQ number in the attached PDF/Word/Excel)
  const htmlFlattened = message.bodyHtml && typeof emailIngestionService.flattenHtmlBody === 'function'
    ? emailIngestionService.flattenHtmlBody(message.bodyHtml)
    : '';
  let attachmentText = '';
  if (Array.isArray(message.attachments) && message.attachments.length > 0 && typeof quoteDocumentExtractor.extractVendorQuoteAttachments === 'function') {
    try {
      attachmentText = quoteDocumentExtractor.extractVendorQuoteAttachments(message.attachments).extractedText || '';
    } catch {
      attachmentText = '';
    }
  }
  const fallbackSources = [
    message.rawBodyText || '',
    htmlFlattened,
    message.bodyHtml || '',
    attachmentText,
  ].filter(Boolean).join(' ');
  const fallbackCandidates = extractRfqCandidatesFromText(fallbackSources);
  for (const cand of fallbackCandidates) {
    const foundRfq = await storeService.getRFQByIdAsync(cand);
    if (foundRfq) return { targetRfq: foundRfq, referencedNumber: foundRfq.rfqNumber || cand };
  }

  const firstReferencedNumber =
    primaryCandidates.find((cand) => /\d/.test(cand)) ||
    fallbackCandidates.find((cand) => /\d/.test(cand)) ||
    null;

  // Priority 3: Unambiguous single active open invite within the last 48h
  if (!firstReferencedNumber && allowInviteFallback) {
    const resolvedVendor = vendorRecord || (message.fromAddress ? await emailGateway.resolveVendorFromEmail(message.fromAddress, null) : null);
    if (resolvedVendor || message.fromAddress) {
      const openInvites = await storeService.getOpenVendorInvitesWithinWindow(
        resolvedVendor,
        message.fromAddress,
        V0_QUOTES_DISPATCH_WINDOW_MS
      );
      if (openInvites.length === 1) {
        const singleInvite = openInvites[0];
        const fallbackRfq = await storeService.getRFQByIdAsync(singleInvite.rfqId || singleInvite.rfqNumber);
        if (fallbackRfq) {
          return {
            targetRfq: fallbackRfq,
            referencedNumber: fallbackRfq.rfqNumber || singleInvite.rfqNumber,
            resolutionMethod: 'single_open_invite_fallback',
          };
        }
      }
    }
    // Step C: If From: is unknown, check if any CC: address matches a vendor with totalOpenInvites === 1
    if (!resolvedVendor) {
      const ccCandidates = extractNormalizedCcEmails(message);
      const uniqueInviteRfqs = new Map();
      for (const ccEmail of ccCandidates) {
        const ccVendor = await resolveVendorDirectMatch(ccEmail, null);
        if (!ccVendor) continue;
        const ccInvites = await storeService.getOpenVendorInvitesWithinWindow(
          ccVendor,
          ccEmail,
          V0_QUOTES_DISPATCH_WINDOW_MS
        );
        for (const inv of ccInvites) {
          const key = String(inv.rfqId || inv.rfqNumber || '').trim();
          if (key && !uniqueInviteRfqs.has(key)) {
            uniqueInviteRfqs.set(key, inv);
          }
        }
      }
      if (uniqueInviteRfqs.size === 1) {
        const singleInvite = Array.from(uniqueInviteRfqs.values())[0];
        const fallbackRfq = await storeService.getRFQByIdAsync(singleInvite.rfqId);
        if (fallbackRfq) {
          return {
            targetRfq: fallbackRfq,
            referencedNumber: fallbackRfq.rfqNumber,
            resolutionMethod: 'cc_single_open_invite_fallback',
          };
        }
      }
    }
  }

  if (!firstReferencedNumber) return { targetRfq: null, referencedNumber: null };
  return { targetRfq: null, referencedNumber: firstReferencedNumber };
}

/**
 * Detects whether an email is outbound or sent from the platform itself,
 * so it is never treated as an inbound requisition or vendor quotation reply.
 */
function normalizeMailboxAddress(value) {
  const address = String(value || '').trim().match(/<\s*([^<>]+)\s*>/);
  const bare = (address ? address[1] : String(value || '')).trim().toLowerCase();
  const atIdx = bare.indexOf('@');
  if (atIdx === -1) return bare;
  const local = bare.slice(0, atIdx).split('+')[0];
  const domain = bare.slice(atIdx + 1);
  const normalizedLocal = domain === 'gmail.com' || domain === 'googlemail.com' ? local.replace(/\./g, '') : local;
  return `${normalizedLocal}@${domain}`;
}

function isOutgoingSystemMessage(message, config = {}) {
  if (!message || !message.fromAddress) return false;
  const senderEmail = String(message.fromAddress).trim().toLowerCase();
  const normalizedSender = normalizeMailboxAddress(senderEmail);
  const platformSenders = [
    config.user,
    config.address,
    process.env.EMAIL_GATEWAY_USER,
    process.env.EMAIL_GATEWAY_ADDRESS,
    process.env.SMTP_USER,
    process.env.SMTP_FROM,
    process.env.GMAIL_SENDER_EMAIL,
    process.env.VENDOR_INVITE_EMAIL_ADDRESS,
    process.env.VENDOR_INVITE_GATEWAY_USER,
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS,
    process.env.VENDOR_DIRECT_RFQ_GATEWAY_USER,
    process.env.VENDOR_SMTP_FROM,
    process.env.QUOTE_ALERT_GMAIL_SENDER_EMAIL,
  ]
    .map(normalizeMailboxAddress)
    .filter(Boolean);

  return platformSenders.includes(normalizedSender);
}

const SYSTEM_TEMPLATE_BODY_MARKERS = [
  'rfq invitation\ngreetings from procucev',
  'quotation could not be processed',
  'your quotation has been received',
];

function isVendorDirectSelfSender(message, config = {}) {
  if (!message || !message.fromAddress || !config?.isVendorMailbox || config?.isInviteOnlyMailbox) return false;
  const directMailbox = normalizeMailboxAddress(process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS || config.address || config.user);
  if (!directMailbox) return false;
  return normalizeMailboxAddress(message.fromAddress) === directMailbox;
}

function hasPriceTableAndRfqHint(message = {}) {
  const subject = String(message.subject || '');
  const body = String(message.bodyText || message.rawBodyText || '');
  const hasRfqRef = /RFQ[A-Z0-9-]{6,}/i.test(`${subject}\n${body}`);
  const hasRateLine = /\|[^|\n]+\|\s*(?:₹|rs\.?|inr|usd|\$)?\s*[1-9]\d*(?:[.,]\d+)?/i.test(body)
    || /\b(?:unit\s*price|rate)\b[^\n]{0,30}[1-9]\d*/i.test(body);
  return hasRfqRef && hasRateLine;
}

function isManualInternalProxyCandidate(message, config = {}) {
  if (!isVendorDirectSelfSender(message, config)) return false;
  if (message.isProcucevSystemMessage === true) return false;
  if (message.automatedReason) return false;
  if (isBounceOrAutoReplyMessage(message)) return false;
  if (isOwnNoticeSubject(message.subject)) return false;
  const strippedLower = String(message.bodyText || '').trim().toLowerCase();
  if (SYSTEM_TEMPLATE_BODY_MARKERS.some((marker) => strippedLower.includes(marker))) return false;
  return hasPriceTableAndRfqHint(message);
}

function resolveProxyTargetVendorFromRemarks(message = {}, targetRfq = null) {
  if (!targetRfq) return { status: 'not_found', vendor: null, vendorEmail: null, matches: 0 };
  const body = String(message.bodyText || message.rawBodyText || '');
  const remarksMatch = body.match(/(?:^|\n)\s*remarks?\s*[:\-]\s*(.+?)(?=\n\s*\n|\n\s*(?:on\s+.+wrote:|regards|thanks|thank\s+you|best\s+regards)|$)/is);
  const remarksText = remarksMatch ? remarksMatch[1].trim() : '';
  if (!remarksText) return { status: 'not_found', vendor: null, vendorEmail: null, matches: 0 };

  // Candidate pool: existing quotes + assigned vendors on this RFQ (deduped by vendorId)
  const candidatesById = new Map();
  const addCandidate = (entry) => {
    if (!entry) return;
    const vid = String(entry.vendorId || entry.id || '').trim();
    if (!vid) return;
    const existing = candidatesById.get(vid) || {};
    candidatesById.set(vid, {
      id: vid,
      name: entry.vendorName || entry.name || existing.name || '',
      email: (entry.vendorEmail || entry.email || entry.corporateEmail || existing.email || '').trim().toLowerCase(),
      category: entry.vendorCategory || entry.category || existing.category || 'Client List',
      ...existing,
    });
  };
  (Array.isArray(targetRfq.quotes) ? targetRfq.quotes : []).forEach(addCandidate);
  (Array.isArray(targetRfq.assignedVendors) ? targetRfq.assignedVendors : []).forEach(addCandidate);
  const candidates = Array.from(candidatesById.values());

  // Priority 1: exact email match in Remarks
  const emailMatchesInText = (remarksText.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [])
    .map((e) => e.trim().toLowerCase());
  if (emailMatchesInText.length > 0) {
    const emailSet = new Set(emailMatchesInText);
    const matched = candidates.filter((c) => c.email && emailSet.has(c.email));
    if (matched.length === 1) {
      return { status: 'matched', vendor: matched[0], vendorEmail: matched[0].email, matches: 1 };
    }
    if (matched.length > 1) {
      return { status: 'ambiguous', vendor: null, vendorEmail: null, matches: matched.length };
    }
    return { status: 'not_found', vendor: null, vendorEmail: null, matches: 0 };
  }

  // Priority 2: exact normalized unique company name match in Remarks
  const normRemarks = normalizeCompanyName(remarksText);
  if (!normRemarks) return { status: 'not_found', vendor: null, vendorEmail: null, matches: 0 };
  const nameMatched = candidates.filter((c) => {
    const normName = normalizeCompanyName(c.name);
    return normName && (normRemarks === normName || normRemarks.includes(normName));
  });
  if (nameMatched.length === 1) {
    return { status: 'matched', vendor: nameMatched[0], vendorEmail: nameMatched[0].email || null, matches: 1 };
  }
  if (nameMatched.length > 1) {
    return { status: 'ambiguous', vendor: null, vendorEmail: null, matches: nameMatched.length };
  }
  return { status: 'not_found', vendor: null, vendorEmail: null, matches: 0 };
}

/**
 * Detects whether an email address is an automated robot / system address
 * (e.g. Google security alerts, mailer-daemon, noreply) that must NEVER be
 * sent an unauthorized registration notification.
 */
function isSystemOrAutomatedSender(email) {
  if (!email) return false;
  const lower = String(email).trim().toLowerCase();
  const [localPart = '', domain = ''] = lower.split('@');
  return (
    AUTOMATED_LOCAL_PART_PATTERN.test(localPart) ||
    AUTOMATED_SUBDOMAIN_PATTERN.test(domain) ||
    lower.endsWith('@accounts.google.com') ||
    lower.endsWith('@google.com') ||
    lower.endsWith('@notifications.google.com') ||
    lower.endsWith('@googlemail.com')
  );
}

// Mailboxes no person reads: no-reply@, notifications@, newsletter@, bounces+x@ ...
const AUTOMATED_LOCAL_PART_PATTERN =
  /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|mail[-_.]?daemon|postmaster|bounces?|notifications?|notify|alerts?|newsletters?|news|updates|digest|marketing|automated|auto[-_.]?confirm)([-+_.].*)?$/;
// Bulk-sending subdomains: news.fly.io, messages.mongodb.com, updates.miro.com ...
const AUTOMATED_SUBDOMAIN_PATTERN = /^(email|messages?|updates?|news|newsletters?|notifications?|alerts?|marketing|bounces?|mailer)\.[^.]+\.[^.]+/;

/** Kinds of automatic reply the gateway sends, each with its own guard window. */
const AUTO_REPLY_KIND = {
  UNAUTHORIZED_SENDER: 'UNAUTHORIZED_SENDER',
  QUOTE_FAILURE: 'QUOTE_FAILURE',
  VENDOR_ISSUE: 'VENDOR_ISSUE',
  CREDITS_EXHAUSTED: 'CREDITS_EXHAUSTED',
  PORTAL_REDIRECT: 'PORTAL_REDIRECT',
  VENDOR_INVITE_PORTAL_REDIRECT: 'VENDOR_INVITE_PORTAL_REDIRECT',
  QUOTE_ACK: 'QUOTE_ACK',
  RFQ_ACK: 'RFQ_ACK',
  RFQ_NOT_CREATED: 'RFQ_NOT_CREATED',
};

// The ledger status each notice kind is recorded under, the window, and how many
// notices one sender may get inside it. An unregistered sender gets one a day.
// A vendor notice is per RFQ and allows a few, because a vendor who replies to
// it without fixing the problem should be told again — the cap only stops a
// machine loop (one a minute) from becoming sixty an hour. Acknowledgements of
// real work have no cap.
const VENDOR_NOTICE_LIMIT = { windowMs: 60 * 60 * 1000, maxPerWindow: 3, perRfq: true };
const AUTO_REPLY_COOLDOWN = {
  [AUTO_REPLY_KIND.UNAUTHORIZED_SENDER]: {
    statuses: [INGESTION_OUTCOME.SENDER_NOT_ALLOWED],
    windowMs: 24 * 60 * 60 * 1000,
    maxPerWindow: 1,
    perRfq: false,
  },
  [AUTO_REPLY_KIND.QUOTE_FAILURE]: { statuses: [INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED], ...VENDOR_NOTICE_LIMIT },
  [AUTO_REPLY_KIND.VENDOR_ISSUE]: { statuses: [INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED], ...VENDOR_NOTICE_LIMIT },
  [AUTO_REPLY_KIND.CREDITS_EXHAUSTED]: { statuses: [INGESTION_OUTCOME.CREDITS_EXHAUSTED], ...VENDOR_NOTICE_LIMIT },
  [AUTO_REPLY_KIND.PORTAL_REDIRECT]: { statuses: [INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED], ...VENDOR_NOTICE_LIMIT },
  [AUTO_REPLY_KIND.VENDOR_INVITE_PORTAL_REDIRECT]: { statuses: [INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED], ...VENDOR_NOTICE_LIMIT },
  // A registered buyer is told each time an email of theirs did not become an
  // RFQ, up to a few an hour — enough for someone correcting and resending,
  // not enough for a machine loop.
  [AUTO_REPLY_KIND.RFQ_NOT_CREATED]: {
    statuses: [
      INGESTION_OUTCOME.NO_LINE_ITEMS,
      INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT,
      INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED,
    ],
    windowMs: 60 * 60 * 1000,
    maxPerWindow: 3,
    perRfq: false,
  },
};

// Subjects of the gateway's own notices. Mail arriving with one of these (or a
// Re:/Fwd: of it) is our notice coming back — answering it is how the
// rfq@procucev.com loop sent ~2,000 notices a day.
const OWN_NOTICE_SUBJECT_PREFIXES = [
  'enterprise qua - buyer registration required',
  'action required – quotation could not be processed',
  'action required – 5 free quotation credits exhausted',
  'action required – subscription required to quote on rfq',
  'portal bidding required for rfq',
  'inquiry logged for rfq',
  'action required: category mismatch',
  'action required – your rfq email could not be processed',
  'great news! your requirement has been converted into rfq',
];

const recentAutoReplies = new Map();

function stripReplyPrefixes(subject) {
  return String(subject || '')
    .trim()
    .replace(/^((re|fw|fwd|aw|wg|sv|antw)\s*(\[\d+\])?\s*:\s*)+/i, '')
    .trim()
    .toLowerCase();
}

function isOwnNoticeSubject(subject) {
  const stripped = stripReplyPrefixes(subject);
  return OWN_NOTICE_SUBJECT_PREFIXES.some((prefix) => stripped.startsWith(prefix));
}

/** Domains the platform itself sends from (PLATFORM_EMAIL_DOMAINS, default procucev.com). */
function platformDomains() {
  return String(process.env.PLATFORM_EMAIL_DOMAINS || 'procucev.com')
    .split(',')
    .map((domain) => domain.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * Decide whether an automatic reply may be sent for this inbound message.
 *
 * Every guard exists because its absence caused a live mail storm:
 *   - automated senders and mail carrying auto-submitted / mailing-list headers
 *     never get a reply (newsletters were answered every minute);
 *   - our own notices coming back are never answered (the rfq@procucev.com loop);
 *   - the platform's own domain never gets an "unregistered sender" notice;
 *   - one notice per sender (and RFQ) per window, checked against the ledger so
 *     it holds across Worker isolates, plus an in-memory check for bursts inside
 *     one poll before the ledger row is written.
 *
 * Fails closed: when the ledger cannot be read, the notice is skipped — losing
 * one notice is harmless, an unbounded loop is not.
 */
async function shouldSendAutoReply(message, kind, { rfqNumber = null, config = {} } = {}) {
  const from = String((message && message.fromAddress) || '').trim().toLowerCase();
  if (!from) return { allowed: false, reason: 'no sender address' };
  if (isSystemOrAutomatedSender(from)) return { allowed: false, reason: 'automated sender address' };
  if (isOutgoingSystemMessage(message, config)) return { allowed: false, reason: 'platform sender' };
  if (message.automatedReason) return { allowed: false, reason: `automated message (${message.automatedReason})` };

  const cooldown = AUTO_REPLY_COOLDOWN[kind];
  if (!cooldown) return { allowed: true };

  if (kind === AUTO_REPLY_KIND.UNAUTHORIZED_SENDER || kind === AUTO_REPLY_KIND.RFQ_NOT_CREATED) {
    // A buyer answering our acknowledgement ("Re: Great news! ... RFQ #123 —
    // thanks") has no line items in it; that is not a failed RFQ to report.
    if (isOwnNoticeSubject(message.subject)) return { allowed: false, reason: 'reply to our own notice' };
  }
  if (kind === AUTO_REPLY_KIND.UNAUTHORIZED_SENDER) {
    if (platformDomains().includes(from.split('@')[1])) return { allowed: false, reason: 'platform domain' };
  }

  const now = Date.now();
  const memoryKey = `${kind}|${from}|${cooldown.perRfq ? rfqNumber || '' : ''}`;
  const sentInWindow = (recentAutoReplies.get(memoryKey) || []).filter((sentAt) => now - sentAt < cooldown.windowMs);
  if (sentInWindow.length >= cooldown.maxPerWindow) {
    return { allowed: false, reason: 'notice limit reached for this sender' };
  }

  try {
    const recent = await emailGatewayQueries.countRecentOutcomes({
      fromAddress: from,
      statuses: cooldown.statuses,
      rfqNumber: cooldown.perRfq ? rfqNumber : null,
      since: new Date(now - cooldown.windowMs),
    });
    if (recent >= cooldown.maxPerWindow) return { allowed: false, reason: 'notice limit reached for this sender' };
  } catch (err) {
    logger.warn('Auto-reply cooldown could not be checked — skipping the notice', { errorMessage: err.message, kind }, 'EMAIL_GATEWAY');
    return { allowed: false, reason: 'cooldown unavailable' };
  }

  recentAutoReplies.set(memoryKey, [...sentInWindow, now]);
  if (recentAutoReplies.size > 5000) recentAutoReplies.clear();
  return { allowed: true };
}

/**
 * Send one automatic reply if the guards allow it; never throws. Returns true
 * when the reply was handed to the mailer.
 */
async function sendAutoReply(message, kind, send, {
  rfqNumber = null,
  config = {},
  failureLog,
  retryDelivery = null,
} = {}) {
  const decision = await emailGateway.shouldSendAutoReply(message, kind, { rfqNumber, config });
  if (!decision.allowed) {
    logger.info(
      `Auto-reply ${kind} suppressed for ${message && message.fromAddress}: ${decision.reason}`,
      { subject: message && message.subject, rfqNumber },
      'EMAIL_GATEWAY'
    );
    return false;
  }
  try {
    ensureMailDeliveryAccepted(await send(), `${kind} auto-reply`);
    return true;
  } catch (mailErr) {
    logger.error(failureLog || `Failed to send ${kind} auto-reply`, mailErr, 'EMAIL_GATEWAY');
    if (retryDelivery && retryDelivery.deliveryKind && retryDelivery.payload) {
      await queueFailedEmailGatewayDelivery(message, retryDelivery.deliveryKind, retryDelivery.payload);
    }
    return false;
  }
}

/** Some mailer routes report provider refusal as `{ sent: false }` instead of throwing. */
function ensureMailDeliveryAccepted(delivery, description) {
  const refused = delivery === false
    || (delivery && typeof delivery === 'object' && (delivery.sent === false || delivery.success === false));
  if (refused) {
    const providerReason = delivery && typeof delivery.reason === 'string' ? delivery.reason : null;
    const providerStatus = delivery && typeof delivery.status === 'string' ? delivery.status : 'failed';
    const error = new Error(`${description} was not accepted by a mail provider (${providerStatus})${providerReason ? `: ${providerReason}` : ''}`);
    error.code = 'EMAIL_DELIVERY_NOT_ACCEPTED';
    error.deliveryStatus = providerStatus;
    error.providerReason = providerReason;
    throw error;
  }
  return delivery;
}

// A pending acknowledgement older than this is dropped: by then the buyer has
// long since seen the RFQ (or asked about it), and a late "Great news!" confuses.
const ACK_RETRY_MAX_AGE_MS = 48 * 60 * 60 * 1000;
const ACK_RETRIES_PER_POLL = 5;
const ACK_CREDENTIAL_AAD_PREFIX = 'email-gateway-ack:';

function hasAcknowledgementEncryptionKey() {
  return Boolean(process.env.AES_ENCRYPTION_KEY || process.env.AES_SECRET_KEY);
}

function encryptAcknowledgementPassword(password, messageId) {
  if (!hasAcknowledgementEncryptionKey()) {
    throw new Error('AES_ENCRYPTION_KEY is required to persist onboarding credentials.');
  }
  return cryptoService.encrypt(password, {
    additionalData: `${ACK_CREDENTIAL_AAD_PREFIX}${messageId}`,
  }).encoded;
}

function decryptAcknowledgementPassword(encryptedPassword, messageId) {
  if (!hasAcknowledgementEncryptionKey()) {
    throw new Error('AES_ENCRYPTION_KEY is required to decrypt onboarding credentials.');
  }
  return cryptoService.decrypt(encryptedPassword, {
    additionalData: `${ACK_CREDENTIAL_AAD_PREFIX}${messageId}`,
  });
}

/** Normalise line items from an RFQ into the Email 2 acknowledgement template shape. */
function normalizeRfqAckLineItems(rfq = {}) {
  const rawEntities = Array.isArray(rfq?.extractedEntities) && rfq.extractedEntities.length > 0
    ? rfq.extractedEntities
    : Array.isArray(rfq?.items)
      ? rfq.items
      : [];
  return rawEntities.map((it) => ({
    item_name: it.itemName || it.name || it.item_name || null,
    item_spec: it.technicalSpecs || it.specifications || it.specs || it.description || it.item_spec || null,
    qty: it.quantity != null ? it.quantity : (it.qty != null ? it.qty : null),
    uom: it.unit || it.uom || null,
  }));
}

/** Resolve the whole-number supplier count required by transactional Email 2 templates. */
function resolveRfqAckSuppliersCount(rfq = {}) {
  if (Array.isArray(rfq?.assignedVendors) && rfq.assignedVendors.length > 0) {
    return rfq.assignedVendors.length;
  }
  if (Number.isFinite(rfq?.procucevVendorCount) && rfq.procucevVendorCount >= 0) {
    return rfq.procucevVendorCount;
  }
  return 0;
}

/**
 * Reconstruct missing RFQ acknowledgement fields from the persisted RFQ record so older
 * `ACK_PENDING` rows without `suppliersInvited` or summary metadata recover cleanly on retry.
 */
async function resolveAckRetryContext(row, saved) {
  const rfqLookupRef = row.rfq_id || row.rfq_number || null;
  const needsRfqHydration =
    saved.suppliersInvited === undefined
    || saved.suppliersInvited === null
    || !saved.category
    || !saved.deliveryLocation
    || !saved.deliveryDate
    || !Array.isArray(saved.items);
  const persistedRfq =
    needsRfqHydration && rfqLookupRef && typeof domainQueries.getRFQByIdFromDB === 'function'
      ? await domainQueries.getRFQByIdFromDB(rfqLookupRef).catch(() => null)
      : null;

  const items = Array.isArray(saved.items)
    ? saved.items
    : (persistedRfq ? normalizeRfqAckLineItems(persistedRfq) : undefined);
  const itemCount =
    saved.itemCount !== undefined && saved.itemCount !== null
      ? saved.itemCount
      : (Array.isArray(items) ? items.length : undefined);
  const suppliersInvited =
    saved.suppliersInvited !== undefined && saved.suppliersInvited !== null
      ? saved.suppliersInvited
      : (persistedRfq
        ? resolveRfqAckSuppliersCount(persistedRfq)
        : (pool.hasStorage() ? 0 : undefined));
  const deliveryDate = saved.deliveryDate || persistedRfq?.targetDeliveryDate;

  return {
    rfqTitle: saved.rfqTitle || persistedRfq?.title || row.subject,
    category: saved.category || persistedRfq?.category,
    deliveryLocation: saved.deliveryLocation || persistedRfq?.deliveryLocation,
    deliveryDate,
    requiredBy: saved.requiredBy || deliveryDate,
    quoteDeadline: saved.quoteDeadline || saved.deadline || persistedRfq?.deadline,
    suppliersInvited,
    items,
    itemCount,
  };
}

/**
 * Keep an acknowledgement that could not be sent, so a later poll retries it.
 * Before this, a failed send was only logged — every buyer whose RFQ was raised
 * while mail was down never heard back at all.
 */
async function queueAcknowledgement(rfqKey, ack) {
  if (!rfqKey) return false;
  const detailObj = { buyerName: ack.buyerName, rfqTitle: ack.rfqTitle };
  if (ack.deliveryKind) detailObj.deliveryKind = ack.deliveryKind;
  [
    'reason',
    'originalSubject',
    'count',
    'max',
    'contactPhone',
    'vendorName',
    'missingFields',
    'cc',
    'gatewayAddress',
    'quoteId',
    'inquiryId',
    'inquiryMessageId',
    'buyerEmail',
    'recipientName',
    'quotesCount',
    'category',
    'deliveryLocation',
    'requiredBy',
    'quoteDeadline',
    'deadline',
    'suppliersInvited',
  ].forEach((key) => {
    if (ack[key] !== undefined && ack[key] !== null) detailObj[key] = ack[key];
  });
  if (
    ack.itemCount !== undefined
    && ack.itemCount !== null
    && (!ack.deliveryKind || ack.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT)
  ) {
    detailObj.itemCount = ack.itemCount;
  }
  if (Array.isArray(ack.items) && ack.items.length > 0) {
    detailObj.items = ack.items;
  }
  const messageId = `${rfqKey}#ack`;
  let status = INGESTION_OUTCOME.ACK_PENDING;
  if (ack.tempPassword) {
    try {
      detailObj.encryptedTempPassword = encryptAcknowledgementPassword(ack.tempPassword, messageId);
    } catch (error) {
      detailObj.credentialDeliveryUnavailable = true;
      if (ack.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS) {
        status = INGESTION_OUTCOME.ACK_ABANDONED;
      }
      logger.error('Buyer onboarding credentials were omitted from the retry ledger', {
        error,
        rfqKey,
        credentialOmitted: true,
      }, 'EMAIL_GATEWAY');
    }
  }
  if (ack.deliveryDate) detailObj.deliveryDate = ack.deliveryDate;
  const recorded = await emailGatewayQueries.recordProcessed({
    messageId,
    status,
    detail: JSON.stringify(detailObj),
    fromAddress: ack.to,
    subject: ack.originalSubject || ack.rfqTitle || ack.subject,
    rfqId: ack.rfqId || null,
    rfqNumber: ack.rfqNumber || null,
  });
  if (!recorded) {
    logger.error(ack.deliveryKind ? 'Failed email delivery could not be persisted in the gateway retry ledger' : 'Pending RFQ acknowledgement could not be persisted', {
      messageId,
      credentialIncluded: Boolean(detailObj.encryptedTempPassword),
      deliveryKind: ack.deliveryKind || null,
      status,
    }, 'EMAIL_GATEWAY');
  } else if (!pool.hasStorage()) {
    logger.warn('Pending email delivery is tracked only in local memory without configured storage', {
      messageId,
      deliveryKind: ack.deliveryKind || null,
    }, 'EMAIL_GATEWAY');
  }
  return recorded && status === INGESTION_OUTCOME.ACK_PENDING;
}

/** Persist and claim an acknowledgement before its first provider dispatch. */
async function dispatchInitialAcknowledgement(rfqKey, ack, send, label, failureMessage) {
  const queued = await emailGateway.queueAcknowledgement(rfqKey, ack);
  let claimToken = null;
  if (queued) {
    claimToken = await emailGatewayQueries.claimPendingAcknowledgement(`${rfqKey}#ack`);
    if (!claimToken) {
      logger.warn('Initial email acknowledgement was left pending because another worker owns its dispatch claim', {
        messageId: `${rfqKey}#ack`,
        rfqNumber: ack.rfqNumber || null,
        deliveryKind: ack.deliveryKind || null,
      }, 'EMAIL_GATEWAY');
      return;
    }
  }

  try {
    ensureMailDeliveryAccepted(await send(), label);
  } catch (error) {
    logger.error(failureMessage, {
      error,
      messageId: `${rfqKey}#ack`,
      rfqNumber: ack.rfqNumber || null,
      deliveryKind: ack.deliveryKind || null,
      retryPersisted: queued,
    }, 'EMAIL_GATEWAY');
    if (claimToken) {
      const released = await emailGatewayQueries.releaseClaimedAcknowledgement(`${rfqKey}#ack`, claimToken);
      if (!released) {
        logger.error('Failed acknowledgement claim release; retry will wait for its lease to expire', {
          messageId: `${rfqKey}#ack`,
          rfqNumber: ack.rfqNumber || null,
        }, 'EMAIL_GATEWAY');
      }
    } else {
      await emailGateway.queueAcknowledgement(rfqKey, ack);
    }
    return;
  }

  if (claimToken) {
    const completed = await emailGatewayQueries.completeClaimedAcknowledgement(
      `${rfqKey}#ack`,
      claimToken,
      INGESTION_OUTCOME.ACK_SENT,
      'Acknowledgement sent on initial dispatch'
    );
    if (!completed) {
      logger.error('Email provider accepted an acknowledgement but initial dispatch completion was not persisted', {
        messageId: `${rfqKey}#ack`,
        rfqNumber: ack.rfqNumber || null,
      }, 'EMAIL_GATEWAY');
    }
  }
}

/** Ledger timestamps are `YYYY-MM-DD HH:MM:SS` UTC (D1) or a Date (Postgres). */
function ledgerTime(value) {
  if (value instanceof Date) return value.getTime();
  return new Date(`${String(value || '').replace(' ', 'T')}${/[zZ]|[+-]\d\d:?\d\d$/.test(String(value || '')) ? '' : 'Z'}`).getTime();
}

/**
 * Retry acknowledgements that could not be sent earlier. Bounded per poll and
 * never throws: an acknowledgement must not hold up reading new mail.
 */
async function retryPendingAcknowledgements({
  limit = ACK_RETRIES_PER_POLL,
  now = Date.now(),
  deliveryKinds = null,
  excludeDeliveryKinds = null,
} = {}) {
  const outcome = { sent: 0, abandoned: 0, stillPending: 0 };
  const rows = await emailGatewayQueries.claimPendingAcknowledgements(limit, {
    deliveryKinds,
    excludeDeliveryKinds,
    now,
  });
  for (const row of rows) {
    const record = (status, detail) => status === INGESTION_OUTCOME.ACK_PENDING
      ? emailGatewayQueries.updateClaimedAcknowledgement(row.message_id, row.retry_claim_token, detail)
      : emailGatewayQueries.completeClaimedAcknowledgement(row.message_id, row.retry_claim_token, status, detail);

    const queuedAt = ledgerTime(row.processed_at);
    if (!row.from_address || !Number.isFinite(queuedAt) || now - queuedAt > ACK_RETRY_MAX_AGE_MS) {
      const abandoned = await record(INGESTION_OUTCOME.ACK_ABANDONED, 'Acknowledgement not sent within 48 hours; dropped');
      if (abandoned) outcome.abandoned += 1;
      else outcome.stillPending += 1;
      continue;
    }

    let saved = {};
    try {
      saved = JSON.parse(row.detail || '{}') || {};
    } catch {
      saved = {};
    }
    let retryTempPassword = null;
    if (saved.encryptedTempPassword) {
      try {
        retryTempPassword = decryptAcknowledgementPassword(saved.encryptedTempPassword, row.message_id);
      } catch (error) {
        outcome.stillPending += 1;
        logger.error('Pending buyer onboarding credentials could not be decrypted for retry', {
          error,
          messageId: row.message_id,
          rfqNumber: row.rfq_number,
        }, 'EMAIL_GATEWAY');
        continue;
      }
    } else if (saved.tempPassword) {
      try {
        const encryptedTempPassword = encryptAcknowledgementPassword(saved.tempPassword, row.message_id);
        const sanitizedDetail = { ...saved, encryptedTempPassword };
        delete sanitizedDetail.tempPassword;
        const rewritten = await record(INGESTION_OUTCOME.ACK_PENDING, JSON.stringify(sanitizedDetail));
        if (!rewritten) {
          outcome.stillPending += 1;
          logger.error('Legacy plaintext onboarding credentials could not be scrubbed from the retry ledger', {
            messageId: row.message_id,
            rfqNumber: row.rfq_number,
          }, 'EMAIL_GATEWAY');
          continue;
        }
        retryTempPassword = saved.tempPassword;
        saved = sanitizedDetail;
      } catch (error) {
        delete saved.tempPassword;
        saved.credentialDeliveryUnavailable = true;
        const scrubbed = await record(INGESTION_OUTCOME.ACK_ABANDONED, JSON.stringify(saved));
        if (scrubbed) outcome.abandoned += 1;
        else outcome.stillPending += 1;
        logger.error('Legacy plaintext onboarding credentials could not be re-encrypted and were scrubbed', {
          error,
          messageId: row.message_id,
          rfqNumber: row.rfq_number,
        }, 'EMAIL_GATEWAY');
        continue;
      }
    }

    if (
      saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS
      && !retryTempPassword
    ) {
      const abandoned = await record(INGESTION_OUTCOME.ACK_ABANDONED, 'Buyer credential retry has no encrypted credential');
      if (abandoned) outcome.abandoned += 1;
      else outcome.stillPending += 1;
      logger.error('Buyer credential retry was abandoned because its encrypted password is missing', {
        messageId: row.message_id,
        fromAddress: row.from_address,
      }, 'EMAIL_GATEWAY');
      continue;
    }

    try {
      if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS) {
        ensureMailDeliveryAccepted(await mailerService.sendBuyerCredentialsEmail({
          to: row.from_address,
          recipientName: saved.buyerName,
          tempPassword: retryTempPassword,
          contactPhone: saved.contactPhone || null,
        }), 'Buyer credentials retry');
      } else if (
        saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER
        || saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER
      ) {
        ensureMailDeliveryAccepted(await mailerService.sendUnauthorizedBuyerNotificationEmail(row.from_address, {
          subject: saved.originalSubject || row.subject,
          gatewayAddress: saved.gatewayAddress || null,
        }), 'Unauthorized sender notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED) {
        ensureMailDeliveryAccepted(await mailerService.sendRfqNotCreatedEmail({
          to: row.from_address,
          buyerName: saved.buyerName,
          reason: saved.reason,
          originalSubject: saved.originalSubject || row.subject,
          count: saved.count,
          max: saved.max,
        }), 'RFQ-not-created notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_CREDITS_EXHAUSTED) {
        ensureMailDeliveryAccepted(await mailerService.sendVendorCreditsExhaustedEmail(row.from_address, {
          rfqNumber: row.rfq_number,
          rfqTitle: saved.rfqTitle || row.subject,
          vendorName: saved.vendorName,
          upgradeUrl: typeof mailerService.vendorUpgradeUrl === 'function' ? mailerService.vendorUpgradeUrl() : undefined,
          cc: saved.cc,
        }), 'Vendor credits exhausted notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE) {
        const cleanedSavedCc = String(saved.cc || '')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !EXCLUDED_NOTIFICATION_RECIPIENTS.includes(s.toLowerCase()))
          .join(', ');
        ensureMailDeliveryAccepted(await mailerService.sendQuoteFailureEmail(row.from_address, {
          rfqNumber: row.rfq_number,
          rfqTitle: saved.rfqTitle || row.subject,
          vendorName: saved.vendorName,
          reason: saved.reason,
          missingFields: Array.isArray(saved.missingFields) ? saved.missingFields : [],
          cc: cleanedSavedCc || QUOTE_FAILURE_ALERT.CC_RECIPIENTS.join(', '),
        }), 'Vendor quote failure notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT) {
        ensureMailDeliveryAccepted(await mailerService.sendComplexRfqPortalRedirectEmail(row.from_address, {
          rfq: { rfqNumber: row.rfq_number, title: saved.rfqTitle || row.subject },
          vendorName: saved.vendorName,
          itemCount: Number(saved.itemCount) || 0,
          cc: saved.cc,
        }), 'Vendor portal redirect notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT) {
        ensureMailDeliveryAccepted(await mailerService.sendVendorInvitePortalRedirectEmail(row.from_address, {
          rfq: { id: row.rfq_id || row.rfq_number, rfqNumber: row.rfq_number, title: saved.rfqTitle || row.subject },
          rfqId: row.rfq_id || row.rfq_number,
          rfqNumber: row.rfq_number,
          vendorName: saved.vendorName || null,
          isRegisteredVendor: Boolean(saved.isRegisteredVendor),
          cc: saved.cc,
        }), 'Vendor invite portal redirect notice retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK) {
        const rfq = row.rfq_id ? await domainQueries.getRFQByIdFromDB(row.rfq_id) : null;
        const quote = Array.isArray(rfq?.quotes)
          ? rfq.quotes.find((candidate) => String(candidate.id || '') === String(saved.quoteId || ''))
          : null;
        if (!rfq || !quote || !saved.quoteId) {
          const error = new Error('Vendor quote acknowledgement retry references a missing persisted RFQ or quote.');
          error.code = 'INVALID_PERSISTED_RECORD';
          throw error;
        }
        ensureMailDeliveryAccepted(await mailerService.sendQuoteAcknowledgementEmail(row.from_address, {
          rfqNumber: rfq.rfqNumber,
          rfqTitle: rfq.title,
          vendorName: saved.vendorName || quote.vendorName || 'Vendor',
          quote,
          buyerEmail: saved.buyerEmail || null,
          ...(saved.cc ? { cc: saved.cc } : {}),
        }), 'Vendor quote acknowledgement retry');
      } else if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK) {
        const rfq = row.rfq_id ? await domainQueries.getRFQByIdFromDB(row.rfq_id) : null;
        const inquiry = Array.isArray(rfq?.inquiries)
          ? rfq.inquiries.find((candidate) => String(candidate.id || '') === String(saved.inquiryId || ''))
          : null;
        const inquiryMessage = Array.isArray(inquiry?.messages)
          ? inquiry.messages.find((candidate) => String(candidate.id || '') === String(saved.inquiryMessageId || ''))
          : null;
        const recipientEmail = String(row.from_address || '').trim();
        if (
          !rfq || !inquiry || !inquiryMessage || !saved.inquiryId || !saved.inquiryMessageId
          || !EMAIL_REGEX.test(recipientEmail)
          || recipientEmail.toLowerCase() !== String(inquiry.vendorEmail || '').trim().toLowerCase()
          || !String(inquiryMessage.message || '').trim()
        ) {
          const error = new Error('Vendor inquiry acknowledgement retry references incomplete persisted data.');
          error.code = 'INVALID_PERSISTED_RECORD';
          throw error;
        }
        ensureMailDeliveryAccepted(await mailerService.sendVendorIssueAcknowledgementEmail(recipientEmail, {
          rfq,
          rfqNumber: rfq.rfqNumber,
          rfqTitle: rfq.title,
          vendorName: inquiry.vendorName || 'Vendor Partner',
          issueMessage: inquiryMessage.message.slice(0, 500),
          reason: EMAIL_GATEWAY_MESSAGES.VENDOR_ISSUE_REPLY_REASON,
          cc: storeService.resolveBuyerEmailForRFQ(rfq) || undefined,
        }), 'Vendor inquiry acknowledgement retry');
      } else if (
        saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED
        || saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_PROFILE_COMPLETION_REMINDER
      ) {
        const rfq = row.rfq_id ? await domainQueries.getRFQByIdFromDB(row.rfq_id) : null;
        const quote = Array.isArray(rfq?.quotes)
          ? rfq.quotes.find((candidate) => String(candidate.id || '') === String(saved.quoteId || ''))
          : null;
        if (!rfq || !quote || !saved.quoteId) {
          const error = new Error('Buyer quote notification retry references a missing persisted RFQ or quote.');
          error.code = 'INVALID_PERSISTED_RECORD';
          throw error;
        }
        const recipientName = saved.recipientName || saved.buyerName || rfq.buyerAccountName || 'Buyer';
        if (saved.deliveryKind === EMAIL_GATEWAY_DELIVERY_KIND.BUYER_PROFILE_COMPLETION_REMINDER) {
          ensureMailDeliveryAccepted(await mailerService.sendBuyerProfileCompletionReminderEmail({
            to: row.from_address,
            recipientName,
            rfqNumber: rfq.rfqNumber,
            rfqTitle: rfq.title,
            quotesCount: Number(saved.quotesCount) || 1,
          }), 'Buyer profile completion reminder retry');
          storeService.markQuoteAckSent(rfq);
        } else {
          ensureMailDeliveryAccepted(await mailerService.sendQuoteReceivedEmail(row.from_address, {
            rfq,
            quote,
            recipientName,
          }), 'Buyer quote notification retry');
        }
      } else if (retryTempPassword) {
        const ackRetry = await resolveAckRetryContext(row, saved);
        ensureMailDeliveryAccepted(await mailerService.sendBuyerOnboardingWithRfqEmail({
          to: row.from_address,
          buyerName: saved.buyerName,
          tempPassword: retryTempPassword,
          rfqNumber: row.rfq_number,
          rfqTitle: ackRetry.rfqTitle,
          deliveryDate: ackRetry.deliveryDate,
          mobileNumber: saved.mobileNumber || PLACEHOLDER_MOBILE_NUMBER,
          category: ackRetry.category,
          deliveryLocation: ackRetry.deliveryLocation,
          requiredBy: ackRetry.requiredBy,
          quoteDeadline: ackRetry.quoteDeadline,
          suppliersInvited: ackRetry.suppliersInvited,
          items: ackRetry.items,
        }), 'Buyer onboarding acknowledgement retry');
      } else {
        const ackRetry = await resolveAckRetryContext(row, saved);
        ensureMailDeliveryAccepted(await mailerService.sendRfqAcknowledgementEmail({
          to: row.from_address,
          buyerName: saved.buyerName,
          rfqNumber: row.rfq_number,
          rfqTitle: ackRetry.rfqTitle,
          category: ackRetry.category,
          ...(ackRetry.itemCount !== undefined ? { itemCount: ackRetry.itemCount } : {}),
          deliveryLocation: ackRetry.deliveryLocation,
          deliveryDate: ackRetry.deliveryDate,
          requiredBy: ackRetry.requiredBy,
          quoteDeadline: ackRetry.quoteDeadline,
          suppliersInvited: ackRetry.suppliersInvited,
          ...(ackRetry.pendingBuyerConfirmation || saved?.pendingBuyerConfirmation ? { pendingBuyerConfirmation: true } : {}),
          items: ackRetry.items,
        }), 'RFQ acknowledgement retry');
      }
      const completed = await record(INGESTION_OUTCOME.ACK_SENT, 'Acknowledgement sent on retry');
      if (completed) {
        outcome.sent += 1;
      } else {
        outcome.stillPending += 1;
        logger.error('Email provider accepted an acknowledgement but its claimed completion was not persisted', {
          messageId: row.message_id,
          rfqNumber: row.rfq_number,
        }, 'EMAIL_GATEWAY');
      }
    } catch (err) {
      outcome.stillPending += 1;
      logger.error('Pending RFQ acknowledgement retry failed; event remains pending', {
        error: err,
        messageId: row.message_id,
        rfqNumber: row.rfq_number,
        fromAddress: row.from_address,
      }, 'EMAIL_GATEWAY');
      // Every provider is paused: nothing else in this batch can go out either.
      if (err && err.code === 'MAIL_PROVIDERS_COOLING_DOWN') break;
    }
  }
  if (outcome.sent || outcome.abandoned) {
    logger.info('Pending RFQ acknowledgements retried', outcome, 'EMAIL_GATEWAY');
  }
  return outcome;
}

/** Gemini outcomes that say nothing about the email, only that extraction could not run right now. */
function isRetryableExtraction(status) {
  const { AI_FAILED, QUOTA_EXCEEDED, NOT_CONFIGURED } = geminiService.EXTRACTION_STATUS;
  return status === AI_FAILED || status === QUOTA_EXCEEDED || status === NOT_CONFIGURED;
}

/**
 * Thrown for a failure worth retrying on a later poll. The poller retries every
 * thrown error; this one also carries who sent the message and what to do once
 * the retries run out (tell the buyer), so a requirement is never dropped silently.
 */
class RetryableIngestionError extends Error {
  constructor(messageText, { message, onGiveUp } = {}) {
    super(messageText);
    this.name = 'RetryableIngestionError';
    this.fromAddress = (message && message.fromAddress) || null;
    this.subject = (message && message.subject) || null;
    this.onGiveUp = onGiveUp || null;
  }
}

/** The buyer's name as recorded, or null. Mail templates greet a null name with a plain "Hello,". */
function buyerDisplayName(buyerAccount, message) {
  return (
    (buyerAccount && (buyerAccount.contactPerson || buyerAccount.organizationName)) ||
    (message && message.fromName) ||
    null
  );
}

function emailGatewayNoticeKey(message, deliveryKind) {
  const fallbackIdentity = [message?.fromAddress, message?.sentAt, message?.subject, message?.bodyText]
    .map((value) => String(value || ''))
    .join('\0');
  const sourceId = message?.messageId || crypto.createHash('sha256').update(fallbackIdentity).digest('hex');
  return `${sourceId}#notice-${deliveryKind.toLowerCase()}`;
}

async function queueFailedEmailGatewayDelivery(message, deliveryKind, delivery) {
  try {
    await emailGateway.queueAcknowledgement(emailGatewayNoticeKey(message, deliveryKind), {
      to: message.fromAddress,
      buyerName: delivery.buyerName,
      rfqTitle: message.subject,
      deliveryKind,
      rfqId: delivery.rfqId,
      rfqNumber: delivery.rfqNumber,
      ...delivery,
    });
  } catch (error) {
    logger.error('Failed email gateway notice could not be added to the retry ledger', {
      error,
      messageId: message.messageId || null,
      deliveryKind,
      recipient: message.fromAddress || null,
    }, 'EMAIL_GATEWAY');
  }
}

/** Tell a registered buyer their email did not become an RFQ, within the auto-reply guards. */
async function notifyRfqNotCreated(
  message,
  reason,
  { buyerAccount = null, config = {}, count, max, authorisation = null, recipientEmail = null } = {}
) {
  const targetAddress = recipientEmail || message.fromAddress;
  const targetMessage = targetAddress && targetAddress !== message.fromAddress
    ? { ...message, fromAddress: targetAddress }
    : message;

  const queueFailedNoticeSafely = async (deliveryKind, delivery) => {
    try {
      await emailGateway.queueFailedEmailGatewayDelivery(targetMessage, deliveryKind, delivery);
    } catch (queueError) {
      logger.error('Failed to persist retry record for failed gateway notice', {
        error: queueError,
        messageId: message.messageId || null,
        deliveryKind,
        fromAddress: targetAddress,
      }, 'EMAIL_GATEWAY');
    }
  };

  // If the buyer is unverified / pending onboarding and has a temporary password, dispatch their credentials too!
  if (
    authorisation &&
    (authorisation.isAutoRegistered || authorisation.isOnboardingPending) &&
    authorisation.tempPassword
  ) {
    const credentials = {
      to: targetAddress,
      recipientName: buyerDisplayName(buyerAccount, targetMessage),
      tempPassword: authorisation.tempPassword,
      contactPhone: buyerAccount?.mobileNumber || PLACEHOLDER_MOBILE_NUMBER,
    };
    try {
      ensureMailDeliveryAccepted(await mailerService.sendBuyerCredentialsEmail(credentials), 'Buyer credentials notice');
    } catch (error) {
      logger.error('Failed to dispatch buyer credentials on failed RFQ creation', {
        error,
        messageId: message.messageId || null,
        fromAddress: targetAddress || null,
        deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS,
      }, 'EMAIL_GATEWAY');
      await queueFailedNoticeSafely(EMAIL_GATEWAY_DELIVERY_KIND.BUYER_CREDENTIALS, {
        buyerName: credentials.recipientName,
        tempPassword: credentials.tempPassword,
        contactPhone: credentials.contactPhone,
      });
    }
  }

  return sendAutoReply(
    targetMessage,
    AUTO_REPLY_KIND.RFQ_NOT_CREATED,
    async () => {
      const notice = {
        to: targetAddress,
        buyerName: buyerDisplayName(buyerAccount, targetMessage),
        reason,
        originalSubject: message.subject,
        count,
        max,
      };
      try {
        const delivery = await mailerService.sendRfqNotCreatedEmail(notice);
        ensureMailDeliveryAccepted(delivery, 'RFQ-not-created notice');
        return delivery;
      } catch (error) {
        logger.error('RFQ-not-created email provider did not accept the notice', {
          error,
          messageId: message.messageId || null,
          fromAddress: targetAddress || null,
          reason: notice.reason,
        }, 'EMAIL_GATEWAY');
        await queueFailedNoticeSafely(EMAIL_GATEWAY_DELIVERY_KIND.RFQ_NOT_CREATED, {
          buyerName: notice.buyerName,
          reason: notice.reason,
          originalSubject: notice.originalSubject,
          count: notice.count,
          max: notice.max,
        });
        throw error;
      }
    },
    { config, failureLog: 'Failed to dispatch RFQ-not-created notice to buyer' }
  );
}

/**
 * Whether the buyer can pay for `needed` RFQs at this sourcing mode — the same
 * rule the portal applies: V0 and paid plans are free, a free trial draws one
 * credit per V1/V2/V3 RFQ and is refused once the credits are gone.
 */
function checkRfqCredits(buyerAccount, sourcingMode, needed) {
  if (!buyerAccount || !buyerAccount.id) return { ok: true, applies: false };
  if (hasUnlimitedRfqAccess(buyerAccount)) return { ok: true, applies: false };
  const plan = buyerAccount.subscriptionPlan || 'free_trial';
  const isPaidPlan = plan === 'version_1' || plan === 'version_2' || plan === 'version_3';
  const isV0 = sourcingMode === 'mode_0' || sourcingMode === 'v0' || sourcingMode === 'version_0';
  if (isPaidPlan || isV0) return { ok: true, applies: false };
  const remaining = buyerAccount.remainingFreeRFQs !== undefined ? Number(buyerAccount.remainingFreeRFQs) : BUYER_FREE_TRIAL_RFQ_CREDITS;
  return { ok: remaining >= needed, applies: true, remaining, needed };
}

/**
 * Store the documents attached to the buyer's email on the RFQ, the same way a
 * portal upload is stored. Best-effort: a file that is the wrong type, too large,
 * or cannot be written is logged and left off — it never stops the RFQ.
 */
async function storeEmailAttachments(message, { saveFn = null, contextLabel = 'RFQ', excludeFileNames = [] } = {}) {
  const saved = [];
  const persist = typeof saveFn === 'function' ? saveFn : (input) => rfqAttachmentService.saveAttachment(input);
  const excludedSet = new Set(
    (Array.isArray(excludeFileNames) ? excludeFileNames : [])
      .map((name) => String(name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  for (const attachment of (message && message.attachments) || []) {
    // Every role is kept; saveAttachment's MIME allow-list decides what is
    // storable, resolving generic octet-stream uploads via filename extension.
    if (!attachment || !attachment.content) continue;
    const attachmentName = attachment.fileName || attachment.filename;
    // Signature graphics, company logos, social icons, and tracking pixels are never RFQ documents.
    // Meaningful inline/body images (isBodyImage: true) are preserved unless they were parsed as line items.
    const isSig = !attachment.isBodyImage && (
      attachment.isSignature ||
      attachment.role === 'signature' ||
      (typeof emailIngestionService.isSignatureAttachment === 'function' && emailIngestionService.isSignatureAttachment(attachment))
    );
    if (isSig) {
      logger.info(
        `Skipped email signature graphic from ${contextLabel} attachments: ${attachmentName || 'unnamed'}`,
        { fileName: attachmentName, contentType: attachment.contentType, size: attachment.size },
        'EMAIL_GATEWAY'
      );
      continue;
    }
    const resolvedMime = resolveAttachmentContentType(
      attachment.contentType || attachment.mimeType,
      attachmentName
    );
    if (
      attachmentName &&
      resolvedMime.startsWith('image/') &&
      excludedSet.has(String(attachmentName).trim().toLowerCase())
    ) {
      logger.info(
        `Skipped requirement-screenshot image from ${contextLabel} supporting documents (parsed as line items): ${attachmentName}`,
        { fileName: attachmentName, contentType: resolvedMime },
        'EMAIL_GATEWAY'
      );
      continue;
    }
    try {
      const result = await withTimeout(
        persist({
          fileName: attachmentName,
          mimeType: resolvedMime,
          content: Buffer.isBuffer(attachment.content)
            ? attachment.content.toString('base64')
            : String(attachment.content),
        }),
        POLL_CALL_TIMEOUT_MS,
        `${contextLabel} attachment upload`
      );
      if (result && result.status === rfqAttachmentService.ATTACHMENT_STATUS.SAVED) {
        saved.push(result.attachment);
      } else if (result) {
        logger.warn(
          `Email attachment ${attachmentName} not stored on the ${contextLabel} (${result.status})`,
          { fileName: attachmentName, contentType: resolvedMime },
          'EMAIL_GATEWAY'
        );
      }
    } catch (err) {
      logger.warn(
        `Email attachment ${attachmentName} not stored on the ${contextLabel}: ${err.message}`,
        { fileName: attachmentName },
        'EMAIL_GATEWAY'
      );
    }
  }
  return saved;
}

function getExcludedGatewayAddresses(config = {}) {
  return [
    config.address,
    config.user,
    process.env.VENDOR_INVITE_EMAIL_ADDRESS,
    process.env.VENDOR_INVITE_GATEWAY_USER,
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS,
    process.env.VENDOR_DIRECT_RFQ_GATEWAY_USER,
    process.env.EMAIL_GATEWAY_ADDRESS,
    process.env.EMAIL_GATEWAY_USER,
    process.env.GMAIL_SENDER_EMAIL,
    process.env.SMTP_USER,
    process.env.SMTP_FROM,
    process.env.VENDOR_SMTP_FROM,
    process.env.QUOTE_ALERT_GMAIL_SENDER_EMAIL,
  ]
    .filter(Boolean)
    .map((addr) => String(addr).replace(/^.*<\s*([^<>]+)\s*>.*$/, '$1').trim().toLowerCase());
}

function extractNormalizedCcEmails(message, config = {}) {
  if (!message) return [];
  const rawCc = message.ccAddresses || message.cc;
  const rawList = Array.isArray(rawCc) ? rawCc : (rawCc ? [rawCc] : []);
  const excluded = new Set(getExcludedGatewayAddresses(config));
  const seen = new Set();
  const result = [];
  for (const item of rawList) {
    for (const part of String(item).split(/[,;]/)) {
      const addr = String(part).replace(/^.*<\s*([^<>]+)\s*>.*$/, '$1').trim().toLowerCase();
      if (!addr || !EMAIL_REGEX.test(addr) || excluded.has(addr) || seen.has(addr)) {
        continue;
      }
      seen.add(addr);
      result.push(addr);
    }
  }
  return result;
}

function buildCcReplyRecipients({ fromAddress, actualVendorEmail, inboundCc = [], config = {} }) {
  const fromNorm = String(fromAddress).trim().toLowerCase();
  const actualNorm = String(actualVendorEmail).trim().toLowerCase();
  const excluded = new Set(getExcludedGatewayAddresses(config));
  const to = fromNorm || actualNorm;
  const seen = new Set();
  const ccList = [];
  for (const candidate of [actualNorm, ...inboundCc]) {
    const clean = String(candidate).trim().toLowerCase();
    if (!clean || !EMAIL_REGEX.test(clean) || clean === to || excluded.has(clean) || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    ccList.push(clean);
  }
  return {
    to,
    ccList,
    cc: ccList.length > 0 ? ccList.join(', ') : undefined,
  };
}

async function resolveVendorDirectMatch(rawEmail, targetRfq = null) {
  const email = String(rawEmail).trim().toLowerCase();

  const direct = storeService.getVendorById(email, 'all');
  if (direct) return direct;

  const found = pool.hasStorage()
    ? await domainQueries.getVendorByEmailFromDB(email)
    : (await storeService.getVendors()).find(
      (v) => (v.email && v.email.toLowerCase() === email) || (v.corporateEmail && v.corporateEmail.toLowerCase() === email)
    );
  if (found) return found;

  if (targetRfq) {
    const assigned = Array.isArray(targetRfq.assignedVendors) ? targetRfq.assignedVendors : [];
    const assignedMatch = assigned.find((v) => v.email && v.email.toLowerCase() === email);
    if (assignedMatch) return assignedMatch;
  }
  return null;
}

function normalizeCompanyName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function stripCompanyLegalSuffixes(value) {
  return normalizeCompanyName(value)
    .replace(/\b(?:private|pvt|limited|ltd|llp|llc|inc|incorporated|corp|corporation|company|co)\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractExplicitVendorDetails(message = {}) {
  const rawBody = String(message.bodyText || message.rawBodyText || message.text || '');
  const lines = rawBody.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let explicitVendorCompanyName = null;
  let explicitVendorEmail = null;
  let contactName = null;
  let contactPhone = null;

  const companyField = rawBody.match(/(?:vendor|supplier|company)\s*name\s*[:\-]\s*([^\r\n]+)/i);
  if (companyField && companyField[1]) {
    explicitVendorCompanyName = companyField[1].trim();
  }
  const emailField = rawBody.match(/(?:vendor|supplier)?\s*e-?mail\s*[:\-]\s*([^\s,;<>]+@[^\s,;<>]+)/i);
  if (emailField && emailField[1]) {
    explicitVendorEmail = emailField[1].trim().toLowerCase();
  }
  const contactField = rawBody.match(/contact(?:\s*person|\s*name)?\s*[:\-]\s*([^\r\n]+)/i);
  if (contactField && contactField[1]) {
    contactName = contactField[1].trim();
  }
  const phoneField = rawBody.match(/(?:phone|mobile|tel|contact\s*no\.?)\s*[:\-]\s*([+\d][\d\s\-()]{6,20})/i);
  if (phoneField && phoneField[1]) {
    contactPhone = phoneField[1].trim();
  }

  const regardsIdx = lines.findIndex((l) => /^(?:best\s+|warm\s+|kind\s+)?regards[\s,:]*$/i.test(l));
  if (regardsIdx !== -1) {
    const tail = lines.slice(regardsIdx + 1, regardsIdx + 6);
    for (const line of tail) {
      if (!explicitVendorEmail) {
        const m = line.match(/([^\s,;<>]+@[^\s,;<>]+)/);
        if (m) explicitVendorEmail = m[1].trim().toLowerCase();
      }
      if (!contactPhone) {
        const p = line.match(/(?:phone|mobile|tel)?\s*[:\-]?\s*([+]?\d[\d\s\-()]{7,18})/i);
        if (p && !p[1].includes('@')) contactPhone = p[1].trim();
      }
      if (!explicitVendorCompanyName && !/@/.test(line) && !/^(?:contact|email|phone|mobile|tel)\s*[:\-]/i.test(line)) {
        const cleaned = line.trim();
        if (cleaned && cleaned.length >= 2 && cleaned.length <= 140) {
          explicitVendorCompanyName = cleaned;
        }
      }
    }
  }

  return {
    explicitVendorCompanyName,
    explicitVendorEmail,
    contactName,
    contactPhone,
  };
}

async function resolveVendorByCompanyName(companyName, targetRfq = null) {
  const exactNorm = normalizeCompanyName(companyName);
  if (!exactNorm) return { vendor: null, conflict: false };
  const strippedNorm = stripCompanyLegalSuffixes(companyName);

  const candidates = [];
  if (targetRfq && Array.isArray(targetRfq.assignedVendors)) {
    candidates.push(...targetRfq.assignedVendors);
  }
  const allVendors = typeof storeService.getVendors === 'function'
    ? await storeService.getVendors().catch(() => [])
    : [];
  const seenIds = new Set();
  const uniquePool = [];
  for (const v of [...candidates, ...(Array.isArray(allVendors) ? allVendors : [])]) {
    if (!v) continue;
    const key = v.id ? `id:${v.id}` : `name:${normalizeCompanyName(v.name || v.companyName)}`;
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    uniquePool.push(v);
  }

  const exactMatches = uniquePool.filter(
    (v) => normalizeCompanyName(v.name || v.companyName || v.organizationName) === exactNorm
  );
  if (exactMatches.length === 1) return { vendor: exactMatches[0], conflict: false };
  if (exactMatches.length > 1) return { vendor: null, conflict: true };

  if (strippedNorm) {
    const strippedMatches = uniquePool.filter(
      (v) => stripCompanyLegalSuffixes(v.name || v.companyName || v.organizationName) === strippedNorm
    );
    if (strippedMatches.length === 1) return { vendor: strippedMatches[0], conflict: false };
    if (strippedMatches.length > 1) return { vendor: null, conflict: true };
  }
  return { vendor: null, conflict: false };
}

async function escalateEmailFailureToCm({ targetRfq = null, message = {}, status, detail = '' } = {}) {
  const cmEmail = String(
    targetRfq?.assignedCategoryManagerEmail ||
    targetRfq?.categoryManagerEmail ||
    process.env.CATEGORY_MANAGER_EMAIL ||
    ''
  ).trim();
  if (!cmEmail) {
    logger.warn('Email quote failure logged; no assigned Category Manager email configured for escalation', {
      status,
      rfqNumber: targetRfq?.rfqNumber || null,
      fromAddress: message?.fromAddress || null,
    }, 'EMAIL_GATEWAY');
    return false;
  }
  try {
    if (typeof mailerService.deliver === 'function') {
      await mailerService.deliver({
        from: typeof mailerService.fromAddress === 'function' ? mailerService.fromAddress() : undefined,
        to: cmEmail,
        subject: `[Action Required] Email Quote Processing Failure (${status})${targetRfq?.rfqNumber ? ` - ${targetRfq.rfqNumber}` : ''}`,
        text: [
          `Status: ${status}`,
          `RFQ: ${targetRfq?.rfqNumber || 'Unknown'}`,
          `From: ${message?.fromAddress || 'Unknown'}`,
          `Subject: ${message?.subject || ''}`,
          `Detail: ${detail || ''}`,
        ].join('\n'),
      }, 'email quote failure CM escalation');
    }
    return true;
  } catch (err) {
    logger.warn('Failed to send CM failure escalation email', {
      error: err?.message,
      cmEmail,
      status,
      rfqNumber: targetRfq?.rfqNumber || null,
    }, 'EMAIL_GATEWAY');
    return false;
  }
}

async function processCompanyNameOnlyQuoteMessage(message, targetRfq, attribution = {}) {
  const vendorName = String(attribution.explicitVendorCompanyName || '').trim();
  const normalizedRfqStatus = String(targetRfq.status || '').trim().toLowerCase();
  const closedStatuses = new Set(['closed', 'expired', 'cancelled', 'canceled', 'awarded', 'po generated']);
  if (closedStatuses.has(normalizedRfqStatus) || targetRfq.poFinalised === true) {
    const detail = `RFQ ${targetRfq.rfqNumber} is ${targetRfq.status || 'Closed'} and no longer accepts email quotations.`;
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.RFQ_CLOSED, detail });
    return {
      status: INGESTION_OUTCOME.RFQ_CLOSED,
      detail,
      message,
      rfq: targetRfq,
      vendorId: null,
      actualVendorEmail: attribution.explicitVendorEmail || message.fromAddress || null,
    };
  }

  const normalizedVendorName = normalizeCompanyName(vendorName);
  const existingQuotes = Array.isArray(targetRfq.quotes) ? targetRfq.quotes : [];
  const existingQuote = existingQuotes.find(
    (q) => q && !q.vendorId && normalizeCompanyName(q.vendorName) === normalizedVendorName
  ) || null;
  const isResubmission = Boolean(existingQuote);

  const rfqItems =
    Array.isArray(targetRfq.extractedEntities) && targetRfq.extractedEntities.length > 0
      ? targetRfq.extractedEntities
      : Array.isArray(targetRfq.lineItems)
        ? targetRfq.lineItems
        : [];
  let extraction = null;
  try {
    extraction = await geminiService.extractQuotationFromEmail(
      {
        bodyText: message.bodyText || message.textBody || message.text,
        bodyHtml: message.bodyHtml || message.htmlBody || message.html,
        subject: message.subject,
        fromAddress: message.fromAddress,
        attachments: message.attachments || [],
      },
      targetRfq
    );
  } catch (err) {
    logger.error('AI quotation extraction failed for company-name quote', err, 'EMAIL_GATEWAY');
    extraction = null;
  }

  const rfqQuantities = rfqItems.map((it) => Number(it.quantity));
  const rfqQty = rfqQuantities.length > 0 && rfqQuantities.every((q) => Number.isFinite(q) && q > 0)
    ? rfqQuantities.reduce((acc, q) => acc + q, 0)
    : 0;

  let unitPriceNum = Number(extraction?.unitPrice);
  if ((!unitPriceNum || isNaN(unitPriceNum) || unitPriceNum <= 0) && Number(extraction?.totalPrice) > 0 && rfqQty > 0) {
    unitPriceNum = Math.round(Number(extraction.totalPrice) / rfqQty);
  }
  if ((!unitPriceNum || isNaN(unitPriceNum) || unitPriceNum <= 0) && Array.isArray(extraction?.lineItemQuotes)) {
    const firstPriced = extraction.lineItemQuotes.find((lq) => Number(lq?.unitPrice) > 0);
    if (firstPriced) unitPriceNum = Number(firstPriced.unitPrice);
  }
  const hasOptionalEditField = Boolean(
    isResubmission && extraction && (
      extraction.leadTimeDays != null ||
      extraction.warrantyYears != null ||
      Boolean(extraction.warranty) ||
      extraction.gstPercent != null ||
      extraction.discountPercent != null ||
      Boolean(extraction.paymentTerms) ||
      Boolean(extraction.remarks)
    )
  );
  if ((!unitPriceNum || isNaN(unitPriceNum) || unitPriceNum <= 0) && hasOptionalEditField) {
    unitPriceNum = Number(existingQuote.unitPrice);
  }

  if (!extraction || !unitPriceNum || isNaN(unitPriceNum) || unitPriceNum <= 0) {
    const detail = EMAIL_GATEWAY_MESSAGES.QUOTE_VALIDATION_FAILED_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber)
      .replace('{vendorName}', vendorName)
      .replace('{reason}', 'Missing mandatory unit price');
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED, detail });
    return {
      status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED,
      detail,
      message,
      rfq: targetRfq,
      vendorId: null,
      actualVendorEmail: attribution.explicitVendorEmail || message.fromAddress || null,
    };
  }

  const effectiveDiscount = extraction.discountPercent != null ? Number(extraction.discountPercent) : (existingQuote?.discountPercent ?? 0);
  const parsedCompanyGst = extraction.gstPercent != null ? parseOptionalPercentToken(extraction.gstPercent, 'GST (%)') : { status: 'empty', value: null };
  const effectiveGst = parsedCompanyGst.status === 'value'
    ? parsedCompanyGst.value
    : (parsedCompanyGst.status === 'invalid' ? null : (existingQuote?.gstPercent ?? null));
  const totalPrice = (Number(extraction.totalPrice) > 0 ? Number(extraction.totalPrice) : null) ?? (
    rfqQty > 0
      ? Math.round(unitPriceNum * rfqQty * (1 - Math.max(0, Math.min(100, Number(effectiveDiscount) || 0)) / 100) * (1 + Math.max(0, Number(effectiveGst) || 0) / 100) * 100) / 100
      : null
  );
  const quoteId = existingQuote?.id || `q-unreg-${crypto.randomUUID()}`;
  const quoteCurrency = normalizeCurrencyCode(extraction.currency || targetRfq.currency);
  const incomingQuote = {
    id: quoteId,
    vendorId: null,
    vendorName,
    isRegisteredVendor: false,
    vendorCategory: 'Unregistered Email Supplier',
    currency: quoteCurrency,
    unitPrice: unitPriceNum,
    totalPrice,
    discountPercent: effectiveDiscount,
    gstPercent: effectiveGst,
    leadTimeDays: extraction.leadTimeDays ?? existingQuote?.leadTimeDays ?? null,
    warrantyYears: extraction.warrantyYears ?? existingQuote?.warrantyYears ?? null,
    ...(extraction.warranty || existingQuote?.warranty ? { warranty: extraction.warranty || existingQuote.warranty } : {}),
    paymentTerms: extraction.paymentTerms || existingQuote?.paymentTerms || '',
    remarks: extraction.remarks || existingQuote?.remarks || 'Email quotation submitted',
    submittedAt: new Date().toISOString(),
    source: 'email',
    submissionMethod: 'Email Submission',
    sourceMessageId: message.messageId || null,
    submittedByEmail: message.fromAddress || null,
    ...(attribution.explicitVendorEmail ? { contactEmail: attribution.explicitVendorEmail } : {}),
    ...(attribution.contactName ? { contactName: attribution.contactName } : {}),
    ...(attribution.contactPhone ? { contactPhone: attribution.contactPhone } : {}),
    lineItemQuotes: Array.isArray(extraction.lineItemQuotes) ? extraction.lineItemQuotes : (existingQuote?.lineItemQuotes || []),
  };

  // Update rfqs.raw -> $.quotes[] directly WITHOUT creating vendors, rfq_vendor_invites,
  // vendor_credit_transactions, or rfq_unlocks rows.
  const trackedQuote = typeof storeService.applyQuoteBidPriceHistory === 'function'
    ? storeService.applyQuoteBidPriceHistory(
        incomingQuote,
        existingQuote ? [{ ...existingQuote, vendorId: undefined }] : [],
        targetRfq.currency,
        targetRfq.currencyName,
        targetRfq.extractedEntities || targetRfq.lineItems || []
      )
    : incomingQuote;
  trackedQuote.id = quoteId;
  trackedQuote.vendorId = null;
  trackedQuote.isRegisteredVendor = false;
  if (existingQuote) {
    const prevCount = Number(existingQuote.submissionCount) >= 1 ? Math.floor(Number(existingQuote.submissionCount)) : 1;
    trackedQuote.submissionCount = prevCount + 1;
    trackedQuote.revisionCount = prevCount;
    trackedQuote.hasResubmitted = true;
    trackedQuote.initialUnitPrice = existingQuote.initialUnitPrice ?? existingQuote.unitPrice;
    trackedQuote.initialQuotedPrice = existingQuote.initialQuotedPrice ?? existingQuote.totalPrice;
    trackedQuote.initialTotalAmount = existingQuote.initialTotalAmount ?? existingQuote.totalPrice;
    trackedQuote.finalUnitPrice = unitPriceNum;
    trackedQuote.finalNegotiatedPrice = totalPrice;
  }

  const nextQuotes = existingQuote
    ? existingQuotes.map((q) => (q && q.id === existingQuote.id ? trackedQuote : q))
    : [...existingQuotes, trackedQuote];
  const updatedRFQ = typeof storeService.updateRFQ === 'function'
    ? storeService.updateRFQ(targetRfq.id, { quotes: nextQuotes, quotesCount: nextQuotes.length })
    : { ...targetRfq, quotes: nextQuotes, quotesCount: nextQuotes.length };

  storeService.addAuditLog({
    userEmail: message.fromAddress || SYSTEM_ACTOR_EMAIL,
    action: `Quotation for ${targetRfq.rfqNumber} received via email for unregistered supplier ${vendorName} (no vendor account or credit created)`,
    rfqNumber: targetRfq.rfqNumber,
  });

  // Zero outbound vendor ACKs and zero CM escalations on success.
  return {
    status: isResubmission ? INGESTION_OUTCOME.QUOTE_UPDATED : INGESTION_OUTCOME.QUOTE_INGESTED,
    detail: EMAIL_GATEWAY_MESSAGES.QUOTE_INGESTED_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber)
      .replace('{vendorName}', vendorName),
    message,
    quote: trackedQuote,
    rfq: updatedRFQ || targetRfq,
    vendorId: null,
    actualVendorEmail: attribution.explicitVendorEmail || message.fromAddress || null,
  };
}

async function resolveVendorAttribution(message, targetRfq = null, config = {}) {
  const fromEmail = String(message.fromAddress || '').trim().toLowerCase();
  const inboundCc = extractNormalizedCcEmails(message, config);
  if (!fromEmail || getExcludedGatewayAddresses(config).includes(fromEmail)) {
    return {
      vendorRecord: null,
      isCcAttributed: false,
      actualVendorEmail: null,
      submittedByEmail: fromEmail || null,
      ccRecipients: inboundCc,
    };
  }

  const emailOf = (v, fallback) => String(v.email || v.corporateEmail || fallback).trim().toLowerCase();

  // Priority 1 & 2: Explicit vendor email ID and/or explicit company name (from body/Regards).
  const explicit = extractExplicitVendorDetails(message);
  let explicitEmailVendor = null;
  if (explicit.explicitVendorEmail && !getExcludedGatewayAddresses(config).includes(explicit.explicitVendorEmail)) {
    explicitEmailVendor = await resolveVendorDirectMatch(explicit.explicitVendorEmail, targetRfq);
  }
  let explicitCompanyResult = { vendor: null, conflict: false };
  if (explicit.explicitVendorCompanyName) {
    explicitCompanyResult = await resolveVendorByCompanyName(explicit.explicitVendorCompanyName, targetRfq);
  }
  if (
    explicitCompanyResult.conflict ||
    (explicitEmailVendor && explicitCompanyResult.vendor && String(explicitEmailVendor.id) !== String(explicitCompanyResult.vendor.id))
  ) {
    return {
      vendorRecord: null,
      conflict: true,
      isCcAttributed: false,
      actualVendorEmail: explicit.explicitVendorEmail || null,
      submittedByEmail: fromEmail,
      ccRecipients: inboundCc,
      ...explicit,
    };
  }
  if (explicitEmailVendor) {
    return {
      vendorRecord: explicitEmailVendor,
      isCcAttributed: false,
      actualVendorEmail: emailOf(explicitEmailVendor, explicit.explicitVendorEmail),
      submittedByEmail: fromEmail,
      ccRecipients: inboundCc,
      ...explicit,
    };
  }
  if (explicitCompanyResult.vendor) {
    return {
      vendorRecord: explicitCompanyResult.vendor,
      isCcAttributed: false,
      actualVendorEmail: emailOf(explicitCompanyResult.vendor, explicit.explicitVendorEmail || fromEmail),
      submittedByEmail: fromEmail,
      ccRecipients: inboundCc,
      ...explicit,
    };
  }
  // If explicit company name did NOT match any registered vendor (and no conflicting registered email),
  // allow company-name-only quote WITHOUT creating any vendor account or invite row.
  if (explicit.explicitVendorCompanyName && !explicitEmailVendor) {
    return {
      vendorRecord: null,
      isUnregisteredCompanyQuote: true,
      isCcAttributed: false,
      actualVendorEmail: explicit.explicitVendorEmail || fromEmail,
      submittedByEmail: fromEmail,
      ccRecipients: inboundCc,
      ...explicit,
    };
  }

  // Priority 3: Direct From: match
  const directMatch = await resolveVendorDirectMatch(fromEmail, targetRfq);
  if (directMatch) {
    return {
      vendorRecord: directMatch,
      isCcAttributed: false,
      actualVendorEmail: emailOf(directMatch, fromEmail),
      submittedByEmail: fromEmail,
      ccRecipients: inboundCc,
    };
  }

  // Step B: CC: fallback attribution (scan all CC addresses for invited/eligible vendor)
  if (inboundCc.length > 0) {
    const ccMatches = [];
    for (const ccEmail of inboundCc) {
      const candidate = await resolveVendorDirectMatch(ccEmail, targetRfq);
      if (!candidate) continue;
      if (targetRfq && !(await storeService.isVendorInvitedToRfq(targetRfq, candidate, ccEmail))) {
        continue;
      }
      ccMatches.push({ vendor: candidate, matchedEmail: ccEmail });
    }
    if (ccMatches.length > 0) {
      const fromDomain = fromEmail.split('@')[1];
      const domainPreferred = ccMatches.find((m) => m.matchedEmail.split('@')[1] === fromDomain);
      const chosen = domainPreferred || ccMatches[0];
      return {
        vendorRecord: chosen.vendor,
        isCcAttributed: true,
        actualVendorEmail: emailOf(chosen.vendor, chosen.matchedEmail),
        submittedByEmail: fromEmail,
        ccRecipients: inboundCc,
      };
    }
  }

  // Fallback: domain match or sole assigned vendor on targetRfq
  if (targetRfq) {
    const assigned = Array.isArray(targetRfq.assignedVendors) ? targetRfq.assignedVendors : [];
    const domain = fromEmail.split('@')[1];
    const genericDomains = ['gmail.com', 'yahoo.com', 'outlook.com', 'hotmail.com', 'icloud.com', 'live.com', 'protonmail.com'];
    if (domain && !genericDomains.includes(domain)) {
      const domainMatch = assigned.find((v) => v.email && v.email.toLowerCase().endsWith(`@${domain}`));
      if (domainMatch) {
        return {
          vendorRecord: domainMatch,
          isCcAttributed: false,
          actualVendorEmail: emailOf(domainMatch, fromEmail),
          submittedByEmail: fromEmail,
          ccRecipients: inboundCc,
        };
      }
    }
    const bodyTextForGuard = String(message.bodyText || message.rawBodyText || '');
    const hasExplicitVendorMentionOrRegards = /\b(regards|vendor\s+name|supplier\s+name|vendor\s+email|supplier\s+email|company\s+name)\b/i.test(bodyTextForGuard);
    if (assigned.length === 1 && !hasExplicitVendorMentionOrRegards) {
      return {
        vendorRecord: assigned[0],
        isCcAttributed: false,
        actualVendorEmail: emailOf(assigned[0], fromEmail),
        submittedByEmail: fromEmail,
        ccRecipients: inboundCc,
      };
    }
  }

  return {
    vendorRecord: null,
    isCcAttributed: false,
    actualVendorEmail: null,
    submittedByEmail: fromEmail,
    ccRecipients: inboundCc,
  };
}

/**
 * Resolve vendor record from sender email address or vendor directory.
 * Configured internal platform / gateway addresses are NEVER resolved as a vendor.
 */
async function resolveVendorFromEmail(fromAddress, targetRfq = null, message = null) {
  if (!fromAddress) return null;
  const attribution = await resolveVendorAttribution(
    message ? { ...message, fromAddress } : { fromAddress },
    targetRfq
  );
  return attribution.vendorRecord;
}

function isVendorIssueOrQueryMessage(message) {
  if (!message) return false;
  const text = [message.bodyText, message.textBody, message.text, message.subject].filter(Boolean).join('\n').toLowerCase();
  const issueKeywords = [
    /\b(issue|query|clarification|doubt|question|enquiry|inquiry|concern|problem)\b/i,
    /\b(unable to quote|cannot quote|cannot provide|drawing missing|specification unclear|datasheet missing|specs missing)\b/i,
    /\b(please clarify|could you explain|please confirm|request for clarification|need more info|more details required)\b/i,
    /\b(delivery location unclear|payment terms query|not able to bid|technical question)\b/i,
  ];
  return issueKeywords.some((pattern) => pattern.test(text));
}

/**
 * Determines whether an RFQ operates under Version 1 (Mode 1 - Client Roster)
 * or Version 3 (Mode 3 - Hybrid Sourcing).
 * For V1 and V3, vendor quotation failures CC the buyer; for V0 and V2, they do not.
 */
function isV1OrV3Rfq(rfq) {
  if (!rfq) return false;
  const rawMode = String(rfq.sourcingMode || rfq.sourcing_mode || rfq.mode || 'mode_1').trim().toLowerCase();
  const normalized = (RFQ_MODE_MAP && RFQ_MODE_MAP[rawMode]) || rawMode;
  if (normalized === RFQ_MODES.MODE_1 || normalized === RFQ_MODES.MODE_3) {
    return true;
  }
  if (normalized === RFQ_MODES.MODE_0 || normalized === RFQ_MODES.MODE_2) {
    return false;
  }
  if (normalized.includes('1') || normalized.includes('3') || normalized.includes('roster')) {
    return true;
  }
  return false;
}

/**
 * Ingests a vendor quotation received via email into the referenced RFQ.
 */
async function processVendorQuoteMessage(message, targetRfq, vendorRecord, attribution = {}) {
  const isCcAttributed = Boolean(attribution.isCcAttributed);
  const actualVendorEmail = attribution.actualVendorEmail || vendorRecord.email;
  const inboundCcEmails = extractNormalizedCcEmails(message);
  const buyerEmail = storeService.resolveBuyerEmailForRFQ(targetRfq);
  const buyerNormalized = buyerEmail ? String(buyerEmail).toLowerCase().trim() : '';
  const replyRecipients = isCcAttributed
    ? buildCcReplyRecipients({
        fromAddress: message.fromAddress,
        actualVendorEmail,
        inboundCc: inboundCcEmails.filter((addr) => addr !== buyerNormalized),
      })
    : { to: message.fromAddress, ccList: [], cc: undefined };

  logger.info(
    `Processing inbound vendor quotation email for RFQ ${targetRfq.rfqNumber} from ${vendorRecord.name} (${message.fromAddress})`,
    {
      rfqNumber: targetRfq.rfqNumber,
      vendorId: vendorRecord.id,
      fromAddress: message.fromAddress,
      isCcAttributed,
      actualVendorEmail: isCcAttributed ? actualVendorEmail : undefined,
      ccRecipients: replyRecipients.ccList.length > 0 ? replyRecipients.ccList : undefined,
    },
    'EMAIL_GATEWAY'
  );

  const isV1OrV3 = isV1OrV3Rfq(targetRfq);
  const replyToAddress = String(replyRecipients.to || message.fromAddress || '').trim().toLowerCase();
  const incomingCc = Array.isArray(message.cc) ? message.cc : (message.cc ? [message.cc] : []);

  // Sanitize incoming CC: strip excluded addresses and, if not V1 or V3, exclude buyer from CC
  const sanitizedIncomingCc = incomingCc.filter((c) => {
    if (!c) return false;
    const normalized = String(c).toLowerCase().trim();
    if (EXCLUDED_NOTIFICATION_RECIPIENTS.includes(normalized)) {
      return false;
    }
    if (!isV1OrV3 && buyerNormalized && normalized === buyerNormalized) {
      return false;
    }
    return true;
  });

  // General failure notifications (credits exhausted, portal redirect, issue/clarification):
  // V1/V3 include buyer CC; V0/V2 omit buyer CC. For CC-attributed replies, keep vendor + inbound CCs deduplicated.
  const failureCcSeen = new Set();
  const failureCcList = [];
  for (const candidate of [
    isV1OrV3 ? buyerEmail : null,
    ...(isCcAttributed ? replyRecipients.ccList : []),
    ...sanitizedIncomingCc,
    VENDOR_QUOTE_SUPPORT_CC,
  ]) {
    const clean = String(candidate || '').trim();
    const norm = clean.toLowerCase();
    if (!norm || norm === replyToAddress || EXCLUDED_NOTIFICATION_RECIPIENTS.includes(norm) || failureCcSeen.has(norm)) {
      continue;
    }
    failureCcSeen.add(norm);
    failureCcList.push(norm);
  }
  const failureCc = failureCcList.length > 0 ? failureCcList.join(', ') : undefined;

  // "Action Required – Quotation Could Not Be Processed" goes To the replying sender and CCs only the
  // active internal alert recipients (plus CC-attributed recipients when applicable).
  const quoteFailureCc = isCcAttributed
    ? Array.from(new Set([...QUOTE_FAILURE_ALERT.CC_RECIPIENTS, ...replyRecipients.ccList].filter(Boolean))).join(', ')
    : QUOTE_FAILURE_ALERT.CC_RECIPIENTS.join(', ');

  // Close/expired/cancelled/awarded RFQs reject new or updated email quotes silently (0 vendor emails).
  const normalizedRfqStatus = String(targetRfq.status || '').trim().toLowerCase();
  const closedStatuses = new Set(['closed', 'expired', 'cancelled', 'canceled', 'awarded', 'po generated']);
  if (closedStatuses.has(normalizedRfqStatus) || targetRfq.poFinalised === true) {
    logger.warn(
      `Vendor quote email from ${vendorRecord.name} rejected: RFQ ${targetRfq.rfqNumber} is ${targetRfq.status}`,
      { rfqNumber: targetRfq.rfqNumber, rfqStatus: targetRfq.status, vendorId: vendorRecord.id, fromAddress: message.fromAddress },
      'EMAIL_GATEWAY'
    );
    storeService.addAuditLog({
      userEmail: message.fromAddress || SYSTEM_ACTOR_EMAIL,
      action: `Quotation email from ${vendorRecord.name} for ${targetRfq.rfqNumber} rejected: RFQ is ${targetRfq.status}`,
      rfqNumber: targetRfq.rfqNumber,
    });
    const detail = `RFQ ${targetRfq.rfqNumber} is ${targetRfq.status || 'Closed'} and no longer accepts email quotations.`;
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.RFQ_CLOSED, detail });
    return {
      status: INGESTION_OUTCOME.RFQ_CLOSED,
      detail,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
    };
  }

  const existingVendorQuote = Array.isArray(targetRfq.quotes)
    ? targetRfq.quotes.find((q) => q && String(q.vendorId) === String(vendorRecord.id))
    : null;
  const isResubmission = Boolean(existingVendorQuote);

  const handleCreditsExhausted = async (subscriptionPlanLabel = 'free_trial') => {
    logger.warn(
      `Vendor quote reply from ${vendorRecord.name} for RFQ ${targetRfq.rfqNumber} rejected: quotation credits exhausted (subscriptionPlan: ${subscriptionPlanLabel})`,
      { rfqNumber: targetRfq.rfqNumber, vendorId: vendorRecord.id, fromAddress: message.fromAddress },
      'EMAIL_GATEWAY'
    );

    storeService.addAuditLog({
      userEmail: message.fromAddress || SYSTEM_ACTOR_EMAIL,
      action: `Quotation email from ${vendorRecord.name} for ${targetRfq.rfqNumber} rejected: quotation credits exhausted (subscription required)`,
      rfqNumber: targetRfq.rfqNumber,
    });

    // Zero outbound vendor emails on VENDOR_DIRECT_RFQ_EMAIL_ADDRESS.
    return {
      status: INGESTION_OUTCOME.CREDITS_EXHAUSTED,
      detail: (EMAIL_GATEWAY_MESSAGES.CREDITS_EXHAUSTED_DETAIL || 'Vendor quotation credits exhausted')
        .replace('{rfqNumber}', targetRfq.rfqNumber)
        .replace('{vendorName}', vendorRecord.name),
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
    };
  };

  // Validate vendor quotation eligibility: buyer-mapped vendors get unlimited quotations on their buyer's RFQs;
  // otherwise 5 free quotation credits, then active subscription required.
  // Allow 0-credit vendors to submit clarification inquiries or resubmit an already-quoted RFQ.
  const eligibility = storeService.checkVendorQuotationEligibility(vendorRecord, targetRfq);
  const looksLikeInquiry = isVendorIssueOrQueryMessage(message);
  if (!eligibility.eligible && !isResubmission && !looksLikeInquiry) {
    return handleCreditsExhausted(eligibility.subscriptionPlan);
  }

  const rfqItems =
    Array.isArray(targetRfq.extractedEntities) && targetRfq.extractedEntities.length > 0
      ? targetRfq.extractedEntities
      : Array.isArray(targetRfq.lineItems)
        ? targetRfq.lineItems
        : [];
  const itemCount = rfqItems.length;
  let extraction = null;
  try {
    extraction = await geminiService.extractQuotationFromEmail(
      {
        bodyText: message.bodyText || message.textBody || message.text,
        bodyHtml: message.bodyHtml || message.htmlBody || message.html,
        subject: message.subject,
        fromAddress: message.fromAddress,
        attachments: message.attachments || [],
      },
      targetRfq
    );
  } catch (extractErr) {
    logger.error('AI quotation extraction failed with error', extractErr, 'EMAIL_GATEWAY');
    extraction = null;
  }

  // A vendor's question or issue is logged as an inquiry whether or not AI extraction ran, so
  // the failure branch yields to it. Only a message that should have been a quote is refused here.
  if ((!extraction || extraction.success === false) && !isVendorIssueOrQueryMessage(message)) {
    logger.warn(
      `Vendor quote from ${vendorRecord.name} for RFQ ${targetRfq.rfqNumber} failed AI extraction`,
      { rfqNumber: targetRfq.rfqNumber, vendorId: vendorRecord.id, fromAddress: message.fromAddress },
      'EMAIL_GATEWAY'
    );

    // Zero outbound vendor emails on VENDOR_DIRECT_RFQ_EMAIL_ADDRESS.
    const detail = EMAIL_GATEWAY_MESSAGES.QUOTE_VALIDATION_FAILED_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber)
      .replace('{vendorName}', vendorRecord.name)
      .replace('{reason}', 'AI extraction error');
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED, detail });
    return {
      status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED,
      detail,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
    };
  }

  // Total RFQ quantity, used only to derive a unit price from a stated total. It is 0 when
  // any line has no stated quantity, so no unit price is derived from a guessed quantity.
  const rfqQuantities = rfqItems.map((it) => Number(it.quantity));
  const rfqQty = rfqQuantities.length > 0 && rfqQuantities.every((q) => Number.isFinite(q) && q > 0)
    ? rfqQuantities.reduce((acc, q) => acc + q, 0)
    : 0;

  const emailText = [message.bodyText, message.textBody, message.text, message.subject].filter(Boolean).join('\n');
  const hasExplicitExtractionIssue = Boolean(
    extraction && (extraction.isQuery || extraction.hasIssue || extraction.isInquiry)
  );
  const extractedLineItemQuotes = extraction && Array.isArray(extraction.lineItemQuotes)
    ? extraction.lineItemQuotes
    : [];
  const hasExtractedQuotePrice = Boolean(
    extraction && (
      Number(extraction.unitPrice) > 0 ||
      (Number(extraction.totalPrice) > 0 && rfqQty > 0) ||
      extractedLineItemQuotes.some((lq) => Number(lq && lq.unitPrice) > 0)
    )
  );
  // Genuine clarification queries lack extracted pricing or are flagged by AI; courtesy sign-offs
  // ("feel free to call for any doubt or query") below a valid priced quotation must still ingest.
  const isIssueOrQuery = hasExplicitExtractionIssue || (!hasExtractedQuotePrice && isVendorIssueOrQueryMessage(message));

  if (isIssueOrQuery) {
    logger.warn(
      `Vendor reply from ${vendorRecord.name} for RFQ ${targetRfq.rfqNumber} identified as an issue/query. Failing quotation creation and withholding bid generation.`,
      { rfqNumber: targetRfq.rfqNumber, vendorId: vendorRecord.id, fromAddress: message.fromAddress },
      'EMAIL_GATEWAY'
    );

    let inquiryResult;
    if (typeof storeService.addInquiryToRFQ === 'function') {
      try {
        inquiryResult = await storeService.addInquiryToRFQ(targetRfq.id, {
          message: emailText,
          vendorName: vendorRecord.name,
          vendorEmail: message.fromAddress,
          vendorId: vendorRecord.id,
          messageId: message.messageId,
        });
        if (!inquiryResult) {
          throw new Error(`RFQ ${targetRfq.rfqNumber} disappeared before its vendor inquiry could be saved.`);
        }
      } catch (inqErr) {
        logger.error('Failed to log vendor inquiry to RFQ', inqErr, 'EMAIL_GATEWAY');
        throw inqErr;
      }
    }

    if (!inquiryResult?.duplicate) {
      storeService.addAuditLog({
        userEmail: message.fromAddress || SYSTEM_ACTOR_EMAIL,
        action: `Quotation creation failed for ${targetRfq.rfqNumber} from ${vendorRecord.name}: Reply identified as vendor issue/query. Bid not generated.`,
        rfqNumber: targetRfq.rfqNumber,
      });
    }

    // Zero outbound vendor emails on VENDOR_DIRECT_RFQ_EMAIL_ADDRESS.
    return {
      status: INGESTION_OUTCOME.INQUIRY_LOGGED,
      detail: `Clarification inquiry logged for RFQ ${targetRfq.rfqNumber} from ${vendorRecord.name}. Quotation was not generated.`,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
      isIssueOrQuery: true,
    };
  }

  // Email bids are supported only for RFQs that have at most ten items.
  if (itemCount > 10) {
    logger.warn(
      `RFQ ${targetRfq.rfqNumber} has ${itemCount} items (>10 items threshold). Directing vendor ${vendorRecord.name} to Vendor Portal for Excel upload.`,
      { rfqNumber: targetRfq.rfqNumber, itemCount, vendorEmail: message.fromAddress },
      'EMAIL_GATEWAY'
    );

    // Zero outbound vendor emails on VENDOR_DIRECT_RFQ_EMAIL_ADDRESS.
    return {
      status: INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED,
      detail: `RFQ ${targetRfq.rfqNumber} has ${itemCount} line items (>10 limit for email bidding). Vendor directed to Procucev Portal for Excel template upload.`,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
    };
  }

  // Prevent blanket unitPrice fan-out on multi-line RFQs: require line-item attribution.
  const incomingEmailLines = Array.isArray(extraction.lineItemQuotes) ? extraction.lineItemQuotes : [];
  const hasQuotedLineItem = incomingEmailLines.some((lq) => lq && lq.isQuoted !== false && parseUnitPriceToken(lq.unitPrice ?? lq.unitRate).status === 'quoted');
  const hasExplicitNaLineItem = incomingEmailLines.some((lq) => lq && (lq.isQuoted === false || parseUnitPriceToken(lq.unitPrice ?? lq.unitRate).explicitNa));
  if (itemCount > 1 && !hasQuotedLineItem && !hasExplicitNaLineItem && !isResubmission && Number(extraction.unitPrice) > 0) {
    logger.warn(
      `Email quote for multi-line RFQ ${targetRfq.rfqNumber} from ${vendorRecord.name} provided a blanket unit price with no line-item mapping. Routing to clarification.`,
      { rfqNumber: targetRfq.rfqNumber, itemCount, vendorId: vendorRecord.id },
      'EMAIL_GATEWAY'
    );
    if (typeof storeService.addInquiryToRFQ === 'function') {
      await storeService.addInquiryToRFQ(targetRfq.id, {
        message: emailText,
        vendorName: vendorRecord.name,
        vendorEmail: message.fromAddress,
        vendorId: vendorRecord.id,
        messageId: message.messageId,
      });
    }
    return {
      status: INGESTION_OUTCOME.INQUIRY_LOGGED,
      detail: `Clarification logged for multi-line RFQ ${targetRfq.rfqNumber}: blanket unit price cannot be mapped across ${itemCount} items.`,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
      isIssueOrQuery: true,
    };
  }

  let unitPriceNum = Number(extraction.unitPrice);
  // Only derive unitPrice from totalPrice / rfqQty on single-item RFQs (never divide across mixed/multi-line RFQs).
  if ((!extraction.unitPrice || isNaN(unitPriceNum) || unitPriceNum <= 0) && itemCount === 1 && Number(extraction.totalPrice) > 0 && rfqQty > 0) {
    extraction.unitPrice = Math.round((Number(extraction.totalPrice) / rfqQty) * 100) / 100;
    unitPriceNum = extraction.unitPrice;
  }
  if ((!extraction.unitPrice || isNaN(unitPriceNum) || unitPriceNum <= 0) && incomingEmailLines.length > 0) {
    const firstPriced = incomingEmailLines.find((lq) => lq && lq.isQuoted !== false && Number(lq.unitPrice ?? lq.unitRate) > 0);
    if (firstPriced) {
      extraction.unitPrice = Number(firstPriced.unitPrice ?? firstPriced.unitRate);
      unitPriceNum = extraction.unitPrice;
    }
  }

  // Partial edit exemption: on follow-up edits targeting an existing qid, allow omitting unitPrice
  // when updating optional terms (warranty, lead time, GST, payment terms, remarks) or marking items NA.
  const hasOptionalEditField = Boolean(
    isResubmission && extraction && (
      hasExplicitNaLineItem ||
      extraction.leadTimeDays != null ||
      extraction.warrantyYears != null ||
      Boolean(extraction.warranty) ||
      extraction.gstPercent != null ||
      extraction.discountPercent != null ||
      Boolean(extraction.paymentTerms) ||
      Boolean(extraction.remarks)
    )
  );
  if ((!extraction.unitPrice || isNaN(unitPriceNum) || unitPriceNum <= 0) && hasOptionalEditField) {
    extraction.unitPrice = Number(existingVendorQuote.unitPrice);
    unitPriceNum = extraction.unitPrice;
  }

  if (!extraction.unitPrice || isNaN(unitPriceNum) || unitPriceNum <= 0) {
    const rfqCurrencyCode = normalizeCurrencyCode(targetRfq.currency);
    const rfqCurrencyName = resolveCurrencyNameForCode(rfqCurrencyCode, targetRfq.currencyName);
    const rfqCurrencyTag = getCurrencyHeaderTag(rfqCurrencyCode, rfqCurrencyName);
    logger.warn(
      `Vendor quote from ${vendorRecord.name} for RFQ ${targetRfq.rfqNumber} failed validation: missing or invalid unit price (${extraction.unitPrice})`,
      { rfqNumber: targetRfq.rfqNumber, vendorId: vendorRecord.id, fromAddress: message.fromAddress, expectedCurrency: rfqCurrencyTag },
      'EMAIL_GATEWAY'
    );

    // Zero outbound vendor emails on VENDOR_DIRECT_RFQ_EMAIL_ADDRESS.
    const detail = EMAIL_GATEWAY_MESSAGES.QUOTE_VALIDATION_FAILED_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber)
      .replace('{vendorName}', vendorRecord.name)
      .replace('{reason}', 'Missing mandatory unit price');
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED, detail });
    return {
      status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED,
      detail,
      message,
      rfq: targetRfq,
      vendorId: vendorRecord.id,
      actualVendorEmail,
    };
  }

  // Automatic backend Total Amount calculation when omitted:
  // Match strictly by lineItemId or unique normalized itemName — NEVER positional index rfqItems[idx].
  const effectiveDiscount = extraction.discountPercent != null ? Number(extraction.discountPercent) : (existingVendorQuote?.discountPercent ?? null);
  const topGstParsed = extraction.gstPercent != null ? parseOptionalPercentToken(extraction.gstPercent, 'GST (%)') : { status: 'empty', value: null };
  const effectiveGst = topGstParsed.status === 'value'
    ? topGstParsed.value
    : (topGstParsed.status === 'invalid' ? null : (existingVendorQuote?.gstPercent ?? null));
  const uniqueNameMap = buildUniqueNameIndex(rfqItems);
  const invalidGstItemsMap = new Map();
  const computedLines = incomingEmailLines.length > 0
    ? incomingEmailLines
        .map((lq) => {
          if (!lq || typeof lq !== 'object') return null;
          const matchedRfqItem = matchCanonicalRfqItem(lq, rfqItems, uniqueNameMap);
          if (!matchedRfqItem && itemCount > 1) {
            logger.warn(
              `Unmatched email quote line item "${lq.itemName || ''}" for RFQ ${targetRfq.rfqNumber}; skipping positional shift.`,
              { rfqNumber: targetRfq.rfqNumber, itemName: lq.itemName || null },
              'EMAIL_GATEWAY'
            );
            return null;
          }
          const rawUnit = lq.unitPrice ?? lq.unitRate;
          const parsedUnit = lq.isQuoted === false
            ? { status: 'unquoted', value: null, explicitNa: true }
            : parseUnitPriceToken(rawUnit);
          if (parsedUnit.status === 'unquoted') {
            return parsedUnit.explicitNa ? buildUnquotedLineItem(matchedRfqItem || lq) : null;
          }
          if (parsedUnit.status !== 'quoted') return null;
          const qty = Number(matchedRfqItem?.quantity ?? lq.quantity ?? 1);
          const safeQty = Number.isFinite(qty) && qty > 0 ? qty : 1;
          const rate = parsedUnit.value;
          const discParsed = parseOptionalPercentToken(lq.discountPercent ?? lq.discount);
          const gstParsed = parseOptionalPercentToken(lq.gstPercent ?? lq.taxRate ?? lq.gstRate, 'GST (%)');
          const discVal = discParsed.status === 'value' ? discParsed.value : (effectiveDiscount !== null ? effectiveDiscount : null);
          let gstVal = null;
          if (gstParsed.status === 'value') {
            gstVal = gstParsed.value;
          } else if (gstParsed.status === 'invalid') {
            gstVal = null;
            invalidGstItemsMap.set(matchedRfqItem?.id || lq.itemName || 'item', gstParsed.error);
          } else if (effectiveGst !== null) {
            gstVal = effectiveGst;
          }
          const math = computeQuotedLineMath(safeQty, rate, discVal, gstVal);
          return {
            ...lq,
            ...(matchedRfqItem?.id ? { lineItemId: matchedRfqItem.id } : {}),
            itemName: lq.itemName || matchedRfqItem?.itemName || matchedRfqItem?.description || '',
            quantity: safeQty,
            unitPrice: rate,
            discountPercent: discVal,
            gstPercent: gstVal,
            discountAmount: discVal !== null ? math.lineDiscount : null,
            taxableAmount: math.taxableBase,
            taxAmount: gstVal !== null ? math.lineGst : null,
            gstAmount: gstVal !== null ? math.lineGst : null,
            totalPrice: lq.totalPrice ?? math.lineTotal,
            amount: lq.amount ?? lq.totalPrice ?? math.lineTotal,
            isQuoted: true,
          };
        })
        .filter(Boolean)
    : [];
  const quotedComputedLines = computedLines.filter((l) => l.isQuoted !== false && l.unitPrice !== null);
  const autoTotalFromLines = quotedComputedLines.length > 0
    ? Math.round(quotedComputedLines.reduce((sum, l) => sum + Number(l.totalPrice || 0), 0) * 100) / 100
    : null;
  const fallbackScalarTotal = itemCount === 1 && rfqQty > 0
    ? Math.round(unitPriceNum * rfqQty * (1 - Math.max(0, Math.min(100, Number(effectiveDiscount) || 0)) / 100) * (1 + Math.max(0, Number(effectiveGst) || 0) / 100) * 100) / 100
    : null;
  const computedTotalPrice = (Number(extraction.totalPrice) > 0 ? Number(extraction.totalPrice) : null) ?? autoTotalFromLines ?? fallbackScalarTotal;

  const savedQuoteAttachments =
    Array.isArray(message.attachments) && message.attachments.length > 0 && typeof quoteAttachmentService.saveQuoteAttachment === 'function'
      ? await storeEmailAttachments(message, {
        saveFn: (input) => quoteAttachmentService.saveQuoteAttachment(input, { rfqId: targetRfq.id, vendorId: vendorRecord.id }),
        contextLabel: 'quote',
      })
      : [];

  const quoteCurrency = normalizeCurrencyCode(extraction.currency || targetRfq.currency);
  const quoteCurrencyName = resolveCurrencyNameForCode(quoteCurrency, extraction.currencyName || targetRfq.currencyName);
  const isInternalProxy = Boolean(attribution?.isInternalProxy);
  const onBehalfOfVendorEmail = attribution?.onBehalfOfVendorEmail || actualVendorEmail || null;
  const quote = {
    ...(existingVendorQuote?.id ? { id: existingVendorQuote.id } : {}),
    vendorId: vendorRecord.id,
    vendorName: vendorRecord.name,
    vendorCategory: vendorRecord.category || 'Client List',
    currency: quoteCurrency,
    ...(quoteCurrencyName ? { currencyName: quoteCurrencyName } : {}),
    unitPrice: extraction.unitPrice,
    totalPrice: computedTotalPrice,
    leadTimeDays: extraction.leadTimeDays ?? existingVendorQuote?.leadTimeDays ?? null,
    // Not scored at ingestion. The UI derives its own score when this is null.
    aiMatchScore: null,
    warrantyYears: extraction.warrantyYears ?? existingVendorQuote?.warrantyYears ?? null,
    ...(extraction.warranty || existingVendorQuote?.warranty ? { warranty: extraction.warranty || existingVendorQuote.warranty } : {}),
    discountPercent: effectiveDiscount,
    gstPercent: effectiveGst,
    complianceStatus: extraction.complianceStatus || existingVendorQuote?.complianceStatus || null,
    paymentTerms: extraction.paymentTerms || existingVendorQuote?.paymentTerms || '',
    remarks: extraction.remarks || existingVendorQuote?.remarks || 'Email quotation submitted',
    submittedAt: new Date().toISOString(),
    source: isInternalProxy ? 'email_internal_proxy' : 'email',
    submissionChannel: 'email',
    submissionMethod: isInternalProxy ? 'Email Internal Proxy' : 'Email Submission',
    sourceMessageId: message.messageId || null,
    submittedByEmail: message.fromAddress || null,
    ...(isInternalProxy && onBehalfOfVendorEmail ? { onBehalfOfVendorEmail } : {}),
    ...(isCcAttributed ? { ccAttributed: true, actualVendorEmail } : {}),
    ...(replyRecipients.ccList.length > 0 ? { ccRecipients: replyRecipients.ccList } : {}),
    lineItemQuotes: computedLines.length > 0 ? computedLines : (existingVendorQuote?.lineItemQuotes || []),
    taxes: extraction.taxes ?? existingVendorQuote?.taxes ?? null,
    deliveryCharges: extraction.deliveryCharges ?? existingVendorQuote?.deliveryCharges ?? null,
    deliveryDate: extraction.deliveryDate || existingVendorQuote?.deliveryDate || null,
    quotationValidity: extraction.quotationValidity || existingVendorQuote?.quotationValidity || null,
    ...(savedQuoteAttachments.length > 0 ? { attachments: savedQuoteAttachments } : {}),
  };

  const isV0Target = Boolean(
    targetRfq &&
    (targetRfq.sourcingMode === RFQ_MODES.MODE_0 ||
      String(targetRfq.sourcingMode || '').toLowerCase() === 'v0' ||
      String(targetRfq.sourcingMode || '').toLowerCase() === 'version_0')
  );

  // Validate Mode 3 Procucev Network evaluation gate before persisting an emailed quote.
  // Double-blind: never include buyer identity or numeric threshold in vendor-facing reply or audit logs.
  if (typeof storeService.evaluateMode3VendorAccessAsync === 'function') {
    const mode3Access = await storeService.evaluateMode3VendorAccessAsync(targetRfq, vendorRecord);
    if (!mode3Access.canSubmitQuote) {
      const reasonMsg = MODE3_DOUBLE_BLIND_COPY.GENERIC_REJECTION_DETAIL;
      logger.warn(`Vendor email quote blocked by Mode 3 evaluation policy`, {
        rfqNumber: targetRfq.rfqNumber,
        vendorId: vendorRecord.id,
        blockReason: mode3Access.blockReason,
        evaluationScore: mode3Access.score,
      }, 'EMAIL_GATEWAY');
      storeService.addAuditLog({
        userEmail: SYSTEM_ACTOR_EMAIL,
        action: `Quotation email for ${targetRfq.rfqNumber} blocked by Mode 3 evaluation policy (${mode3Access.blockReason})`,
        rfqNumber: targetRfq.rfqNumber,
      });
      if (typeof mailerService.sendMode3GenericRejectionEmail === 'function' && message.fromAddress) {
        await mailerService.sendMode3GenericRejectionEmail({
          to: message.fromAddress,
          recipientName: vendorRecord.contactPerson || vendorRecord.name || null,
          rfqNumber: targetRfq.rfqNumber,
        }).catch((mailErr) => {
          logger.warn('Failed to send Mode 3 generic rejection reply email', {
            rfqNumber: targetRfq.rfqNumber,
            vendorId: vendorRecord.id,
            error: mailErr?.message,
          }, 'EMAIL_GATEWAY');
        });
      }
      return {
        status: INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED,
        blockReason: mode3Access.blockReason,
        evaluationScore: mode3Access.score,
        minimumScore: MODE3_MIN_EVAL_SCORE,
        detail: reasonMsg,
        message,
        rfq: targetRfq,
        vendorId: vendorRecord.id,
        actualVendorEmail,
      };
    }
  }

  // Zero outbound vendor quote acknowledgement emails or outbox rows on email quote flow.
  let quoteSubmission;
  try {
    quoteSubmission = await storeService.submitVendorQuoteDurably(targetRfq.id, quote, {
      includeDeliveryState: true,
      deferV0BuyerDispatch: isV0Target,
    });
  } catch (submitErr) {
    if (submitErr?.code === 'VENDOR_QUOTE_CREDITS_EXHAUSTED') {
      return handleCreditsExhausted(vendorRecord.subscriptionPlan || eligibility.subscriptionPlan);
    }
    throw submitErr;
  }
  const updatedRFQ = quoteSubmission?.rfq;
  if (!updatedRFQ && pool.hasStorage()) {
    const submissionError = new Error(`RFQ ${targetRfq.rfqNumber} could not be found in storage while saving its quote.`);
    submissionError.statusCode = 503;
    submissionError.code = 'PERSISTENCE_UNAVAILABLE';
    throw submissionError;
  }

  storeService.addAuditLog({
    userEmail: message.fromAddress || SYSTEM_ACTOR_EMAIL,
    action: `Quotation for ${targetRfq.rfqNumber} received via email from ${vendorRecord.name} (Total: ₹${quote.totalPrice})`,
    rfqNumber: targetRfq.rfqNumber,
  });

  logger.audit(
    `Quotation for ${targetRfq.rfqNumber} received via email from ${vendorRecord.name} (Total: ₹${quote.totalPrice})`,
    message.fromAddress,
    {
      rfqNumber: targetRfq.rfqNumber,
      vendorId: vendorRecord.id,
      vendorName: vendorRecord.name,
      totalPrice: quote.totalPrice,
      unitPrice: quote.unitPrice,
      source: 'email',
    }
  );

  // Vendor quote acknowledgement suppressed for email quote submissions (0 vendor emails).

  if (isV0Target) {
    try {
      await storeService.checkAndDispatchBuyerQuotations(targetRfq.rfqNumber, {
        trigger: 'vendor_quote_email',
      });
    } catch (dispatchErr) {
      logger.error('Failed to evaluate V0 buyer quotation dispatch after email quote ingestion', {
        error: dispatchErr,
        rfqId: targetRfq.id,
        rfqNumber: targetRfq.rfqNumber,
        vendorId: vendorRecord.id,
      }, 'EMAIL_GATEWAY');
    }
  } else if (buyerEmail) {
    try {
      const buyerAcc = await storeService.getBuyerAccountByEmail(buyerEmail);
      const isPendingVerification = storeService.isBuyerProfileUpdateRequired(buyerAcc, targetRfq);

      if (isPendingVerification) {
        logger.info(
          `Quotation received for RFQ ${targetRfq.rfqNumber} but buyer ${buyerEmail} has pending verification. Dispatching completion reminder.`,
          { rfqNumber: targetRfq.rfqNumber, buyerEmail },
          'EMAIL_GATEWAY'
        );
        storeService.queuePendingQuoteNotification(buyerEmail, { rfq: updatedRFQ || targetRfq, quote });
        if (quoteSubmission?.buyerProfileReminderQueued === true || quoteSubmission?.autoClosureEmailQueued === true) {
          logger.info('Buyer profile or auto-closure notice is owned by quote submission delivery', {
            rfqNumber: targetRfq.rfqNumber,
            quoteId: quote.id || null,
            storageConfigured: pool.hasStorage(),
          }, 'EMAIL_GATEWAY');
        } else if (!storeService.hasQuoteAckBeenSent(targetRfq)) {
          storeService.markQuoteAckSent(targetRfq);
          try {
            const delivery = await mailerService.sendBuyerProfileCompletionReminderEmail({
              to: buyerEmail,
              recipientName: targetRfq.buyerAccountName || (buyerAcc && buyerAcc.organizationName) || 'Buyer',
              rfqNumber: targetRfq.rfqNumber,
              rfqTitle: targetRfq.title,
              quotesCount: 1,
            });
            ensureMailDeliveryAccepted(delivery, 'Buyer profile completion reminder');
          } catch (error) {
            storeService._unmarkQuoteAckSent(targetRfq);
            if (pool.hasStorage() && (quoteSubmission?.quoteId || quote.id)) {
              await queueFailedEmailGatewayDelivery(message, EMAIL_GATEWAY_DELIVERY_KIND.BUYER_PROFILE_COMPLETION_REMINDER, {
                rfqId: targetRfq.id,
                rfqNumber: targetRfq.rfqNumber,
                quoteId: quoteSubmission?.quoteId || quote.id,
                recipientName: targetRfq.buyerAccountName || (buyerAcc && buyerAcc.organizationName) || 'Buyer',
                quotesCount: 1,
              });
            }
            throw error;
          }
          storeService.addAuditLog({
            userEmail: buyerEmail,
            action: `Notification outcome: Sent quotation acknowledgment and profile update reminder to ${buyerEmail} for RFQ ${targetRfq.rfqNumber}`,
          });
        }
      } else {
        const committedRFQ = updatedRFQ || targetRfq;
        if (quoteSubmission?.buyerQuoteNotificationQueued === true || quoteSubmission?.autoClosureEmailQueued === true) {
          logger.info('Buyer quote email is owned by quote submission delivery', {
            rfqNumber: targetRfq.rfqNumber,
            quoteId: quote.id || null,
            storageConfigured: pool.hasStorage(),
          }, 'EMAIL_GATEWAY');
        } else {
          try {
            const delivery = await mailerService.sendQuoteReceivedEmail(buyerEmail, {
              rfq: committedRFQ,
              quote,
              recipientName: targetRfq.buyerAccountName || (buyerAcc && buyerAcc.organizationName) || 'Buyer',
            });
            ensureMailDeliveryAccepted(delivery, 'Buyer quote notification');
          } catch (error) {
            if (pool.hasStorage() && (quoteSubmission?.quoteId || quote.id)) {
              await queueFailedEmailGatewayDelivery(message, EMAIL_GATEWAY_DELIVERY_KIND.BUYER_QUOTE_RECEIVED, {
                rfqId: targetRfq.id,
                rfqNumber: targetRfq.rfqNumber,
                quoteId: quoteSubmission?.quoteId || quote.id,
                recipientName: targetRfq.buyerAccountName || (buyerAcc && buyerAcc.organizationName) || 'Buyer',
              });
            }
            throw error;
          }
        }
      }
    } catch (mailErr) {
      logger.error('Failed to dispatch buyer quote notification', {
        error: mailErr,
        rfqId: targetRfq.id,
        rfqNumber: targetRfq.rfqNumber,
        quoteId: quote.id || quoteSubmission?.quoteId || null,
        recipient: buyerEmail || null,
      }, 'EMAIL_GATEWAY');
    }
  }

  // Send a single idempotent ack email when any quoted row in the merged saved quote has missing/invalid GST (gstPercent === null).
  const savedMergedQuote = (Array.isArray(updatedRFQ?.quotes)
    ? updatedRFQ.quotes.find((q) => q && (q.id === quote.id || q.vendorId === vendorRecord.id))
    : null) || quote;
  const savedLinesForGst = Array.isArray(savedMergedQuote.lineItemQuotes) ? savedMergedQuote.lineItemQuotes : [];
  const missingGstItems = savedLinesForGst.length > 0
    ? savedLinesForGst
        .filter((l) => l && l.isQuoted !== false && Number(l.unitPrice) > 0 && l.gstPercent === null)
        .map((l) => ({
          itemName: l.itemName || 'Line Item',
          quantity: l.quantity ?? null,
          unitPrice: l.unitPrice,
          discountPercent: l.discountPercent ?? null,
          invalidReason: invalidGstItemsMap.get(l.lineItemId || l.itemName || 'item') || null,
        }))
    : (Number(savedMergedQuote.unitPrice) > 0 && savedMergedQuote.gstPercent === null
        ? [{
            itemName: targetRfq.title || targetRfq.rfqNumber,
            quantity: rfqQty || 1,
            unitPrice: savedMergedQuote.unitPrice,
            discountPercent: savedMergedQuote.discountPercent ?? null,
            invalidReason: topGstParsed.status === 'invalid' ? topGstParsed.error : null,
          }]
        : []);

  const missingGstAckKey = message.messageId
    ? `gst-nm:${targetRfq.id}:${vendorRecord.id}:${message.messageId}`
    : null;
  let alreadySentGstAck = Boolean(missingGstAckKey && missingGstAckSentKeys.has(missingGstAckKey));
  if (!alreadySentGstAck && missingGstAckKey && pool.hasStorage() && typeof emailGatewayQueries.hasProcessed === 'function') {
    alreadySentGstAck = await emailGatewayQueries.hasProcessed(missingGstAckKey).catch(() => false);
  }
  if (
    missingGstItems.length > 0 &&
    typeof mailerService.sendMissingGstAcknowledgementEmail === 'function' &&
    !isBounceOrAutoReplyMessage(message) &&
    !alreadySentGstAck &&
    message.fromAddress
  ) {
    try {
      await mailerService.sendMissingGstAcknowledgementEmail(message.fromAddress, {
        rfq: targetRfq,
        rfqNumber: targetRfq.rfqNumber,
        rfqTitle: targetRfq.title,
        vendorName: vendorRecord.name,
        missingItems: missingGstItems,
        inReplyTo: message.messageId || undefined,
        references: [message.references, message.messageId].filter(Boolean).join(' ') || undefined,
      });
      if (missingGstAckKey) {
        if (missingGstAckSentKeys.size >= 5000) {
          const oldest = missingGstAckSentKeys.values().next().value;
          missingGstAckSentKeys.delete(oldest);
        }
        missingGstAckSentKeys.add(missingGstAckKey);
      }
      if (missingGstAckKey && pool.hasStorage() && typeof emailGatewayQueries.recordProcessed === 'function') {
        await emailGatewayQueries.recordProcessed({
          messageId: missingGstAckKey,
          fromAddress: message.fromAddress,
          subject: message.subject || '',
          status: INGESTION_OUTCOME.GST_NM_ACK_SENT || 'GST_NM_ACK_SENT',
          rfqNumber: targetRfq.rfqNumber,
          detail: `Sent missing-GST acknowledgment for ${missingGstItems.length} item(s).`,
        }).catch(() => {});
      }
    } catch (ackErr) {
      logger.warn(
        `Missing GST acknowledgement email failed for ${targetRfq.rfqNumber}: ${ackErr?.message || ackErr}`,
        { rfqNumber: targetRfq.rfqNumber, vendorId: vendorRecord.id },
        'EMAIL_GATEWAY'
      );
    }
  }

  return {
    status: isResubmission ? INGESTION_OUTCOME.QUOTE_UPDATED : INGESTION_OUTCOME.QUOTE_INGESTED,
    detail: EMAIL_GATEWAY_MESSAGES.QUOTE_INGESTED_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber)
      .replace('{vendorName}', vendorRecord.name),
    message,
    quote,
    rfq: updatedRFQ || targetRfq,
    vendorId: vendorRecord.id,
    actualVendorEmail,
  };
}

function isInviteOnlyMailboxMessage(message, config = {}) {
  if (config?.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE || config?.isInviteOnlyMailbox === true) {
    return true;
  }
  const configuredInviteMailbox = normalizeSingleMailbox(process.env.VENDOR_INVITE_EMAIL_ADDRESS);
  if (!configuredInviteMailbox) return false;
  const configuredDirectMailbox = normalizeSingleMailbox(
    process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS
  );
  const recipients = collectRecipientAddresses(message);
  return (
    recipients.includes(configuredInviteMailbox) &&
    (!configuredDirectMailbox || configuredDirectMailbox === configuredInviteMailbox || !recipients.includes(configuredDirectMailbox))
  );
}

/**
 * Handles replies landing on the portal-only Network Invite mailbox (VENDOR_INVITE_EMAIL_ADDRESS).
 * Never creates quotations/bids or deducts credits; identifies the RFQ and sends a portal redirect.
 */
async function processVendorInviteReply(message, config, { targetRfq, referencedNumber, vendorRecord } = {}) {
  if (!targetRfq) {
    const detail = referencedNumber
      ? EMAIL_GATEWAY_MESSAGES.INVALID_RFQ_REFERENCED.replace('{rfqNumber}', referencedNumber)
      : EMAIL_GATEWAY_MESSAGES.VENDOR_INVITE_NO_RFQ;
    logger.info('Invite-only mailbox message dropped without resolvable RFQ reference', {
      fromAddress: message.fromAddress,
      referencedNumber: referencedNumber || null,
    }, 'EMAIL_GATEWAY');
    return {
      status: INGESTION_OUTCOME.INVALID_RFQ,
      detail,
      message,
    };
  }

  let isRegisteredVendor = false;
  if (message.fromAddress) {
    if (pool.hasStorage() && typeof identityQueries.findUserByEmail === 'function') {
      const existingUser = await identityQueries.findUserByEmail(message.fromAddress).catch(() => null);
      isRegisteredVendor = Boolean(existingUser);
    } else if (vendorRecord) {
      isRegisteredVendor = vendorRecord.hasIdentity !== false && vendorRecord.isRegistered !== false;
    }
  }

  await sendAutoReply(
    message,
    AUTO_REPLY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
    () =>
      mailerService.sendVendorInvitePortalRedirectEmail(message.fromAddress, {
        rfq: targetRfq,
        rfqId: targetRfq.id || targetRfq.rfqNumber,
        rfqNumber: targetRfq.rfqNumber,
        vendorName: vendorRecord?.name || message.fromName || null,
        isRegisteredVendor,
      }),
    {
      config,
      rfqNumber: targetRfq.rfqNumber,
      failureLog: 'Failed to send invite-only mailbox portal submission redirect email',
      retryDelivery: {
        deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
        rfqId: targetRfq.id || null,
        rfqNumber: targetRfq.rfqNumber,
        payload: {
          rfqTitle: targetRfq.title || null,
          vendorName: vendorRecord?.name || message.fromName || null,
          isRegisteredVendor,
        },
      },
    }
  );

  return {
    status: INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED,
    detail: EMAIL_GATEWAY_MESSAGES.VENDOR_INVITE_PORTAL_REDIRECT_DETAIL
      .replace('{rfqNumber}', targetRfq.rfqNumber || 'unknown'),
    message,
    rfq: targetRfq,
  };
}

/**
 * Apply defaults only when at least one line item in the email RFQ is missing
 * a valid positive quantity. Complete RFQs are returned untouched.
 */
function applyMissingQuantityDefaults(items) {
  const hasMissingQuantity = items.some(
    (item) => item && rfqIngestionService.normalizeQuantity(item.quantity ?? item.qty) === null
  );
  if (!hasMissingQuantity) return { hasMissingQuantity: false, items };

  const defaultedItems = items.map((item) => {
    const normalizedQty = rfqIngestionService.normalizeQuantity(item.quantity ?? item.qty);
    const rawUnit = String(item.unit || item.uom || '').trim();
    const rawSpecs = String(item.technicalSpecs || item.specifications || '').trim();
    const itemDesc = String(item.itemDescription || item.description || item.itemName || '').trim();
    return {
      ...item,
      quantity: normalizedQty === null ? 1 : normalizedQty,
      unit: rawUnit || 'NOS',
      technicalSpecs: rawSpecs || itemDesc,
    };
  });

  return { hasMissingQuantity: true, items: defaultedItems };
}

/**
 * Parse buyer confirmation reply fields (Quantity, UOM, Specification) from
 * the email body and apply them to the RFQ's extractedEntities.
 */
function parseBuyerConfirmationReply(message, targetRfq) {
  const entities = (targetRfq.extractedEntities || []).map((ent) => ({ ...ent }));
  const body = String(message.bodyText || '').trim();
  if (!body || entities.length === 0) return entities;

  const qtyMatch = body.match(/(?:quantity|qty)\s*[:=\-]?\s*(\d+(?:\.\d+)?)/i);
  const uomMatch = body.match(/(?:uom|unit(?:\s+of\s+measure)?)\s*[:=\-]?\s*([a-zA-Z]{1,12})/i);
  const specMatch = body.match(/(?:specification|specs|technical\s*specs?)\s*[:=\-]\s*([^\r\n]+)/i);

  const parsedQty = qtyMatch ? rfqIngestionService.normalizeQuantity(qtyMatch[1]) : null;
  const parsedUom = uomMatch ? uomMatch[1].trim().toUpperCase() : '';
  const parsedSpec = specMatch ? specMatch[1].trim() : '';

  if (parsedQty === null && !parsedUom && !parsedSpec) return entities;

  return entities.map((ent, idx) => (idx > 0 ? ent : {
    ...ent,
    ...(parsedQty !== null ? { quantity: parsedQty } : {}),
    ...(parsedUom ? { unit: parsedUom } : {}),
    ...(parsedSpec ? { technicalSpecs: parsedSpec } : {}),
  }));
}

/**
 * Handle a buyer's reply to a pending-confirmation email RFQ.
 * If received within 1 hour, updates the RFQ fields and dispatches to eligible
 * category & location-matched vendors.
 */
async function processBuyerConfirmationReply(message, targetRfq, buyerAccount) {
  const nowMs = Date.now();
  const deadlineMs = Date.parse(targetRfq.buyerConfirmationDeadline);

  if (Number.isFinite(deadlineMs) && nowMs > deadlineMs) {
    const expiredUpdate = {
      buyerConfirmationStatus: 'expired',
      updatedAt: new Date(nowMs).toISOString(),
    };
    const updated = await storeService.updateRFQDurably(targetRfq.id, expiredUpdate);
    return {
      status: INGESTION_OUTCOME.INGESTED,
      detail: `Buyer confirmation window (1 hour) expired for ${targetRfq.rfqNumber}; awaiting Category Manager review before vendor dispatch.`,
      message,
      rfq: updated,
    };
  }

  const updatedEntities = parseBuyerConfirmationReply(message, targetRfq);
  const confirmedAt = new Date(nowMs).toISOString();
  let updatedRfq = await storeService.updateRFQDurably(targetRfq.id, {
    extractedEntities: updatedEntities,
    status: EMAIL_GATEWAY_CONFIG.INGESTED_STATUS,
    pendingBuyerConfirmation: false,
    buyerConfirmationStatus: 'confirmed',
    buyerConfirmedAt: confirmedAt,
    updatedAt: confirmedAt,
  });

  if (pool.hasStorage()) {
    try {
      updatedRfq = (await storeService.autoAssignVendorsFromDB(updatedRfq, { notifyShortfall: true })) || updatedRfq;
    } catch (err) {
      logger.warn('Failed to auto-assign vendors after buyer confirmation', { rfqNumber: updatedRfq.rfqNumber, error: err.message }, 'EMAIL_GATEWAY');
    }
  } else {
    const maxPerCat = VENDOR_ASSIGNMENT_LIMITS.MAX_PROCUCEV_PER_CATEGORY;
    const targetLocation = {
      city: updatedRfq.deliveryCity,
      state: updatedRfq.deliveryState,
      pincode: updatedRfq.deliveryPincode,
      location: updatedRfq.deliveryLocation,
    };
    const matched = storeService.selectVendorsForRFQ(storeService.vendors, updatedRfq, maxPerCat, targetLocation);
    if (matched.length > 0) {
      updatedRfq = await storeService.updateRFQDurably(updatedRfq.id, {
        assignedVendors: matched,
        procucevVendorCount: matched.length,
        vendorInvitationTargets: storeService._buildRFQVendorInviteTargets(updatedRfq, matched),
        vendorIds: matched.map((v) => v.id),
      });
    }
  }

  storeService.dispatchRFQCreationSideEffects(updatedRfq, buyerAccount);

  return {
    status: INGESTION_OUTCOME.INGESTED,
    detail: `Buyer confirmed RFQ ${updatedRfq.rfqNumber}; dispatched to eligible vendors.`,
    message,
    rfq: updatedRfq,
  };
}

/**
 * Turn one raw message into an RFQ or vendor quote.
 *
 * Resolves to the ledger outcome rather than throwing, so one unusable message
 * cannot abort the rest of the batch. Every path records why.
 */
function pickOptionalCommercialFields(source) {
  const fields = {};
  if (source.paymentTerms) fields.paymentTerms = source.paymentTerms;
  if (source.termsAndConditions) fields.termsAndConditions = source.termsAndConditions;
  if (source.remarks) fields.remarks = source.remarks;
  if (Array.isArray(source.otherInformation) && source.otherInformation.length > 0) {
    fields.otherInformation = source.otherInformation;
  }
  return fields;
}

async function processMessage(rawSource, config = resolveConfig()) {
  const prepared = await emailIngestionService.prepareEmailForExtraction({
    // The gateway holds raw bytes; prepareEmailForExtraction takes base64, the
    // same shape the upload route provides.
    fileName: EMAIL_GATEWAY_CONFIG.SYNTHETIC_FILE_NAME,
    content: Buffer.isBuffer(rawSource) ? rawSource.toString('base64') : String(rawSource || ''),
  });

  const hasVendorReadableAttachments =
    prepared.status === EMAIL_INGESTION_STATUS.NO_CONTENT &&
    prepared.message &&
    Array.isArray(prepared.message.attachments) &&
    prepared.message.attachments.some((att) => att && att.role !== 'signature');

  if (prepared.status !== EMAIL_INGESTION_STATUS.READY && !hasVendorReadableAttachments) {
    return {
      status: INGESTION_OUTCOME.UNREADABLE,
      detail: EMAIL_GATEWAY_MESSAGES.PREPARE_REFUSED.replace('{status}', prepared.status),
      message: prepared.message || null,
    };
  }

  const { message } = prepared;
  if (message && !message.bodyText && prepared.extractionInput?.documentText) {
    message.bodyText = prepared.extractionInput.documentText;
  }

  // 0. Never process mail the gateway itself sent. Every outbound notification
  // (RFQ acknowledgement, quote acknowledgement/failure, unauthorized-sender
  // notice) replies to whatever address triggered it — and if that address
  // happens to equal the gateway's OWN watched mailbox (e.g. a test vendor
  // reusing the intake address, or a buyer's RFQ-creation ack landing back in
  // the same inbox it was sent from), the reply lands right back in the
  // mailbox being watched. Without this guard the gateway then treats its own
  // notification as a new inbound vendor quote, fails it again, sends another
  // notification, and loops forever — confirmed live: one bad test message
  // generated a new "Quotation Could Not Be Processed" every poll cycle
  // indefinitely, CC'ing the buyer (and, before that CC was removed, a real
  // support inbox) every time.
  //
  // isOutgoingSystemMessage (below) already covers the common case (sender
  // matches config.user or a known vendor/buyer gateway address); this is a
  // supplementary catch-all for config.address specifically, which that
  // check doesn't look at. Both report the same outcome (SKIPPED_OUTBOUND) —
  // there is nothing behaviourally different about "own address" vs "own
  // system message" once either is true, both stop here with no reply sent.
  let isInternalProxyMessage = false;
  if (isOutgoingSystemMessage(message, config) && !hasTrustedForwarderBuyerContext(message, config)) {
    if (!isManualInternalProxyCandidate(message, config)) {
      logger.info(`Skipping outbound system message from ${message.fromAddress}`, { subject: message.subject }, 'EMAIL_GATEWAY');
      return {
        status: INGESTION_OUTCOME.SKIPPED_OUTBOUND,
        detail: 'Skipped self-sent or outbound system message',
        message,
      };
    }
    isInternalProxyMessage = true;
  }

  // A bounce/auto-reply is never a real unauthorized sender — see
  // isBounceOrAutoReplyMessage's own comment for the notification-loop this
  // prevents. Reported the same way as an outgoing system message: marked
  // read, no reply sent.
  if (isBounceOrAutoReplyMessage(message)) {
    logger.info(`Skipping mail-system bounce/auto-reply from ${message.fromAddress}`, { subject: message.subject }, 'EMAIL_GATEWAY');
    return {
      status: INGESTION_OUTCOME.SKIPPED_OUTBOUND,
      detail: 'Skipped mail-system bounce/auto-reply notice',
      message,
    };
  }

  if (
    isInviteOnlyMailboxMessage(message, config) &&
    (isSystemOrAutomatedSender(message.fromAddress) || Boolean(message.automatedReason))
  ) {
    logger.info(`Silently dropping automated/bot message on invite mailbox from ${message.fromAddress}`, {
      subject: message.subject,
      automatedReason: message.automatedReason || null,
    }, 'EMAIL_GATEWAY');
    return {
      status: INGESTION_OUTCOME.SKIPPED_OUTBOUND,
      detail: 'Skipped automated/bot message on invite-only vendor mailbox',
      message,
    };
  }



  // 1. Check if this message is a vendor quotation reply for an existing RFQ
  const buyerAccount = await storeService.getBuyerAccountByEmail(message.fromAddress);
  const isRegisteredBuyer = Boolean(buyerAccount);
  const initialVendorRecord = await resolveVendorFromEmail(message.fromAddress, null);
  const { targetRfq, referencedNumber } = await extractRfqReferenceFromEmail(message, {
    vendorRecord: initialVendorRecord,
    allowInviteFallback: Boolean((initialVendorRecord && !isRegisteredBuyer) || config?.isVendorMailbox),
  });
  const vendorAttribution = isInternalProxyMessage
    ? { vendorRecord: null, actualVendorEmail: null, isCcAttributed: false, conflict: false, isInternalProxy: true }
    : await resolveVendorAttribution(message, targetRfq || null, config);
  let vendorRecord = vendorAttribution.vendorRecord || (isInternalProxyMessage ? null : initialVendorRecord);

  if (isInternalProxyMessage) {
    if (!targetRfq) {
      return {
        status: INGESTION_OUTCOME.SKIPPED_OUTBOUND,
        detail: 'SKIPPED_AMBIGUOUS_PROXY_VENDOR: no target RFQ resolved for internal proxy reply',
        message,
      };
    }
    const proxyMatch = resolveProxyTargetVendorFromRemarks(message, targetRfq);
    if (proxyMatch.status !== 'matched' || !proxyMatch.vendor) {
      logger.info(`Skipped internal proxy reply on ${targetRfq.rfqNumber}: vendor reference ${proxyMatch.status} (${proxyMatch.matches} match(es))`, {
        fromAddress: message.fromAddress,
        subject: message.subject,
      }, 'EMAIL_GATEWAY');
      return {
        status: INGESTION_OUTCOME.SKIPPED_OUTBOUND,
        detail: `SKIPPED_AMBIGUOUS_PROXY_VENDOR: remarks vendor reference ${proxyMatch.status} (${proxyMatch.matches} match(es))`,
        message,
        rfq: targetRfq,
      };
    }
    vendorRecord = proxyMatch.vendor;
    vendorAttribution.vendorRecord = proxyMatch.vendor;
    vendorAttribution.actualVendorEmail = proxyMatch.vendorEmail;
    vendorAttribution.onBehalfOfVendorEmail = proxyMatch.vendorEmail;
    return await processVendorQuoteMessage(message, targetRfq, vendorRecord, vendorAttribution);
  }

  // Network Invite mailbox (`VENDOR_INVITE_EMAIL_ADDRESS`) is strictly portal-only:
  // never create bids/quotations or fall through to buyer RFQ creation.
  if (isInviteOnlyMailboxMessage(message, config)) {
    return await processVendorInviteReply(message, config, {
      targetRfq,
      referencedNumber,
      vendorRecord,
    });
  }

  // If sender is both buyer and vendor, but is the owner/creator of the target RFQ,
  // they are managing their RFQ as a buyer, not quoting on their own requirement.
  const isOwnerOfTargetRfq = Boolean(
    targetRfq && (
      (buyerAccount && targetRfq.buyerAccountId && targetRfq.buyerAccountId === buyerAccount.id) ||
      (targetRfq.buyerEmail && String(targetRfq.buyerEmail).toLowerCase() === String(message.fromAddress || '').toLowerCase()) ||
      (targetRfq.raisedByEmail && String(targetRfq.raisedByEmail).toLowerCase() === String(message.fromAddress || '').toLowerCase()) ||
      (targetRfq.sourceEmail && String(targetRfq.sourceEmail).toLowerCase() === String(message.fromAddress || '').toLowerCase())
    )
  );

  if (targetRfq && targetRfq.pendingBuyerConfirmation === true && isOwnerOfTargetRfq) {
    return await processBuyerConfirmationReply(message, targetRfq, buyerAccount);
  }

  if (targetRfq && vendorAttribution.conflict && !isOwnerOfTargetRfq) {
    const detail = `Vendor attribution conflict on RFQ ${targetRfq.rfqNumber}: explicit email and company name match different or multiple vendors.`;
    await escalateEmailFailureToCm({ targetRfq, message, status: INGESTION_OUTCOME.VENDOR_ATTRIBUTION_CONFLICT, detail });
    return {
      status: INGESTION_OUTCOME.VENDOR_ATTRIBUTION_CONFLICT,
      detail,
      message,
      rfq: targetRfq,
      vendorId: null,
      actualVendorEmail: vendorAttribution.actualVendorEmail || null,
    };
  }

  if (targetRfq && vendorAttribution.isUnregisteredCompanyQuote && !vendorRecord && !isOwnerOfTargetRfq) {
    return await processCompanyNameOnlyQuoteMessage(message, targetRfq, vendorAttribution);
  }

  if (targetRfq && vendorRecord && !isOwnerOfTargetRfq) {
    const isV0TargetRfq =
      targetRfq.sourcingMode === RFQ_MODES.MODE_0 ||
      String(targetRfq.sourcingMode || '').toLowerCase() === 'v0' ||
      String(targetRfq.sourcingMode || '').toLowerCase() === 'version_0';
    if (isV0TargetRfq) {
      const invited = await storeService.isVendorInvitedToRfq(
        targetRfq,
        vendorRecord,
        vendorAttribution.actualVendorEmail || message.fromAddress
      );
      if (!invited) {
        return {
          status: INGESTION_OUTCOME.SENDER_NOT_ALLOWED,
          detail: EMAIL_GATEWAY_MESSAGES.VENDOR_NOT_INVITED_TO_RFQ
            .replace('{address}', message.fromAddress || 'unknown')
            .replace('{rfqNumber}', targetRfq.rfqNumber || 'unknown'),
          message,
          rfq: targetRfq,
        };
      }
    }
    return await processVendorQuoteMessage(message, targetRfq, vendorRecord, vendorAttribution);
  }

  // Hole 1 guard: a registered vendor (without a buyer account) whose message did not
  // resolve to any existing RFQ must NEVER fall through to Buyer RFQ creation or onboarding.
  if (!targetRfq && vendorRecord && !isRegisteredBuyer) {
    const detail = referencedNumber
      ? EMAIL_GATEWAY_MESSAGES.INVALID_RFQ_REFERENCED.replace('{rfqNumber}', referencedNumber)
      : (config?.isVendorMailbox
        ? EMAIL_GATEWAY_MESSAGES.VENDOR_GATEWAY_REQUIRES_RFQ
        : EMAIL_GATEWAY_MESSAGES.VENDOR_MISSING_RFQ_REFERENCE.replace('{address}', message.fromAddress || 'unknown'));
    logger.warn('Blocked vendor email without resolvable RFQ reference from Buyer RFQ creation', {
      fromAddress: message.fromAddress,
      vendorId: vendorRecord.id,
      referencedNumber: referencedNumber || null,
      isVendorMailbox: Boolean(config?.isVendorMailbox),
    }, 'EMAIL_GATEWAY');
    return {
      status: INGESTION_OUTCOME.INVALID_RFQ,
      detail,
      message,
    };
  }

  if (referencedNumber && !vendorRecord && (config?.isVendorMailbox || !isOwnNoticeSubject(message.subject))) {
    return {
      status: INGESTION_OUTCOME.SENDER_NOT_ALLOWED,
      detail: EMAIL_GATEWAY_MESSAGES.SENDER_NOT_LISTED.replace('{address}', message.fromAddress || 'unknown'),
      message,
    };
  }

  // If message arrived on the vendor quotation mailbox, vendor submissions require an RFQ.
  if (config && config.isVendorMailbox) {
    const incomingRecipients = collectRecipientAddresses(message);
    const isBlockedNonBuyerAlias = incomingRecipients.some((addr) =>
      addr === normalizeSingleMailbox(STRICT_VENDOR_INVITATION_MAILBOX) ||
      NON_BUYER_MAILBOX_BLOCKLIST.map(normalizeSingleMailbox).includes(addr)
    );
    const isRfqSubjectOrContent = /rfq|requisition|purchase|material|indent|tender|quot|boq|requirement/i.test(
      `${message.subject || ''} ${message.bodyText || ''}`
    );

    if (isBlockedNonBuyerAlias && !targetRfq) {
      return {
        status: INGESTION_OUTCOME.SKIPPED_NON_BUYER_MAILBOX,
        detail: EMAIL_GATEWAY_MESSAGES.SKIPPED_NON_BUYER_MAILBOX,
        message,
      };
    }

    if (!isRegisteredBuyer && isRfqSubjectOrContent && config.autoRegisterUnregisteredBuyers === false) {
      await sendAutoReply(
        message,
        AUTO_REPLY_KIND.UNAUTHORIZED_SENDER,
        () =>
          mailerService.sendUnauthorizedBuyerNotificationEmail(message.fromAddress, {
            subject: message.subject,
            gatewayAddress: config.user || null,
          }),
        {
          config,
          failureLog: 'Failed to dispatch registration notification to unregistered buyer emailing vendor inbox',
          retryDelivery: {
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER,
            payload: {
              originalSubject: message.subject,
              gatewayAddress: config.user || null,
            },
          },
        }
      );
      return {
        status: INGESTION_OUTCOME.SENDER_NOT_ALLOWED,
        detail: EMAIL_GATEWAY_MESSAGES.UNREGISTERED_BUYER_ON_VENDOR_MAILBOX,
        message,
      };
    }

    // Non-RFQ vendor correspondence or general enquiries sent to vendor mailbox without an RFQ are rejected
    if (!isRegisteredBuyer && !isRfqSubjectOrContent) {
      return {
        status: INGESTION_OUTCOME.INVALID_RFQ,
        detail: EMAIL_GATEWAY_MESSAGES.VENDOR_GATEWAY_REQUIRES_RFQ,
        message,
      };
    }
  }

  // Hole 2 strict mailbox gate immediately before Buyer RFQ creation & onboarding
  if (!isStrictBuyerRfqMailbox(message, config)) {
    logger.warn('Skipped non-buyer mailbox email before Buyer RFQ creation', {
      fromAddress: message.fromAddress,
      toAddresses: message.toAddresses,
      deliveredTo: message.deliveredTo,
      originalTo: message.originalTo,
      isVendorMailbox: Boolean(config?.isVendorMailbox),
    }, 'EMAIL_GATEWAY');
    return {
      status: INGESTION_OUTCOME.SKIPPED_NON_BUYER_MAILBOX,
      detail: EMAIL_GATEWAY_MESSAGES.SKIPPED_NON_BUYER_MAILBOX,
      message,
    };
  }

  if (prepared.status !== EMAIL_INGESTION_STATUS.READY) {
    return {
      status: INGESTION_OUTCOME.UNREADABLE,
      detail: EMAIL_GATEWAY_MESSAGES.PREPARE_REFUSED.replace('{status}', prepared.status),
      message,
    };
  }

  // 2. Otherwise process as Inbound Buyer RFQ Requisition
  const attribution = await emailGateway.resolveMultiBuyerAttribution(message, config, buyerAccount);
  let authorisation = attribution.authorisation;

  if (!authorisation || !authorisation.allowed) {
    const reason = (attribution && attribution.reason) || EMAIL_GATEWAY_MESSAGES.SENDER_NO_ACCOUNT.replace('{address}', message.fromAddress || 'unknown');
    if (!isTrustedForwarderAddress(message.fromAddress, config)) {
      await sendAutoReply(
        message,
        AUTO_REPLY_KIND.UNAUTHORIZED_SENDER,
        () =>
          mailerService.sendUnauthorizedBuyerNotificationEmail(message.fromAddress, {
            subject: message.subject,
            gatewayAddress: config.user || null,
          }),
        {
          config,
          failureLog: 'Failed to dispatch registration notification to unauthorized sender',
          retryDelivery: {
            deliveryKind: EMAIL_GATEWAY_DELIVERY_KIND.BUYER_UNAUTHORIZED_SENDER,
            payload: {
              originalSubject: message.subject,
              gatewayAddress: config.user || null,
            },
          },
        }
      );
    }
    return { status: INGESTION_OUTCOME.SENDER_NOT_ALLOWED, detail: reason, message };
  }

  // A transient Gemini failure (timeout, rate limit, outage, missing key) says
  // nothing about the email. It is thrown so the poller retries it; once the
  // retries run out the buyer is told, instead of the requirement being
  // recorded as "no line items" and dropped after one try.
  const effectiveBuyerEmail = attribution.isTrustedForwarder
    ? (attribution.primaryBuyerAccount?.corporateEmail || message.fromAddress)
    : message.fromAddress;
  const notifyContext = {
    buyerAccount: authorisation.buyerAccount,
    config,
    authorisation,
    recipientEmail: attribution.isTrustedForwarder ? effectiveBuyerEmail : null,
  };
  const giveUpNotice = () => notifyRfqNotCreated(message, 'PROCESSING_FAILED', notifyContext);
  const extractionTimeoutMs = Number(config?.extractionTimeoutMs || EXTRACTION_TIMEOUT_MS);
  let extraction;
  try {
    extraction = await withTimeout(
      geminiService.extractLineItems({ ...prepared.extractionInput, tier: 'email' }),
      extractionTimeoutMs,
      'Gemini line-item extraction'
    );
  } catch (err) {
    throw new RetryableIngestionError(err.message, { message, onGiveUp: giveUpNotice });
  }
  if (isRetryableExtraction(extraction.status)) {
    throw new RetryableIngestionError(
      EMAIL_GATEWAY_MESSAGES.EXTRACTION_RETRYABLE.replace('{status}', extraction.status),
      { message, onGiveUp: giveUpNotice }
    );
  }
  if (extraction.status !== geminiService.EXTRACTION_STATUS.SUCCESS) {
    await notifyRfqNotCreated(message, 'NO_LINE_ITEMS', notifyContext);
    return {
      status: INGESTION_OUTCOME.NO_LINE_ITEMS,
      detail: EMAIL_GATEWAY_MESSAGES.EXTRACTION_FAILED.replace('{status}', extraction.status),
      message,
    };
  }

  const buyerLocation = await emailGateway.resolveBuyerRegisteredLocation(authorisation.buyerAccount);
  const groups = await emailGateway.processLineItemsAndGroups(extraction.lineItems, extraction, buyerLocation);

  if (groups.length === 0) {
    await notifyRfqNotCreated(message, 'NO_LINE_ITEMS', notifyContext);
    return {
      status: INGESTION_OUTCOME.NO_LINE_ITEMS,
      detail: EMAIL_GATEWAY_MESSAGES.NO_ITEMS_ACCEPTED,
      message,
    };
  }

  // Enforce maximum 49 line items per RFQ
  for (const group of groups) {
    if (group.items.length > EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ) {
      const detail = EMAIL_GATEWAY_MESSAGES.LINE_ITEMS_EXCEED_LIMIT
        .replace('{max}', String(EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ))
        .replace('{count}', String(group.items.length));
      logger.warn(
        `RFQ ingestion rejected: line items exceed limit of ${EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ}`,
        { count: group.items.length, max: EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ },
        'EMAIL_GATEWAY'
      );
      await notifyRfqNotCreated(message, 'TOO_MANY_LINE_ITEMS', {
        ...notifyContext,
        count: group.items.length,
        max: EMAIL_GATEWAY_CONFIG.MAX_LINE_ITEMS_PER_RFQ,
      });
      return {
        status: INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT,
        detail,
        message,
      };
    }
  }

  // Version Logic: RFQs raised through the RFQ email ID default to V0 (mode_0),
  // or the buyer's active subscribed version (V1/V2/V3). Otherwise, V0.
  const sourcingMode = emailGateway.resolveBuyerSourcingMode(authorisation.buyerAccount);
  logger.info(
    `[EMAIL_GATEWAY] Determining RFQ version for buyer ${authorisation.buyerAccount?.corporateEmail || message.fromAddress}: resolved sourcingMode=${sourcingMode} (subscription: ${authorisation.buyerAccount?.subscriptionPlan || 'none'}, activeSubscriptions: ${JSON.stringify(authorisation.buyerAccount?.subscriptions || [])})`,
    {
      buyerId: authorisation.buyerAccount?.id,
      buyerEmail: authorisation.buyerAccount?.corporateEmail || message.fromAddress,
      subscriptionPlan: authorisation.buyerAccount?.subscriptionPlan,
      resolvedSourcingMode: sourcingMode,
    },
    'EMAIL_GATEWAY'
  );
  // The cached buyer balance is only a useful guard when there is no durable
  // store. With persistence enabled, the atomic RFQ write is authoritative:
  // this isolate may have stale credits, and a separate balance read would add
  // another database roundtrip before the transaction that enforces the limit.
  const credits = pool.hasStorage()
    ? null
    : checkRfqCredits(authorisation.buyerAccount, sourcingMode, groups.length);
  if (credits && !credits.ok) {
    logger.warn(
      'Email RFQ refused: free trial RFQ credits exhausted',
      { buyerAccountId: authorisation.buyerAccount.id, sourcingMode, remaining: credits.remaining, needed: credits.needed },
      'EMAIL_GATEWAY'
    );
    await notifyRfqNotCreated(message, 'CREDITS_EXHAUSTED', notifyContext);
    return {
      status: INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED,
      detail: EMAIL_GATEWAY_MESSAGES.RFQ_CREDITS_EXHAUSTED_DETAIL
        .replace('{remaining}', String(credits.remaining))
        .replace('{needed}', String(credits.needed)),
      message,
    };
  }

  const createdRFQs = [];
  let totalAccepted = 0;
  let totalNeedsReview = 0;
  let creditsExhaustedAfterSomeRfqs = false;
  // Uploaded once, when the first RFQ is actually created, and shared by every
  // RFQ the email raises.
  let attachmentsPromise = null;
  const emailAttachments = () => {
    if (!attachmentsPromise) {
      attachmentsPromise = storeEmailAttachments(message, {
        excludeFileNames: Array.isArray(extraction?.requirementImageNames) ? extraction.requirementImageNames : [],
      });
    }
    return attachmentsPromise;
  };

  for (const [groupIndex, group] of groups.entries()) {
    // An email whose processing failed after some of its RFQs were created is
    // retried in full; the ledger row written for each created RFQ stops it
    // being raised (and charged, and acknowledged) a second time.
    const groupKey = message.messageId ? `${message.messageId}#rfq-${groupIndex}` : null;
    const alreadyCreated = groupKey ? await emailGatewayQueries.findProcessed(groupKey) : null;
    if (alreadyCreated) {
      createdRFQs.push({ id: alreadyCreated.rfq_id, rfqNumber: alreadyCreated.rfq_number });
      continue;
    }

    const { hasMissingQuantity, items: normalizedGroupItems } = applyMissingQuantityDefaults(group.items);

    const extractedCurrency = normalizeCurrencyCode(extraction.currency);
    const extractedCurrencyName = resolveCurrencyNameForCode(extractedCurrency, extraction.currencyName);
    const { draft, classification } = await rfqIngestionService.buildRFQDraft({
      lineItems: normalizedGroupItems,
      category: extraction.category,
      estimatedBudget: extraction.estimatedBudget,
      currency: extractedCurrency,
      ...(extractedCurrencyName ? { currencyName: extractedCurrencyName } : {}),
      source: 'email_gateway',
      sourceEmail: effectiveBuyerEmail,
      deliveryLocation: group.deliveryLocation,
      deliveryCity: group.deliveryCity,
      deliveryState: group.deliveryState,
      deliveryPincode: group.deliveryPincode,
      targetDeliveryDate: group.targetDate,
      ensureFutureDate: true,
      ...pickOptionalCommercialFields(extraction),
    });

    if (classification.accepted === 0) {
      continue;
    }

    totalAccepted += classification.accepted;
    totalNeedsReview += classification.needsReview;

    const confirmationWindowMs = EMAIL_GATEWAY_CONFIG.BUYER_CONFIRMATION_WINDOW_MS || 60 * 60 * 1000;
    const notificationMode = detectEmailNotificationMode(message, sourcingMode);
    const rfqData = {
      // The message-group ledger may fail after the RFQ write commits. A
      // stable ID lets a retry find and reuse that record instead of raising
      // a second RFQ for the same Message-ID group.
      id: groupKey
        ? `rfq-email-${crypto.createHash('sha256').update(groupKey).digest('hex').slice(0, 32)}`
        : undefined,
      title: draft.title,
      category: draft.category,
      sourcingMode,
      notificationMode,
      // The gateway records the same active quote state used by the configured
      // buyer sourcing plan; the create workflow handles routing after save.
      // When quantity was missing, hold in Pending Buyer Confirmation before vendor dispatch.
      status: hasMissingQuantity
        ? (EMAIL_GATEWAY_CONFIG.PENDING_BUYER_CONFIRMATION_STATUS || 'Pending Buyer Confirmation')
        : EMAIL_GATEWAY_CONFIG.INGESTED_STATUS,
      ...(hasMissingQuantity ? {
        pendingBuyerConfirmation: true,
        buyerConfirmationStatus: 'pending',
        buyerConfirmationDeadline: new Date(Date.now() + confirmationWindowMs).toISOString(),
      } : {}),
      source: 'email_gateway',
      sourceEmail: effectiveBuyerEmail,
      buyerEmail: attribution.primaryBuyerAccount?.corporateEmail || effectiveBuyerEmail,
      sourceFileName: draft.title || message.subject || EMAIL_GATEWAY_CONFIG.SYNTHETIC_FILE_NAME,
      raisedByEmail: effectiveBuyerEmail,
      ...(attribution.isTrustedForwarder ? { forwardedByEmail: attribution.forwardedByEmail || message.fromAddress } : {}),
      budget: draft.estimatedBudget ?? null,
      currency: draft.currency,
      ...(draft.currencyName ? { currencyName: draft.currencyName } : {}),
      ...pickOptionalCommercialFields(draft),
      targetDeliveryDate: draft.targetDeliveryDate || group.targetDate || rfqIngestionService.defaultTargetDate(5),
      extractedEntities: draft.extractedEntities,
      hasExplicitLocation: Boolean(group.hasExplicitLocation),
      deliveryLocation: group.hasExplicitLocation
        ? (draft.deliveryLocation || group.deliveryLocation || [group.deliveryCity, group.deliveryState, group.deliveryPincode].filter(Boolean).join(', '))
        : (draft.deliveryLocation || group.deliveryLocation || buyerLocation.location || [buyerLocation.city, buyerLocation.state, buyerLocation.pincode].filter(Boolean).join(', ')),
      deliveryCity: group.hasExplicitLocation ? (draft.deliveryCity || group.deliveryCity || '') : (draft.deliveryCity || group.deliveryCity || buyerLocation.city || ''),
      deliveryState: group.hasExplicitLocation ? (draft.deliveryState || group.deliveryState || '') : (draft.deliveryState || group.deliveryState || buyerLocation.state || ''),
      deliveryPincode: group.hasExplicitLocation ? (draft.deliveryPincode || group.deliveryPincode || '') : (draft.deliveryPincode || group.deliveryPincode || buyerLocation.pincode || ''),
      attachments: await emailAttachments(),
      sharedBuyerAccountIds: attribution.sharedBuyerAccountIds || [],
      sharedBuyerEmails: attribution.sharedBuyerEmails || [],
      isSharedRfq: Boolean(attribution.isSharedRfq),
      emailRfqScenario: attribution.scenario || null,
    };

    let created;
    try {
      created = await storeService.createRFQDurably(rfqData, attribution.primaryBuyerAccount);
    } catch (createErr) {
      if (createErr.code === 'FREE_RFQ_CREDITS_EXHAUSTED') {
        logger.warn('Email RFQ creation stopped after the persisted free-credit check rejected a group', {
          buyerAccountId: authorisation.buyerAccount.id,
          sourcingMode,
          groupIndex,
          createdCount: createdRFQs.length,
          remaining: createErr.remaining,
        }, 'EMAIL_GATEWAY');
        await notifyRfqNotCreated(message, 'CREDITS_EXHAUSTED', notifyContext);
        if (createdRFQs.length === 0) {
          return {
            status: INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED,
            detail: EMAIL_GATEWAY_MESSAGES.RFQ_CREDITS_EXHAUSTED_DETAIL
              .replace('{remaining}', String(createErr.remaining ?? 0))
              .replace('{needed}', String(groups.length)),
            message,
          };
        }
        creditsExhaustedAfterSomeRfqs = true;
        break;
      }
      logger.error('Failed to durably create email-ingested RFQ', {
        error: createErr,
        messageId: message.messageId || null,
        groupKey,
        groupIndex,
        sender: message.fromAddress || null,
      }, 'EMAIL_GATEWAY');
      throw createErr;
    }

    storeService.addAuditLog({
      userEmail: attribution.primaryBuyerAccount?.corporateEmail || message.fromAddress,
      action: `Email-to-RFQ [${attribution.scenario}]: Raised RFQ ${created.rfqNumber} for ${attribution.primaryBuyerAccount?.organizationName || 'Buyer'} (${attribution.primaryBuyerAccount?.corporateEmail}), sender ${message.fromAddress}, CC: [${attribution.ccAddresses.join(', ')}], shared: [${attribution.sharedBuyerEmails.join(', ')}]`,
    });

    if (!hasMissingQuantity && typeof storeService.autoAssignVendorsFromDB === 'function') {
      try {
        const assignedRFQ = await storeService.autoAssignVendorsFromDB(created, { notifyShortfall: true });
        if (assignedRFQ && typeof assignedRFQ === 'object') {
          created = assignedRFQ;
        }
      } catch (assignErr) {
        logger.warn('Failed to auto-assign vendors for email RFQ', { rfqNumber: created.rfqNumber, error: assignErr.message }, 'EMAIL_GATEWAY');
      }
    }

    if (groupKey) {
      const recorded = await emailGatewayQueries.recordProcessed({
        messageId: groupKey,
        status: INGESTION_OUTCOME.RFQ_GROUP_CREATED,
        detail: `RFQ ${groupIndex + 1} of ${groups.length} raised from this email`,
        fromAddress: message.fromAddress,
        subject: draft.title || message.subject,
        rfqId: created.id,
        rfqNumber: created.rfqNumber,
      });
      if (!recorded) {
        throw new RetryableIngestionError('The RFQ was saved, but its email idempotency record was not. Retry after storage recovers.', {
          message,
          onGiveUp: giveUpNotice,
        });
      }
    }

    createdRFQs.push(created);

    try {
      if (typeof storeService.confirmRfqPersisted === 'function') {
        await storeService.confirmRfqPersisted(created);
      }
    } catch (persistErr) {
      logger.warn('Email RFQ persistence confirmation caught non-fatal warning', { error: persistErr.message, rfqNumber: created.rfqNumber }, 'EMAIL_GATEWAY');
    }

    // Dispatch RFQ creation acknowledgement email to eligible buyer accounts only
    const rawMobile =
      authorisation?.buyerAccount?.mobileNumber ||
      authorisation?.buyerAccount?.phone ||
      authorisation?.user?.phone ||
      PLACEHOLDER_MOBILE_NUMBER;
    const resolvedMobile = rawMobile ? String(rawMobile).replace(/^\+91/, '').replace(/\D/g, '') || PLACEHOLDER_MOBILE_NUMBER : PLACEHOLDER_MOBILE_NUMBER;

    // A field the document did not state stays null. It is not replaced with a stand-in name, quantity or unit.
    const normalizedLineItems = normalizeRfqAckLineItems(created);

    // Default to 0 when no vendors are assigned or recorded yet so Email 2 template validation succeeds.
    const resolvedSuppliersCount = resolveRfqAckSuppliersCount(created);

    const notificationRecipients = Array.isArray(attribution.eligibleNotificationRecipients) && attribution.eligibleNotificationRecipients.length > 0
      ? attribution.eligibleNotificationRecipients
      : [{ email: message.fromAddress, buyer: attribution.primaryBuyerAccount, isPrimary: true }];

    await Promise.allSettled(
      notificationRecipients
        .filter((recipient) => Boolean(recipient?.email))
        .map(async (recipient) => {
          const isAutoRegisteredPrimary = Boolean(
            groupIndex === 0 &&
            recipient.isPrimary &&
            attribution.shouldAutoRegisterSender &&
            authorisation.tempPassword
          );

          const ack = {
            rfqId: created.id,
            to: recipient.email,
            buyerName: buyerDisplayName(recipient.buyer, message),
            rfqNumber: created.rfqNumber,
            rfqTitle: created.title,
            deliveryDate: created.targetDeliveryDate,
            tempPassword: isAutoRegisteredPrimary ? authorisation.tempPassword : null,
            mobileNumber: resolvedMobile,
            category: created.category,
            itemCount: normalizedLineItems.length,
            deliveryLocation: created.deliveryLocation,
            requiredBy: created.targetDeliveryDate,
            quoteDeadline: created.deadline,
            deadline: created.deadline,
            suppliersInvited: resolvedSuppliersCount,
            items: normalizedLineItems,
            ...pickOptionalCommercialFields(created),
            ...(hasMissingQuantity ? { pendingBuyerConfirmation: true } : {}),
          };

          const ackDedupKey = recipient.isPrimary ? (groupKey || created.id) : (groupKey ? `${groupKey}#${recipient.email}` : `${created.id}#${recipient.email}`);

          if (isAutoRegisteredPrimary) {
            await dispatchInitialAcknowledgement(
              ackDedupKey,
              ack,
              () => mailerService.sendBuyerOnboardingWithRfqEmail(ack),
              'Buyer onboarding acknowledgement',
              'Failed to dispatch buyer onboarding credential email'
            );
          } else {
            await dispatchInitialAcknowledgement(
              ackDedupKey,
              ack,
              () => mailerService.sendRfqAcknowledgementEmail(ack),
              'RFQ acknowledgement',
              'Failed to dispatch RFQ acknowledgement email to buyer'
            );
          }
        })
    );

    logger.audit(
      `RFQ ${created.rfqNumber} raised from inbound email under scenario ${attribution.scenario}`,
      message.fromAddress,
      {
        rfqId: created.id,
        rfqNumber: created.rfqNumber,
        scenario: attribution.scenario,
        primaryBuyerAccountId: attribution.primaryBuyerAccount?.id,
        primaryBuyerEmail: attribution.primaryBuyerAccount?.corporateEmail,
        sharedBuyerAccountIds: attribution.sharedBuyerAccountIds,
        sharedBuyerEmails: attribution.sharedBuyerEmails,
        fromAddress: message.fromAddress,
        toAddresses: attribution.toAddresses,
        ccAddresses: attribution.ccAddresses,
        messageId: message.messageId,
        accepted: classification.accepted,
      }
    );
  }

  if (createdRFQs.length === 0) {
    await notifyRfqNotCreated(message, 'NO_LINE_ITEMS', notifyContext);
    return {
      status: INGESTION_OUTCOME.NO_LINE_ITEMS,
      detail: EMAIL_GATEWAY_MESSAGES.NO_ITEMS_ACCEPTED,
      message,
    };
  }

  const ingestionDetail = EMAIL_GATEWAY_MESSAGES.INGESTED_DETAIL.replace(
    '{count}',
    String(totalAccepted)
  ).replace('{needsReview}', String(totalNeedsReview));
  return {
    status: INGESTION_OUTCOME.INGESTED,
    detail: creditsExhaustedAfterSomeRfqs
      ? `${ingestionDetail} Remaining email groups were skipped because the buyer's free RFQ credits were exhausted.`
      : ingestionDetail,
    message,
    rfq: createdRFQs[0],
    rfqs: createdRFQs,
  };
}

/**
 * Read the buyer intake mailbox once via the Gmail REST API instead of IMAP.
 *
 * IMAP cannot hold a reliable socket open from Cloudflare Workers at all —
 * confirmed live: every scheduled poll here failed with "Unexpected close" /
 * "NoConnection", the same category of TLS-socket limitation that made raw
 * SMTP unusable for outbound mail (see mailerService.deliverVendor's own
 * Gmail-API fallback for that story). The Gmail API is plain HTTPS, so it
 * works from Workers the same way any other fetch call does.
 *
 * Shares the exact same processMessage()/emailGatewayQueries ledger as the
 * IMAP path below — this is only a different transport for fetching
 * messages, not a second parsing pipeline. Uses the configured gateway mailbox
 * (whatever GMAIL_SENDER_EMAIL/GMAIL_REFRESH_TOKEN actually point to — no
 * address is hardcoded here) via the same Gmail OAuth client outbound mail
 * already uses, so the refresh token needs the gmail.readonly and
 * gmail.modify scopes in addition to gmail.send (re-authorize via
 * scripts/get-gmail-refresh-token.js if the existing token predates this).
 */
async function pollViaGmailApi(config = resolveConfig(), options = {}) {
  // The lock state and the auth client default to the buyer identity; the vendor
  // inbox passes its own so the two polls never share a lock or a token.
  const state = options.state || runtime;
  if (pollInFlight(state)) {
    logger.warn('Email gateway poll skipped: previous buyer poll still in flight', { isPolling: state.isPolling, startedAt: state.pollStartedAt, ageMs: Date.now() - state.pollStartedAt, now: Date.now() }, 'EMAIL_GATEWAY');
    return { skipped: true, reason: EMAIL_GATEWAY_MESSAGES.POLL_ALREADY_RUNNING };
  }
  const auth = options.auth || mailerService.getGmailOAuthClient();
  if (!auth) {
    const scopeKey = options.providerKey || (
      config.isVendorMailbox
        ? (config.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE ? 'vendor_invite' : 'vendorDirect')
        : 'buyer'
    );
    const now = Date.now();
    const lastWarnedAt = warnedPollNotConfigured.get(scopeKey) || 0;
    if (now - lastWarnedAt >= POLL_SKIP_LOG_THROTTLE_MS) {
      warnedPollNotConfigured.set(scopeKey, now);
      logger.warn('Email gateway poll skipped: Gmail OAuth client is not configured', {
        mailbox: scopeKey,
        isVendorMailbox: !!config.isVendorMailbox,
        status: 'not_configured',
      }, 'EMAIL_GATEWAY');
    }
    return { skipped: true, status: 'not_configured', reason: EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED };
  }

  // Per-deployment kill switch for the CRON poll path. Mirrors the
  // startBuyerPolling()/startVendorPolling() config.enabled guard so a
  // disabled deployment never lists/fetches/modifies the mailbox — this is
  // what lets dev and prod run as separate Cloudflare workers against their
  // OWN Gmail mailboxes without racing for the shared UNREAD flag. Ordered
  // AFTER the NOT_CONFIGURED check so an unconfigured deployment still reports
  // NOT_CONFIGURED first (see pollViaGmailApi tests). A skipped-because-disabled
  // run is observable as { skipped: true, reason: DISABLED } in the poll
  // summary and via the INFO log below.
  if (!config.enabled) {
    logger.info(
      'Email gateway poll skipped: gateway disabled for this deployment',
      { isVendorMailbox: !!config.isVendorMailbox },
      'EMAIL_GATEWAY'
    );
    return { skipped: true, reason: EMAIL_GATEWAY_MESSAGES.DISABLED };
  }

  const providerKey = options.providerKey || (
    typeof mailerService.getGmailProviderKey === 'function'
      ? mailerService.getGmailProviderKey(
        config.isVendorMailbox
          ? (config.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE ? 'vendor_invite' : 'vendorDirect')
          : 'buyer'
      )
      : null
  );
  if (providerKey && typeof mailTransport.loadPersistedCooldowns === 'function') {
    await mailTransport.loadPersistedCooldowns();
    const cooldown = typeof mailTransport.getCooldown === 'function' ? mailTransport.getCooldown(providerKey) : null;
    if (cooldown) {
      state.lastError = cooldown.reason;
      const now = Date.now();
      const prev = warnedPollCooldowns.get(providerKey);
      const shouldLog = !prev || prev.until !== cooldown.until || (now - prev.loggedAt >= POLL_SKIP_LOG_THROTTLE_MS);
      if (shouldLog) {
        warnedPollCooldowns.set(providerKey, { until: cooldown.until, loggedAt: now });
        const alreadyPersisted = typeof mailTransport.isPersistedCooldown === 'function'
          && mailTransport.isPersistedCooldown(providerKey, cooldown.until);
        logger.warn('Email gateway poll skipped: Gmail credentials are cooling down', {
          providerKey,
          isVendorMailbox: !!config.isVendorMailbox,
          until: new Date(cooldown.until).toISOString(),
          reason: cooldown.reason,
          ...(alreadyPersisted ? { persisted: true } : {}),
        }, 'EMAIL_GATEWAY');
      }
      return {
        skipped: true,
        status: 'cooling_down',
        reason: cooldown.reason,
        until: new Date(cooldown.until).toISOString(),
      };
    }
    // The cooldown ended, so the next one is reported again.
    warnedPollCooldowns.delete(providerKey);
  }

  const { google } = require('googleapis');
  const gmail = google.gmail({ version: 'v1', auth });

  const pollId = (state.currentPollId || 0) + 1;
  state.currentPollId = pollId;
  state.isPolling = true;
  state.pollStartedAt = Date.now();
  logger.info('Buyer poll lock SET', { site: 'pollViaGmailApi', pollId, startedAt: state.pollStartedAt }, 'EMAIL_GATEWAY');
  state.consideredThisRun = 0;
  state.ingestedThisRun = 0;
  const startedAt = Date.now();
  const outcomes = [];

  try {
    // Deliberately NOT bounded by state.watchingSince the way the IMAP
    // path below is — confirmed live this genuinely breaks on Workers:
    // `state` is plain in-memory module state, and Cloudflare spins up a
    // fresh isolate (resetting it to "now") far more often than a Node
    // process restarts, so `after:<watchingSince>` silently excluded mail
    // sent just seconds earlier in the *previous* isolate — every poll
    // reported considered:0 for a message that was genuinely sitting
    // unread. `is:unread` + maxPerPoll + our own ledger dedupe
    // (emailGatewayQueries.hasProcessed, checked per message below) are
    // sufficient for correctness without a time bound that can't be kept
    // reliably on this platform; a pre-existing backlog is handled by
    // marking it read once out of band, not by a bound in this query.
    // Every message the poll finishes with is marked read, whatever its outcome.
    // Previously only INGESTED/QUOTE_INGESTED/CREDITS_EXHAUSTED/SKIPPED_OUTBOUND
    // were, and the "already processed?" check used a different key
    // (gmail-<id>) from the one the outcome was recorded under (the Message-ID
    // header) — so every rejected message (unregistered sender, invalid RFQ, no
    // line items) stayed unread and was processed again on every poll: a new
    // notice to the same newsletter every minute, a Gemini call every minute,
    // and, once ten such messages piled up, no slot left in `maxPerPoll` for a
    // real requisition behind them.
    const processedLabelName = config.labelProcessed || EMAIL_GATEWAY_CONFIG.LABEL_PROCESSED;
    const errorLabelName = config.labelError || EMAIL_GATEWAY_CONFIG.LABEL_ERROR;

    const labelCacheScope = providerKey || config.address || config.user || (config.isVendorMailbox ? (config.mailboxChannel || 'vendor') : 'buyer');
    const resolveLabel = async (labelName) => {
      try {
        return await getOrCreateLabelId(gmail, labelName, labelCacheScope);
      } catch (labelErr) {
        if (
          typeof mailTransport.classifyDeliveryError === 'function' &&
          mailTransport.classifyDeliveryError(labelErr) === mailTransport.DELIVERY_ERROR_KIND?.AUTH_REVOKED
        ) {
          throw labelErr;
        }
        return null;
      }
    };
    const processedLabelId = await resolveLabel(processedLabelName);
    const errorLabelId = await resolveLabel(errorLabelName);

    const moveMessageToLabel = (id, targetLabelId, labelName, operationLabel) => {
      const addLabelIds = targetLabelId ? [targetLabelId] : [];
      const removeLabelIds = targetLabelId ? ['UNREAD', 'INBOX'] : ['UNREAD'];
      return withTimeout(
        gmail.users.messages
          .modify({
            userId: 'me',
            id,
            requestBody: {
              ...(addLabelIds.length > 0 ? { addLabelIds } : {}),
              removeLabelIds,
            },
          })
          .catch((modifyErr) => {
            logger.warn(
              `${operationLabel} modify failed for message ${id}: ${modifyErr.message}`,
              { id, targetLabelId, labelName },
              'EMAIL_GATEWAY'
            );
          }),
        POLL_CALL_TIMEOUT_MS,
        operationLabel
      ).catch((modifyError) => {
        logger.warn(`${operationLabel} did not complete for message ${id}`, modifyError, 'EMAIL_GATEWAY');
      });
    };

    const markRead = (id, label) =>
      withTimeout(
        gmail.users.messages.modify({ userId: 'me', id, requestBody: { removeLabelIds: ['UNREAD'] } }),
        POLL_CALL_TIMEOUT_MS,
        label
      ).catch((markReadError) => {
        logger.warn(`${label} failed for message ${id}`, markReadError, 'EMAIL_GATEWAY');
      });

    // Preserve the true recorded outcome when an unread/duplicate message already has a ledger row
    // so rejected/failed mail is routed to Error and skipped outbound notices are only marked read.
    const applyAlreadyProcessedDisposition = async (id, matchedKey, fallbackMarkReadLabel) => {
      const existingEntry = await emailGatewayQueries.findProcessed(matchedKey).catch(() => null);
      const recordedStatus = existingEntry && existingEntry.status;
      if (recordedStatus === INGESTION_OUTCOME.SKIPPED_OUTBOUND) {
        await markRead(id, fallbackMarkReadLabel);
        return null;
      }
      if (recordedStatus && !SUCCESS_LEDGER_STATUSES.has(recordedStatus)) {
        if (errorLabelId) {
          await moveMessageToLabel(id, errorLabelId, errorLabelName, 'Gmail move to Error (already recorded failure)');
          return errorLabelName;
        }
        await markRead(id, fallbackMarkReadLabel);
        return null;
      }
      if (processedLabelId) {
        await moveMessageToLabel(id, processedLabelId, processedLabelName, 'Gmail move to Processed (already processed)');
        return processedLabelName;
      }
      await markRead(id, fallbackMarkReadLabel);
      return null;
    };

    let pageToken;
    let pages = 0;
    let workDone = 0;
    let ledgerUnavailable = false;
    let outOfTime = false;
    let lastListRes;
    let lastPageSize = 0;
    const seen = new Set();

    do {
      const listRes = await withTimeout(
        gmail.users.messages.list({
          userId: 'me',
          q: 'is:unread',
          maxResults: config.maxPerPoll,
          ...(pageToken ? { pageToken } : {}),
        }),
        POLL_CALL_TIMEOUT_MS,
        'Gmail inbox list'
      );
      pages += 1;
      lastListRes = listRes;
      state.lastConnectedAt = new Date().toISOString();

      const messages = listRes.data.messages || [];
      lastPageSize = messages.length;
      for (const ref of messages) {
        if (workDone >= config.maxPerPoll || ledgerUnavailable) break;
        if (Date.now() - startedAt >= POLL_WORK_BUDGET_MS) {
          outOfTime = true;
          break;
        }
        if (seen.has(ref.id)) continue;
        seen.add(ref.id);
        state.consideredThisRun += 1;
        const dedupeKey = `gmail-${ref.id}`;

        // Ours is the authoritative dedupe check; see emailGatewayQueries. Strict,
        // so a ledger outage leaves mail unread for a later poll instead of
        // marking it read as "already processed" and losing it.
        let alreadyProcessed;
        try {
          alreadyProcessed = await withTimeout(
            emailGatewayQueries.hasProcessed(dedupeKey, { strict: true }),
            POLL_CALL_TIMEOUT_MS,
            'Ledger check'
          );
        } catch (ledgerErr) {
          ledgerUnavailable = true;
          logger.error('Email gateway poll paused: ingestion ledger unavailable', ledgerErr, 'EMAIL_GATEWAY');
          outcomes.push({ uid: ref.id, messageId: dedupeKey, status: EMAIL_GATEWAY_LEDGER_UNAVAILABLE });
          break;
        }
        if (alreadyProcessed) {
          const labelApplied = await applyAlreadyProcessedDisposition(ref.id, dedupeKey, 'Gmail mark-read');
          outcomes.push({
            uid: ref.id,
            messageId: dedupeKey,
            status: EMAIL_GATEWAY_MESSAGES.ALREADY_PROCESSED,
            labelApplied,
          });
          continue;
        }

        workDone += 1;
        try {
          const full = await withTimeout(
            gmail.users.messages.get({ userId: 'me', id: ref.id, format: 'raw' }),
            POLL_CALL_TIMEOUT_MS,
            'Gmail message fetch'
          );
          if (!full.data || !full.data.raw) {
            const errorDetail = 'Gmail returned no message body';
            await emailGatewayQueries.recordProcessed({
              messageId: dedupeKey,
              status: INGESTION_OUTCOME.UNREADABLE,
              detail: errorDetail,
            });
            recordRecentError(state, {
              messageId: dedupeKey,
              status: INGESTION_OUTCOME.UNREADABLE,
              detail: errorDetail,
              uid: ref.id,
            });
            await moveMessageToLabel(ref.id, errorLabelId, errorLabelName, 'Gmail move to Error (unreadable)');
            outcomes.push({
              uid: ref.id,
              status: INGESTION_OUTCOME.UNREADABLE,
              detail: errorDetail,
              error: errorDetail,
              labelApplied: errorLabelId ? errorLabelName : null,
            });
            continue;
          }
          const rawSource = Buffer.from(full.data.raw, 'base64url');

          // The same message can reach a watched inbox twice (re-delivered, or
          // sent to both the buyer and vendor mailboxes); its Message-ID header
          // is what the outcome is recorded under, so check that too.
          const headerMessageId = extractHeaderMessageId(rawSource);
          if (
            headerMessageId &&
            (await withTimeout(emailGatewayQueries.hasProcessed(headerMessageId, { strict: true }), POLL_CALL_TIMEOUT_MS, 'Ledger check'))
          ) {
            const labelApplied = await applyAlreadyProcessedDisposition(ref.id, headerMessageId, 'Gmail mark-read (duplicate)');
            outcomes.push({
              uid: ref.id,
              messageId: headerMessageId,
              status: EMAIL_GATEWAY_MESSAGES.ALREADY_PROCESSED,
              labelApplied,
            });
            continue;
          }

          if (state.currentPollId === pollId) {
            state.pollStartedAt = Date.now();
          }
          if (typeof options.ensureHydrated === 'function') {
            await options.ensureHydrated();
          }
          const result = await emailGateway.processMessage(rawSource, config);
          const resolvedMessageId = (result.message && result.message.messageId) || dedupeKey;

          await emailGatewayQueries.recordProcessed({
            messageId: resolvedMessageId,
            status: result.status,
            detail: result.detail,
            fromAddress: result.message ? result.message.fromAddress : null,
            subject: result.message ? result.message.subject : null,
            rfqId: result.rfq ? result.rfq.id : null,
            rfqNumber:
              result.rfqs && result.rfqs.length > 1
                ? result.rfqs.map((r) => r.rfqNumber).join(', ')
                : result.rfq
                  ? result.rfq.rfqNumber
                  : null,
            vendorId: result.vendorId || result.quote?.vendorId || null,
            actualVendorEmail: result.actualVendorEmail || result.quote?.actualVendorEmail || null,
          });

          const isSuccess =
            result.status === INGESTION_OUTCOME.INGESTED ||
            result.status === INGESTION_OUTCOME.QUOTE_INGESTED ||
            result.status === INGESTION_OUTCOME.QUOTE_UPDATED ||
            result.status === INGESTION_OUTCOME.INQUIRY_LOGGED;

          if (isSuccess) {
            state.ingestedThisRun += 1;
            await moveMessageToLabel(ref.id, processedLabelId, processedLabelName, 'Gmail move to Processed (post-process)');
          } else if (result.status === INGESTION_OUTCOME.SKIPPED_OUTBOUND) {
            await markRead(ref.id, 'Gmail mark-read (skipped outbound)');
          } else {
            recordRecentError(state, {
              messageId: resolvedMessageId,
              status: result.status,
              detail: result.detail,
              fromAddress: result.message?.fromAddress,
              subject: result.message?.subject,
              uid: ref.id,
            });
            // These outcomes are explained to the sender by an auto-reply, so they are expected results.
            // Only a processing failure is an error.
            const expectedOutcome = [
              INGESTION_OUTCOME.SENDER_NOT_ALLOWED,
              INGESTION_OUTCOME.NO_LINE_ITEMS,
              INGESTION_OUTCOME.UNREADABLE,
              INGESTION_OUTCOME.LINE_ITEMS_EXCEED_LIMIT,
              INGESTION_OUTCOME.INVALID_RFQ,
              INGESTION_OUTCOME.VENDOR_NOT_FOUND,
              INGESTION_OUTCOME.VENDOR_ATTRIBUTION_CONFLICT,
              INGESTION_OUTCOME.VENDOR_ATTRIBUTION_DENIED,
              INGESTION_OUTCOME.VENDOR_DETAILS_INCOMPLETE,
              INGESTION_OUTCOME.RFQ_CLOSED,
              INGESTION_OUTCOME.SELF_MAIL_IGNORED,
              INGESTION_OUTCOME.CREDITS_EXHAUSTED,
              INGESTION_OUTCOME.RFQ_CREDITS_EXHAUSTED,
              INGESTION_OUTCOME.PORTAL_SUBMISSION_REQUIRED,
              INGESTION_OUTCOME.QUOTE_VALIDATION_FAILED,
              // Mail not addressed to the buyer RFQ mailbox (newsletters, CC/BCC copies) is skipped by
              // design. It was logged as an error: 32 of them in four days of production logs.
              INGESTION_OUTCOME.SKIPPED_NON_BUYER_MAILBOX,
            ].includes(result.status);
            const isAutomatedRejection = Boolean(
              expectedOutcome && (result.message?.automatedReason || isSystemOrAutomatedSender(result.message?.fromAddress))
            );
            logger.log(
              isAutomatedRejection ? 'INFO' : (expectedOutcome ? 'WARN' : 'ERROR'),
              `RFQ creation failed for message ${resolvedMessageId} (${result.status}): ${result.detail || 'unknown reason'}`,
              {
                messageId: resolvedMessageId,
                status: result.status,
                detail: result.detail,
                fromAddress: result.message?.fromAddress,
                subject: result.message?.subject,
                uid: ref.id,
              },
              'EMAIL_GATEWAY'
            );
            await moveMessageToLabel(ref.id, errorLabelId, errorLabelName, 'Gmail move to Error (rfq failed)');
          }

          outcomes.push({
            uid: ref.id,
            messageId: resolvedMessageId,
            status: result.status,
            detail: result.detail || null,
            ...(isSuccess ? {} : { error: result.detail || result.status }),
            labelApplied: isSuccess
              ? (processedLabelId ? processedLabelName : null)
              : (result.status === INGESTION_OUTCOME.SKIPPED_OUTBOUND ? null : (errorLabelId ? errorLabelName : null)),
          });
        } catch (err) {
          // A failure here is usually transient (Gemini or Gmail timeout, D1
          // hiccup). The message is left unread and retried on later polls, up
          // to EMAIL_GATEWAY_MAX_ATTEMPTS, instead of being written off — and
          // marked read — after the first one.
          const attempt = (await emailGatewayQueries.countFailedAttempts(dedupeKey)) + 1;
          const exhausted = attempt >= EMAIL_GATEWAY_MAX_ATTEMPTS;
          const failureDetail = `${err.message} (attempt ${attempt}/${EMAIL_GATEWAY_MAX_ATTEMPTS})`;
          logger.error(
            `Inbound message could not be processed (Gmail API), attempt ${attempt}/${EMAIL_GATEWAY_MAX_ATTEMPTS}`,
            err,
            'EMAIL_GATEWAY'
          );
          await emailGatewayQueries
            .recordProcessed({
              messageId: exhausted ? dedupeKey : `${dedupeKey}#attempt-${attempt}`,
              status: INGESTION_OUTCOME.FAILED,
              detail: failureDetail,
              fromAddress: err.fromAddress || null,
              subject: err.subject || null,
            })
            .catch(() => { });
          recordRecentError(state, {
            messageId: dedupeKey,
            status: INGESTION_OUTCOME.FAILED,
            detail: failureDetail,
            error: err.message,
            stack: err.stack,
            fromAddress: err.fromAddress || null,
            subject: err.subject || null,
            uid: ref.id,
            exhausted,
          });
          if (exhausted) {
            await moveMessageToLabel(ref.id, errorLabelId, errorLabelName, 'Gmail move to Error (failed)');
            // Out of retries: tell the buyer their requirement was not raised,
            // rather than leaving them waiting for an acknowledgement.
            if (typeof err.onGiveUp === 'function') {
              await Promise.resolve()
                .then(() => err.onGiveUp())
                .catch((notifyErr) => logger.error('Failed to send give-up notice to buyer', notifyErr, 'EMAIL_GATEWAY'));
            }
          }
          outcomes.push({
            uid: ref.id,
            messageId: dedupeKey,
            status: INGESTION_OUTCOME.FAILED,
            detail: failureDetail,
            error: err.message,
            willRetry: !exhausted,
            labelApplied: exhausted ? (errorLabelId ? errorLabelName : null) : null,
          });
        }
      }
      pageToken = listRes.data.nextPageToken;
    } while (pageToken && workDone < config.maxPerPoll && !ledgerUnavailable && !outOfTime && pages < EMAIL_GATEWAY_MAX_LIST_PAGES);

    state.lastError = ledgerUnavailable
      ? 'Email ingestion ledger unavailable; unread mail left for the next poll'
      : (state.lastError || null);

    // Buyer acknowledgement work stays on the buyer poll. Vendor notices use
    // the same ledger, but the vendor poll claims only its own retry kinds.
    let acknowledgements = null;
    if (!ledgerUnavailable && !outOfTime) {
      const retryOptions = config.isVendorMailbox
        ? {
          deliveryKinds: [
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_CREDITS_EXHAUSTED,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK,
          ],
        }
        : {
          excludeDeliveryKinds: [
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_CREDITS_EXHAUSTED,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_FAILURE,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_PORTAL_REDIRECT,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INVITE_PORTAL_REDIRECT,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_UNAUTHORIZED_SENDER,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_QUOTE_ACK,
            EMAIL_GATEWAY_DELIVERY_KIND.VENDOR_INQUIRY_ACK,
          ],
        };
      acknowledgements = await emailGateway.retryPendingAcknowledgements(retryOptions).catch((ackErr) => {
        logger.error('Retrying pending RFQ acknowledgements failed', ackErr, 'EMAIL_GATEWAY');
        return null;
      });
    }

    return {
      skipped: false,
      considered: state.consideredThisRun,
      ingested: state.ingestedThisRun,
      pending: Math.max((lastListRes.data.resultSizeEstimate || lastPageSize) - lastPageSize, 0),
      outcomes,
      acknowledgements,
    };
  } catch (err) {
    // An API or auth failure (e.g. an insufficiently-scoped refresh token).
    // Record auth/rate-limit cooldowns in the shared mail_provider_cooldowns
    // table so subsequent 1-minute crons skip polling until credentials are rotated.
    if (providerKey && typeof mailTransport.noteProviderFailure === 'function') {
      mailTransport.noteProviderFailure(providerKey, err);
      if (typeof mailTransport.flushPendingCooldownWrites === 'function') {
        await mailTransport.flushPendingCooldownWrites();
      }
    }
    state.lastError = err.message;
    logger.error(`Email gateway poll failed (Gmail API): ${err.message}`, err, 'EMAIL_GATEWAY');
    return { skipped: false, error: err.message, considered: state.consideredThisRun, outcomes };
  } finally {
    if (state.currentPollId === pollId) {
      state.isPolling = false;
      state.lastPollAt = new Date().toISOString();
      state.lastPollDurationMs = Date.now() - startedAt;
    }
  }
}

// Direct vendor quote replies arrive in VENDOR_DIRECT_RFQ_EMAIL_ADDRESS;
// Network invite replies arrive in VENDOR_INVITE_EMAIL_ADDRESS and are redirected to the portal.
async function pollVendorViaGmailApi(config = resolveVendorConfig(), options = {}) {
  return pollViaGmailApi(config, {
    auth: mailerService.getVendorGmailOAuthClient(
      config?.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE
        ? VENDOR_MAILBOX_CHANNELS.INVITE
        : VENDOR_MAILBOX_CHANNELS.DIRECT
    ),
    state: config?.mailboxChannel === VENDOR_MAILBOX_CHANNELS.INVITE ? vendorInviteRuntime : vendorRuntime,
    ...options,
  });
}

async function pollVendorInviteViaGmailApi(config = resolveVendorInviteConfig(), options = {}) {
  const auth = typeof mailerService.getVendorInviteGmailOAuthClient === 'function'
    ? mailerService.getVendorInviteGmailOAuthClient()
    : mailerService.getVendorGmailOAuthClient(VENDOR_MAILBOX_CHANNELS.INVITE);
  return pollViaGmailApi(config, {
    auth,
    state: vendorInviteRuntime,
    ...options,
  });
}

/**
 * Read the mailbox once and ingest whatever is new, via the Gmail REST API.
 *
 * IMAP support was removed: Cloudflare Workers cannot hold an IMAP socket
 * open, so pollViaGmailApi() (defined above) is the only inbound transport
 * now — this is a thin, named entry point kept for callers/tests that poll
 * the buyer inbox specifically.
 */
async function pollOnce(config = resolveConfig(), options = {}) {
  return emailGateway.pollViaGmailApi(config, options);
}

/**
 * Read the vendor direct RFQ mailbox once and ingest vendor quote replies, via the
 * vendor Gmail REST API identity. Same reasoning as pollOnce() above.
 */
async function pollVendorOnce(config = resolveVendorConfig()) {
  return emailGateway.pollVendorViaGmailApi(config);
}

async function pollVendorInviteOnce(config = resolveVendorInviteConfig()) {
  return emailGateway.pollVendorInviteViaGmailApi(config);
}

/**
 * Start background watching for buyer requisition mailbox.
 */
function startBuyerPolling(config = resolveConfig()) {
  if (runtime.pollTimer) return { started: false, reason: EMAIL_GATEWAY_MESSAGES.ALREADY_STARTED };
  if (!config.enabled) return { started: false, reason: EMAIL_GATEWAY_MESSAGES.DISABLED };
  if (!emailGateway.isConfigured(config)) return { started: false, status: 'not_configured', reason: EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED };

  const configurationFault = emailGateway.describeConfigurationFault(config);
  if (configurationFault) {
    runtime.lastError = configurationFault;
    return { started: false, reason: configurationFault };
  }

  runtime.watchingSince = new Date().toISOString();
  runtime.pollTimer = setInterval(() => {
    emailGateway.pollOnce(resolveConfig()).catch((err) => {
      logger.error('Buyer email gateway interval poll threw', err, 'EMAIL_GATEWAY');
    });
  }, config.pollIntervalMs);
  if (typeof runtime.pollTimer.unref === 'function') runtime.pollTimer.unref();

  logger.info(
    `Buyer email ingestion gateway watching ${config.user} every ${Math.round(config.pollIntervalMs / 1000)}s`,
    { mailbox: config.mailbox },
    'EMAIL_GATEWAY'
  );
  return { started: true, pollIntervalMs: config.pollIntervalMs };
}

/**
 * Start background watching for vendor quotation mailbox.
 */
function startVendorPolling(config = resolveVendorConfig(), inviteConfig = resolveVendorInviteConfig()) {
  if (vendorRuntime.pollTimer) return { started: false, reason: EMAIL_GATEWAY_MESSAGES.ALREADY_STARTED };
  if (!config.enabled) return { started: false, reason: EMAIL_GATEWAY_MESSAGES.DISABLED };
  if (!emailGateway.isConfigured(config)) return { started: false, status: 'not_configured', reason: EMAIL_GATEWAY_MESSAGES.NOT_CONFIGURED };

  const configurationFault = emailGateway.describeConfigurationFault(config);
  if (configurationFault) {
    vendorRuntime.lastError = configurationFault;
    return { started: false, reason: configurationFault };
  }

  vendorRuntime.watchingSince = new Date().toISOString();
  vendorRuntime.pollTimer = setInterval(() => {
    emailGateway.pollVendorOnce(resolveVendorConfig()).catch((err) => {
      logger.error('Vendor quotation gateway interval poll threw', err, 'EMAIL_GATEWAY');
    });
  }, config.pollIntervalMs);
  if (typeof vendorRuntime.pollTimer.unref === 'function') vendorRuntime.pollTimer.unref();

  const directAddr = normalizeSingleMailbox(config.address || config.user);
  const inviteAddr = normalizeSingleMailbox(inviteConfig?.address || inviteConfig?.user);
  let inviteStarted = false;
  if (
    inviteConfig &&
    inviteConfig.enabled &&
    inviteAddr &&
    inviteAddr !== directAddr &&
    !vendorInviteRuntime.pollTimer &&
    emailGateway.isConfigured(inviteConfig)
  ) {
    vendorInviteRuntime.watchingSince = new Date().toISOString();
    vendorInviteRuntime.pollTimer = setInterval(() => {
      emailGateway.pollVendorInviteOnce(resolveVendorInviteConfig()).catch((err) => {
        logger.error('Vendor invite-only gateway interval poll threw', err, 'EMAIL_GATEWAY');
      });
    }, inviteConfig.pollIntervalMs);
    if (typeof vendorInviteRuntime.pollTimer.unref === 'function') vendorInviteRuntime.pollTimer.unref();
    inviteStarted = true;
  }

  logger.info(
    `Vendor quotation gateway watching ${config.user} every ${Math.round(config.pollIntervalMs / 1000)}s`,
    { mailbox: config.mailbox, inviteMailboxStarted: inviteStarted },
    'EMAIL_GATEWAY'
  );
  return { started: true, pollIntervalMs: config.pollIntervalMs, inviteMailboxStarted: inviteStarted };
}

/**
 * Run one polling pass across monitored inboxes:
 *   1. Buyer Requisitions Mailbox (rfq@procucev.com)
 *   2. Direct Vendor Quotations Mailbox (VENDOR_DIRECT_RFQ_EMAIL_ADDRESS / legacy VENDOR_EMAIL_GATEWAY_ADDRESS)
 *   3. Network Invite Portal-Only Mailbox (VENDOR_INVITE_EMAIL_ADDRESS, when distinct and configured)
 */
async function pollBothInboxesOnce(buyerConfig = resolveConfig(), vendorConfig = resolveVendorConfig(), options = {}) {
  logger.info('Executing scheduled dual-inbox email poll cycle', {}, 'EMAIL_GATEWAY');
  const pollOptions = typeof options?.ensureHydrated === 'function'
    ? { ensureHydrated: options.ensureHydrated }
    : null;
  const vendorInviteConfig = options?.vendorInviteConfig || resolveVendorInviteConfig();
  const directAddr = normalizeSingleMailbox(vendorConfig?.address || vendorConfig?.user);
  const inviteAddr = normalizeSingleMailbox(vendorInviteConfig?.address || vendorInviteConfig?.user);
  const shouldPollInviteMailbox = Boolean(
    inviteAddr &&
    inviteAddr !== directAddr &&
    typeof emailGateway.pollVendorInviteViaGmailApi === 'function' &&
    emailGateway.isConfigured(vendorInviteConfig)
  );

  const taskRunners = [
    () => (pollOptions ? emailGateway.pollOnce(buyerConfig, pollOptions) : emailGateway.pollOnce(buyerConfig)),
    () => (pollOptions
      ? emailGateway.pollVendorViaGmailApi(vendorConfig, pollOptions)
      : emailGateway.pollVendorViaGmailApi(vendorConfig)),
  ];
  if (shouldPollInviteMailbox) {
    taskRunners.push(
      () => (pollOptions
        ? emailGateway.pollVendorInviteViaGmailApi(vendorInviteConfig, pollOptions)
        : emailGateway.pollVendorInviteViaGmailApi(vendorInviteConfig))
    );
  }

  // On Cloudflare D1, run each mailbox poll in turn so their retry-claim and ledger queries
  // do not burst concurrently into the same 10-second overload window.
  let settled;
  const isD1Active = Boolean(
    typeof d1Bridge.getD1Binding === 'function' && d1Bridge.getD1Binding()
    || typeof d1Bridge.getD1HttpClient === 'function' && d1Bridge.getD1HttpClient()
  );
  if (isD1Active) {
    settled = [];
    for (const runTask of taskRunners) {
      try {
        settled.push({ status: 'fulfilled', value: await runTask() });
      } catch (reason) {
        settled.push({ status: 'rejected', reason });
      }
    }
  } else {
    settled = await Promise.allSettled(taskRunners.map((runTask) => runTask()));
  }
  const buyerSettled = settled[0];
  const vendorSettled = settled[1];
  const vendorInviteSettled = shouldPollInviteMailbox ? settled[2] : null;

  const buyer = buyerSettled.status === 'fulfilled'
    ? buyerSettled.value
    : { skipped: false, error: (buyerSettled.reason && buyerSettled.reason.message) || 'Buyer poll failed' };

  const vendor = vendorSettled.status === 'fulfilled'
    ? vendorSettled.value
    : { skipped: false, error: (vendorSettled.reason && vendorSettled.reason.message) || 'Vendor poll failed' };

  const vendorInvite = vendorInviteSettled
    ? (vendorInviteSettled.status === 'fulfilled'
      ? vendorInviteSettled.value
      : { skipped: false, error: (vendorInviteSettled.reason && vendorInviteSettled.reason.message) || 'Vendor invite poll failed' })
    : null;

  const result = {
    executedAt: new Date().toISOString(),
    buyerMailbox: {
      address: buyerConfig.address || buyerConfig.user || null,
      ...buyer,
    },
    vendorMailbox: {
      address: vendorConfig.address || vendorConfig.user || null,
      ...vendor,
    },
    ...(vendorInvite ? {
      vendorInviteMailbox: {
        address: vendorInviteConfig.address || vendorInviteConfig.user || null,
        ...vendorInvite,
      },
    } : {}),
    totalConsidered: (buyer.considered || 0) + (vendor.considered || 0) + (vendorInvite?.considered || 0),
    totalIngested: (buyer.ingested || 0) + (vendor.ingested || 0) + (vendorInvite?.ingested || 0),
  };

  // "0 ingested of 0 considered" alone read as an empty inbox when every mailbox had been skipped
  // (for example while its Gmail token is revoked), so the summary names the skipped mailboxes.
  const skippedMailboxes = [['buyer', buyer], ['vendor', vendor], ['vendorInvite', vendorInvite]]
    .filter(([, mailbox]) => mailbox && mailbox.skipped)
    .map(([name, mailbox]) => `${name}:${mailbox.status || 'skipped'}`);
  const skippedSuffix = skippedMailboxes.length > 0
    ? `; ${skippedMailboxes.length} skipped (${skippedMailboxes.join(', ')})`
    : '';
  const summaryLogFn = skippedMailboxes.length > 0 ? logger.warn : logger.info;
  summaryLogFn.call(
    logger,
    `Dual-inbox poll completed: ${result.totalIngested} ingested of ${result.totalConsidered} considered across mailboxes${skippedSuffix}`,
    {
      buyerIngested: buyer.ingested || 0,
      vendorIngested: vendor.ingested || 0,
      vendorInviteIngested: vendorInvite?.ingested || 0,
      buyerConsidered: buyer.considered || 0,
      vendorConsidered: vendor.considered || 0,
      vendorInviteConsidered: vendorInvite?.considered || 0,
      ...(skippedMailboxes.length > 0 ? { skippedMailboxes } : {}),
    },
    'EMAIL_GATEWAY'
  );

  return result;
}

/**
 * Begin polling on intervals for both buyer and vendor mailboxes.
 * When called without arguments (e.g. from server.js), launches both buyer and vendor watchers.
 * When called with an explicit config (e.g. unit tests or specific runner), controls that target.
 */
function startPolling(config, vendorConfig) {
  if (arguments.length === 0) {
    const buyerResult = startBuyerPolling(resolveConfig());
    const vendorResult = startVendorPolling(resolveVendorConfig());
    return {
      started: buyerResult.started || vendorResult.started,
      pollIntervalMs: buyerResult.pollIntervalMs || vendorResult.pollIntervalMs,
      buyer: buyerResult,
      vendor: vendorResult,
    };
  }

  const buyerResult = startBuyerPolling(config || resolveConfig());
  if (vendorConfig) {
    const vendorResult = startVendorPolling(vendorConfig);
    return {
      started: buyerResult.started || vendorResult.started,
      pollIntervalMs: buyerResult.pollIntervalMs || vendorResult.pollIntervalMs,
      buyer: buyerResult,
      vendor: vendorResult,
    };
  }

  return buyerResult;
}

/** Stop intervals for both buyer and vendor mailboxes. */
function stopPolling() {
  const buyerWasRunning = !!runtime.pollTimer;
  if (runtime.pollTimer) {
    clearInterval(runtime.pollTimer);
    runtime.pollTimer = null;
  }
  if (vendorRuntime.pollTimer) {
    clearInterval(vendorRuntime.pollTimer);
    vendorRuntime.pollTimer = null;
  }
  if (vendorInviteRuntime.pollTimer) {
    clearInterval(vendorInviteRuntime.pollTimer);
    vendorInviteRuntime.pollTimer = null;
  }
  runtime.isPolling = false;
  vendorRuntime.isPolling = false;
  vendorInviteRuntime.isPolling = false;
  return buyerWasRunning;
}

/**
 * Everything the gateway panel needs for buyer and vendor channels.
 */
async function getStatus() {
  const config = emailGateway.resolveConfig();
  const configured = isConfigured(config);
  const vendorConfig = emailGateway.resolveVendorConfig();
  const vendorConfigured = isConfigured(vendorConfig);
  const vendorInviteConfig = resolveVendorInviteConfig();
  const vendorInviteConfigured = isConfigured(vendorInviteConfig);

  const configurationFault = configured ? describeConfigurationFault(config) : null;
  const lastError = configurationFault || runtime.lastError;

  const vendorFault = vendorConfigured ? describeConfigurationFault(vendorConfig) : null;
  const vendorLastError = vendorFault || vendorRuntime.lastError;

  const vendorInviteFault = vendorInviteConfigured ? describeConfigurationFault(vendorInviteConfig) : null;
  const vendorInviteLastError = vendorInviteFault || vendorInviteRuntime.lastError;

  return {
    enabled: config.enabled,
    configured,
    watching: !!runtime.pollTimer,
    connectionState: resolveConnectionState(config, { lastError, watching: !!runtime.pollTimer }),
    gatewayAddress: config.address || null,
    mailboxUser: config.user || null,
    mailbox: config.mailbox,
    pollIntervalMs: config.pollIntervalMs,
    allowedSenders: config.allowedSenders,
    allowedDomains: config.allowedDomains,
    watchingSince: runtime.watchingSince,
    lastPollAt: runtime.lastPollAt,
    lastPollDurationMs: runtime.lastPollDurationMs,
    lastConnectedAt: runtime.lastConnectedAt,
    lastError,
    recentErrors: runtime.recentErrors,
    isPolling: runtime.isPolling,
    // Which outbound mailboxes/providers can send right now, and which are
    // cooling down after a rate limit or a rejected credential.
    mailDelivery: mailerService.getDeliveryHealth(),
    counts: configured ? await emailGatewayQueries.countsByStatus() : {},
    recent: configured ? await emailGatewayQueries.listRecent() : [],
    ingestedStatus: EMAIL_GATEWAY_CONFIG.INGESTED_STATUS,
    labels: {
      processed: config.labelProcessed,
      error: config.labelError,
    },
    vendorGateway: {
      enabled: vendorConfig.enabled,
      configured: vendorConfigured,
      watching: !!vendorRuntime.pollTimer,
      gatewayAddress: vendorConfig.address || null,
      mailboxUser: vendorConfig.user || null,
      mailbox: vendorConfig.mailbox,
      mailboxChannel: VENDOR_MAILBOX_CHANNELS.DIRECT,
      pollIntervalMs: vendorConfig.pollIntervalMs,
      watchingSince: vendorRuntime.watchingSince,
      lastPollAt: vendorRuntime.lastPollAt,
      lastPollDurationMs: vendorRuntime.lastPollDurationMs,
      lastConnectedAt: vendorRuntime.lastConnectedAt,
      lastError: vendorLastError,
      recentErrors: vendorRuntime.recentErrors,
      isPolling: vendorRuntime.isPolling,
      labels: {
        processed: vendorConfig.labelProcessed,
        error: vendorConfig.labelError,
      },
    },
    vendorInviteGateway: {
      enabled: vendorInviteConfig.enabled,
      configured: vendorInviteConfigured,
      watching: !!vendorInviteRuntime.pollTimer,
      gatewayAddress: vendorInviteConfig.address || null,
      mailboxUser: vendorInviteConfig.user || null,
      mailbox: vendorInviteConfig.mailbox,
      mailboxChannel: VENDOR_MAILBOX_CHANNELS.INVITE,
      pollIntervalMs: vendorInviteConfig.pollIntervalMs,
      watchingSince: vendorInviteRuntime.watchingSince,
      lastPollAt: vendorInviteRuntime.lastPollAt,
      lastPollDurationMs: vendorInviteRuntime.lastPollDurationMs,
      lastConnectedAt: vendorInviteRuntime.lastConnectedAt,
      lastError: vendorInviteLastError,
      recentErrors: vendorInviteRuntime.recentErrors,
      isPolling: vendorInviteRuntime.isPolling,
      labels: {
        processed: vendorInviteConfig.labelProcessed,
        error: vendorInviteConfig.labelError,
      },
    },
  };
}

// Mutable holder, like viewModule in db/view.js, so the interval callback and
// pollOnce resolve their collaborators at call time and stay substitutable.
const emailGateway = {
  runtime,
  vendorRuntime,
  vendorInviteRuntime,
  INGESTION_OUTCOME,
  resolveConfig,
  resolveVendorConfig,
  resolveVendorInviteConfig,
  resolveVendorConfigs,
  isConfigured,
  describeConfigurationFault,
  resolveConnectionState,
  resolveSenderAuthorisation,
  resolveBuyerRegisteredLocation,
  processLineItemsAndGroups,
  extractRfqReferenceFromEmail,
  resolveVendorFromEmail,
  processVendorQuoteMessage,
  processMessage,
  isBounceOrAutoReplyMessage,
  isSystemOrAutomatedSender,
  isOwnNoticeSubject,
  shouldSendAutoReply,
  sendAutoReply,
  extractHeaderMessageId,
  checkRfqCredits,
  resolveBuyerSourcingMode,
  storeEmailAttachments,
  queueFailedEmailGatewayDelivery,
  queueAcknowledgement,
  retryPendingAcknowledgements,
  RetryableIngestionError,
  AUTO_REPLY_KIND,
  EMAIL_GATEWAY_MAX_ATTEMPTS,
  POLL_WORK_BUDGET_MS,
  EMAIL_GATEWAY_LEDGER_UNAVAILABLE,
  resetAutoReplyMemory: () => {
    recentAutoReplies.clear();
    emailGatewayQueries.clearMemoryPendingAcknowledgements();
  },
  /** Forget which mailbox cooldowns were already reported, so the next skip warns again. */
  resetPollCooldownWarnings: () => {
    warnedPollCooldowns.clear();
  warnedPollNotConfigured.clear();
  },
  pollOnce,
  pollViaGmailApi,
  pollVendorOnce,
  pollVendorViaGmailApi,
  pollVendorInviteOnce,
  pollVendorInviteViaGmailApi,
  pollBothInboxesOnce,
  isInviteOnlyMailboxMessage,
  processVendorInviteReply,
  startPolling,
  startBuyerPolling,
  startVendorPolling,
  stopPolling,
  getStatus,
  getOrCreateBuyerAccount,
  isStrictBuyerRfqMailbox,
  isTrustedForwarderAddress,
  hasTrustedForwarderBuyerContext,
  normalizeRecipientList,
  resolveRegisteredBuyerAccount,
  resolveMultiBuyerAttribution,
  getOrCreateLabelId,
  clearLabelCache,
  recordRecentError,
  extractNormalizedCcEmails,
  buildCcReplyRecipients,
  resolveVendorAttribution,
  detectEmailNotificationMode,
  normalizeCompanyName,
  stripCompanyLegalSuffixes,
  extractExplicitVendorDetails,
  resolveVendorByCompanyName,
  escalateEmailFailureToCm,
  processCompanyNameOnlyQuoteMessage,
  isManualInternalProxyCandidate,
  resolveProxyTargetVendorFromRemarks,
  pickOptionalCommercialFields,
};

function detectEmailNotificationMode(message, sourcingMode) {
  const mode = String(sourcingMode || '').trim().toLowerCase();
  if (mode === 'mode_0' || mode === 'v0' || mode === 'version_0') return 'normal';
  const subject = String(message?.subject || '');
  const rawBody = String(message?.bodyText || message?.text || '');
  const htmlText = !rawBody && message?.html
    ? String(message.html).replace(/<[^>]+>/g, ' ')
    : '';
  const combined = `${subject}\n${rawBody || htmlText}`;
  if (
    /\bexpress\s+mode\b/i.test(combined)
    || /\bfast\s+mode\b/i.test(combined)
    || /\bnotification\s*mode\s*[:=-]\s*(?:express|fast)\b/i.test(combined)
    || /\bmode\s*[:=-]\s*express\b/i.test(combined)
  ) {
    return 'fast';
  }
  return 'normal';
}

module.exports = emailGateway;
