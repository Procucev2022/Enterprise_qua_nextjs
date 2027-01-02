// Covers the env-driven parts of config/constants.js: the ZOHO_CONFIG proxy
// (read on every access so Worker secrets copied into process.env per request
// are seen), sandbox/live credential selection, chaser delay overrides, and the
// out-of-range paths of normalizePoDate.

const ZOHO_ENV = [
  'ZOHO_MODE',
  'ZOHO_CLIENT_ID',
  'ZOHO_CLIENT_SECRET',
  'ZOHO_REFRESH_TOKEN',
  'ZOHO_OAUTH_TOKEN_URL',
  'ZOHO_PAYMENTS_BASE_URL',
  'ZOHO_PAYMENTS_ACCOUNT_ID',
  'ZOHO_WEBHOOK_SIGNING_KEY',
  'ZOHO_PAYMENTS_RETURN_URL_BASE',
  'ZOHO_LIVE_CLIENT_ID',
  'ZOHO_LIVE_CLIENT_SECRET',
  'ZOHO_LIVE_REFRESH_TOKEN',
  'ZOHO_LIVE_OAUTH_TOKEN_URL',
  'ZOHO_LIVE_PAYMENTS_BASE_URL',
  'ZOHO_LIVE_PAYMENTS_ACCOUNT_ID',
  'ZOHO_LIVE_WEBHOOK_SIGNING_KEY',
  'ZOHO_LIVE_RETURN_URL_BASE',
  'ZOHO_SANDBOX_CLIENT_ID',
  'ZOHO_SANDBOX_CLIENT_SECRET',
  'ZOHO_SANDBOX_REFRESH_TOKEN',
  'ZOHO_SANDBOX_OAUTH_TOKEN_URL',
  'ZOHO_SANDBOX_PAYMENTS_BASE_URL',
  'ZOHO_SANDBOX_PAYMENTS_ACCOUNT_ID',
  'ZOHO_SANDBOX_WEBHOOK_SIGNING_KEY',
  'ZOHO_SANDBOX_RETURN_URL_BASE',
  'ZOHO_RECONCILIATION_ENABLED',
  'ZOHO_RECONCILIATION_INTERVAL_MS',
  'ZOHO_REQUEST_TIMEOUT_MS',
];
const CHASER_ENV = ['CHASER_SMS_DELAY_MS', 'CHASER_CALL_DELAY_MS', 'CHASER_WHATSAPP_DELAY_MS', 'CHASER_EMAIL_DELAY_MS'];

const saved = {};
beforeEach(() => {
  for (const key of [...ZOHO_ENV, ...CHASER_ENV]) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  // Set default CHASER_WHATSAPP_DELAY_MS as it is required and has no hardcoded fallback
  // 12 hours = 12 * 60 * 60 * 1000 = 43200000 milliseconds
  process.env.CHASER_WHATSAPP_DELAY_MS = '43200000';
});
afterEach(() => {
  for (const key of [...ZOHO_ENV, ...CHASER_ENV]) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

function loadConstants() {
  let constants;
  jest.isolateModules(() => {
    constants = require('../src/config/constants');
  });
  return constants;
}

describe('ZOHO_CONFIG', () => {
  test('defaults to live mode with built-in URLs when nothing is set', () => {
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG.MODE).toBe('live');
    expect(ZOHO_CONFIG.CLIENT_ID).toBe('');
    expect(ZOHO_CONFIG.CLIENT_SECRET).toBe('');
    expect(ZOHO_CONFIG.REFRESH_TOKEN).toBe('');
    expect(ZOHO_CONFIG.OAUTH_TOKEN_URL).toBe('https://accounts.zoho.in/oauth/v2/token');
    expect(ZOHO_CONFIG.PAYMENTS_BASE_URL).toBe('https://payments.zoho.in/api/v1');
    expect(ZOHO_CONFIG.ACCOUNT_ID).toBe('');
    expect(ZOHO_CONFIG.WEBHOOK_SIGNING_KEY).toBe('');
    expect(ZOHO_CONFIG.RETURN_URL_BASE).toBe('http://localhost:3000');
    expect(ZOHO_CONFIG.RECONCILIATION_ENABLED).toBe(false);
    expect(ZOHO_CONFIG.RECONCILIATION_INTERVAL_MS).toBe(10 * 60 * 1000);
  });

  test('live mode prefers ZOHO_LIVE_* over the shared ZOHO_* names', () => {
    Object.assign(process.env, {
      ZOHO_CLIENT_ID: 'shared-id',
      ZOHO_LIVE_CLIENT_ID: 'live-id',
      ZOHO_LIVE_CLIENT_SECRET: 'live-secret',
      ZOHO_LIVE_REFRESH_TOKEN: 'live-refresh',
      ZOHO_LIVE_OAUTH_TOKEN_URL: 'https://live/token',
      ZOHO_LIVE_PAYMENTS_BASE_URL: 'https://live/api',
      ZOHO_LIVE_PAYMENTS_ACCOUNT_ID: 'live-acct',
      ZOHO_LIVE_WEBHOOK_SIGNING_KEY: 'live-key',
      ZOHO_LIVE_RETURN_URL_BASE: 'https://live.app',
      ZOHO_RECONCILIATION_ENABLED: 'TRUE',
      ZOHO_RECONCILIATION_INTERVAL_MS: '5000',
    });
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG).toMatchObject({
      MODE: 'live',
      CLIENT_ID: 'live-id',
      CLIENT_SECRET: 'live-secret',
      REFRESH_TOKEN: 'live-refresh',
      OAUTH_TOKEN_URL: 'https://live/token',
      PAYMENTS_BASE_URL: 'https://live/api',
      ACCOUNT_ID: 'live-acct',
      WEBHOOK_SIGNING_KEY: 'live-key',
      RETURN_URL_BASE: 'https://live.app',
      RECONCILIATION_ENABLED: true,
      RECONCILIATION_INTERVAL_MS: 5000,
    });
  });

  test('live mode falls back to the shared ZOHO_* names', () => {
    Object.assign(process.env, {
      ZOHO_CLIENT_ID: 'shared-id',
      ZOHO_CLIENT_SECRET: 'shared-secret',
      ZOHO_REFRESH_TOKEN: 'shared-refresh',
      ZOHO_OAUTH_TOKEN_URL: 'https://shared/token',
      ZOHO_PAYMENTS_ACCOUNT_ID: 'shared-acct',
      ZOHO_WEBHOOK_SIGNING_KEY: 'shared-key',
      ZOHO_PAYMENTS_RETURN_URL_BASE: 'https://shared.app',
    });
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG).toMatchObject({
      CLIENT_ID: 'shared-id',
      CLIENT_SECRET: 'shared-secret',
      REFRESH_TOKEN: 'shared-refresh',
      OAUTH_TOKEN_URL: 'https://shared/token',
      ACCOUNT_ID: 'shared-acct',
      WEBHOOK_SIGNING_KEY: 'shared-key',
      RETURN_URL_BASE: 'https://shared.app',
    });
  });

  test('sandbox mode uses the sandbox host and ZOHO_SANDBOX_* credentials', () => {
    Object.assign(process.env, {
      ZOHO_MODE: 'Sandbox',
      ZOHO_SANDBOX_CLIENT_ID: 'sb-id',
      ZOHO_SANDBOX_CLIENT_SECRET: 'sb-secret',
      ZOHO_SANDBOX_REFRESH_TOKEN: 'sb-refresh',
      ZOHO_SANDBOX_OAUTH_TOKEN_URL: 'https://sb/token',
      ZOHO_SANDBOX_PAYMENTS_BASE_URL: 'https://sb/api',
      ZOHO_SANDBOX_PAYMENTS_ACCOUNT_ID: 'sb-acct',
      ZOHO_SANDBOX_WEBHOOK_SIGNING_KEY: 'sb-key',
      ZOHO_SANDBOX_RETURN_URL_BASE: 'https://sb.app',
    });
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG).toMatchObject({
      MODE: 'sandbox',
      CLIENT_ID: 'sb-id',
      CLIENT_SECRET: 'sb-secret',
      REFRESH_TOKEN: 'sb-refresh',
      OAUTH_TOKEN_URL: 'https://sb/token',
      PAYMENTS_BASE_URL: 'https://sb/api',
      ACCOUNT_ID: 'sb-acct',
      WEBHOOK_SIGNING_KEY: 'sb-key',
      RETURN_URL_BASE: 'https://sb.app',
    });
  });

  test('sandbox mode falls back to shared names and built-in defaults', () => {
    Object.assign(process.env, {
      ZOHO_MODE: 'sandbox',
      ZOHO_CLIENT_ID: 'shared-id',
      ZOHO_CLIENT_SECRET: 'shared-secret',
      ZOHO_PAYMENTS_ACCOUNT_ID: 'shared-acct',
      ZOHO_PAYMENTS_RETURN_URL_BASE: 'https://shared.app',
    });
    let { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG).toMatchObject({
      CLIENT_ID: 'shared-id',
      CLIENT_SECRET: 'shared-secret',
      REFRESH_TOKEN: '',
      OAUTH_TOKEN_URL: 'https://accounts.zoho.in/oauth/v2/token',
      PAYMENTS_BASE_URL: 'https://paymentssandbox.zoho.in/api/v1',
      ACCOUNT_ID: 'shared-acct',
      WEBHOOK_SIGNING_KEY: '',
      RETURN_URL_BASE: 'https://shared.app',
    });

    for (const key of ['ZOHO_CLIENT_ID', 'ZOHO_CLIENT_SECRET', 'ZOHO_PAYMENTS_ACCOUNT_ID', 'ZOHO_PAYMENTS_RETURN_URL_BASE']) {
      delete process.env[key];
    }
    ({ ZOHO_CONFIG } = loadConstants());
    expect(ZOHO_CONFIG).toMatchObject({ CLIENT_ID: '', CLIENT_SECRET: '', ACCOUNT_ID: '', RETURN_URL_BASE: 'http://localhost:3000' });
  });

  test('reads the environment on every access, not once at load', () => {
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG.CLIENT_ID).toBe('');
    process.env.ZOHO_LIVE_CLIENT_ID = 'set-later';
    expect(ZOHO_CONFIG.CLIENT_ID).toBe('set-later');
  });

  test('assigned values override the environment until deleted', () => {
    process.env.ZOHO_LIVE_CLIENT_ID = 'from-env';
    const { ZOHO_CONFIG } = loadConstants();

    ZOHO_CONFIG.CLIENT_ID = 'override';
    ZOHO_CONFIG.EXTRA_FLAG = 'only-override';
    expect(ZOHO_CONFIG.CLIENT_ID).toBe('override');
    expect('CLIENT_ID' in ZOHO_CONFIG).toBe(true);
    expect('EXTRA_FLAG' in ZOHO_CONFIG).toBe(true);
    expect('NOT_A_KEY' in ZOHO_CONFIG).toBe(false);

    const keys = Object.keys(ZOHO_CONFIG);
    expect(keys).toEqual(expect.arrayContaining(['MODE', 'CLIENT_ID', 'GST_RATE', 'EXTRA_FLAG']));
    expect(keys.filter((k) => k === 'CLIENT_ID')).toHaveLength(1);

    expect(Object.getOwnPropertyDescriptor(ZOHO_CONFIG, 'CLIENT_ID')).toEqual({
      enumerable: true,
      configurable: true,
      writable: true,
      value: 'override',
    });
    expect(Object.getOwnPropertyDescriptor(ZOHO_CONFIG, 'GST_RATE').value).toBe(0.18);
    expect(Object.getOwnPropertyDescriptor(ZOHO_CONFIG, 'NOT_A_KEY')).toBeUndefined();
    expect({ ...ZOHO_CONFIG }).toMatchObject({ CLIENT_ID: 'override', EXTRA_FLAG: 'only-override' });

    delete ZOHO_CONFIG.CLIENT_ID;
    delete ZOHO_CONFIG.EXTRA_FLAG;
    expect(ZOHO_CONFIG.CLIENT_ID).toBe('from-env');
    expect('EXTRA_FLAG' in ZOHO_CONFIG).toBe(false);
  });

  test('plan amounts add GST and return null for unpayable plans', () => {
    const { computeZohoPlanAmount, computeZohoBuyerPlanAmount } = loadConstants();
    expect(computeZohoPlanAmount('connect')).toBe(8848.82);
    expect(computeZohoBuyerPlanAmount('version_1')).toBe(70785.84);
    expect(computeZohoBuyerPlanAmount('version_1', '12_months')).toBe(70785.84);
    expect(computeZohoBuyerPlanAmount('version_1', '6_months')).toBe(38932.92);
    expect(computeZohoBuyerPlanAmount('version_2', '12_months')).toBe(106185.84);
    expect(computeZohoBuyerPlanAmount('version_2', '6_months')).toBe(56632.92);
    expect(computeZohoBuyerPlanAmount('version_3', '12_months')).toBe(141585.84);
    expect(computeZohoBuyerPlanAmount('version_3', '6_months')).toBe(74332.92);
    expect(computeZohoBuyerPlanAmount('free_trial')).toBeNull();
  });
});

