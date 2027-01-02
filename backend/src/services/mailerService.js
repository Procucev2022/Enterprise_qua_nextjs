const nodemailer = require('nodemailer');
const dns = require('dns');
const crypto = require('crypto');
const mailTransport = require('./mailTransport');
const { logger } = require('./loggerService');
const {
  UNAUTHORIZED_BUYER_NOTIFICATION,
  RFQ_ACKNOWLEDGEMENT_NOTIFICATION,
  RFQ_NOT_CREATED_NOTIFICATION,
  RFQ_MINOR_SHORTFALL_ALERT,
  VENDOR_CREDITS_EXHAUSTED_NOTIFICATION,
  VENDOR_INVITE_PORTAL_REDIRECT_NOTIFICATION,
  VENDOR_CM_ONBOARDING_NOTIFICATION,
  VENDOR_MAILBOX_CHANNELS,
  ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
  VENDOR_INVITE_ORIGINS,
  VENDOR_FREE_CREDITS_LIMIT,
  RFQ_MODES,
  normalizeSourcingMode,
  EMAIL_REGEX,
  isRfqConcluded,
  resolveRfqBiddingWindowEndMs,
  formatMessage,
  getConfiguredNotificationsMailbox,
  getCurrencyHeaderTag,
  getCurrencySymbol,
  formatCurrencyValue,
  normalizeCurrencyCode,
  MODE3_DOUBLE_BLIND_COPY,
} = require('../config/constants');
const { buildComparisonExcelAttachments } = require('./bidComparisonExcelService');
const {
  buildEmail1_RfqCreatedAccountAutoCreated,
  buildEmail2_RfqCreated,
  buildEmail3_NewRfqIntimation,
  buildEmail4_NewRfqToQuote,
  buildEmail5_QuotationsReadyToCompare,
  buildEmail6_ActivateYourAccount,
  buildEmail7_RfqNeedsMoreInformation,
  buildEmail8_NoQuotesYet,
  buildEmail9_QuoteDeadlineReminder,
  buildEmail10_LowOrZeroCredits,
  buildEmail11_QuoteSubmitted,
  buildEmail12_RfqRevisedBuyerQuestion,
  buildEmail13_CompleteYourProfile,
  buildVendorInvitePortalRedirectTemplate,
  buildCmVendorOnboardingTemplate,
  renderTransactionalEmail,
} = require('./transactionalEmailTemplates');

// Force Node.js DNS resolver to prefer IPv4 over IPv6.
// Cloud environments like Render lack IPv6 egress routing; without this,
// smtp.gmail.com resolves to IPv6 (e.g. 2607:f8b0:...) causing errno -101 ESOCKET.
if (typeof dns.setDefaultResultOrder === 'function') {
  dns.setDefaultResultOrder('ipv4first');
}

/**
 * Reads an environment variable or secret, checking both process.env and
 * Cloudflare Worker globalThis.__CF_ENV__.
 */
function getEnv(key) {
  if (process.env && process.env[key] !== undefined && process.env[key] !== '') {
    return process.env[key];
  }
  if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[key] !== undefined && globalThis.__CF_ENV__[key] !== '') {
    return globalThis.__CF_ENV__[key];
  }
  return undefined;
}

let transporter;
let vendorTransporter;

/**
 * Lazily builds a Gmail / SMTP transporter from SMTP_USER/SMTP_PASSWORD.
 * Returns undefined if either is unset, so callers can no-op gracefully
 * instead of throwing when SMTP isn't configured.
 */
function getTransporter() {
  if (transporter) return transporter;

  const user = process.env.SMTP_USER;
  const rawPass = process.env.SMTP_PASSWORD;
  if (!user || !rawPass) return undefined;

  const pass = rawPass.replace(/\s+/g, '');
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const isGmail =
    (process.env.SMTP_SERVICE && process.env.SMTP_SERVICE.toLowerCase() === 'gmail') ||
    host.toLowerCase().includes('gmail');

  // On cloud platforms (Render, AWS, etc.), port 587 (STARTTLS) is often blocked
  // or experiences handshake timeouts. Default to port 465 (direct SSL) for Gmail.
  let port;
  let secure;

  if (process.env.SMTP_PORT) {
    port = Number(process.env.SMTP_PORT);
    secure = process.env.SMTP_SECURE !== undefined ? process.env.SMTP_SECURE === 'true' : port === 465;
  } else if (process.env.SMTP_SECURE !== undefined) {
    secure = process.env.SMTP_SECURE === 'true';
    port = secure ? 465 : 587;
  } else if (isGmail) {
    port = 465;
    secure = true;
  } else {
    port = 587;
    secure = false;
  }

  const transportConfig = {
    host,
    port,
    secure,
    family: 4, // CRITICAL: Force IPv4 socket to prevent IPv6 errno -101 ESOCKET on Render/AWS/Docker
    auth: { user, pass },
    tls: {
      rejectUnauthorized: String(process.env.SMTP_TLS_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false',
    },
    connectionTimeout: 25000,
    greetingTimeout: 25000,
    socketTimeout: 30000,
  };

  transporter = nodemailer.createTransport(transportConfig);
  return transporter;
}

// Shown when an optional descriptive field is missing. Stays here until it moves to backend/src/config/constants.js.
const MAILER_NOT_SPECIFIED = 'Not specified';
// Shown for a rating or score that was never computed, for example a vendor with no previous rating.
const MAILER_NOT_EVALUATED = 'Not evaluated';

/**
 * Required counts are never defaulted. Throws when the caller does not supply a whole number of 0 or more.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {string} context Short description of the email, used in the error text
 * @returns {number}
 */
function requireMailCount(value, fieldName, context) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${context} requires ${fieldName} as a whole number of 0 or more. Count the matching records before sending.`);
  }
  return value;
}

/**
 * Required identifiers are never defaulted. Throws when the value is missing or blank.
 * @param {unknown} value
 * @param {string} fieldName
 * @param {string} context
 * @returns {string}
 */
function requireMailText(value, fieldName, context) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  if (!text) {
    throw new Error(`${context} requires ${fieldName} before sending.`);
  }
  return text;
}

/**
 * Quantity and unit for item tables. A missing quantity shows "Not specified"; it is never 1.
 * @param {{ quantity?: unknown, unit?: unknown, uom?: unknown }} item
 * @returns {string}
 */
function itemQuantityText(item) {
  const quantity = item.quantity != null && item.quantity !== '' ? String(item.quantity) : MAILER_NOT_SPECIFIED;
  const unit = item.unit || item.uom;
  return unit ? `${quantity} ${unit}` : quantity;
}

/**
 * Formats a rating or score for display. A null or missing value (never rated) shows "Not evaluated".
 * @param {unknown} value
 * @param {string} [suffix] Text appended after a real number, e.g. ' / 5.0'
 * @returns {string}
 */
function formatRatingValue(value, suffix = '') {
  return typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)}${suffix}` : MAILER_NOT_EVALUATED;
}

function fromAddress() {
  // No default sender. A personal mailbox must never be used when SMTP_FROM / SMTP_USER are unset.
  const user = getEnv('SMTP_FROM') || getEnv('SMTP_USER') || '';
  if (!user) return '';
  if (user.includes('<') && user.includes('>')) {
    return user;
  }
  return `"Procucev Enterprise" <${user}>`;
}

function notificationsAddress() {
  return getConfiguredNotificationsMailbox({
    NOTIFICATIONS_EMAIL_ADDRESS: getEnv('NOTIFICATIONS_EMAIL_ADDRESS'),
    NOTIFICATIONS_GMAIL_SENDER_EMAIL: getEnv('NOTIFICATIONS_GMAIL_SENDER_EMAIL'),
    OTP_GMAIL_SENDER_EMAIL: getEnv('OTP_GMAIL_SENDER_EMAIL'),
  });
}

function notificationsFromAddress() {
  const user = notificationsAddress();
  if (!user) return fromAddress();
  if (user.includes('<') && user.includes('>')) {
    return user;
  }
  return `"Procucev Enterprise" <${user}>`;
}

/**
 * Resolves the public frontend URL across all deployment environments
 * (Cloudflare Workers, Vercel, Node, Docker). Configurable via
 * PUBLIC_FRONTEND_URL, APP_PUBLIC_URL, FRONTEND_URL, or globalThis.__CF_ENV__.
 */
function getPublicFrontendUrl() {
  const envVal =
    getEnv('PUBLIC_FRONTEND_URL') ||
    getEnv('APP_PUBLIC_URL') ||
    getEnv('FRONTEND_URL');
  if (envVal && typeof envVal === 'string' && envVal.trim()) {
    return envVal.trim().replace(/\/+$/, '');
  }
  if (getEnv('NODE_ENV') === 'production') {
    return 'https://equa.procucev.com';
  }
  return 'http://localhost:3000';
}

/**
 * Returns the hosted Procucev logo URL.
 * Email clients cannot fetch images from localhost/127.0.0.1, so in local
 * dev or test environments, it falls back to the public Cloudflare Workers asset.
 */
function getLogoUrl() {
  const base = getPublicFrontendUrl();
  if (!base || base.includes('localhost') || base.includes('127.0.0.1')) {
    return 'https://procucev-enterprise-frontend.procucev-enterprise.workers.dev/procucev-logo.png';
  }
  return `${base}/procucev-logo.png`;
}

/**
 * Lazily builds a Gmail / SMTP transporter for vendor notifications and invites
 * from VENDOR_DIRECT_RFQ_EMAIL_ADDRESS/VENDOR_SMTP_PASSWORD.
 * Vendor communications NEVER fall back to buyer SMTP.
 */
function getVendorTransporter() {
  if (vendorTransporter) return vendorTransporter;

  const user = getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS');
  const rawPass = getEnv('VENDOR_SMTP_PASSWORD');
  if (!user || !rawPass) return undefined;

  const pass = rawPass.replace(/\s+/g, '');
  const host = getEnv('VENDOR_SMTP_HOST') || 'smtp.gmail.com';
  const isGmail =
    (getEnv('VENDOR_SMTP_SERVICE') && getEnv('VENDOR_SMTP_SERVICE').toLowerCase() === 'gmail') ||
    host.toLowerCase().includes('gmail');

  let port;
  let secure;

  if (getEnv('VENDOR_SMTP_PORT')) {
    port = Number(getEnv('VENDOR_SMTP_PORT'));
    secure = getEnv('VENDOR_SMTP_SECURE') !== undefined ? getEnv('VENDOR_SMTP_SECURE') === 'true' : port === 465;
  } else if (getEnv('VENDOR_SMTP_SECURE') !== undefined) {
    secure = getEnv('VENDOR_SMTP_SECURE') === 'true';
    port = secure ? 465 : 587;
  } else if (isGmail) {
    port = 465;
    secure = true;
  } else {
    port = 587;
    secure = false;
  }

  const transportConfig = {
    host,
    port,
    secure,
    family: 4,
    auth: { user, pass },
    tls: {
      rejectUnauthorized: String(process.env.SMTP_TLS_REJECT_UNAUTHORIZED || 'true').toLowerCase() !== 'false',
    },
    connectionTimeout: 25000,
    greetingTimeout: 25000,
    socketTimeout: 30000,
  };

  vendorTransporter = nodemailer.createTransport(transportConfig);
  return vendorTransporter;
}

const VENDOR_ROLE_PLACEHOLDER_DEFAULT = 'A buyer on Procucev';

function formatVendorSenderAddress(user) {
  if (!user) return '';
  const trimmed = String(user).trim();
  if (!trimmed) return '';
  if (trimmed.includes('<') && trimmed.includes('>')) {
    return trimmed;
  }
  return `"Procucev Enterprise" <${trimmed}>`;
}

function bareVendorAddress(value) {
  return mailTransport.bareAddress(value).toLowerCase();
}

function isCmCreatedVendor(vendor, context = {}) {
  const ctx = context || {};
  const v = vendor || ctx.vendor || null;
  if (ctx.isCmCreated === true || ctx.createdByCategoryManager === true) return true;
  if (v && (v.isCmCreated === true || v.createdByCategoryManager === true)) return true;
  if (String(ctx.createdByRole || '').toLowerCase() === 'category_manager') return true;
  if (v && String(v.createdByRole || '').toLowerCase() === 'category_manager') return true;
  if (ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_CREATED) return true;
  return false;
}

function isCmAssignedVendor(vendor, context = {}, rfq = {}) {
  const ctx = context || {};
  const v = vendor || ctx.vendor || null;
  if (ctx.isCmAssigned === true || ctx.assignedByCm === true) return true;
  if (v && (v.isCmAssigned === true || v.assignedByCm === true)) return true;
  if (ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_ASSIGNED) return true;
  const actorRole = String(ctx.assignedByRole || ctx.invitedByRole || ctx.actorRole || '').toLowerCase();
  if (actorRole === 'category_manager' || actorRole === 'admin') return true;
  const assignedList = Array.isArray(rfq?.assignedVendors) ? rfq.assignedVendors : [];
  if (assignedList.length > 0 && v) {
    const vid = v.id ? String(v.id) : null;
    const vemail = String(v.email || v.corporateEmail || '').trim().toLowerCase();
    const entry = assignedList.find((item) =>
      item && (
        (vid && (String(item.id || '') === vid || String(item.vendorId || '') === vid)) ||
        (vemail && String(item.email || item.corporateEmail || '').trim().toLowerCase() === vemail)
      )
    );
    if (entry && (
      entry.isCmAssigned === true ||
      entry.isCmCreated === true ||
      entry.inviteChannel === VENDOR_MAILBOX_CHANNELS.DIRECT ||
      entry.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_ASSIGNED ||
      entry.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_CREATED
    )) {
      return true;
    }
  }
  return false;
}

function inferVendorChannelFromAddress(address) {
  const clean = bareVendorAddress(address);
  if (!clean) return null;
  const inviteAddr = bareVendorAddress(getEnv('VENDOR_INVITE_EMAIL_ADDRESS'));
  const directAddr = bareVendorAddress(getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS'));
  if (inviteAddr && clean === inviteAddr && clean !== directAddr) {
    return VENDOR_MAILBOX_CHANNELS.INVITE;
  }
  if (directAddr && clean === directAddr) {
    return VENDOR_MAILBOX_CHANNELS.DIRECT;
  }
  return null;
}

function hasDualVendorMailboxesConfigured() {
  return Boolean(
    getEnv('VENDOR_INVITE_EMAIL_ADDRESS') ||
    getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS')
  );
}

/**
 * Determine the outbound vendor mailbox channel, invite origin, and reply-to-quote eligibility
 * from vendor source and assignment context.
 */
function resolveVendorInviteRouting(vendorOrOptions, context = {}, rfq = null) {
  let vendor = vendorOrOptions;
  let ctx = context || {};
  if (
    vendorOrOptions &&
    typeof vendorOrOptions === 'object' &&
    !vendorOrOptions.email &&
    !vendorOrOptions.id &&
    Object.keys(ctx).length === 0
  ) {
    ctx = vendorOrOptions;
    vendor = ctx.vendor || null;
  }
  if (typeof vendorOrOptions === 'string') {
    const ch = vendorOrOptions === VENDOR_MAILBOX_CHANNELS.INVITE
      ? VENDOR_MAILBOX_CHANNELS.INVITE
      : VENDOR_MAILBOX_CHANNELS.DIRECT;
    return {
      channel: ch,
      origin: ch === VENDOR_MAILBOX_CHANNELS.INVITE ? VENDOR_INVITE_ORIGINS.AUTO_MATCHED_NETWORK : VENDOR_INVITE_ORIGINS.CM_ASSIGNED,
      replyToQuoteAllowed: ch !== VENDOR_MAILBOX_CHANNELS.INVITE,
      from: vendorFromAddress({ channel: ch }),
      replyTo: vendorGatewayAddress({ channel: ch }),
    };
  }

  const effectiveRfq = rfq || ctx.rfq || null;
  const effectiveVendor = ctx.vendor || vendor || null;
  const explicitChannel = ctx.mailboxChannel || ctx.inviteChannel || ctx.channel;
  const senderInferred = inferVendorChannelFromAddress(ctx.senderMailbox || ctx.from);

  let channel = null;
  let origin = ctx.inviteOrigin || null;

  if (explicitChannel === VENDOR_MAILBOX_CHANNELS.DIRECT) {
    channel = VENDOR_MAILBOX_CHANNELS.DIRECT;
  } else if (explicitChannel === VENDOR_MAILBOX_CHANNELS.INVITE) {
    channel = VENDOR_MAILBOX_CHANNELS.INVITE;
  } else if (senderInferred) {
    channel = senderInferred;
  } else if (typeof ctx.replyToQuoteAllowed === 'boolean') {
    channel = ctx.replyToQuoteAllowed ? VENDOR_MAILBOX_CHANNELS.DIRECT : VENDOR_MAILBOX_CHANNELS.INVITE;
  } else if (
    ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.BUYER_UPLOADED ||
    ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_ASSIGNED ||
    ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.CM_CREATED
  ) {
    channel = VENDOR_MAILBOX_CHANNELS.DIRECT;
  } else if (ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.AUTO_MATCHED_NETWORK) {
    channel = VENDOR_MAILBOX_CHANNELS.INVITE;
  } else if (isCmCreatedVendor(effectiveVendor, ctx)) {
    channel = VENDOR_MAILBOX_CHANNELS.DIRECT;
    origin = origin || VENDOR_INVITE_ORIGINS.CM_CREATED;
  } else if (isCmAssignedVendor(effectiveVendor, ctx, effectiveRfq)) {
    channel = VENDOR_MAILBOX_CHANNELS.DIRECT;
    origin = origin || VENDOR_INVITE_ORIGINS.CM_ASSIGNED;
  } else if (isBuyerUploadedVendor(effectiveVendor, ctx, effectiveRfq)) {
    channel = VENDOR_MAILBOX_CHANNELS.DIRECT;
    origin = origin || VENDOR_INVITE_ORIGINS.BUYER_UPLOADED;
  } else {
    channel = VENDOR_MAILBOX_CHANNELS.INVITE;
    origin = origin || VENDOR_INVITE_ORIGINS.AUTO_MATCHED_NETWORK;
  }

  if (!origin) {
    if (channel === VENDOR_MAILBOX_CHANNELS.INVITE) {
      origin = VENDOR_INVITE_ORIGINS.AUTO_MATCHED_NETWORK;
    } else if (isCmCreatedVendor(effectiveVendor, ctx)) {
      origin = VENDOR_INVITE_ORIGINS.CM_CREATED;
    } else if (isCmAssignedVendor(effectiveVendor, ctx, effectiveRfq)) {
      origin = VENDOR_INVITE_ORIGINS.CM_ASSIGNED;
    } else {
      origin = VENDOR_INVITE_ORIGINS.BUYER_UPLOADED;
    }
  }

  // Preserve legacy reply-to-quote copy when dual-mailbox env vars are unset and no
  // invite-only signal was requested explicitly.
  const dualConfigured = hasDualVendorMailboxesConfigured();
  const explicitInviteOnly =
    explicitChannel === VENDOR_MAILBOX_CHANNELS.INVITE ||
    ctx.replyToQuoteAllowed === false ||
    ctx.inviteOrigin === VENDOR_INVITE_ORIGINS.AUTO_MATCHED_NETWORK ||
    Boolean(effectiveVendor && effectiveVendor.inviteChannel === VENDOR_MAILBOX_CHANNELS.INVITE) ||
    Boolean(effectiveVendor && effectiveVendor.replyToQuoteAllowed === false);
  const replyToQuoteAllowed =
    channel === VENDOR_MAILBOX_CHANNELS.DIRECT
      ? true
      : (dualConfigured || explicitInviteOnly ? false : true);

  return {
    channel,
    origin,
    replyToQuoteAllowed,
    from: vendorFromAddress({ channel }),
    replyTo: vendorGatewayAddress({ channel }),
  };
}

function normalizeVendorAddressOption(options) {
  if (!options) return null;
  if (typeof options === 'string') {
    return options === VENDOR_MAILBOX_CHANNELS.INVITE
      ? VENDOR_MAILBOX_CHANNELS.INVITE
      : (options === VENDOR_MAILBOX_CHANNELS.DIRECT ? VENDOR_MAILBOX_CHANNELS.DIRECT : inferVendorChannelFromAddress(options));
  }
  if (typeof options === 'object') {
    const ch = options.channel || options.mailboxChannel || options.inviteChannel;
    if (ch === VENDOR_MAILBOX_CHANNELS.INVITE || ch === VENDOR_MAILBOX_CHANNELS.DIRECT) return ch;
    const fromInferred = inferVendorChannelFromAddress(options.from || options.senderMailbox);
    if (fromInferred) return fromInferred;
    if (typeof options.replyToQuoteAllowed === 'boolean') {
      return options.replyToQuoteAllowed ? VENDOR_MAILBOX_CHANNELS.DIRECT : VENDOR_MAILBOX_CHANNELS.INVITE;
    }
    if (options.vendor || options.isBuyerUploaded !== undefined || options.isCmAssigned !== undefined || options.isCmCreated !== undefined || options.rfq) {
      return resolveVendorInviteRouting(options.vendor || null, options, options.rfq || null).channel;
    }
  }
  return null;
}

function vendorFromAddress(options) {
  // No default sender: a personal mailbox must never be used when the vendor sender is unset.
  const channel = normalizeVendorAddressOption(options);
  let user = '';
  if (channel === VENDOR_MAILBOX_CHANNELS.INVITE) {
    user = getEnv('VENDOR_INVITE_EMAIL_ADDRESS') || '';
  } else if (channel === VENDOR_MAILBOX_CHANNELS.DIRECT) {
    user = getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') || '';
  } else {
    user =
      getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') ||
      getEnv('VENDOR_INVITE_EMAIL_ADDRESS') ||
      '';
  }
  return formatVendorSenderAddress(user);
}

function vendorGatewayAddress(options) {
  const channel = normalizeVendorAddressOption(options);
  if (channel === VENDOR_MAILBOX_CHANNELS.INVITE) {
    return getEnv('VENDOR_INVITE_EMAIL_ADDRESS') || '';
  }
  if (channel === VENDOR_MAILBOX_CHANNELS.DIRECT) {
    return getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') || '';
  }
  return (
    getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') ||
    getEnv('VENDOR_INVITE_EMAIL_ADDRESS') ||
    ''
  );
}

/**
 * Send one message on the vendor channel: the channel's mailbox (Gmail API, then
 * vendor SMTP off Workers), then shared/pooled/HTTP providers. Reply-To is kept
 * aligned with the selected vendor mailbox so replies return to the right inbox.
 */
async function deliverVendor(message, label, options = {}) {
  const inferredChannel =
    options.vendorChannel ||
    normalizeVendorAddressOption({ from: message?.from || message?.replyTo });
  return routeDelivery(message, label, {
    ...options,
    channel: DELIVERY_CHANNEL.VENDOR,
    ...(inferredChannel ? { vendorChannel: inferredChannel } : {}),
  });
}

// ── Autonomous email-gateway: buyer requisition inbound notification ─────────

function buildRequisitionEmail(to, rfq = {}, fromEmail = '') {
  const safeRfq = rfq || {};
  const lineItems = Array.isArray(safeRfq.extractedEntities)
    ? safeRfq.extractedEntities
    : Array.isArray(safeRfq.items)
      ? safeRfq.items
      : [];
  const lineItemsHtml = lineItems.length > 0
    ? lineItems.map((item, index) => `
        <tr style="border-bottom: 1px solid #e2e8f0;">
          <td style="padding: 10px; font-weight: bold;">${index + 1}. ${item.itemName || item.name || MAILER_NOT_SPECIFIED}</td>
          <td style="padding: 10px; text-align: center;">${item.quantity != null && item.quantity !== '' ? item.quantity : MAILER_NOT_SPECIFIED}${item.unit || item.uom ? ` ${item.unit || item.uom}` : ''}</td>
          <td style="padding: 10px; font-size: 12px; color: #475569;">${item.technicalSpecs || item.specs || item.description || '-'}</td>
        </tr>
      `).join('')
    : `<tr><td colspan="3" style="padding: 10px; color: #64748b;">No specific line items itemized.</td></tr>`;

  const frontendUrl = getPublicFrontendUrl();
  const logoUrl = getLogoUrl();
  const reviewUrl = `${frontendUrl}/buyer/rfq-summary`;

  return {
    from: fromAddress(),
    // No recipient fallback: when none is configured, deliver() reports the message as skipped.
    to: to || process.env.ENTERPRISE_INQUIRY_NOTIFICATION_EMAIL || process.env.ADMIN_NOTIFICATION_EMAIL || null,
    replyTo: fromEmail || safeRfq.sourceEmail || undefined,
    subject: `[Procucev Requisition] ${safeRfq.title || MAILER_NOT_SPECIFIED} (${safeRfq.rfqNumber || MAILER_NOT_SPECIFIED})`,
    html: `
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="email-wrapper" style="width: 100%; min-width: 100%; margin: 0; padding: 0; background-color: #ffffff; border-collapse: collapse;">
        <tr>
          <td align="left" class="email-wrapper-cell" style="padding: 16px 20px; background-color: #ffffff;">
            <!--[if (gte mso 9)|(IE)]>
            <table align="left" border="0" cellspacing="0" cellpadding="0" width="100%" style="width:100%;">
            <tr>
            <td align="left" valign="top" width="100%" style="width:100%;">
            <![endif]-->
            <div class="email-container" style="font-family: Arial, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif; width: 100%; max-width: 100%; margin: 0; color: #1e293b; line-height: 1.6; box-sizing: border-box; text-align: left;">
              <div class="email-header" style="background: #0f172a; padding: 22px 24px; border-radius: 8px 8px 0 0; color: white; box-sizing: border-box; width: 100%;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="email-wrapper" style="width: 100%; min-width: 100%; margin: 0; padding: 0; background-color: #f8fafc; border-collapse: collapse;">
        <tr>
          <td align="center" class="email-wrapper-cell" style="padding: 20px 10px;">
            <!--[if (gte mso 9)|(IE)]>
            <table align="center" border="0" cellspacing="0" cellpadding="0" width="750" style="width:750px;">
            <tr>
            <td align="center" valign="top" width="750" style="width:750px;">
            <![endif]-->
            <div class="email-container" style="font-family: Arial, sans-serif; max-width: 750px; width: 100%; margin: 0 auto; color: #1e293b; line-height: 1.6; box-sizing: border-box; text-align: left;">
              <div class="email-header" style="background: #0f172a; padding: 22px 24px; border-radius: 8px 8px 0 0; color: white; box-sizing: border-box;">
                <div style="margin-bottom: 12px;">
                  <a href="${frontendUrl}" target="_blank" style="text-decoration: none; display: inline-block;">
                    <img src="${logoUrl}" alt="Procucev Enterprise" height="36" style="height: 36px; max-height: 40px; width: auto; display: block; border: 0; background: #ffffff; padding: 4px 8px; border-radius: 4px;" />
                  </a>
                </div>
                <h2 style="margin: 0; font-size: 18px; letter-spacing: 0.5px;">PROCUCEV ENTERPRISE</h2>
                <p style="margin: 4px 0 0 0; opacity: 0.8; font-size: 13px;">Autonomous Requisition Ingestion Notification</p>
              </div>
              <div class="email-content" style="padding: 24px; border: 1px solid #e2e8f0; border-top: none; background: #ffffff; border-radius: 0 0 8px 8px; box-sizing: border-box; word-break: break-word;">
                <div style="background: #f8fafc; padding: 14px; border-radius: 6px; margin-bottom: 18px; border-left: 4px solid #0284c7; box-sizing: border-box;">
                  <p style="margin: 0; font-size: 13px;"><strong>From (Buyer / Plant Engineer):</strong> ${fromEmail || rfq.sourceEmail || MAILER_NOT_SPECIFIED}</p>
                  <p style="margin: 4px 0 0 0; font-size: 13px;"><strong>RFQ Number:</strong> <span style="font-family: monospace; color: #0284c7; font-weight: bold;">${rfq.rfqNumber}</span></p>
                  <p style="margin: 4px 0 0 0; font-size: 13px;"><strong>Category:</strong> ${rfq.category || MAILER_NOT_SPECIFIED}</p>
                  <p style="margin: 4px 0 0 0; font-size: 13px;"><strong>Target Delivery Date:</strong> ${rfq.targetDeliveryDate || MAILER_NOT_SPECIFIED}</p>
                </div>

                <h3 style="font-size: 14px; margin: 0 0 10px 0; color: #0f172a; text-transform: uppercase; letter-spacing: 0.5px;">Extracted Line Items</h3>
                <div style="overflow-x: auto; width: 100%; margin-bottom: 20px;">
                  <table style="width: 100%; border-collapse: collapse; font-size: 13px; word-break: break-word;">
                    <thead>
                      <tr style="background: #f1f5f9; text-align: left; font-size: 11px; text-transform: uppercase; color: #64748b;">
                        <th style="padding: 8px 10px;">Item Description</th>
                        <th style="padding: 8px 10px; text-align: center;">Qty</th>
                        <th style="padding: 8px 10px;">Technical Specs</th>
                      </tr>
                    </thead>
                    <tbody>
                      ${lineItemsHtml}
                    </tbody>
                  </table>
                </div>

                <div style="padding: 12px; background: #eff6ff; border-radius: 6px; font-size: 12px; color: #1e40af; box-sizing: border-box;">
                  ⚡ <strong>Status: Quotes Pending.</strong> Matching vendors have been notified.
                </div>

                <div style="text-align: center; margin: 20px 0 8px 0;">
                  <a href="${reviewUrl}" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 13px; max-width: 100%; box-sizing: border-box;">Review Requisition in Buyer Portal</a>
                </div>
              </div>
            </div>
            <!--[if (gte mso 9)|(IE)]>
            </td>
            </tr>
            </table>
            <![endif]-->
          </td>
        </tr>
      </table>
    `,
  };
}

// ── Outbound delivery routing ────────────────────────────────────────────────
//
// Every send walks an ordered chain of providers and stops at the first that
// accepts the message:
//
//   1. Gmail API identities (OAuth refresh tokens) — the channel's own mailbox
//      first, then the shared buyer mailbox, then any GMAIL_POOL_* mailboxes.
//      OTP mail (critical) additionally may use every other configured mailbox,
//      so a sign-in code is never blocked by one mailbox's daily limit.
//   2. HTTP providers (Resend, SendGrid, Brevo, MailChannels) — whichever have
//      an API key set. Plain HTTPS, so they work on Cloudflare Workers.
//   3. Raw SMTP (nodemailer) — only off Workers, where TCP sockets are usable.
//
// A provider that reports a rate limit or a rejected credential is put on a
// cooldown (see mailTransport) and skipped until it can work again, so one
// exhausted mailbox no longer adds a guaranteed failure to every send.
//
// Confirmed live before this existed: a gateway notification loop exhausted
// the buyer mailbox's Gmail sending limit, and because the only fallbacks were
// SMTP (cannot run on Workers) and keyless MailChannels (401), every OTP email
// failed while the API still reported "OTP sent".

const DELIVERY_CHANNEL = {
  BUYER: 'buyer',
  VENDOR: 'vendor',
  QUOTE_ALERT: 'quoteAlert',
  NOTIFICATIONS: ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
};

// RFC 3834: marks a notice as an automatic reply, so auto-responders (and our
// own gateway, if the notice is forwarded back into a watched inbox) never
// answer it. X-Auto-Response-Suppress is Exchange/Outlook's equivalent.
const AUTO_REPLY_HEADERS = {
  'Auto-Submitted': 'auto-replied',
  'X-Auto-Response-Suppress': 'All',
};

function asAutoReply(message) {
  return { ...message, headers: { ...AUTO_REPLY_HEADERS, ...(message.headers || {}) } };
}

function tokenFingerprint(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 12);
}

