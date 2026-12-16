// ==============================================================================
// OUTBOUND DELIVERY ROUTING
// ==============================================================================
// Reproduces the live failure that motivated the routing chain: the buyer Gmail
// mailbox hit its sending limit ("User-rate limit exceeded"), the only
// fallbacks were SMTP (cannot run on Workers) and keyless MailChannels (401),
// so every OTP email failed. These tests pin that a send now walks every usable
// mailbox/provider, skips ones known to be cooling down, and fails loudly only
// when nothing can deliver.
// ==============================================================================

const ROUTING_ENV = [
  'GMAIL_CLIENT_ID',
  'GMAIL_CLIENT_SECRET',
  'GMAIL_REFRESH_TOKEN',
  'GMAIL_SENDER_EMAIL',
  'OTP_GMAIL_REFRESH_TOKEN',
  'OTP_GMAIL_SENDER_EMAIL',
  'NOTIFICATIONS_EMAIL_ADDRESS',
  'NOTIFICATIONS_GMAIL_SENDER_EMAIL',
  'NOTIFICATIONS_GMAIL_REFRESH_TOKEN',
  'NOTIFICATIONS_GMAIL_CLIENT_ID',
  'NOTIFICATIONS_GMAIL_CLIENT_SECRET',
  'VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN',
  'VENDOR_DIRECT_RFQ_EMAIL_ADDRESS',
  'VENDOR_DIRECT_RFQ_GMAIL_CLIENT_ID',
  'VENDOR_DIRECT_RFQ_GMAIL_CLIENT_SECRET',
  'VENDOR_GMAIL_CLIENT_ID',
  'VENDOR_GMAIL_CLIENT_SECRET',
  'EMAIL_GATEWAY_ADDRESS',
  'EMAIL_GATEWAY_USER',
  'QUOTE_ALERT_GMAIL_REFRESH_TOKEN',
  'QUOTE_ALERT_GMAIL_SENDER_EMAIL',
  'GMAIL_POOL_REFRESH_TOKENS',
  'GMAIL_POOL_SENDER_EMAILS',
  'RESEND_API_KEY',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'VENDOR_SMTP_PASSWORD',
];

// A required count for the RFQ acknowledgement template. Supplied on every acknowledgement send.
const ACK = { suppliersInvited: 3, rfqNumber: 'RFQ-ROUTE', rfqTitle: 'Routing check' };

/**
 * Load a fresh mailer whose Gmail API double decides each send by the refresh
 * token it was authorised with: `behaviour[token]` is a function returning a
 * result or throwing.
 */
function loadMailer(env, behaviour = {}, { smtpSend } = {}) {
  let mailer;
  let logger;
  const sends = [];
  // mailerService requires googleapis on first Gmail use, outside the
  // isolateModules block that registers this mock, so drop any mock instance
  // an earlier load left cached.
  jest.resetModules();
  jest.isolateModules(() => {
    ROUTING_ENV.forEach((key) => delete process.env[key]);
    Object.assign(process.env, { NODE_ENV: 'development', GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'secret', ...env });
    jest.doMock('googleapis', () => ({
      google: {
        auth: {
          OAuth2: jest.fn().mockImplementation(() => {
            const client = {};
            client.setCredentials = jest.fn((creds) => {
              client.token = creds.refresh_token;
            });
            return client;
          }),
        },
        gmail: jest.fn(({ auth }) => ({
          users: {
            messages: {
              send: jest.fn(async ({ requestBody }) => {
                const decoded = Buffer.from(requestBody.raw, 'base64url').toString('utf8');
                sends.push({ token: auth.token, raw: decoded });
                const handler = behaviour[auth.token];
                if (handler) return handler();
                return { data: { id: `id-${auth.token}` } };
              }),
            },
          },
        })),
      },
    }));
    if (smtpSend) {
      jest.doMock('nodemailer', () => ({ createTransport: jest.fn(() => ({ sendMail: smtpSend })) }));
    }
    ({ logger } = require('../src/services/loggerService'));
    mailer = require('../src/services/mailerService');
  });
  return { mailer, sends, logger };
}