describe('CHASER_DELAYS', () => {
  test('uses the defaults when nothing is set', () => {
    const { CHASER_DELAYS } = loadConstants();
    expect(CHASER_DELAYS).toMatchObject({
      SMS_MS: 5 * 60 * 1000,
      CALL_MS: 6 * 60 * 60 * 1000,
      WHATSAPP_MS: 12 * 60 * 60 * 1000,
      EMAIL_MS: 24 * 60 * 60 * 1000,
    });
  });

  test('accepts valid overrides, including zero', () => {
    Object.assign(process.env, {
      CHASER_SMS_DELAY_MS: '1000',
      CHASER_CALL_DELAY_MS: '0',
      CHASER_WHATSAPP_DELAY_MS: '3000',
      CHASER_EMAIL_DELAY_MS: '4000',
    });
    const { CHASER_DELAYS } = loadConstants();
    expect(CHASER_DELAYS).toMatchObject({ SMS_MS: 1000, CALL_MS: 0, WHATSAPP_MS: 3000, EMAIL_MS: 4000 });
  });

  test('ignores empty, negative and non-numeric overrides', () => {
    Object.assign(process.env, {
      CHASER_SMS_DELAY_MS: '',
      CHASER_CALL_DELAY_MS: '-5',
      CHASER_WHATSAPP_DELAY_MS: '43200000',
      CHASER_EMAIL_DELAY_MS: '',
    });
    const { CHASER_DELAYS } = loadConstants();
    expect(CHASER_DELAYS).toMatchObject({
      SMS_MS: 5 * 60 * 1000,
      CALL_MS: 6 * 60 * 60 * 1000,
      WHATSAPP_MS: 43200000,
      EMAIL_MS: 24 * 60 * 60 * 1000,
    });
  });

  test('falls back to 12h default when CHASER_WHATSAPP_DELAY_MS is invalid or missing', () => {
    Object.assign(process.env, {
      CHASER_WHATSAPP_DELAY_MS: 'soon',
    });
    expect(loadConstants().CHASER_DELAYS.WHATSAPP_MS).toBe(12 * 60 * 60 * 1000);

    delete process.env.CHASER_WHATSAPP_DELAY_MS;
    expect(loadConstants().CHASER_DELAYS.WHATSAPP_MS).toBe(12 * 60 * 60 * 1000);
  });
});

describe('normalizePoDate edge cases', () => {
  const { normalizePoDate } = require('../src/config/constants');

  test('returns empty for blank and zero values', () => {
    for (const value of [null, undefined, '', 0, '0', '   ']) {
      expect(normalizePoDate(value)).toBe('');
    }
  });

  test('handles Date instances, including invalid ones', () => {
    expect(normalizePoDate(new Date(2026, 0, 5))).toBe('2026-01-05');
    expect(normalizePoDate(new Date('not a date'))).toBe('');
  });

  test('converts Excel serials and rejects out-of-range numbers', () => {
    expect(normalizePoDate(45995)).toBe('2025-12-04');
    expect(normalizePoDate('45995.00011574074')).toBe('2025-12-04');
    expect(normalizePoDate(200000)).toBe('');
    expect(normalizePoDate(-3)).toBe('');
    expect(normalizePoDate('200000')).toBe('');
  });

  test('parses the supported string formats', () => {
    expect(normalizePoDate('2026-03-09')).toBe('2026-03-09');
    expect(normalizePoDate('2026/3/9')).toBe('2026-03-09');
    expect(normalizePoDate('25-12-2026')).toBe('2026-12-25');
    expect(normalizePoDate('12/25/2026')).toBe('2026-12-25');
    expect(normalizePoDate('05/06/2026')).toBe('2026-06-05');
    expect(normalizePoDate('March 9, 2026')).toBe('2026-03-09');
    expect(normalizePoDate('next tuesday')).toBe('next tuesday');
  });
});

describe('resolveBuyerSourcingMode', () => {
  const { resolveBuyerSourcingMode } = require('../src/config/constants');

  test('maps plan names from a string or a buyer account', () => {
    expect(resolveBuyerSourcingMode(' Version_3 ')).toBe('mode_3');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'v1' })).toBe('mode_1');
    expect(resolveBuyerSourcingMode('mode_0')).toBe('mode_0');
  });

  test('defaults to mode_0 for unknown, missing or free_trial plans', () => {
    for (const value of ['free_trial', null, undefined, {}, { subscriptionPlan: 7 }, 42]) {
      expect(resolveBuyerSourcingMode(value)).toBe('mode_0');
    }
  });

  test('prioritizes active subscription over remaining free RFQ credits', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_1', remainingFreeRFQs: 0 })).toBe('mode_1');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2', remainingFreeRFQs: 0 })).toBe('mode_2');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3', remainingFreeRFQs: 0 })).toBe('mode_3');
  });

  test('defaults to mode_0 (V0) for buyers on free_trial regardless of remainingFreeRFQs', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 5 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 1 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'free_trial', remainingFreeRFQs: 0 })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ remainingFreeRFQs: 5 })).toBe('mode_0');
  });

  test('handles multiple active subscriptions by selecting the highest active tier (V3 > V2 > V1)', () => {
    expect(resolveBuyerSourcingMode({
      subscriptions: [
        { plan: 'version_1', status: 'active' },
        { plan: 'version_2', status: 'active' },
      ],
    })).toBe('mode_2');

    expect(resolveBuyerSourcingMode({
      subscriptions: [
        { plan: 'version_1', status: 'active' },
        { plan: 'version_3', status: 'active' },
      ],
    })).toBe('mode_3');
  });

  test('disregards expired or inactive subscriptions and falls back to mode_0', () => {
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_2', subscriptionStatus: 'expired' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ subscriptionPlan: 'version_3', subscriptionStatus: 'inactive' })).toBe('mode_0');
    expect(resolveBuyerSourcingMode({
      subscriptionPlan: 'version_1',
      subscriptionExpiry: new Date(Date.now() - 100000).toISOString(),
    })).toBe('mode_0');
  });
});