/**
 * Every Gmail identity the deployment has a refresh token for. They all share
 * the one OAuth app (GMAIL_CLIENT_ID/SECRET); each token is its own mailbox
 * with its own sending quota.
 */
function resolveGmailClientPair(identityId = null) {
  const baseClientId = getEnv('GMAIL_CLIENT_ID');
  const baseClientSecret = getEnv('GMAIL_CLIENT_SECRET');
  const pairFrom = (idVar, secretVar) => {
    const dedicatedId = getEnv(idVar);
    const dedicatedSecret = getEnv(secretVar);
    return dedicatedId && dedicatedSecret ? { clientId: dedicatedId, clientSecret: dedicatedSecret } : null;
  };
  if (identityId === 'vendorInvite') {
    return (
      pairFrom('VENDOR_INVITE_GMAIL_CLIENT_ID', 'VENDOR_INVITE_GMAIL_CLIENT_SECRET') ||
      pairFrom('VENDOR_GMAIL_CLIENT_ID', 'VENDOR_GMAIL_CLIENT_SECRET') ||
      { clientId: baseClientId, clientSecret: baseClientSecret }
    );
  }
  if (identityId === 'vendorDirect' || identityId === 'vendor') {
    return (
      pairFrom('VENDOR_DIRECT_RFQ_GMAIL_CLIENT_ID', 'VENDOR_DIRECT_RFQ_GMAIL_CLIENT_SECRET') ||
      pairFrom('VENDOR_GMAIL_CLIENT_ID', 'VENDOR_GMAIL_CLIENT_SECRET') ||
      { clientId: baseClientId, clientSecret: baseClientSecret }
    );
  }
  if (identityId === 'notifications') {
    return (
      pairFrom('NOTIFICATIONS_GMAIL_CLIENT_ID', 'NOTIFICATIONS_GMAIL_CLIENT_SECRET') ||
      { clientId: baseClientId, clientSecret: baseClientSecret }
    );
  }
  return { clientId: baseClientId, clientSecret: baseClientSecret };
}

function getGmailClientId(identityId = null) {
  return resolveGmailClientPair(identityId).clientId;
}

function getGmailClientSecret(identityId = null) {
  return resolveGmailClientPair(identityId).clientSecret;
}

function gmailIdentities() {
  const baseClientId = getGmailClientId();
  const baseClientSecret = getGmailClientSecret();
  const identities = [
    { id: 'otp', refreshToken: getEnv('OTP_GMAIL_REFRESH_TOKEN'), sender: getEnv('OTP_GMAIL_SENDER_EMAIL') },
    {
      id: 'notifications',
      refreshToken: getEnv('NOTIFICATIONS_GMAIL_REFRESH_TOKEN') || getEnv('OTP_GMAIL_REFRESH_TOKEN'),
      sender: notificationsAddress(),
      clientId: getGmailClientId('notifications'),
      clientSecret: getGmailClientSecret('notifications'),
    },
    { id: 'buyer', refreshToken: getEnv('GMAIL_REFRESH_TOKEN'), sender: getEnv('GMAIL_SENDER_EMAIL') },
    {
      id: 'vendorDirect',
      refreshToken: getEnv('VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN'),
      sender: getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS'),
      clientId: getGmailClientId('vendorDirect'),
      clientSecret: getGmailClientSecret('vendorDirect'),
    },
    {
      id: 'vendorInvite',
      refreshToken: getEnv('VENDOR_INVITE_GMAIL_REFRESH_TOKEN'),
      sender: getEnv('VENDOR_INVITE_EMAIL_ADDRESS'),
      clientId: getGmailClientId('vendorInvite'),
      clientSecret: getGmailClientSecret('vendorInvite'),
    },
    { id: 'quoteAlert', refreshToken: getEnv('QUOTE_ALERT_GMAIL_REFRESH_TOKEN'), sender: getEnv('QUOTE_ALERT_GMAIL_SENDER_EMAIL') },
  ];
  const poolTokens = mailTransport.splitList(getEnv('GMAIL_POOL_REFRESH_TOKENS'));
  const poolSenders = mailTransport.splitList(getEnv('GMAIL_POOL_SENDER_EMAILS'));
  poolTokens.forEach((refreshToken, index) => {
    identities.push({ id: `pool${index + 1}`, refreshToken, sender: poolSenders[index] });
  });
  return identities.filter((identity) => {
    const cid = identity.clientId || baseClientId;
    const csec = identity.clientSecret || baseClientSecret;
    return Boolean(cid && csec && identity.refreshToken);
  });
}

function findGmailIdentity(id) {
  const normalizedId = id === 'vendor_invite' ? 'vendorInvite' : (id === 'vendor_direct' ? 'vendorDirect' : id);
  return gmailIdentities().find((identity) => identity.id === normalizedId);
}

const gmailOAuthClients = new Map();

// googleapis bundles every Google API, and loading it at module scope cost the
// Worker ~0.8s of startup CPU (over Cloudflare's startup limit). Required on
// first Gmail use instead; Node caches it after that.
function googleApi() {
  return require('googleapis').google;
}

/** One cached OAuth client per identity, rebuilt when its refresh token or app creds change. */
function oauthClientFor(identity) {
  if (!identity) return undefined;
  const cid = identity.clientId || getGmailClientId(identity.id);
  const csec = identity.clientSecret || getGmailClientSecret(identity.id);
  const cached = gmailOAuthClients.get(identity.id);
  if (cached && cached.refreshToken === identity.refreshToken && cached.clientId === cid && cached.clientSecret === csec) {
    return cached.client;
  }
  const client = new (googleApi().auth.OAuth2)(cid, csec);
  client.setCredentials({ refresh_token: identity.refreshToken });
  gmailOAuthClients.set(identity.id, { refreshToken: identity.refreshToken, clientId: cid, clientSecret: csec, client });
  return client;
}

function gmailProviderKey(identity) {
  return `gmail:${identity.id}:${tokenFingerprint(identity.refreshToken)}`;
}

function getGmailProviderKey(identityId = 'buyer') {
  const identity = findGmailIdentity(identityId);
  return identity ? gmailProviderKey(identity) : null;
}

/** True when the buyer/system Gmail identity (GMAIL_CLIENT_ID/SECRET/REFRESH_TOKEN) is set. */
function isGmailApiConfigured() {
  const hasClientId = Boolean(getGmailClientId());
  const hasClientSecret = Boolean(getGmailClientSecret());
  const hasRefreshToken = Boolean(getEnv('GMAIL_REFRESH_TOKEN'));
  return hasClientId && hasClientSecret && hasRefreshToken;
}

function getGmailOAuthClient() {
  return isGmailApiConfigured() ? oauthClientFor(findGmailIdentity('buyer')) : undefined;
}

function isVendorInviteGmailApiConfigured() {
  return (
    Boolean(getGmailClientId('vendorInvite')) &&
    Boolean(getGmailClientSecret('vendorInvite')) &&
    Boolean(getEnv('VENDOR_INVITE_GMAIL_REFRESH_TOKEN'))
  );
}

function getVendorInviteGmailOAuthClient() {
  return isVendorInviteGmailApiConfigured() ? oauthClientFor(findGmailIdentity('vendorInvite')) : undefined;
}

function isVendorGmailApiConfigured(channel = null) {
  if (channel === VENDOR_MAILBOX_CHANNELS.INVITE) {
    return isVendorInviteGmailApiConfigured();
  }
  return (
    Boolean(getGmailClientId('vendorDirect')) &&
    Boolean(getGmailClientSecret('vendorDirect')) &&
    Boolean(getEnv('VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN'))
  );
}

function getVendorGmailOAuthClient(channel = null) {
  if (channel === VENDOR_MAILBOX_CHANNELS.INVITE) {
    return getVendorInviteGmailOAuthClient();
  }
  const directIdentity = findGmailIdentity('vendorDirect');
  return directIdentity ? oauthClientFor(directIdentity) : undefined;
}

/**
 * True when the dedicated "quote received" alert mailbox is configured. Kept as
 * its own identity so that notification's volume never shares a quota with the
 * buyer inbound-polling mailbox or the vendor-outbound mailbox.
 */
function isQuoteAlertGmailApiConfigured() {
  return Boolean(getGmailClientId()) && Boolean(getGmailClientSecret()) && Boolean(getEnv('QUOTE_ALERT_GMAIL_REFRESH_TOKEN'));
}

/** Where replies to buyer mail should go when it is sent from a borrowed mailbox. */
function buyerReplyAddress() {
  return getEnv('GMAIL_SENDER_EMAIL') || fromAddress();
}