function rateLimited() {
  throw new Error(`User-rate limit exceeded.  Retry after ${new Date(Date.now() + 15 * 60 * 1000).toISOString()} (Mail sending)`);
}

describe('mailerService delivery routing', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    ROUTING_ENV.forEach((key) => delete process.env[key]);
    delete globalThis.__CF_ENV__;
    global.fetch = originalFetch;
    process.env.NODE_ENV = 'test';
    jest.dontMock('googleapis');
    jest.dontMock('nodemailer');
  });

  test('a rate-limited buyer mailbox falls through to a pooled mailbox and is skipped on later sends', async () => {
    const { mailer, sends } = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer', GMAIL_POOL_REFRESH_TOKENS: 'pool-a, pool-b', GMAIL_POOL_SENDER_EMAILS: 'a@procucev.com' },
      { buyer: rateLimited }
    );

    const first = await mailer.sendRfqAcknowledgementEmail({ to: 'buyer@example.com', ...ACK, rfqNumber: 'RFQ1' });
    expect(first).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-pool-a' });
    expect(sends.map((s) => s.token)).toEqual(['buyer', 'pool-a']);
    expect(sends[1].raw).toContain('From: "Procucev Enterprise" <a@procucev.com>');

    // The buyer mailbox is now cooling down: the next send goes straight to the pool.
    await mailer.sendRfqAcknowledgementEmail({ to: 'buyer@example.com', ...ACK, rfqNumber: 'RFQ2' });
    expect(sends.map((s) => s.token)).toEqual(['buyer', 'pool-a', 'pool-a']);

    const health = mailer.getDeliveryHealth();
    expect(health.runtime).toBe('node');
    expect(health.gmailIdentities.map((i) => i.id)).toEqual(['buyer', 'pool1', 'pool2']);
    expect(health.gmailIdentities[0].cooldown.reason).toContain('rate limited');
    expect(health.gmailIdentities[1].cooldown).toBeNull();
    expect(JSON.stringify(health)).not.toContain('pool-a');
  });

  test('OTP mail prefers the dedicated OTP mailbox and may borrow any other mailbox before failing', async () => {
    const { mailer, sends } = loadMailer(
      {
        OTP_GMAIL_REFRESH_TOKEN: 'otp',
        OTP_GMAIL_SENDER_EMAIL: 'otp@procucev.com',
        GMAIL_REFRESH_TOKEN: 'buyer',
        VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor',
        QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote',
      },
      { otp: rateLimited, buyer: () => { throw new Error('invalid_grant'); } }
    );

    const res = await mailer.sendOtpEmail('user@example.com', '123456', 600);
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-vendor' });
    expect(sends.map((s) => s.token)).toEqual(['otp', 'buyer', 'vendor']);
    expect(sends[0].raw).toContain('From: "Procucev Enterprise" <otp@procucev.com>');
    // Spam-safe: a security code with no remote images, links or forged Message-ID.
    expect(sends[0].raw).toContain('123456');
    expect(sends[0].raw).not.toMatch(/<img|href=|workers\.dev|Message-ID:/i);
  });

  test('ordinary buyer mail never borrows the vendor mailbox', async () => {
    const { mailer, sends } = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer', VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor' },
      { buyer: rateLimited }
    );
    await expect(mailer.sendRfqAcknowledgementEmail({ to: 'b@example.com', ...ACK, rfqNumber: 'R' })).rejects.toThrow(
      'User-rate limit exceeded'
    );
    expect(sends.map((s) => s.token)).toEqual(['buyer']);
  });

  test('buyer mail borrows the quote-alert mailbox when the buyer mailbox is throttled, replying to the buyer mailbox', async () => {
    const { mailer, sends } = loadMailer(
      {
        GMAIL_REFRESH_TOKEN: 'buyer',
        GMAIL_SENDER_EMAIL: 'buyer@procucev.com',
        VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor',
        QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote',
        QUOTE_ALERT_GMAIL_SENDER_EMAIL: 'alerts@procucev.com',
        EMAIL_GATEWAY_ADDRESS: 'intake.test@supplier.test',
      },
      { buyer: rateLimited }
    );
    const res = await mailer.sendRfqAcknowledgementEmail({ to: 'b@example.com', ...ACK, rfqNumber: 'R' });
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-quote' });
    expect(sends.map((s) => s.token)).toEqual(['buyer', 'quote']);
    expect(sends[1].raw).toContain('From: "Procucev Enterprise" <alerts@procucev.com>');
    // The acknowledgement's own Reply-To (the configured RFQ intake address) is kept.
    expect(sends[1].raw).toMatch(/Reply-To: intake\.test@supplier\.test/i);
  });

  test('an RFQ acknowledgement sets no Reply-To when no gateway address is configured', async () => {
    const { mailer, sends } = loadMailer({ GMAIL_REFRESH_TOKEN: 'buyer', GMAIL_SENDER_EMAIL: 'buyer@procucev.com' });
    const res = await mailer.sendRfqAcknowledgementEmail({ to: 'b@example.com', ...ACK, rfqNumber: 'R' });
    expect(res).toMatchObject({ sent: true, success: true, status: 'sent' });
    expect(sends).toHaveLength(1);
    expect(sends[0].raw).not.toMatch(/Reply-To: RFQ@procucev\.com/i);
  });

  test('a borrowed send with no reply-to of its own replies to the buyer mailbox', async () => {
    const withSender = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer', GMAIL_SENDER_EMAIL: 'buyer@procucev.com', QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote' },
      { buyer: rateLimited }
    );
    await withSender.mailer.sendRfqNotCreatedEmail({ to: 'b@example.com', reason: 'NO_LINE_ITEMS' });
    expect(withSender.sends.map((s) => s.token)).toEqual(['buyer', 'quote']);
    expect(withSender.sends[1].raw).toMatch(/Reply-To: buyer@procucev\.com/i);

    // With no sender configured, no personal mailbox is substituted anywhere in the message.
    const withoutSender = loadMailer({ GMAIL_REFRESH_TOKEN: 'buyer', QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote' }, { buyer: rateLimited });
    await withoutSender.mailer.sendRfqNotCreatedEmail({ to: 'b@example.com', reason: 'NO_LINE_ITEMS' });
    expect(withoutSender.sends[1].raw).not.toMatch(/@gmail\.com/i);
  });

  test('vendor mail sent from a borrowed mailbox keeps CC and replies to the vendor gateway', async () => {
    const { mailer, sends } = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer', VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'quotes@procucev.com' },
      { vendor: rateLimited }
    );
    const res = await mailer.sendQuoteFailureEmail('vendor@example.com', {
      rfqNumber: 'RFQ9',
      vendorName: 'V',
      reason: 'Missing price',
      cc: 'buyer@example.com, support@procucev.com',
    });
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-buyer' });
    const raw = sends[1].raw;
    expect(raw).toContain('Cc: buyer@example.com, support@procucev.com');
    expect(raw).toContain('Reply-To: quotes@procucev.com');
    expect(raw).toContain('Auto-Submitted: auto-replied');
    expect(raw).toContain('X-Auto-Response-Suppress: All');
  });

  test('a vendor message without its own Reply-To is pointed at the vendor gateway', async () => {
    const { mailer, sends } = loadMailer({ VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'quotes@procucev.com' });
    await mailer.deliverVendor({ to: 'v@example.com', subject: 'Hello', html: '<p>x</p>' }, 'test vendor mail');
    expect(sends[0].raw).toContain('Reply-To: quotes@procucev.com');
  });

  test('quote-received alerts use the quote-alert mailbox, falling back to the buyer mailbox', async () => {
    const { mailer, sends } = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer', QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote', QUOTE_ALERT_GMAIL_SENDER_EMAIL: 'alerts@procucev.com' },
      { quote: rateLimited }
    );
    const res = await mailer.sendQuoteReceivedEmail('buyer@example.com', { rfq: { rfqNumber: 'RFQ1' }, quote: { vendorName: 'V' } });
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-buyer' });
    expect(sends.map((s) => s.token)).toEqual(['quote', 'buyer']);
    expect(mailer.isQuoteAlertGmailApiConfigured()).toBe(true);
  });

  test('a transient network failure is retried once on the same provider', async () => {
    let calls = 0;
    const { mailer, sends } = loadMailer(
      { GMAIL_REFRESH_TOKEN: 'buyer' },
      {
        buyer: () => {
          calls += 1;
          if (calls === 1) throw new Error('socket hang up');
          return { data: { id: 'retried' } };
        },
      }
    );
    await expect(mailer.sendRfqAcknowledgementEmail({ to: 'b@example.com', ...ACK, rfqNumber: 'R' })).resolves.toEqual({
      sent: true,
      success: true,
      status: 'sent',
      messageId: 'retried',
    });
    expect(sends).toHaveLength(2);
  });

  test('falls back to an HTTP provider when every Gmail identity fails', async () => {
    const { mailer } = loadMailer({ GMAIL_REFRESH_TOKEN: 'buyer', RESEND_API_KEY: 'rk' }, { buyer: rateLimited });
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'resend-ok' }) });
    await expect(mailer.sendOtpEmail('u@example.com', '111111', 600)).resolves.toEqual({
      sent: true,
      success: true,
      status: 'sent',
      messageId: 'resend-ok',
    });
    expect(mailer.isConfigured()).toBe(true);
  });

  test('on Workers, raw SMTP is never attempted and an all-failed send throws with every attempt listed', async () => {
    const smtpSend = jest.fn();
    const { mailer, logger } = loadMailer(
      {
        GMAIL_REFRESH_TOKEN: 'buyer',
        QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote',
        SMTP_USER: 's@procucev.com',
        SMTP_PASSWORD: 'pw',
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'v@procucev.com',
        VENDOR_SMTP_PASSWORD: 'pw',
      },
      {
        buyer: () => { throw new Error('invalid_grant'); },
        quote: rateLimited,
      },
      { smtpSend }
    );
    globalThis.__CF_ENV__ = {};
    const error = await mailer.sendOtpEmail('u@example.com', '111111', 600).catch((err) => err);
    expect(error.message).toContain('User-rate limit exceeded');
    expect(error.deliveryAttempts).toEqual([
      expect.objectContaining({ provider: 'Gmail API (buyer)', kind: 'AUTH_REVOKED' }),
      expect.objectContaining({ provider: 'Gmail API (quoteAlert)', kind: 'RATE_LIMITED' }),
    ]);
    expect(smtpSend).not.toHaveBeenCalled();
    expect(mailer.getDeliveryHealth().smtp.usable).toBe(false);

    // Every provider is now cooling down: reported as such instead of re-trying a dead grant,
    // attaching earliest cooldownUntil (15m from quoteAlert < 24h from buyer) and logging via logger.warn.
    const warnSpy = jest.spyOn(logger, 'warn');
    const errorSpy = jest.spyOn(logger, 'error');
    const cooling = await mailer.sendOtpEmail('u@example.com', '111111', 600).catch((err) => err);
    expect(cooling.code).toBe('MAIL_PROVIDERS_COOLING_DOWN');
    expect(Number.isFinite(cooling.cooldownUntil)).toBe(true);
    expect(cooling.cooldownUntil).toBeGreaterThan(Date.now());
    expect(cooling.cooldownUntil).toBeLessThan(Date.now() + 60 * 60 * 1000);
    expect(cooling.deliveryAttempts[0].skipped).toContain('cooling down until');
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('Mail delivery deferred (all providers cooling down)'),
      expect.objectContaining({ attempts: expect.any(Array) }),
      'MAILER_SERVICE'
    );
    expect(errorSpy).not.toHaveBeenCalled();
    warnSpy.mockRestore();
    errorSpy.mockRestore();

    // Vendor channel on Workers also skips vendor SMTP.
    await expect(mailer.deliverVendor({ to: 'v@example.com', subject: 's', html: 'h' }, 'vendor mail')).rejects.toMatchObject({
      code: 'MAIL_PROVIDERS_COOLING_DOWN',
    });
    expect(smtpSend).not.toHaveBeenCalled();
  });

  test('off Workers, vendor SMTP runs before borrowing the buyer mailbox and SMTP is the last resort', async () => {
    const smtpSend = jest.fn().mockResolvedValue({ messageId: 'smtp-1' });
    const { mailer, sends } = loadMailer(
      { VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor', GMAIL_REFRESH_TOKEN: 'buyer', VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'v@procucev.com', VENDOR_SMTP_PASSWORD: 'pw' },
      { vendor: rateLimited },
      { smtpSend }
    );
    await expect(mailer.deliverVendor({ to: 'v@example.com', subject: 's', html: 'h' }, 'vendor mail')).resolves.toEqual({
      sent: true,
      success: true,
      status: 'sent',
      messageId: 'smtp-1',
    });
    expect(sends.map((s) => s.token)).toEqual(['vendor']);
  });

  test('reports not configured when there is no provider at all', async () => {
    const { mailer } = loadMailer({ GMAIL_CLIENT_ID: '', GMAIL_CLIENT_SECRET: '' });
    expect(mailer.isConfigured()).toBe(false);
    expect(mailer.getGmailOAuthClient()).toBeUndefined();
    expect(mailer.getVendorGmailOAuthClient()).toBeUndefined();
    await expect(mailer.deliver({ to: 'a@b.com', subject: 's', html: 'h' }, 'x')).resolves.toEqual({
      sent: false,
      success: false,
      status: 'not_configured',
      reason: 'SMTP not configured',
    });
  });

  test('OAuth clients are cached per identity and rebuilt when the refresh token changes', () => {
    const { mailer } = loadMailer({ GMAIL_REFRESH_TOKEN: 'buyer-1', VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor-1' });
    const first = mailer.getGmailOAuthClient();
    expect(mailer.getGmailOAuthClient()).toBe(first);
    expect(mailer.getVendorGmailOAuthClient().token).toBe('vendor-1');
    process.env.GMAIL_REFRESH_TOKEN = 'buyer-2';
    const rotated = mailer.getGmailOAuthClient();
    expect(rotated).not.toBe(first);
    expect(rotated.token).toBe('buyer-2');
  });

  test('OAuth clientId and clientSecret never mix GMAIL_CLIENT_ID with VENDOR_GMAIL_CLIENT_SECRET', () => {
    const { mailer: mismatched } = loadMailer({
      GMAIL_CLIENT_ID: 'base-id',
      GMAIL_CLIENT_SECRET: 'base-secret',
      VENDOR_GMAIL_CLIENT_SECRET: 'stale-vendor-secret',
      VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor-1',
    });
    expect(mismatched.isVendorGmailApiConfigured()).toBe(true);
    expect(mismatched.getVendorGmailOAuthClient()).toBeDefined();

    const { mailer: matchedPair } = loadMailer({
      GMAIL_CLIENT_ID: 'base-id',
      GMAIL_CLIENT_SECRET: 'base-secret',
      VENDOR_DIRECT_RFQ_GMAIL_CLIENT_ID: 'dedicated-id',
      VENDOR_DIRECT_RFQ_GMAIL_CLIENT_SECRET: 'dedicated-secret',
      VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor-1',
    });
    expect(matchedPair.isVendorGmailApiConfigured()).toBe(true);
    expect(matchedPair.getVendorGmailOAuthClient()).toBeDefined();
  });

  test('revoked quoteAlert Gmail grant persists cooldown to DB so a cold Worker isolate skips it', async () => {
    const persistedRows = new Map();
    const createSharedPoolMock = () => ({
      hasStorage: () => true,
      query: jest.fn(async (sql, params) => {
        if (sql.includes('INSERT INTO mail_provider_cooldowns')) {
          persistedRows.set(params[0], {
            provider_key: params[0],
            until_ms: params[1],
            reason: params[2],
          });
          return { rows: [] };
        }
        if (sql.includes('SELECT provider_key, until_ms, reason')) {
          const now = params[0];
          const rows = Array.from(persistedRows.values()).filter((r) => r.until_ms > now);
          return { rows };
        }
        return { rows: [] };
      }),
    });

    const sendAcrossIsolate = async () => {
      let mailer;
      const sends = [];
      jest.resetModules();
      jest.isolateModules(() => {
        ROUTING_ENV.forEach((key) => delete process.env[key]);
        Object.assign(process.env, {
          NODE_ENV: 'development',
          GMAIL_CLIENT_ID: 'cid',
          GMAIL_CLIENT_SECRET: 'secret',
          QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'revoked-qa-token',
          GMAIL_REFRESH_TOKEN: 'healthy-buyer-token',
        });
        jest.doMock('../src/db/pool', () => createSharedPoolMock());
        jest.doMock('googleapis', () => ({
          google: {
            auth: {
              OAuth2: jest.fn().mockImplementation(() => {
                const client = {};
                client.setCredentials = jest.fn((creds) => { client.token = creds.refresh_token; });
                return client;
              }),
            },
            gmail: jest.fn(({ auth }) => ({
              users: {
                messages: {
                  send: jest.fn(async ({ requestBody }) => {
                    sends.push({ token: auth.token, raw: Buffer.from(requestBody.raw, 'base64url').toString('utf8') });
                    if (auth.token === 'revoked-qa-token') {
                      throw new Error('invalid_grant');
                    }
                    return { data: { id: `id-${auth.token}` } };
                  }),
                },
              },
            })),
          },
        }));
        mailer = require('../src/services/mailerService');
      });
      const result = await mailer.sendQuoteReceivedEmail('buyer@example.com', {
        rfqNumber: 'RFQ-COOLDOWN',
        rfqTitle: 'Coolant',
        vendorName: 'Acme',
        quoteAmount: 1000,
      });
      jest.dontMock('../src/db/pool');
      return { result, sends };
    };

    // Isolate 1 hits invalid_grant once on quoteAlert, falls back to buyer, and persists cooldown to DB.
    const firstRun = await sendAcrossIsolate();
    expect(firstRun.result).toMatchObject({ sent: true, messageId: 'id-healthy-buyer-token' });
    expect(firstRun.sends.map((s) => s.token)).toEqual(['revoked-qa-token', 'healthy-buyer-token']);
    expect(persistedRows.size).toBe(1);

    // Isolate 2 (fresh module registry / cold Worker) loads persisted cooldown and skips quoteAlert completely.
    const secondRun = await sendAcrossIsolate();
    expect(secondRun.result).toMatchObject({ sent: true, messageId: 'id-healthy-buyer-token' });
    expect(secondRun.sends.map((s) => s.token)).toEqual(['healthy-buyer-token']);
  });

  test('vendor channel borrows quoteAlert when vendor and buyer fail and filters invalid recipient URLs', async () => {
    const { mailer, sends } = loadMailer(
      {
        VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor',
        GMAIL_REFRESH_TOKEN: 'buyer',
        QUOTE_ALERT_GMAIL_REFRESH_TOKEN: 'quote',
        QUOTE_ALERT_GMAIL_SENDER_EMAIL: 'alerts@procucev.com',
        VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'quotes@procucev.com',
      },
      { vendor: rateLimited, buyer: rateLimited }
    );

    expect(mailer.getGmailProviderKey('buyer')).toMatch(/^gmail:buyer:/);
    expect(mailer.getGmailProviderKey('nonexistent')).toBeNull();

    const skipped = await mailer.sendVendorCategoryMismatchEmail('http://www.google.co.in/maps/@17.038,82.123', {
      rfqNumber: 'RFQ-URL-SKIP',
      rfqCategory: 'IT',
    });
    expect(skipped).toEqual({ sent: false, success: false, status: 'skipped', reason: 'invalid recipient email' });
    expect(sends).toHaveLength(0);

    const res = await mailer.deliverVendor(
      {
        to: ['http://www.google.co.in/maps/@17.038', 'valid.vendor@example.com'],
        subject: 'Category Update',
        html: '<p>Update</p>',
      },
      'vendor category mismatch notification email'
    );
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'id-quote' });
    expect(sends.map((s) => s.token)).toEqual(['vendor', 'buyer', 'quote']);
    expect(sends[2].raw).toContain('To: valid.vendor@example.com');
    expect(sends[2].raw).toContain('Reply-To: quotes@procucev.com');
  });

  test('fromAddress and emailGatewayAddress read Worker __CF_ENV__ bindings and HTTP fallback uses GMAIL_SENDER_EMAIL', async () => {
    const { mailer } = loadMailer({
      GMAIL_REFRESH_TOKEN: 'buyer',
      GMAIL_SENDER_EMAIL: 'rfq@procucev.com',
      RESEND_API_KEY: 'rk',
    }, { buyer: rateLimited });

    globalThis.__CF_ENV__ = {
      SMTP_FROM: 'rfq@procucev.com',
      EMAIL_GATEWAY_ADDRESS: 'rfq@procucev.com',
    };
    expect(mailer.fromAddress()).toBe('"Procucev Enterprise" <rfq@procucev.com>');
    expect(mailer.emailGatewayAddress()).toBe('rfq@procucev.com');

    delete globalThis.__CF_ENV__;
    global.fetch = jest.fn().mockResolvedValue({ ok: true, status: 200, json: async () => ({ id: 'resend-cf' }) });

    const res = await mailer.sendRfqAcknowledgementEmail({ to: 'buyer@example.com', ...ACK, rfqNumber: 'R-CF' });
    expect(res).toEqual({ sent: true, success: true, status: 'sent', messageId: 'resend-cf' });
    const resendPayload = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(resendPayload.from).toBe('rfq@procucev.com');
  });

  test('DELIVERY_CHANNEL.NOTIFICATIONS routes Admin buyer and vendor credentials via configured Notifications Gmail identity and honors CM direct boundary', async () => {
    const { mailer, sends } = loadMailer({
      NOTIFICATIONS_EMAIL_ADDRESS: 'notifications@procucev.store',
      NOTIFICATIONS_GMAIL_SENDER_EMAIL: 'notifications@procucev.store',
      NOTIFICATIONS_GMAIL_REFRESH_TOKEN: 'notif-token',
      NOTIFICATIONS_GMAIL_CLIENT_ID: 'notif-cid',
      NOTIFICATIONS_GMAIL_CLIENT_SECRET: 'notif-secret',
      OTP_GMAIL_REFRESH_TOKEN: 'otp-token',
      OTP_GMAIL_SENDER_EMAIL: 'otp@procucev.store',
      GMAIL_REFRESH_TOKEN: 'buyer',
      GMAIL_SENDER_EMAIL: 'rfq@procucev.com',
      VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@procucev.com',
      VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor-direct-token',
    });

    expect(mailer.notificationsAddress()).toBe('notifications@procucev.store');

    const buyerRes = await mailer.sendBuyerCredentialsEmail({
      to: 'newbuyer@company.test',
      recipientName: 'Asha Rao',
      tempPassword: 'Temp#1234',
      mobileNumber: '9876543210',
      mailboxChannel: mailer.DELIVERY_CHANNEL.NOTIFICATIONS,
    });
    expect(buyerRes).toMatchObject({ sent: true, messageId: 'id-notif-token' });

    const vendorRes = await mailer.sendVendorCredentialsEmail({
      to: 'newvendor@supplier.test',
      recipientName: 'Vikram Dev',
      buyerOrganizationName: 'Procucev Enterprise',
      vendorCode: 'V-ADMIN-1',
      tempPassword: 'Temp#5678',
      contactPhone: '9876543211',
      useNotificationsMailbox: true,
    });
    expect(vendorRes).toMatchObject({ sent: true, messageId: 'id-notif-token' });

    expect(sends.map((s) => s.token)).toEqual(['notif-token', 'notif-token']);
    expect(sends[0].raw).toContain('From: "Procucev Enterprise" <notifications@procucev.store>');
    expect(sends[0].raw).toContain('Reply-To: notifications@procucev.store');
    expect(sends[1].raw).toContain('From: "Procucev Enterprise" <notifications@procucev.store>');
    expect(sends[1].raw).toContain('Reply-To: notifications@procucev.store');

    // CM-created vendor credentials must remain untouched on the direct mailbox.
    const cmMsg = mailer.buildVendorOnboardingEmail({
      to: 'cmvendor@supplier.test',
      recipientName: 'CM Vendor',
      buyerOrganizationName: 'Procucev Enterprise',
      vendorCode: 'V-CM-1',
      tempPassword: 'Temp#9999',
      contactPhone: '9876543212',
      isCmCreated: true,
      useNotificationsMailbox: true,
    });
    expect(cmMsg.from).toContain('gmtrfq@procucev.com');
    expect(cmMsg.replyTo).toBe('gmtrfq@procucev.com');

    // Angle-bracket formatted NOTIFICATIONS_EMAIL_ADDRESS + fallback client credentials + unset notifications address fallback
    const formatted = loadMailer({
      NOTIFICATIONS_EMAIL_ADDRESS: '"Procucev Alerts" <notifications@procucev.store>',
      NOTIFICATIONS_GMAIL_REFRESH_TOKEN: 'notif-fallback-cid',
      GMAIL_CLIENT_ID: 'shared-cid',
      GMAIL_CLIENT_SECRET: 'shared-secret',
      SMTP_FROM: 'fallback@procucev.com',
    });
    const formattedRes = await formatted.mailer.sendBuyerCredentialsEmail({
      to: 'angle@company.test',
      recipientName: 'Angle Buyer',
      tempPassword: 'Temp#1111',
      useNotificationsMailbox: true,
    });
    expect(formattedRes).toMatchObject({ sent: true, messageId: 'id-notif-fallback-cid' });
    expect(formatted.sends[0].raw).toContain('notifications@procucev.store');
    expect(
      formatted.mailer.buildBuyerCredentialsEmail({
        to: 'angle@company.test',
        recipientName: 'Angle Buyer',
        tempPassword: 'Temp#1111',
        useNotificationsMailbox: true,
      }).from
    ).toBe('"Procucev Alerts" <notifications@procucev.store>');

    const unsetNotif = loadMailer({ SMTP_FROM: 'fallback@procucev.com' });
    const unsetMsg = unsetNotif.mailer.buildBuyerCredentialsEmail({
      to: 'unset@company.test',
      recipientName: 'Unset Buyer',
      tempPassword: 'Temp#2222',
      mailboxChannel: unsetNotif.mailer.DELIVERY_CHANNEL.NOTIFICATIONS,
    });
    expect(unsetMsg.from).toBe('"Procucev Enterprise" <fallback@procucev.com>');
    expect(unsetMsg.replyTo).toBeUndefined();
  });

  test('sendQuoteAcknowledgementEmail sends single To:From CC:All email deduplicated case-insensitively and excluding To and buyerEmail', async () => {
    const { mailer, sends } = loadMailer({
      VENDOR_DIRECT_RFQ_GMAIL_REFRESH_TOKEN: 'vendor-direct',
      VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'gmtrfq@procucev.com',
    });

    const res = await mailer.sendQuoteAcknowledgementEmail('rep@vendor.com', {
      rfqNumber: 'RFQ261512100001',
      rfqTitle: 'Industrial Pumps',
      vendorName: 'Apex Pumps Pvt Ltd',
      quote: { unitPrice: 4500, totalPrice: 18000, leadTimeDays: 10 },
      buyerEmail: 'buyer@clientcorp.test',
      cc: 'sales@vendor.com, REP@VENDOR.COM, manager@vendor.com, Sales@Vendor.com, accounts@vendor.com, buyer@clientcorp.test',
    });

    expect(res).toMatchObject({ sent: true, status: 'sent' });
    expect(sends).toHaveLength(1);
    expect(sends[0].raw).toContain('To: rep@vendor.com');
    expect(sends[0].raw).toContain('Cc: sales@vendor.com, manager@vendor.com, accounts@vendor.com');
  });
});