describe('formatMessage', () => {
  const { formatMessage } = require('../src/config/constants');

  test('fills placeholders and leaves unknown ones in place', () => {
    expect(formatMessage('Hi {name}, RFQ {rfq} {missing} {nil}', { name: 'Asha', rfq: 12, nil: null })).toBe(
      'Hi Asha, RFQ 12 {missing} {nil}'
    );
  });

  test('handles an empty template or no values', () => {
    expect(formatMessage('', { a: 1 })).toBe('');
    expect(formatMessage(null)).toBe('');
    expect(formatMessage('Plain {x}')).toBe('Plain {x}');
  });
});

describe('RFQ_MODES and centralized constants', () => {
  const { RFQ_MODES, RFQ_MODE_LABELS, RFQ_MODE_MAP, SOURCING_MODES } = require('../src/config/constants');

  test('exports RFQ_MODES enum and RFQ_MODE_LABELS', () => {
    expect(RFQ_MODES.MODE_0).toBe('mode_0');
    expect(RFQ_MODES.MODE_1).toBe('mode_1');
    expect(RFQ_MODES.MODE_2).toBe('mode_2');
    expect(RFQ_MODES.MODE_3).toBe('mode_3');

    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_1]).toBe('Mode 1');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_2]).toBe('Mode 2');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_3]).toBe('Mode 3');
    expect(RFQ_MODE_LABELS[RFQ_MODES.MODE_0]).toBe('Mode 0');

    expect(RFQ_MODE_MAP['v1']).toBe('mode_1');
    expect(RFQ_MODE_MAP['v2']).toBe('mode_2');
    expect(RFQ_MODE_MAP['v3']).toBe('mode_3');
    expect(RFQ_MODE_MAP['mode 1']).toBe('mode_1');
  });

  test('SOURCING_MODES uses centralized Mode 0..3 codes and labels', () => {
    expect(SOURCING_MODES).toHaveLength(4);
    expect(SOURCING_MODES[0].code).toBe('Mode 0');
    expect(SOURCING_MODES[1].code).toBe('Mode 1');
    expect(SOURCING_MODES[2].code).toBe('Mode 2');
    expect(SOURCING_MODES[3].code).toBe('Mode 3');
  });
});

describe('BUYER and VENDOR subscription plans pricing getters', () => {
  const { BUYER_SUBSCRIPTION_PLANS, VENDOR_SUBSCRIPTION_PLANS } = require('../src/config/constants');

  test('reads buyer plan price getters with env overrides and defaults', () => {
    const v1 = BUYER_SUBSCRIPTION_PLANS.find((p) => p.id === 'version_1');
    const v2 = BUYER_SUBSCRIPTION_PLANS.find((p) => p.id === 'version_2');
    const v3 = BUYER_SUBSCRIPTION_PLANS.find((p) => p.id === 'version_3');

    expect(v1.price).toBe('₹4,999');
    expect(v2.price).toBe('₹7,499');
    expect(v3.price).toBe('₹9,999');

    process.env.BUYER_V1_12M_PRICE = '5500';
    process.env.BUYER_VERSION_2_12M_PRICE = '8000';
    process.env.BUYER_V3_12M_PRICE = '12000';

    expect(v1.price).toBe('₹5,500');
    expect(v2.price).toBe('₹8,000');
    expect(v3.price).toBe('₹12,000');

    delete process.env.BUYER_V1_12M_PRICE;
    delete process.env.BUYER_VERSION_2_12M_PRICE;
    delete process.env.BUYER_V3_12M_PRICE;
  });

  test('reads vendor plan price getters with env overrides and defaults', () => {
    const conn = VENDOR_SUBSCRIPTION_PLANS.find((p) => p.id === 'connect');
    const sel = VENDOR_SUBSCRIPTION_PLANS.find((p) => p.id === 'select');

    expect(conn.price).toBe('₹7,499');
    expect(sel.price).toBe('₹14,999');

    process.env.SELLER_CONNECT_PRICE = '8500';
    process.env.SELLER_SELECT_PRICE = '16000';

    expect(conn.price).toBe('₹8,500');
    expect(sel.price).toBe('₹16,000');

    delete process.env.SELLER_CONNECT_PRICE;
    delete process.env.SELLER_SELECT_PRICE;
  });
});

describe('GEMINI_CONFIG getters and setters', () => {
  const { GEMINI_CONFIG } = require('../src/config/constants');

  test('manages PRIMARY_MODEL and FALLBACK_MODELS', () => {
    const origModels = [...GEMINI_CONFIG.MODELS];

    expect(GEMINI_CONFIG.PRIMARY_MODEL).toBe(origModels[0] || 'gemini-3.5-flash-lite');
    expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual(origModels.slice(1));

    GEMINI_CONFIG.PRIMARY_MODEL = 'gemini-custom';
    expect(GEMINI_CONFIG.PRIMARY_MODEL).toBe('gemini-custom');
    GEMINI_CONFIG.PRIMARY_MODEL = ''; // falsy does nothing

    GEMINI_CONFIG.FALLBACK_MODELS = ['fallback-1', 'fallback-2'];
    expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual(['fallback-1', 'fallback-2']);

    GEMINI_CONFIG.FALLBACK_MODELS = 'alt-1, alt-2';
    expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual(['alt-1', 'alt-2']);

    GEMINI_CONFIG.FALLBACK_MODELS = null;
    expect(GEMINI_CONFIG.FALLBACK_MODELS).toEqual([]);

    GEMINI_CONFIG.MODELS = [];
    expect(GEMINI_CONFIG.PRIMARY_MODEL).toBe('gemini-3.5-flash-lite');

    GEMINI_CONFIG.MODELS = null;
    expect(GEMINI_CONFIG.MODELS).toEqual(origModels);
  });

  test('resolves GEMINI_UI_MODELS, GEMINI_MODELS, GEMINI_EMAIL_MODELS, and GEMINI_FAST_MODELS from process.env and __CF_ENV__', () => {
    const savedUi = process.env.GEMINI_UI_MODELS;
    const savedLegacy = process.env.GEMINI_MODELS;
    const savedEmail = process.env.GEMINI_EMAIL_MODELS;
    const savedFast = process.env.GEMINI_FAST_MODELS;
    const savedCfEnv = globalThis.__CF_ENV__;

    try {
      GEMINI_CONFIG.MODELS = null;
      GEMINI_CONFIG.EMAIL_MODELS = null;
      GEMINI_CONFIG.FAST_MODELS = null;
      delete process.env.GEMINI_UI_MODELS;
      delete process.env.GEMINI_MODELS;
      delete process.env.GEMINI_EMAIL_MODELS;
      delete process.env.GEMINI_FAST_MODELS;
      delete globalThis.__CF_ENV__;

      // Code defaults: UI starts with flash-lite; email starts with gemini-4-hydrogen
      expect(GEMINI_CONFIG.UI_MODELS[0]).toBe('gemini-3.5-flash-lite');
      expect(GEMINI_CONFIG.EMAIL_MODELS[0]).toBe('gemini-4-hydrogen');
      expect(GEMINI_CONFIG.FAST_MODELS).toEqual(GEMINI_CONFIG.MODELS);

      // Blank env values fall back safely to defaults
      process.env.GEMINI_MODELS = '   ';
      process.env.GEMINI_EMAIL_MODELS = '';
      expect(GEMINI_CONFIG.MODELS[0]).toBe('gemini-3.5-flash-lite');
      expect(GEMINI_CONFIG.EMAIL_MODELS[0]).toBe('gemini-4-hydrogen');

      // Legacy GEMINI_MODELS overrides UI models when GEMINI_UI_MODELS is unset
      process.env.GEMINI_MODELS = 'gemini-3.6-flash, gemini-3.5-flash, gemini-3.6-flash';
      expect(GEMINI_CONFIG.MODELS).toEqual(['gemini-3.6-flash', 'gemini-3.5-flash']);

      // GEMINI_UI_MODELS takes precedence over GEMINI_MODELS; GEMINI_EMAIL_MODELS & GEMINI_FAST_MODELS independent
      process.env.GEMINI_UI_MODELS = 'gemini-3.5-flash-lite, gemini-4-hydrogen';
      process.env.GEMINI_EMAIL_MODELS = 'gemini-4-hydrogen, gemini-3.8-flash';
      process.env.GEMINI_FAST_MODELS = 'gemini-3.1-flash-lite';
      expect(GEMINI_CONFIG.MODELS).toEqual(['gemini-3.5-flash-lite', 'gemini-4-hydrogen']);
      expect(GEMINI_CONFIG.EMAIL_MODELS).toEqual(['gemini-4-hydrogen', 'gemini-3.8-flash']);
      expect(GEMINI_CONFIG.FAST_MODELS).toEqual(['gemini-3.1-flash-lite']);

      // Cloudflare Worker globalThis.__CF_ENV__ fallback when process.env is unset
      delete process.env.GEMINI_UI_MODELS;
      delete process.env.GEMINI_MODELS;
      delete process.env.GEMINI_EMAIL_MODELS;
      delete process.env.GEMINI_FAST_MODELS;
      globalThis.__CF_ENV__ = {
        GEMINI_UI_MODELS: 'cf-ui-1, cf-ui-2',
        GEMINI_EMAIL_MODELS: 'cf-email-1, cf-email-2',
      };
      expect(GEMINI_CONFIG.MODELS).toEqual(['cf-ui-1', 'cf-ui-2']);
      expect(GEMINI_CONFIG.EMAIL_MODELS).toEqual(['cf-email-1', 'cf-email-2']);

      // UI_MODELS alias setter + EMAIL_MODELS / FAST_MODELS direct setters
      GEMINI_CONFIG.UI_MODELS = 'override-ui-1, override-ui-2';
      GEMINI_CONFIG.EMAIL_MODELS = ['override-email-1'];
      GEMINI_CONFIG.FAST_MODELS = ['override-fast-1'];
      expect(GEMINI_CONFIG.MODELS).toEqual(['override-ui-1', 'override-ui-2']);
      expect(GEMINI_CONFIG.EMAIL_MODELS).toEqual(['override-email-1']);
      expect(GEMINI_CONFIG.FAST_MODELS).toEqual(['override-fast-1']);
    } finally {
      GEMINI_CONFIG.MODELS = null;
      GEMINI_CONFIG.EMAIL_MODELS = null;
      GEMINI_CONFIG.FAST_MODELS = null;
      if (savedUi === undefined) delete process.env.GEMINI_UI_MODELS;
      else process.env.GEMINI_UI_MODELS = savedUi;
      if (savedLegacy === undefined) delete process.env.GEMINI_MODELS;
      else process.env.GEMINI_MODELS = savedLegacy;
      if (savedEmail === undefined) delete process.env.GEMINI_EMAIL_MODELS;
      else process.env.GEMINI_EMAIL_MODELS = savedEmail;
      if (savedFast === undefined) delete process.env.GEMINI_FAST_MODELS;
      else process.env.GEMINI_FAST_MODELS = savedFast;
      if (savedCfEnv === undefined) delete globalThis.__CF_ENV__;
      else globalThis.__CF_ENV__ = savedCfEnv;
    }
  });
});