function gmailFromAddress(identity, message) {
  const msgFrom = message && message.from ? String(message.from).trim() : '';
  const msgFromBare = bareVendorAddress(msgFrom);
  const inviteBare = bareVendorAddress(getEnv('VENDOR_INVITE_EMAIL_ADDRESS'));
  const directBare = bareVendorAddress(getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS'));
  const isDualVendorSender = Boolean(
    msgFromBare && ((inviteBare && msgFromBare === inviteBare) || (directBare && msgFromBare === directBare))
  );
  if (identity.id === 'vendorInvite' || identity.id === 'vendorDirect') {
    if (identity.sender) return formatVendorSenderAddress(identity.sender);
    if (msgFrom) return msgFrom;
  }
  if (identity.id === 'vendor' && isDualVendorSender) {
    return msgFrom;
  }
  if (identity.sender) return `"Procucev Enterprise" <${identity.sender}>`;
  if (identity.id === 'vendor') return msgFrom || vendorFromAddress();
  return fromAddress();
}

async function sendViaGmailIdentity(identity, message) {
  const gmail = googleApi().gmail({ version: 'v1', auth: oauthClientFor(identity) });
  const raw = mailTransport.buildRawMimeMessage({
    from: gmailFromAddress(identity, message),
    to: message.to,
    cc: message.cc,
    bcc: message.bcc,
    subject: message.subject,
    html: message.html,
    text: message.text,
    replyTo: message.replyTo,
    messageId: message.messageId,
    inReplyTo: message.inReplyTo,
    references: message.references,
    headers: message.headers,
    attachments: message.attachments,
  });
  const res = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
  return { messageId: res.data.id };
}

/** The Gmail identities to try for a channel, in order. */
function gmailRouteFor(channel, critical, vendorChannel = null) {
  const order = [];
  if (critical) order.push('otp');
  if (channel === DELIVERY_CHANNEL.VENDOR) {
    if (vendorChannel === VENDOR_MAILBOX_CHANNELS.INVITE) {
      order.push('vendorInvite', 'vendor', 'buyer');
    } else if (vendorChannel === VENDOR_MAILBOX_CHANNELS.DIRECT) {
      order.push('vendorDirect', 'vendor', 'buyer');
    } else {
      order.push('vendorDirect', 'vendor', 'vendorInvite', 'buyer');
    }
  } else if (channel === DELIVERY_CHANNEL.QUOTE_ALERT) {
    order.push('quoteAlert', 'buyer');
  } else if (channel === DELIVERY_CHANNEL.NOTIFICATIONS) {
    order.push('notifications', 'otp', 'buyer');
  } else {
    order.push('buyer');
  }

  const identities = gmailIdentities();
  identities.filter((identity) => identity.id.startsWith('pool')).forEach((identity) => order.push(identity.id));
  // A sign-in code is worth sending from any company mailbox rather than not at all.
  if (critical) order.push('vendorDirect', 'vendor', 'vendorInvite', 'quoteAlert');

  const seen = new Set();
  return order
    .filter((id) => (seen.has(id) ? false : seen.add(id)))
    .map((id) => identities.find((identity) => identity.id === id))
    .filter(Boolean);
}

/** Ordered provider steps for one send. Each step: { key, label, run(message) }. */
function deliveryPlan(channel, critical, vendorChannel = null) {
  const steps = [];
  // SMTP transporters are only built when their step actually runs, so a send
  // that succeeds earlier in the chain never opens an SMTP connection.
  const smtpStep = (key, label, isSet, getActiveTransporter) =>
    isSet
      ? {
          key,
          label,
          run: async (message) => {
            const info = await getActiveTransporter().sendMail(message);
            return { messageId: info.messageId };
          },
        }
      : null;
  const vendorSmtpStep = () =>
    smtpStep('smtp:vendor', 'vendor SMTP', Boolean(getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') && getEnv('VENDOR_SMTP_PASSWORD')), getVendorTransporter);

  const route = gmailRouteFor(channel, critical, vendorChannel);
  const gmailSteps = route.map((identity) => ({
    key: gmailProviderKey(identity),
    label: `Gmail API (${identity.id})`,
    run: (message) => sendViaGmailIdentity(identity, message),
  }));
  // The vendor mailbox's own SMTP comes right after its Gmail identity (or
  // first, when it has none), ahead of borrowing the buyer mailbox.
  if (channel === DELIVERY_CHANNEL.VENDOR && !mailTransport.isWorkersRuntime()) {
    const step = vendorSmtpStep();
    const firstIsVendor = route[0] && (route[0].id === 'vendor' || route[0].id === 'vendorDirect' || route[0].id === 'vendorInvite');
    if (step) gmailSteps.splice(firstIsVendor ? 1 : 0, 0, step);
  }
  steps.push(...gmailSteps);

  mailTransport.configuredHttpProviders().forEach((provider) => {
    steps.push({
      key: `http:${provider.key}`,
      label: provider.key,
      run: (message) => provider.send(
        message,
        provider.fromAddress() || (channel === DELIVERY_CHANNEL.VENDOR ? vendorFromAddress({ channel: vendorChannel, from: message.from }) : (fromAddress() || buyerReplyAddress()))
      ),
    });
  });

  // Last resort for buyer mail: borrow the quote-alert mailbox, which has its own
  // Google sending quota and sends little. Without this, one throttled buyer
  // mailbox stopped every buyer email (live: every RFQ acknowledgement failed for
  // hours while the quote-alert mailbox sat idle). The vendor mailbox is never
  // borrowed for buyer mail — its quota is kept for vendor RFQ invites. Replies
  // are pointed back at the buyer mailbox.
  if ((channel === DELIVERY_CHANNEL.BUYER || channel === DELIVERY_CHANNEL.VENDOR) && !critical) {
    const used = new Set(route.map((identity) => identity.id));
    const fallbackIds = channel === DELIVERY_CHANNEL.VENDOR ? ['quoteAlert', 'otp'] : ['quoteAlert'];
    const fallbackReplyTo = channel === DELIVERY_CHANNEL.VENDOR ? vendorGatewayAddress({ channel: vendorChannel }) : buyerReplyAddress();
    fallbackIds
      .filter((id) => !used.has(id))
      .map((id) => findGmailIdentity(id))
      .filter(Boolean)
      .forEach((identity) => {
        steps.push({
          key: gmailProviderKey(identity),
          label: `Gmail API (${identity.id}, borrowed)`,
          run: (message) =>
            sendViaGmailIdentity(identity, {
              ...message,
              ...(message.replyTo || fallbackReplyTo ? { replyTo: message.replyTo || fallbackReplyTo } : {}),
            }),
        });
      });
  }

  // Raw SMTP cannot open a socket on Cloudflare Workers; it is only a step off it.
  if (!mailTransport.isWorkersRuntime()) {
    const step = smtpStep('smtp:buyer', 'SMTP', Boolean(getEnv('SMTP_USER') && getEnv('SMTP_PASSWORD')), getTransporter);
    if (step) steps.push(step);
    if (channel === DELIVERY_CHANNEL.BUYER && !step && Boolean(getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') && getEnv('VENDOR_SMTP_PASSWORD'))) {
      const fallback = smtpStep('smtp:vendor:fallback', 'vendor SMTP (buyer fallback)', true, getVendorTransporter);
      if (fallback) steps.push(fallback);
    }
  }
  return steps;
}

const MAILER_RETRY_DELAY_MS = 300;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Send one message through the first provider in the channel's chain that
 * accepts it.
 *
 * Resolves `{ sent: true, success: true, status: 'sent', messageId }` on success and
 * `{ sent: false, success: false, status, reason }` otherwise (status: 'skipped', 'not_configured').
 * when nothing is configured (or under tests). Throws when providers exist but
 * every one of them failed or is cooling down — a real failure the caller must
 * see, never a silent drop.
 */
async function routeDelivery(message, label, { channel = DELIVERY_CHANNEL.BUYER, critical = false, vendorChannel = null } = {}) {
  if (process.env.NODE_ENV === 'test') {
    return { sent: false, success: false, status: 'skipped', reason: 'test environment' };
  }

  if (!message || !message.to) {
    logger.warn(`${label} not sent: no recipient address`, { channel }, 'MAILER_SERVICE');
    return { sent: false, success: false, status: 'skipped', reason: 'missing recipient email' };
  }

  const validTo = mailTransport
    .toAddressList(message.to)
    .filter((entry) => EMAIL_REGEX.test(mailTransport.bareAddress(entry)));
  if (validTo.length === 0) {
    logger.warn(`${label} not sent: invalid recipient email address`, { to: message.to, channel }, 'MAILER_SERVICE');
    return { sent: false, success: false, status: 'skipped', reason: 'invalid recipient email' };
  }

  const outgoing = {
    ...message,
    headers: {
      ...(message.headers || {}),
      'X-Procucev-System': '1',
    },
    to: Array.isArray(message.to) ? validTo : validTo.join(', '),
  };
  const resolvedVendorChannel =
    vendorChannel ||
    normalizeVendorAddressOption({ from: outgoing.from || outgoing.replyTo });
  // Vendor replies must reach the matching vendor mailbox even when the message
  // leaves from a borrowed (buyer/pool) mailbox, or replies land in the wrong inbox.
  const gatewayAddress = vendorGatewayAddress({ channel: resolvedVendorChannel, from: outgoing.from });
  if (channel === DELIVERY_CHANNEL.VENDOR && !outgoing.replyTo && gatewayAddress) {
    outgoing.replyTo = gatewayAddress;
  }

  const steps = deliveryPlan(channel, critical, resolvedVendorChannel);
  if (steps.length === 0) {
    logger.warn(`No outbound mail provider configured — ${label} not sent`, { to: message.to, channel }, 'MAILER_SERVICE');
    return { sent: false, success: false, status: 'not_configured', reason: 'SMTP not configured' };
  }

  await mailTransport.loadPersistedCooldowns();

  const attempts = [];
  let lastError;
  let earliestCooldownUntil = null;
  try {
    for (const step of steps) {
      const cooldown = mailTransport.getCooldown(step.key);
      if (cooldown) {
        if (Number.isFinite(cooldown.until) && (earliestCooldownUntil === null || cooldown.until < earliestCooldownUntil)) {
          earliestCooldownUntil = cooldown.until;
        }
        attempts.push({ provider: step.label, skipped: `cooling down until ${new Date(cooldown.until).toISOString()}` });
        continue;
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        try {
          logger.info(`Dispatching ${label} to ${outgoing.to} via ${step.label}`, { subject: outgoing.subject }, 'MAILER_SERVICE');
          const result = await step.run(outgoing);
          logger.info(`${label} sent successfully to ${outgoing.to} via ${step.label}`, { messageId: result.messageId }, 'MAILER_SERVICE');
          return { sent: true, success: true, status: 'sent', messageId: result.messageId };
        } catch (err) {
          lastError = err;
          const kind = mailTransport.noteProviderFailure(step.key, err);
          attempts.push({ provider: step.label, error: mailTransport.errorText(err).slice(0, 200), kind });
          logger.warn(
            `${step.label} failed for ${label} (${kind}) — trying the next provider`,
            { errorMessage: err && err.message, to: message.to },
            'MAILER_SERVICE'
          );
          // A network blip is worth one immediate retry on the same provider.
          if (kind !== mailTransport.DELIVERY_ERROR_KIND.TRANSIENT || attempt === 2) break;
          await wait(MAILER_RETRY_DELAY_MS);
        }
      }
    }

    const allSkippedOnCooldown = !lastError;
    const failure =
      lastError ||
      Object.assign(new Error(`Every mail provider is cooling down — ${label} not sent`), {
        code: 'MAIL_PROVIDERS_COOLING_DOWN',
        ...(earliestCooldownUntil !== null ? { cooldownUntil: earliestCooldownUntil } : {}),
      });
    failure.deliveryAttempts = attempts;
    if (allSkippedOnCooldown) {
      logger.warn(`Mail delivery deferred (all providers cooling down) for ${label} to ${message.to}`, { attempts, channel }, 'MAILER_SERVICE');
    } else {
      logger.error(`All mail providers failed for ${label} to ${message.to}`, { attempts, channel }, 'MAILER_SERVICE');
    }
    throw failure;
  } finally {
    await mailTransport.flushPendingCooldownWrites();
  }
}


/** Buyer/system channel (OTP, buyer notifications, gateway replies to buyers). */
async function deliver(message, label, options = {}) {
  return routeDelivery(message, label, {
    channel: options.channel || DELIVERY_CHANNEL.BUYER,
    critical: Boolean(options.critical),
  });
}

/** Snapshot of what can send mail right now, for the gateway status panel. */
function getDeliveryHealth() {
  const cooldownsByKey = mailTransport.listCooldowns();
  return {
    runtime: mailTransport.isWorkersRuntime() ? 'cloudflare-workers' : 'node',
    gmailIdentities: gmailIdentities().map((identity) => ({
      id: identity.id,
      sender: identity.sender || null,
      cooldown: cooldownsByKey[gmailProviderKey(identity)] || null,
    })),
    httpProviders: mailTransport.configuredHttpProviders().map((provider) => ({
      id: provider.key,
      cooldown: cooldownsByKey[`http:${provider.key}`] || null,
    })),
    smtp: {
      buyer: Boolean(getEnv('SMTP_USER') && getEnv('SMTP_PASSWORD')),
      vendor: Boolean(getEnv('VENDOR_DIRECT_RFQ_EMAIL_ADDRESS') && getEnv('VENDOR_SMTP_PASSWORD')),
      usable: !mailTransport.isWorkersRuntime(),
    },
  };
}

/** Shared frame so every Procucev email reads consistently. No invented data. */
function wrapEmail(headline, subline, innerHtml, options = {}) {
  const showSubtitle = options.showSubtitle !== false;
  const frontendUrl = getPublicFrontendUrl();
  const logoUrl = getLogoUrl();
  return `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="email-wrapper" style="width: 100%; min-width: 100%; margin: 0; padding: 0; background-color: #ffffff; border-collapse: collapse;">
      <tr>
        <td align="left" class="email-wrapper-cell" style="padding: 16px 20px; background-color: #ffffff;">
          <!--[if (gte mso 9)|(IE)]>
          <table align="left" border="0" cellspacing="0" cellpadding="0" width="100%" style="width:100%;">
          <tr>
          <td align="left" valign="top" width="100%" style="width:100%;">
          <![endif]-->
          <div class="email-container" style="font-family: Arial, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif; width: 100%; max-width: 100%; margin: 0; color: #1e293b; line-height: 1.6; box-sizing: border-box; text-align: left;">
            <div class="email-header" style="background: #ffffff; padding: 20px 24px; border-radius: 8px 8px 0 0; border: 1px solid #e2e8f0; border-bottom: 3px solid #0284c7; box-sizing: border-box; width: 100%;">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td class="logo-cell" style="vertical-align: middle; padding-right: 12px;">
                    <a href="${frontendUrl}" target="_blank" style="text-decoration: none; display: inline-block;">
                      <img src="${logoUrl}" alt="Procucev Enterprise" height="38" style="height: 38px; max-height: 42px; width: auto; display: block; border: 0;" />
                    </a>
                    ${showSubtitle ? '<div style="font-size: 11px; font-weight: 600; color: #64748b; letter-spacing: 0.5px; margin-top: 4px;">ENTERPRISE PROCUREMENT</div>' : ''}
                  </td>
                  <td class="headline-cell" style="text-align: right; vertical-align: middle;">
                    <div style="font-size: 14px; font-weight: 600; color: #0f172a; word-break: break-word;">${headline}</div>
                    ${subline ? `<div style="font-size: 12px; color: #64748b; margin-top: 4px; word-break: break-word;">${subline}</div>` : ''}
                  </td>
                </tr>
              </table>
            </div>
            <div class="email-content" style="padding: 24px 24px; border: 1px solid #e2e8f0; border-top: none; background: #ffffff; border-radius: 0 0 8px 8px; box-sizing: border-box; word-break: break-word; width: 100%;">
              ${innerHtml}
              <hr style="border: none; border-top: 1px solid #e2e8f0; margin: 24px 0;" />
              <p style="font-size: 12px; color: #64748b; margin: 0;">Procucev Enterprise · You are receiving this because your organisation is registered on the platform.</p>
            </div>
          </div>
          <!--[if (gte mso 9)|(IE)]>
          </td>
          </tr>
          </table>
          <![endif]-->
        </td>
      </tr>
    </table>
  `;
}

/** One "field: value" row, only when the value is real. */
function row(label, value) {
  if (value === undefined || value === null || value === '') return '';
  return `<tr><td style="padding: 8px 12px; font-weight: 600; width: 38%; min-width: 120px; vertical-align: top; word-break: break-word; color: #475569;">${label}</td><td style="padding: 8px 12px; vertical-align: top; word-break: break-word; color: #0f172a;">${value}</td></tr>`;
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ── OTP ──────────────────────────────────────────────────────────────────────

function buildOtpEmail(to, code, expiresInSeconds, context = {}) {
  const minutes = Math.max(1, Math.round((expiresInSeconds || 600) / 60));
  const isReg = typeof context === 'object' && context?.isRegistration;
  const headline = isReg ? 'Account Registration Verification' : 'Secure Sign-In Verification';
  const subject = isReg ? 'Your Procucev Enterprise Account Verification Code' : 'Your Procucev Enterprise verification code';
  return {
    from: fromAddress(),
    to,
    subject,
    text: `Your Procucev Enterprise verification code is: ${code}\n\nThis code expires in ${minutes} minute${minutes === 1 ? '' : 's'}.\nIf you did not request this, you can safely ignore this email.`,
    // Deliberately not wrapEmail(): a security-code email with a remote logo
    // and a link to a *.workers.dev host (a domain spam filters penalise
    // heavily, since it is widely abused for phishing) was landing in spam.
    // No images, no links — only the code.
    html: `
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" class="email-wrapper" style="width: 100%; min-width: 100%; margin: 0; padding: 0; background-color: #ffffff; border-collapse: collapse;">
      <tr>
        <td align="left" style="padding: 16px 20px; background-color: #ffffff;">
          <div style="font-family: Arial, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, sans-serif; width: 100%; max-width: 100%; margin: 0; color: #1e293b; line-height: 1.6; box-sizing: border-box; text-align: left; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 8px; padding: 24px;">
            <p style="font-size: 13px; font-weight: 600; color: #64748b; letter-spacing: 0.5px; margin: 0 0 4px;">PROCUCEV ENTERPRISE</p>
            <p style="font-size: 16px; font-weight: 600; margin: 0 0 16px;">${headline}</p>
            <p style="margin: 0;">Your one-time verification code is:</p>
            <p style="font-size: 32px; font-weight: bold; letter-spacing: 8px; margin: 16px 0; color: #0284c7;">${code}</p>
            <p style="font-size: 13px; color: #64748b; margin: 0;">This code expires in ${minutes} minute${minutes === 1 ? '' : 's'}. If you did not request this, you can safely ignore this email. Procucev staff will never ask you for this code.</p>
          </div>
        </td>
      </tr>
    </table>`,
  };
}

async function sendOtpEmail(to, code, expiresInSeconds, context = {}) {
  // Critical: may use every configured mailbox, so one exhausted mailbox can
  // never block sign-in.
  return deliver(buildOtpEmail(to, code, expiresInSeconds, context), 'OTP email', { critical: true });
}

// ── New RFQ → matched vendors (buyer raised an enquiry in their category) ─────

function normalizeToAndContext(toOrParams, maybeContext) {
  if (typeof toOrParams === 'object' && toOrParams !== null && !maybeContext) {
    const { to, ...rest } = toOrParams;
    return { to, context: rest };
  }
  return { to: toOrParams, context: maybeContext || {} };
}

function emailGatewayAddress() {
  return getEnv('EMAIL_GATEWAY_ADDRESS') || getEnv('EMAIL_GATEWAY_USER') || '';
}

/**
 * Determines whether a vendor is a buyer-uploaded vendor based on vendor entity attributes,
 * vendor source taxonomy, or explicit flags. Procucev platform vendors return false.
 * Does not rely on email addresses or hardcoded company names.
 *
 * @param {Object} [vendor]
 * @param {Object} [context]
 * @param {Object} [rfq]
 * @returns {boolean}
 */
function isBuyerUploadedVendor(vendor, context = {}, rfq = {}) {
  const { isVendorOwnedByRfqBuyer } = require('./blindRedaction');
  const ctx = context || {};
  if (typeof ctx.isBuyerUploaded === 'boolean') {
    return ctx.isBuyerUploaded;
  }
  if (typeof ctx.isProcucevVendor === 'boolean') {
    return !ctx.isProcucevVendor;
  }
  const v = vendor || ctx.vendor;
  if (v && typeof v.isBuyerUploaded === 'boolean') {
    return v.isBuyerUploaded;
  }
  if (v && typeof v.isProcucevVendor === 'boolean') {
    return !v.isProcucevVendor;
  }
  if (!v && !ctx.vendorSource && !ctx.source && !ctx.vendorCategory) {
    return false;
  }
  const hasRfqTenant = Boolean(
    rfq && (rfq.buyerAccountId || rfq.buyerId || rfq.organizationId || rfq.orgId || rfq.buyerEmail || rfq.buyerAccountName || rfq.buyerCompany)
  );
  if (v && hasRfqTenant) {
    return isVendorOwnedByRfqBuyer(v, rfq);
  }
  if (v && (v.addedByBuyerCompany || v.buyerAccountId || v.buyerId)) {
    return true;
  }
  const categoryLabel = String((v && v.vendorCategory) || ctx.vendorCategory || '').toLowerCase().trim();
  if (categoryLabel === 'client list' || categoryLabel === 'client_list') {
    return true;
  }
  const rawSource = (v && v.source) || ctx.vendorSource || ctx.source || '';
  const s = String(rawSource).toLowerCase().trim();
  if (
    s === 'buyer_uploaded' ||
    s === 'vendor_master_ingestion' ||
    s === 'historical_purchase_dump' ||
    s === 'buyer_manual' ||
    s === 'buyer_excel' ||
    s === 'excel_upload' ||
    s === 'po_ingestion' ||
    s === 'client_uploaded' ||
    s === 'buyer' ||
    s.includes('buyer') ||
    s.includes('ingestion') ||
    s.includes('purchase_dump')
  ) {
    return true;
  }
  if (
    s === 'procucev' ||
    s === 'procucev_network' ||
    s === 'platform' ||
    s === 'marketplace' ||
    s === 'self_registration' ||
    s.includes('procucev') ||
    s.includes('platform')
  ) {
    return false;
  }
  if (v && v.id) {
    const id = String(v.id).toLowerCase().trim();
    if (
      id.startsWith('v-hist-') ||
      id.startsWith('vm-') ||
      id.startsWith('v-ingest-') ||
      id.startsWith('v-buyer-')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Build a deterministic/traceable RFC2822 Message-ID embedding the RFQ number
 * and vendor identifier so reply threading preserves the RFQ even when a vendor
 * changes the subject line (e.g. "Offer").
 */
function buildRfqInviteMessageId(rfqNumber, vendorId = 'vendor', timestamp = Date.now()) {
  const safeRfq = String(rfqNumber || 'UNKNOWN').trim().replace(/[^A-Za-z0-9._-]/g, '-');
  const safeVendor = String(vendorId || 'vendor').trim().replace(/[^A-Za-z0-9._-]/g, '-');
  const safeTs = Number.isFinite(Number(timestamp)) ? Math.trunc(Number(timestamp)) : Date.now();
  return `<rfq-${safeRfq}-v${safeVendor}-${safeTs}@procucev.com>`;
}

function buildRfqInviteEmail(to, context = {}) {
  const {
    rfq = {},
    buyerEmail,
    cc,
    freeCreditsRemaining,
    isSubscribed,
    isReminder = false,
    vendor,
    customNote,
  } = context;
  const { redactBlindRfqText } = require('./blindRedaction');
  const { isMode3SourcingMode } = require('../config/constants');
  const isBuyerVendor = isBuyerUploadedVendor(vendor, context, rfq);
  const shouldRedactBlind = !isBuyerVendor && isMode3SourcingMode(rfq);
  const customNoteText = typeof customNote === 'string' ? customNote.trim() : '';
  const safeCustomNote = shouldRedactBlind ? redactBlindRfqText(customNoteText, rfq) : customNoteText;
  const customNoteHtml = safeCustomNote
    ? `<p style="padding: 10px 12px; background: #eff6ff; border-left: 3px solid #0b63f6; color: #0f172a; margin: 12px 0;">${escapeHtml(safeCustomNote)}</p>`
    : '';
  const routing = resolveVendorInviteRouting(vendor, context, rfq);
  const buyerName = rfq.buyerAccountName ? String(rfq.buyerAccountName).trim() : null;
  const introMessage = isReminder
    ? (isBuyerVendor && buyerName
        ? `This is a reminder to submit your quotation for the verified business enquiry from <strong>${buyerName}</strong> matching your category.`
        : 'This is a reminder to submit your quotation for the following verified business enquiry matching your category.')
    : (isBuyerVendor
        ? `We have a new verified business enquiry from ${buyerName ? `<strong>${buyerName}</strong>` : 'a corporate buyer'} that matches your category. Please review the details below:`
        : 'We have a new verified business enquiry that matches your category. Please review the details below:');
  const items = Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 0
    ? rfq.extractedEntities
    : Array.isArray(rfq.items) && rfq.items.length > 0
      ? rfq.items
      : Array.isArray(rfq.lineItems)
        ? rfq.lineItems
        : [];

  const itemRows = items
    .slice(0, 20)
    .map(
      (it, idx) => {
        const rawItemName = it.itemName || it.name || it.item_name || MAILER_NOT_SPECIFIED;
        const safeItemName = shouldRedactBlind ? redactBlindRfqText(String(rawItemName), rfq) : rawItemName;
        const rawSpecs = it.technicalSpecs || it.specifications || it.specs || it.description || '';
        const safeSpecs = shouldRedactBlind && rawSpecs ? redactBlindRfqText(String(rawSpecs), rfq) : rawSpecs;
        const rawLoc = it.deliveryLocation || it.location || rfq.deliveryLocation || '-';
        const safeLoc = shouldRedactBlind && rawLoc && rawLoc !== '-' ? redactBlindRfqText(String(rawLoc), rfq) : rawLoc;
        return `<tr>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; font-weight: 600; color: #0f172a;">${idx + 1}. ${safeItemName}${safeSpecs ? `<br/><span style="font-weight: normal; font-size: 11px; color: #64748b;">Specs: ${safeSpecs}</span>` : ''}</td>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center; font-weight: bold; color: #1e293b;">${itemQuantityText(it)}</td>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; font-size: 12px; color: #475569;">${safeLoc}</td>
        </tr>`;
      }
    )
    .join('');

  const category = rfq.category || null;
  const subjectPrefix = isReminder ? 'Reminder: RFQ' : 'New RFQ';
  const subject = category
    ? `${subjectPrefix} ${rfq.rfqNumber} in ${category}`
    : `${subjectPrefix} ${rfq.rfqNumber}`;

  const rfqCurrency = normalizeCurrencyCode(rfq.currency);
  const rfqCurrencySymbol = getCurrencySymbol(rfqCurrency);
  const rfqCurrencyTag = getCurrencyHeaderTag(rfqCurrency, rfq.currencyName);
  const rfqCurrencyZeroPrefix = rfqCurrencySymbol !== rfqCurrency ? rfqCurrencySymbol : `${rfqCurrency} `;
  const budgetFormatted = rfq.budget != null && rfq.budget !== '' ? formatCurrencyValue(Number(rfq.budget), rfqCurrency) : null;

  const replyItems = items.length > 0
    ? items.slice(0, 10).map((it, idx) => {
        const desc = String(it.itemName || it.name || it.item_name || it.description || MAILER_NOT_SPECIFIED);
        const hasNamedItem = Boolean(it.itemName || it.name || it.item_name);
        const specs = String(
          it.technicalSpecs || it.specifications || it.specs || it.specification || (hasNamedItem ? it.description : '') || '-'
        );
        const qty = it.quantity != null && it.quantity !== '' ? String(it.quantity) : MAILER_NOT_SPECIFIED;
        const uom = String(it.unit || it.uom || '-');
        return { sNo: idx + 1, desc, specs, qty, uom };
      })
    : [{ sNo: 1, desc: String(rfq.title || MAILER_NOT_SPECIFIED), specs: '-', qty: MAILER_NOT_SPECIFIED, uom: '-' }];

  const replyTableRowsHtml = replyItems
    .map(
      (rowItem) =>
        `<tr>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">${rowItem.sNo}</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; font-weight: 600; color: #0f172a;">${escapeHtml(rowItem.desc)}</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; color: #475569;">${escapeHtml(rowItem.specs)}</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #1e293b;">${escapeHtml(rowItem.qty)}</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #475569;">${escapeHtml(rowItem.uom)}</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: right; color: #0284c7; background: #f8fafc;">[Enter Rate]</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #0284c7; background: #f8fafc;">[0]</td>
          <td style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #0284c7; background: #f8fafc;">[Optional]</td>
        </tr>`
    )
    .join('');

  const commercialTermsRows = [
    ['Lead Time (Days)', '[e.g. 7 Days]'],
    ['Warranty (Years)', '[e.g. 1 Year]'],
    ['Payment Terms', '[e.g. Net 30 Days]'],
    ['Remarks', '[e.g. Ex-works / Inclusive of packing]'],
  ];

  const commercialTermsHtml = `
    <table style="width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 12px; background: #ffffff;">
      <thead>
        <tr style="background: #f1f5f9; text-align: left;">
          <th colspan="2" style="padding: 6px 8px; border: 1px solid #cbd5e1; color: #1e293b; font-weight: 700;">Commercial Terms</th>
        </tr>
      </thead>
      <tbody>
        ${commercialTermsRows
          .map(
            ([label, placeholder]) =>
              `<tr>
                <td style="padding: 6px 8px; border: 1px solid #cbd5e1; font-weight: 600; width: 35%; color: #334155;">${label}</td>
                <td style="padding: 6px 8px; border: 1px solid #cbd5e1; color: #0284c7; background: #f8fafc;">${placeholder}</td>
              </tr>`
          )
          .join('')}
      </tbody>
    </table>`;

  const replyFormatHtml = `
    <div style="background: #ffffff; border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; overflow-x: auto;">
      <table style="width: 100%; border-collapse: collapse; font-size: 12px; background: #ffffff;">
        <thead>
          <tr style="background: #f1f5f9; text-align: left;">
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">S.No</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; color: #334155;">Item Description</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; color: #334155;">Specs</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">Qty</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">UOM</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: right; color: #334155;">Unit Price (${rfqCurrencyTag})*</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">Discount (%)</th>
            <th style="padding: 6px 8px; border: 1px solid #cbd5e1; text-align: center; color: #334155;">GST (%)</th>
          </tr>
        </thead>
        <tbody>
          ${replyTableRowsHtml}
        </tbody>
      </table>
      <p style="margin: 8px 0 0 0; font-size: 11px; color: #475569;"><em>Total Amount is calculated automatically on the portal from your quoted Unit Price (Rate) and optional Discount / GST.</em></p>
      ${commercialTermsHtml}
    </div>`;

  const replyPipeTableText = [
    `S.No | Item Description | Specs | Qty | UOM | Unit Price (${rfqCurrencyTag})* | Discount (%) | GST (%)`,
    ...replyItems.map(
      (rowItem) =>
        `${rowItem.sNo} | ${rowItem.desc} | ${rowItem.specs} | ${rowItem.qty} | ${rowItem.uom} | [Enter Rate] | [0] | [Optional]`
    ),
    '',
    'Total Amount is calculated automatically on the portal from your quoted Unit Price (Rate) and optional Discount / GST.',
    '',
    'Commercial Terms',
    ...commercialTermsRows.map(([label, placeholder]) => `${label} | ${placeholder}`),
  ].join('\n');

  const gatewayEmail = context.replyTo || routing.replyTo || vendorGatewayAddress({ channel: routing.channel });
  const fromEmailAddr = context.from || routing.from || vendorFromAddress({ channel: routing.channel });
  const buyerNormalized = (buyerEmail || (rfq && (rfq.buyerEmail || rfq.raisedByEmail)) || '').toLowerCase().trim();
  let inviteCc = undefined;
  if (cc) {
    const list = String(cc).split(',').map((s) => s.trim()).filter((s) => s.toLowerCase() !== buyerNormalized);
    inviteCc = list.length > 0 ? list.join(', ') : undefined;
  }
  const requiresPortal = items.length > 10;
  const isInviteOnlyTemplate = !routing.replyToQuoteAllowed;
  const rfqPortalIdentifier = encodeURIComponent(rfq.rfqNumber || rfq.id || '');
  const directRfqPortalUrl = `${getPublicFrontendUrl()}/vendor/rfqs/${rfqPortalIdentifier}`;
  const quotationFormUrl = `${getPublicFrontendUrl()}/vendor/quotation-form?rfq=${encodeURIComponent(rfq.rfqNumber || '')}`;

  const submissionSectionHtml = isInviteOnlyTemplate
    ? `
      <h4 style="margin: 0 0 10px 0; color: #1e40af; font-size: 15px; font-weight: 700;">Portal Submission Required (Do Not Reply to This Email)</h4>
      <p style="margin: 0 0 10px 0; font-size: 13px; color: #1e293b; line-height: 1.5;">
        Please download the RFQ details and submit your bid directly through the <a href="${directRfqPortalUrl}" style="color: #0284c7; font-weight: bold;">Procucev Vendor Portal</a> (or open the <a href="${quotationFormUrl}" style="color: #0284c7; font-weight: bold;">Quotation Form</a>). <strong>Portal submission is required for this network invitation — do not reply to this email; replies sent to this mailbox are not processed and no quotation will be created.</strong>
      </p>
      <p style="margin: 8px 0 0 0; font-size: 12px; color: #475569;"><em>Please use the Procucev Vendor Portal (<a href="${directRfqPortalUrl}" style="color: #0284c7;">View RFQ &amp; Submit Quote</a>) so your offer is captured accurately and compared immediately.</em></p>
    `
    : `
      <h4 style="margin: 0 0 10px 0; color: #1e40af; font-size: 15px; font-weight: 700;">How to Submit Your Quotation</h4>
      <p style="margin: 0 0 10px 0; font-size: 13px; color: #1e293b; line-height: 1.5;">
        ${
          requiresPortal
            ? `This RFQ has ${items.length} line items. <strong>Email bids are not accepted for RFQs with more than 10 items.</strong> Submit your bid through the <a href="${quotationFormUrl}" style="color: #0284c7; font-weight: bold;">Procucev Vendor Portal</a>: download the RFQ Excel file, enter a unit price for each item, then upload the completed workbook and supporting documents.`
            : `You can submit your bid either by <strong>replying directly to this email at <a href="mailto:${gatewayEmail}" style="color: #0284c7; font-weight: bold;">${gatewayEmail}</a></strong> (keep the subject line intact with RFQ number <strong>#${rfq.rfqNumber}</strong>), or online via the <a href="${quotationFormUrl}" style="color: #0284c7; font-weight: bold;">Procucev Quotation Portal</a>. Attach your quotation and any supporting documents when submitting by email.`
        }
      </p>

      <p style="margin: 12px 0 6px 0; font-size: 13px; font-weight: 700; color: #1e293b;">Quotation Information:</p>
      <ul style="margin: 0 0 12px 0; padding-left: 20px; font-size: 13px; color: #334155; line-height: 1.6;">
        <li><strong>Unit Price (${rfqCurrencyTag})*</strong> — <span style="color: #b91c1c; font-weight: bold;">Mandatory</span>: Quoted unit price (must be greater than ${rfqCurrencyZeroPrefix}0) for each line item.</li>
        <li><strong>Discount (%)</strong> — Optional: Discount percentage offered per item (enter <code>0</code> if none).</li>
        <li><strong>GST (%)</strong> — Optional: Applicable GST percentage per item (e.g., <code>5</code>, <code>12</code>, <code>18</code>, <code>28</code>).</li>
        <li><strong>Lead Time (Days)</strong> — Optional: Expected delivery timeline from PO issuance.</li>
        <li><strong>Warranty (Years)</strong> — Optional: Product warranty period.</li>
        <li><strong>Payment Terms</strong> — Optional: Commercial terms (e.g., Net 30 Days, 50% Advance).</li>
        <li><strong>Remarks</strong> — Optional: Any inclusions, exclusions, freight, or delivery notes.</li>
      </ul>

      ${
        requiresPortal
          ? '<p style="margin: 8px 0 0 0; font-size: 12px; color: #475569;"><em>Make sure every RFQ line item is priced in the downloaded workbook. Include supporting documents with your portal submission.</em></p>'
          : `<p style="margin: 14px 0 6px 0; font-size: 13px; font-weight: 700; color: #1e293b;">Email Reply Format (Copy, Fill & Send):</p>
             ${replyFormatHtml}
             <p style="margin: 8px 0 0 0; font-size: 11px; color: #64748b;"><em>Our automated AI Email Gateway will parse your reply and immediately reflect your bid in Enterprise QUA Vendor Comparison.</em></p>
             ${items.length > 1 ? '<p style="margin: 8px 0 0 0; font-size: 12px; color: #475569;"><em>For multi-item RFQs, please quote unit price per item in your reply.</em></p>' : ''}`
      }
    `;

  const inner = `
    <p>Greetings from <strong>Procucev!</strong></p>
    <p>QUA by <strong>Procucev</strong> is a trusted AI B2B marketplace connecting genuine buyers and quality sellers across India.</p>
    <p>${introMessage}</p>
    ${customNoteHtml}
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('RFQ Number', rfq.rfqNumber)}
      ${row('Requirement', rfq.title)}
      ${row('Category', category)}
      ${row('Target delivery', rfq.targetDeliveryDate || rfq.deadline)}
      ${row('Delivery location / Pincode', rfq.deliveryPincode ? `${rfq.deliveryLocation || ''} (${rfq.deliveryPincode})` : rfq.deliveryLocation)}
      ${budgetFormatted ? row('Budget', budgetFormatted) : ''}
    </table>
    ${
      itemRows
        ? `<table style="width: 100%; border-collapse: collapse; margin-bottom: 16px;">
             <thead><tr style="background: #f1f5f9; text-align: left;">
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1; font-size: 12px; color: #475569;">Sl No / Description</th>
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center; font-size: 12px; color: #475569;">Quantity</th>
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1; font-size: 12px; color: #475569;">Delivery Location</th>
             </tr></thead>
             <tbody>${itemRows}</tbody>
           </table>`
        : ''
    }
    <div style="margin: 20px 0; padding: 18px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px;">
      ${
        isSubscribed
          ? '<div style="background: #f0fdf4; border: 1px solid #86efac; color: #166534; padding: 8px 12px; border-radius: 6px; font-size: 12px; margin-bottom: 12px;">✨ <strong>Subscribed Supplier:</strong> You have active subscription access with unlimited quotation submissions.</div>'
          : freeCreditsRemaining !== undefined && freeCreditsRemaining !== null
          ? `<div style="background: #f8fafc; border: 1px solid #cbd5e1; color: #334155; padding: 8px 12px; border-radius: 6px; font-size: 12px; margin-bottom: 12px;">📊 <strong>Available Free Quotation Credits:</strong> ${freeCreditsRemaining} / ${VENDOR_FREE_CREDITS_LIMIT} remaining.${freeCreditsRemaining === 0 ? ' <span style="color: #b91c1c; font-weight: bold;">(Plan upgrade required to submit quote)</span>' : ''}</div>`
          : ''
      }
      ${submissionSectionHtml}
    </div>

    <div style="margin: 16px 0; padding: 12px 16px; background: #fdf4ff; border: 1px solid #f0abfc; border-radius: 8px; font-size: 12px; color: #701a75;">
      💬 <strong>WhatsApp Real-time Enquiry Alerts:</strong> Just say Hi to <strong>7090170801</strong> to receive new enquiries matching your categories as soon as they come in.
    </div>

    <p style="font-size: 13px; color: #334155; line-height: 1.5;">
      Please submit your offer on time to increase your chances of getting the order and connecting directly with the B2B client.<br/>
      To receive more RFQs, please update your relevant product categories in the QUA portal. Correct categories help you receive more verified business opportunities.
    </p>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${getPublicFrontendUrl()}/vendor/quotation-form?rfq=${encodeURIComponent(rfq.rfqNumber || '')}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px; margin-bottom: 10px;">${requiresPortal ? 'Open Portal to Download Excel & Submit Bid' : 'Submit Quotation in 1-Click'}</a>
      <br />
      <a href="${vendorSignInUrl()}" style="color: #0284c7; text-decoration: underline; font-weight: 600; font-size: 13px;">Open in Vendor Web Portal</a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center;">
      <em>This is a system generated RFQ invitation. You can also check RFQs regularly on <a href="https://www.procucev.com" style="color: #0284c7;">www.procucev.com</a></em>
    </p>
    <p style="font-size: 13px; color: #334155; margin-top: 16px;">
      <strong>Best Regards,</strong><br/>
      <strong>Team Procucev</strong>
    </p>
  `;

  const resolvedVendorId = (vendor && vendor.id) || context.vendorId || 'vendor';
  const messageId = context.messageId || (rfq && rfq.rfqNumber
    ? buildRfqInviteMessageId(rfq.rfqNumber, resolvedVendorId)
    : undefined);

  const plainTextLines = [
    'Greetings from Procucev!',
    '',
    `RFQ Number: ${rfq.rfqNumber || MAILER_NOT_SPECIFIED}`,
    `Requirement: ${rfq.title || MAILER_NOT_SPECIFIED}`,
    ...(category ? [`Category: ${category}`] : []),
    ...(rfq.targetDeliveryDate || rfq.deadline ? [`Target delivery: ${rfq.targetDeliveryDate || rfq.deadline}`] : []),
    ...(rfq.deliveryLocation ? [`Delivery location: ${rfq.deliveryPincode ? `${rfq.deliveryLocation} (${rfq.deliveryPincode})` : rfq.deliveryLocation}`] : []),
    ...(budgetFormatted ? [`Budget: ${budgetFormatted}`] : []),
    '',
    ...(isInviteOnlyTemplate
      ? [
          'Portal Submission Required (Do Not Reply to This Email):',
          `Submit your bid via the Procucev Vendor Portal: ${directRfqPortalUrl}`,
        ]
      : requiresPortal
        ? [
            `This RFQ has ${items.length} line items. Email bids are not accepted for RFQs with more than 10 items.`,
            `Submit your bid via the Procucev Quotation Portal: ${quotationFormUrl}`,
          ]
        : [
            `Reply directly to ${gatewayEmail} (keep #${rfq.rfqNumber || ''} in the subject line) or submit online at ${quotationFormUrl}.`,
            '',
            'Quotation Information:',
            `- Unit Price (${rfqCurrencyTag})* — Mandatory: Quoted unit price (must be greater than ${rfqCurrencyZeroPrefix}0) for each line item.`,
            '- Discount (%) — Optional: Discount percentage offered per item (enter 0 if none).',
            '- GST (%) — Optional: Applicable GST percentage per item (e.g., 5, 12, 18, 28).',
            '- Lead Time (Days) — Optional: Expected delivery timeline from PO issuance.',
            '- Warranty (Years) — Optional: Product warranty period.',
            '- Payment Terms — Optional: Commercial terms (e.g., Net 30 Days, 50% Advance).',
            '- Remarks — Optional: Any inclusions, exclusions, freight, or delivery notes.',
            '',
            'Email Reply Format (Copy, Fill & Send):',
            replyPipeTableText,
          ]),
    '',
    'Best Regards,',
    'Team Procucev',
  ];

  return {
    from: fromEmailAddr,
    to,
    replyTo: gatewayEmail,
    cc: inviteCc,
    ...(messageId ? { messageId } : {}),
    subject,
    text: plainTextLines.join('\n'),
    html: wrapEmail(isReminder ? 'RFQ Reminder' : 'RFQ Invitation', '', inner, { showSubtitle: false }),
  };
}

async function sendRfqInviteEmail(to, context = {}) {
  if (context.mode3TeaserOnly === true) {
    const routing = resolveVendorInviteRouting(context.vendor, context, context.rfq);
    return deliverVendor(buildMode3TeaserInviteEmail(to, context), 'Mode 3 teaser RFQ invite email', { vendorChannel: routing.channel });
  }
  const routing = resolveVendorInviteRouting(context.vendor, context, context.rfq);
  return deliverVendor(buildRfqInviteEmail(to, context), 'RFQ invite email', { vendorChannel: routing.channel });
}

/**
 * Double-blind Mode 3 teaser email for unevaluated Direct Send & Evaluate vendors (5A).
 * No BOQ attachment, no line items, no reply-to-quote format.
 */
function buildMode3TeaserInviteEmail(to, context = {}) {
  const { rfq = {}, recipientName, vendor } = context;
  const routing = resolveVendorInviteRouting(vendor, context, rfq);
  const fromEmailAddr = context.from || routing.from || vendorFromAddress({ channel: routing.channel });
  const evalUrl = `${getPublicFrontendUrl()}/vendor/qualification-form`;
  const safeRecipient = recipientName ? escapeHtml(recipientName) : 'Partner';
  const subject = `New Double-Blind Enquiry ${rfq.rfqNumber || ''} — Evaluation Required`.trim();
  const inner = `
    <p>Dear <strong>${safeRecipient}</strong>,</p>
    <p>A new double-blind enquiry (<strong>${escapeHtml(rfq.rfqNumber || 'N/A')}</strong>) is available in the Procucev Vendor Portal.</p>
    <div style="margin: 16px 0; padding: 14px 16px; background: #eff6ff; border: 1px solid #bfdbfe; border-radius: 8px; font-size: 13px; color: #1e3a8a;">
      ${escapeHtml(MODE3_DOUBLE_BLIND_COPY.TEASER_NOTICE)}
    </div>
    <p style="font-size: 13px; color: #334155;">No BOQ attachment is included in this teaser email. Complete steps in the portal: <strong>1. Complete Evaluation → 2. Download RFQ/BOQ → 3. Submit Quote</strong>.</p>
    <div style="text-align: center; margin: 22px 0;">
      <a href="${evalUrl}" style="background: #4f46e5; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">
        Complete Evaluation First
      </a>
    </div>
    <p style="font-size: 12px; color: #64748b;"><em>This is an automated double-blind notification from Procucev Enterprise.</em></p>
  `;
  return {
    from: fromEmailAddr,
    to,
    subject,
    text: [
      `Dear ${recipientName || 'Partner'},`,
      '',
      `A new double-blind enquiry (${rfq.rfqNumber || 'N/A'}) is available in the Procucev Vendor Portal.`,
      MODE3_DOUBLE_BLIND_COPY.TEASER_NOTICE,
      'Steps: 1. Complete Evaluation -> 2. Download RFQ/BOQ -> 3. Submit Quote',
      `Evaluation portal: ${evalUrl}`,
      '',
      'Team Procucev',
    ].join('\n'),
    html: wrapEmail('RFQ Enquiry Notice', '', inner, { showSubtitle: false }),
  };
}

// ── RFQ minor category shortfall → Procucev team ─────────────────────────────

/**
 * Alert for an RFQ whose minor categories had fewer network vendors than the target.
 * `shortfalls` is the list storeService.planMinorInvites returns, one entry per short minor.
 */
function buildRfqMinorShortfallEmail({ recipients = [], rfq = {}, shortfalls = [] } = {}) {
  const safeRfq = rfq || {};
  const items = Array.isArray(shortfalls) ? shortfalls : [];
  const copy = RFQ_MINOR_SHORTFALL_ALERT.MESSAGES;
  const rfqNumber = safeRfq.rfqNumber || MAILER_NOT_SPECIFIED;
  const title = safeRfq.title || MAILER_NOT_SPECIFIED;
  const target = items.length > 0 ? items[0].target : 0;
  const intro = formatMessage(copy.INTRO, { rfqNumber, title, target });

  const rows = items
    .map((item) => `
          <tr>
            <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #0f172a; font-weight: 600;">${escapeHtml(item.minorCategory || MAILER_NOT_SPECIFIED)}</td>
            <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #475569;">${escapeHtml(item.majorCategory || MAILER_NOT_SPECIFIED)}</td>
            <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #0f172a; text-align: right;">${escapeHtml(`${item.minorMatched} of ${item.target}`)}</td>
            <td style="padding: 8px 12px; border-bottom: 1px solid #e2e8f0; color: #0f172a; text-align: right;">${escapeHtml(item.majorFilled)}</td>
          </tr>`)
    .join('');

  const inner = `
    <p>${escapeHtml(intro)}</p>
    <table style="width: 100%; border-collapse: collapse; font-size: 13px; margin: 18px 0;">
      <thead>
        <tr style="background: #f8fafc; color: #475569; text-align: left;">
          <th style="padding: 8px 12px;">${copy.TABLE_MINOR}</th>
          <th style="padding: 8px 12px;">${copy.TABLE_MAJOR}</th>
          <th style="padding: 8px 12px; text-align: right;">${copy.TABLE_FOUND}</th>
          <th style="padding: 8px 12px; text-align: right;">${copy.TABLE_FILLED}</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
    <p>${escapeHtml(copy.ACTION)}</p>
  `;

  return {
    from: fromAddress(),
    to: (Array.isArray(recipients) ? recipients : []).filter(Boolean).join(', '),
    subject: formatMessage(copy.SUBJECT, { rfqNumber }),
    text: [
      intro,
      ...items.map((item) => formatMessage(copy.TEXT_LINE, {
        minorCategory: item.minorCategory || MAILER_NOT_SPECIFIED,
        majorCategory: item.majorCategory || MAILER_NOT_SPECIFIED,
        minorMatched: item.minorMatched,
        target: item.target,
        majorFilled: item.majorFilled,
      })),
      '',
      copy.ACTION,
    ].join('\n'),
    html: wrapEmail('PROCUCEV ENTERPRISE', copy.HEADLINE, inner),
  };
}

async function sendRfqMinorShortfallEmail(params = {}) {
  const message = buildRfqMinorShortfallEmail(params);
  if (!message.to) return { sent: false, success: false, status: 'skipped', reason: 'no recipients configured' };
  return deliver(message, 'RFQ minor category shortfall alert');
}

// ── Vendor quote acknowledgement → vendor ────────────────────────────────────

function buildQuoteAcknowledgementEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfqNumber, rfqTitle, vendorName, quote = {}, cc, buyerEmail } = context;
  const buyerNormalized = buyerEmail ? String(buyerEmail).toLowerCase().trim() : null;
  const toNormalized = to ? String(to).toLowerCase().trim() : null;
  let resolvedCc = cc;
  if (resolvedCc) {
    const rawList = Array.isArray(resolvedCc) ? resolvedCc : String(resolvedCc).split(',');
    const seen = new Set();
    const list = [];
    for (const entry of rawList) {
      const trimmed = String(entry || '').trim();
      const lower = trimmed.toLowerCase();
      if (!trimmed || (buyerNormalized && lower === buyerNormalized) || (toNormalized && lower === toNormalized) || seen.has(lower)) {
        continue;
      }
      seen.add(lower);
      list.push(trimmed);
    }
    resolvedCc = list.length > 0 ? list.join(', ') : undefined;
  }
  const quoteCurrency = normalizeCurrencyCode(quote.currency || context.rfq?.currency || context.currency);
  const subject = `Quotation Received – RFQ ${rfqNumber}`;
  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>Your quotation for RFQ <strong>#${rfqNumber}</strong>${rfqTitle ? ` (${rfqTitle})` : ''} has been received and successfully recorded in Enterprise QUA.</p>
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('RFQ Number', rfqNumber)}
      ${row('Unit Price', quote.unitPrice != null ? formatCurrencyValue(quote.unitPrice, quoteCurrency) : '')}
      ${row('Total Price', quote.totalPrice != null ? formatCurrencyValue(quote.totalPrice, quoteCurrency) : '')}
      ${row('Lead Time', quote.leadTimeDays != null ? `${quote.leadTimeDays} days` : '')}
      ${row('Warranty', quote.warrantyYears != null ? `${quote.warrantyYears} year(s)` : '')}
      ${row('Payment Terms', quote.paymentTerms)}
      ${row('Remarks', quote.remarks)}
    </table>
    <p style="font-size: 13px; color: #64748b;">The buyer has been notified and your quotation is now available under Vendor Comparison.</p>
  `;

  return {
    from: vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    to,
    replyTo: vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    cc: resolvedCc || undefined,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Submission Confirmation', inner),
  };
}

async function sendQuoteAcknowledgementEmail(toOrParams, maybeContext) {
  return deliverVendor(
    asAutoReply(buildQuoteAcknowledgementEmail(toOrParams, maybeContext)),
    'quote acknowledgement email',
    { vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT }
  );
}

// ── Vendor quote failure notification → vendor (with buyer & support CC) ─────

function buildQuoteFailureEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfqNumber, rfqTitle, rfq, currency, currencyName, vendorName, reason, missingFields, cc } = context;
  const failCurrencyTag = getCurrencyHeaderTag(currency || rfq?.currency, currencyName || rfq?.currencyName);
  const subject = `Action Required – Quotation Could Not Be Processed for RFQ ${rfqNumber}`;
  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>We received your email response regarding RFQ <strong>#${rfqNumber}</strong>${rfqTitle ? ` (${rfqTitle})` : ''}, but your quotation could not be processed due to the following reason:</p>
    <div style="background: #fef2f2; border: 1px solid #f87171; color: #991b1b; padding: 12px; border-radius: 6px; margin: 16px 0;">
      <strong>Validation Issue:</strong> ${reason || (missingFields && missingFields.length ? `Missing required field(s): ${missingFields.join(', ')}` : 'Incomplete quotation details')}
    </div>
    <p><strong>Required Information:</strong></p>
    <ul style="color: #334155; line-height: 1.6;">
      <li><strong>Unit Price (${failCurrencyTag})*:</strong> A valid unit price greater than 0 is mandatory.</li>
      <li><strong>Lead Time (Days):</strong> Expected delivery timeline.</li>
      <li><strong>Warranty (Years):</strong> Warranty period if applicable.</li>
      <li><strong>Payment Terms:</strong> Accepted commercial payment terms.</li>
    </ul>
    <p style="font-size: 13px; color: #64748b;">Please reply to this email with the required quotation details or submit your quotation directly via the Procucev vendor portal.</p>
  `;

  return {
    from: vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    to,
    replyTo: vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    cc: cc || undefined,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Submission Notice', inner),
  };
}

async function sendQuoteFailureEmail(toOrParams, maybeContext) {
  return deliverVendor(
    asAutoReply(buildQuoteFailureEmail(toOrParams, maybeContext)),
    'quote failure notification email',
    { vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT }
  );
}

// ── Vendor credits exhausted notification → vendor ───────────────────────────

function buildVendorCreditsExhaustedEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfq = {}, rfqNumber, rfqTitle, vendorName, cc, upgradeUrl } = context;
  const targetRfqNumber = requireMailText(rfqNumber || rfq.rfqNumber, 'rfqNumber', 'Vendor credits exhausted notice');
  const targetTitle = rfqTitle || rfq.title || MAILER_NOT_SPECIFIED;
  const portalUpgradeLink = upgradeUrl || vendorUpgradeUrl();

  const items = Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 0
    ? rfq.extractedEntities
    : Array.isArray(rfq.items) && rfq.items.length > 0
      ? rfq.items
      : Array.isArray(rfq.lineItems)
        ? rfq.lineItems
        : [];

  const itemRows = items
    .slice(0, 15)
    .map(
      (it, idx) =>
        `<tr>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; font-weight: 600; color: #0f172a;">${idx + 1}. ${it.itemName || it.name || MAILER_NOT_SPECIFIED}${it.technicalSpecs || it.specifications || it.specs || it.description ? `<br/><span style="font-weight: normal; font-size: 11px; color: #64748b;">Specs: ${it.technicalSpecs || it.specifications || it.specs || it.description}</span>` : ''}</td>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center; font-weight: bold; color: #1e293b;">${itemQuantityText(it)}</td>
          <td style="padding: 8px 10px; border: 1px solid #cbd5e1; font-size: 12px; color: #475569;">${it.deliveryLocation || it.location || rfq.deliveryLocation || '-'}</td>
        </tr>`
    )
    .join('');

  const rfqCurrency = normalizeCurrencyCode(rfq.currency);
  const rfqCurrencySymbol = getCurrencySymbol(rfqCurrency);
  const rfqCurrencyTag = getCurrencyHeaderTag(rfqCurrency, rfq.currencyName);
  const rfqCurrencyZeroPrefix = rfqCurrencySymbol !== rfqCurrency ? rfqCurrencySymbol : `${rfqCurrency} `;
  const budgetFormatted = rfq.budget != null && rfq.budget !== '' ? formatCurrencyValue(Number(rfq.budget), rfqCurrency) : null;
  const subject = `Action Required – ${VENDOR_FREE_CREDITS_LIMIT} Free Quotation Credits Exhausted for RFQ #${targetRfqNumber}`;

  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>We received your email quotation response regarding RFQ <strong>#${targetRfqNumber}</strong> (${targetTitle}).</p>
    
    <div style="background: #fffbeb; border: 1px solid #f59e0b; color: #92400e; padding: 14px; border-radius: 6px; margin: 16px 0;">
      <strong>Notice: Free Quotation Credits Exhausted</strong><br/>
      Your <strong>${VENDOR_FREE_CREDITS_LIMIT} free RFQ quotation credits</strong> have been fully used. In accordance with Enterprise QUA procurement policies, an active subscription plan is required to continue submitting quotations and creating bids.
    </div>

    <h3 style="font-size: 14px; margin: 16px 0 8px 0; color: #0f172a; text-transform: uppercase;">Relevant Current RFQ Details</h3>
    <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; background: #f8fafc;">
      ${row('RFQ Number', targetRfqNumber)}
      ${row('Requirement', targetTitle)}
      ${row('Category', rfq.category)}
      ${row('Target Delivery Date', rfq.targetDeliveryDate || rfq.deadline)}
      ${row('Delivery Location', rfq.deliveryLocation)}
      ${budgetFormatted ? row('Estimated Budget', budgetFormatted) : ''}
    </table>

    ${
      itemRows
        ? `<h4 style="font-size: 12px; margin: 0 0 6px 0; color: #475569; text-transform: uppercase;">Requested Line Items</h4>
           <table style="width: 100%; border-collapse: collapse; margin-bottom: 16px; font-size: 12px;">
             <thead><tr style="background: #f1f5f9; text-align: left;">
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1;">Item Description</th>
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1; text-align: center;">Quantity</th>
               <th style="padding: 8px 10px; border: 1px solid #cbd5e1;">Location</th>
             </tr></thead>
             <tbody>${itemRows}</tbody>
           </table>`
        : ''
    }

    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px; margin: 16px 0;">
      <h4 style="margin: 0 0 8px 0; color: #0f172a; font-size: 13px;">Mandatory Information Required for Quotation</h4>
      <p style="margin: 0 0 8px 0; font-size: 12px; color: #475569;">When you upgrade and submit your quotation, please ensure the following mandatory details are provided:</p>
      <ul style="margin: 0; padding-left: 20px; font-size: 12px; color: #334155; line-height: 1.6;">
        <li><strong>Unit Price (${rfqCurrencyTag})*</strong> — <span style="color: #b91c1c; font-weight: bold;">Mandatory</span>: Quoted unit rate (must be greater than ${rfqCurrencyZeroPrefix}0) for each line item.</li>
        <li><strong>Lead Time (Days)</strong> — Expected delivery timeline from PO issuance.</li>
        <li><strong>Warranty (Years)</strong> — Product/service warranty coverage.</li>
        <li><strong>Payment Terms</strong> — Commercial terms (e.g., Net 30, Advance).</li>
        <li><strong>Remarks</strong> — Technical compliance, delivery terms, or scope notes.</li>
      </ul>
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${portalUpgradeLink}" style="background: #0284c7; color: #ffffff; padding: 14px 28px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px; box-shadow: 0 2px 4px rgba(0,0,0,0.1);">
        Click Here to Go to Portal and Upgrade Plan
      </a>
      <p style="margin: 8px 0 0 0; font-size: 12px; color: #64748b;">Or visit: <a href="${portalUpgradeLink}" style="color: #0284c7;">${portalUpgradeLink}</a></p>
    </div>

    <p style="font-size: 12px; color: #64748b;">
      <em>Please note: No bid has been created from your reply. Once your subscription plan is active on the vendor portal, your quotation can be processed and forwarded to the buyer.</em>
    </p>
  `;

  return {
    from: vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    to,
    replyTo: vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    cc: cc || undefined,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Free Quotation Credits Exhausted', inner),
  };
}

async function sendVendorCreditsExhaustedEmail(toOrParams, maybeContext) {
  return deliverVendor(
    asAutoReply(buildVendorCreditsExhaustedEmail(toOrParams, maybeContext)),
    'vendor credits exhausted email',
    { vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT }
  );
}

// ── Vendor quote → owning buyer ─────────────────────────────────────────────

function formatAttachmentSize(bytes) {
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return '';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(num) / Math.log(k));
  return parseFloat((num / Math.pow(k, i)).toFixed(1)) + ' ' + (sizes[i] || 'B');
}

function formatSubmissionDate(dateStr) {
  try {
    const d = new Date(dateStr);
    if (isNaN(d.getTime())) return String(dateStr);
    return (
      d.toLocaleString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }) + ' IST'
    );
  } catch {
    return String(dateStr);
  }
}

function formatCurrency(val, currencyCode) {
  if (val == null || val === '') return null;
  const num = Number(val);
  if (Number.isFinite(num)) {
    return formatCurrencyValue(num, currencyCode);
  }
  return String(val);
}

function buildLineItemsBreakdownHtml(rfq = {}, quote = {}) {
  const quoteCurrency = normalizeCurrencyCode(quote.currency || rfq.currency);
  const itemQuotes = Array.isArray(quote.lineItemQuotes) && quote.lineItemQuotes.length > 0
    ? quote.lineItemQuotes
    : [];

  const entityMap = new Map();
  if (Array.isArray(rfq.extractedEntities)) {
    rfq.extractedEntities.forEach((ent) => {
      if (ent && ent.id) entityMap.set(ent.id, ent);
    });
  }

  if (itemQuotes.length > 0) {
    return `
      <div style="margin: 20px 0;">
        <h4 style="margin: 0 0 10px 0; font-size: 13px; color: #0f172a; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #e2e8f0; padding-bottom: 6px;">
          Line Item Breakdown (${itemQuotes.length} ${itemQuotes.length === 1 ? 'Item' : 'Items'})
        </h4>
        <table style="width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 12px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px;">
          <thead>
            <tr style="background: #f1f5f9; color: #334155; border-bottom: 2px solid #cbd5e1;">
              <th style="padding: 8px 10px; text-align: left; width: 28px;">#</th>
              <th style="padding: 8px 10px; text-align: left;">Item Description</th>
              <th style="padding: 8px 10px; text-align: center;">Qty</th>
              <th style="padding: 8px 10px; text-align: right;">Unit Price</th>
              <th style="padding: 8px 10px; text-align: right;">Total Price</th>
            </tr>
          </thead>
          <tbody>
            ${itemQuotes.map((item, idx) => {
              const ent = (item.lineItemId && entityMap.get(item.lineItemId)) || {};
              const name = item.itemName || item.description || ent.itemName || ent.name || `Line Item ${idx + 1}`;
              const qty = (item.quantity != null ? item.quantity : ent.quantity) ?? MAILER_NOT_SPECIFIED;
              const uom = item.unit || item.uom || ent.unit || ent.uom || '';
              const specs = item.technicalSpecs || item.specs || ent.technicalSpecs || ent.specs || '';
              const brand = item.brand || ent.brand || '';
              const isUnquotedItem = item.isQuoted === false || item.unitPrice == null || Number(item.unitPrice) === 0;
              const unitPriceFormatted = isUnquotedItem ? 'NA' : formatCurrency(item.unitPrice, quoteCurrency);
              const totalPriceFormatted = isUnquotedItem || item.totalPrice == null ? 'NA' : formatCurrency(item.totalPrice, quoteCurrency);

              return `
                <tr style="border-bottom: 1px solid #e2e8f0; ${idx % 2 === 1 ? 'background: #f8fafc;' : ''}">
                  <td style="padding: 8px 10px; font-weight: 600; color: #64748b;">${idx + 1}</td>
                  <td style="padding: 8px 10px;">
                    <div style="font-weight: 600; color: #0f172a;">${escapeHtml(name)}</div>
                    ${specs ? `<div style="font-size: 11px; color: #64748b; margin-top: 2px;">Spec: ${escapeHtml(specs)}</div>` : ''}
                    ${brand ? `<div style="font-size: 11px; color: #0284c7; margin-top: 1px;">Brand: ${escapeHtml(brand)}</div>` : ''}
                  </td>
                  <td style="padding: 8px 10px; text-align: center; color: #334155; white-space: nowrap;">
                    ${qty} ${escapeHtml(uom)}
                  </td>
                  <td style="padding: 8px 10px; text-align: right; color: #0f172a; font-weight: 500; white-space: nowrap;">
                    ${unitPriceFormatted}
                  </td>
                  <td style="padding: 8px 10px; text-align: right; color: #0f172a; font-weight: 700; white-space: nowrap;">
                    ${totalPriceFormatted}
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
          ${quote.totalPrice != null ? `
            <tfoot>
              <tr style="background: #f8fafc; font-weight: bold; border-top: 2px solid #cbd5e1;">
                <td colspan="4" style="padding: 8px 10px; text-align: right; color: #334155;">Total Quoted Amount:</td>
                <td style="padding: 8px 10px; text-align: right; color: #0f172a; font-size: 13px;">
                  ${formatCurrency(quote.totalPrice, quoteCurrency)}
                </td>
              </tr>
            </tfoot>
          ` : ''}
        </table>
      </div>
    `;
  }

  if (Array.isArray(rfq.extractedEntities) && rfq.extractedEntities.length > 1) {
    return `
      <div style="margin: 20px 0;">
        <h4 style="margin: 0 0 10px 0; font-size: 13px; color: #0f172a; text-transform: uppercase; letter-spacing: 0.5px; border-bottom: 2px solid #e2e8f0; padding-bottom: 6px;">
          Requested Line Items (${rfq.extractedEntities.length} Items)
        </h4>
        <table style="width: 100%; border-collapse: collapse; margin-top: 8px; font-size: 12px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 6px;">
          <thead>
            <tr style="background: #f1f5f9; color: #334155; border-bottom: 2px solid #cbd5e1;">
              <th style="padding: 8px 10px; text-align: left; width: 28px;">#</th>
              <th style="padding: 8px 10px; text-align: left;">Item & Specifications</th>
              <th style="padding: 8px 10px; text-align: center;">Qty</th>
              <th style="padding: 8px 10px; text-align: left;">Category</th>
            </tr>
          </thead>
          <tbody>
            ${rfq.extractedEntities.map((item, idx) => `
              <tr style="border-bottom: 1px solid #e2e8f0; ${idx % 2 === 1 ? 'background: #f8fafc;' : ''}">
                <td style="padding: 8px 10px; font-weight: 600; color: #64748b;">${idx + 1}</td>
                <td style="padding: 8px 10px;">
                  <div style="font-weight: 600; color: #0f172a;">${escapeHtml(item.itemName || item.name || `Item ${idx + 1}`)}</div>
                  ${item.technicalSpecs || item.specs ? `<div style="font-size: 11px; color: #64748b; margin-top: 2px;">Spec: ${escapeHtml(item.technicalSpecs || item.specs)}</div>` : ''}
                </td>
                <td style="padding: 8px 10px; text-align: center; color: #334155; white-space: nowrap;">
                  ${escapeHtml(itemQuantityText(item))}
                </td>
                <td style="padding: 8px 10px; color: #64748b;">
                  ${escapeHtml(item.category || item.majorCategory || '-')}
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    `;
  }

  return '';
}

function buildQuoteAttachmentsHtml(quote) {
  if (!quote || !Array.isArray(quote.attachments) || quote.attachments.length === 0) {
    return '';
  }
  return quote.attachments
    .map((att) => {
      const name = escapeHtml((att && (att.fileName || att.name)) || MAILER_NOT_SPECIFIED);
      const sizeStr = formatAttachmentSize(att && (att.size ?? att.sizeBytes));
      return `<span style="display: inline-block; background: #e0f2fe; color: #0369a1; padding: 3px 8px; border-radius: 4px; font-size: 12px; font-weight: 600; margin: 2px 4px 2px 0;">📎 ${name}${sizeStr ? ` (${sizeStr})` : ''}</span>`;
    })
    .join(' ');
}

function buildQuoteReceivedEmail(to, { rfq = {}, quote = {}, recipientName }) {
  const isEmailSource = rfq.source === 'email' || rfq.source === 'email_gateway' || rfq.source === 'inbound_email';
  const isV0 =
    rfq.sourcingMode === 'mode_0' ||
    rfq.sourcingMode === 'v0' ||
    rfq.sourcingMode === 'version_0' ||
    rfq.version === 0 ||
    rfq.version === '0' ||
    rfq.version === 'v0' ||
    rfq.version === 'Version 0' ||
    String(rfq.sourcingMode || '').toLowerCase().includes('version 0') ||
    String(rfq.sourcingMode || '').toLowerCase().includes('mode_0') ||
    String(rfq.sourcingModeName || '').toLowerCase().includes('version 0');
  const windowEndMs = resolveRfqBiddingWindowEndMs(rfq);
  const isWithin48h = !isEmailSource && !isV0 && (windowEndMs > 0 ? Date.now() < windowEndMs : Boolean(rfq.quotesHidden));
  const isSealed = isWithin48h && !isRfqConcluded(rfq);

  const frontendUrl = getPublicFrontendUrl();
  const matrixUrl = `${frontendUrl}/buyer/quote-matrix?rfq=${encodeURIComponent(rfq.rfqNumber || rfq.id || '')}`;
  const rfqDetailsUrl = `${frontendUrl}/buyer/rfq-details?rfq=${encodeURIComponent(rfq.rfqNumber || rfq.id || '')}`;

  const { isMode3SourcingMode } = require('../config/constants');
  const { isVendorOwnedByRfqBuyer } = require('./blindRedaction');
  const isMode3 = isMode3SourcingMode(rfq);
  const isQuoteVendorOwnedByBuyer = isVendorOwnedByRfqBuyer(quote, rfq);
  const shouldMaskQuoteVendor = (isV0 || isMode3) && !isQuoteVendorOwnedByBuyer;
  const displayQuoteVendorName = shouldMaskQuoteVendor ? 'Procucev Verified Vendor' : quote.vendorName;
  const attachmentsHtml = shouldMaskQuoteVendor ? '' : buildQuoteAttachmentsHtml(quote);

  if (isSealed) {
    const unsealDateStr = windowEndMs > 0
      ? new Date(windowEndMs).toLocaleString('en-IN')
      : 'in 48 hours';

    const inner = `
      <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
      <p>${displayQuoteVendorName ? `<strong>${displayQuoteVendorName}</strong> has` : 'A vendor has'} submitted a quotation against your RFQ.</p>
      <div style="background: #fffbeb; border: 1px solid #fde68a; border-radius: 8px; padding: 14px 16px; margin: 16px 0;">
        <p style="margin: 0 0 6px 0; color: #92400e; font-weight: bold; font-size: 13px;">
          🔒 Commercial Bid Details Sealed (48-Hour Bidding Period Active)
        </p>
        <p style="margin: 0 0 6px 0; font-size: 12px; color: #78350f; line-height: 1.5;">
          In accordance with Enterprise QUA procurement policies, commercial bid details (pricing, payment terms, and delivery specifications) remain strictly sealed and hidden from the buyer side for <strong>48 hours</strong> after RFQ release to preserve bidding integrity.
        </p>
        <p style="margin: 0; font-size: 11px; color: #b45309; font-weight: 600;">
          ⏰ Unseals on: ${unsealDateStr} (or upon official RFQ closure)
        </p>
      </div>
      <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
        ${row('RFQ Number', rfq.rfqNumber)}
        ${row('Requirement', rfq.title)}
        ${row('Vendor', displayQuoteVendorName)}
        ${row('Vendor Category', quote.vendorCategory)}
        ${row('Submission Status', 'Quotation Received & Sealed')}
        ${row('Commercial Details', 'Hidden for 48 hours (bidding integrity window)')}
        ${attachmentsHtml ? row('Bid Documents', attachmentsHtml) : ''}
      </table>
      <div style="margin: 24px 0 16px 0; text-align: center;">
        <a href="${rfqDetailsUrl}" style="background-color: #0284c7; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
          View RFQ Details →
        </a>
      </div>
      <p style="font-size: 12px; color: #64748b; text-align: center; margin: 0 0 16px 0;">Full quotation details will become visible after the 48-hour period concludes.</p>
    `;

    return {
      from: fromAddress(),
      to,
      subject: `New quote on ${rfq.rfqNumber}${displayQuoteVendorName ? ` from ${displayQuoteVendorName}` : ''} (Sealed for 48h)`,
      html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Received (Sealed)', inner),
    };
  }

  const lineItemsHtml = buildLineItemsBreakdownHtml(rfq, quote);
  const quoteCurrency = normalizeCurrencyCode(quote.currency || rfq.currency);

  const inner = `
    <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
    <p>${displayQuoteVendorName ? `<strong>${displayQuoteVendorName}</strong> has` : 'A vendor has'} submitted a quotation against your RFQ.</p>
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('RFQ Number', rfq.rfqNumber)}
      ${row('Requirement', rfq.title)}
      ${row('Vendor', displayQuoteVendorName)}
      ${row('Vendor Category', quote.vendorCategory)}
      ${row('Unit price', quote.unitPrice != null ? formatCurrencyValue(quote.unitPrice, quoteCurrency) : null)}
      ${row('Total price', quote.totalPrice != null ? formatCurrencyValue(quote.totalPrice, quoteCurrency) : null)}
      ${row('Lead time (days)', quote.leadTimeDays ? quote.leadTimeDays : null)}
      ${row('Payment terms', quote.paymentTerms)}
      ${row('Warranty (years)', quote.warrantyYears ? quote.warrantyYears : null)}
      ${row('Compliance Status', quote.complianceStatus)}
      ${row('AI Match Score', quote.aiMatchScore != null ? `${quote.aiMatchScore}%` : null)}
      ${row('Remarks', quote.remarks)}
      ${row('Submitted At', quote.submittedAt ? formatSubmissionDate(quote.submittedAt) : null)}
      ${attachmentsHtml ? row('Bid Documents', attachmentsHtml) : ''}
    </table>
    ${lineItemsHtml}
    <div style="margin: 24px 0 16px 0; text-align: center;">
      <a href="${matrixUrl}" style="background-color: #0284c7; color: #ffffff; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
        Open Quote Matrix & Compare Bids →
      </a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center; margin: 0 0 16px 0;">
      Or track this requisition in the <a href="${rfqDetailsUrl}" style="color: #0284c7; text-decoration: underline;">RFQ Management Console</a>
    </p>
  `;

  return {
    from: fromAddress(),
    to,
    subject: `New quote on ${rfq.rfqNumber}${displayQuoteVendorName ? ` from ${displayQuoteVendorName}` : ''}`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Received', inner),
  };
}

async function sendQuoteReceivedEmail(to, context) {
  // Sent from the dedicated quote-alert mailbox when configured, falling back
  // to the buyer mailbox and the rest of the chain instead of failing outright.
  return routeDelivery(buildQuoteReceivedEmail(to, context), 'quote-received email', {
    channel: DELIVERY_CHANNEL.QUOTE_ALERT,
  });
}

// ── RFQ Final Comparison & Closure email → owning buyer ─────────────────────

function buildRfqFinalComparisonEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfq = {}, quotes = [], recipientName, comparisonUrl } = context;
  const rfqNumber = requireMailText(rfq.rfqNumber, 'rfq.rfqNumber', 'RFQ comparison notice');
  const rfqTitle = rfq.title || MAILER_NOT_SPECIFIED;
  const rfqCurrency = normalizeCurrencyCode(rfq.currency);
  const rfqCurrencyTag = getCurrencyHeaderTag(rfqCurrency, rfq.currencyName);
  const quotesList = Array.isArray(quotes) && quotes.length > 0 ? quotes : (Array.isArray(rfq.quotes) ? rfq.quotes : []);
  const base = getPublicFrontendUrl();
  const isMode0 = normalizeSourcingMode(rfq.sourcingMode) === RFQ_MODES.MODE_0;
  const mode0DirectFrom = isMode0 ? vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }) : '';
  const mode0BuyerReplyTo = isMode0 ? (emailGatewayAddress() || fromAddress() || undefined) : undefined;

  if (isMode0) {
    const portalDetailsUrl = `${base}/buyer/rfq-details?rfq=${encodeURIComponent(rfqNumber)}`;
    const quoteCount = quotesList.length;
    const mode0Subject = `RFQ Closure & Quotation Summary – RFQ #${rfqNumber}`;
    const mode0Inner = `
      <p>${recipientName ? `Dear <strong>${escapeHtml(recipientName)}</strong>,` : 'Hello,'}</p>
      <p>The bidding window for RFQ <strong>#${escapeHtml(rfqNumber)}</strong> (${escapeHtml(rfqTitle)}) has completed, and the sourcing requisition is officially closed.</p>

      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 14px; margin: 16px 0;">
        <table style="width: 100%; border-collapse: collapse;">
          ${row('RFQ Number', rfqNumber)}
          ${row('Requirement', rfqTitle)}
          ${row('Category', rfq.category || '-')}
          ${row('Currency', rfqCurrencyTag)}
          ${row('Delivery Location', rfq.deliveryLocation || '-')}
          ${row('Status', 'Closed')}
          ${row('Number of Quotations', `${quoteCount}`)}
        </table>
      </div>

      ${quoteCount > 0 ? `
        <div style="background: #eff6ff; border: 1px solid #bfdbfe; color: #1e3a8a; padding: 14px 16px; border-radius: 6px; margin: 16px 0; font-size: 13px; line-height: 1.5;">
          <strong>${quoteCount} quotation${quoteCount === 1 ? '' : 's'} received.</strong> Please log in to the Procucev Buyer Portal to see the vendor details.
        </div>
      ` : `
        <div style="background: #fffbeb; border: 1px solid #fef3c7; color: #92400e; padding: 12px; border-radius: 6px; margin: 16px 0;">
          No vendor quotations were submitted during the bidding window for this RFQ.
        </div>
      `}

      <div style="text-align: center; margin: 24px 0;">
        <a href="${portalDetailsUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">Log in to Portal to See Vendor Details</a>
      </div>
      <p style="font-size: 12px; color: #64748b; text-align: center;">Please sign in to your Procucev Buyer Portal to view the vendor details for this RFQ.</p>
    `;

    return {
      from: mode0DirectFrom || fromAddress(),
      to,
      ...(mode0BuyerReplyTo ? { replyTo: mode0BuyerReplyTo } : {}),
      subject: mode0Subject,
      html: wrapEmail('PROCUCEV ENTERPRISE', 'RFQ Closure Summary', mode0Inner),
    };
  }

  const resolvedUrl = comparisonUrl || `${base}/buyer/quote-matrix?rfq=${encodeURIComponent(rfqNumber)}`;

  const { partitionAndRankQuotes } = require('./partialQuoteHelper');
  const { isMode3SourcingMode } = require('../config/constants');
  const { isVendorOwnedByRfqBuyer } = require('./blindRedaction');
  const isMode3Blind = isMode3SourcingMode(rfq);
  const { orderedQuotes } = partitionAndRankQuotes(rfq, quotesList);
  const maskedQuotesForExcel = isMode3Blind
    ? orderedQuotes.map((entry, idx) =>
        isVendorOwnedByRfqBuyer(entry.quote, rfq)
          ? entry.quote
          : { ...entry.quote, maskedVendorName: `Procucev Verified Vendor #${idx + 1}` }
      )
    : quotesList;
  const quotesRows = orderedQuotes.map((entry, idx) => {
    const q = entry.quote;
    const isLowest = entry.rank === 1 && !entry.completeness?.isPartialQuote && !entry.hasMissingGst;
    const isPartial = Boolean(entry.completeness?.isPartialQuote);
    const isGstPending = Boolean(entry.hasMissingGst);
    const isOwnVendor = isVendorOwnedByRfqBuyer(q, rfq);
    const displayVendorName = (isMode3Blind && !isOwnVendor)
      ? `Procucev Verified Vendor #${idx + 1}`
      : (q.vendorName || MAILER_NOT_SPECIFIED);
    const attachmentsHtml = (isMode3Blind && !isOwnVendor) ? '' : buildQuoteAttachmentsHtml(q);
    const badgeHtml = isLowest
      ? '<span style="background: #16a34a; color: white; font-size: 10px; font-weight: bold; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">Lowest Bid (L1)</span>'
      : isGstPending
      ? '<span style="background: #d97706; color: white; font-size: 10px; font-weight: bold; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">Not Ranked — GST Pending (NM)</span>'
      : isPartial
      ? '<span style="background: #64748b; color: white; font-size: 10px; font-weight: bold; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">Not Ranked (Partial)</span>'
      : entry.rank > 1
      ? `<span style="background: #0284c7; color: white; font-size: 10px; font-weight: bold; padding: 2px 6px; border-radius: 4px; margin-left: 6px;">L${entry.rank}</span>`
      : '';
    const displayPrice = entry.totals?.totalAmount > 0 ? entry.totals.totalAmount : q.unitPrice;
    return `
      <tr style="border-bottom: 1px solid #e2e8f0; ${isLowest ? 'background: #f0fdf4;' : ''}">
        <td style="padding: 10px; font-size: 13px; font-weight: 600; color: #0f172a;">
          ${idx + 1}. ${displayVendorName}
          ${badgeHtml}
        </td>
        <td style="padding: 10px; font-size: 13px; font-weight: bold; color: #1e293b;">${displayPrice != null ? formatCurrencyValue(displayPrice, rfqCurrency) : '-'}</td>
        <td style="padding: 10px; font-size: 13px; color: #334155;">${q.leadTimeDays != null ? `${q.leadTimeDays} days` : '-'}</td>
        <td style="padding: 10px; font-size: 13px; color: #334155;">${q.warrantyYears != null ? `${q.warrantyYears} yr(s)` : '-'}</td>
        <td style="padding: 10px; font-size: 13px; color: #334155;">${q.aiMatchScore != null ? `${q.aiMatchScore}%` : '-'}</td>
        <td style="padding: 10px; font-size: 12px; color: #475569;">${q.complianceStatus || MAILER_NOT_SPECIFIED}</td>
        <td style="padding: 10px; font-size: 12px; color: #475569;">${attachmentsHtml || '-'}</td>
      </tr>
    `;
  }).join('');

  const excelAttachments = buildComparisonExcelAttachments(
    { ...rfq, currency: rfqCurrency },
    maskedQuotesForExcel,
    { maskVendorNames: isMode3Blind }
  );

  const subject = `Final RFQ Comparison & Closure Summary – RFQ #${rfqNumber}`;
  const inner = `
    <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
    <p>The bidding window for RFQ <strong>#${rfqNumber}</strong> (${rfqTitle}) has completed, and the sourcing requisition is officially closed.</p>
    
    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 14px; margin: 16px 0;">
      <table style="width: 100%; border-collapse: collapse;">
        ${row('RFQ Number', rfqNumber)}
        ${row('Requirement', rfqTitle)}
        ${row('Category', rfq.category || '-')}
        ${row('Currency', rfqCurrencyTag)}
        ${row('Delivery Location', rfq.deliveryLocation || '-')}
        ${row('Status', 'Closed / Ready for Evaluation')}
        ${row('Total Quotes Received', `${quotesList.length} quote(s)`)}
      </table>
    </div>

    ${quotesList.length > 0 ? `
      <h3 style="font-size: 14px; margin: 20px 0 10px 0; color: #0f172a; text-transform: uppercase;">Quotation Comparison Matrix</h3>
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 13px;">
        <thead>
          <tr style="background: #f1f5f9; text-align: left; font-size: 11px; text-transform: uppercase; color: #475569;">
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Vendor</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Unit Price (${rfqCurrencyTag})</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Lead Time</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Warranty</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">AI Match</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Compliance</th>
            <th style="padding: 10px; border-bottom: 2px solid #cbd5e1;">Bid Documents</th>
          </tr>
        </thead>
        <tbody>
          ${quotesRows}
        </tbody>
      </table>
      ${excelAttachments.length > 0 ? `
        <div style="background: #f0fdf4; border: 1px solid #bbf7d0; border-radius: 6px; padding: 12px 14px; margin: 0 0 16px 0; font-size: 12px; color: #166534;">
          <strong>Attached Comparison Workbooks (${rfqCurrency}):</strong>
          <ul style="margin: 6px 0 0 0; padding-left: 18px;">
            <li><strong>${escapeHtml(excelAttachments[0].filename)}</strong> — Item-wise Warranty &amp; Lead Time per line item</li>
            <li><strong>${escapeHtml(excelAttachments[1].filename)}</strong> — Entire-RFQ single Warranty &amp; Lead Time summary per vendor</li>
          </ul>
        </div>
      ` : ''}
    ` : `
      <div style="background: #fffbeb; border: 1px solid #fef3c7; color: #92400e; padding: 12px; border-radius: 6px; margin: 16px 0;">
        No vendor quotations were submitted during the bidding window for this RFQ.
      </div>
    `}

    <div style="text-align: center; margin: 24px 0;">
      <a href="${resolvedUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">Open Comparison Matrix in Buyer Portal</a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center;">Sign in to your Procucev Buyer Portal to view detailed line-item quotes, audit logs, and approve Pre-Purchase Orders.</p>
  `;

  return {
    from: fromAddress(),
    to,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'RFQ Final Comparison & Closure', inner),
    ...(excelAttachments.length > 0 ? { attachments: excelAttachments } : {}),
  };
}