describe('VENDOR_ASSIGNMENT_LIMITS and getEnvNumber', () => {
  const { VENDOR_ASSIGNMENT_LIMITS } = require('../src/config/constants');

  test('reads limits from globalThis.__CF_ENV__ and process.env', () => {
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(25);
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_PROCUCEV_PER_CATEGORY).toBe(25);

    process.env.MAX_CLIENT_VENDORS_PER_CATEGORY = '12';
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(12);

    globalThis.__CF_ENV__ = {
      MAX_CLIENT_VENDORS_PER_CATEGORY: '20',
      MAX_PROCUCEV_VENDORS_PER_CATEGORY: '15',
    };
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(20);
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_PROCUCEV_PER_CATEGORY).toBe(15);

    globalThis.__CF_ENV__.MAX_CLIENT_VENDORS_PER_CATEGORY = 'invalid';
    expect(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY).toBe(25);

    delete globalThis.__CF_ENV__;
    delete process.env.MAX_CLIENT_VENDORS_PER_CATEGORY;
  });
});

describe('ZOHO_CONFIG Cloudflare env and fallback branches', () => {
  test('explicit live mode stays live even when only a sandbox refresh token exists', () => {
    globalThis.__CF_ENV__ = {
      ZOHO_MODE: 'live',
      ZOHO_SANDBOX_REFRESH_TOKEN: 'cf-sb-token',
    };
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG.MODE).toBe('live');
    expect(ZOHO_CONFIG.REFRESH_TOKEN).toBe('');
    delete globalThis.__CF_ENV__;
  });

  test('trims whitespace on ZOHO_MODE and secret values, and falls back when CF env is whitespace-only', () => {
    globalThis.__CF_ENV__ = {
      ZOHO_MODE: '  live  ',
      ZOHO_LIVE_CLIENT_SECRET: '  trimmed-secret  ',
      ZOHO_LIVE_REFRESH_TOKEN: '   ',
      ZOHO_SANDBOX_REFRESH_TOKEN: 'sb-only-token',
    };
    process.env.ZOHO_LIVE_REFRESH_TOKEN = '  proc-live-refresh  ';
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG.MODE).toBe('live');
    expect(ZOHO_CONFIG.CLIENT_SECRET).toBe('trimmed-secret');
    expect(ZOHO_CONFIG.REFRESH_TOKEN).toBe('proc-live-refresh');
    delete globalThis.__CF_ENV__;
  });

  test('falls back to sandbox only when ZOHO_MODE is unset and only sandbox token exists', () => {
    process.env.ZOHO_SANDBOX_REFRESH_TOKEN = 'sb-only-token';
    const { ZOHO_CONFIG } = loadConstants();
    expect(ZOHO_CONFIG.MODE).toBe('sandbox');
    expect(ZOHO_CONFIG.REFRESH_TOKEN).toBe('sb-only-token');
  });

  test('honors shared ZOHO_PAYMENTS_BASE_URL in live only and ZOHO_OAUTH_TOKEN_URL in live and sandbox modes', () => {
    Object.assign(process.env, {
      ZOHO_MODE: 'live',
      ZOHO_OAUTH_TOKEN_URL: 'https://shared-oauth.example/token',
      ZOHO_PAYMENTS_BASE_URL: 'https://shared-pay.example/api/v1',
      ZOHO_REQUEST_TIMEOUT_MS: '20000',
    });
    expect(loadConstants().ZOHO_CONFIG).toMatchObject({
      OAUTH_TOKEN_URL: 'https://shared-oauth.example/token',
      PAYMENTS_BASE_URL: 'https://shared-pay.example/api/v1',
      REQUEST_TIMEOUT_MS: 20000,
    });

    process.env.ZOHO_MODE = 'sandbox';
    process.env.ZOHO_REQUEST_TIMEOUT_MS = 'invalid';
    expect(loadConstants().ZOHO_CONFIG).toMatchObject({
      OAUTH_TOKEN_URL: 'https://shared-oauth.example/token',
      PAYMENTS_BASE_URL: 'https://paymentssandbox.zoho.in/api/v1',
      REQUEST_TIMEOUT_MS: 15000,
    });
  });

  test('handles numeric values in Cloudflare env and falls back to default when process env is blank', () => {
    globalThis.__CF_ENV__ = {
      ZOHO_REQUEST_TIMEOUT_MS: 12000,
      ZOHO_PAYMENTS_ACCOUNT_ID: '   ',
    };
    expect(loadConstants().ZOHO_CONFIG.REQUEST_TIMEOUT_MS).toBe(12000);
    expect(loadConstants().ZOHO_CONFIG.ACCOUNT_ID).toBe('');
    delete globalThis.__CF_ENV__;
  });
});