async function sendRfqFinalComparisonEmail(toOrParams, maybeContext) {
  const message = buildRfqFinalComparisonEmail(toOrParams, maybeContext);
  const { context } = normalizeToAndContext(toOrParams, maybeContext);
  const isMode0 = normalizeSourcingMode(context?.rfq?.sourcingMode) === RFQ_MODES.MODE_0;
  if (isMode0 && vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT })) {
    return deliverVendor(message, 'RFQ final comparison email', {
      vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT,
    });
  }
  return deliver(message, 'RFQ final comparison email');
}

// ── RFQ Auto-Closure Immediate Acknowledgement email → owning buyer ─────────

function buildRfqAutoClosureAcknowledgementEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfq = {}, quotesCount, recipientName } = context;
  if (!rfq.rfqNumber) {
    throw new Error('RFQ auto-closure acknowledgement requires rfq.rfqNumber before sending.');
  }
  requireMailCount(quotesCount, 'quotesCount', 'RFQ auto-closure acknowledgement');
  const rfqNumber = rfq.rfqNumber;
  const rfqTitle = rfq.title || MAILER_NOT_SPECIFIED;
  const subject = `All Invited Vendors Quoted – RFQ #${rfqNumber} Automatically Closed`;

  const inner = `
    <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
    <p>Good news! All invited vendors have successfully submitted valid quotations for RFQ <strong>#${rfqNumber}</strong> (<em>${rfqTitle}</em>) before the deadline.</p>
    
    <div style="background: #f0fdf4; border: 1px solid #86efac; color: #166534; padding: 14px; border-radius: 6px; margin: 16px 0;">
      <strong>✓ 100% Vendor Participation Achieved — RFQ Closed Automatically</strong><br/>
      Total <strong>${quotesCount}</strong> valid quote(s) have been received. In accordance with autonomous procurement workflow rules, this RFQ has been closed immediately to preserve bidding integrity.
    </div>

    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 14px; margin: 16px 0;">
      <table style="width: 100%; border-collapse: collapse;">
        ${row('RFQ Number', rfqNumber)}
        ${row('Requirement', rfqTitle)}
        ${row('Category', rfq.category || '-')}
        ${row('Delivery Location', rfq.deliveryLocation || '-')}
        ${row('Total Bids Received', `${quotesCount} vendor(s)`)}
        ${row('Status', 'Closed & Sealed')}
      </table>
    </div>

    <p style="color: #334155; font-size: 13px;">
      ⏳ <strong>Comparison Notification:</strong> Your comprehensive quotation comparison matrix and SMS summary are being compiled and will be delivered to your inbox and mobile in <strong>5 minutes</strong>.
    </p>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${getPublicFrontendUrl()}/buyer/rfq-details?rfq=${encodeURIComponent(rfqNumber)}" style="background: #16a34a; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">View RFQ Status in Portal</a>
    </div>
  `;

  return {
    from: fromAddress(),
    to,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'RFQ Auto-Closure Notice', inner),
  };
}