describe('ZOHO_SUBSCRIPTION_PRICING and ZOHO_BUYER_SUBSCRIPTION_PRICING proxies', () => {
  const {
    ZOHO_SUBSCRIPTION_PRICING,
    ZOHO_BUYER_SUBSCRIPTION_PRICING,
    computeZohoPlanAmount,
    computeZohoBuyerPlanAmount,
    getSubscriptionPricingConfig,
  } = require('../src/config/constants');

  test('seller pricing proxy get, set, delete, has, ownKeys, descriptor', () => {
    expect('connect' in ZOHO_SUBSCRIPTION_PRICING).toBe(true);
    expect(ZOHO_SUBSCRIPTION_PRICING.connect).toBeGreaterThan(0);
    expect(ZOHO_SUBSCRIPTION_PRICING.nonexistent).toBeUndefined();

    ZOHO_SUBSCRIPTION_PRICING.custom_plan = 5000;
    expect(ZOHO_SUBSCRIPTION_PRICING.custom_plan).toBe(5000);
    expect('custom_plan' in ZOHO_SUBSCRIPTION_PRICING).toBe(true);

    const desc = Object.getOwnPropertyDescriptor(ZOHO_SUBSCRIPTION_PRICING, 'custom_plan');
    expect(desc.value).toBe(5000);
    expect(Object.getOwnPropertyDescriptor(ZOHO_SUBSCRIPTION_PRICING, 'nonexistent')).toBeUndefined();

    expect(Object.keys(ZOHO_SUBSCRIPTION_PRICING)).toContain('custom_plan');

    delete ZOHO_SUBSCRIPTION_PRICING.custom_plan;
    expect(ZOHO_SUBSCRIPTION_PRICING.custom_plan).toBeUndefined();
  });

  test('buyer pricing proxy get, set, delete, has, ownKeys, descriptor', () => {
    expect('version_1' in ZOHO_BUYER_SUBSCRIPTION_PRICING).toBe(true);
    expect(ZOHO_BUYER_SUBSCRIPTION_PRICING.version_1).toBeDefined();

    ZOHO_BUYER_SUBSCRIPTION_PRICING.test_plan = { '12_months': 3000, '6_months': 3500 };
    expect(ZOHO_BUYER_SUBSCRIPTION_PRICING.test_plan['12_months']).toBe(3000);
    expect('test_plan' in ZOHO_BUYER_SUBSCRIPTION_PRICING).toBe(true);

    const desc = Object.getOwnPropertyDescriptor(ZOHO_BUYER_SUBSCRIPTION_PRICING, 'test_plan');
    expect(desc.value['12_months']).toBe(3000);
    expect(Object.getOwnPropertyDescriptor(ZOHO_BUYER_SUBSCRIPTION_PRICING, 'nonexistent_key')).toBeUndefined();

    delete ZOHO_BUYER_SUBSCRIPTION_PRICING.test_plan;
  });

  test('computeZohoPlanAmount with overrides and durations', () => {
    expect(computeZohoPlanAmount('nonexistent')).toBeNull();
    expect(computeZohoPlanAmount('connect', '6_months')).toBeGreaterThan(0);

    ZOHO_SUBSCRIPTION_PRICING.override_plan = 1000;
    expect(computeZohoPlanAmount('override_plan', '12_months')).toBe(1180);
    ZOHO_SUBSCRIPTION_PRICING.override_plan = 0;
    expect(computeZohoPlanAmount('override_plan', '12_months')).toBeNull();
    delete ZOHO_SUBSCRIPTION_PRICING.override_plan;
  });

  test('computeZohoBuyerPlanAmount with durations and edge cases', () => {
    expect(computeZohoBuyerPlanAmount('nonexistent')).toBeNull();
    expect(computeZohoBuyerPlanAmount('version_1', '6_months')).toBeGreaterThan(0);
    expect(computeZohoBuyerPlanAmount('version_1', '12_months')).toBeGreaterThan(0);

    ZOHO_BUYER_SUBSCRIPTION_PRICING.zero_plan = 0;
    expect(computeZohoBuyerPlanAmount('zero_plan')).toBeNull();
    delete ZOHO_BUYER_SUBSCRIPTION_PRICING.zero_plan;
  });

  test('getSubscriptionPricingConfig returns complete pricing hierarchy', () => {
    const config = getSubscriptionPricingConfig();
    expect(config.gstPercent).toBe(18);
    expect(config.buyer.version_1).toBeDefined();
    expect(config.buyer.version_2).toBeDefined();
    expect(config.buyer.version_3).toBeDefined();
    expect(config.seller.connect).toBeDefined();
    expect(config.seller.select).toBeDefined();
  });
});

describe('unwrapAccountData and unlimited access helpers', () => {
  const { logger } = require('../src/services/loggerService');
  const {
    unwrapAccountData,
    hasUnlimitedRfqAccess,
    hasUnlimitedQuoteAccess,
    hasUnlimitedDownloadAccess,
    resolveBuyerSourcingMode,
  } = require('../src/config/constants');

  test('unwrapAccountData unwraps JSON raw string and raw object via hasUnlimitedRfqAccess', () => {
    const warnSpy = jest.spyOn(logger, 'warn');
    expect(hasUnlimitedRfqAccess(null)).toBe(false);
    expect(hasUnlimitedRfqAccess('string')).toBe(false);
    expect(hasUnlimitedRfqAccess({ raw: '{"unlimitedRfqAccess":true}' })).toBe(true);
    expect(hasUnlimitedRfqAccess({ raw: 'invalid-json', isUnlimited: true })).toBe(true);
    expect(hasUnlimitedRfqAccess({ raw: { isUnlimited: true } })).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      'Buyer account raw payload was not valid JSON',
      expect.objectContaining({ operation: 'unwrap-account-data' }),
      'CONFIG_CONSTANTS'
    );
  });

  test('hasUnlimitedRfqAccess detects all database flags', () => {
    expect(hasUnlimitedRfqAccess(null)).toBe(false);
    expect(hasUnlimitedRfqAccess({ unlimitedRfqAccess: true })).toBe(true);
    expect(hasUnlimitedRfqAccess({ unlimitedAccess: true })).toBe(true);
    expect(hasUnlimitedRfqAccess({ isUnlimited: true })).toBe(true);
    expect(hasUnlimitedRfqAccess({ subscriptionPlan: 'unlimited' })).toBe(true);
    expect(hasUnlimitedRfqAccess({ subscriptionPlan: 'free_trial' })).toBe(false);
  });

  test('hasUnlimitedQuoteAccess detects all database flags', () => {
    expect(hasUnlimitedQuoteAccess(null)).toBe(false);
    expect(hasUnlimitedQuoteAccess({ unlimitedQuoteSubmissions: true })).toBe(true);
    expect(hasUnlimitedQuoteAccess({ unlimitedQuotes: true })).toBe(true);
    expect(hasUnlimitedQuoteAccess({ unlimitedAccess: true })).toBe(true);
    expect(hasUnlimitedQuoteAccess({ isUnlimited: true })).toBe(true);
    expect(hasUnlimitedQuoteAccess({})).toBe(false);
  });

  test('hasUnlimitedDownloadAccess detects all database flags', () => {
    expect(hasUnlimitedDownloadAccess(null)).toBe(false);
    expect(hasUnlimitedDownloadAccess({ unlimitedRfqDownloads: true })).toBe(true);
    expect(hasUnlimitedDownloadAccess({ unlimitedDownloads: true })).toBe(true);
    expect(hasUnlimitedDownloadAccess({ unlimitedAccess: true })).toBe(true);
    expect(hasUnlimitedDownloadAccess({ isUnlimited: true })).toBe(true);
    expect(hasUnlimitedDownloadAccess({})).toBe(false);
  });

  test('resolveBuyerSourcingMode handles unlimited and multiple subscriptions branches', () => {
    // Unlimited account respecting preferredMode
    expect(resolveBuyerSourcingMode({ isUnlimited: true }, 'mode_0')).toBe('mode_0');
    expect(resolveBuyerSourcingMode({ isUnlimited: true }, 'mode_1')).toBe('mode_1');
    expect(resolveBuyerSourcingMode({ isUnlimited: true }, 'mode_2')).toBe('mode_2');
    expect(resolveBuyerSourcingMode({ isUnlimited: true }, 'mode_3')).toBe('mode_3');
    expect(resolveBuyerSourcingMode({ isUnlimited: true })).toBe('mode_3');

    // Subscriptions array with various tiers
    expect(resolveBuyerSourcingMode({
      subscriptions: [{ plan: 'version_1', status: 'active' }],
    })).toBe('mode_1');

    expect(resolveBuyerSourcingMode({
      subscriptions: [{ plan: 'version_0', status: 'active' }],
    })).toBe('mode_0');

    expect(resolveBuyerSourcingMode({
      subscriptions: [
        { plan: 'version_1', expiresAt: new Date(Date.now() - 1000).toISOString() }, // expired
      ],
    })).toBe('mode_0');

    // Single plan strings
    expect(resolveBuyerSourcingMode('unlimited')).toBe('mode_3');
    expect(resolveBuyerSourcingMode('version_2')).toBe('mode_2');
    expect(resolveBuyerSourcingMode('version_1')).toBe('mode_1');
  });
});

describe('INDIAN_STATES_AND_CITIES and location helper functions', () => {
  const { INDIAN_STATES_AND_CITIES, getIndianStates, getCitiesForState } = require('../src/config/constants');

  test('contains all 28 states and 8 union territories (36 total)', () => {
    expect(Object.keys(INDIAN_STATES_AND_CITIES).length).toBe(36);
    expect(INDIAN_STATES_AND_CITIES['Andhra Pradesh'].length).toBeGreaterThan(100);
    expect(INDIAN_STATES_AND_CITIES['Delhi'].length).toBeGreaterThan(50);
    expect(INDIAN_STATES_AND_CITIES['Ladakh'].length).toBeGreaterThan(30);
    expect(INDIAN_STATES_AND_CITIES['Andaman and Nicobar Islands']).toContain('Sri Vijaya Puram (Port Blair)');
  });

  test('getIndianStates returns a sorted array of state names', () => {
    const states = getIndianStates();
    expect(Array.isArray(states)).toBe(true);
    expect(states.length).toBe(36);
    expect(states[0]).toBe('Andaman and Nicobar Islands');
    const sortedCopy = [...states].sort((a, b) => a.localeCompare(b));
    expect(states).toEqual(sortedCopy);
  });

  test('getCitiesForState returns sorted cities for state with direct or case-insensitive match', () => {
    const apCities = getCitiesForState('Andhra Pradesh');
    expect(apCities.length).toBeGreaterThan(100);
    expect(apCities).toContain('Visakhapatnam');

    // Case insensitive lookup
    const delhiCities = getCitiesForState('delhi');
    expect(delhiCities.length).toBeGreaterThan(50);
    expect(delhiCities).toContain('New Delhi');

    // Trimming
    const goaCities = getCitiesForState('  Goa  ');
    expect(goaCities).toContain('Panaji');

    // Empty or non-matching state
    expect(getCitiesForState('')).toEqual([]);
    expect(getCitiesForState(null)).toEqual([]);
    expect(getCitiesForState('NonExistentState')).toEqual([]);
  });
});