async function sendRfqAutoClosureAcknowledgementEmail(toOrParams, maybeContext) {
  return deliver(buildRfqAutoClosureAcknowledgementEmail(toOrParams, maybeContext), 'RFQ auto-closure acknowledgement email');
}

// ── Complex RFQ (>10 items) Portal Redirection Email → vendor ───────────────

function buildComplexRfqPortalRedirectEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfq = {}, vendorName, itemCount: suppliedItemCount, cc } = context;
  if (!rfq.rfqNumber) {
    throw new Error('Complex RFQ portal redirect requires rfq.rfqNumber before sending.');
  }
  // Prefer the caller's count, then the stored line items. Never a fixed number.
  const itemCount = requireMailCount(
    suppliedItemCount !== undefined ? suppliedItemCount : (Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities.length : undefined),
    'itemCount',
    'Complex RFQ portal redirect'
  );
  const rfqNumber = rfq.rfqNumber;
  const rfqTitle = rfq.title || MAILER_NOT_SPECIFIED;
  const base = getPublicFrontendUrl();
  const portalUrl = `${base}/vendor/quotation-form?opportunity=${encodeURIComponent(rfqNumber)}`;
  const subject = `Portal Bidding Required for RFQ #${rfqNumber} (${itemCount} Items)`;

  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>We received your email quotation submission for RFQ <strong>#${rfqNumber}</strong> (<em>${rfqTitle}</em>).</p>
    
    <div style="background: #eff6ff; border: 1px solid #93c5fd; color: #1e40af; padding: 14px; border-radius: 6px; margin: 16px 0;">
      <strong>Notice: Complex RFQ Sourcing Requirement (${itemCount} Line Items)</strong><br/>
      For procurement requisitions with more than 10 line items, bids must be submitted directly through the Procucev Vendor Portal to ensure precise item-wise pricing, tax computation, and specification compliance.
    </div>

    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 14px; margin: 16px 0;">
      <h4 style="margin: 0 0 8px 0; color: #0f172a; font-size: 13px;">Simple Steps to Submit Your Bid:</h4>
      <ol style="margin: 0; padding-left: 20px; color: #334155; font-size: 13px; line-height: 1.6;">
        <li>Log in to the <strong>Procucev Vendor Portal</strong> using the button below.</li>
        <li>Download the pre-filled <strong>RFQ Excel Spreadsheet</strong> with all ${itemCount} items.</li>
        <li>Enter your item-wise unit rates, taxes, and lead times in the Excel sheet.</li>
        <li>Upload the priced Excel file and attach any supporting compliance/catalogue documents.</li>
      </ol>
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${portalUrl}" style="background: #2563eb; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">Open Vendor Portal & Submit Bid</a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center;">If you have any questions, please reply directly or access the clarification desk on the portal.</p>
  `;

  const directFrom = vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT });
  const directReplyTo = vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT });
  return {
    from: directFrom || fromAddress(),
    to,
    ...(directReplyTo ? { replyTo: directReplyTo } : {}),
    cc: cc || undefined,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Portal Bidding Required', inner),
  };
}

async function sendComplexRfqPortalRedirectEmail(toOrParams, maybeContext) {
  const message = asAutoReply(buildComplexRfqPortalRedirectEmail(toOrParams, maybeContext));
  if (vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT })) {
    return deliverVendor(message, 'Complex RFQ portal redirect email', {
      vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT,
    });
  }
  return deliver(message, 'Complex RFQ portal redirect email');
}

// ── Missing / Invalid GST Acknowledgement → vendor (email quote) ─────────────

function buildMissingGstAcknowledgementEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const {
    rfq = {},
    rfqNumber,
    rfqTitle,
    vendorName,
    missingItems = [],
    inReplyTo,
    references,
    subjectPrefix,
  } = context;
  const targetRfqNumber = requireMailText(rfqNumber || rfq.rfqNumber, 'rfqNumber', 'Missing GST acknowledgement');
  const targetRfqTitle = String(rfqTitle || rfq.title || '').trim();
  const displayVendor = String(vendorName || 'Vendor').trim();
  const heading = targetRfqTitle ? `${targetRfqNumber} — ${targetRfqTitle}` : targetRfqNumber;
  const subject = subjectPrefix
    ? `${subjectPrefix} Action Required: Complete RFQ & GST Details — ${targetRfqNumber}`
    : `Action Required: Complete RFQ & GST Details — ${targetRfqNumber}`;

  const itemRowsHtml = (Array.isArray(missingItems) ? missingItems : [])
    .map((item) => {
      const name = escapeHtml(item.itemName || 'Line Item');
      const qty = escapeHtml(item.quantity != null ? String(item.quantity) : '—');
      const rate = escapeHtml(item.unitPrice != null ? String(item.unitPrice) : '—');
      const disc = escapeHtml(item.discountPercent != null ? `${item.discountPercent}%` : '0%');
      const reason = item.invalidReason ? ` (${escapeHtml(item.invalidReason)})` : '';
      return `<tr>
        <td style="padding:6px 10px;border:1px solid #cbd5e1;">${name}${reason}</td>
        <td style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">${qty}</td>
        <td style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">${rate}</td>
        <td style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">${disc}</td>
        <td style="padding:6px 10px;border:1px solid #cbd5e1;text-align:center;color:#b45309;font-weight:700;">NM</td>
      </tr>`;
    })
    .join('');

  const tableHtml = itemRowsHtml
    ? `<table style="width:100%;border-collapse:collapse;font-size:12px;margin:12px 0;">
        <thead>
          <tr style="background:#f1f5f9;color:#334155;">
            <th style="padding:6px 10px;border:1px solid #cbd5e1;text-align:left;">Item</th>
            <th style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">Qty</th>
            <th style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">Unit Price</th>
            <th style="padding:6px 10px;border:1px solid #cbd5e1;text-align:right;">Discount</th>
            <th style="padding:6px 10px;border:1px solid #cbd5e1;text-align:center;">GST (%)</th>
          </tr>
        </thead>
        <tbody>${itemRowsHtml}</tbody>
      </table>`
    : '';

  const inner = `
    <p style="margin:0 0 12px 0;font-size:14px;color:#0f172a;">Dear ${escapeHtml(displayVendor)},</p>
    <p style="margin:0 0 12px 0;font-size:13px;color:#334155;line-height:1.5;">
      We have received your email quotation for <strong>${escapeHtml(heading)}</strong>.
      For accurate comparison, GST (%) is required on every quoted item, and it was not mentioned (or was outside the valid range) on the item(s) below:
    </p>
    ${tableHtml}
    <p style="margin:12px 0;font-size:13px;color:#334155;line-height:1.5;">
      Please mention GST (%) between <strong>0 and 99.99</strong> for every quoted item (enter <code>0</code> only if the item is GST-exempt).
      Reply to this email with the completed RFQ quote and GST details to resubmit (Item Name, Qty, Unit Price, Discount, GST %, Lead Time, Warranty, and Payment Terms).
    </p>
    <p style="margin:12px 0 0 0;font-size:12px;color:#92400e;background:#fffbeb;border:1px solid #fcd34d;padding:10px 12px;border-radius:8px;">
      Until resubmitted, the affected item(s) are marked <strong>NM (Not Mentioned)</strong> on the portal.
    </p>`;

  return {
    to,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Action Required: GST Details Missing', inner),
    ...(inReplyTo ? { inReplyTo } : {}),
    ...(references ? { references } : {}),
  };
}

async function sendMissingGstAcknowledgementEmail(toOrParams, maybeContext) {
  const message = asAutoReply(buildMissingGstAcknowledgementEmail(toOrParams, maybeContext));
  if (vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT })) {
    return deliverVendor(message, 'Missing GST acknowledgement email', {
      vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT,
    });
  }
  return deliver(message, 'Missing GST acknowledgement email');
}

// ── Vendor Issue / Query reply notification → vendor (with buyer CC) ─────────

function buildVendorIssueAcknowledgementEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const { rfq = {}, rfqNumber, rfqTitle, vendorName, issueMessage, reason, cc } = context;
  const targetRfqNumber = requireMailText(rfqNumber || rfq.rfqNumber, 'rfqNumber', 'Vendor issue acknowledgement');
  const targetTitle = rfqTitle || rfq.title || MAILER_NOT_SPECIFIED;
  const subject = `Inquiry Logged for RFQ #${targetRfqNumber} – Quotation Not Generated`;

  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>We received your response regarding RFQ <strong>#${targetRfqNumber}</strong> (${targetTitle}).</p>
    
    <div style="background: #fef2f2; border: 1px solid #f87171; color: #991b1b; padding: 14px; border-radius: 6px; margin: 16px 0;">
      <strong>Notice: Quotation Creation Failed / Bid Not Generated</strong><br/>
      Your submission has been identified as a <strong>clarification query or technical/commercial issue</strong> rather than a complete price quotation. In accordance with enterprise sourcing rules, quotation creation has failed and <strong>no bid has been generated</strong> for this response.
    </div>

    ${issueMessage ? `
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 12px; margin: 16px 0;">
        <strong style="color: #0f172a; font-size: 13px;">Logged Query / Issue Detail:</strong>
        <p style="color: #334155; font-size: 13px; margin: 6px 0 0 0; white-space: pre-wrap;">${issueMessage}</p>
      </div>
    ` : ''}

    <p style="font-size: 13px; color: #334155;">
      ${reason || 'The buyer has been kept in CC on this notification and can review your inquiry directly in the RFQ Clarifications Desk. Once the buyer clarifies the issue, you may submit your formal quotation before the bidding deadline.'}
    </p>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${vendorSignInUrl()}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">Open Vendor Portal</a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center;">Sign in to your Procucev vendor account to view technical specifications or submit a commercial quotation.</p>
  `;

  return {
    from: vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    to,
    replyTo: vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.DIRECT }),
    cc: cc || undefined,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Clarification Query Logged', inner),
  };
}

async function sendVendorIssueAcknowledgementEmail(toOrParams, maybeContext) {
  return deliverVendor(
    asAutoReply(buildVendorIssueAcknowledgementEmail(toOrParams, maybeContext)),
    'vendor issue acknowledgment email',
    { vendorChannel: VENDOR_MAILBOX_CHANNELS.DIRECT }
  );
}

// ── Vendor Category Mismatch: request update & exclude from shortlist ────────

function buildVendorCategoryMismatchEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const {
    rfq = {},
    rfqNumber,
    rfqTitle,
    rfqCategory,
    vendorName,
    vendorCurrentCategory,
    buyerAccountName,
    buyerEmail,
    cc,
    vendor,
  } = context;

  const isBuyerVendor = isBuyerUploadedVendor(vendor, context, rfq);
  const routing = resolveVendorInviteRouting(vendor, context, rfq);
  const displayBuyer = isBuyerVendor && buyerAccountName;

  const targetRfqNumber = requireMailText(rfqNumber || rfq.rfqNumber, 'rfqNumber', 'Category mismatch notice');
  const targetTitle = rfqTitle || rfq.title || MAILER_NOT_SPECIFIED;
  const targetCategory = rfqCategory || rfq.category || MAILER_NOT_SPECIFIED;
  const currentCategory = vendorCurrentCategory || MAILER_NOT_SPECIFIED;
  const subject = `Action Required: Category Mismatch for RFQ #${targetRfqNumber} – Please Update Business Profile`;

  const profileUrl = `${vendorSignInUrl()}?redirect=${encodeURIComponent('/vendor/vendor-profile')}`;

  const inner = `
    <p>${vendorName ? `Dear <strong>${vendorName}</strong>,` : 'Hello,'}</p>
    <p>You were identified as a potential supplier for RFQ <strong>#${targetRfqNumber}</strong> (${targetTitle})${displayBuyer ? ` released by <strong>${buyerAccountName}</strong>` : ''}.</p>
    
    <div style="background: #fffbeb; border: 1px solid #f59e0b; color: #92400e; padding: 14px; border-radius: 6px; margin: 16px 0;">
      <strong>⚠️ Category Mismatch Identified – Business Profile Update Required</strong><br/>
      Our automated sourcing engine identified that your currently registered supplier category details do not cover the requested procurement category for this RFQ:
      <table style="width: 100%; margin-top: 10px; font-size: 13px; border-collapse: collapse;">
        <tr>
          <td style="padding: 4px 8px; font-weight: bold; width: 40%; color: #78350f;">Requested RFQ Category:</td>
          <td style="padding: 4px 8px; font-weight: bold; color: #1e3a8a;">${targetCategory}</td>
        </tr>
        <tr>
          <td style="padding: 4px 8px; font-weight: bold; color: #78350f;">Your Registered Category:</td>
          <td style="padding: 4px 8px; color: #b91c1c;">${currentCategory}</td>
        </tr>
      </table>
    </div>

    <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 14px; margin: 16px 0; color: #334155; font-size: 13px;">
      <strong>Shortlist Status:</strong><br/>
      In accordance with enterprise procurement governance, <strong>your company has not been included in the RFQ vendor shortlist</strong>. To become eligible for this and future sourcing opportunities in this category, please update and verify your business details and category taxonomy profile.
    </div>

    <div style="text-align: center; margin: 24px 0;">
      <a href="${profileUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 14px;">Update Business & Category Details</a>
    </div>
    <p style="font-size: 12px; color: #64748b; text-align: center;">Once your category details are updated and verified, your profile will immediately become eligible for shortlisting.</p>
  `;

  return {
    from: routing.from || vendorFromAddress({ channel: routing.channel }),
    to,
    replyTo: routing.replyTo || vendorGatewayAddress({ channel: routing.channel }),
    cc: cc || (buyerEmail ? buyerEmail : undefined),
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Vendor Category Update Required', inner),
  };
}

async function sendVendorCategoryMismatchEmail(toOrParams, maybeContext) {
  const { context } = normalizeToAndContext(toOrParams, maybeContext);
  const routing = resolveVendorInviteRouting(context.vendor, context, context.rfq);
  return deliverVendor(
    asAutoReply(buildVendorCategoryMismatchEmail(toOrParams, maybeContext)),
    'vendor category mismatch notification email',
    { vendorChannel: routing.channel }
  );
}

/**
 * Portal-redirect auto-reply dispatched when a vendor replies to the invite-only
 * network mailbox (`VENDOR_INVITE_EMAIL_ADDRESS`). Does NOT parse quotes or create bids.
 */
function buildVendorInvitePortalRedirectEmail(toOrParams, maybeContext) {
  const { to, context } = normalizeToAndContext(toOrParams, maybeContext);
  const {
    rfq = {},
    rfqNumber,
    rfqId,
    vendorName,
    recipientName,
    isRegisteredVendor = false,
    portalUrl,
    registerUrl,
    cc,
  } = context;
  const targetRfqNumber = requireMailText(
    rfqNumber || rfq.rfqNumber || rfqId || rfq.id,
    'rfqNumber',
    'Vendor invite portal redirect'
  );
  const inviteFrom = vendorFromAddress({ channel: VENDOR_MAILBOX_CHANNELS.INVITE }) || fromAddress();
  const inviteReplyTo = vendorGatewayAddress({ channel: VENDOR_MAILBOX_CHANNELS.INVITE });
  const encodedId = encodeURIComponent(targetRfqNumber);
  const baseUrl = getPublicFrontendUrl();
  const resolvedCtaUrl = isRegisteredVendor
    ? (portalUrl || `${baseUrl}/vendor/rfqs/${encodedId}`)
    : (registerUrl || `${baseUrl}/vendor/register?rfq=${encodedId}`);
  const built = buildVendorInvitePortalRedirectTemplate({
    rfq_id: rfqId || rfq.id || targetRfqNumber,
    rfq_number: targetRfqNumber,
    rfq_title: rfq.title || null,
    vendor_name: recipientName || vendorName || null,
    is_registered_vendor: Boolean(isRegisteredVendor),
    cta_url: resolvedCtaUrl,
    invite_mailbox: bareVendorAddress(inviteFrom) || inviteReplyTo || null,
  });
  return {
    from: inviteFrom,
    to,
    ...(inviteReplyTo ? { replyTo: inviteReplyTo } : {}),
    ...(cc ? { cc } : {}),
    subject: built.subject,
    text: built.text,
    html: built.html,
    ctaUrl: built.ctaUrl,
  };
}

async function sendVendorInvitePortalRedirectEmail(toOrParams, maybeContext) {
  return deliverVendor(
    asAutoReply(buildVendorInvitePortalRedirectEmail(toOrParams, maybeContext)),
    'vendor invite portal redirect email',
    { vendorChannel: VENDOR_MAILBOX_CHANNELS.INVITE }
  );
}

/**
 * Sends a requisition notification email when a buyer creates/ingests an RFQ.
 */
async function sendRequisitionNotificationEmail(to, rfq, fromEmail) {
  const safeRfq = rfq || {};
  try {
    return await deliver(buildRequisitionEmail(to, safeRfq, fromEmail), 'requisition notification email');
  } catch (err) {
    logger.error(`Failed to send requisition email to ${to}`, err, 'MAILER_SERVICE');
    return { sent: false, error: err.message };
  }
}

// ── Vendor Master & PO ingestion: category mapping + self-mapping ────────────
// Three templates the buyer dispatches at the end of an ingestion run. All of
// them deliberately carry the sign-in link and nothing else about the buyer's
// internals: no spend figures, no PO numbers, no other supplier's name, and no
// temporary password (the platform's existing OTP sign-in handles credentials,
// so mailing a password would add a secret to an inbox for no gain).

/** Where a supplier signs in. Configurable because it differs per deployment. */
function vendorSignInUrl() {
  const base = getPublicFrontendUrl();
  return `${base}/login`;
}

/** Where a supplier upgrades their subscription plan. */
function vendorUpgradeUrl() {
  const base = getPublicFrontendUrl();
  return `${base}/vendor/vendor-subscription`;
}

/** Where a buyer registers or signs in. Configurable because it differs per deployment. */
function buyerPortalUrl() {
  const base = getPublicFrontendUrl();
  return `${base}/login`;
}

/**
 * Builds the notification email sent to unauthorized/unregistered senders.
 */
function buildUnauthorizedBuyerEmail(to, context = {}) {
  const portalUrl = buyerPortalUrl();
  const gatewayAddress = context.gatewayAddress || emailGatewayAddress();

  const inner = `
    <p>Dear Sir/Madam,</p>
    <p>We received your RFQ email, but the sender email address (<strong>${to}</strong>) is not registered as an authorized buyer in Enterprise QUA.</p>
    <p>To submit RFQs through Enterprise QUA, please register your buyer account and complete the required verification process.</p>
    <div style="background: #f8fafc; padding: 16px; border-radius: 6px; border: 1px solid #cbd5e1; margin: 20px 0;">
      <p style="margin: 0 0 10px 0; font-weight: bold; color: #0f172a;">Please register or sign in through the Enterprise QUA Buyer Portal:</p>
      <p style="margin: 10px 0;">
        <a href="${portalUrl}" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Enterprise QUA Buyer Portal</a>
      </p>
      <p style="margin: 4px 0; font-size: 12px; color: #64748b;">Registration URL: <a href="${portalUrl}" style="color: #0284c7;">${portalUrl}</a></p>
    </div>
    <p>After completing the registration and verification process, please resend your RFQ email to the Enterprise QUA RFQ email address${gatewayAddress ? ` (<strong>${escapeHtml(gatewayAddress)}</strong>)` : ''}.</p>
    <p style="font-size: 13px; color: #dc2626; font-weight: 500;">Your RFQ has not been created because the sender email is currently not authorized.</p>
    <p style="margin-top: 24px;">Regards,<br/><strong>Enterprise QUA</strong><br/>ProcureV</p>
  `;

  return {
    from: fromAddress(),
    to,
    subject: UNAUTHORIZED_BUYER_NOTIFICATION.SUBJECT,
    html: wrapEmail(
      UNAUTHORIZED_BUYER_NOTIFICATION.HEADLINE,
      UNAUTHORIZED_BUYER_NOTIFICATION.SUBLINE,
      inner
    ),
  };
}

/**
 * Dispatches a registration notification to an unregistered/unauthorized sender.
 */
async function sendUnauthorizedBuyerNotificationEmail(to, context = {}) {
  if (!to) return { sent: false, success: false, status: 'skipped', reason: 'missing recipient email' };
  return deliver(
    asAutoReply(buildUnauthorizedBuyerEmail(to, context)),
    'unauthorized-buyer registration notification email'
  );
}

/** A styled list of the categories a supplier has been mapped to. */
function categoryList(items = []) {
  const real = items.filter((item) => typeof item === 'string' && item.trim() !== '');
  if (real.length === 0) return '';
  return `<ul style="margin: 8px 0 0 0; padding-left: 20px;">${real
    .map((item) => `<li style="margin-bottom: 4px;">${item}</li>`)
    .join('')}</ul>`;
}

/**
 * Template A — the buyer has mapped this supplier's categories from PO history.
 *
 * The categories are stated explicitly so the supplier can tell the buyer if
 * they are wrong, which is the main way a mis-classification gets corrected
 * after dispatch.
 */