describe('parseSearchTokens', () => {
  const { parseSearchTokens } = require('../src/config/constants');

  test('parses empty or invalid input', () => {
    expect(parseSearchTokens(null)).toEqual([]);
    expect(parseSearchTokens(undefined)).toEqual([]);
    expect(parseSearchTokens('')).toEqual([]);
    expect(parseSearchTokens('   ')).toEqual([]);
    expect(parseSearchTokens(123)).toEqual([]);
  });

  test('parses single vendor term or phrase', () => {
    expect(parseSearchTokens('Sudheer Solutions pvt LTD')).toEqual(['Sudheer Solutions pvt LTD']);
    expect(parseSearchTokens('IT')).toEqual(['IT']);
  });

  test('parses comma-separated emails and terms', () => {
    const input = 'govardhan.kilari@procucev.com, veerababu.v@procucev.com, nilesh.murme@procucev.com';
    expect(parseSearchTokens(input)).toEqual([
      'govardhan.kilari@procucev.com',
      'veerababu.v@procucev.com',
      'nilesh.murme@procucev.com',
    ]);
  });

  test('parses semicolons, newlines, and space-separated emails', () => {
    expect(parseSearchTokens('a@b.com; c@d.com\r\ne@f.com')).toEqual(['a@b.com', 'c@d.com', 'e@f.com']);
    expect(parseSearchTokens('user1@x.com user2@y.com')).toEqual(['user1@x.com', 'user2@y.com']);
  });

  test('parses tabs and newlines from Excel raw copy-paste', () => {
    const excelPasted = 'Vendor One\tVendor Two\r\nVendor Three\nvendor4@example.com';
    expect(parseSearchTokens(excelPasted)).toEqual([
      'Vendor One',
      'Vendor Two',
      'Vendor Three',
      'vendor4@example.com',
    ]);
  });

  test('splits space-separated emails inside delimited segments and honors VENDOR_DIRECTORY_QUERY_CONFIG bounds', () => {
    const { VENDOR_DIRECTORY_QUERY_CONFIG, VENDOR_DIRECTORY_SEARCH_MAX_LENGTH } = require('../src/config/constants');
    expect(parseSearchTokens('a@b.com c@d.com, e@f.com')).toEqual(['a@b.com', 'c@d.com', 'e@f.com']);
    expect(VENDOR_DIRECTORY_QUERY_CONFIG.MAX_SEARCH_LENGTH).toBe(VENDOR_DIRECTORY_SEARCH_MAX_LENGTH);
    expect(VENDOR_DIRECTORY_QUERY_CONFIG.MAX_D1_SEARCH_PARAMS).toBe(85);
  });
});

describe('persistence recovery messages', () => {
  test('warns staff before retrying an email with an unconfirmed delivery state', () => {
    const { PERSISTENCE_MESSAGES } = loadConstants();
    expect(PERSISTENCE_MESSAGES.PAYMENT_DUES_DELIVERY_STATUS_FAILED)
      .toContain('Check communication history before retrying.');
  });
});