function buildVendorCategoryMappingEmail({
  to,
  recipientName,
  buyerOrganizationName,
  vendorCode,
  majorCategory,
  minorCategories = [],
  customSubject,
  customMessage,
  tempPassword,
  contactPhone,
}) {
  const buyer = buyerOrganizationName || 'A buyer on Procucev';
  const minorHtml = categoryList(minorCategories);

  const defaultMessage = `<p><strong>${buyer}</strong> has added your organisation to their vendor master and mapped your supply categories from your pre-purchase order history with them.</p>`;
  const messageHtml = (customMessage && customMessage.trim() !== '') ? `<p>${customMessage}</p>` : defaultMessage;

  const inner = `
    <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
    ${messageHtml}
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('Buyer', buyer)}
      ${row('Your vendor code', vendorCode)}
      ${row('Registered Email', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(to || '').trim())}</code>`)}
      ${contactPhone ? row('Mobile Number', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(contactPhone).trim())}</code>`) : ''}
      ${tempPassword ? row('Temporary Password', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(tempPassword).trim())}</code>`) : ''}
      ${row('Primary category', majorCategory)}
    </table>
    ${
      minorHtml
        ? `<p style="margin-bottom: 0;"><strong>Sub-categories you are mapped to:</strong></p>${minorHtml}`
        : ''
    }
    <p style="margin-top: 20px;">You will now receive enquiries in these categories. Sign in to review the mapping, and let the buyer know if anything looks wrong.</p>
    <p style="margin: 20px 0;">
      <a href="${vendorSignInUrl()}" style="background: #0284c7; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Sign in to Procucev</a>
    </p>
    <p style="font-size: 13px; color: #64748b; margin: 0;">Sign in with this email address and your password or verification OTP.</p>
  `;

  const subject = (customSubject && customSubject.trim() !== '')
    ? customSubject
    : `${buyer} has mapped your supply categories${majorCategory ? ` — ${majorCategory}` : ''}`;

  return {
    from: fromAddress(),
    to,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Vendor Category Mapping Confirmed', inner),
  };
}

/**
 * Template B — no PO history was found, so the supplier must map itself.
 *
 * The wording states the reason plainly rather than implying the supplier did
 * something wrong: the buyer simply had no purchasing history to categorise them
 * from. Nothing about the buyer's spend or other suppliers is disclosed.
 */
function buildVendorSelfMappingEmail({ to, recipientName, buyerOrganizationName, vendorCode, customSubject, customMessage, tempPassword, contactPhone }) {
  const buyer = buyerOrganizationName || 'A buyer on Procucev';

  const defaultMessage = `
    <p><strong>${buyer}</strong> has added your organisation to their vendor master on Procucev.</p>
    <p>No historical pre-purchase order data was available for your organisation, so your supply categories could not be mapped automatically. <strong>To become eligible for relevant enquiries, please sign in and select the categories you supply.</strong></p>
  `;
  const messageHtml = (customMessage && customMessage.trim() !== '') ? `<p>${customMessage}</p>` : defaultMessage;

  const inner = `
    <p>${recipientName ? `Dear <strong>${recipientName}</strong>,` : 'Hello,'}</p>
    ${messageHtml}
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('Buyer', buyer)}
      ${row('Your vendor code', vendorCode)}
      ${row('Registered Email', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(to || '').trim())}</code>`)}
      ${contactPhone ? row('Mobile Number', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(contactPhone).trim())}</code>`) : ''}
      ${tempPassword ? row('Temporary Password', `<code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(tempPassword).trim())}</code>`) : ''}
      ${row('Action required', 'Select your supply categories')}
    </table>
    <p style="margin: 20px 0;">
      <a href="${vendorSignInUrl()}" style="background: #0284c7; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Complete your category mapping</a>
    </p>
    <p style="font-size: 13px; color: #64748b; margin: 0;">Sign in with this email address and your password or verification OTP. Until your categories are mapped, you will not be matched to enquiries.</p>
  `;

  const subject = (customSubject && customSubject.trim() !== '')
    ? customSubject
    : 'Complete Your Category Mapping to Receive Enquiries';

  return {
    from: fromAddress(),
    to,
    subject,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Category Mapping Required', inner),
  };
}

/** Template C — a plain onboarding notice, with no category claim either way. */
function resolveOnboardingMailboxHeaders({ isCmCreated = false, mailboxChannel = null, useNotificationsMailbox = false } = {}) {
  const isNotificationsMailbox = !isCmCreated && (
    mailboxChannel === DELIVERY_CHANNEL.NOTIFICATIONS || Boolean(useNotificationsMailbox)
  );
  const resolvedChannel = !isNotificationsMailbox
    ? (mailboxChannel || (isCmCreated ? VENDOR_MAILBOX_CHANNELS.DIRECT : null))
    : null;
  const from = isNotificationsMailbox
    ? notificationsFromAddress()
    : (resolvedChannel ? (vendorFromAddress({ channel: resolvedChannel }) || fromAddress()) : fromAddress());
  const replyTo = isNotificationsMailbox
    ? (notificationsAddress() || undefined)
    : (resolvedChannel ? (vendorGatewayAddress({ channel: resolvedChannel }) || undefined) : undefined);
  return { from, replyTo };
}

function buildVendorOnboardingEmail({
  to,
  recipientName,
  buyerOrganizationName,
  vendorCode,
  tempPassword,
  contactPhone,
  isCmCreated = false,
  mailboxChannel = null,
  useNotificationsMailbox = false,
}) {
  if (isCmCreated) {
    const channel = mailboxChannel || VENDOR_MAILBOX_CHANNELS.DIRECT;
    const cmSender = vendorFromAddress({ channel }) || fromAddress();
    const cmReplyTo = vendorGatewayAddress({ channel }) || undefined;
    const built = buildCmVendorOnboardingTemplate({
      to,
      recipient_name: recipientName,
      buyer_organization_name: buyerOrganizationName,
      vendor_code: vendorCode,
      temp_password: tempPassword,
      contact_phone: contactPhone,
      login_url: vendorSignInUrl(),
    });
    return {
      from: cmSender,
      to,
      ...(cmReplyTo ? { replyTo: cmReplyTo } : {}),
      subject: built.subject,
      text: built.text,
      html: built.html,
    };
  }

  const buyer = buyerOrganizationName || 'A buyer on Procucev';
  const signInUrl = escapeHtml(vendorSignInUrl());

  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box;">
      <p style="font-size: 16px; color: #1e293b; margin-bottom: 20px;">
        ${recipientName ? `Dear <strong>${escapeHtml(recipientName)}</strong>,` : 'Hello,'}
      </p>
      
      <p style="font-size: 15px; color: #334155; margin-bottom: 20px; line-height: 1.6;">
        <strong>${escapeHtml(buyer)}</strong> has registered your organisation on <strong>Procucev Enterprise</strong>, the platform they use to run sourcing enquiries and manage supplier relationships.
      </p>
      
      <div style="background: linear-gradient(135deg, #f0f9ff 0%, #e0f2fe 100%); border: 1px solid #bae6fd; border-radius: 12px; padding: 24px; margin: 24px 0;">
        <h3 style="color: #0369a1; font-size: 14px; margin: 0 0 16px 0; text-transform: uppercase; letter-spacing: 0.5px;">Your Login Credentials</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Email Address</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;"><code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(to || '').trim())}</code></td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Temporary Password</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;"><span style="display: inline-block; background: #fff; padding: 8px 12px; border-radius: 4px; border: 1px solid #cbd5e1;"><code style="user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(tempPassword ? String(tempPassword).trim() : 'Set during first login')}</code></span></td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Login URL</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${signInUrl}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Vendor Code</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${escapeHtml(vendorCode)}</td>
          </tr>
          ${contactPhone ? `<tr><td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Mobile Number</td><td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;"><code style="display: inline-block; user-select: all; -webkit-user-select: all; font-family: monospace;">${escapeHtml(String(contactPhone).trim())}</code></td></tr>` : ''}
        </table>
      </div>
      
      <p style="font-size: 15px; color: #334155; margin-bottom: 20px; line-height: 1.6;">
        Sign in at the URL above using the email address and temporary password provided. On your first login, you must change the temporary password before the vendor dashboard or any other protected page becomes available.
      </p>
      
      <p style="margin: 28px 0;">
        <a href="${signInUrl}" style="background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color: #ffffff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 15px; box-shadow: 0 4px 6px -1px rgba(2, 132, 199, 0.3);">Sign in to Procucev Portal</a>
      </p>
      
      <div style="background: #fef3c7; border-left: 4px solid #f59e0b; padding: 16px; margin: 24px 0; border-radius: 4px;">
        <p style="font-size: 13px; color: #92400e; margin: 0; line-height: 1.5;">
          <strong>Security Notice:</strong> Your temporary password is for first-time access only. You will be redirected to the Change Password screen after signing in and must choose a new password before continuing. Your password should be at least 8 characters.
        </p>
      </div>
      
      <p style="font-size: 13px; color: #64748b; margin: 0; line-height: 1.6;">
        If you have any questions or need assistance, please contact our support team at <a href="mailto:support@procucev.ai" style="color: #0284c7;">support@procucev.ai</a>
      </p>
    </div>
  `;

  const { from: resolvedFrom, replyTo: resolvedReplyTo } = resolveOnboardingMailboxHeaders({
    isCmCreated,
    mailboxChannel,
    useNotificationsMailbox,
  });
  return {
    from: resolvedFrom,
    to,
    ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
    subject: `[Action Required] Welcome to Procucev - Your Account Credentials from ${buyer}`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Supplier Onboarding & Login Credentials', inner),
  };
}

/** Credential-free invitation for a vendor identity created during bulk import. */
function buildVendorBulkImportInvitationEmail({ to, recipientName, buyerOrganizationName, vendorCode, isCmCreated = false, mailboxChannel = null, useNotificationsMailbox = false }) {
  const buyer = escapeHtml(buyerOrganizationName || 'Procucev Enterprise');
  const signInUrl = escapeHtml(vendorSignInUrl());
  const safeName = recipientName ? escapeHtml(recipientName) : '';
  const safeVendorCode = vendorCode ? escapeHtml(vendorCode) : '';
  const inner = `
    <p>${safeName ? `Dear <strong>${safeName}</strong>,` : 'Hello,'}</p>
    <p><strong>${buyer}</strong> has added your organisation to its vendor network on Procucev Enterprise.</p>
    <p>Your vendor account is ready. Sign in with the registered email address and mobile number, then request a one-time verification code. No password is included in this email.</p>
    ${safeVendorCode ? `<p><strong>Vendor code:</strong> ${safeVendorCode}</p>` : ''}
    <p style="margin: 24px 0;">
      <a href="${signInUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Sign in with OTP</a>
    </p>
    <p style="font-size: 13px; color: #64748b;">Never share your verification code with anyone. If you did not expect this invitation, contact support@procucev.ai.</p>
  `;

  const { from: sender, replyTo } = resolveOnboardingMailboxHeaders({
    isCmCreated,
    mailboxChannel,
    useNotificationsMailbox,
  });
  return {
    from: sender,
    to,
    ...(replyTo ? { replyTo } : {}),
    subject: 'Your Procucev vendor account is ready',
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Vendor sign-in invitation', inner),
  };
}

/**
 * Login credentials for a buyer whose account was created outside the web sign-up
 * (the WhatsApp agent bot). The supplier counterpart is buildVendorOnboardingEmail;
 * web buyers choose their own password, so nothing else sends a buyer one.
 */
function buildBuyerCredentialsEmail({
  to,
  recipientName,
  tempPassword,
  contactPhone,
  mobileNumber,
  mailboxChannel = null,
  useNotificationsMailbox = false,
}) {
  const signInUrl = escapeHtml(buyerPortalUrl());
  const PLACEHOLDER_MOBILE = '9999999999';
  const rawPhone = mobileNumber || contactPhone || MAILER_NOT_SPECIFIED;
  const isPlaceholderPhone = String(rawPhone).replace(/\D/g, '').endsWith(PLACEHOLDER_MOBILE);
  const phone = escapeHtml(rawPhone);
  const phoneCellHtml = isPlaceholderPhone
    ? `${phone} <span style="font-size: 11px; color: #d97706; background: #fef3c7; border: 1px solid #fcd34d; border-radius: 4px; padding: 1px 6px; margin-left: 6px; font-weight: 600;">Placeholder — update after login</span>`
    : phone;
  const inner = `
    <p>${recipientName ? `Dear <strong>${escapeHtml(recipientName)}</strong>,` : 'Hello,'}</p>
    <p>Your buyer account on <strong>Procucev Enterprise</strong> is ready. Use the credentials below to sign in and raise RFQs.</p>
    <table style="width: 100%; border-collapse: collapse; margin: 16px 0; background: #f8fafc;">
      ${row('Email Address', escapeHtml(to))}
      ${row('Mobile Number', phoneCellHtml)}
      ${row('Temporary Password', tempPassword ? escapeHtml(tempPassword) : '')}
      ${row('Login URL', signInUrl)}
    </table>
    <p style="margin: 24px 0;">
      <a href="${signInUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Sign in to Procucev Portal</a>
    </p>
    <p style="font-size: 13px; color: #92400e; background: #fef3c7; border-left: 4px solid #f59e0b; padding: 12px;">
      <strong>Security Notice:</strong> This temporary password is for first-time access only. Please change it after signing in. You can also sign in at any time with a one-time code sent to this email.
    </p>
    ${isPlaceholderPhone ? `<p style="font-size: 13px; color: #92400e; background: #fff7ed; border-left: 4px solid #f97316; padding: 12px; margin-top: 8px;"><strong>Mobile Update Required:</strong> Your registered mobile is currently a system placeholder (<strong>${PLACEHOLDER_MOBILE}</strong>). Please update it in your profile after login — your real number is needed for OTP verification and SMS quote alerts.</p>` : ''}
  `;
  const isNotificationsMailbox =
    mailboxChannel === DELIVERY_CHANNEL.NOTIFICATIONS || Boolean(useNotificationsMailbox);
  const resolvedReplyTo = isNotificationsMailbox ? (notificationsAddress() || undefined) : undefined;
  return {
    from: isNotificationsMailbox ? notificationsFromAddress() : fromAddress(),
    ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
    to,
    subject: 'Welcome to Procucev - Your Account Credentials',
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Buyer Account Login Credentials', inner),
  };
}

function resolveCredentialDeliveryOptions(params) {
  const p = params || {};
  const useNotifications = !p.isCmCreated && (
    p.mailboxChannel === DELIVERY_CHANNEL.NOTIFICATIONS || Boolean(p.useNotificationsMailbox)
  );
  return useNotifications ? { channel: DELIVERY_CHANNEL.NOTIFICATIONS } : {};
}

async function sendBuyerCredentialsEmail(params) {
  return deliver(
    buildBuyerCredentialsEmail(params),
    'Buyer credentials email',
    resolveCredentialDeliveryOptions(params)
  );
}

async function sendVendorCredentialsEmail(params) {
  return deliver(
    buildVendorOnboardingEmail(params),
    'Vendor credentials email',
    resolveCredentialDeliveryOptions(params)
  );
}

/**
 * Qua AI Email 1 — Unregistered Buyer RFQ Creation & Account Auto-Created.
 * Sent when an unknown email address writes to RFQ@procucev.com.
 */
function buildBuyerOnboardingWithRfqEmail({
  to,
  buyerName,
  tempPassword,
  rfqNumber,
  rfqTitle,
  deliveryDate,
  rfqs = [],
  mobileNumber,
  contactPhone,
  loginUrl,
  reviewUrl,
}) {
  const rawNumber = String(rfqNumber || (rfqs.length > 0 ? rfqs.map((r) => r.rfqNumber).join(', ') : '')).trim();
  const cleanNumber = rawNumber.replace(/^#+/, '');
  // No "RFQ" placeholder id. An empty id makes the template reject the send.
  const formattedRfq = cleanNumber;

  const portalSignInUrl = loginUrl || buyerPortalUrl();
  const rfqReviewUrl = reviewUrl || `${getPublicFrontendUrl()}/login?redirect=/buyer/rfq-summary`;

  const rendered = buildEmail1_RfqCreatedAccountAutoCreated({
    first_name: buyerName,
    rfq_id: formattedRfq,
    rfq_title: rfqTitle,
    email: to,
    mobile_number: mobileNumber,
    temp_password: tempPassword,
    login_url: portalSignInUrl,
    review_url: rfqReviewUrl,
  });

  return {
    from: fromAddress(),
    to,
    replyTo: emailGatewayAddress() || undefined,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
  };
}

async function sendBuyerOnboardingWithRfqEmail(params) {
  const message = buildBuyerOnboardingWithRfqEmail(params);
  return deliver(message, 'Buyer onboarding credentials and RFQ confirmation');
}

/**
 * Reminder email sent to an unverified automatically registered buyer when the first quotation lands.
 * Does not expose full quotation prices or vendor sensitive data until verification is complete.
 */
function buildBuyerProfileCompletionReminderEmail({
  to,
  recipientName,
  rfqNumber,
  rfqTitle,
  quotesCount,
}) {
  requireMailCount(quotesCount, 'quotesCount', 'Buyer profile completion reminder');
  if (!rfqNumber) {
    throw new Error('Buyer profile completion reminder requires rfqNumber before sending.');
  }
  const signInUrl = escapeHtml(buyerPortalUrl());
  const greeting = recipientName ? `Hi <strong>${escapeHtml(recipientName)}</strong>,` : 'Hello,';
  const formattedRfq = escapeHtml(rfqNumber);

  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box; color: #1e293b; line-height: 1.6;">
      <p style="font-size: 16px; margin: 0 0 16px 0;">${greeting}</p>

      <div style="background: linear-gradient(135deg, #f0fdf4 0%, #dcfce7 100%); border: 1px solid #86efac; border-radius: 8px; padding: 14px 18px; margin: 16px 0;">
        <p style="margin: 0; font-size: 15px; color: #166534; font-weight: 600;">
          ${quotesCount > 1 ? `${quotesCount} quotations have been submitted` : 'A quotation has been submitted'} for your RFQ <span style="font-family: monospace;">${formattedRfq}</span>!
        </p>
      </div>

      ${rfqTitle ? `<p style="font-size: 14px; color: #475569; margin: 0 0 16px 0;"><strong>Requisition:</strong> ${escapeHtml(rfqTitle)}</p>` : ''}

      <div style="background: #fef3c7; border-left: 4px solid #f59e0b; padding: 14px 18px; margin: 18px 0; border-radius: 4px;">
        <h4 style="margin: 0 0 8px 0; color: #92400e; font-size: 14px;">Update Your Profile to Access Quotations</h4>
        <p style="font-size: 13px; color: #78350f; margin: 0; line-height: 1.5;">
          Suppliers have submitted quotations for your requisition. To unlock full item-level quotes, unit prices, tax breakdown, and delivery commitments by email and in your portal, please sign in and complete mandatory profile details:
        </p>
        <ul style="margin: 8px 0 0 0; padding-left: 20px; font-size: 13px; color: #78350f;">
          <li>Verify your corporate email via OTP</li>
          <li>Confirm your mobile number with an SMS OTP</li>
          <li>Update your temporary password to a permanent secure password</li>
          <li>Provide your registered company name, GSTIN (Goods and Services Tax Identification Number), and business address</li>
        </ul>
      </div>

      <p style="margin: 24px 0;">
        <a href="${signInUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Update Profile & View Quotations</a>
      </p>

      <p style="font-size: 14px; margin: 20px 0 24px 0; color: #334155;">
        As soon as your profile is updated, all received quotations and competitive pricing will be unlocked and delivered to your inbox.
      </p>

      <p style="font-size: 15px; font-weight: bold; color: #0f172a; margin: 0;">
        ${RFQ_ACKNOWLEDGEMENT_NOTIFICATION.TEAM_SIGNATURE}
      </p>
    </div>
  `;

  return {
    from: fromAddress(),
    to,
    replyTo: emailGatewayAddress() || undefined,
    subject: `[Action Required] Quotation Received for RFQ ${formattedRfq} - Update Profile to Access Quotes`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Alert - Profile Update Required', inner),
  };
}

async function sendBuyerProfileCompletionReminderEmail(params) {
  const message = buildBuyerProfileCompletionReminderEmail(params);
  return deliver(message, 'Buyer profile completion reminder email');
}

/** Template D — Rating revision notification to vendor */
function buildRatingRevisionEmail({ to, recipientName, vendorName, buyerCompany, buyerName, previousRating, newRating, previousScore, newScore, remarks, qualityScore, costScore, deliveryScore }) {
  const safeRecipientName = recipientName ? escapeHtml(recipientName) : '';
  const safeBuyerCompany = escapeHtml(buyerCompany || 'A buyer on Procucev');
  const safeRemarks = escapeHtml(remarks || '');
  const subjectBuyerCompany = String(buyerCompany || 'A buyer on Procucev')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box;">
      <p style="font-size: 16px; color: #1e293b; margin-bottom: 20px;">
        ${safeRecipientName ? `Dear <strong>${safeRecipientName}</strong>,` : 'Hello,'}
      </p>
      
      <p style="font-size: 15px; color: #334155; margin-bottom: 20px; line-height: 1.6;">
        <strong>${safeBuyerCompany}</strong> has updated your performance rating on <strong>Procucev Enterprise</strong>.
      </p>
      
      <div style="background: linear-gradient(135deg, #f0fdf4 0%, #dcfce7 100%); border: 1px solid #86efac; border-radius: 12px; padding: 24px; margin: 24px 0;">
        <h3 style="color: #166534; font-size: 14px; margin: 0 0 16px 0; text-transform: uppercase; letter-spacing: 0.5px;">Rating Update Summary</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Previous Rating</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${formatRatingValue(previousRating, ' / 5.0')}</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">New Rating</td>
            <td style="padding: 12px 0; color: #166534; font-size: 16px; font-weight: bold;">${newRating.toFixed(1)} / 5.0</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Score Change</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${formatRatingValue(previousScore)} → ${formatRatingValue(newScore)}</td>
          </tr>
        </table>
      </div>
      
      <div style="background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 12px; padding: 24px; margin: 24px 0;">
        <h3 style="color: #334155; font-size: 14px; margin: 0 0 16px 0; text-transform: uppercase; letter-spacing: 0.5px;">Performance Breakdown</h3>
        <table style="width: 100%; border-collapse: collapse;">
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Quality Score</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${qualityScore} / 100</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Cost Score</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${costScore} / 100</td>
          </tr>
          <tr>
            <td style="padding: 12px 0; color: #64748b; font-size: 13px; font-weight: 600;">Delivery Score</td>
            <td style="padding: 12px 0; color: #0f172a; font-size: 14px; font-weight: 600;">${deliveryScore} / 100</td>
          </tr>
        </table>
      </div>
      
      <div style="background: #eff6ff; border-left: 4px solid #3b82f6; padding: 16px; margin: 24px 0; border-radius: 4px;">
        <p style="font-size: 13px; color: #1e40af; margin: 0; line-height: 1.5;">
          <strong>📝 Remarks:</strong> ${safeRemarks}
        </p>
      </div>
      
      <p style="font-size: 15px; color: #334155; margin-bottom: 20px; line-height: 1.6;">
        Sign in to Procucev to view your complete performance history and track your progress.
      </p>
      
      <p style="margin: 28px 0;">
        <a href="${vendorSignInUrl()}" style="background: linear-gradient(135deg, #0284c7 0%, #0369a1 100%); color: #ffffff; padding: 14px 28px; border-radius: 8px; text-decoration: none; font-weight: bold; display: inline-block; font-size: 15px; box-shadow: 0 4px 6px -1px rgba(2, 132, 199, 0.3);">View Performance Dashboard</a>
      </p>
      
      <p style="font-size: 13px; color: #64748b; margin: 0; line-height: 1.6;">
        If you have any questions about this rating update, please contact <strong>${safeBuyerCompany}</strong> directly or reach out to our support team at <a href="mailto:support@procucev.ai" style="color: #0284c7;">support@procucev.ai</a>
      </p>
    </div>
  `;

  return {
    from: fromAddress(),
    to,
    subject: `[Rating Update] Your performance rating has been updated by ${subjectBuyerCompany}`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Vendor Rating Revision', inner),
  };
}

/** Performance evaluation request notification to vendor */
function buildVendorEvaluationRequestEmail({
  to,
  recipientName,
  vendorName,
  buyerCompany,
  buyerName,
  buyerEmail,
  notes,
}) {
  const safeRecipientName = recipientName ? escapeHtml(recipientName) : '';
  const safeBuyerCompany = escapeHtml(buyerCompany || 'A buyer on Procucev');
  const safeVendorName = escapeHtml(vendorName || 'Supplier');
  const safeNotes = notes ? escapeHtml(notes) : '';
  const subjectBuyerCompany = String(buyerCompany || 'A buyer on Procucev')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .trim();
  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box;">
      <p style="font-size: 16px; color: #1e293b; margin-bottom: 20px;">
        ${safeRecipientName ? `Dear <strong>${safeRecipientName}</strong>,` : 'Hello,'}
      </p>
      
      <p style="font-size: 15px; color: #334155; margin-bottom: 20px; line-height: 1.6;">
        <strong>${safeBuyerCompany}</strong> has requested an updated <strong>Performance &amp; Qualification Evaluation</strong> for <strong>${safeVendorName}</strong> on Procucev Enterprise.
      </p>

      <div style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 20px; margin-bottom: 24px;">
        <h4 style="margin: 0 0 12px 0; color: #0f172a; font-size: 14px; text-transform: uppercase; letter-spacing: 0.5px;">Action Required</h4>
        <p style="margin: 0 0 10px 0; color: #475569; font-size: 13px; line-height: 1.5;">
          Please log in to your Procucev Vendor Portal to review and submit your updated 360° supplier performance evaluation details, operational compliance records, and commercial credentials.
        </p>
        ${safeNotes ? `<p style="margin: 8px 0 0 0; color: #64748b; font-size: 12px; font-style: italic;">Buyer Notes: &ldquo;${safeNotes}&rdquo;</p>` : ''}
      </div>

      <div style="text-align: center; margin-bottom: 30px;">
        <a href="${vendorSignInUrl()}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 28px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 14px; display: inline-block;">
          Access Vendor Portal &amp; Submit Evaluation
        </a>
      </div>
      
      <p style="font-size: 13px; color: #64748b; line-height: 1.5;">
        Requested by: <strong>${safeBuyerCompany}</strong>${buyerName ? ` (${escapeHtml(buyerName)})` : ''}${buyerEmail ? ` &lt;${escapeHtml(buyerEmail)}&gt;` : ''}
      </p>
    </div>
  `;

  return {
    from: fromAddress(),
    to,
    replyTo: buyerEmail || emailGatewayAddress() || undefined,
    subject: `[Action Required] Performance Evaluation Request from ${subjectBuyerCompany}`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Supplier Performance Evaluation Request', inner),
  };
}

async function sendVendorEvaluationRequestEmail(params) {
  const message = buildVendorEvaluationRequestEmail(params);
  return deliver(message, 'Vendor evaluation request email');
}

/**
 * Double-blind Mode 3 evaluation-request email (4A).
 * Contains ZERO RFQ title/ID, BOQ, buyer name, or quote link.
 * Routed through deliver() so X-Procucev-System: 1 is always attached.
 */
function buildMode3EvalRequestEmail({ to, recipientName, vendorName } = {}) {
  const safeRecipient = recipientName || vendorName ? escapeHtml(recipientName || vendorName) : '';
  const evalUrl = `${getPublicFrontendUrl()}/vendor/qualification-form`;
  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box;">
      <p style="font-size: 15px; color: #1e293b;">${safeRecipient ? `Dear <strong>${safeRecipient}</strong>,` : 'Hello,'}</p>
      <p style="font-size: 14px; color: #334155; line-height: 1.6;">
        You have a new sourcing opportunity waiting on Procucev Enterprise. Complete your 360° supplier evaluation in the vendor portal to qualify and unlock enquiry details.
      </p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${evalUrl}" style="background-color: #4f46e5; color: #ffffff; padding: 12px 26px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 14px; display: inline-block;">
          Complete Supplier Evaluation
        </a>
      </div>
      <p style="font-size: 12px; color: #64748b;">
        <em>This is an automated double-blind notification from Procucev Enterprise.</em>
      </p>
    </div>
  `;
  return {
    from: fromAddress(),
    to,
    subject: MODE3_DOUBLE_BLIND_COPY.EVAL_REQUEST_SUBJECT,
    text: [
      safeRecipient ? `Dear ${recipientName || vendorName},` : 'Hello,',
      '',
      'You have a new sourcing opportunity waiting on Procucev Enterprise. Complete your 360° supplier evaluation in the vendor portal to qualify and unlock enquiry details.',
      `Complete evaluation: ${evalUrl}`,
      '',
      'Team Procucev',
    ].join('\n'),
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Supplier Evaluation Required', inner),
  };
}

async function sendMode3EvalRequestEmail(params) {
  return deliver(buildMode3EvalRequestEmail(params), 'Mode 3 double-blind evaluation request email');
}

/**
 * Generic double-blind Mode 3 rejection reply (8A).
 * Contains NO buyer identity and NO numeric threshold leaked.
 * Routed through deliver() so X-Procucev-System: 1 is always attached.
 */
function buildMode3GenericRejectionEmail({ to, recipientName, rfqNumber } = {}) {
  const safeRecipient = recipientName ? escapeHtml(recipientName) : '';
  const evalUrl = `${getPublicFrontendUrl()}/vendor/qualification-form`;
  const refLine = rfqNumber ? ` regarding enquiry <strong>${escapeHtml(rfqNumber)}</strong>` : '';
  const inner = `
    <div style="font-family: Arial, sans-serif; width: 100%; box-sizing: border-box;">
      <p style="font-size: 15px; color: #1e293b;">${safeRecipient ? `Dear <strong>${safeRecipient}</strong>,` : 'Hello,'}</p>
      <p style="font-size: 14px; color: #334155; line-height: 1.6;">
        Thank you for your response${refLine}. ${escapeHtml(MODE3_DOUBLE_BLIND_COPY.GENERIC_REJECTION_DETAIL)}
      </p>
      <div style="text-align: center; margin: 24px 0;">
        <a href="${evalUrl}" style="background-color: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 13px; display: inline-block;">
          Open Supplier Evaluation Portal
        </a>
      </div>
      <p style="font-size: 12px; color: #64748b;">
        <em>This is an automated system message. Do not reply directly to this email.</em>
      </p>
    </div>
  `;
  return {
    from: fromAddress(),
    to,
    subject: MODE3_DOUBLE_BLIND_COPY.GENERIC_REJECTION_SUBJECT,
    text: [
      safeRecipient ? `Dear ${recipientName},` : 'Hello,',
      '',
      `${MODE3_DOUBLE_BLIND_COPY.GENERIC_REJECTION_DETAIL}`,
      `Evaluation portal: ${evalUrl}`,
      '',
      'Team Procucev',
    ].join('\n'),
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Quotation Update', inner),
  };
}

async function sendMode3GenericRejectionEmail(params) {
  return deliver(buildMode3GenericRejectionEmail(params), 'Mode 3 double-blind rejection email');
}

/**
 * Send one already-built ingestion email.
 *
 * Goes through `deliver`, so it no-ops under test and when SMTP is unconfigured
 * and returns `{ sent: false, reason }` rather than throwing. The ingestion
 * service records that reason against the recipient, which is what makes an
 * unconfigured server show up as retryable failures instead of silent success.
 */
async function sendVendorIngestionEmail(message, template, options = {}) {
  return deliverVendor(message, `vendor ingestion ${template} email`, options);
}

/**
 * Qua AI Email 2 — Registered Buyer RFQ Creation Acknowledgement.
 * Sent to the buyer once their requirement has been converted into an RFQ or created on the platform.
 */
function buildRfqAcknowledgementEmail(params = {}) {
  const {
    to,
    buyerName,
    rfqNumber,
    rfqTitle,
    category,
    itemCount,
    deliveryLocation,
    deliveryDate,
    requiredBy,
    quoteDeadline,
    deadline,
    suppliersInvited,
    items = [],
    rfqSummaryUrl,
  } = params;

  const rawNumber = String(rfqNumber || '').trim();
  const cleanNumber = rawNumber.replace(/^#+/, '');
  // No "RFQ" placeholder id. An empty id makes the template reject the send.
  const formattedRfqNumber = cleanNumber;

  // Only stored line items are used. No placeholder line is invented when none exist.
  const normalizedItems = Array.isArray(items)
    ? items.map((it) => ({
        item_name: it.item_name || it.itemName || it.name,
        item_spec: it.item_spec || it.technicalSpecs || it.specifications || it.specs || it.description,
        qty: it.qty != null ? it.qty : it.quantity,
        uom: it.uom || it.unit,
        remarks: typeof (it.remarks ?? it.rm) === 'string' ? (it.remarks ?? it.rm).trim() : '',
      }))
    : [];

  const count = itemCount !== undefined ? itemCount : normalizedItems.length;

  const rendered = buildEmail2_RfqCreated({
    first_name: buyerName,
    rfq_id: formattedRfqNumber,
    rfq_title: rfqTitle,
    category,
    item_count: count,
    delivery_location: deliveryLocation,
    required_by: requiredBy || deliveryDate,
    quote_deadline: quoteDeadline || deadline,
    suppliers_invited: suppliersInvited,
    items: normalizedItems,
    rfq_summary_url: rfqSummaryUrl || `${getPublicFrontendUrl()}/buyer/rfq-summary`,
    pendingBuyerConfirmation: Boolean(params.pendingBuyerConfirmation),
    paymentTerms: params.paymentTerms,
    termsAndConditions: params.termsAndConditions,
    remarks: params.remarks,
    otherInformation: params.otherInformation,
  });

  if (params.pendingBuyerConfirmation) {
    const noticeText =
      `\n\nACTION REQUIRED (within 1 hour): Quantity was missing in your email for RFQ ${formattedRfqNumber}. ` +
      'We have applied default values (Quantity: 1, UOM: NOS if missing, Specification: Item Description if missing) ' +
      'and have NOT sent this RFQ to vendors yet. Please reply to this email within 1 hour to confirm or update these details so we can dispatch it to eligible vendors.';
    const noticeHtml =
      '<div style="background:#fffbeb;border:1px solid #fcd34d;border-radius:8px;padding:14px 16px;margin:16px 0;color:#92400e;">' +
      '<strong>Action Required (within 1 hour):</strong> Quantity was missing in your email. ' +
      'We applied default values (<strong>Quantity: 1</strong>, <strong>UOM: NOS</strong> if missing, <strong>Specification: Item Description</strong> if missing) ' +
      'and have <strong>not yet sent this RFQ to vendors</strong>. Please reply to this email within 1 hour to confirm or update these values.' +
      '</div>';
    return {
      from: fromAddress(),
      to,
      replyTo: emailGatewayAddress() || undefined,
      subject: `[Action Required: Confirm RFQ Details] ${rendered.subject}`,
      text: `${rendered.text}${noticeText}`,
      html: rendered.html.replace('</body>', `${noticeHtml}</body>`),
    };
  }

  return {
    from: fromAddress(),
    to,
    replyTo: emailGatewayAddress() || undefined,
    subject: rendered.subject,
    text: rendered.text,
    html: rendered.html,
  };
}

/**
 * Dispatch RFQ creation acknowledgement email to the buyer.
 */
async function sendRfqAcknowledgementEmail(params) {
  const message = buildRfqAcknowledgementEmail(params);
  return deliver(message, 'buyer RFQ acknowledgement');
}

/**
 * Tells a registered buyer their emailed requirement did NOT become an RFQ, and
 * why. `reason` is a key of RFQ_NOT_CREATED_NOTIFICATION.REASONS.
 */
function buildRfqNotCreatedEmail({ to, buyerName, reason, originalSubject, count, max }) {
  const template =
    RFQ_NOT_CREATED_NOTIFICATION.REASONS[reason] || RFQ_NOT_CREATED_NOTIFICATION.REASONS.PROCESSING_FAILED;
  const reasonText = template.replace('{count}', String(count ?? '')).replace('{max}', String(max ?? ''));
  const name = escapeHtml(buyerName || 'there');
  const portalUrl = buyerPortalUrl();

  const inner = `
    <p>Hi <strong>${name}</strong>,</p>
    <p>We received your email${originalSubject ? ` <strong>“${escapeHtml(originalSubject)}”</strong>` : ''}, but <strong>no RFQ has been created</strong> from it.</p>
    <div style="background: #fef2f2; padding: 14px 16px; border-radius: 6px; border: 1px solid #fecaca; margin: 18px 0;">
      <p style="margin: 0; color: #991b1b;">${escapeHtml(reasonText)}</p>
    </div>
    <p style="margin: 20px 0;">
      <a href="${portalUrl}" style="background: #0284c7; color: #ffffff; padding: 10px 20px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">Open the Buyer Portal</a>
    </p>
    <p style="margin-top: 24px;">Regards,<br/><strong>${RFQ_ACKNOWLEDGEMENT_NOTIFICATION.TEAM_SIGNATURE}</strong></p>
  `;

  return {
    from: fromAddress(),
    to,
    subject: RFQ_NOT_CREATED_NOTIFICATION.SUBJECT,
    text: `Hi ${buyerName || 'there'},\n\nWe received your email${originalSubject ? ` "${originalSubject}"` : ''}, but no RFQ has been created from it.\n\n${reasonText}\n\nBuyer Portal: ${portalUrl}\n\n${RFQ_ACKNOWLEDGEMENT_NOTIFICATION.TEAM_SIGNATURE}`,
    html: wrapEmail(RFQ_NOT_CREATED_NOTIFICATION.HEADLINE, RFQ_NOT_CREATED_NOTIFICATION.SUBLINE, inner),
  };
}

async function sendRfqNotCreatedEmail(params = {}) {
  if (!params.to) return { sent: false, success: false, status: 'skipped', reason: 'missing recipient email' };
  return deliver(asAutoReply(buildRfqNotCreatedEmail(params)), 'buyer RFQ not-created notice');
}

/**
 * Resolves the recipient email for new Enterprise Contracts inquiry alerts.
 * Configured via ENTERPRISE_INQUIRY_NOTIFICATION_EMAIL. Empty when unset, and the send is then skipped.
 */
function getEnterpriseInquiryRecipient() {
  return getEnv('ENTERPRISE_INQUIRY_NOTIFICATION_EMAIL') || '';
}

function buildEnterpriseInquiryNotificationEmail({ inquiry = {}, recipientEmail } = {}) {
  const to = recipientEmail || getEnterpriseInquiryRecipient();
  const companyName = escapeHtml(inquiry.companyName || 'Not specified');
  const email = escapeHtml(inquiry.email || 'Not specified');
  const mobile = escapeHtml(inquiry.mobile || 'Not specified');
  const buyerAccountId = inquiry.buyerAccountId ? escapeHtml(inquiry.buyerAccountId) : null;
  const notes = inquiry.notes ? escapeHtml(inquiry.notes) : null;
  const inquiryId = escapeHtml(inquiry.id || MAILER_NOT_SPECIFIED);
  const dateFormatted = new Date(inquiry.createdAt || Date.now()).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const frontendUrl = getPublicFrontendUrl();
  const consoleUrl = `${frontendUrl}/category-manager/enterprise-inquiries`;
  const subject = `[Enterprise Inquiry] New Inquiry from ${inquiry.companyName || MAILER_NOT_SPECIFIED}`;

  const inner = `
    <p>A buyer has submitted a new <strong>Enterprise Contracts</strong> inquiry from the Subscription Center.</p>
    
    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 18px 20px; margin: 18px 0;">
      <h3 style="margin: 0 0 12px 0; color: #0f172a; font-size: 15px; border-bottom: 2px solid #e2e8f0; padding-bottom: 8px;">
        Inquiry Details
      </h3>
      <table style="width: 100%; border-collapse: collapse; font-size: 13px; line-height: 1.8;">
        <tr>
          <td style="width: 35%; color: #64748b; font-weight: 600; padding: 4px 0;">Company Name:</td>
          <td style="color: #0f172a; font-weight: bold; padding: 4px 0;">${companyName}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0;">Corporate Email:</td>
          <td style="padding: 4px 0;">
            <a href="mailto:${email}" style="color: #0284c7; font-weight: 600; text-decoration: none;">${email}</a>
          </td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0;">Mobile Number:</td>
          <td style="padding: 4px 0;">
            <a href="tel:${mobile}" style="color: #0f172a; font-weight: 600; text-decoration: none;">${mobile}</a>
          </td>
        </tr>
        ${buyerAccountId ? `
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0;">Buyer Account ID:</td>
          <td style="color: #475569; font-family: monospace; font-size: 12px; padding: 4px 0;">${buyerAccountId}</td>
        </tr>
        ` : ''}
        ${notes ? `
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0; vertical-align: top;">Notes:</td>
          <td style="color: #334155; padding: 4px 0;">${notes}</td>
        </tr>
        ` : ''}
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0;">Inquiry Reference ID:</td>
          <td style="color: #64748b; font-family: monospace; font-size: 12px; padding: 4px 0;">${inquiryId}</td>
        </tr>
        <tr>
          <td style="color: #64748b; font-weight: 600; padding: 4px 0;">Submitted At:</td>
          <td style="color: #475569; padding: 4px 0;">${dateFormatted} IST</td>
        </tr>
      </table>
    </div>

    <div style="background: #eff6ff; border-left: 4px solid #0284c7; padding: 12px 16px; border-radius: 4px; margin: 18px 0; font-size: 13px; color: #1e3a8a;">
      <strong>Action Required:</strong> Please contact the buyer within 24 hours to discuss customized contract terms, volume discounts, or SLA customizations.
    </div>

    <div style="text-align: center; margin: 26px 0 16px 0;">
      <a href="${consoleUrl}" style="background: #0284c7; color: #ffffff; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 14px; display: inline-block;">
        Open Category Manager Console
      </a>
    </div>
  `;

  return {
    from: fromAddress(),
    to,
    replyTo: inquiry.email || undefined,
    subject,
    text: `New Enterprise Contract Inquiry\n\nCompany Name: ${inquiry.companyName || MAILER_NOT_SPECIFIED}\nCorporate Email: ${inquiry.email || MAILER_NOT_SPECIFIED}\nMobile: ${inquiry.mobile || MAILER_NOT_SPECIFIED}\nInquiry ID: ${inquiry.id || MAILER_NOT_SPECIFIED}\nSubmitted At: ${dateFormatted} IST\n\nView details: ${consoleUrl}`,
    html: wrapEmail('ENTERPRISE CONTRACTS', 'New Custom Contract Request', inner),
  };
}

async function sendEnterpriseInquiryNotificationEmail(inquiry, options = {}) {
  const recipientEmail = options.recipientEmail || getEnterpriseInquiryRecipient();
  const message = buildEnterpriseInquiryNotificationEmail({ inquiry, recipientEmail });
  return deliver(asAutoReply(message), 'enterprise contract inquiry notification', options);
}

function buildEnterpriseInquiryBuyerConfirmationEmail(inquiry = {}) {
  const to = inquiry.email;
  const companyName = escapeHtml(inquiry.companyName || MAILER_NOT_SPECIFIED);
  const inquiryId = escapeHtml(inquiry.id || MAILER_NOT_SPECIFIED);
  const dateFormatted = new Date(inquiry.createdAt || Date.now()).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    dateStyle: 'medium',
    timeStyle: 'short',
  });

  const frontendUrl = getPublicFrontendUrl();
  const subscriptionCenterUrl = `${frontendUrl}/buyer/subscription-center`;
  const subject = `We have received your Enterprise Contracts inquiry - Procucev`;

  const inner = `
    <p>Dear <strong>${companyName}</strong>,</p>
    <p>Thank you for reaching out to us regarding customized Enterprise Contract terms and volume procurement.</p>

    <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 8px; padding: 16px 20px; margin: 18px 0;">
      <h4 style="margin: 0 0 10px 0; color: #0f172a; font-size: 14px;">Inquiry Reference Summary</h4>
      <p style="margin: 4px 0; font-size: 13px; color: #475569;">
        <strong>Reference ID:</strong> <span style="font-family: monospace;">${inquiryId}</span>
      </p>
      <p style="margin: 4px 0; font-size: 13px; color: #475569;">
        <strong>Submitted At:</strong> ${dateFormatted} IST
      </p>
      <p style="margin: 4px 0; font-size: 13px; color: #475569;">
        <strong>Contact Email:</strong> ${escapeHtml(inquiry.email || '')}
      </p>
      <p style="margin: 4px 0; font-size: 13px; color: #475569;">
        <strong>Contact Mobile:</strong> ${escapeHtml(inquiry.mobile || '')}
      </p>
    </div>

    <p style="font-size: 13px; color: #334155;">
      Our Enterprise Category Management team will reach out to you within <strong>24 hours</strong> with customized terms tailored to your organization’s procurement requirements.
    </p>

    <div style="text-align: center; margin: 24px 0 16px 0;">
      <a href="${subscriptionCenterUrl}" style="background: #0284c7; color: #ffffff; padding: 11px 22px; border-radius: 6px; text-decoration: none; font-weight: bold; font-size: 13px; display: inline-block;">
        Return to Subscription Center
      </a>
    </div>

    <p style="margin-top: 24px; font-size: 13px; color: #475569;">
      Best regards,<br/>
      <strong>Procucev Enterprise Contracts Team</strong>
    </p>
  `;

  return {
    from: fromAddress(),
    to,
    subject,
    text: `Dear ${inquiry.companyName || MAILER_NOT_SPECIFIED},\n\nThank you for reaching out regarding Procucev Enterprise Contracts.\nWe have received your inquiry (Ref: ${inquiry.id || MAILER_NOT_SPECIFIED}).\nOur Enterprise Contracts team will reach out to you at ${inquiry.email} or ${inquiry.mobile} within 24 hours.\n\nBest regards,\nProcucev Enterprise Contracts Team`,
    html: wrapEmail('PROCUCEV ENTERPRISE', 'Inquiry Received', inner),
  };
}

async function sendEnterpriseInquiryBuyerConfirmationEmail(inquiry, options = {}) {
  if (!inquiry || !inquiry.email) return { sent: false, success: false, status: 'skipped', reason: 'missing recipient email' };
  const message = buildEnterpriseInquiryBuyerConfirmationEmail(inquiry);
  return deliver(asAutoReply(message), 'enterprise inquiry buyer confirmation', options);
}

async function sendTransactionalEmail(templateKey, recipientEmail, params = {}, options = {}) {
  const transactionalEmailTemplates = require('./transactionalEmailTemplates');
  return transactionalEmailTemplates.sendTransactionalEmail(templateKey, recipientEmail, params, options);
}

function isConfigured() {
  return (
    gmailIdentities().length > 0 ||
    mailTransport.configuredHttpProviders().length > 0 ||
    Boolean(getEnv('SMTP_USER') && getEnv('SMTP_PASSWORD'))
  );
}

function isVendorConfigured() {
  return isVendorGmailApiConfigured() || Boolean(process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS && process.env.VENDOR_SMTP_PASSWORD);
}

async function sendPortalDailyRfqSummaryEmail({ to, buyerName, reportDate, displayDate, rfqs }) {
  const { buildPortalDailyRfqSummaryTemplate } = require('./transactionalEmailTemplates');
  const rendered = buildPortalDailyRfqSummaryTemplate({ buyerName, reportDate, displayDate, rfqs });
  return deliver(
    {
      from: fromAddress(),
      to,
      subject: rendered.subject,
      html: rendered.html,
      text: rendered.text,
    },
    'Portal Daily RFQ Summary'
  );
}

module.exports = {
  getTransporter,
  getVendorTransporter,
  vendorFromAddress,
  vendorGatewayAddress,
  deliverVendor,
  sendOtpEmail,
  sendRfqInviteEmail,
  buildRfqInviteMessageId,
  sendQuoteReceivedEmail,
  buildRfqInviteEmail,
  buildRfqMinorShortfallEmail,
  sendRfqMinorShortfallEmail,
  isBuyerUploadedVendor,
  buildQuoteReceivedEmail,
  sendRequisitionNotificationEmail,
  buildRequisitionEmail,
  fromAddress,
  emailGatewayAddress,
  vendorSignInUrl,
  buyerPortalUrl,
  buildUnauthorizedBuyerEmail,
  sendUnauthorizedBuyerNotificationEmail,
  categoryList,
  buildVendorCategoryMappingEmail,
  buildVendorSelfMappingEmail,
  buildVendorOnboardingEmail,
  buildVendorBulkImportInvitationEmail,
  buildBuyerCredentialsEmail,
  sendBuyerCredentialsEmail,
  sendVendorCredentialsEmail,
  buildBuyerOnboardingWithRfqEmail,
  sendBuyerOnboardingWithRfqEmail,
  buildBuyerProfileCompletionReminderEmail,
  sendBuyerProfileCompletionReminderEmail,
  buildRatingRevisionEmail,
  buildVendorEvaluationRequestEmail,
  sendVendorEvaluationRequestEmail,
  sendVendorIngestionEmail,
  buildRfqAcknowledgementEmail,
  sendRfqAcknowledgementEmail,
  sendPortalDailyRfqSummaryEmail,
  sendRfqNotCreatedEmail,
  buildRfqNotCreatedEmail,
  buildQuoteAcknowledgementEmail,
  sendQuoteAcknowledgementEmail,
  buildQuoteFailureEmail,
  sendQuoteFailureEmail,
  buildRfqFinalComparisonEmail,
  sendRfqFinalComparisonEmail,
  buildRfqAutoClosureAcknowledgementEmail,
  sendRfqAutoClosureAcknowledgementEmail,
  buildComplexRfqPortalRedirectEmail,
  sendComplexRfqPortalRedirectEmail,
  buildVendorIssueAcknowledgementEmail,
  sendVendorIssueAcknowledgementEmail,
  buildVendorCategoryMismatchEmail,
  sendVendorCategoryMismatchEmail,
  buildMode3EvalRequestEmail,
  sendMode3EvalRequestEmail,
  buildMode3GenericRejectionEmail,
  sendMode3GenericRejectionEmail,
  buildMode3TeaserInviteEmail,
  vendorUpgradeUrl,
  buildVendorCreditsExhaustedEmail,
  sendVendorCreditsExhaustedEmail,
  isConfigured,
  isVendorConfigured,
  isGmailApiConfigured,
  isVendorGmailApiConfigured,
  getVendorGmailOAuthClient,
  isVendorInviteGmailApiConfigured,
  getVendorInviteGmailOAuthClient,
  resolveVendorInviteRouting,
  buildVendorInvitePortalRedirectEmail,
  sendVendorInvitePortalRedirectEmail,
  buildMissingGstAcknowledgementEmail,
  sendMissingGstAcknowledgementEmail,
  isQuoteAlertGmailApiConfigured,
  getGmailOAuthClient,
  getGmailProviderKey,
  deliver,
  getDeliveryHealth,
  DELIVERY_CHANNEL,
  notificationsAddress,
  getPublicFrontendUrl,
  getLogoUrl,
  getEnterpriseInquiryRecipient,
  buildEnterpriseInquiryNotificationEmail,
  sendEnterpriseInquiryNotificationEmail,
  buildEnterpriseInquiryBuyerConfirmationEmail,
  sendEnterpriseInquiryBuyerConfirmationEmail,
  sendTransactionalEmail,
  buildEmail1_RfqCreatedAccountAutoCreated,
  buildEmail2_RfqCreated,
  buildEmail3_NewRfqIntimation,
  buildEmail4_NewRfqToQuote,
  buildEmail5_QuotationsReadyToCompare,
  buildEmail6_ActivateYourAccount,
  buildEmail7_RfqNeedsMoreInformation,
  buildEmail8_NoQuotesYet,
  buildEmail9_QuoteDeadlineReminder,
  buildEmail10_LowOrZeroCredits,
  buildEmail11_QuoteSubmitted,
  buildEmail12_RfqRevisedBuyerQuestion,
  buildEmail13_CompleteYourProfile,
  renderTransactionalEmail,
};