// Environment-only configuration: no built-in mailbox, approver, or recipient
// addresses. Each case loads config/constants.js in an isolated module registry
// so the values read at load time reflect the environment set for that case.
describe('config/constants.js environment-only configuration', () => {
  const ENV_KEYS = [
    'SRINU_APPROVER_EMAIL',
    'SUDHEER_APPROVER_EMAIL',
    'SRINU_APPROVER_PASSWORD',
    'SUDHEER_APPROVER_PASSWORD',
    'APPROVER_PASSWORD',
    'CREDIT_APPROVER_EMAIL',
    'ADMIN_NOTIFICATION_EMAIL',
    'DAILY_RFQ_REPORT_EMAILS',
    'CATEGORY_MANAGER_DAILY_REPORT_EMAILS',
    'EMAIL_GATEWAY_ADDRESS',
    'EMAIL_GATEWAY_USER',
    'VENDOR_EMAIL_GATEWAY_ADDRESS',
    'VENDOR_EMAIL_GATEWAY_USER',
  ];
  let savedEnv;

  beforeEach(() => {
    savedEnv = {};
    for (const key of ENV_KEYS) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  function loadConstants(overrides = {}) {
    Object.assign(process.env, overrides);
    let loaded;
    jest.isolateModules(() => {
      loaded = require('../src/config/constants');
    });
    return loaded;
  }

  test('ships no built-in mailbox, approver, or recipient addresses', () => {
    const constants = loadConstants();
    expect(constants.getCreditApproverEmail()).toBeNull();
    expect(constants.APPROVER_CONFIG.map((approver) => approver.email)).toEqual([null, null, null]);
    expect(constants.DAILY_RFQ_REPORT_CONFIG).not.toHaveProperty('DEFAULT_RECIPIENTS');
    expect(constants.DAILY_RFQ_REPORT_CONFIG).not.toHaveProperty('PROD_RECIPIENTS');
    expect(constants.DAILY_RFQ_REPORT_CONFIG).not.toHaveProperty('DEV_RECIPIENTS');
    expect(constants.EMAIL_GATEWAY_CONFIG.GATEWAY_ADDRESS).toBe('');
    expect(constants.VENDOR_EMAIL_GATEWAY_CONFIG.GATEWAY_ADDRESS).toBe('');
  });

  test('invented defaults for ingestion, buyer profile and phone stay removed, and new errors are set', () => {
    const constants = loadConstants();
    expect(constants.RFQ_INGESTION_CONFIG).not.toHaveProperty('DEFAULT_UNIT');
    expect(constants.RFQ_INGESTION_CONFIG).not.toHaveProperty('DEFAULT_QUANTITY');
    expect(constants.BUYER_PROFILE_CONFIG).not.toHaveProperty('DEFAULT_ORGANIZATION_TYPE');
    expect(constants.BUYER_PROFILE_CONFIG).not.toHaveProperty('DEFAULT_COUNTRY');
    expect(constants.IDENTITY_PHONE_CONFIG).not.toHaveProperty('PLACEHOLDER_NATIONAL_NUMBER');
    expect(constants.RFQ_CREATION_ERRORS.TITLE_REQUIRED).toContain('title');
    expect(constants.RFQ_CREATION_ERRORS.GATEWAY_ADDRESS_NOT_CONFIGURED).toContain('EMAIL_GATEWAY_ADDRESS');
    expect(constants.CHASER_OUTREACH_MESSAGES.NO_CHANNELS_SELECTED).toContain('call, whatsapp, sms or email');
  });

  test('removed fabricated roster, passkey, and initiator exports stay removed', () => {
    const constants = loadConstants();
    expect(constants).not.toHaveProperty('DEFAULT_INTERNAL_MEMBERS');
    expect(constants).not.toHaveProperty('DEFAULT_VENDOR_DIRECTORY_PASSKEY');
    expect(constants).not.toHaveProperty('DEFAULT_CREDIT_APPROVER_EMAIL');
    expect(constants).not.toHaveProperty('CREDIT_APPROVAL_INITIATORS');
    expect(constants.AES_CONFIG).not.toHaveProperty('FALLBACK_ALGORITHM');
    expect(constants.AES_CONFIG.ALGORITHM).toBe('aes-256-gcm');
  });

  test('reads approver emails, credit approver, recipients, and mailboxes from the environment', () => {
    const constants = loadConstants({
      SRINU_APPROVER_EMAIL: 'director@corp.test',
      RAO_APPROVER_EMAIL: 'management@corp.test',
      SUDHEER_APPROVER_EMAIL: 'manager@corp.test',
      CREDIT_APPROVER_EMAIL: 'credit@corp.test',
      DAILY_RFQ_REPORT_EMAILS: 'ops@corp.test, lead@corp.test',
      EMAIL_GATEWAY_ADDRESS: 'buyer-intake@corp.test',
      VENDOR_DIRECT_RFQ_EMAIL_ADDRESS: 'vendor-intake@corp.test',
    });
    expect(constants.APPROVER_CONFIG.map((approver) => approver.email)).toEqual(['director@corp.test', 'management@corp.test', 'manager@corp.test']);
    expect(constants.CREDIT_APPROVAL_APPROVERS).toEqual(['Srinu Sir', 'Rao Sir', 'Sudheer Sir']);
    expect(constants.getCreditApproverEmail()).toBe('credit@corp.test');
    expect(constants.DAILY_RFQ_REPORT_CONFIG).not.toHaveProperty('DEFAULT_RECIPIENTS');
    expect(constants.EMAIL_GATEWAY_CONFIG.GATEWAY_ADDRESS).toBe('buyer-intake@corp.test');
    expect(constants.VENDOR_EMAIL_GATEWAY_CONFIG.GATEWAY_ADDRESS).toBe('vendor-intake@corp.test');
  });

  test('daily report recipients are not read here, and credit alerts fall back to the admin address', () => {
    const constants = loadConstants({
      CATEGORY_MANAGER_DAILY_REPORT_EMAILS: 'cm@corp.test',
      CREDIT_APPROVER_EMAIL: '   ',
      ADMIN_NOTIFICATION_EMAIL: 'admin-alerts@corp.test',
    });
    expect(constants.DAILY_RFQ_REPORT_CONFIG).not.toHaveProperty('PROD_RECIPIENTS');
    expect(constants.getCreditApproverEmail()).toBe('admin-alerts@corp.test');
  });

  test('matches approver passwords by exact name or id, never by substring', () => {
    const constants = loadConstants();
    process.env.SRINU_APPROVER_PASSWORD = 'srinu-test-secret';
    expect(constants.isApproverPasswordConfigured('Srinu Sir')).toBe(true);
    expect(constants.isApproverPasswordConfigured('srinu_sir')).toBe(true);
    expect(constants.verifyApproverPassword('Srinu Sir', 'srinu-test-secret')).toBe(true);
    expect(constants.verifyApproverPassword('Srinu Sir', 'wrong-secret')).toBe(false);
    expect(constants.isApproverPasswordConfigured('Srinivas Mukku')).toBe(false);
    expect(constants.isApproverPasswordConfigured('Some Srinu Relative')).toBe(false);
    expect(constants.isApproverPasswordConfigured('Sudheer Sir')).toBe(false);
  });

  test('accepts only safe characters in a client X-Request-Id', () => {
    const constants = loadConstants();
    expect(constants.REQUEST_ID_CONFIG.HEADER_PATTERN.test('abc-123_x:y.z')).toBe(true);
    expect(constants.REQUEST_ID_CONFIG.HEADER_PATTERN.test('bad id')).toBe(false);
    expect(constants.REQUEST_ID_CONFIG.HEADER_PATTERN.test('x'.repeat(129))).toBe(false);
  });
});

describe('free trial credits, moved message objects and ticket constants', () => {
  test('BUYER_FREE_TRIAL_RFQ_CREDITS is the one source for the free-trial credit count', () => {
    const constants = loadConstants();
    expect(constants.BUYER_FREE_TRIAL_RFQ_CREDITS).toBe(5);
    const freeTrial = constants.BUYER_SUBSCRIPTION_PLANS.find((plan) => plan.id === 'free_trial');
    expect(freeTrial.billing).toBe('5 Free RFQ Credits included for V1/V2/V3 + Unlimited V0');
    expect(constants.RFQ_CREATION_ERRORS.FREE_CREDITS_EXHAUSTED).toContain('Your 5 free trial RFQ credits');
  });

  test('removes the invented fallback contact, count and RFQ title', () => {
    const constants = loadConstants();
    expect(constants).not.toHaveProperty('DEFAULT_LOW_CREDIT_NOTIFICATION');
    expect(constants.EMAIL_GATEWAY_CONFIG).not.toHaveProperty('DEFAULT_FALLBACK_RFQ_TITLE');
  });

  test('exports the message objects moved from services with their existing wording', () => {
    const constants = loadConstants();
    expect(constants.SMS_MESSAGES.GATEWAY_REJECTED).toBe('SMS gateway rejected the message');
    expect(constants.ACTION_CENTER_MESSAGES.QUERY_FAILED).toBe(
      'Action Center communication history could not be loaded from the database.'
    );
    expect(constants.DAILY_REPORT_MESSAGES.NO_RECIPIENTS).toContain('DAILY_RFQ_REPORT_EMAILS');
    expect(constants.TEMPLATE_MESSAGES.NOT_SPECIFIED).toBe('Not specified');
    expect(constants.MAILER_NOT_SPECIFIED).toBe('Not specified');
    expect(constants.MAILER_NOT_EVALUATED).toBe('Not evaluated');
  });

  test('freezes the batch chaser channel list and maps the ticket form aliases', () => {
    const constants = loadConstants();
    expect(Object.isFrozen(constants.BATCH_CHASER_CHANNELS)).toBe(true);
    expect(constants.TICKET_CREATE_FIELD_ALIASES).toEqual({
      customer_name: 'customerName',
      customer_email: 'customerEmail',
      customer_phone: 'customerPhone',
      assigned_to_name: 'assignedToName',
    });
  });

  test('fills ticket message placeholders from the ticket id', () => {
    const constants = loadConstants();
    expect(constants.formatMessage(constants.TICKET_MESSAGES.NOT_FOUND, { id: 'tkt-9' })).toBe(
      'Ticket with ID "tkt-9" was not found.'
    );
    expect(constants.formatMessage(constants.TICKET_MESSAGES.DELETED, { id: 'tkt-9' })).toBe('Ticket tkt-9 deleted.');
  });

  test('wrangler environments declare every top-level var and DOMAIN_KEYWORD_MAP has no duplicate keys', () => {
    const fs = require('fs');
    const path = require('path');
    const wranglerPath = path.resolve(__dirname, '../wrangler.jsonc');
    const rawWrangler = fs.readFileSync(wranglerPath, 'utf8')
      .replace(/^\s*\/\/.*$/gm, '')
      .replace(/\/\*[\s\S]*?\*\//g, '');
    const wrangler = JSON.parse(rawWrangler);
    const topLevelVars = Object.keys(wrangler.vars || {});
    for (const [, envConfig] of Object.entries(wrangler.env || {})) {
      const envVars = Object.keys(envConfig.vars || {});
      expect(topLevelVars.filter((k) => !envVars.includes(k))).toEqual([]);
    }

    const constantsSource = fs.readFileSync(path.resolve(__dirname, '../src/config/constants.js'), 'utf8');
    const mapStart = constantsSource.indexOf('DOMAIN_KEYWORD_MAP: {');
    const mapEnd = constantsSource.indexOf('DEFAULT_CATEGORY_TAXONOMY', mapStart);
    const mapBlock = constantsSource.slice(mapStart, mapEnd);
    const keyMatches = [...mapBlock.matchAll(/^\s*(?:'([^']+)'|([A-Za-z0-9_]+)):\s*\{/gm)]
      .map((m) => m[1] || m[2]);
    const counts = new Map();
    for (const key of keyMatches) counts.set(key, (counts.get(key) || 0) + 1);
    const duplicates = [...counts.entries()].filter(([, c]) => c > 1);
    expect(duplicates).toEqual([]);
    expect(rawWrangler).toContain('quateam@procucev.com');
    expect(rawWrangler).toContain('sudheer.kangala@procucev.com');
    expect(constantsSource).toContain('EXCLUDED_DAILY_REPORT_RECIPIENTS');

    expect(wrangler.triggers?.crons).toContain('* * * * *');
    expect(wrangler.triggers?.crons).not.toContain('*/5 * * * *');

    const prodVars = wrangler.env?.prod?.vars || {};
    expect(prodVars.EMAIL_GATEWAY_ENABLED).toBe('true');
    expect(prodVars.EMAIL_GATEWAY_POLL_MS).toBe('60000');
    expect(prodVars.EMAIL_GATEWAY_USER).toBe('rfq@procucev.com');
    expect(prodVars.EMAIL_GATEWAY_ADDRESS).toBe('rfq@procucev.com');
    expect(prodVars.GMAIL_SENDER_EMAIL).toBe('rfq@procucev.com');
    expect(prodVars.EMAIL_GATEWAY_AUTO_REGISTER).toBe('true');
    expect(prodVars.EMAIL_GATEWAY_TRUSTED_FORWARDERS).toBe('invitations@procucev.com,invitations@procucev.store');
    expect(prodVars.DAILY_RFQ_REPORT_EMAILS).not.toContain('gmtrfq@procucev.com');
    expect(prodVars.DAILY_RFQ_REPORT_EMAILS).not.toContain('anshul.goel@procucev.com');
    expect(prodVars.VENDOR_INVITE_GATEWAY_ENABLED).toBe('true');
    expect(prodVars.VENDOR_DIRECT_RFQ_GATEWAY_ENABLED).toBe('true');
    expect(prodVars.VENDOR_INVITE_EMAIL_ADDRESS).toBe('invitations@procucev.com');
    expect(prodVars.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS).toBe('gmtrfq@procucev.com');
    expect(prodVars.VENDOR_EMAIL_GATEWAY_ENABLED).toBeUndefined();
    expect(prodVars.VENDOR_SMTP_USER).toBeUndefined();

    const productionVars = wrangler.env?.production?.vars || {};
    expect(productionVars.EMAIL_GATEWAY_ENABLED).toBe('true');
    expect(productionVars.EMAIL_GATEWAY_POLL_MS).toBe('60000');
    expect(productionVars.EMAIL_GATEWAY_USER).toBe('rfq@procucev.com');
    expect(productionVars.EMAIL_GATEWAY_ADDRESS).toBe('rfq@procucev.com');
    expect(productionVars.GMAIL_SENDER_EMAIL).toBe('rfq@procucev.com');
    expect(productionVars.EMAIL_GATEWAY_AUTO_REGISTER).toBe('true');
    expect(productionVars.EMAIL_GATEWAY_TRUSTED_FORWARDERS).toBe('invitations@procucev.com,invitations@procucev.store');
    expect(wrangler.env?.production?.r2_buckets?.[0]?.bucket_name).toBe('procucev-prod');

    const testVars = wrangler.env?.test?.vars || {};
    expect(testVars.DAILY_RFQ_REPORT_EMAILS).not.toContain('anshul.goel@procucev.com');
    expect(testVars.EMAIL_GATEWAY_ENABLED).toBe('true');
    expect(testVars.EMAIL_GATEWAY_POLL_MS).toBe('60000');
    expect(testVars.EMAIL_GATEWAY_AUTO_REGISTER).toBe('true');
    expect(testVars.EMAIL_GATEWAY_USER).toBe('rfqprocucev1@gmail.com');
    expect(testVars.EMAIL_GATEWAY_ADDRESS).toBe('rfqprocucev1@gmail.com');
    expect(testVars.GMAIL_SENDER_EMAIL).toBe('rfqprocucev1@gmail.com');
    expect(testVars.OTP_GMAIL_SENDER_EMAIL).toBe('notificationsprocucev@gmail.com');
    expect(testVars.SMTP_USER).toBe('notificationsprocucev@gmail.com');
    expect(testVars.SMTP_FROM).toBe('notificationsprocucev@gmail.com');
    expect(testVars.VENDOR_INVITE_GATEWAY_ENABLED).toBe('true');
    expect(testVars.VENDOR_DIRECT_RFQ_GATEWAY_ENABLED).toBe('true');
    expect(testVars.VENDOR_INVITE_EMAIL_ADDRESS).toBe('invitationsprocucev@gmail.com');
    expect(testVars.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS).toBe('gmtrfqprocucev@gmail.com');
    expect(testVars.RFQ_MINOR_SHORTFALL_ALERT_EMAILS).toBe(
      'gmtrfqprocucev@gmail.com,anshul.goel@procucev.com,veerababu.v@procucev.com'
    );
    expect(testVars.VENDOR_EMAIL_GATEWAY_ENABLED).toBeUndefined();
    expect(testVars.VENDOR_INVITE_GMAIL_SENDER_EMAIL).toBeUndefined();
    expect(testVars.VENDOR_DIRECT_RFQ_GMAIL_SENDER_EMAIL).toBeUndefined();
    expect(testVars.VENDOR_EMAIL_GATEWAY_USER).toBeUndefined();
    expect(testVars.VENDOR_EMAIL_GATEWAY_ADDRESS).toBeUndefined();
    expect(testVars.VENDOR_GMAIL_SENDER_EMAIL).toBeUndefined();
    expect(testVars.VENDOR_SMTP_USER).toBeUndefined();
  });

  test('QUOTE_FAILURE_ALERT and VENDOR_QUOTE_SUPPORT_CC exclude quateam@procucev.com and default to gmtrfq, anshul, veerababu', () => {
    const savedCc = process.env.QUOTE_FAILURE_CC_EMAILS;
    const savedSupport = process.env.VENDOR_QUOTE_SUPPORT_CC;
    try {
      delete process.env.QUOTE_FAILURE_CC_EMAILS;
      process.env.VENDOR_QUOTE_SUPPORT_CC = 'quateam@procucev.com, support@procucev.com';
      const constants = loadConstants();
      expect(constants.QUOTE_FAILURE_ALERT.CC_RECIPIENTS).toEqual([
        'gmtrfq@procucev.com',
        'anshul.goel@procucev.com',
        'veerababu.v@procucev.com',
      ]);
      expect(constants.VENDOR_QUOTE_SUPPORT_CC).toBe('support@procucev.com');

      process.env.QUOTE_FAILURE_CC_EMAILS = 'quateam@procucev.com';
      expect(constants.QUOTE_FAILURE_ALERT.CC_RECIPIENTS).toEqual([
        'gmtrfq@procucev.com',
        'anshul.goel@procucev.com',
        'veerababu.v@procucev.com',
      ]);
    } finally {
      if (savedCc === undefined) delete process.env.QUOTE_FAILURE_CC_EMAILS;
      else process.env.QUOTE_FAILURE_CC_EMAILS = savedCc;
      if (savedSupport === undefined) delete process.env.VENDOR_QUOTE_SUPPORT_CC;
      else process.env.VENDOR_QUOTE_SUPPORT_CC = savedSupport;
    }
  });

  test('looksLikeCombinedAddress, extractIndianAddressLocation, and resolveVendorLocationFields extract city, state, and pincode', () => {
    const constants = loadConstants();
    expect(constants.looksLikeCombinedAddress('')).toBe(false);
    expect(constants.looksLikeCombinedAddress('Hyderabad')).toBe(false);
    expect(constants.looksLikeCombinedAddress('Kolkata, WB')).toBe(true);
    expect(constants.looksLikeCombinedAddress('Bengaluru 560037')).toBe(true);
    expect(constants.looksLikeCombinedAddress('42 Industrial Ave')).toBe(true);
    expect(constants.looksLikeCombinedAddress('Main Road')).toBe(true);

    expect(constants.extractIndianAddressLocation(null)).toEqual({ city: '', state: '', pincode: '' });
    expect(
      constants.extractIndianAddressLocation('302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037')
    ).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(
      constants.extractIndianAddressLocation('Plot 18, Chakan MIDC, Pune, Maharashtra - 410501, India')
    ).toEqual({
      city: 'Pune',
      state: 'Maharashtra',
      pincode: '410501',
    });
    expect(constants.extractIndianAddressLocation('Bangalore - 560038')).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560038',
    });
    expect(constants.extractIndianAddressLocation('Sector 17, Chandigarh - 160017')).toEqual({
      city: 'Chandigarh',
      state: 'Chandigarh',
      pincode: '160017',
    });
    expect(constants.extractIndianAddressLocation('Kundalahalli Bengaluru 560037')).toEqual({
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(constants.extractIndianAddressLocation('12345, CustomTown, MH')).toEqual({
      city: 'CustomTown',
      state: 'Maharashtra',
      pincode: '',
    });
    expect(constants.extractIndianAddressLocation('302, Sharada, AECS Layout')).toEqual({
      city: '',
      state: '',
      pincode: '',
    });
    // Repeat call hits cached index map cleanly
    expect(constants.getCitiesForState('Karnataka')).toContain('Bengaluru');

    expect(constants.resolveVendorLocationFields(null)).toEqual({
      location: '',
      address: '',
      city: '',
      state: '',
      pincode: '',
    });
    expect(
      constants.resolveVendorLocationFields({
        city: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      })
    ).toEqual({
      location: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      address: '302, Sharada, AECS Layout, Kundalahalli, Bengaluru - 560037',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560037',
    });
    expect(
      constants.resolveVendorLocationFields({
        factoryAddress: 'Plot 5, Whitefield',
        city: 'Bengaluru',
        state: 'ka',
        pincode: '560 066',
      })
    ).toEqual({
      location: 'Plot 5, Whitefield',
      address: 'Plot 5, Whitefield',
      city: 'Bengaluru',
      state: 'Karnataka',
      pincode: '560066',
    });
    expect(constants.resolveVendorLocationFields({ state: 'Texas', pincode: '78701' })).toEqual({
      location: 'Texas',
      address: '',
      city: '',
      state: 'Texas',
      pincode: '78701',
    });
  });

  test('getConfiguredNotificationsMailbox resolves notifications env vars strictly in precedence order without hardcoding', () => {
    const { getConfiguredNotificationsMailbox, ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL } = require('../src/config/constants');
    expect(ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL).toBe('notifications');
    expect(getConfiguredNotificationsMailbox({})).toBe('');
    expect(
      getConfiguredNotificationsMailbox({
        OTP_GMAIL_SENDER_EMAIL: ' otp-sender@procucev.store ',
      })
    ).toBe('otp-sender@procucev.store');
    expect(
      getConfiguredNotificationsMailbox({
        NOTIFICATIONS_GMAIL_SENDER_EMAIL: ' notifications-gmail@procucev.store ',
        OTP_GMAIL_SENDER_EMAIL: 'otp-sender@procucev.store',
      })
    ).toBe('notifications-gmail@procucev.store');
    expect(
      getConfiguredNotificationsMailbox({
        NOTIFICATIONS_EMAIL_ADDRESS: ' notifications@procucev.store ',
        NOTIFICATIONS_GMAIL_SENDER_EMAIL: 'notifications-gmail@procucev.store',
        OTP_GMAIL_SENDER_EMAIL: 'otp-sender@procucev.store',
      })
    ).toBe('notifications@procucev.store');
  });
});
