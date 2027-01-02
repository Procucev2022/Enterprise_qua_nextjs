const crypto = require('crypto');
const { logger } = require('../services/loggerService');

// ==============================================================================
// PROCUCEV ENTERPRISE (QUA AI 2.0) - CONSTANTS, TAXONOMIES & SYSTEM DEFAULTS
// ==============================================================================

/**
 * Centralized RFQ Modes Enum / Constants
 * V1 → Mode 1
 * V2 → Mode 2
 * V3 → Mode 3
 * V0 → Mode 0
 */
/**
 * Centralized 5-Currency Registry (Single Source of Truth)
 * Supports INR (default), USD, EUR, GBP, and AED across RFQ creation,
 * quotation entry, email extraction, bid comparison, and Excel exports.
 */
const DEFAULT_CURRENCY = 'INR';
const CUSTOM_CURRENCY_OPTION = 'OTHERS';
const CUSTOM_CURRENCY_CODE_PATTERN = /^[A-Z]{2,6}$/;
const INVALID_CURRENCY_TOKENS = new Set([
  'UNKNOWN',
  'INVALID',
  'NONE',
  'NULL',
  'UNDEFINED',
  'NA',
  'N/A',
  'OTHER',
  'OTHERS',
]);

const SUPPORTED_CURRENCIES = Object.freeze([
  Object.freeze({ code: 'INR', name: 'Indian Rupee', symbol: '₹', locale: 'en-IN', label: 'INR (₹) - Indian Rupee' }),
  Object.freeze({ code: 'USD', name: 'US Dollar', symbol: '$', locale: 'en-US', label: 'USD ($) - US Dollar' }),
  Object.freeze({ code: 'EUR', name: 'Euro', symbol: '€', locale: 'en-IE', label: 'EUR (€) - Euro' }),
  Object.freeze({ code: 'GBP', name: 'British Pound Sterling', symbol: '£', locale: 'en-GB', label: 'GBP (£) - British Pound Sterling' }),
  Object.freeze({ code: 'AED', name: 'UAE Dirham', symbol: 'AED', locale: 'en-AE', label: 'AED - UAE Dirham' }),
]);

const SUPPORTED_CURRENCY_MAP = Object.freeze(
  SUPPORTED_CURRENCIES.reduce((acc, entry) => {
    acc[entry.code] = entry;
    return acc;
  }, {})
);

const SUPPORTED_CURRENCY_CODES = Object.freeze(SUPPORTED_CURRENCIES.map((entry) => entry.code));

const CURRENCY_SYMBOL_TO_CODE = Object.freeze({
  '₹': 'INR',
  rs: 'INR',
  'rs.': 'INR',
  inr: 'INR',
  '$': 'USD',
  us$: 'USD',
  usd: 'USD',
  '€': 'EUR',
  eur: 'EUR',
  '£': 'GBP',
  gbp: 'GBP',
  aed: 'AED',
  dhs: 'AED',
  dirham: 'AED',
  dirhams: 'AED',
});

function isPresetCurrencyCode(code) {
  if (code === null || code === undefined) return false;
  const raw = String(code).trim();
  if (!raw) return false;
  const upper = raw.toUpperCase();
  if (SUPPORTED_CURRENCY_MAP[upper]) return true;
  return Boolean(CURRENCY_SYMBOL_TO_CODE[raw.toLowerCase()]);
}

function normalizeCurrencyName(name) {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/\s+/g, ' ').slice(0, 64);
}

/**
 * Normalizes any currency code or symbol to a supported 3-letter currency code,
 * or valid 2-6 letter custom currency code, falling back to DEFAULT_CURRENCY ('INR').
 */
function normalizeCurrencyCode(code) {
  if (code === null || code === undefined) return DEFAULT_CURRENCY;
  const raw = String(code).trim();
  if (!raw) return DEFAULT_CURRENCY;
  const upper = raw.toUpperCase();
  if (SUPPORTED_CURRENCY_MAP[upper]) return upper;
  const alias = CURRENCY_SYMBOL_TO_CODE[raw.toLowerCase()];
  if (alias) return alias;
  if (!INVALID_CURRENCY_TOKENS.has(upper) && CUSTOM_CURRENCY_CODE_PATTERN.test(upper)) {
    return upper;
  }
  return DEFAULT_CURRENCY;
}

/** Returns the currency descriptor object for a currency code, defaulting to INR. */
function getCurrencyConfig(code, currencyName) {
  const normalized = normalizeCurrencyCode(code);
  const preset = SUPPORTED_CURRENCY_MAP[normalized];
  if (preset) return preset;
  const cleanName = normalizeCurrencyName(currencyName);
  return {
    code: normalized,
    name: cleanName || normalized,
    symbol: normalized,
    locale: 'en-US',
    label: cleanName ? `${cleanName} (${normalized})` : normalized,
    isCustom: true,
  };
}

/** Resolves stored currencyName: returns '' for presets or normalized name for custom currencies. */
function resolveCurrencyNameForCode(code, currencyName) {
  const normalizedCode = normalizeCurrencyCode(code);
  if (isPresetCurrencyCode(normalizedCode)) return '';
  return normalizeCurrencyName(currencyName);
}

/** Returns the display symbol ('₹', '$', '€', '£', 'AED', or custom code) for a currency code. */
function getCurrencySymbol(code) {
  return getCurrencyConfig(code).symbol;
}

/** Returns the header tag ('<CODE>, <SYMBOL>', 'AED', or '<Currency Name>, <CODE>' for Others). */
function getCurrencyHeaderTag(code = DEFAULT_CURRENCY, currencyName) {
  const cfg = getCurrencyConfig(code, currencyName);
  if (cfg.isCustom) {
    const cleanName = normalizeCurrencyName(currencyName);
    if (cleanName && cleanName.toUpperCase() !== cfg.code) {
      return `${cleanName}, ${cfg.code}`;
    }
    return cfg.code;
  }
  return cfg.symbol && cfg.symbol !== cfg.code ? `${cfg.code}, ${cfg.symbol}` : cfg.code;
}

/** Formats a numeric value using the currency's locale grouping without symbol. */
function formatCurrencyNumber(amount, code = DEFAULT_CURRENCY, options = {}) {
  const num = Number(amount);
  if (!Number.isFinite(num)) return '0';
  const cfg = getCurrencyConfig(code);
  const hasMax = typeof options.maximumFractionDigits === 'number';
  const hasMin = typeof options.minimumFractionDigits === 'number';
  return num.toLocaleString(cfg.locale, {
    ...(hasMin ? { minimumFractionDigits: options.minimumFractionDigits } : {}),
    maximumFractionDigits: hasMax ? options.maximumFractionDigits : 2,
  });
}

/**
 * Formats a monetary value using the currency's locale and symbol while
 * preserving explicit display strings such as 'NA' and '—'.
 */
function formatCurrencyValue(amount, code = DEFAULT_CURRENCY, options = {}) {
  let resolved = amount;
  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    if (trimmed === 'NA' || trimmed === 'N/A' || trimmed === '—' || trimmed === '-') {
      return trimmed;
    }
    if (trimmed === '') return '—';
    const parsed = Number(trimmed.replace(/,/g, ''));
    if (!Number.isFinite(parsed)) {
      return trimmed;
    }
    resolved = parsed;
  }
  if (resolved === null || resolved === undefined || typeof resolved === 'boolean') return '—';
  const num = Number(resolved);
  if (!Number.isFinite(num)) return '—';
  const cfg = getCurrencyConfig(code);
  const isNegative = num < 0;
  const formatted = formatCurrencyNumber(Math.abs(num), cfg.code, options);
  const prefix = cfg.isCustom || cfg.code === 'AED' ? `${cfg.code} ` : cfg.symbol;
  return `${isNegative ? '-' : ''}${prefix}${formatted}`;
}

const RFQ_MODES = Object.freeze({
  MODE_0: 'mode_0',
  MODE_1: 'mode_1',
  MODE_2: 'mode_2',
  MODE_3: 'mode_3',
});

const RFQ_MODE_LABELS = Object.freeze({
  [RFQ_MODES.MODE_0]: 'Mode 0',
  [RFQ_MODES.MODE_1]: 'Mode 1',
  [RFQ_MODES.MODE_2]: 'Mode 2',
  [RFQ_MODES.MODE_3]: 'Mode 3',
});

const RFQ_MODE_MAP = Object.freeze({
  '0': RFQ_MODES.MODE_0,
  '1': RFQ_MODES.MODE_1,
  '2': RFQ_MODES.MODE_2,
  '3': RFQ_MODES.MODE_3,
  v0: RFQ_MODES.MODE_0,
  v1: RFQ_MODES.MODE_1,
  v2: RFQ_MODES.MODE_2,
  v3: RFQ_MODES.MODE_3,
  'mode 0': RFQ_MODES.MODE_0,
  'mode 1': RFQ_MODES.MODE_1,
  'mode 2': RFQ_MODES.MODE_2,
  'mode 3': RFQ_MODES.MODE_3,
  mode_0: RFQ_MODES.MODE_0,
  mode_1: RFQ_MODES.MODE_1,
  mode_2: RFQ_MODES.MODE_2,
  mode_3: RFQ_MODES.MODE_3,
  version_0: RFQ_MODES.MODE_0,
  version_1: RFQ_MODES.MODE_1,
  version_2: RFQ_MODES.MODE_2,
  version_3: RFQ_MODES.MODE_3,
});

/**
 * Normalizes any sourcing mode value or alias (e.g. '0', 'mode_0', 'Mode 1')
 * to one of the canonical RFQ_MODES values, or null when unrecognized.
 */
const BUYER_MODE_TO_SUBSCRIPTION_PLAN = Object.freeze({
  [RFQ_MODES.MODE_0]: 'free_trial',
  [RFQ_MODES.MODE_1]: 'version_1',
  [RFQ_MODES.MODE_2]: 'version_2',
  [RFQ_MODES.MODE_3]: 'version_3',
});

const BUYER_PLAN_ALIAS_MAP = Object.freeze({
  free_trial: { sourcingMode: RFQ_MODES.MODE_0, subscriptionPlan: 'free_trial' },
  'free trial': { sourcingMode: RFQ_MODES.MODE_0, subscriptionPlan: 'free_trial' },
  v0: { sourcingMode: RFQ_MODES.MODE_0, subscriptionPlan: 'free_trial' },
  v1: { sourcingMode: RFQ_MODES.MODE_1, subscriptionPlan: 'version_1' },
  v2: { sourcingMode: RFQ_MODES.MODE_2, subscriptionPlan: 'version_2' },
  v3: { sourcingMode: RFQ_MODES.MODE_3, subscriptionPlan: 'version_3' },
});

/**
 * Resolves a buyer offline-payment mode label or identifier (e.g. 'Mode 2',
 * 'mode_1', 'version_2') into canonical { sourcingMode, subscriptionPlan }.
 */
function resolveBuyerOfflinePaymentPlan(mode) {
  if (mode === null || mode === undefined || mode === '') return null;
  const normalizedMode = normalizeSourcingMode(mode);
  if (normalizedMode && BUYER_MODE_TO_SUBSCRIPTION_PLAN[normalizedMode]) {
    return {
      sourcingMode: normalizedMode,
      subscriptionPlan: BUYER_MODE_TO_SUBSCRIPTION_PLAN[normalizedMode],
    };
  }
  const key = String(mode).trim().toLowerCase();
  return BUYER_PLAN_ALIAS_MAP[key] || null;
}

const SELLER_MODE_TO_SUBSCRIPTION_PLAN = Object.freeze({
  'connect model': 'connect',
  connect: 'connect',
  [RFQ_MODES.MODE_1]: 'connect',
  'mode 1': 'connect',
  version_1: 'connect',
  v1: 'connect',
  'select model': 'select',
  select: 'select',
  [RFQ_MODES.MODE_2]: 'select',
  'mode 2': 'select',
  version_2: 'select',
  v2: 'select',
  [RFQ_MODES.MODE_3]: 'select',
  'mode 3': 'select',
  version_3: 'select',
  v3: 'select',
  'premium model': 'premium',
  premium: 'premium',
  [RFQ_MODES.MODE_0]: 'premium',
  'mode 0': 'premium',
  free: 'premium',
  free_trial: 'premium',
});

/**
 * Resolves a seller offline-payment mode label (e.g. 'Connect Model', 'Select Model',
 * 'Mode 1', 'Mode 2', 'Mode 3') into the canonical vendor subscriptionPlan ID, or null.
 */
function resolveSellerOfflinePaymentPlan(mode) {
  if (mode === null || mode === undefined || mode === '') return null;
  const key = String(mode).trim().toLowerCase();
  return SELLER_MODE_TO_SUBSCRIPTION_PLAN[key] || null;
}

const CANONICAL_SUBSCRIPTION_MODES = Object.freeze({
  mode_0: Object.freeze({
    mode: RFQ_MODE_LABELS[RFQ_MODES.MODE_0],
    subscriptionMode: RFQ_MODES.MODE_0,
    sourcingMode: RFQ_MODES.MODE_0,
    buyerPlan: 'free_trial',
    sellerPlan: 'premium',
  }),
  mode_1: Object.freeze({
    mode: RFQ_MODE_LABELS[RFQ_MODES.MODE_1],
    subscriptionMode: RFQ_MODES.MODE_1,
    sourcingMode: RFQ_MODES.MODE_1,
    buyerPlan: 'version_1',
    sellerPlan: 'connect',
  }),
  mode_2: Object.freeze({
    mode: RFQ_MODE_LABELS[RFQ_MODES.MODE_2],
    subscriptionMode: RFQ_MODES.MODE_2,
    sourcingMode: RFQ_MODES.MODE_2,
    buyerPlan: 'version_2',
    sellerPlan: 'select',
  }),
  mode_3: Object.freeze({
    mode: RFQ_MODE_LABELS[RFQ_MODES.MODE_3],
    subscriptionMode: RFQ_MODES.MODE_3,
    sourcingMode: RFQ_MODES.MODE_3,
    buyerPlan: 'version_3',
    sellerPlan: 'select',
  }),
  connect: Object.freeze({
    mode: 'Connect Model',
    subscriptionMode: 'connect',
    sourcingMode: RFQ_MODES.MODE_1,
    buyerPlan: 'version_1',
    sellerPlan: 'connect',
  }),
  select: Object.freeze({
    mode: 'Select Model',
    subscriptionMode: 'select',
    sourcingMode: RFQ_MODES.MODE_2,
    buyerPlan: 'version_2',
    sellerPlan: 'select',
  }),
  premium: Object.freeze({
    mode: 'Premium Model',
    subscriptionMode: 'premium',
    sourcingMode: RFQ_MODES.MODE_0,
    buyerPlan: 'free_trial',
    sellerPlan: 'premium',
  }),
});

const CANONICAL_SUBSCRIPTION_MODE_ALIASES = Object.freeze({
  '0': 'mode_0',
  v0: 'mode_0',
  version_0: 'mode_0',
  free_trial: 'mode_0',
  'free trial': 'mode_0',
  free: 'mode_0',
  'mode 0': 'mode_0',
  mode_0: 'mode_0',
  mode0: 'mode_0',
  '1': 'mode_1',
  v1: 'mode_1',
  version_1: 'mode_1',
  'mode 1': 'mode_1',
  mode_1: 'mode_1',
  mode1: 'mode_1',
  '2': 'mode_2',
  v2: 'mode_2',
  version_2: 'mode_2',
  'mode 2': 'mode_2',
  mode_2: 'mode_2',
  mode2: 'mode_2',
  '3': 'mode_3',
  v3: 'mode_3',
  version_3: 'mode_3',
  'mode 3': 'mode_3',
  mode_3: 'mode_3',
  mode3: 'mode_3',
  'connect model': 'connect',
  connect: 'connect',
  'select model': 'select',
  select: 'select',
  'premium model': 'premium',
  premium: 'premium',
});

/**
 * Parses any mode or plan label/key into canonical descriptor
 * `{ rawMode, mode, subscriptionMode, sourcingMode, buyerPlan, sellerPlan, source }`,
 * or null when unrecognized.
 */
function parseCanonicalSubscriptionMode(value, source = 'structured') {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  if (!trimmed) return null;
  const normalizedKey = trimmed.toLowerCase().replace(/\s+/g, ' ');
  const canonicalKey = CANONICAL_SUBSCRIPTION_MODE_ALIASES[normalizedKey];
  if (!canonicalKey || !CANONICAL_SUBSCRIPTION_MODES[canonicalKey]) {
    return null;
  }
  return {
    rawMode: trimmed,
    ...CANONICAL_SUBSCRIPTION_MODES[canonicalKey],
    source,
  };
}

/**
 * Reconciles buyer subscription fields so any paid canonical plan (`version_1`,
 * `version_2`, `version_3`) always agrees with `sourcingMode`, `mode`, and
 * `subscriptionMode`. Free-trial and unknown records preserve their preferred mode.
 */
function reconcileBuyerSubscriptionFields(account) {
  if (!account || typeof account !== 'object') return account;
  const subStatus = String(account.subscriptionStatus || '').trim().toLowerCase();
  const subExpiryRaw = account.subscriptionExpiry || account.expiresAt;
  const subExpiryMs = subExpiryRaw ? new Date(subExpiryRaw).getTime() : NaN;
  const isExpired =
    subStatus === 'expired' ||
    subStatus === 'inactive' ||
    (Number.isFinite(subExpiryMs) && subExpiryMs <= Date.now());
  if (isExpired) {
    const resolvedMode = resolveBuyerSourcingMode(account, account.sourcingMode);
    return {
      ...account,
      sourcingMode: resolvedMode,
      mode: RFQ_MODE_LABELS[resolvedMode] || 'Mode 0',
      subscriptionMode: resolvedMode,
    };
  }
  const plan = String(account.subscriptionPlan || account.plan || '').trim().toLowerCase();
  if (!['version_1', 'version_2', 'version_3', 'v1', 'v2', 'v3'].includes(plan)) {
    return account;
  }
  const parsed = parseCanonicalSubscriptionMode(plan, 'plan');
  if (!parsed) return account;
  if (
    account.sourcingMode === parsed.sourcingMode &&
    account.mode === parsed.mode &&
    account.subscriptionMode === parsed.subscriptionMode &&
    account.subscriptionPlan === parsed.buyerPlan
  ) {
    return account;
  }
  return {
    ...account,
    subscriptionPlan: parsed.buyerPlan,
    sourcingMode: parsed.sourcingMode,
    mode: parsed.mode,
    subscriptionMode: parsed.subscriptionMode,
  };
}

/**
 * Extracts canonical subscription mode details from a task/approval record.
 * Structured fields (`target_mode`, `subscription_mode`, `buyer_source_mode`,
 * `seller_source_mode`, `selected_mode`, `mode`, including legacy nested `raw.raw`)
 * always take priority; bracketed or inline `[Mode X • ...]` justification text is
 * used as fallback.
 */
function resolveCanonicalSubscriptionMode(task) {
  if (!task || typeof task !== 'object') return null;
  const raw = task.raw && typeof task.raw === 'object' ? task.raw : {};
  const nestedRaw = raw.raw && typeof raw.raw === 'object' ? raw.raw : {};

  const structuredCandidates = [
    raw.target_mode,
    raw.targetMode,
    task.target_mode,
    task.targetMode,
    raw.subscription_mode,
    raw.subscriptionMode,
    task.subscription_mode,
    task.subscriptionMode,
    raw.buyer_source_mode,
    raw.buyerSourceMode,
    task.buyer_source_mode,
    task.buyerSourceMode,
    raw.seller_source_mode,
    raw.sellerSourceMode,
    task.seller_source_mode,
    task.sellerSourceMode,
    raw.selected_mode,
    raw.selectedMode,
    task.selected_mode,
    task.selectedMode,
    raw.mode,
    task.mode,
    nestedRaw.target_mode,
    nestedRaw.targetMode,
    nestedRaw.subscription_mode,
    nestedRaw.subscriptionMode,
    nestedRaw.buyer_source_mode,
    nestedRaw.buyerSourceMode,
    nestedRaw.seller_source_mode,
    nestedRaw.sellerSourceMode,
    nestedRaw.selected_mode,
    nestedRaw.selectedMode,
    nestedRaw.mode,
  ];

  for (const candidate of structuredCandidates) {
    const parsed = parseCanonicalSubscriptionMode(candidate, 'structured');
    if (parsed) return parsed;
  }

  const textCandidates = [
    task.details,
    task.description,
    task.credit_reason,
    task.reason,
    task.notes,
    raw.details,
    raw.reason,
    raw.value_impact,
    nestedRaw.details,
    nestedRaw.reason,
    nestedRaw.value_impact,
  ];

  const tokenPattern = /\b(Mode\s*[0-3]|Connect\s+Model|Select\s+Model|Premium\s+Model|mode_[0-3]|version_[0-3]|free_trial)\b/i;
  for (const text of textCandidates) {
    if (typeof text !== 'string' || !text.trim()) continue;
    const bracketed = text.match(/\[([^\]]+)\]/);
    if (bracketed && bracketed[1]) {
      const bracketMatch = bracketed[1].match(tokenPattern);
      if (bracketMatch && bracketMatch[1]) {
        const parsed = parseCanonicalSubscriptionMode(bracketMatch[1], 'justification');
        if (parsed) return parsed;
      }
      const headSegment = bracketed[1].split('•')[0].trim();
      const parsedHead = parseCanonicalSubscriptionMode(headSegment, 'justification');
      if (parsedHead) return parsedHead;
    }
    const inlineMatch = text.match(tokenPattern);
    if (inlineMatch && inlineMatch[1]) {
      const parsed = parseCanonicalSubscriptionMode(inlineMatch[1], 'justification');
      if (parsed) return parsed;
    }
  }

  return null;
}

/**
 * Returns true if the task carries explicit mode/plan metadata or a bracketed/mode hint
 * (used to fail closed when a mode-bearing offline payment cannot be resolved).
 */
function hasExplicitSubscriptionModeHint(task) {
  if (!task || typeof task !== 'object') return false;
  const raw = task.raw && typeof task.raw === 'object' ? task.raw : {};
  const nestedRaw = raw.raw && typeof raw.raw === 'object' ? raw.raw : {};
  if (raw.require_mode_activation === true || nestedRaw.require_mode_activation === true) {
    return true;
  }
  const structuredCandidates = [
    raw.target_mode,
    raw.targetMode,
    task.target_mode,
    task.targetMode,
    raw.subscription_mode,
    raw.subscriptionMode,
    task.subscription_mode,
    task.subscriptionMode,
    raw.buyer_source_mode,
    raw.buyerSourceMode,
    raw.seller_source_mode,
    raw.sellerSourceMode,
    raw.selected_mode,
    raw.selectedMode,
    raw.mode,
    nestedRaw.target_mode,
    nestedRaw.subscription_mode,
    nestedRaw.buyer_source_mode,
    nestedRaw.seller_source_mode,
    nestedRaw.selected_mode,
    nestedRaw.mode,
  ];
  if (structuredCandidates.some((v) => v !== null && v !== undefined && String(v).trim() !== '')) {
    return true;
  }
  const textCandidates = [task.details, task.description, task.credit_reason, task.reason, raw.details, raw.reason];
  return textCandidates.some((t) => typeof t === 'string' && /\[[^\]]+\]|\bMode\s+\w+|\b(?:Connect|Select|Premium)\s+Model\b/i.test(t));
}

/**
 * Formats an INR currency amount in en-IN locale while preserving fractional rupees
 * up to 2 decimal places (e.g. 8848.82 -> "8,848.82", 855.5 -> "855.50", 25000 -> "25,000").
 */
function formatCurrencyAmount(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return '0';
  const rounded = Math.round(numeric * 100) / 100;
  const isWhole = Math.abs(rounded - Math.trunc(rounded)) < 1e-9;
  return rounded.toLocaleString('en-IN', {
    minimumFractionDigits: isWhole ? 0 : 2,
    maximumFractionDigits: 2,
  });
}

function normalizeSourcingMode(mode) {
  if (mode === null || mode === undefined || mode === '') return null;
  const key = String(mode).trim().toLowerCase();
  return RFQ_MODE_MAP[key] || null;
}

/**
 * Returns true when an RFQ sourcing mode permits buyer-side direct "+ Add Vendor"
 * from the RFQ Details page (Mode 1, Mode 2, Mode 3; blocked for Mode 0).
 */
function isDirectVendorAddSupportedRfqMode(mode) {
  const normalized = normalizeSourcingMode(mode);
  return (
    normalized === RFQ_MODES.MODE_1 ||
    normalized === RFQ_MODES.MODE_2 ||
    normalized === RFQ_MODES.MODE_3
  );
}

const SOURCING_MODES = [
  {
    id: RFQ_MODES.MODE_0,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_0],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_0]}: Free Starter Trial Plan (Procucev Network Only)`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_0],
    description:
      'Free Starter Trial mode. RFQs are strictly circulated only to verified Procucev network vendors without consuming free credits.',
    badgeColor: 'border-amber-500/40 text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10',
  },
  {
    id: RFQ_MODES.MODE_1,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_1],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_1]}: Client Roster Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_1],
    description:
      'Private empanelled vendor network. RFQs are strictly circulated only to your pre-verified approved vendor list.',
    badgeColor: 'border-blue-500/40 text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-500/10',
  },
  {
    id: RFQ_MODES.MODE_2,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_2],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_2]}: Hybrid Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_2],
    description:
      'Circulate to your private empanelled list first. If quotes or responses are insufficient, AI expands to Procucev Base Network.',
    badgeColor: 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/10',
  },
  {
    id: RFQ_MODES.MODE_3,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_3],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_3]}: AI Autonomous Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_3],
    description:
      'Autonomous Procucev Network Sourcing with double-blind supplier identity shielding, continuous AI evaluation, and best-fit routing.',
    badgeColor: 'border-purple-500/40 text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-500/10',
  },
];

// Product rule: a free-trial buyer starts with this many RFQ credits for V1, V2 and V3.
// V0 (Free Starter) RFQs never consume a credit.
const BUYER_FREE_TRIAL_RFQ_CREDITS = 5;

const BUYER_SUBSCRIPTION_PLANS = [
  {
    id: 'free_trial',
    name: 'Free Trial Starter (V0)',
    price: '₹0',
    billing: `${BUYER_FREE_TRIAL_RFQ_CREDITS} Free RFQ Credits included for V1/V2/V3 + Unlimited V0`,
    description: `Create unlimited V0 RFQs sent to Procucev verified vendors (0 credits deducted), plus ${BUYER_FREE_TRIAL_RFQ_CREDITS} free RFQ credits for V1, V2, or V3.`,
    features: [
      'V0 Free Starter: Unlimited RFQs to Procucev network vendors (0 credits deducted)',
      `${BUYER_FREE_TRIAL_RFQ_CREDITS} Free RFQ credits to trial V1 (Client Roster), V2 (Hybrid), and V3 (AI Autonomous)`,
      'Autonomous Voice, WhatsApp & SMS multi-channel follow-ups',
      'Interactive Quote Matrix & 1-click PO generation',
      'SHA-256 cryptographic audit transaction seals',
    ],
  },
  {
    id: 'version_1',
    name: 'Version 1 Plan: Client Roster Only',
    get price() {
      const p = process.env.BUYER_V1_12M_PRICE || process.env.BUYER_VERSION_1_12M_PRICE || 4999;
      return `₹${Number(p).toLocaleString('en-IN')}`;
    },
    billing: 'per user / month',
    description: 'Streamline procurement across your private pre-approved vendor roster with automated working-hour follow-ups.',
    features: [
      'Mode 1: Private Preferred Vendor Network Sourcing',
      'Direct sourcing from uploaded Excel/Manual buyer rosters',
      'Working-hour multi-channel follow-ups (SMS 5m, Call +6h, WA +12h)',
      'Strict single-dispatch guarantee per vendor (zero repetition)',
    ],
  },
  {
    id: 'version_2',
    name: 'Version 2 Plan: Hybrid Sourcing',
    get price() {
      const p = process.env.BUYER_V2_12M_PRICE || process.env.BUYER_VERSION_2_12M_PRICE || 7499;
      return `₹${Number(p).toLocaleString('en-IN')}`;
    },
    billing: 'per user / month',
    description: 'Cumulative plan giving full access to BOTH Mode 1 and Mode 2 with hybrid platform network discovery.',
    features: [
      'CUMULATIVE: Full access to Mode 1 AND Mode 2 features',
      'AI Hybrid Sourcing with Procucev verified network matching',
      'Intelligent RFQ Minor Category matching (280+ taxonomy) & proximity filter',
      'Automatic classification of Buyer Upload vs. Network Pool',
    ],
  },
  {
    id: 'version_3',
    name: 'Version 3 Plan: Autonomous AI Enterprise',
    get price() {
      const p = process.env.BUYER_V3_12M_PRICE || process.env.BUYER_VERSION_3_12M_PRICE || 9999;
      return `₹${Number(p).toLocaleString('en-IN')}`;
    },
    billing: 'per user / month',
    description: 'Ultimate all-inclusive tier giving full access to Mode 1, Mode 2, AND Mode 3 with autonomous AI governance.',
    features: [
      'ALL-INCLUSIVE: Full access to Mode 1, Mode 2, AND Mode 3 features',
      'Pre-bid 360° 6-pillar vendor qualification audits',
      'Double-blind supplier identity shielding for unbiased quote benchmarking',
      'Automated SAP S/4HANA & Oracle Cloud ERP synchronization adapters',
    ],
  },
];

// RFQ downloads included in each paid vendor plan per 3-month period, as
// promised by the plan features below. A subscriber's credit balance is this
// quota less rfqDownloadsUsed (see storeService.getVendorRfqCredits).
const VENDOR_PLAN_RFQ_QUOTA = { connect: 50, select: 100 };

const VENDOR_SUBSCRIPTION_PLANS = [
  {
    id: 'premium',
    name: 'Premium Model (Client Uploaded)',
    price: 'Free',
    billing: 'included with Buyer Roster upload',
    description: 'Automatically granted to vendors uploaded by buyers. Access all direct RFQ invitations issued by your clients.',
    features: [
      'See all RFQs from buyers who uploaded your vendor profile',
      'Unlimited technical BOQ downloads for direct invitation RFQs',
      'Email-based quotation tracking and status updates',
      'Direct communication channel with inviting enterprise buyers',
    ],
  },
  {
    id: 'connect',
    name: 'Connect Model (Marketplace Expansion)',
    get price() {
      const p = process.env.SELLER_V1_12M_PRICE || process.env.SELLER_CONNECT_12M_PRICE || process.env.SELLER_CONNECT_PRICE || 7499;
      return `₹${Number(p).toLocaleString('en-IN')}`;
    },
    billing: 'per 12 months',
    description: 'Expand your market reach. Access & download open RFQs across the entire Procucev Network Marketplace.',
    features: [
      'All Premium Client-Uploaded features included',
      'Download up to 50 RFQs within 3 months (90-day period)',
      '🎁 360° AI Self-Evaluation Fee: ₹0 FREE (Waived from ₹5)',
      'Access to full Open Network Marketplace RFQs',
      'Instant email dispatch of technical BOQ spreadsheets & specifications',
    ],
  },
  {
    id: 'select',
    name: 'Select Model (Catalogue & High Volume)',
    get price() {
      const p = process.env.SELLER_V2_12M_PRICE || process.env.SELLER_SELECT_12M_PRICE || process.env.SELLER_SELECT_PRICE || 14999;
      return `₹${Number(p).toLocaleString('en-IN')}`;
    },
    billing: 'per 12 months',
    description: 'Complete tier for high-volume suppliers. Build your Item Catalogue and capture maximum marketplace demand.',
    features: [
      'Download up to 100 RFQs within 3 months',
      'Published Item SKU Catalogue with direct buyer visibility',
      '🎁 360° AI Self-Evaluation Fee: ₹0 FREE (Waived from ₹5)',
      'Priority AI routing in Mode 2 & Mode 3 matching algorithms',
    ],
  },
];

// Label written in place of a rating or score that a vendor has never received.
const VENDOR_RATING_LABELS = Object.freeze({
  UNRATED: 'not rated',
});

const VENDOR_EVALUATION_REQUEST = Object.freeze({
  DEFAULT_STATUS: 'PENDING EVALUATION',
  SUCCESS_MESSAGE: 'Evaluation request sent to vendor. The vendor has been notified to submit their performance evaluation details.',
  // {vendorName} is filled by formatMessage. Returned in place of a new request when a saved evaluation exists.
  EXISTING_EVALUATION_MESSAGE: 'A saved evaluation for {vendorName} already exists, so no new evaluation request was sent. The saved evaluation is shown instead.',
});

// Shown for every write to the admin settings endpoint. The backend stores no
// editable setting, and no backend code reads one, so nothing can be saved.
const SYSTEM_CONFIG_MESSAGES = Object.freeze({
  READ_ONLY: 'System settings cannot be changed from this screen. The backend does not store any editable setting.',
});

// AI support chat. No model grounded in this application's data is connected, so
// every question gets an explicit not_configured result instead of a canned reply.
const SUPPORT_CHAT_STATUS = Object.freeze({
  ANSWERED: 'answered',
  NOT_CONFIGURED: 'not_configured',
});
const SUPPORT_CHAT_MESSAGES = Object.freeze({
  NOT_CONFIGURED: "I don't have any information regarding this. Please contact our support executive at info@procucev.com.",
  PROMPT_REQUIRED: 'prompt is required.',
});

// Labels and outcomes for invitation and chaser messages. A status is written only
// from a real provider result: 'sent' means the provider accepted the message.
const CHASER_CHANNEL_LABELS = Object.freeze({
  email: 'Email invitation',
  whatsapp: 'WhatsApp invitation',
  sms: 'SMS chaser',
  call: 'Voice call',
});
const CHASER_OUTCOME_STATUS = Object.freeze({
  SENT: 'sent',
  FAILED: 'failed',
  THROTTLED: 'throttled',
  NOT_CONFIGURED: 'not_configured',
  SKIPPED: 'skipped',
  RECORDED: 'recorded',
});
const CHASER_OUTREACH_MESSAGES = Object.freeze({
  NO_VENDORS_ASSIGNED: 'No vendors are assigned to this RFQ, so there is nobody to chase. Assign vendors first.',
  NO_CHANNELS_SELECTED: 'No chaser channel was chosen. Choose at least one of call, whatsapp, sms or email, then retry.',
  VOICE_NOT_CONFIGURED: 'No voice calling provider is connected to this backend, so no call was placed.',
  NO_PHONE_ON_RECORD: 'The vendor has no phone number on record, so no message was sent.',
  NO_EMAIL_ON_RECORD: 'The vendor has no email address on record, so no email was sent.',
  UNSUPPORTED_CHANNEL: 'This chaser channel is not supported, so nothing was sent.',
  PROVIDER_NOT_ACCEPTED: 'The messaging provider did not accept the message.',
  THROTTLED: 'The message was held back by a send cooldown, so it was not sent.',
  NOTHING_SENT: 'No message reached a messaging provider. Check the result for each channel.',
  FEED_TITLE_SENT: '{channel} sent to {vendorName}',
  FEED_TITLE_NOT_SENT: '{channel} not sent to {vendorName}',
  FEED_MESSAGE_SENT: 'RFQ {rfqNumber}: the messaging provider accepted the message.',
  FEED_MESSAGE_NOT_SENT: 'RFQ {rfqNumber}: the message did not reach a messaging provider. Status: {status}. {error}',
  AUDIT_BATCH_CHASER: 'Batch chaser for {rfqNumber} ({channels}): {sentCount} sent, {notSentCount} not sent.',
});

// Actor recorded on an audit entry when no signed-in user could be resolved for
// the action. Call sites must not invent a person's mailbox for an unattributed
// action, because that would make a system action read as a deliberate act by a
// named person.
const SYSTEM_ACTOR_EMAIL = 'system@procucev.ai';

// A caller-supplied X-Request-Id is kept only when it matches this pattern. Anything else is
// replaced with a random id, so a crafted header cannot pad or break structured log lines.
const REQUEST_ID_CONFIG = Object.freeze({
  HEADER_PATTERN: /^[A-Za-z0-9._:-]{1,128}$/,
});
// Time budget defaults for a newly raised RFQ. Real values, just not per-RFQ
// choices — kept here rather than inline so the chaser cadence and the UI agree.
const RFQ_DEFAULTS = {
  ALLOCATED_TIME: '24 hrs',
  ELAPSED_TIME: '0 hrs',
};
// One-time closing-deadline extension. The buyer picks whole days between EXTENSION_MIN_DAYS and
// EXTENSION_MAX_DAYS (defined in validationSchemas.js). The extension is stored in hours.
const EXTENSION_HOURS_PER_DAY = 24;
const DEFAULT_EXTENSION_DAYS = 1;
const RFQ_QUOTE_WRITE_RETRIES = 5;
// Pause before retrying a quote write that lost a race with another write to the same RFQ. The pause
// doubles per attempt up to MAX_MS, with jitter, so competing submissions stop colliding on each retry.
const RFQ_QUOTE_WRITE_BACKOFF = Object.freeze({ BASE_MS: 25, MAX_MS: 400 });
const RFQ_STATE_WRITE_RETRIES = 5;
const PERSISTED_RECORD_WRITE_RETRIES = 5;
const AUDIT_CHAIN_WRITE_MAX_ATTEMPTS = 5;
const AUDIT_CHAIN_VERIFY_PAGE_SIZE = 500;
const AUDIT_CHAIN_VERIFY_MAX_ROWS = 20000;
const PORTAL_DAILY_RFQ_SUMMARY_CONFIG = Object.freeze({
  TIMEZONE: 'Asia/Kolkata',
  MIN_RFQ_COUNT_EXCLUSIVE: 5,
  IDEMPOTENCY_PREFIX: 'portal_daily_rfq_summary',
  EXCLUDED_SOURCES: Object.freeze(['email_gateway', 'email', 'inbound_email']),
});

const AUDIT_CHAIN_VERIFY_SNAPSHOT_ATTEMPTS = 3;
const EVENT_OUTBOX_TYPES = Object.freeze({
  AI_FEED: 'ai_feed',
  NOTIFICATION: 'notification',
  NOTIFICATION_BATCH: 'notification_batch',
  ENTERPRISE_INQUIRY_EMAIL: 'enterprise_inquiry_email',
  VENDOR_RATING_REVISION_EMAIL: 'vendor_rating_revision_email',
  VENDOR_ONBOARDING_EMAIL: 'vendor_onboarding_email',
  VENDOR_BULK_IMPORT_INVITATION_EMAIL: 'vendor_bulk_import_invitation_email',
  HISTORICAL_VENDOR_ONBOARDING_EMAIL: 'historical_vendor_onboarding_email',
  WHATSAPP_CREDENTIALS_EMAIL: 'whatsapp_credentials_email',
  PAYMENT_DUES_EMAIL: 'payment_dues_email',
  COMMUNICATION_DELIVERY: 'communication_delivery',
  RFQ_CREATED_EMAIL: 'rfq_created_email',
  RFQ_VENDOR_INVITE_EMAIL: 'rfq_vendor_invite_email',
  // Plans the vendors of a minor-scoped RFQ whose database read failed when the RFQ was created.
  RFQ_VENDOR_PLAN: 'rfq_vendor_plan',
  RFQ_GATEWAY_NOTIFICATION_EMAIL: 'rfq_gateway_notification_email',
  RFQ_QUOTE_RECEIVED_EMAIL: 'rfq_quote_received_email',
  RFQ_VENDOR_QUOTE_ACK_EMAIL: 'rfq_vendor_quote_ack_email',
  BUYER_PROFILE_COMPLETION_REMINDER_EMAIL: 'buyer_profile_completion_reminder_email',
  RFQ_AUTO_CLOSURE_ACK_EMAIL: 'rfq_auto_closure_ack_email',
  RFQ_VENDOR_INQUIRY_ACK_EMAIL: 'rfq_vendor_inquiry_ack_email',
  DAILY_RFQ_REPORT_EMAIL: 'daily_rfq_report_email',
  PORTAL_DAILY_RFQ_SUMMARY_EMAIL: 'portal_daily_rfq_summary_email',
  REGISTRATION_DECISION_EMAIL: 'registration_decision_email',
  VENDOR_CATEGORY_UPDATE_EMAIL: 'vendor_category_update_email',
});

const EVENT_OUTBOX_DEFERRED_STATUS = Object.freeze({
  BUYER_ONBOARDING: 'onboarding',
  VENDOR_PLAN: 'planning',
});
const EVENT_OUTBOX_MAX_ATTEMPTS = 8;
const EVENT_OUTBOX_MAX_BATCH_SIZE = 25;
const EVENT_OUTBOX_LEASE_MS = 5 * 60 * 1000;
const EVENT_OUTBOX_RETRY_BASE_MS = 1000;
const EVENT_OUTBOX_RETRY_MAX_MS = 15 * 60 * 1000;
// When every mail provider is already cooling down (e.g., revoked OAuth token), defer email
// outbox jobs in 15–30 minute steps without burning attempts toward dead-letter.
const EVENT_OUTBOX_MAIL_COOLDOWN_DEFER_MIN_MS = 15 * 60 * 1000;
const EVENT_OUTBOX_MAIL_COOLDOWN_DEFER_MAX_MS = 30 * 60 * 1000;
const EVENT_OUTBOX_ENQUEUE_ATTEMPTS = 3;
const EVENT_OUTBOX_ENQUEUE_RETRY_MS = 50;
const EVENT_OUTBOX_POLL_INTERVAL_MS = 60 * 1000;
const EVENT_OUTBOX_RETENTION_DAYS = 30;
// Expired outbox rows removed per purge statement, so one statement never rewrites an unbounded
// number of rows in a single D1 window.
const EVENT_OUTBOX_PURGE_BATCH_SIZE = 500;
// The purge runs once a day (the 30 0 * * * cron). It repeats full batches up to this many times; a
// larger backlog drains over the next days.
const EVENT_OUTBOX_PURGE_MAX_BATCHES_PER_RUN = 20;
const D1_NOTIFICATION_INSERT_BATCH_SIZE = 14;
const EVENT_OUTBOX_NOTIFICATION_BATCH_SIZE = D1_NOTIFICATION_INSERT_BATCH_SIZE;
const RFQ_AUTO_CLOSE_AFTER_MS = 48 * 60 * 60 * 1000;
const RFQ_SECOND_AUTO_EXTEND_MS = 45 * 60 * 60 * 1000;
const RFQ_FINAL_EXTENSION_GRACE_MS = 3 * 60 * 60 * 1000;
const RFQ_MAX_AUTO_EXTENSIONS = 3;
const RFQ_AUTO_CLOSE_MIN_QUOTES = 3;
const VENDOR_BUYER_VISIBILITY_WINDOW_MS = 50 * 60 * 60 * 1000;
/**
 * RFQ fields removed from every response to a vendor (rfqController.applyVendorBuyerPrivacy). They
 * describe other vendors, other buyers or staff, and the vendor portal never displays them. Before
 * this list every vendor who could open an RFQ received followUpData.vendors (each invited supplier's
 * name, email, phone, GSTIN, PAN, turnover, credits and bid status) and vendorInvitationTargets.
 * assignedVendors and inquiries are reduced to the vendor's own entries instead of removed.
 */
const VENDOR_RFQ_HIDDEN_FIELDS = Object.freeze([
  'followUpData',
  'vendorInvitationTargets',
  'sharedBuyerEmails',
  'sharedBuyerAccountIds',
  'closedByEmail',
  'extendedByEmail',
]);
/** Award and purchase-order fields, kept only for the vendor the RFQ was awarded to. */
const VENDOR_RFQ_AWARD_FIELDS = Object.freeze([
  'awardedVendor',
  'awardedVendorId',
  'awardedAmount',
  'poNumber',
  'poShaSignature',
  'poIssueDate',
]);
const RFQ_AUTO_CLOSE_POLL_INTERVAL_MS = 60 * 1000;
const RFQ_AUTO_CLOSE_REASON = 'Official closure 48 hours after release';
const RFQ_FINAL_AUTO_CLOSE_REASON = 'Official closure after 6 days (144 hours) with no quotes received';
const RFQ_MANUAL_EXTENSION_AUTO_CLOSE_REASON = 'Official closure after extended deadline elapsed with fewer than minimum quotes';
const RFQ_QUOTES_SEALED_REASON = 'Received quotes remain hidden from the buyer for 48 hours after release to preserve bidding integrity.';

function parseRfqTimestampMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : 0;
  const trimmed = String(value).trim();
  if (!trimmed) return 0;
  // Treat bare SQLite/D1 UTC timestamps ("YYYY-MM-DD HH:mm:ss" or "YYYY-MM-DDTHH:mm:ss"
  // with optional fractional seconds and no timezone suffix) explicitly as UTC.
  const bareUtcMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d+)?)(?:\s+UTC)?$/i);
  if (bareUtcMatch) {
    const utcMs = Date.parse(`${bareUtcMatch[1]}T${bareUtcMatch[2]}Z`);
    if (Number.isFinite(utcMs) && utcMs > 0) return utcMs;
  }
  let parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    parsed = Date.parse(trimmed.replace(' ', 'T').replace(/\s+UTC$/i, 'Z'));
  }
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isRfqConcluded(rfq) {
  return Boolean(
    rfq && (
      rfq.status === 'Closed' ||
      rfq.status === 'PO Generated' ||
      rfq.poFinalised ||
      rfq.poNumber ||
      rfq.status === 'Expired'
    )
  );
}

function resolveRfqBiddingWindowEndMs(rfq) {
  if (!rfq) return 0;
  const createdAtMs = parseRfqTimestampMs(rfq.createdAt);
  const closingDeadlineMs = parseRfqTimestampMs(rfq.closingDeadline);
  const defaultEndMs = createdAtMs > 0 ? createdAtMs + RFQ_AUTO_CLOSE_AFTER_MS : 0;
  return Math.max(defaultEndMs, closingDeadlineMs);
}
const RFQ_CLOSURE_MESSAGES = Object.freeze({
  REOPEN_FORBIDDEN: 'After close, this RFQ cannot be opened again.',
  BUYER_CLOSE_REASON: 'Closed by buyer',
  CM_CLOSE_REASON: 'Closed by procurement team',
  VENDOR_NOTIFICATION_TITLE: 'RFQ Closed: {rfqNumber}',
  VENDOR_NOTIFICATION_MESSAGE: 'Requisition {rfqNumber} ({rfqTitle}) has been closed by the buyer. Bidding is now concluded and no further quotations will be accepted.',
  VENDOR_SMS_MESSAGE: 'RFQ {rfqNumber} is closed by the buyer. Bidding is concluded.',
  VENDOR_WHATSAPP_MESSAGE: 'Update on RFQ {rfqNumber} ({rfqTitle}): This RFQ has been closed by the buyer. Bidding is now concluded and no further quotations are needed.',
});
const RFQ_COMPARISON_NOTIFICATION_DELAY_MS = 5 * 60 * 1000;
const RFQ_COMPARISON_RETRY_DELAY_MS = 60 * 1000;
const RFQ_COMPARISON_MAX_ATTEMPTS = 5;
const RFQ_COMPARISON_STALE_CLAIM_MS = 15 * 60 * 1000;
const RFQ_COMPARISON_QUEUE_MAX_LIMIT = 100;
const RFQ_COMPARISON_ERROR_MAX_LENGTH = 2000;
const RFQ_COMPARISON_MEMORY_DEDUPE_LIMIT = 1000;
const RFQ_CHASER_MAX_ATTEMPTS = 5;
const RFQ_CHASER_RETRY_BASE_MS = 30 * 1000;
const RFQ_CHASER_RETRY_MAX_MS = 15 * 60 * 1000;
const RFQ_CHASER_ERROR_MAX_LENGTH = 2000;
const RFQ_CHASER_BATCH_UPDATE_SIZE = 80;
// Database row in the admin infrastructure list. It is the only row: it starts as
// CHECKING and is replaced by the live result of pool.checkDatabaseHealth() (see
// storeService.refreshInfrastructureHealth). No other service is listed.
const DATABASE_HEALTH_SERVICE_LABEL = 'Cloudflare D1 Database';
const INFRASTRUCTURE_HEALTH = Object.freeze({
  EMPTY_VALUE: '—',
  STATUS: Object.freeze({
    CHECKING: 'CHECKING',
    ONLINE: 'ONLINE',
    UNREACHABLE: 'UNREACHABLE',
    NOT_CONFIGURED: 'NOT_CONFIGURED',
  }),
  MESSAGES: Object.freeze({
    AWAITING_PROBE: 'Awaiting the first connection health probe.',
    CONNECTION_FAILED: 'Database connection failed.',
  }),
});

const DOSSIER_MESSAGES = Object.freeze({
  BUYER_NOT_FOUND: 'Buyer account {id} not found.',
  SELLER_NOT_FOUND: 'Seller {id} not found.',
  UNAUTHORIZED_BUYER_ACCESS: 'You do not have permission to access this buyer profile.',
  UNAUTHORIZED_SELLER_ACCESS: 'You do not have permission to access this supplier dossier.',
  UPLOADED_VENDORS_LOAD_FAILED: 'Failed to retrieve buyer uploaded vendors.',
  BUYER_UPLOADS_LOAD_FAILED: 'Failed to retrieve associated buyers for seller.',
  ACTIVE_RFQS_LOAD_FAILED: 'Failed to retrieve active RFQs for seller.',
});
const DATABASE_QUERY_LOGGING = Object.freeze({
  SLOW_QUERY_THRESHOLD_MS_DEFAULT: 200,
  D1_SUCCESS_SAMPLE_RATE_DEFAULT: 0.01,
  D1_HIGH_READ_ROWS_THRESHOLD_DEFAULT: 1000,
  // Failed and slow query log lines carry a preview of the SQL template, cut to this length.
  SQL_PREVIEW_MAX_CHARS: 300,
});
const DATABASE_QUERY_CACHE = Object.freeze({
  VENDOR_PAGE_COUNT_TTL_MS: 30 * 1000,
  // Per-isolate cache lifetimes of the list reads that the store hydration batch also primes.
  VENDOR_PAGE_TTL_MS: 120 * 1000,
  EVALUATIONS_TTL_MS: 60 * 1000,
  CATALOGUE_TTL_MS: 60 * 1000,
  PAYMENT_LINKS_TTL_MS: 60 * 1000,
  BUYER_ACCOUNTS_TTL_MS: 60 * 1000,
  AI_FEED_TTL_MS: 30 * 1000,
  NOTIFICATIONS_TTL_MS: 15 * 1000,
  BUYER_DASHBOARD_SUMMARY_TTL_MS: 30 * 1000,
  BUYER_DASHBOARD_OVERVIEW_TTL_MS: 30 * 1000,
});
// Whole-table vendor aggregates (supplier KPI cards, the vendor growth chart, a category's directory
// total) come from a snapshot that the daily cron writes, plus the vendors created since its cutoff
// date. See db/vendorStatSnapshotQueries.js.
const VENDOR_STAT_SNAPSHOT_CONFIG = Object.freeze({
  TOTALS_KEY: 'vendor_totals_v1',
  PUBLIC_CATEGORY_KEY: 'vendor_public_category_counts_v1',
  // Suffix for in-progress chunked refresh checkpoints stored in vendor_stat_snapshots.
  PROGRESS_KEY_SUFFIX: ':progress',
  // A snapshot is used while its cutoff date is no more than this many days old (UTC). An older or
  // missing snapshot sends requests back to the full live count until the cron writes a new one.
  MAX_AGE_DAYS: 1,
  // Per-isolate cache of a snapshot row.
  READ_CACHE_TTL_MS: 60 * 1000,
  // After a "no such table" error (migration 0052 not applied yet, as on stage, whose deploy does not
  // run D1 migrations) an isolate counts live for this long instead of failing a query per request.
  MISSING_TABLE_RECHECK_MS: 10 * 60 * 1000,
  // Rowid range aggregated per statement. Scanning all ~634k vendors in one statement read 3.17M
  // rows over ~7.5s on test D1 and tripped D1's 10-second resource overload limit before the
  // snapshot row could even be written. Small rowid chunks with pauses stay well inside D1's
  // 10-second window and checkpoint progress across cron runs.
  REFRESH_CHUNK_ROWS: 10000,
  REFRESH_PAUSE_MS: 1000,
  REFRESH_CHECKPOINT_EVERY_CHUNKS: 5,
  // 10-minute missing-snapshot recovery budget: progresses ~200k rows per run (~22s wall time)
  // while leaving D1 headroom for user traffic and vendor_search_text backfill.
  REFRESH_MAX_CHUNKS_PER_RUN: 20,
  REFRESH_RUN_BUDGET_MS: 30 * 1000,
  // Daily 00:30 UTC cron budget: enough chunks to refresh ~1.2M vendors in one paced run (~2 min).
  REFRESH_DAILY_MAX_CHUNKS_PER_RUN: 120,
  REFRESH_DAILY_RUN_BUDGET_MS: 3 * 60 * 1000,
});
// The D1 vendor directory search reads vendor_search_text (migration 0055), a narrow copy of the
// searched vendor fields that triggers on vendors keep current, instead of every vendor's raw JSON.
// The 10-minute cron copies the vendors that existed before the migration in rowid batches, and the
// search uses the table only once that copy is complete. See db/vendorSearchTextQueries.js.
const VENDOR_SEARCH_TEXT_CONFIG = Object.freeze({
  // Vendor rowids copied per statement. A batch parses about ten JSON fields per vendor and writes
  // two rows per vendor (the row and its vendor_id index entry).
  BACKFILL_BATCH_ROWS: 1000,
  // One cron run stops after this many batches, or once it has run for RUN_BUDGET_MS.
  BACKFILL_MAX_BATCHES_PER_RUN: 60,
  BACKFILL_RUN_BUDGET_MS: 60 * 1000,
  // Wait between batches, so user queries run in between.
  BACKFILL_PAUSE_MS: 500,
  // How long an isolate keeps a "copy not complete" answer before reading the state row again.
  // A complete copy is remembered for the life of the isolate.
  READY_RECHECK_MS: 5 * 60 * 1000,
});
// How many rows of each collection a Worker isolate loads into its in-memory store on first use.
// VENDORS matches the bootstrap payload cap (MAX_BOOTSTRAP_VENDORS in storeService.getBootstrapData):
// this.vendors is one in-memory cache shared by both paths.
const STORE_HYDRATION_READ_LIMITS = Object.freeze({
  VENDORS: 500,
  RFQS: 100,
  EVALUATIONS: 100,
  CATALOGUE: 100,
  BUYER_ACCOUNTS: 500,
  AI_FEED: 100,
  AUDIT_LOGS: 100,
  NOTIFICATIONS: 100,
  PAYMENT_LINKS: 100,
});
// Public-vendor lookups by major category read the indexed major_category column. The limits
// bound how many vendor rows one lookup returns and how many category signals it accepts.
const PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG = Object.freeze({
  DEFAULT_LIMIT: 100,
  MAX_LIMIT: 500,
  MAX_SIGNALS: 45,
});
const PINCODE_LOOKUP_CONFIG = Object.freeze({
  MIN_PREFIX_LENGTH: 3,
  MAX_PINCODE_DIGITS: 6,
  MAX_UNION_PARAMS_D1: 85,
});
/**
 * Unnecessary / deprecated tables automatically purged during migrations and deployments.
 */
const DEPRECATED_DATABASE_TABLES = Object.freeze([
  'vendors_search_fts',
  'system_error_logs',
  'ai_classification_logs',
]);
const ADMIN_SESSION_AUDIT_ACTIONS = Object.freeze({
  LOGIN: 'Admin authenticated to Enterprise Control Plane [{method}]',
  LOGOUT: 'Admin signed out of Enterprise Control Plane [{reason}]',
});
const AUDIT_IMMUTABILITY_CONFIG = Object.freeze({
  DELETE_FORBIDDEN_MESSAGE: 'Audit logs are immutable and cannot be deleted',
  DELETE_FORBIDDEN_CODE: 'AUDIT_LOG_IMMUTABLE',
});
const GRAPHQL_CONFIG = Object.freeze({
  MAX_BATCH_OPERATIONS: 5,
  MAX_QUERY_LENGTH: 20000,
  MAX_QUERY_FIELDS: 100,
  MAX_QUERY_DEPTH: 10,
  MAX_REQUEST_BODY_BYTES: '1mb',
  ERROR_BATCH_EMPTY: 'Batched query array must not be empty.',
  ERROR_BATCH_LIMIT: 'A GraphQL batch can contain at most 5 operations.',
  ERROR_QUERY_LIMIT: 'GraphQL request exceeds the configured query complexity limit.',
  ERROR_INVALID_VARIABLES: 'GraphQL variables must be a valid JSON object.',
});
// Cloudflare D1 rejects work once a database exceeds its resource budget for a 10 second
// window ("D1 DB is overloaded"). The app treats that as a short overload: it pauses new
// store loads and tells clients to retry after RETRY_AFTER_SECONDS.
const D1_OVERLOAD_CONFIG = Object.freeze({
  RETRY_AFTER_SECONDS: 15,
  MESSAGE: 'The database is busy handling other requests. Please retry in a few seconds.',
});
// Transient D1 failures other than an overload are retried with a short, jittered backoff.
// An overload is never retried: a retry spends the same per-window budget that caused it.
const D1_RETRY_CONFIG = Object.freeze({
  MAX_ATTEMPTS: 3,
  BACKOFF_BASE_MS: 250,
  BACKOFF_JITTER_MS: 100,
  READ_RETRY_BACKOFF_MS: Object.freeze([80, 180, 350]),
  READ_RETRY_JITTER_MS: 40,
});
// D1 Sessions API, used only when the env var is 'true' (see d1Bridge.getRequestD1Session).
// Each request's first query goes to the primary, so a request starts from the latest data;
// its later queries can be answered by a read replica near the Worker.
const D1_SESSION_CONFIG = Object.freeze({
  ENABLED_ENV_VAR: 'D1_READ_REPLICATION_ENABLED',
  ENABLED_VALUE: 'true',
  FIRST_QUERY_CONSTRAINT: 'first-primary',
});
const STORE_HYDRATION_CONFIG = Object.freeze({
  // Frontend log ingestion never reads the store, so it must not wait for a load.
  LOG_INGESTION_PATHS: Object.freeze(['/api/logs', '/api/logs/client-error']),
  // After a failed load, store-backed requests fail fast for this long instead of starting another load.
  FAILURE_BACKOFF_MS: 5000,
  FAILURE_RETRY_AFTER_SECONDS: 5,
  // Explicit allowlist of route prefixes that still have any legacy storeService-backed handlers.
  // Any unknown /api/* path (such as /api/.env or scanner 404 probes) falls outside this list and
  // skips the 8-table cold-isolate hydrateFromDB() batch before Express returns 404.
  HYDRATED_PREFIXES: Object.freeze([
    '/graphql',
    '/api/graphql',
    '/api/rfqs',
    '/api/vendors',
    '/api/buyer-accounts',
    '/api/bootstrap',
    '/api/evaluations',
    '/api/audit',
    '/api/ai-feed',
    '/api/system-config',
    '/api/support-chat',
    '/api/catalogue',
    '/api/reports',
  ]),
  SKIP_PATHS: Object.freeze([
    '/',
    '/health',
    '/api/admin/accounts',
    '/api/action-center/communications',
    '/api/approvals',
    '/api/auth',
    '/api/bot',
    '/api/buyer-accounts/active',
    '/api/buyer-accounts/analytics',
    '/api/buyer-accounts/kpi-stats',
    '/api/buyer-accounts/subscription-pricing',
    '/api/buyer-profile',
    '/api/category-manager/category-summary',
    '/api/category-manager/dashboard',
    '/api/crypto',
    '/api/db',
    '/api/document-vault',
    '/api/enterprise-inquiries',
    '/api/internal-tasks',
    '/api/login-logs',
    '/api/notifications',
    '/api/payment-dues',
    '/api/pincode',
    '/api/rfqs/buyer-dashboard-overview',
    '/api/rfqs/call-webhook',
    '/api/rfqs/summary',
    '/api/scorecard',
    '/api/subscriptions',
    '/api/tickets',
    '/api/transactional-emails',
    '/api/user-preferences',
    '/api/vendor-ingestion',
    '/api/vendors/buyer-dashboard-summary',
    '/api/vendors/heartbeat',
    '/api/vendors/kpi-stats',
    '/api/vendors/presence',
    '/api/vendors/public',
    '/api/vendors/rfq-credits',
    '/api/vendors/subscription-pricing',
    '/api/vendors/upload-history',
    '/api/zoho',
  ]),
  DIRECT_GET_PATH_PATTERNS: Object.freeze([
    /^\/api\/bootstrap$/,
    /^\/api\/buyer-accounts$/,
    /^\/api\/rfqs$/,
    /^\/api\/rfqs\/all$/,
    /^\/api\/rfqs\/(?!summary$|email-gateway$|attachments$)[^/]+$/,
    /^\/api\/rfqs\/[^/]+\/vendor-candidates$/,
    /^\/api\/vendors\/[^/]+$/,
    /^\/api\/vendors\/[^/]+\/rfq-credits$/,
    /^\/api\/vendors\/[^/]+\/payment-links$/,
    /^\/api\/vendors\/[^/]+\/payment-links\/[^/]+\/invoice$/,
    /^\/api\/vendors\/bulk-import\/[^/]+$/,
    /^\/api\/buyer-accounts\/[^/]+\/credit-history$/,
    /^\/api\/buyer-accounts\/[^/]+\/communications$/,
    /^\/api\/buyer-accounts\/[^/]+\/payment-history$/,
    /^\/api\/buyer-accounts\/[^/]+\/uploaded-vendors$/,
    /^\/api\/buyer-accounts\/[^/]+\/documents$/,
    /^\/api\/buyer-accounts\/[^/]+\/payment-links$/,
    /^\/api\/buyer-accounts\/[^/]+\/payment-links\/[^/]+\/invoice$/,
    /^\/api\/evaluations\/requests$/,
    /^\/api\/vendors\/[^/]+\/credit-history$/,
    /^\/api\/vendors\/[^/]+\/communications$/,
    /^\/api\/vendors\/[^/]+\/payment-history$/,
    /^\/api\/vendors\/[^/]+\/buyer-uploads$/,
    /^\/api\/vendors\/[^/]+\/active-rfqs$/,
    /^\/api\/vendors\/[^/]+\/documents$/,
  ]),
  UNAVAILABLE_MESSAGE: 'The application data store is temporarily unavailable. Please retry shortly.',
});
const CHANNEL_DISPATCH_CONCURRENCY = 4;
const QUALIFICATION_PILLARS = [
  { id: 'M1', name: 'Commercial Terms', weight: 25, color: '#3b82f6' },
  { id: 'M2', name: 'Technical Capabilities', weight: 15, color: '#06b6d4' },
  { id: 'M3', name: 'Quality & Warranty', weight: 20, color: '#10b981' },
  { id: 'M4', name: 'Operational Delivery', weight: 20, color: '#8b5cf6' },
  { id: 'M5', name: 'Financial Stability', weight: 10, color: '#f59e0b' },
  { id: 'M6', name: 'Governance & ESG', weight: 10, color: '#f43f5e' },
];

const AES_CONFIG = {
  ALGORITHM: 'aes-256-gcm',
  KEY_LENGTH_BYTES: 32,
  IV_LENGTH_BYTES: 12,
  AUTH_TAG_LENGTH_BYTES: 16,
  SALT_LENGTH_BYTES: 16,
  PBKDF2_ITERATIONS: 100000,
  PBKDF2_DIGEST: 'sha256',
  VERSION: 'v1',
  DEFAULT_ENCODING: 'hex',
  SERIALIZATION_PREFIX: 'enc:v1:aes-256-gcm:',
};

const AUTH_MESSAGES = {
  EMAIL_REQUIRED: 'Email is required.',
  EMAIL_PASSWORD_REQUIRED: 'Email and password are required.',
  EMAIL_MOBILE_PASSWORD_REQUIRED:
    'Email, registered mobile number and password are all required to sign in.',
  INVALID_CREDENTIALS: 'Invalid email or password.',
  // Password sign-in resolves the account by email + mobile together, so the
  // failure message names all three fields without revealing which one missed.
  INVALID_LOGIN_CREDENTIALS: 'Invalid password for this account. Check your password and try again.',
  // Java equivalent: "Invalid phone number and username" from POST /authenticate.
  INVALID_USERNAME_OR_MOBILE:
    'No active account matches this email address and mobile number together. Check both values, or register if you do not have an account yet.',
  MOBILE_REQUIRED: 'A 10-digit Indian mobile number is required.',
  PASSWORD_OR_CODE_REQUIRED: 'Password or OTP code is required.',
  AUTH_FAILED_FALLBACK: 'Authentication failed',
  OTP_EMAIL_REQUIRED: 'Email is required to dispatch OTP.',
  OTP_REQUEST_EMAIL_REQUIRED: 'Email is required to request OTP.',
  ACCOUNT_VERIFICATION_REQUIRED:
    'Please verify your account first before logging in with Email OTP. Check your email for the temporary password sent with mobile 9999999999, sign in via the Password tab, and update and verify your mobile number and email in your profile.',
  ACCOUNT_NOT_FOUND: 'No account found for this email. Please register first.',
  OTP_CODE_REQUIRED: 'Email and verification code are required.',
  INVALID_OTP: 'Invalid or expired OTP code.',
  INVALID_OTP_FALLBACK: 'Invalid OTP code.',
  REGISTRATION_EMAIL_REQUIRED: 'Email is required for registration.',
  ACCOUNT_EXISTS_LOGIN: 'Account already exists. Logged in successfully.',
  REGISTRATION_SUCCESS: 'Registration successful.',
  NO_SESSION_TOKEN: 'No active session token provided.',
  INVALID_SESSION_FALLBACK: 'Invalid session',
  SESSION_TOKEN_MISSING: 'Token missing or invalid',
  MALFORMED_TOKEN: 'Malformed token structure',
  INVALID_TOKEN_SIGNATURE: 'Invalid token signature',
  SESSION_LOGGED_OUT: 'Session has been logged out.',
  SESSION_EXPIRED: 'Session token has expired',
  TOKEN_DECODE_FAILED: 'Failed to decode token payload',
  LOGOUT_SUCCESS: 'Logged out successfully.',
  // Self-service password change. The current password is re-verified against
  // the stored row on every attempt, because the session token proves who the
  // caller is but not that they still know the credential.
  CHANGE_PASSWORD_FIELDS_REQUIRED:
    'A new password and verification code (or current password) are required to change your password.',
  CHANGE_PASSWORD_VERIFICATION_REQUIRED:
    'A valid verification code or reset token is required to change your password.',
  CHANGE_PASSWORD_VERIFICATION_INVALID:
    'Invalid or expired verification code. Please request a new code and try again.',
  CHANGE_PASSWORD_CURRENT_INCORRECT:
    'Your current password is not correct, so the password was not changed. Re-enter it and try again.',
  CHANGE_PASSWORD_TOO_SHORT: 'Choose a new password of at least 8 characters.',
  CHANGE_PASSWORD_UNCHANGED:
    'The new password is the same as your current one. Choose a different password.',
  CHANGE_PASSWORD_ACCOUNT_MISSING:
    'Your account record could not be read, so the password was not changed. Sign in again and retry.',
  CHANGE_PASSWORD_WRITE_FAILED:
    'The new password could not be saved, so your existing password is still in effect. Try again in a moment.',
  CHANGE_PASSWORD_SUCCESS: 'Your password has been changed. Use it the next time you sign in.',
  LOGOUT_REVOCATION_FAILED:
    'Your session could not be ended because the database is unreachable. Try again; if it persists, close the browser to discard the session locally.',
  IDENTITY_DB_UNAVAILABLE:
    'The database is unreachable, so credentials cannot be verified right now. Please retry shortly.',
  IDENTITY_DB_NOT_CONFIGURED:
    'No database is configured. Ensure Cloudflare D1 database storage is configured so logins can be verified against real account records.',
  // Revocation is checked against the database, so an unreachable database means
  // the session cannot be confirmed as still valid. It fails closed and says so,
  // rather than reporting the credentials as invalid.
  SESSION_CHECK_UNAVAILABLE:
    'Your session could not be confirmed because the database is unreachable. Try again in a moment; if it persists, sign in again.',
  OTP_STORAGE_FAILED:
    'The verification code could not be saved, so it has not been sent. Try requesting a new code in a moment.',
  AUTH_STORAGE_UNAVAILABLE:
    'Authentication is temporarily unavailable because the database could not be reached. Please retry shortly.',
  // Delivery is confirmed before "sent" is reported, so a failed send is told to
  // the visitor instead of leaving them waiting for a code that never arrives.
  OTP_DELIVERY_FAILED:
    'We could not deliver your verification code by email or SMS right now. Please try again in a few minutes.',
  OTP_EMAIL_DELIVERY_FAILED:
    'We could not send the verification email right now, so registration cannot be verified. Please try again in a few minutes.',
  PROCUCEV_SIGNIN_EMAIL_OTP_DELIVERY_FAILED:
    'We could not send the verification email to your @procucev.com address right now, so sign-in verification could not be completed. Please wait a few minutes and try again, or ask your administrator to check the SMTP settings.',
  OTP_SMS_DELIVERY_FAILED:
    'We could not send the verification SMS right now, so registration cannot be verified. Please try again in a few minutes.',
  ACCOUNT_INACTIVE:
    'This account is marked inactive. Ask an administrator to re-activate it before signing in.',
  ACCOUNT_PENDING_APPROVAL:
    'This self-registered account is still awaiting administrator approval, so sign-in is blocked. You will be able to log in once it is approved.',
  ACCOUNT_ALREADY_EXISTS:
    'An account already exists for this email address and mobile number. Use the Sign In tab instead of creating a new account.',
  VENDOR_DIRECTORY_ACCESS_KEY_NOT_CONFIGURED:
    'Vendor Directory sign-in is unavailable because the directory access key is not configured on this server. Ask an administrator to set it, then try again.',
  VENDOR_DIRECTORY_ACCESS_KEY_INVALID:
    'Invalid directory access key. Please enter the valid passkey provided by Procucev.',
  VENDOR_DIRECTORY_CM_ONLY:
    'Access to the Vendor Directory is restricted to authorized @procucev.com corporate accounts.',
  VENDOR_DIRECTORY_PROCUCEV_EMAIL_REQUIRED:
    'Only official @procucev.com email addresses are eligible for Vendor Directory access.',
  VENDOR_DIRECTORY_OTP_SENT:
    'Verification code sent to your official Procucev email address.',
  VENDOR_DIRECTORY_OTP_EXPIRED:
    'Verification code has expired. Please request a new code.',
  VENDOR_DIRECTORY_OTP_MAX_ATTEMPTS:
    'Maximum verification attempts exceeded. Please request a new code.',
  VENDOR_DIRECTORY_OTP_INVALID:
    'Invalid verification code. Please check and try again.',
  VENDOR_DIRECTORY_SESSION_STORAGE_UNAVAILABLE:
    'Vendor Directory sign-in is temporarily unavailable because the database could not be reached. Please retry in a few minutes.',
  VENDOR_DIRECTORY_INACTIVITY_TIMEOUT:
    'Your directory session ended due to 5 minutes of inactivity. Please sign in again.',
  PROCUCEV_EMAIL_OTP_REQUIRED:
    'Email OTP verification is mandatory for @procucev.com accounts. Please enter the 6-digit verification code sent to your @procucev.com email.',
  PROCUCEV_EMAIL_VERIFICATION_REQUIRED:
    'Your @procucev.com account must complete email OTP verification before signing in. Please verify using Email OTP.',
};

const DOCUMENT_VAULT_MESSAGES = Object.freeze({
  STORAGE_UNAVAILABLE:
    'Document storage is temporarily unavailable. Your change was not saved. Please retry shortly.',
});

const PERSISTENCE_MESSAGES = Object.freeze({
  DATABASE_UNAVAILABLE:
    'Database storage is temporarily unavailable. No operation completed. Please retry shortly.',
  PAYMENT_LINK_TRACKING_FAILED:
    'Zoho created the payment link, but its tracking record could not be saved. Do not create another link; contact support before retrying.',
  PAYMENT_STATUS_UPDATE_FAILED:
    'Payment status could not be saved. Please retry webhook delivery.',
  PAYMENT_DUES_DELIVERY_STATUS_FAILED:
    'The email was attempted, but its delivery status could not be saved. Check communication history before retrying.',
});

const APPROVAL_MESSAGES = Object.freeze({
  DATABASE_UNAVAILABLE: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE,
  ALREADY_DECIDED: 'This approval was already decided. Refresh the list before taking another action.',
  PASSWORD_INVALID: 'The approver password is invalid. Check the selected approver and try again.',
  PASSWORD_CONFIGURATION_UNAVAILABLE: 'Approver password verification is not configured. Contact an administrator.',
  OTP_SENT: 'Verification OTP sent to the approver email.',
  OTP_INVALID: 'Invalid or expired OTP code. Please request a new OTP.',
  OTP_NOT_DELIVERED: 'The verification code could not be emailed to {email} because the mail service is unavailable, so no code was issued. Use the approver password instead, or request a new code in a few minutes.',
  APPROVER_EMAIL_NOT_CONFIGURED: 'No email address is configured for this approver.',
});

const REGISTRATION_MESSAGES = Object.freeze({
  DATABASE_UNAVAILABLE: 'Registration storage is temporarily unavailable. No action was completed. Please retry shortly.',
  ALREADY_PROCESSED: 'This registration has already been processed. Refresh the list before taking another action.',
  NOT_FOUND: 'Registration record not found.',
  ACTION_INVALID: 'Choose accept or reject for this registration.',
});

const REGISTRATION_DECISION_EMAIL_COPY = Object.freeze({
  SUBJECT: '{accountType} account registration {decisionStatus}',
  GREETING: 'Hello {recipientName},',
  APPROVED: 'Your {accountType} account registration has been approved. Sign in using the password you created during registration.',
  REJECTED: 'Your {accountType} account registration could not be approved. Contact support if you need clarification.',
  SIGN_IN: 'Sign in: {signInUrl}',
  SIGN_IN_LINK_LABEL: 'Sign in',
  RECOVERY: 'If you cannot sign in, use the account recovery options on the sign-in page.',
  SUPPORT: 'For assistance, contact {supportEmail}.',
});

// ==============================================================================
// IDENTITY DATABASE (shared Procucev MySQL) - role + master-data mapping
// ==============================================================================

// Maps a `role.role_name` value in the shared MySQL schema onto the four
// application roles the Next.js workspace understands. Unmapped roles are
// rejected at login rather than silently downgraded to `buyer`.
const IDENTITY_ROLE_MAP = {
  clientinitiator: 'buyer',
  'clientinitiator1.1': 'buyer',
  client: 'buyer',
  prapprover: 'buyer',
  prapprover2: 'buyer',
  'prapprover1.1': 'buyer',
  vendor: 'vendor',
  vendorpartner: 'vendor',
  partialvendor: 'vendor',
  registration: 'vendor',
  categorymanager: 'category_manager',
  categorymanager2: 'category_manager',
  categorymanagerbasic: 'category_manager',
  categorymanagerbasic2: 'category_manager',
  vendormanager: 'admin',
  vendormanager2: 'admin',
  vendormanager3: 'admin',
  vendorexecutive: 'admin',
  vendorexecutive2: 'admin',
  superuser: 'admin',
  procucev: 'admin',
};

// Master-data row identifiers that already exist in the shared schema. These are
// looked up by name at runtime; the ids are documented fallbacks only.
const IDENTITY_MASTER_DATA = {
  BUYER_ROLE_NAME: 'ClientInitiator',
  BUYER_ORG_TYPE: 'CLIENT',
  BUYER_STATUS: 'CLIENT_NEW',
  VENDOR_ROLE_NAME: 'Vendor',
  VENDOR_ORG_TYPE: 'VENDOR',
  VENDOR_STATUS: 'VENDOR_NEW',
  CATEGORY_MANAGER_ROLE_NAME: 'CategoryManager',
  CATEGORY_MANAGER_ORG_TYPE: 'INTERNAL',
  CATEGORY_MANAGER_STATUS: 'STAFF_ACTIVE',
  ADMIN_ROLE_NAME: 'SuperUser',
  ADMIN_ORG_TYPE: 'INTERNAL',
  ADMIN_STATUS: 'STAFF_ACTIVE',
  DEFAULT_GMT_PLAN: 'GMT Basic',
  DEFAULT_BFS_PLAN: 'BFS PRO',
  SOURCE_TYPE_WEB: 'W',
  VERIFICATION_VERIFIED: 'EMAIL_VERIFIED',
  VERIFICATION_PENDING: 'PENDING_EMAIL_VERIFICATION',
};

const PLACEHOLDER_MOBILE_NUMBER = '9999999999';

// Indian phone numbers are stored normalised as +91XXXXXXXXXX in the shared
// schema, and the Java login path compares them byte-for-byte.
const IDENTITY_PHONE_CONFIG = {
  DEFAULT_COUNTRY_CODE: '+91',
  NATIONAL_NUMBER_LENGTH: 10,
  // Bare dialling digits, used to detect an already-prefixed 91XXXXXXXXXX value.
  COUNTRY_DIALLING_DIGITS: '91',
};

// ==============================================================================
// RFQ SUMMARY
// ==============================================================================
// Bounds on the generated per-RFQ summary. The item cap keeps a 300-line BOQ
// from producing a prompt large enough to blow the model's context or the
// request timeout; the head of the list is representative enough to summarise.
const RFQ_SUMMARY_CONFIG = {
  MAX_PROMPT_ITEMS: 40,
  MAX_HEADLINE_CHARS: 140,
  MAX_RISK_NOTES: 5,
  // Longest time the model chain may take for one RFQ summary. POST /api/rfqs waits for the summary.
  // Model response time is outside our control, and complex summaries can take a while, so the budget
  // is 10 minutes. The global Gemini budget (GEMINI_TOTAL_BUDGET_MS) still caps this value. When the
  // budget runs out, the deterministic summary is used.
  GEMINI_BUDGET_MS: 10 * 60 * 1000,
};

// ==============================================================================
// ACTIVE BUYER ACCOUNT
// ==============================================================================
// The signed-in buyer's account comes from the shared identity schema. There is
// no seeded fallback: a fabricated account is how the dashboard used to attribute
// one buyer's work to another company entirely.
const BUYER_ACCOUNT_RESOLUTION = {
  SOURCE_IDENTITY_DB: 'identity_database',
  STATUS_ACTIVE: 'ACTIVE_VERIFIED',
  MESSAGES: {
    NO_SESSION: 'Sign in to load your organisation profile.',
    IDENTITY_UNAVAILABLE:
      'The account directory is unavailable, so your organisation profile cannot be loaded. Try again shortly.',
    LOOKUP_FAILED:
      'Your organisation profile could not be read. Try again, and if it persists contact your administrator.',
    USER_NOT_FOUND:
      'No account was found for this session. Sign in again, and if it persists contact your administrator.',
    ORG_NOT_LINKED:
      'Your account is not linked to a buyer organisation yet. Ask your administrator to link it, then sign in again.',
  },
};

// ==============================================================================
// RFQ LINE-ITEM CATEGORY CLASSIFICATION
// ==============================================================================
// Resolves a major ("division") and minor ("category") for every ingested line
// item in strict precedence: an explicit non-generic category wins, then a
// domain keyword match, then unclassified. Confidence and status are recorded so
// the buyer can see why an item landed where it did.
//
// Every major/minor pair below must exist in the `category_division` table,
// otherwise the review grid cannot render the value in its dropdowns.
//
// DEFAULT_MAJOR_CATEGORY / DEFAULT_MINOR_CATEGORY are deliberately gone. They
// held 'General Procurement' / 'General Industrial Goods', neither of which is a
// row in that table — so the "documented default" was a pair no dropdown could
// display and no vendor was mapped to. An unmatched item is now left blank and
// flagged for review instead.
const RFQ_CATEGORY_CLASSIFICATION = {
  // How long the ingestion service caches its taxonomy index. The master changes
  // rarely and an ingest reads it once per request, so a shared cache keeps the
  // flow from re-reading a few hundred rows on every upload.
  TAXONOMY_CACHE_TTL_MS: 10 * 60 * 1000,

  CONFIDENCE: {
    EXPLICIT: 0.95,
    KEYWORD: 0.9,
    // Ceiling for an AI classification, so it always ranks below a keyword match.
    AI_MAX: 0.8,
    // Used when the model returns a valid pair but no usable confidence figure.
    AI_DEFAULT: 0.7,
    // An AI classification below this is kept but flagged for buyer review.
    AI_REVIEW_THRESHOLD: 0.6,
    DEFAULT: 0.5,
  },

  STATUS: {
    EXPLICIT: 'AI_EXTRACTED',
    KEYWORD: 'DOMAIN_KEYWORD_MATCHED',
    AI: 'AI_CLASSIFIED',
    DEFAULT: 'DEFAULT',
  },

  // AI fallback for line items that neither an explicit category nor a domain
  // keyword could classify (e.g. "Lenovo" + "L480"). The model may only pick a
  // pair from the category_division taxonomy; anything else is discarded.
  AI_CLASSIFICATION: {
    // Hard cap on how long one ingest waits for the model before falling back.
    TIMEOUT_MS: 8000,
    // Items sent per model call, and the most calls one ingest makes.
    BATCH_SIZE: 50,
    MAX_BATCHES: 4,
    // Classified item texts remembered per worker, so repeats skip the model.
    CACHE_SIZE: 2000,
  },

  // Values that look like a category but carry no routing information, so they
  // must not short-circuit keyword matching.
  GENERIC_CATEGORY_TOKENS: [
    'multiple',
    'various',
    'mixed',
    'general',
    'not specified',
    'unspecified',
    'unknown',
    'other',
    'others',
    'misc',
    'miscellaneous',
    'n/a',
    'na',
    'none',
    'tbd',
  ],

  // Umbrella labels a document's own "Category" column tends to carry, mapped to
  // the real taxonomy minor they mean. These are NOT taxonomy minors themselves,
  // so without this map resolveStatedCategory() rejects them and the stated
  // category — which the document actually gave — is discarded, forcing every
  // row to fall through to keyword matching (or blank). The minor each alias
  // points to must exist in the category_division master, otherwise the review
  // grid cannot render it. A label with no genuine taxonomy home (e.g. "Medical
  // Equipment") is deliberately absent: it stays blank and is flagged for review
  // rather than being forced into an unrelated category (RULE 10).
  //
  // Keys are compared lowercased and trimmed (see resolveStatedCategoryAlias).
  STATED_CATEGORY_ALIASES: {
    // IT aliases (taxonomy major "IT")
    'it': 'Hardware',
    'it equipment': 'Hardware',
    'it hardware': 'Hardware',
    'computer hardware': 'Hardware',
    'it software': 'Software',
    'computers': 'Computer',
    'laptops': 'Laptop',
    'monitors': 'Hardware',
    'printers': 'Printers',
    'servers': 'Servers',
    'networking': 'Networking Equipment',
    // Electrical goods -> Engineering Spares - Electrical » Lights.
    'electrical equipment': 'Lights',
    'electrical material': 'Lights',
    'electrical goods': 'Lights',
    'lighting equipment': 'Lights',
    // Plumbing -> Civil Works » Plumbing.
    'plumbing material': 'Plumbing',
    'plumbing equipment': 'Plumbing',
    'plumbing goods': 'Plumbing',
    // Piping -> Engineering Spares - Mechanical » Pipes & Pipe Fittings.
    'piping material': 'Pipes & Pipe Fittings',
    // Safety & PPE aliases -> Occuptional Health and Safety
    'helmet': 'Helmets',
    'helmets': 'Helmets',
    'hard hat': 'Helmets',
    'hard hats': 'Helmets',
    'safety helmet': 'Helmets',
    'safety helmets': 'Helmets',
    'hemlet': 'Hemlets',
    'hemlets': 'Hemlets',
    'safety shoe': 'Safety Shoes',
    'safety shoes': 'Safety Shoes',
    'safety boot': 'Safety Shoes',
    'safety boots': 'Safety Shoes',
    'safety goggles': 'Eye Protection',
    'safety glasses': 'Eye Protection',
    'first aid box': 'First Aid Kits',
    'first aid kit': 'First Aid Kits',
    'fire safety': 'Fire Extinguishers',
    'groceries': 'Food & Beverages',
    'grocery': 'Food & Beverages',
    'food': 'Food & Beverages',
    'food & beverage': 'Food & Beverages',
    'food and beverage': 'Food & Beverages',
    'food & beverages': 'Food & Beverages',
    'food and beverages': 'Food & Beverages',
    'disposable gloves': 'Gloves',
    'surgical gloves': 'Gloves',
    'examination gloves': 'Gloves',
    'surgical instruments': 'Surgical Instruments',
    'surgical instrument': 'Surgical Instruments',
    'health equipment': 'Health Equipments',
    'health equipments': 'Health Equipments',
    automation: 'Controllers',
    instrumentation: 'Control & Instrument',
    stationery: 'Stationery',
    'office & stationery': 'Stationery',
    'office and stationery': 'Stationery',
    'office stationery': 'Stationery',
    'office supplies': 'Stationery',
    'paper & stationery': 'Stationery',
    'paper and stationery': 'Stationery',
    'printing & stationery': 'Stationery',
    'printing and stationery': 'Stationery',
  },

  // Aliases for major category abbreviations/legacy names to canonical taxonomy names
  MAJOR_CATEGORY_ALIASES: {
    mechanical: 'Engineering Spares - Mechanical',
    electrical: 'Engineering Spares - Electrical',
    electricals: 'Engineering Spares - Electrical',
    solar: 'CAPEX - Equipment & Machinery',
    'solar equipment': 'CAPEX - Equipment & Machinery',
    civil: 'Civil Works',
    safety: 'Occuptional Health and Safety',
    'occupational health and safety': 'Occuptional Health and Safety',
    packaging: 'Packing Material',
    packing: 'Packing Material',
    stationery: 'Printing & Stationery',
    retail: 'Retail Repair & Maintenance',
    it: 'IT',
    logistics: 'Logistics',
    'pumps & motors': 'Engineering Spares - Mechanical',
    'pumps and motors': 'Engineering Spares - Mechanical',
    electronics: 'Engineering Spares - Electrical',
    electronic: 'Engineering Spares - Electrical',
    piping: 'Engineering Spares - Mechanical',
    pipes: 'Engineering Spares - Mechanical',
    valves: 'Engineering Spares - Mechanical',
    tools: 'Engineering Spares - Mechanical',
    tool: 'Engineering Spares - Mechanical',
    pumps: 'Engineering Spares - Mechanical',
    motors: 'Engineering Spares - Electrical',
    'general procurement': 'Others – New Product',
    'others - new product': 'Others – New Product',
    'others - new service': 'Others – New Service',
  },

  // Keywords that describe raw/component materials rather than product purpose.
  // When classifying by technical specifications alone, these must be ignored so
  // finished goods (e.g. Stethoscopes with stainless steel parts) are not misclassified.
  MATERIAL_ONLY_KEYWORDS: [
    'steel',
    'steels',
    'structural steel',
    'rebar',
    'tmt',
    'lubricant',
    'lubricants',
    'rubber',
    'plastic',
    'copper',
    'brass',
    'aluminium',
    'aluminum',
    'metal',
    'metals',
    'iron',
    'cast iron',
    'sheet metal',
    'electrical',
  ],

  // Longest keyword is evaluated first so "circuit breaker" beats "breaker".
  DOMAIN_KEYWORD_MAP: {
    // Grocery & Food items -> Others – New Product » Food & Beverages
    'sugar packing': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'sugar refined': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'sugar loose': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'madhur sugar': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'toor dal loose': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'toor dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'gram dal loose': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'gram dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'chana dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'moong dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'urad dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'masoor dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'dal loose': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'dal': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'pulses': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'sugar': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'groceries': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'grocery': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'food & beverages': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'food and beverages': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'beverages': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'beverage': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'rice': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'wheat': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'atta': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'maida': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'sooji': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'tea': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'coffee': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'spices': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'salt': { major: 'Others – New Product', minor: 'Food & Beverages' },
    'edible oil': { major: 'Raw Material', minor: 'Edible Oil' },

    // Medical & Healthcare items -> Others – New Product » Health Equipments
    'stethoscope': { major: 'Others – New Product', minor: 'Health Equipments' },
    'pulse oximeter': { major: 'Others – New Product', minor: 'Health Equipments' },
    'oximeter': { major: 'Others – New Product', minor: 'Health Equipments' },
    'thermometer': { major: 'Others – New Product', minor: 'Health Equipments' },
    'sphygmomanometer': { major: 'Others – New Product', minor: 'Health Equipments' },
    'bp monitor': { major: 'Others – New Product', minor: 'Health Equipments' },
    'blood pressure monitor': { major: 'Others – New Product', minor: 'Health Equipments' },
    'glucometer': { major: 'Others – New Product', minor: 'Health Equipments' },
    'nebulizer': { major: 'Others – New Product', minor: 'Health Equipments' },
    'ventilator': { major: 'Others – New Product', minor: 'Health Equipments' },
    'ecg machine': { major: 'Others – New Product', minor: 'Health Equipments' },
    'ecg monitor': { major: 'Others – New Product', minor: 'Health Equipments' },
    'health equipment': { major: 'Others – New Product', minor: 'Health Equipments' },
    'health equipments': { major: 'Others – New Product', minor: 'Health Equipments' },
    'surgical instrument': { major: 'CAPEX - Equipment & Machinery', minor: 'Surgical Instruments' },
    'surgical instruments': { major: 'CAPEX - Equipment & Machinery', minor: 'Surgical Instruments' },
    'ambulance': { major: 'CAPEX - Equipment & Machinery', minor: 'Ambulances' },
    'ambulances': { major: 'CAPEX - Equipment & Machinery', minor: 'Ambulances' },
    'disposable gloves': { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    'surgical gloves': { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    'examination gloves': { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    'latex gloves': { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    'nitrile gloves': { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    'medicine': { major: 'Occuptional Health and Safety', minor: 'Medicines' },
    'medicines': { major: 'Occuptional Health and Safety', minor: 'Medicines' },

    // Existing Engineering & Industrial mappings
    // ── Stationery & Office Supplies ──
    'a4 copier paper': { major: 'Others – New Product', minor: 'Stationery' },
    'copier paper': { major: 'Others – New Product', minor: 'Stationery' },
    'a4 paper': { major: 'Others – New Product', minor: 'Stationery' },
    'paper ream': { major: 'Others – New Product', minor: 'Stationery' },
    'printing paper': { major: 'Others – New Product', minor: 'Stationery' },
    'bond paper': { major: 'Others – New Product', minor: 'Stationery' },
    'whiteboard marker': { major: 'Others – New Product', minor: 'Stationery' },
    'whiteboard markers': { major: 'Others – New Product', minor: 'Stationery' },
    'permanent marker': { major: 'Others – New Product', minor: 'Stationery' },
    'permanent markers': { major: 'Others – New Product', minor: 'Stationery' },
    'lever arch file': { major: 'Others – New Product', minor: 'Stationery' },
    'lever arch files': { major: 'Others – New Product', minor: 'Stationery' },
    'ball pens': { major: 'Others – New Product', minor: 'Stationery' },
    'ball pen': { major: 'Others – New Product', minor: 'Stationery' },
    'ballpoint pen': { major: 'Others – New Product', minor: 'Stationery' },
    'ballpoint pens': { major: 'Others – New Product', minor: 'Stationery' },
    'gel pen': { major: 'Others – New Product', minor: 'Stationery' },
    'gel pens': { major: 'Others – New Product', minor: 'Stationery' },
    'rollerball pen': { major: 'Others – New Product', minor: 'Stationery' },
    'fountain pen': { major: 'Others – New Product', minor: 'Stationery' },
    'box file': { major: 'Others – New Product', minor: 'Stationery' },
    'box files': { major: 'Others – New Product', minor: 'Stationery' },
    'ring binder': { major: 'Others – New Product', minor: 'Stationery' },
    'ring binders': { major: 'Others – New Product', minor: 'Stationery' },
    'file folder': { major: 'Others – New Product', minor: 'Stationery' },
    'file folders': { major: 'Others – New Product', minor: 'Stationery' },
    'marker pen': { major: 'Others – New Product', minor: 'Stationery' },
    'marker pens': { major: 'Others – New Product', minor: 'Stationery' },
    highlighter: { major: 'Others – New Product', minor: 'Stationery' },
    highlighters: { major: 'Others – New Product', minor: 'Stationery' },
    stapler: { major: 'Others – New Product', minor: 'Stationery' },
    staplers: { major: 'Others – New Product', minor: 'Stationery' },
    'staple pins': { major: 'Others – New Product', minor: 'Stationery' },
    'paper clip': { major: 'Others – New Product', minor: 'Stationery' },
    'paper clips': { major: 'Others – New Product', minor: 'Stationery' },
    'sticky notes': { major: 'Others – New Product', minor: 'Stationery' },
    'post-it': { major: 'Others – New Product', minor: 'Stationery' },
    'post it': { major: 'Others – New Product', minor: 'Stationery' },
    notepad: { major: 'Others – New Product', minor: 'Stationery' },
    notepads: { major: 'Others – New Product', minor: 'Stationery' },
    'writing pad': { major: 'Others – New Product', minor: 'Stationery' },
    'writing pads': { major: 'Others – New Product', minor: 'Stationery' },
    'correction pen': { major: 'Others – New Product', minor: 'Stationery' },
    'correction tape': { major: 'Others – New Product', minor: 'Stationery' },
    'punching machine': { major: 'Others – New Product', minor: 'Stationery' },
    'hole punch': { major: 'Others – New Product', minor: 'Stationery' },
    'paper cutter': { major: 'Others – New Product', minor: 'Stationery' },
    eraser: { major: 'Others – New Product', minor: 'Stationery' },
    erasers: { major: 'Others – New Product', minor: 'Stationery' },
    pencil: { major: 'Others – New Product', minor: 'Stationery' },
    pencils: { major: 'Others – New Product', minor: 'Stationery' },
    sharpener: { major: 'Others – New Product', minor: 'Stationery' },
    stationery: { major: 'Others – New Product', minor: 'Stationery' },
    'office stationery': { major: 'Others – New Product', minor: 'Stationery' },
    'office supplies': { major: 'Others – New Product', minor: 'Stationery' },

    // ── IT & Computing ──
    'laserjet printer': { major: 'IT', minor: 'Printers' },
    'inkjet printer': { major: 'IT', minor: 'Printers' },
    'multifunction printer': { major: 'IT', minor: 'Printers' },
    'barcode scanner': { major: 'IT', minor: 'BARCODE SCANNERS' },
    'barcode reader': { major: 'IT', minor: 'BARCODE SCANNERS' },
    'wireless keyboard': { major: 'IT', minor: 'Hardware' },
    'keyboard and mouse': { major: 'IT', minor: 'Hardware' },
    'keyboard & mouse': { major: 'IT', minor: 'Hardware' },
    'external ssd': { major: 'IT', minor: 'Hardware' },
    'external hdd': { major: 'IT', minor: 'Hardware' },
    'hard drive': { major: 'IT', minor: 'Hardware' },
    'hard disk': { major: 'IT', minor: 'Hardware' },
    'solid state drive': { major: 'IT', minor: 'Hardware' },
    'network switch': { major: 'IT', minor: 'Networking Equipment' },
    'networking equipment': { major: 'IT', minor: 'Networking Equipment' },
    'access point': { major: 'IT', minor: 'Networking Equipment' },
    'ethernet cable': { major: 'IT', minor: 'Networking Equipment' },
    'patch cord': { major: 'IT', minor: 'Networking Equipment' },
    'lan cable': { major: 'IT', minor: 'Networking Equipment' },
    'cctv camera': { major: 'IT', minor: 'CCTV' },
    'dome camera': { major: 'IT', minor: 'CCTV' },
    'bullet camera': { major: 'IT', minor: 'CCTV' },
    'ip camera': { major: 'IT', minor: 'CCTV' },
    'toner cartridge': { major: 'IT', minor: 'IT Consumables' },
    'audio visual': { major: 'IT', minor: 'Audio Visual Equipment' },
    'all-in-one pc': { major: 'IT', minor: 'Computer' },
    'desktop pc': { major: 'IT', minor: 'Computer' },
    'desktop computer': { major: 'IT', minor: 'Computer' },
    'rack server': { major: 'IT', minor: 'Servers' },
    'blade server': { major: 'IT', minor: 'Servers' },
    'led monitor': { major: 'IT', minor: 'Hardware' },
    'lcd monitor': { major: 'IT', minor: 'Hardware' },
    'computer monitor': { major: 'IT', minor: 'Hardware' },
    'pc monitor': { major: 'IT', minor: 'Hardware' },
    keyboard: { major: 'IT', minor: 'Hardware' },
    mouse: { major: 'IT', minor: 'Hardware' },
    printer: { major: 'IT', minor: 'Printers' },
    printers: { major: 'IT', minor: 'Printers' },
    laptop: { major: 'IT', minor: 'Laptop' },
    laptops: { major: 'IT', minor: 'Laptop' },
    notebook: { major: 'IT', minor: 'Laptop' },
    desktop: { major: 'IT', minor: 'Computer' },
    computer: { major: 'IT', minor: 'Computer' },
    workstation: { major: 'IT', minor: 'Computer' },
    server: { major: 'IT', minor: 'Servers' },
    servers: { major: 'IT', minor: 'Servers' },
    scanner: { major: 'IT', minor: 'BARCODE SCANNERS' },
    cctv: { major: 'IT', minor: 'CCTV' },
    dvr: { major: 'IT', minor: 'CCTV' },
    nvr: { major: 'IT', minor: 'CCTV' },
    router: { major: 'IT', minor: 'Networking Equipment' },
    firewall: { major: 'IT', minor: 'Networking Equipment' },
    ssd: { major: 'IT', minor: 'Hardware' },
    hdd: { major: 'IT', minor: 'Hardware' },
    nvme: { major: 'IT', minor: 'Hardware' },
    ram: { major: 'IT', minor: 'Hardware' },
    toner: { major: 'IT', minor: 'IT Consumables' },
    cartridge: { major: 'IT', minor: 'IT Consumables' },
    projector: { major: 'IT', minor: 'Audio Visual Equipment' },
    software: { major: 'IT', minor: 'Software' },
    antivirus: { major: 'IT', minor: 'Software' },
    intercom: { major: 'IT', minor: 'Telecom & Security Products' },
    epabx: { major: 'IT', minor: 'Telecom & Security Products' },

    // ── Engineering Spares - Mechanical ──
    'centrifugal pump': { major: 'Engineering Spares - Mechanical', minor: 'Pumps & Accessories' },
    'submersible pump': { major: 'Engineering Spares - Mechanical', minor: 'Pumps & Accessories' },
    'gate valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'ball valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'butterfly valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'check valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'globe valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'solenoid valve': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'hydraulic hose': { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    'pipe fittings': { major: 'Engineering Spares - Mechanical', minor: 'Pipes & Pipe Fittings' },
    'flange': { major: 'Engineering Spares - Mechanical', minor: 'Pipes & Pipe Fittings' },
    'elbow': { major: 'Engineering Spares - Mechanical', minor: 'Pipes & Pipe Fittings' },
    'compressor': { major: 'Engineering Spares - Mechanical', minor: 'Compressors & Accessories' },
    'air compressor': { major: 'Engineering Spares - Mechanical', minor: 'Compressors & Accessories' },
    gearbox: { major: 'Engineering Spares - Mechanical', minor: 'Gearboxes & Spares' },
    bearing: { major: 'Engineering Spares - Mechanical', minor: 'Bearings & Accessories' },
    'ball bearing': { major: 'Engineering Spares - Mechanical', minor: 'Bearings & Accessories' },
    'roller bearing': { major: 'Engineering Spares - Mechanical', minor: 'Bearings & Accessories' },
    fastener: { major: 'Engineering Spares - Mechanical', minor: 'Fasteners' },
    'hex bolt': { major: 'Engineering Spares - Mechanical', minor: 'Fasteners' },
    'anchor bolt': { major: 'Engineering Spares - Mechanical', minor: 'Fasteners' },
    impeller: { major: 'Engineering Spares - Mechanical', minor: 'Pumps & Accessories' },
    pump: { major: 'Engineering Spares - Mechanical', minor: 'Pumps & Accessories' },
    pumps: { major: 'Engineering Spares - Mechanical', minor: 'Pumps & Accessories' },
    valve: { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    valves: { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    hose: { major: 'Engineering Spares - Mechanical', minor: 'Hoses, Valves & Fittings' },
    pipe: { major: 'Engineering Spares - Mechanical', minor: 'Pipes & Pipe Fittings' },
    pipes: { major: 'Engineering Spares - Mechanical', minor: 'Pipes & Pipe Fittings' },
    gasket: { major: 'Engineering Spares - Mechanical', minor: 'O-Rings / Gasket / Seals' },
    'o-ring': { major: 'Engineering Spares - Mechanical', minor: 'O-Rings / Gasket / Seals' },
    'oil seal': { major: 'Engineering Spares - Mechanical', minor: 'O-Rings / Gasket / Seals' },
    filter: { major: 'Engineering Spares - Mechanical', minor: 'Filters' },
    filters: { major: 'Engineering Spares - Mechanical', minor: 'Filters' },
    tool: { major: 'Engineering Spares - Mechanical', minor: 'Tools & Tackles' },
    tools: { major: 'Engineering Spares - Mechanical', minor: 'Tools & Tackles' },
    'welding machine': { major: 'Engineering Spares - Mechanical', minor: 'Welding Equipment & Cutting Machines' },
    'welding electrode': { major: 'Engineering Spares - Mechanical', minor: 'Welding Materials' },
    'pressure gauge': { major: 'Engineering Spares - Mechanical', minor: 'Gauges & Instruments' },
    'pressure gauges': { major: 'Engineering Spares - Mechanical', minor: 'Gauges & Instruments' },
    gauge: { major: 'Engineering Spares - Mechanical', minor: 'Gauges & Instruments' },
    gauges: { major: 'Engineering Spares - Mechanical', minor: 'Gauges & Instruments' },

    // ── Engineering Spares - Electrical ──
    'plc controller': { major: 'Engineering Spares - Electrical', minor: 'Controllers' },
    plc: { major: 'Engineering Spares - Electrical', minor: 'Controllers' },
    controller: { major: 'Engineering Spares - Electrical', minor: 'Controllers' },
    controllers: { major: 'Engineering Spares - Electrical', minor: 'Controllers' },
    'circuit breaker': { major: 'Engineering Spares - Electrical', minor: 'Circuit Breakers' },
    'air circuit breaker': { major: 'Engineering Spares - Electrical', minor: 'Circuit Breakers' },
    'flood light': { major: 'Engineering Spares - Electrical', minor: 'Lights' },
    'street light': { major: 'Engineering Spares - Electrical', minor: 'Lights' },
    'led light': { major: 'Engineering Spares - Electrical', minor: 'Lights' },
    'high bay light': { major: 'Engineering Spares - Electrical', minor: 'Lights' },
    luminaire: { major: 'Engineering Spares - Electrical', minor: 'Lights' },
    switchgear: { major: 'Engineering Spares - Electrical', minor: 'Electrical-Lv Switch Gears' },
    transformer: { major: 'Engineering Spares - Electrical', minor: 'Transformers' },
    mccb: { major: 'Engineering Spares - Electrical', minor: 'Circuit Breakers' },
    mcb: { major: 'Engineering Spares - Electrical', minor: 'Circuit Breakers' },
    rccb: { major: 'Engineering Spares - Electrical', minor: 'Circuit Breakers' },
    panel: { major: 'Engineering Spares - Electrical', minor: 'Panels' },
    panels: { major: 'Engineering Spares - Electrical', minor: 'Panels' },
    cable: { major: 'Engineering Spares - Electrical', minor: 'Cables' },
    cables: { major: 'Engineering Spares - Electrical', minor: 'Cables' },
    wire: { major: 'Engineering Spares - Electrical', minor: 'Wires' },
    wires: { major: 'Engineering Spares - Electrical', minor: 'Wires' },
    sensor: { major: 'Engineering Spares - Electrical', minor: 'Sensors' },
    sensors: { major: 'Engineering Spares - Electrical', minor: 'Sensors' },
    motor: { major: 'Engineering Spares - Electrical', minor: 'Motors' },
    motors: { major: 'Engineering Spares - Electrical', minor: 'Motors' },
    battery: { major: 'Engineering Spares - Electrical', minor: 'Batteries' },
    batteries: { major: 'Engineering Spares - Electrical', minor: 'Batteries' },
    earthing: { major: 'Engineering Spares - Electrical', minor: 'Earthing Items' },
    capacitor: { major: 'Engineering Spares - Electrical', minor: 'Electrical Capacitors' },

    // ── Civil Works ──
    'structural steel': { major: 'Civil Works', minor: 'PEB Structure' },
    'roofing sheet': { major: 'Civil Works', minor: 'Roofing Sheets' },
    'water pipe': { major: 'Civil Works', minor: 'Plumbing' },
    rebar: { major: 'Civil Works', minor: 'TMT BARS' },
    hdpe: { major: 'Civil Works', minor: 'Plumbing' },
    cpvc: { major: 'Civil Works', minor: 'Plumbing' },
    upvc: { major: 'Civil Works', minor: 'Plumbing' },
    plumbing: { major: 'Civil Works', minor: 'Plumbing' },
    peb: { major: 'Civil Works', minor: 'PEB Structure' },
    tmt: { major: 'Civil Works', minor: 'TMT BARS' },
    'tmt bar': { major: 'Civil Works', minor: 'TMT BARS' },
    'tmt bars': { major: 'Civil Works', minor: 'TMT BARS' },
    bricks: { major: 'Civil Works', minor: 'Bricks' },
    brick: { major: 'Civil Works', minor: 'Bricks' },
    paint: { major: 'Civil Works', minor: 'Paints' },
    paints: { major: 'Civil Works', minor: 'Paints' },
    painting: { major: 'Civil Works', minor: 'Painting' },
    'painting service': { major: 'Professional Services', minor: 'Painting Service' },
    'painting services': { major: 'Professional Services', minor: 'Painting Service' },
    waterproofing: { major: 'Civil Works', minor: 'Waterproofing' },
    scaffolding: { major: 'Civil Works', minor: 'Ladders & Scaffolding' },
    flooring: { major: 'Civil Works', minor: 'Flooring Material' },
    tiles: { major: 'Civil Works', minor: 'Flooring Material' },

    // ── Safety & Health ──
    'fire extinguisher': { major: 'Occuptional Health and Safety', minor: 'Fire Extinguishers' },
    'safety jacket': { major: 'Occuptional Health and Safety', minor: 'Safety jackets' },
    'safety shoe': { major: 'Occuptional Health and Safety', minor: 'Safety Shoes' },
    'safety shoes': { major: 'Occuptional Health and Safety', minor: 'Safety Shoes' },
    'safety boots': { major: 'Occuptional Health and Safety', minor: 'Safety Shoes' },
    'safety helmet': { major: 'Occuptional Health and Safety', minor: 'Helmets' },
    'hard hat': { major: 'Occuptional Health and Safety', minor: 'Helmets' },
    helmets: { major: 'Occuptional Health and Safety', minor: 'Helmets' },
    helmet: { major: 'Occuptional Health and Safety', minor: 'Helmets' },
    hemlet: { major: 'Occuptional Health and Safety', minor: 'Hemlets' },
    harness: { major: 'Occuptional Health and Safety', minor: 'Harness' },
    glove: { major: 'Occuptional Health and Safety', minor: 'Gloves' },
    gloves: { major: 'Occuptional Health and Safety', minor: 'Gloves' },

    // ── Packaging & Materials ──
    'corrugated box': { major: 'Packing Material', minor: 'Corrugated Boxes' },
    'corrugated roll': { major: 'Packing Material', minor: 'Corrugated Rolls' },
    'bubble roll': { major: 'Packing Material', minor: 'Bubble Rolls' },
    'bubble wrap': { major: 'Packing Material', minor: 'Bubble Rolls' },
    'shrink film': { major: 'Packing Material', minor: 'Shrink Flims' },
    'stretch film': { major: 'Packing Material', minor: 'Shrink Flims' },
    pallet: { major: 'Packing Material', minor: 'Pallets' },
    pallets: { major: 'Packing Material', minor: 'Pallets' },
    'packaging tape': { major: 'Packing Material', minor: 'Tapes' },

    // ── Raw Materials & Logistics ──
    steel: { major: 'Raw Material', minor: 'Steels' },
    lubricant: { major: 'Raw Material', minor: 'Lubricants' },
    freight: { major: 'Logistics', minor: 'Road transport' },
    transport: { major: 'Logistics', minor: 'Road transport' },

    // ── Services & Others ──
    'storage rack': { major: 'Others – New Product', minor: 'Storage Racks' },
    consulting: { major: 'Others – New Service', minor: 'Consulting' },
    calibration: { major: 'Others – New Service', minor: 'Calibration Services' },
  },
};

const DEFAULT_CATEGORY_TAXONOMY = require('./categoryTaxonomyMaster.json');

// ==============================================================================
// GEMINI AI DOCUMENT EXTRACTION
// ==============================================================================
// Mirrors app.gemini.* in the Java p2pservices app, which is the service that
// currently extracts RFQ line items in production. The API keys are read from the
// environment only and never leave the server. Supports a comma-separated list
// of multiple keys in GEMINI_API_KEY with round-robin sequential rotation per request
// to expand rate limits on free tier accounts.
// Model chains are configurable via environment variables (both Node.js process.env
// and Cloudflare Worker bindings via globalThis.__CF_ENV__) with safe code defaults:
// - UI dashboard ("AI RFQ extract"): GEMINI_UI_MODELS (fallback GEMINI_MODELS) — fastest first.
// - Background email ingestion & vendor quotes: GEMINI_EMAIL_MODELS — best accuracy first.
const GEMINI_TOTAL_BUDGET_MS = Number(process.env.GEMINI_TOTAL_BUDGET_MS || 15 * 60 * 1000);
const GEMINI_MAX_DOCUMENT_BYTES = 25 * 1024 * 1024;
const GEMINI_MAX_DOCUMENT_TEXT_CHARS = 300000;

const DEFAULT_UI_GEMINI_MODELS = Object.freeze([
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
]);

const DEFAULT_EMAIL_GEMINI_MODELS = Object.freeze([
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-3.7-flash',
  'gemini-3.6-flash',
  'gemini-3.5-flash',
  'gemini-3.5-flash-lite',
  'gemini-3.1-flash-lite',
]);

function readGeminiEnv(key) {
  const procVal = typeof process !== 'undefined' && process.env ? process.env[key] : undefined;
  if (procVal !== undefined && String(procVal).trim() !== '') {
    return String(procVal);
  }
  const cfVal = typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ ? globalThis.__CF_ENV__[key] : undefined;
  if (cfVal !== undefined && String(cfVal).trim() !== '') {
    return String(cfVal);
  }
  return '';
}

function parseGeminiModelList(raw) {
  if (!raw) return [];
  const list = Array.isArray(raw) ? raw : String(raw).split(',');
  return Array.from(new Set(list.map((m) => String(m || '').trim()).filter(Boolean)));
}

let geminiModelsOverride = null;
let geminiEmailModelsOverride = null;
let geminiFastModelsOverride = null;

const GEMINI_CONFIG = {
  API_KEYS: (typeof process !== 'undefined' && process.env && process.env.GEMINI_API_KEYS) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_API_KEYS) ||
    '',
  API_KEY: (typeof process !== 'undefined' && process.env && process.env.GEMINI_API_KEY) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_API_KEY) ||
    '',
  BACKUP_KEYS: (typeof process !== 'undefined' && process.env && process.env.GEMINI_BACKUP_KEYS) ||
    (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__.GEMINI_BACKUP_KEYS) ||
    '',
  DISABLE_TIMEOUT: process.env.GEMINI_DISABLE_TIMEOUT === 'true',
  KEY_COOLDOWN_MS: Number(
    process.env.GEMINI_KEY_COOLDOWN_MS !== undefined
      ? process.env.GEMINI_KEY_COOLDOWN_MS
      : (process.env.NODE_ENV === 'test' ? 0 : 60000)
  ),
  BASE_URL: process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta/models',
  // Ordered models for UI dashboard extraction ("AI RFQ extract"): fastest Flash-Lite first.
  // Configurable via GEMINI_UI_MODELS (or legacy GEMINI_MODELS) in .env / Cloudflare Worker vars.
  get MODELS() {
    if (geminiModelsOverride !== null) return geminiModelsOverride;
    const fromEnv = parseGeminiModelList(readGeminiEnv('GEMINI_UI_MODELS') || readGeminiEnv('GEMINI_MODELS'));
    return fromEnv.length > 0 ? fromEnv : [...DEFAULT_UI_GEMINI_MODELS];
  },
  set MODELS(val) {
    geminiModelsOverride = val === null || val === undefined ? null : parseGeminiModelList(val);
  },
  get UI_MODELS() {
    return this.MODELS;
  },
  set UI_MODELS(val) {
    this.MODELS = val;
  },
  // Ordered models for background email RFQ & vendor quote extraction: highest accuracy first.
  // Configurable via GEMINI_EMAIL_MODELS in .env / Cloudflare Worker vars.
  get EMAIL_MODELS() {
    if (geminiEmailModelsOverride !== null) return geminiEmailModelsOverride;
    const fromEnv = parseGeminiModelList(readGeminiEnv('GEMINI_EMAIL_MODELS'));
    return fromEnv.length > 0 ? fromEnv : [...DEFAULT_EMAIL_GEMINI_MODELS];
  },
  set EMAIL_MODELS(val) {
    geminiEmailModelsOverride = val === null || val === undefined ? null : parseGeminiModelList(val);
  },
  // Fast lightweight chain for UI low-output structured tasks (schema-mapping, metadata, classification).
  // Configurable via GEMINI_FAST_MODELS; defaults to the active UI MODELS chain when unset.
  get FAST_MODELS() {
    if (geminiFastModelsOverride !== null) return geminiFastModelsOverride;
    const fromEnv = parseGeminiModelList(readGeminiEnv('GEMINI_FAST_MODELS'));
    return fromEnv.length > 0 ? fromEnv : [...this.MODELS];
  },
  set FAST_MODELS(val) {
    geminiFastModelsOverride = val === null || val === undefined ? null : parseGeminiModelList(val);
  },
  get PRIMARY_MODEL() {
    return this.MODELS[0] || DEFAULT_UI_GEMINI_MODELS[0];
  },
  set PRIMARY_MODEL(val) {
    if (val) {
      this.MODELS = Array.from(new Set([val, ...this.MODELS]));
    }
  },
  get FALLBACK_MODELS() {
    return this.MODELS.slice(1);
  },
  set FALLBACK_MODELS(arr) {
    const list = Array.isArray(arr) ? arr : (typeof arr === 'string' ? arr.split(',').map((m) => m.trim()) : []);
    this.MODELS = Array.from(new Set([this.PRIMARY_MODEL, ...list].filter(Boolean)));
  },
  // Per-model timeout prevents a stalled upstream socket from hanging a synchronous
  // upload while giving large 200-500 item PDFs ample time to stream output tokens.
  REQUEST_TIMEOUT_MS: Number(process.env.GEMINI_REQUEST_TIMEOUT_MS || 0),
  PER_MODEL_TIMEOUT_MS: Number(
    process.env.GEMINI_PER_MODEL_TIMEOUT_MS !== undefined
      ? process.env.GEMINI_PER_MODEL_TIMEOUT_MS
      : 90000
  ),
  EMAIL_PER_MODEL_TIMEOUT_MS: Number(
    process.env.GEMINI_EMAIL_PER_MODEL_TIMEOUT_MS !== undefined
      ? process.env.GEMINI_EMAIL_PER_MODEL_TIMEOUT_MS
      : 180000
  ),
  FAST_TASK_TIMEOUT_MS: Number(process.env.GEMINI_FAST_TASK_TIMEOUT_MS || 15000),
  TOTAL_BUDGET_MS: GEMINI_TOTAL_BUDGET_MS,
  EXTRACTION_BUDGET_MS: Number(process.env.GEMINI_EXTRACTION_BUDGET_MS || 180000),
  EMAIL_EXTRACTION_BUDGET_MS: Number(process.env.GEMINI_EMAIL_EXTRACTION_BUDGET_MS || GEMINI_TOTAL_BUDGET_MS),
  // Explicit thinkingLevel for Gemini 3.x / 4.x models:
  // - UI Flash-Lite uses MINIMAL; UI full Flash/Gemini 4 uses LOW (fastest interactive response).
  // - Background email RFQ & quote extraction uses HIGH (highest reasoning accuracy).
  THINKING_LEVEL: readGeminiEnv('GEMINI_THINKING_LEVEL') || 'MINIMAL',
  FLASH_THINKING_LEVEL: readGeminiEnv('GEMINI_FLASH_THINKING_LEVEL') || 'LOW',
  EMAIL_THINKING_LEVEL: readGeminiEnv('GEMINI_EMAIL_THINKING_LEVEL') || 'HIGH',
  MIN_ATTEMPT_MS: 0,
  MAX_DOCUMENT_BYTES: GEMINI_MAX_DOCUMENT_BYTES,
  MAX_DOCUMENT_TEXT_CHARS: GEMINI_MAX_DOCUMENT_TEXT_CHARS,
  // A model that rejects a request (HTTP 400) may still be served by the next model, because
  // limits differ between models. The chain stops once this many rejections come in a row,
  // which means the request itself is refused.
  MAX_CONSECUTIVE_REJECTIONS: 2,
  // Maximum number of API keys attempted per individual model before advancing
  // to the next fallback model in the chain (prevents long key-retry loops on rate limits).
  MAX_KEY_ATTEMPTS_PER_MODEL: Number(process.env.GEMINI_MAX_KEY_ATTEMPTS_PER_MODEL || 2),
  // Automatic model recovery interval: resets active model index back to primary model (0)
  // daily or after the cooldown period so refreshed daily quotas can be utilized.
  MODEL_RESET_TTL_MS: Number(process.env.GEMINI_MODEL_RESET_TTL_MS || 24 * 60 * 60 * 1000),
  TEMPERATURE: 0,
};

// ==============================================================================
// LINE ITEM SPECIFICATIONS
// ==============================================================================
// Vendors see a line item's specification. The patterns below name the columns that
// are blanked before the extraction model reads a sheet, and whose entries are
// dropped from its answer. All but the rate patterns are matched against the header
// with everything but letters and digits removed.
const SPECIFICATION_CONFIG = Object.freeze({
  SEPARATOR: ' | ',
  BRAND_LABEL: 'Brand',
  // A short label followed by a colon, as in "Cost Center: CC-12", and the comma
  // that separates one such entry from the text before it.
  LABELLED_ENTRY_PATTERN: /^([^:,]{1,40}):\s*(.*)$/,
  INLINE_ENTRY_SPLIT_PATTERN: /,\s*(?=[^,:]{1,40}:)/,
  // Dashes and dots typed into an empty cell carry no information.
  PLACEHOLDER_VALUE_PATTERN: /^[-–—_.*/\\\s]+$/,
  // Buyer prices, budgets and taxes stay private.
  PRIVATE_HEADER_PATTERNS: Object.freeze([
    /price|amount|cost|budget/,
    /^mrp/,
    /^(?:total|est|estimated|po|basic|net|gross|order|purchase|last)value/,
    /^(?:unit|basic|target|est|estimated|last|previous|purchase|order|po|net|landed|expected|approx|current|quoted|l1)*rate(?:inr|rs|usd|perunit)?$/,
    /^(?:gst|igst|cgst|sgst|utgst|vat|tds|tax|taxes|discount|currency|lpp|lpr)(?:rate|percent|percentage|amount|type)?$/,
    /^(?:quoted|vendorquoted|supplierquoted|variance|meetstarget)/,
  ]),
  // Headers that are private only when the cell holds money: a "Value" column in an
  // electronics BOM is the component value (10K, 100nF) and must be kept.
  AMBIGUOUS_MONEY_HEADER_PATTERN: /^(?:value|total|target|inr|usd)$/,
  MONEY_VALUE_PATTERN: /^(?:rs\.?|inr|usd)?\s*[₹$€£]?\s*[\d,]+(?:\.\d+)?\s*(?:\/-)?$/i,
  // "Supply Rate" or "Installation Rate" holding money is a price; "Flow Rate" is not.
  RATE_HEADER_PATTERN: /\brates?\b/i,
  TECHNICAL_RATE_PATTERN: /(?:flow|baud|bit|data|burn|sampling|frame|refresh|compression|leak|transfer|feed|discharge|speed)\s*rate/i,
  // Buyer staff, their contact details and internal accounting codes are not about the item.
  INTERNAL_HEADER_PATTERN:
    /requester|requestor(?!d)|requestedby(?!date)|requisitioner|indentor|indentedby|(?:created|raised|prepared|approved)by|^approver|email|^(?:phone|mobile)(?:no|number)?$|contact(?:person|name|details)|^contact(?:no|number)$|^buyer(?:name)?$|^gl(?:code|account|no|number)?$|costcent|profitcent|^wbs|accountassignment|^(?:department|dept)(?:name|code)?$/,
  // A vendor/supplier column names the incumbent unless it holds their part number.
  VENDOR_HEADER_PATTERN: /vendor|supplier|purchasedfrom/,
  VENDOR_PART_HEADER_PATTERN: /part|pn|mpn|model|catalog|sku|drawing|item|material/,
});

// ==============================================================================
// AI SPREADSHEET & PDF EXTRACTION CONFIGURATION
// ==============================================================================
// Gemini reads every line item. Spreadsheets (and pipe-delimited tabular text)
// go to it in header-repeating chunks; long PDFs go in page or text batches.
const SPREADSHEET_EXTRACTION_CONFIG = Object.freeze({
  CONFIDENCE_THRESHOLD: 0.85,
  // An AI answer with fewer than this share of a sheet's quantified rows is rejected
  // as truncated, once the sheet has enough rows for the share to mean something.
  MIN_ROWS_FOR_COMPLETENESS_CHECK: 20,
  MIN_COMPLETENESS_RATIO: 0.5,
  // A batch with at least this many quantified rows that returns nothing has skipped them.
  MIN_ROWS_FOR_EMPTY_BATCH_CHECK: 3,
  MAX_METADATA_HEADER_ROWS: 18,
  MAX_TABLES_PER_SHEET: 20,
  MAX_SHEETS: 30,
  MAX_ROWS_PER_SHEET: 5000,
  MAX_COLS_PER_ROW: 60,
  CHUNK_TEXT_THRESHOLD_CHARS: 6000,
  CHUNK_TEXT_MAX_CHARS: 6000,
  CHUNK_TEXT_MAX_LINES: 50,
  CHUNK_CONCURRENCY: 4,
  PDF_PAGES_PER_BATCH: Number(process.env.GEMINI_PDF_PAGES_PER_BATCH || 4),
  PDF_BATCH_CONCURRENCY: Number(process.env.GEMINI_PDF_BATCH_CONCURRENCY || 4),
  PDF_MAX_BATCHES: Number(process.env.GEMINI_PDF_MAX_BATCHES || 20),
  PDF_BATCH_MODEL_TIMEOUT_MS: Number(process.env.GEMINI_PDF_BATCH_TIMEOUT_MS || 45000),
  NON_ITEM_ROW_PATTERNS: Object.freeze([
    /^(?:(?:grand|overall|final|estimated|total\s+estimated|net|gross)\s+)?total\b(?:\s*(?:amount|value|cost|price|payable|qty|quantity|sum|figure|inr|rs\.?|usd|eur|gbp|aed))?(?:\s*\([^)]*\)|[\s\-:,/]+(?:excl(?:uding|\.)?|incl(?:uding|\.)?|with|without|before|after|plus|less|in|of|per|c\/f|b\/f|carried\s*forward|brought\s*forward|payable)\b.*)?[\s:.*-]*$/i,
    /^sub[\s-]*total\b(?:\s*(?:amount|value|cost|price|qty|quantity|inr|rs\.?|usd|eur|gbp|aed))?(?:\s*\([^)]*\)|[\s\-:,/]+(?:excl(?:uding|\.)?|incl(?:uding|\.)?|with|without|before|after|plus|less|c\/f|b\/f)\b.*)?[\s:.*-]*$/i,
    /^(?:net|gross)\s*(?:total|amount|payable|value|cost|price)\b(?:\s*\([^)]*\)|[\s\-:,/]+(?:excl(?:uding|\.)?|incl(?:uding|\.)?|with|without|before|after|payable)\b.*)?[\s:.*-]*$/i,
    /^(?:add\s*[:\-]?\s*)?(?:gst|igst|cgst|sgst|utgst|vat|cess|tds|tax|taxes|duties)\b/i,
    /^(?:amount|total|rupees|sum)\s+in\s+words\b/i,
    /^(?:freight|transport(?:ation)?|delivery|shipping|packing|forwarding|p\s*&\s*f|insurance|installation|commissioning|handling|loading|unloading)\s*(?:charges?|cost|extra|fee|@)?(?:\s*\([^)]*\))?[\s:.*-]*$/i,
    /^(?:(?:add|less)\s*[:\-]?\s*)?(?:discount|round(?:ing)?\s*off|other\s*charges?|contingency|overheads?|profit|margin)(?:\s*(?:@|%|\([^)]*\)|[\d.]+\s*%))?[\s:.*-]*$/i,
    /^(?:terms?\s*(?:&|and)?\s*conditions?|payment\s*terms?|general\s*notes?|notes?|remarks?|important\s*note|disclaimer|validity|warranty|delivery\s*schedule|commercial\s*terms?)[\s:.*-]*$/i,
  ]),
  GENERIC_SHEET_NAMES: Object.freeze(new Set([
    'sheet1', 'sheet2', 'sheet3', 'sheet4', 'sheet5',
    'boq', 'bom', 'rfq', 'items', 'itemlist', 'lineitems', 'main', 'data', 'list',
    'requisition', 'requirement', 'requirements', 'enquiry', 'inquiry', 'indent',
    'annexure', 'annexure1', 'annexure2', 'appendix', 'schedule', 'template', 'summary',
    'quotation', 'quote', 'final', 'revised', 'master', 'details', 'input', 'sheet', 'pdf',
  ])),
});

// ==============================================================================
// RFQ DOCUMENT ATTACHMENTS
// ==============================================================================
// Supporting documents a buyer attaches to an RFQ. These are stored and served
// back verbatim and are never sent to Gemini: the manual flow exists precisely
// because the buyer is keying the line items themselves.
//
// Content lives in Cloudflare R2 rather than on the RFQ record. A 15MB PDF is
// ~20MB of base64, and the bootstrap payload returns every RFQ, so inlining
// attachments would make that response grow without bound.
const RFQ_ATTACHMENT_CONFIG = {
  // Object key prefix within the R2 bucket (was the local disk directory
  // before the R2 migration — same env var, reinterpreted).
  STORAGE_DIR: process.env.RFQ_ATTACHMENT_DIR || 'uploads/rfq-attachments',
  MAX_BYTES: Number(process.env.RFQ_ATTACHMENT_MAX_BYTES || 15 * 1024 * 1024),
  MAX_PER_RFQ: Number(process.env.RFQ_ATTACHMENT_MAX_PER_RFQ || 10),
  // Allow-list rather than a block-list: anything not named here is refused, so a
  // new executable or script type cannot be introduced by omission.
  ALLOWED_MIME_TYPES: [
    'application/pdf',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/msword',
    'text/plain',
    'text/csv',
    'image/png',
    'image/jpeg',
    'image/webp',
    // Email files. The ingestion wizard's own file picker offers `.eml` / `.msg`
    // (its accept list has always included them), so a buyer could stage one,
    // have it read for extraction, and then have the store of that same document
    // refused by this list. Both are inert message containers, served back with
    // their own content type, so nothing here is executable.
    'message/rfc822',
    'application/vnd.ms-outlook',
  ],
  // Identifiers are generated server-side and must match this before ever being
  // joined onto a path, which is what keeps `../` out of the storage directory.
  ID_PATTERN: /^[a-f0-9-]{8,64}$/,
};

// ==============================================================================
// RFQ VENDOR ASSIGNMENT LIMITS PER CATEGORY
// ==============================================================================
// Sets the maximum number of Client and Procucev vendors assigned per category on RFQs.
// Configurable via environment variables (default: 5):
// - MAX_CLIENT_VENDORS_PER_CATEGORY
// - MAX_PROCUCEV_VENDORS_PER_CATEGORY
/** The raw value of an environment variable: a Cloudflare Worker binding first, then process.env. Undefined when unset or blank. */
function readEnvValue(key) {
  if (
    typeof globalThis !== 'undefined' &&
    globalThis.__CF_ENV__ &&
    globalThis.__CF_ENV__[key] !== undefined &&
    globalThis.__CF_ENV__[key] !== ''
  ) {
    return globalThis.__CF_ENV__[key];
  }
  if (typeof process !== 'undefined' && process.env && process.env[key] !== undefined && process.env[key] !== '') {
    return process.env[key];
  }
  return undefined;
}

function getEnvNumber(key, fallback = 5) {
  const val = readEnvValue(key);
  if (val !== undefined && val !== null) {
    const num = Number(val);
    if (!Number.isNaN(num) && num > 0) return num;
  }
  return fallback;
}

/**
 * Comma-separated list from an environment variable. Blank entries are dropped. Returns a copy of
 * `fallback` when the variable is unset or has no usable entry.
 */
function getEnvList(key, fallback = []) {
  const raw = readEnvValue(key);
  const items = raw === undefined ? [] : String(raw).split(',').map((item) => item.trim()).filter(Boolean);
  return items.length > 0 ? items : [...fallback];
}

const MAX_INVITE_VENDORS_PER_REQUEST = 20;

const VENDOR_ASSIGNMENT_LIMITS = {
  get MAX_CLIENT_PER_CATEGORY() {
    return getEnvNumber('MAX_CLIENT_VENDORS_PER_CATEGORY', 25);
  },
  get MAX_PROCUCEV_PER_CATEGORY() {
    return getEnvNumber('MAX_PROCUCEV_VENDORS_PER_CATEGORY', 25);
  },
  get TARGET_PER_MINOR_CATEGORY() {
    return getEnvNumber('TARGET_VENDORS_PER_MINOR_CATEGORY', 25);
  },
  get MODE3_PAGE_SIZE() {
    return getEnvNumber('MODE3_PAGE_SIZE', 10);
  },
  get MODE3_MAX_VENDORS() {
    return getEnvNumber('MODE3_MAX_VENDORS', 50);
  },
  get MODE3_TOP_LIMIT() {
    return getEnvNumber('MODE3_TOP_VENDORS_LIMIT', 50);
  },
};

const { VENDOR_DIRECTORY_SEARCH_MAX_LENGTH } = require('./validationSchemas');

const VENDOR_DIRECTORY_QUERY_CONFIG = Object.freeze({
  DEFAULT_PAGE_SIZE: 50,
  MAX_PAGE_SIZE: 200,
  MAX_CATEGORY_FILTERS: 400,
  MAX_FILTER_STRING_LENGTH: 16000,
  MAX_SEARCH_LENGTH: VENDOR_DIRECTORY_SEARCH_MAX_LENGTH,
  MAX_D1_SEARCH_PARAMS: 85,
  MIN_MINOR_POOL_FACTOR: 5,
  MAX_POOL_LIMIT: PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_LIMIT,
  ALL_CATEGORIES_LABEL: 'All Categories',
});

// Each minor category of an RFQ is filled to the per-minor target from its own vendors, then from the
// vendors under its parent major. These limits shape the database lookups behind that fill.
// OVERFETCH_FACTOR reads more rows than the target, so the location and rating ranking has room to choose.
// MAX_ROWS caps a single lookup at the bound the major-category lookup already uses.
const RFQ_MINOR_INVITE_LOOKUP = Object.freeze({
  OVERFETCH_FACTOR: 2,
  MAX_ROWS: PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG.MAX_LIMIT,
});

// Recipients for internal team alerts & failure CCs. RFQ_MINOR_SHORTFALL_ALERT_EMAILS /
// QUOTE_FAILURE_CC_EMAILS (comma-separated) override the default list; excluded addresses are always stripped.
const INTERNAL_NOTIFICATION_DEFAULT_RECIPIENTS = Object.freeze([
  'gmtrfq@procucev.com',
  'anshul.goel@procucev.com',
  'veerababu.v@procucev.com',
]);
const EXCLUDED_NOTIFICATION_RECIPIENTS = Object.freeze(['quateam@procucev.com']);

function resolveActiveNotificationRecipients(envKey) {
  const filtered = getEnvList(envKey, INTERNAL_NOTIFICATION_DEFAULT_RECIPIENTS)
    .filter((email) => !EXCLUDED_NOTIFICATION_RECIPIENTS.includes(email.toLowerCase()));
  return filtered.length > 0 ? filtered : [...INTERNAL_NOTIFICATION_DEFAULT_RECIPIENTS];
}

const RFQ_MINOR_SHORTFALL_DEFAULT_RECIPIENTS = INTERNAL_NOTIFICATION_DEFAULT_RECIPIENTS;

const RFQ_MINOR_SHORTFALL_ALERT = Object.freeze({
  get RECIPIENTS() {
    return resolveActiveNotificationRecipients('RFQ_MINOR_SHORTFALL_ALERT_EMAILS');
  },
  MESSAGES: Object.freeze({
    SUBJECT: '[Action Required] RFQ {rfqNumber}: minor category vendor shortfall',
    HEADLINE: 'Minor category vendor shortfall',
    INTRO: 'RFQ {rfqNumber} ({title}) invites {target} network vendors for each minor category. The minor categories below have fewer network vendors than that target, so the rest of the invite list is filled from the parent major category.',
    TABLE_MINOR: 'Minor category',
    TABLE_MAJOR: 'Parent major category',
    TABLE_FOUND: 'Minor vendors found',
    TABLE_FILLED: 'Added from major category',
    TEXT_LINE: '- {minorCategory} (major: {majorCategory}): {minorMatched} of {target} minor vendors found, {majorFilled} added from the major category',
    ACTION: 'Onboard or map more vendors to these minor categories so future RFQs reach the target.',
  }),
});

// ==============================================================================
// EMAIL-TO-RFQ INGESTION
// ==============================================================================
// Shapes how an emailed requisition is turned into extractor input. See
// services/emailIngestionService.js — in particular why workbook attachments are
// deliberately not parsed server-side.
const EMAIL_INGESTION_CONFIG = {
  // RFC822 containers this pipeline reads.
  EML_PATTERN: /\.eml$/i,
  // Outlook's Compound File Binary format, which is not RFC822 and is refused
  // with an instruction to re-export rather than failing silently.
  MSG_PATTERN: /\.msg$/i,
  MAX_BYTES: Number(process.env.EMAIL_INGESTION_MAX_BYTES || 15 * 1024 * 1024),
  MAX_ATTACHMENTS: Number(process.env.EMAIL_INGESTION_MAX_ATTACHMENTS || 10),
  // Cap on how much of a decoded text attachment is appended, so one oversized
  // CSV cannot crowd the body out of the extractor's context window.
  MAX_TEXT_ATTACHMENT_CHARS: Number(process.env.EMAIL_INGESTION_MAX_TEXT_CHARS || 40000),
  // Decoded inline and appended to the document text.
  TEXT_ATTACHMENT_MIME_TYPES: ['text/plain', 'text/csv', 'text/tab-separated-values'],
  // Passed to Gemini as base64. Kept as a subset of GEMINI_INLINE_MIME_TYPES so a
  // type can never be forwarded that the extractor would then refuse.
  INLINE_ATTACHMENT_MIME_TYPES: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'],
  SIGNATURE_IMAGE_MAX_BYTES: 50 * 1024,
  SIGNATURE_FILE_NAME_PATTERN: /^(?:image\d*|logo\d*|signature\d*|banner\d*|icon\d*|footer\d*|header\d*|outlook\w*|spacer\w*|facebook|twitter|linkedin|instagram|youtube)\.(?:png|jpe?g|gif|webp|bmp|ico)$/i,
  // A line matching any of these starts the quoted thread beneath a forwarded
  // requisition; everything from there down is dropped before extraction.
  QUOTE_MARKERS: [
    /^\s*-{2,}\s*original message\s*-{2,}\s*$/i,
    /^\s*-{2,}\s*forwarded message\s*-{2,}\s*$/i,
    /^\s*_{5,}\s*$/,
    /^\s*on .+ wrote:\s*$/i,
    /^\s*from:\s.+\ssent:\s/i,
    /^\s*>{1,}\s?/,
  ],
};

// ==============================================================================
// ZOHO PAYMENTS
// ==============================================================================
// Ported from the reference p2pservices Java app's ZohoOAuthService/ZohoApiClient/
// PaymentLinkService/ZohoWebhookController. Real secrets (CLIENT_SECRET,
// REFRESH_TOKEN) live only in backend/.env, never hardcoded — same rule as
// DATABASE_URL and EMAIL_GATEWAY_*.
//
// Live and sandbox are separately-authorized Zoho OAuth grants (different scope
// prefix, ZohoPay.* vs ZohoPaySandbox.*, and a different API host), so each needs
// its own full credential set rather than one set with a URL swap. ZOHO_MODE
// picks which block is active; the backend must be restarted to change it.
// Read on every access, not once at load. The Worker copies its secrets into
function getZohoEnv(key, fallback = '') {
  if (typeof globalThis !== 'undefined' && globalThis.__CF_ENV__ && globalThis.__CF_ENV__[key] !== undefined) {
    const cfValue = globalThis.__CF_ENV__[key];
    const normalizedCf = typeof cfValue === 'string' ? cfValue.trim() : cfValue;
    if (normalizedCf !== '') {
      return normalizedCf;
    }
  }
  if (process.env[key] !== undefined) {
    const envValue = process.env[key];
    const normalizedEnv = typeof envValue === 'string' ? envValue.trim() : envValue;
    if (normalizedEnv !== '') {
      return normalizedEnv;
    }
  }
  return fallback;
}

function zohoModeFromEnv() {
  const explicit = String(getZohoEnv('ZOHO_MODE', '')).trim().toLowerCase();
  const hasLiveToken = !!(getZohoEnv('ZOHO_LIVE_REFRESH_TOKEN') || getZohoEnv('ZOHO_REFRESH_TOKEN'));
  const hasSandboxToken = !!getZohoEnv('ZOHO_SANDBOX_REFRESH_TOKEN');

  if (explicit === 'sandbox') return 'sandbox';
  if (explicit === 'live') return 'live';
  return !hasLiveToken && hasSandboxToken ? 'sandbox' : 'live';
}

function zohoLiveCredentials() {
  return {
    CLIENT_ID: getZohoEnv('ZOHO_LIVE_CLIENT_ID') || getZohoEnv('ZOHO_CLIENT_ID'),
    CLIENT_SECRET: getZohoEnv('ZOHO_LIVE_CLIENT_SECRET') || getZohoEnv('ZOHO_CLIENT_SECRET'),
    REFRESH_TOKEN: getZohoEnv('ZOHO_LIVE_REFRESH_TOKEN') || getZohoEnv('ZOHO_REFRESH_TOKEN'),
    OAUTH_TOKEN_URL: getZohoEnv('ZOHO_LIVE_OAUTH_TOKEN_URL') || getZohoEnv('ZOHO_OAUTH_TOKEN_URL', 'https://accounts.zoho.in/oauth/v2/token'),
    PAYMENTS_BASE_URL: getZohoEnv('ZOHO_LIVE_PAYMENTS_BASE_URL') || getZohoEnv('ZOHO_PAYMENTS_BASE_URL', 'https://payments.zoho.in/api/v1'),
    ACCOUNT_ID: getZohoEnv('ZOHO_LIVE_PAYMENTS_ACCOUNT_ID') || getZohoEnv('ZOHO_PAYMENTS_ACCOUNT_ID'),
    WEBHOOK_SIGNING_KEY: getZohoEnv('ZOHO_LIVE_WEBHOOK_SIGNING_KEY') || getZohoEnv('ZOHO_WEBHOOK_SIGNING_KEY'),
    RETURN_URL_BASE: String(getZohoEnv('ZOHO_LIVE_RETURN_URL_BASE') || getZohoEnv('ZOHO_PAYMENTS_RETURN_URL_BASE') || getZohoEnv('PUBLIC_FRONTEND_URL', 'http://localhost:3000')).replace(/\/+$/, ''),
  };
}

function zohoSandboxCredentials() {
  return {
    CLIENT_ID: getZohoEnv('ZOHO_SANDBOX_CLIENT_ID') || getZohoEnv('ZOHO_CLIENT_ID'),
    CLIENT_SECRET: getZohoEnv('ZOHO_SANDBOX_CLIENT_SECRET') || getZohoEnv('ZOHO_CLIENT_SECRET'),
    REFRESH_TOKEN: getZohoEnv('ZOHO_SANDBOX_REFRESH_TOKEN') || getZohoEnv('ZOHO_REFRESH_TOKEN'),
    OAUTH_TOKEN_URL: getZohoEnv('ZOHO_SANDBOX_OAUTH_TOKEN_URL') || getZohoEnv('ZOHO_OAUTH_TOKEN_URL', 'https://accounts.zoho.in/oauth/v2/token'),
    PAYMENTS_BASE_URL: getZohoEnv('ZOHO_SANDBOX_PAYMENTS_BASE_URL', 'https://paymentssandbox.zoho.in/api/v1'),
    ACCOUNT_ID: getZohoEnv('ZOHO_SANDBOX_PAYMENTS_ACCOUNT_ID') || getZohoEnv('ZOHO_PAYMENTS_ACCOUNT_ID'),
    WEBHOOK_SIGNING_KEY: getZohoEnv('ZOHO_SANDBOX_WEBHOOK_SIGNING_KEY'),
    RETURN_URL_BASE: String(getZohoEnv('ZOHO_SANDBOX_RETURN_URL_BASE') || getZohoEnv('ZOHO_PAYMENTS_RETURN_URL_BASE') || getZohoEnv('PUBLIC_FRONTEND_URL', 'http://localhost:3000')).replace(/\/+$/, ''),
  };
}

function buildZohoConfig() {
  const mode = zohoModeFromEnv();
  const rawTimeoutMs = Number(getZohoEnv('ZOHO_REQUEST_TIMEOUT_MS', 15000));
  return {
    MODE: mode,
    ...(mode === 'sandbox' ? zohoSandboxCredentials() : zohoLiveCredentials()),
    RECONCILIATION_ENABLED: String(getZohoEnv('ZOHO_RECONCILIATION_ENABLED', '')).toLowerCase() === 'true',
    // 10 minutes, matching the reference app's `0 */10 * * * *` cron.
    RECONCILIATION_INTERVAL_MS: Number(getZohoEnv('ZOHO_RECONCILIATION_INTERVAL_MS', 10 * 60 * 1000)),
    REQUEST_TIMEOUT_MS: Number.isFinite(rawTimeoutMs) && rawTimeoutMs > 0 ? rawTimeoutMs : 15000,
    // Refresh the cached access token this many ms before it actually expires, so
    // a request never races a token that's about to go stale mid-flight.
    TOKEN_REFRESH_BUFFER_MS: 60 * 1000,
    GST_RATE: getSubscriptionGstRate(),
  };
}

function getSubscriptionGstPercent() {
  const envVal = process.env.SUBSCRIPTION_GST_PERCENT;
  if (envVal !== undefined && envVal !== '') {
    const parsed = Number(envVal);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return 18;
}

function getSubscriptionGstRate() {
  return getSubscriptionGstPercent() / 100;
}

// Same name and shape as before, so every call site is unchanged. Values assigned
// to it (tests do this to set and restore fields) are kept as overrides and win
// over the environment.
const zohoConfigOverrides = {};
const ZOHO_CONFIG = new Proxy({}, {
  get: (_target, key) => (key in zohoConfigOverrides ? zohoConfigOverrides[key] : buildZohoConfig()[key]),
  set: (_target, key, value) => {
    zohoConfigOverrides[key] = value;
    return true;
  },
  deleteProperty: (_target, key) => {
    delete zohoConfigOverrides[key];
    return true;
  },
  has: (_target, key) => key in zohoConfigOverrides || key in buildZohoConfig(),
  ownKeys: () => [...new Set([...Object.keys(buildZohoConfig()), ...Object.keys(zohoConfigOverrides)])],
  getOwnPropertyDescriptor: (_target, key) => {
    if (!(key in zohoConfigOverrides) && !(key in buildZohoConfig())) return undefined;
    const value = key in zohoConfigOverrides ? zohoConfigOverrides[key] : buildZohoConfig()[key];
    return { enumerable: true, configurable: true, value, writable: true };
  },
});

const ZOHO_WEBHOOK_RECEIPT_POLICY = Object.freeze({
  LEASE_MS: 120000,
  RETENTION_DAYS: 90,
  // Expired receipts removed per purge run. Larger backlogs drain over later runs, so one run never
  // rewrites an unbounded number of rows in a single D1 window.
  PURGE_BATCH_SIZE: 500,
});

const ZOHO_WEBHOOK_MESSAGES = Object.freeze({
  INVALID_SIGNATURE: 'Invalid signature.',
  ACCOUNT_MISMATCH: 'Account mismatch.',
  RETRY_DELIVERY: 'Webhook processing could not be durably confirmed. Please retry delivery.',
  PAYMENT_ACTIVATION_RETRY: 'Payment activation could not be saved. Please retry delivery.',
});

function getSellerSubscriptionPricing() {
  const connect12Base = Number(process.env.SELLER_V1_12M_PRICE || 7499);
  const connect6Base = Number(process.env.SELLER_V1_6M_PRICE || 4125);

  const select12Base = Number(process.env.SELLER_V2_12M_PRICE || 14999);
  const select6Base = Number(process.env.SELLER_V2_6M_PRICE || 8250);

  const v312Base = Number(process.env.SELLER_V3_12M_PRICE || 19999);
  const v36Base = Number(process.env.SELLER_V3_6M_PRICE || 11000);

  return {
    connect: { '12_months': connect12Base, '6_months': connect6Base },
    select: { '12_months': select12Base, '6_months': select6Base },
    version_3: { '12_months': v312Base, '6_months': v36Base },
  };
}

const zohoSubscriptionPricingOverrides = {};
const ZOHO_SUBSCRIPTION_PRICING = new Proxy({}, {
  get: (_target, key) => {
    if (key in zohoSubscriptionPricingOverrides) return zohoSubscriptionPricingOverrides[key];
    const pricing = getSellerSubscriptionPricing();
    if (key in pricing) {
      return pricing[key]['12_months'];
    }
    return undefined;
  },
  set: (_target, key, val) => {
    zohoSubscriptionPricingOverrides[key] = val;
    return true;
  },
  deleteProperty: (_target, key) => {
    delete zohoSubscriptionPricingOverrides[key];
    return true;
  },
  has: (_target, key) => key in zohoSubscriptionPricingOverrides || key in getSellerSubscriptionPricing(),
  ownKeys: () => [...new Set([...Object.keys(getSellerSubscriptionPricing()), ...Object.keys(zohoSubscriptionPricingOverrides)])],
  getOwnPropertyDescriptor: (_target, key) => {
    const val = key in zohoSubscriptionPricingOverrides
      ? zohoSubscriptionPricingOverrides[key]
      : (getSellerSubscriptionPricing()[key] ? getSellerSubscriptionPricing()[key]['12_months'] : undefined);
    if (val === undefined) return undefined;
    return { enumerable: true, configurable: true, value: val, writable: true };
  },
});

/** GST-inclusive amount Zoho actually charges for a plan, 2dp, or null if the plan isn't payable. */
function computeZohoPlanAmount(planId, billingDuration = '12_months') {
  const duration = billingDuration === '6_months' ? '6_months' : '12_months';
  if (planId in zohoSubscriptionPricingOverrides && duration === '12_months') {
    const base = zohoSubscriptionPricingOverrides[planId];
    if (!Number.isFinite(base) || base <= 0) return null;
    return Math.round(base * (1 + ZOHO_CONFIG.GST_RATE) * 100) / 100;
  }
  const pricing = getSellerSubscriptionPricing();
  const planPricing = pricing[planId];
  if (!planPricing) return null;
  const base = typeof planPricing === 'number' ? planPricing : planPricing[duration];
  if (!Number.isFinite(base) || base <= 0) return null;
  return Math.round(base * (1 + ZOHO_CONFIG.GST_RATE) * 100) / 100;
}

function getBuyerSubscriptionPricing() {
  return {
    version_1: {
      '12_months': Number(process.env.BUYER_V1_12M_PRICE || 4999),
      '6_months': Number(process.env.BUYER_V1_6M_PRICE || 5499),
    },
    version_2: {
      '12_months': Number(process.env.BUYER_V2_12M_PRICE || 7499),
      '6_months': Number(process.env.BUYER_V2_6M_PRICE || 7999),
    },
    version_3: {
      '12_months': Number(process.env.BUYER_V3_12M_PRICE || 9999),
      '6_months': Number(process.env.BUYER_V3_6M_PRICE || 10499),
    },
  };
}

const zohoBuyerPricingOverrides = {};
const ZOHO_BUYER_SUBSCRIPTION_PRICING = new Proxy({}, {
  get: (_target, key) => {
    if (key in zohoBuyerPricingOverrides) return zohoBuyerPricingOverrides[key];
    const pricing = getBuyerSubscriptionPricing();
    return pricing[key];
  },
  set: (_target, key, val) => {
    zohoBuyerPricingOverrides[key] = val;
    return true;
  },
  deleteProperty: (_target, key) => {
    delete zohoBuyerPricingOverrides[key];
    return true;
  },
  has: (_target, key) => key in zohoBuyerPricingOverrides || key in getBuyerSubscriptionPricing(),
  ownKeys: () => [...new Set([...Object.keys(getBuyerSubscriptionPricing()), ...Object.keys(zohoBuyerPricingOverrides)])],
  getOwnPropertyDescriptor: (_target, key) => {
    const val = key in zohoBuyerPricingOverrides ? zohoBuyerPricingOverrides[key] : getBuyerSubscriptionPricing()[key];
    if (val === undefined) return undefined;
    return { enumerable: true, configurable: true, value: val, writable: true };
  },
});

/** GST-inclusive amount Zoho actually charges for a buyer plan (monthlyRate * durationMonths * 1.18), or null if the plan isn't payable. */
function computeZohoBuyerPlanAmount(planId, billingDuration = '12_months') {
  const planPricing = ZOHO_BUYER_SUBSCRIPTION_PRICING[planId];
  if (!planPricing) return null;
  const duration = billingDuration === '6_months' ? '6_months' : '12_months';
  const months = duration === '6_months' ? 6 : 12;
  const monthlyRate = typeof planPricing === 'number' ? planPricing : planPricing[duration];
  if (!Number.isFinite(monthlyRate) || monthlyRate <= 0) return null;
  const base = monthlyRate * months;
  return Math.round(base * (1 + ZOHO_CONFIG.GST_RATE) * 100) / 100;
}

function getSubscriptionPricingConfig() {
  const gstPercent = getSubscriptionGstPercent();
  const gstRate = ZOHO_CONFIG.GST_RATE ?? getSubscriptionGstRate();
  const buyerPricing = getBuyerSubscriptionPricing();
  const sellerPricing = getSellerSubscriptionPricing();

  const makeBuyerDuration = (planId, dur, months) => {
    const monthlyRate = buyerPricing[planId][dur];
    const baseTotal = monthlyRate * months;
    const gstAmount = Math.round(baseTotal * gstRate * 100) / 100;
    const totalAmount = computeZohoBuyerPlanAmount(planId, dur);
    return {
      monthlyRate,
      price: monthlyRate,
      months,
      baseTotal,
      baseDurationPrice: baseTotal,
      gstAmount,
      totalAmountWithGst: totalAmount,
      totalWithGst: totalAmount,
    };
  };

  const makeSellerDuration = (planId, dur) => {
    const baseAmount = sellerPricing[planId][dur];
    const gstAmount = Math.round(baseAmount * gstRate * 100) / 100;
    const totalAmount = computeZohoPlanAmount(planId, dur);
    return {
      baseAmount,
      price: totalAmount,
      baseDurationPrice: baseAmount,
      gstAmount,
      totalAmountWithGst: totalAmount,
      totalWithGst: totalAmount,
    };
  };

  const v1_12 = makeBuyerDuration('version_1', '12_months', 12);
  const v1_6 = makeBuyerDuration('version_1', '6_months', 6);
  const v2_12 = makeBuyerDuration('version_2', '12_months', 12);
  const v2_6 = makeBuyerDuration('version_2', '6_months', 6);
  const v3_12 = makeBuyerDuration('version_3', '12_months', 12);
  const v3_6 = makeBuyerDuration('version_3', '6_months', 6);

  const conn_12 = makeSellerDuration('connect', '12_months');
  const conn_6 = makeSellerDuration('connect', '6_months');
  const sel_12 = makeSellerDuration('select', '12_months');
  const sel_6 = makeSellerDuration('select', '6_months');

  return {
    gstPercent,
    gstRate,
    buyer: {
      version_1: {
        id: 'version_1',
        name: 'Silver Plan (Mode 1)',
        '12_months': v1_12,
        '6_months': v1_6,
        pricing: { '12_months': v1_12, '6_months': v1_6 },
      },
      version_2: {
        id: 'version_2',
        name: 'Gold Plan (Mode 2)',
        '12_months': v2_12,
        '6_months': v2_6,
        pricing: { '12_months': v2_12, '6_months': v2_6 },
      },
      version_3: {
        id: 'version_3',
        name: 'Diamond Plan (Mode 3)',
        '12_months': v3_12,
        '6_months': v3_6,
        pricing: { '12_months': v3_12, '6_months': v3_6 },
      },
    },
    seller: {
      premium: {
        id: 'premium',
        name: 'Premium Model',
        free: true,
        price: 'Free',
      },
      connect: {
        id: 'connect',
        name: 'Connect Model',
        rfqQuota: VENDOR_PLAN_RFQ_QUOTA.connect,
        '12_months': conn_12,
        '6_months': conn_6,
        pricing: { '12_months': conn_12, '6_months': conn_6 },
      },
      select: {
        id: 'select',
        name: 'Select Model',
        rfqQuota: VENDOR_PLAN_RFQ_QUOTA.select,
        catalogueLimit: 100,
        '12_months': sel_12,
        '6_months': sel_6,
        pricing: { '12_months': sel_12, '6_months': sel_6 },
      },
    },
  };
}

// ==============================================================================
// AUTONOMOUS EMAIL INGESTION GATEWAY
// ==============================================================================
// The mailbox poller. See services/emailGatewayService.js for why an ingested RFQ
// is held for review rather than circulated.
const EMAIL_GATEWAY_CONFIG = {
  DEFAULT_POLL_MS: 60000,
  // Floor on the interval regardless of configuration. Each poll opens an IMAP
  // connection and may call Gemini per message, so a misconfigured 1s interval
  // would burn provider quota and risk the mail host throttling the account.
  MIN_POLL_MS: 30000,
  // Cap per pass so a backlog cannot spend unbounded time and quota in one run.
  DEFAULT_MAX_PER_POLL: 10,
  // Keep no-storage delivery retries useful without letting local fallback state grow without bound.
  MAX_MEMORY_PENDING_ACKNOWLEDGEMENTS: 100,
  // A crashed or timed-out poll may release a pending delivery after this lease expires.
  ACK_RETRY_CLAIM_LEASE_MS: 5 * 60 * 1000,
  // Inbound requisitions circulate to category-matched vendors upon creation, transitioning to Quotes Pending.
  INGESTED_STATUS: 'Quotes Pending',
  // Status used when an email RFQ is missing quantity and awaits buyer confirmation before vendor dispatch.
  PENDING_BUYER_CONFIRMATION_STATUS: 'Pending Buyer Confirmation',
  BUYER_CONFIRMATION_WINDOW_MS: 60 * 60 * 1000,
  // Default sourcing mode for email-ingested RFQs: Version 2 (Hybrid Sourcing).
  INGESTED_SOURCING_MODE: 'mode_2',
  // Emails have no file name; this stands in wherever one is recorded.
  SYNTHETIC_FILE_NAME: 'inbound-email.eml',
  // Buyer requisitions mailbox. Read from EMAIL_GATEWAY_ADDRESS (or EMAIL_GATEWAY_USER) at
  // access time and never defaulted. An empty string means the address is not configured.
  get GATEWAY_ADDRESS() {
    return String(process.env.EMAIL_GATEWAY_ADDRESS || process.env.EMAIL_GATEWAY_USER || '').trim();
  },
  MAX_LINE_ITEMS_PER_RFQ: 49,
  LABEL_PROCESSED: 'Processed',
  LABEL_ERROR: 'Error',
  // Trusted internal mailboxes allowed to forward buyer requisitions to rfq@procucev.com
  // with the client's email in CC (auto-registering and attributing the RFQ to the CC buyer).
  DEFAULT_TRUSTED_FORWARDERS: ['invitations@procucev.com', 'invitations@procucev.store'],
};

const EMAIL_RFQ_SCENARIOS = Object.freeze({
  REGISTERED_TO_ONLY: 'REGISTERED_TO_ONLY',
  REGISTERED_TO_REGISTERED_CC: 'REGISTERED_TO_REGISTERED_CC',
  UNREGISTERED_TO_REGISTERED_CC: 'UNREGISTERED_TO_REGISTERED_CC',
  UNREGISTERED_TO_UNREGISTERED_CC: 'UNREGISTERED_TO_UNREGISTERED_CC',
  TRUSTED_FORWARDER_CC: 'TRUSTED_FORWARDER_CC',
});

const GMAIL_GATEWAY_LABELS = Object.freeze({
  PROCESSED: 'Processed',
  ERROR: 'Error',
  INBOX: 'INBOX',
  UNREAD: 'UNREAD',
});

const VENDOR_MAILBOX_CHANNELS = Object.freeze({
  INVITE: 'invite',
  DIRECT: 'direct',
});

const VENDOR_INVITE_ORIGINS = Object.freeze({
  AUTO_MATCHED_NETWORK: 'auto_matched_network',
  BUYER_UPLOADED: 'buyer_uploaded',
  CM_ASSIGNED: 'cm_assigned',
  CM_CREATED: 'cm_created',
});

const VENDOR_EMAIL_GATEWAY_CONFIG = {
  DEFAULT_POLL_MS: 60000,
  MIN_POLL_MS: 30000,
  DEFAULT_MAX_PER_POLL: 10,
  // Dual vendor mailboxes. Loaded dynamically from environment variables; never hardcoded.
  get INVITE_ADDRESS() {
    return String(process.env.VENDOR_INVITE_EMAIL_ADDRESS || '').trim();
  },
  get DIRECT_RFQ_ADDRESS() {
    return String(process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS || '').trim();
  },
  // Dedicated vendor direct quotation mailbox. Read from VENDOR_DIRECT_RFQ_EMAIL_ADDRESS
  // at access time and never defaulted. An empty string means the vendor mailbox is not configured.
  get GATEWAY_ADDRESS() {
    return String(process.env.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS || '').trim();
  },
  DEFAULT_FROM_NAME: 'Procucev Enterprise',
};

/**
 * Returns configured vendor mailboxes loaded strictly from environment variables.
 */
function getConfiguredVendorMailboxes(env = process.env) {
  const safeEnv = env || process.env || {};
  const inviteAddress = String(safeEnv.VENDOR_INVITE_EMAIL_ADDRESS || '').trim();
  const directRfqAddress = String(safeEnv.VENDOR_DIRECT_RFQ_EMAIL_ADDRESS || '').trim();
  return {
    inviteAddress,
    directRfqAddress,
  };
}

const STRICT_BUYER_RFQ_MAILBOX = 'rfq@procucev.com';
const STRICT_VENDOR_INVITATION_MAILBOX = 'invitations@procucev.com';
const NON_BUYER_MAILBOX_BLOCKLIST = Object.freeze([
  STRICT_VENDOR_INVITATION_MAILBOX,
  'gmtrfq@procucev.com',
]);
const V0_QUOTES_DISPATCH_WINDOW_MS = 48 * 60 * 60 * 1000;
const MODE_0_QUOTE_EMAIL_INTERVAL_MS =
  process.env.MODE_0_QUOTE_EMAIL_INTERVAL_MS !== undefined &&
    process.env.MODE_0_QUOTE_EMAIL_INTERVAL_MS !== '' &&
    Number.isFinite(Number(process.env.MODE_0_QUOTE_EMAIL_INTERVAL_MS)) &&
    Number(process.env.MODE_0_QUOTE_EMAIL_INTERVAL_MS) >= 0
    ? Number(process.env.MODE_0_QUOTE_EMAIL_INTERVAL_MS)
    : 60 * 60 * 1000;

// ==============================================================================
// RFQ MULTI-CHANNEL CHASER TIMING (Version 1 / mode_1 flow)
// ==============================================================================
// RFQ MULTI-CHANNEL CHASER TIMING
// ==============================================================================
// Controls when each channel fires after an RFQ is created or a vendor is
// invited. Stored here so tests and the scheduler share a single source of truth
// and the delays can be tuned without touching service logic.
//
//  Channel      Delay    Rationale
//  ---------    -----    -----------------------------------------
//  SMS          5 min    Within 5 minutes of RFQ creation
//  Call         6 h      After 6 hours — voice reminder (logic preserved, telephony deferred)
//  WhatsApp     12 h     After 12 hours — WhatsApp interactive reminder (must be set via CHASER_WHATSAPP_DELAY_MS env var)
//  Email        24 h     After 24 hours — formal email reminder with full RFQ details
//
const FIVE_MINUTES_MS = 5 * 60 * 1000;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;
const TWELVE_HOURS_MS = 12 * 60 * 60 * 1000;
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;

function resolveChaserDelay(envVal, defaultMs) {
  if (envVal !== undefined && envVal !== null && envVal !== '') {
    const val = Number(envVal);
    if (!isNaN(val) && val >= 0) {
      return val;
    }
  }
  return defaultMs;
}

/**
 * RFQ chaser message delays in milliseconds.
 * Defaults to 5m (SMS), 6h (Call), 12h (WhatsApp), 24h (Email) when env vars are unset.
 */
const CHASER_DELAYS = {
  SMS_MS: resolveChaserDelay(process.env.CHASER_SMS_DELAY_MS, FIVE_MINUTES_MS),
  CALL_MS: resolveChaserDelay(process.env.CHASER_CALL_DELAY_MS, SIX_HOURS_MS),
  WHATSAPP_MS: resolveChaserDelay(process.env.CHASER_WHATSAPP_DELAY_MS, TWELVE_HOURS_MS),
  EMAIL_MS: resolveChaserDelay(process.env.CHASER_EMAIL_DELAY_MS, TWENTY_FOUR_HOURS_MS),
};

/**
 * IST (Asia/Kolkata, UTC+05:30) business window for AI Voice Call (+6h) and WhatsApp (+12h) follow-ups.
 * Counts only minutes inside 09:00 AM - 09:00 PM IST.
 */
const FOLLOW_UP_BUSINESS_HOURS = {
  IST_UTC_OFFSET_MINUTES: 5 * 60 + 30,
  OPEN_MINUTE_OF_DAY: 9 * 60,
  CLOSE_MINUTE_OF_DAY: 21 * 60,
};

const ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL = 'notifications';

/**
 * Returns the configured notifications sender mailbox from environment variables.
 * Never hardcodes email addresses — reads NOTIFICATIONS_EMAIL_ADDRESS,
 * NOTIFICATIONS_GMAIL_SENDER_EMAIL, or OTP_GMAIL_SENDER_EMAIL.
 * @param {NodeJS.ProcessEnv} [env=process.env]
 * @returns {string}
 */
function getConfiguredNotificationsMailbox(env = process.env) {
  const src = env && typeof env === 'object' ? env : {};
  return String(
    src.NOTIFICATIONS_EMAIL_ADDRESS ||
    src.NOTIFICATIONS_GMAIL_SENDER_EMAIL ||
    src.OTP_GMAIL_SENDER_EMAIL ||
    ''
  ).trim();
}

const PRESENCE_ONLINE_THRESHOLD_MS = 10 * 60 * 1000;
const PRESENCE_MIN_WRITE_INTERVAL_MS = 2 * 60 * 1000;
const VENDOR_PRESENCE_MAX_IDENTIFIERS = 100;
const VENDOR_PRESENCE_VENDOR_ID_MAX_LENGTH = 64;

// ==============================================================================
// SMS DLT TEMPLATE REGISTRY
// ==============================================================================
// Registered templates on sendmsg.in / TRAI DLT portal.
//
// Template Name      : RFQ_Notification_Seller_Service
// Reference Number   : 11-2WNNMUNY6YY1
// SMSGID             : 1777179076323440961
// Approved Text      : RFQ Alert {#alp#}: You are invited to bid for {#alp#}. Submit quote : {#urg#} - Team Procucev.
// Variables          : {#alp#}, {#alp#}, {#urg#} → rfqNumber, rfqTitle, bidUrl
//
// Buyer Quote Matrix Template:
// Reference Number   : 11-44JHMUY9DRFC
// Template Id / SMSGID: 1777179138668879258
// Header             : PROCUC
// Approved Text      : RFQ Update: 48-hour bidding window for {#alp#} is completed. Quotation matrix is ready with {#num#} quotes. Review now: {#urg#} - Team Procucev.
// Variables          : {#alp#}, {#num#}, {#urg#} → rfqLabel, quotesCount, matrixLink
//
// OTP Template       : DLT ID 1102294821 (TRANSACTIONAL)
const SMS_DLT_TEMPLATES = {
  RFQ_CHASER: {
    NAME: 'RFQ_Notification_Seller_Service',
    REFERENCE_NUMBER: '11-2WNNMUNY6YY1',
    SMSGID: process.env.SMS_GATEWAY_RFQ_SMSGID || '1777179076323440961',
    CATEGORY: 'SERVICE_IMPLICIT',
    // Exact approved template text — static parts must match character-for-character.
    TEMPLATE: 'RFQ Alert {#alp#}: You are invited to bid for {#alp#}. Submit quote : {#urg#} - Team Procucev.',
    VARIABLES: ['rfqNumber', 'rfqTitle', 'bidUrl'],
    VARIABLE_TYPES: ['alp', 'alp', 'urg'],
    // Keep the registered quotation URL; an unregistered URL shortener can fail DLT validation.
    URL_SHORTENING: false,
  },
  OTP: {
    NAME: 'OTP_Procucev_GMT',
    SMSGID: process.env.SMS_GATEWAY_SMSGID || '1102294821',
    CATEGORY: 'TRANSACTIONAL',
    TEMPLATE: 'OTP for registering your access to Get My quoTe (GMT): {#var#}. Valid for 5 mins. Do not share. - Team Procucev.',
    VARIABLES: ['otp'],
  },
  BUYER_BIDS_UNLOCKED: {
    NAME: 'Buyer_Quote_Matrix_Ready',
    REFERENCE_NUMBER: '11-44JHMUY9DRFC',
    SMSGID: process.env.SMS_GATEWAY_BUYER_UNLOCKED_SMSGID || '1777179138668879258',
    CATEGORY: 'SERVICE_IMPLICIT',
    HEADER: 'PROCUC',
    TEMPLATE: 'RFQ Update: 48-hour bidding window for {#alp#} is completed. Quotation matrix is ready with {#num#} quotes. Review now: {#urg#} - Team Procucev.',
    VARIABLES: ['rfqLabel', 'quotesCount', 'matrixLink'],
    VARIABLE_TYPES: ['alp', 'num', 'urg'],
    URL_SHORTENING: false,
  },
  ACTION_CENTER_COMM: {
    NAME: 'Action_Center_Alert',
    REFERENCE_NUMBER: '11-ACCOMM-2026',
    SMSGID: process.env.SMS_GATEWAY_ACTION_CENTER_SMSGID || '1777179138668879299',
    CATEGORY: 'SERVICE_IMPLICIT',
    HEADER: 'PROCUC',
    TEMPLATE: 'Procucev Alert for {#alp#}: {#alp#}. Details: {#urg#} - Team Procucev.',
    VARIABLES: ['recipientName', 'alertMessage', 'linkUrl'],
    VARIABLE_TYPES: ['alp', 'alp', 'urg'],
    URL_SHORTENING: false,
  },
};

const ACTION_CENTER_CHANNELS = ['EMAIL', 'SMS', 'BOTH'];
const ACTION_CENTER_ENTITY_TYPES = [
  'internal_task',
  'ticket',
  'approval',
  'buyer_dossier',
  'supplier_dossier',
  'payment_due',
  'registration',
];
const ACTION_CENTER_COMM_STATUSES = ['Pending', 'Dispatched', 'Delivered', 'Failed', 'Acknowledged'];

/**
 * Mapping between buyer subscription plans and their corresponding RFQ sourcing / version mode.
 * - version_1: mode_1 (Version 1: Client Roster Sourcing Plan)
 * - version_2: mode_2 (Version 2: Hybrid Sourcing Plan)
 * - version_3: mode_3 (Version 3: AI Autonomous Sourcing Plan)
 */
const BUYER_SUBSCRIPTION_TO_SOURCING_MODE = {
  version_0: 'mode_0',
  mode_0: 'mode_0',
  v0: 'mode_0',
  version_1: 'mode_1',
  version_2: 'mode_2',
  version_3: 'mode_3',
  v1: 'mode_1',
  v2: 'mode_2',
  v3: 'mode_3',
  mode_1: 'mode_1',
  mode_2: 'mode_2',
  mode_3: 'mode_3',
};

/**
 * Helper to unwrap raw JSON payload from D1/Postgres database rows if present.
 */
function unwrapAccountData(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (obj.raw) {
    if (typeof obj.raw === 'string') {
      try {
        const parsed = JSON.parse(obj.raw);
        return { ...parsed, ...obj };
      } catch (error) {
        logger.warn('Buyer account raw payload was not valid JSON', {
          error,
          operation: 'unwrap-account-data',
        }, 'CONFIG_CONSTANTS');
      }
    } else if (typeof obj.raw === 'object') {
      return { ...obj.raw, ...obj };
    }
  }
  return obj;
}

const BUYER_TRIAL_TRANSACTION_TYPE = 'TRIAL_GRANTED';
const BUYER_TRIAL_GRANTED_DESCRIPTION = 'TRIAL_GRANTED: {days} Days Unlimited Trial';

function normalizeTrialBoundaryToIso(rawVal, isEnd = false) {
  if (rawVal === null || rawVal === undefined) return null;
  const str = String(rawVal).trim();
  if (!str) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return new Date(`${str}T${isEnd ? '23:59:59.999' : '00:00:00.000'}+05:30`).toISOString();
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?$/.test(str)) {
    const normalized = str.replace(' ', 'T');
    return new Date(`${normalized}+05:30`).toISOString();
  }
  const parsed = new Date(str);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function getActiveTrialModes(account, nowMs = Date.now()) {
  const data = unwrapAccountData(account);
  if (!data || typeof data !== 'object') return [];
  const rawActive = data.trialActive ?? data.trial_active;
  if (rawActive !== true && rawActive !== 1 && rawActive !== '1' && rawActive !== 'true') {
    return [];
  }
  const trialStartIso = normalizeTrialBoundaryToIso(data.trialStartDate || data.trial_start_date, false);
  if (data.trialStartDate || data.trial_start_date) {
    if (!trialStartIso) return [];
    const startTime = new Date(trialStartIso).getTime();
    if (!Number.isFinite(startTime) || startTime > nowMs) return [];
  }
  const trialEndIso = normalizeTrialBoundaryToIso(data.trialEndDate || data.trial_end_date, true);
  if (!trialEndIso) return [];
  const endTime = new Date(trialEndIso).getTime();
  if (!Number.isFinite(endTime) || endTime <= nowMs) return [];

  const rawModes = data.trialModes ?? data.trial_modes;
  if (Array.isArray(rawModes) && rawModes.length > 0) {
    const normalized = rawModes.map((m) => normalizeSourcingMode(m)).filter(Boolean);
    if (normalized.length > 0) return Array.from(new Set(normalized));
  }
  const singleModeRaw = data.trialMode || data.trial_mode || data.trialTier || data.trial_tier;
  if (singleModeRaw) {
    const normalized = normalizeSourcingMode(singleModeRaw);
    if (normalized) return [normalized];
  }
  return [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3];
}

/**
 * Check if an account has an active trial period based on canonical trialStartDate/trialEndDate,
 * strict trialActive flag (true/1 only), and optional requested sourcing mode.
 */
function isTrialActive(account, requestedMode = null, nowMs = Date.now()) {
  const activeModes = getActiveTrialModes(account, nowMs);
  if (activeModes.length === 0) return false;
  if (!requestedMode) return true;
  const normalizedRequested = normalizeSourcingMode(requestedMode);
  return Boolean(normalizedRequested && activeModes.includes(normalizedRequested));
}

function isBuyerSubscriptionExpired(account, nowMs = Date.now()) {
  const data = unwrapAccountData(account);
  if (!data || typeof data !== 'object') return false;
  const status = String(data.subscriptionStatus || data.status || '').trim().toLowerCase();
  if (status === 'expired' || status === 'inactive') return true;
  const expiry = data.subscriptionExpiry || data.expiresAt;
  if (expiry) {
    const expiryMs = new Date(expiry).getTime();
    if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return true;
  }
  return false;
}

function canonicalPaidBuyerPlanKey(rawPlan) {
  const normalized = String(rawPlan || '').trim().toLowerCase();
  if (!normalized) return null;
  if (['version_1', 'v1', 'mode_1'].includes(normalized)) return 'version_1';
  if (['version_2', 'v2', 'mode_2'].includes(normalized)) return 'version_2';
  if (['version_3', 'v3', 'mode_3'].includes(normalized)) return 'version_3';
  if (normalized === 'unlimited') return 'unlimited';
  return null;
}

function resolveActivePaidBuyerPlan(account, nowMs = Date.now()) {
  const data = unwrapAccountData(account);
  if (!data || typeof data !== 'object') return null;
  if (isBuyerSubscriptionExpired(data, nowMs)) return null;

  const directPlan = canonicalPaidBuyerPlanKey(data.subscriptionPlan || data.plan || data.activeSubscription);
  if (directPlan) return directPlan;

  if (Array.isArray(data.subscriptions) && data.subscriptions.length > 0) {
    const activePlans = data.subscriptions
      .filter((sub) => {
        if (!sub) return false;
        const subStatus = String(sub.status || '').trim().toLowerCase();
        if (subStatus === 'expired' || subStatus === 'inactive' || sub.active === false) return false;
        const subExpiry = sub.expiresAt || sub.expiryDate || sub.validUntil;
        if (subExpiry) {
          const ms = new Date(subExpiry).getTime();
          if (Number.isFinite(ms) && ms <= nowMs) return false;
        }
        return true;
      })
      .map((sub) => canonicalPaidBuyerPlanKey(sub.plan || sub.subscriptionPlan || sub.id))
      .filter(Boolean);

    if (activePlans.includes('unlimited')) return 'unlimited';
    if (activePlans.includes('version_3')) return 'version_3';
    if (activePlans.includes('version_2')) return 'version_2';
    if (activePlans.includes('version_1')) return 'version_1';
  }
  return null;
}

/**
 * Check if a buyer account has database-configured unlimited RFQ creation access
 * independent of time-bound trial overrides.
 */
function hasExplicitUnlimitedRfqAccess(account, nowMs = Date.now()) {
  const data = unwrapAccountData(account);
  if (!data || typeof data !== 'object') return false;
  if (
    data.unlimitedRfqAccess === true ||
    data.unlimitedAccess === true ||
    data.isUnlimited === true
  ) {
    return true;
  }
  return (
    String(data.subscriptionPlan || '').trim().toLowerCase() === 'unlimited' &&
    !isBuyerSubscriptionExpired(data, nowMs)
  );
}

/**
 * Check if a buyer account has database-configured unlimited RFQ creation access.
 * Reads database-level flags without hardcoding any identity credentials.
 * Automatically grants time-based unlimited RFQ access while a trial period is active.
 */
function hasUnlimitedRfqAccess(account) {
  return hasExplicitUnlimitedRfqAccess(account) || isTrialActive(account);
}

/**
 * Check if a vendor account has database-configured unlimited quote submission access.
 * Reads database-level flags without hardcoding any identity credentials.
 */
function hasUnlimitedQuoteAccess(vendor) {
  const data = unwrapAccountData(vendor);
  if (!data || typeof data !== 'object') return false;
  return Boolean(
    data.unlimitedQuoteSubmissions === true ||
    data.unlimitedQuotes === true ||
    data.unlimitedAccess === true ||
    data.isUnlimited === true ||
    String(data.subscriptionPlan || '').trim().toLowerCase() === 'unlimited'
  );
}

/**
 * Check if a vendor account has database-configured unlimited RFQ download access.
 * Reads database-level flags without hardcoding any identity credentials.
 */
function hasUnlimitedDownloadAccess(vendor) {
  const data = unwrapAccountData(vendor);
  if (!data || typeof data !== 'object') return false;
  return Boolean(
    data.unlimitedRfqDownloads === true ||
    data.unlimitedDownloads === true ||
    data.unlimitedAccess === true ||
    data.isUnlimited === true ||
    String(data.subscriptionPlan || '').trim().toLowerCase() === 'unlimited'
  );
}

/**
 * Entitled sourcing modes per subscription plan tier.
 */
const SUBSCRIPTION_MODE_ENTITLEMENTS = {
  free_trial: ['mode_0'],
  version_0: ['mode_0'],
  v0: ['mode_0'],
  version_1: ['mode_0', 'mode_1'],
  version_2: ['mode_0', 'mode_1', 'mode_2'],
  version_3: ['mode_0', 'mode_1', 'mode_2', 'mode_3'],
  unlimited: ['mode_0', 'mode_1', 'mode_2', 'mode_3'],
};

/**
 * Computes sourcing modes allowed during RFQ creation without mutating plan display.
 * - Explicit unlimited / active unexpired paid plan: base paid tier union active trial modes
 *   (leftover free credits never widen an active paid tier).
 * - free_trial / unpaid / expired paid plan:
 *   - remainingFreeRFQs > 0 -> all modes (mode_0..mode_3)
 *   - remainingFreeRFQs <= 0 -> mode_0 union active trial modes
 */
function getEntitledRfqCreationModes(account, nowMs = Date.now()) {
  const data = unwrapAccountData(account);
  if (!data || typeof data !== 'object') return [RFQ_MODES.MODE_0];
  if (hasExplicitUnlimitedRfqAccess(data, nowMs)) {
    return [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3];
  }

  const trialModes = getActiveTrialModes(data, nowMs);
  const activePaidPlan = resolveActivePaidBuyerPlan(data, nowMs);
  if (activePaidPlan) {
    const baseModes = SUBSCRIPTION_MODE_ENTITLEMENTS[activePaidPlan] || [RFQ_MODES.MODE_0];
    return trialModes.length > 0
      ? Array.from(new Set([...baseModes, ...trialModes]))
      : [...baseModes];
  }

  let remaining = 0;
  if (data.remainingFreeRFQs === undefined) {
    const hasPaidPlanString = Boolean(
      canonicalPaidBuyerPlanKey(data.subscriptionPlan || data.plan || data.activeSubscription)
    );
    remaining = hasPaidPlanString ? 0 : BUYER_FREE_TRIAL_RFQ_CREDITS;
  } else if (data.remainingFreeRFQs !== null) {
    const parsed = Number(data.remainingFreeRFQs);
    remaining = Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
  }

  if (remaining > 0) {
    return [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3];
  }
  return Array.from(new Set([RFQ_MODES.MODE_0, ...trialModes]));
}

/**
 * Resolves the RFQ version / sourcing mode based upon the subscription of the buyer.
 * Defaults to INGESTED_SOURCING_MODE ('mode_2') for free starter trial / unselected plan.
 *
 * @param {Object|string|null|undefined} buyerAccountOrPlan - Buyer account object or subscription plan string
 * @param {string} [preferredMode] - Optional requested mode
 * @returns {string} Sourcing mode ('mode_0' | 'mode_1' | 'mode_2' | 'mode_3')
 */
function resolveBuyerSourcingMode(buyerAccountOrPlan, preferredMode = null) {
  let plan = null;
  let subscriptions = [];
  let isExpired = false;
  let isInactive = false;
  let remainingFreeRFQs = undefined;

  if (typeof buyerAccountOrPlan === 'object' && buyerAccountOrPlan !== null) {
    // Database-level unlimited access bypasses subscription restrictions
    if (hasUnlimitedRfqAccess(buyerAccountOrPlan)) {
      const requestedMode = (preferredMode || buyerAccountOrPlan.sourcingMode || buyerAccountOrPlan.sourcing_mode || '').trim().toLowerCase();
      const normalizedPreferred = normalizeSourcingMode(requestedMode);
      const isTrueUnlimited =
        buyerAccountOrPlan.unlimitedRfqAccess === true ||
        buyerAccountOrPlan.unlimitedAccess === true ||
        buyerAccountOrPlan.isUnlimited === true ||
        String(buyerAccountOrPlan.subscriptionPlan || '').trim().toLowerCase() === 'unlimited';
      if (isTrueUnlimited) {
        if (normalizedPreferred) return normalizedPreferred;
        return 'mode_3';
      }
      const trialModes = getActiveTrialModes(buyerAccountOrPlan);
      if (trialModes.length > 0) {
        if (normalizedPreferred && trialModes.includes(normalizedPreferred)) return normalizedPreferred;
        return trialModes[trialModes.length - 1];
      }
    }

    plan = buyerAccountOrPlan.subscriptionPlan || buyerAccountOrPlan.activeSubscription || null;
    remainingFreeRFQs = buyerAccountOrPlan.remainingFreeRFQs;
    if (Array.isArray(buyerAccountOrPlan.subscriptions)) {
      subscriptions = buyerAccountOrPlan.subscriptions;
    }
    const status = String(buyerAccountOrPlan.subscriptionStatus || buyerAccountOrPlan.status || '').toLowerCase();
    if (status === 'expired' || status === 'inactive') {
      isExpired = true;
    }
    const expiry = buyerAccountOrPlan.subscriptionExpiry || buyerAccountOrPlan.expiresAt;
    if (expiry && !isNaN(new Date(expiry).getTime()) && new Date(expiry).getTime() < Date.now()) {
      isExpired = true;
    }
  } else if (typeof buyerAccountOrPlan === 'string') {
    plan = buyerAccountOrPlan;
  }

  // Handle multiple active subscriptions (V3 > V2 > V1 > V0)
  if (Array.isArray(subscriptions) && subscriptions.length > 0) {
    const activeSubs = subscriptions.filter((sub) => {
      if (!sub) return false;
      const subStatus = String(sub.status || '').toLowerCase();
      if (subStatus === 'expired' || subStatus === 'inactive' || sub.active === false) return false;
      const subExpiry = sub.expiresAt || sub.expiryDate || sub.validUntil;
      if (subExpiry && !isNaN(new Date(subExpiry).getTime()) && new Date(subExpiry).getTime() < Date.now()) {
        return false;
      }
      return true;
    });

    if (activeSubs.length > 0) {
      const activePlans = activeSubs.map((s) => String(s.plan || s.subscriptionPlan || s.id || '').trim().toLowerCase());
      if (activePlans.some((p) => p === 'unlimited' || p === 'version_3' || p === 'v3' || p === 'mode_3')) {
        return 'mode_3';
      }
      if (activePlans.some((p) => p === 'version_2' || p === 'v2' || p === 'mode_2')) {
        return 'mode_2';
      }
      if (activePlans.some((p) => p === 'version_1' || p === 'v1' || p === 'mode_1')) {
        return 'mode_1';
      }
      if (activePlans.some((p) => p === 'version_0' || p === 'v0' || p === 'mode_0')) {
        return 'mode_0';
      }
    }
  }

  // Expired or inactive subscriptions are not considered; default to mode_0
  if (isExpired || isInactive) {
    return 'mode_0';
  }

  // Check single active subscription
  if (typeof plan === 'string') {
    const normalized = plan.trim().toLowerCase();
    if (normalized === 'unlimited') {
      return 'mode_3';
    }
    if (['version_1', 'v1', 'mode_1'].includes(normalized)) {
      return 'mode_1';
    }
    if (['version_2', 'v2', 'mode_2'].includes(normalized)) {
      return 'mode_2';
    }
    if (['version_3', 'v3', 'mode_3'].includes(normalized)) {
      return 'mode_3';
    }
    if (['version_0', 'v0', 'mode_0'].includes(normalized)) {
      return 'mode_0';
    }
  }

  // No active V1/V2/V3 subscription -> default automatically to mode_0 (V0)
  return 'mode_0';
}

/** Connection state reported to the gateway panel. */
const EMAIL_GATEWAY_STATE = {
  ACTIVE_LISTENING: 'ACTIVE_LISTENING',
  CONNECTION_ERROR: 'CONNECTION_ERROR',
  SWITCHED_OFF: 'SWITCHED_OFF',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
};

/**
 * Ports that belong to sending mail, not reading it.
 *
 * Pointing the gateway at 587 (SMTP submission) with implicit TLS on is what
 * produced `SSL routines::wrong version number`: 587 opens in plaintext and
 * upgrades via STARTTLS, so a TLS ClientHello gets a plaintext SMTP greeting
 * back. Detected explicitly rather than left to fail at the socket.
 */
const EMAIL_GATEWAY_SMTP_PORTS = [25, 465, 587, 2525];

/** Buyer-facing detail recorded against each considered message. */
const EMAIL_GATEWAY_MESSAGES = {
  // Configuration faults, named precisely because the underlying socket error is
  // unreadable to anyone who has not seen it before.
  SMTP_HOST_CONFIGURED:
    'EMAIL_GATEWAY_HOST is set to {host}, which is a mail sending server. The gateway reads a mailbox, so it needs an IMAP host — use imap.gmail.com for Gmail or outlook.office365.com for Microsoft 365.',
  SMTP_PORT_CONFIGURED:
    'EMAIL_GATEWAY_PORT is {port}, which is a mail sending port. IMAP uses 993 with EMAIL_GATEWAY_SECURE=true, or 143 with EMAIL_GATEWAY_SECURE=false.',
  TLS_VERSION_MISMATCH:
    'The mail server answered without TLS, so the connection was refused. This is almost always the wrong host or port: IMAP is 993 with EMAIL_GATEWAY_SECURE=true, or 143 with EMAIL_GATEWAY_SECURE=false. Check EMAIL_GATEWAY_HOST is an IMAP host and not an SMTP one.',
  AUTH_REJECTED:
    'The mail server rejected the credentials. For Gmail, IMAP must be enabled in Settings > Forwarding and POP/IMAP, and EMAIL_GATEWAY_PASSWORD must be an App Password rather than the account password.',
  HOST_UNRESOLVED:
    'EMAIL_GATEWAY_HOST could not be resolved. Check the hostname for a typo and that this machine has DNS and outbound network access.',
  HOST_UNREACHABLE:
    'The mail server did not accept a connection on that port. Check EMAIL_GATEWAY_PORT and that outbound IMAP is not blocked by a firewall.',
  CERTIFICATE_REJECTED:
    'The mail server presented a certificate that could not be verified. Confirm EMAIL_GATEWAY_HOST matches the certificate, and do not disable TLS to work around it.',
  CONNECTION_FAILED_FALLBACK:
    'The mailbox could not be reached. Check EMAIL_GATEWAY_HOST, EMAIL_GATEWAY_PORT and the credentials, then try again.',
  NOT_CONFIGURED:
    'The email gateway is not configured. Set EMAIL_GATEWAY_HOST, EMAIL_GATEWAY_USER and EMAIL_GATEWAY_PASSWORD in backend/.env to connect a mailbox.',
  DISABLED: 'The email gateway is switched off. Set EMAIL_GATEWAY_ENABLED=true to start watching the mailbox.',
  ALREADY_STARTED: 'The email gateway is already watching the mailbox.',
  POLL_ALREADY_RUNNING: 'A mailbox check is already in progress.',
  ALREADY_PROCESSED: 'ALREADY_PROCESSED',
  SENDER_MISSING: 'The message carried no sender address, so it could not be attributed to a buyer account.',
  SENDER_NOT_LISTED:
    'The sender {address} is not on EMAIL_GATEWAY_ALLOWED_SENDERS, so the requisition was not raised.',
  DOMAIN_NOT_LISTED:
    'The domain {domain} is not on EMAIL_GATEWAY_ALLOWED_DOMAINS, so the requisition was not raised.',
  // The baseline rule: without an owning account an RFQ has no buyerAccountId and
  // would not appear on any dashboard, so this is a functional bar as well as a
  // security one.
  SENDER_NO_ACCOUNT:
    'No buyer account is registered against {address}. Add it as a buyer account before requisitions from that address can be raised.',
  TRUSTED_FORWARDER_NO_CC_BUYER:
    'Trusted forwarder {address} did not include a valid buyer email in CC, so no RFQ was raised.',
  PREPARE_REFUSED: 'The message could not be read for extraction ({status}).',
  EXTRACTION_FAILED: 'AI extraction produced no line items ({status}).',
  NO_ITEMS_ACCEPTED: 'No usable procurement line items were found in the message.',
  LINE_ITEMS_EXCEED_LIMIT: 'Maximum {max} line items per RFQ exceeded (received {count}).',
  INGESTED_DETAIL: 'Raised with {count} line item(s), {needsReview} needing category review.',
  QUOTE_INGESTED_DETAIL: 'Vendor quotation for RFQ {rfqNumber} successfully ingested from email ({vendorName}).',
  QUOTE_VALIDATION_FAILED_DETAIL: 'Vendor quotation for RFQ {rfqNumber} from {vendorName} failed validation: {reason}.',
  QUOTE_ACK_SUBJECT: 'Quotation Received – RFQ {rfqNumber}',
  QUOTE_FAILURE_SUBJECT: 'Action Required – Quotation Could Not Be Processed for RFQ {rfqNumber}',
  VENDOR_ISSUE_REPLY_REASON:
    'Quotation creation has failed and no bid was generated because your email contains an issue or clarification query regarding the RFQ.',
  INVALID_RFQ_REFERENCED: 'The referenced RFQ {rfqNumber} was not found in the system.',
  VENDOR_NOT_FOUND_FOR_QUOTE: 'No vendor profile found for sender {address}.',
  VENDOR_GATEWAY_REQUIRES_RFQ: 'Vendor email gateway only processes quotation replies for existing RFQs.',
  SKIPPED_NON_BUYER_MAILBOX: 'Email was not addressed directly to the buyer RFQ mailbox and was skipped.',
  VENDOR_MISSING_RFQ_REFERENCE: 'Email from registered vendor {address} did not include a resolvable RFQ reference; buyer RFQ creation was blocked.',
  VENDOR_NOT_INVITED_TO_RFQ: 'Vendor {address} was not invited to RFQ {rfqNumber}.',
  VENDOR_INVITE_PORTAL_REDIRECT_DETAIL:
    'Reply to network invitation mailbox for RFQ {rfqNumber} declined for email quoting; portal submission link dispatched to {address}.',
  VENDOR_INVITE_NO_RFQ:
    'Network invitation mailbox requires a valid RFQ reference and only accepts quote submissions through the Procucev portal.',
  EXISTING_VENDOR_BLOCKED: 'This sender address belongs to a vendor account and cannot create buyer RFQs.',
  CREDITS_EXHAUSTED_DETAIL: 'Quotation email from {vendorName} for RFQ {rfqNumber} acknowledged: 5 free quotation credits exhausted. Subscription upgrade email sent.',
  CREDITS_EXHAUSTED_SUBJECT: 'Action Required – Upgrade Plan to Submit Quotation for RFQ {rfqNumber}',
  // Gemini being rate-limited, erroring or unconfigured says nothing about the
  // email itself, so it is retried rather than recorded as "no line items".
  EXTRACTION_RETRYABLE: 'AI extraction is temporarily unavailable ({status}); the message will be retried.',
  EXTRACTION_GAVE_UP: 'AI extraction was still unavailable ({status}) after the final retry, so no RFQ was raised.',
  RFQ_CREDITS_EXHAUSTED_DETAIL:
    'Free trial RFQ credits exhausted ({remaining} left, {needed} needed), so no RFQ was raised. Buyer notified.',
};

const EMAIL_GATEWAY_DELIVERY_KIND = Object.freeze({
  BUYER_CREDENTIALS: 'BUYER_CREDENTIALS',
  RFQ_NOT_CREATED: 'RFQ_NOT_CREATED',
  VENDOR_CREDITS_EXHAUSTED: 'VENDOR_CREDITS_EXHAUSTED',
  VENDOR_QUOTE_FAILURE: 'VENDOR_QUOTE_FAILURE',
  VENDOR_PORTAL_REDIRECT: 'VENDOR_PORTAL_REDIRECT',
  VENDOR_INVITE_PORTAL_REDIRECT: 'VENDOR_INVITE_PORTAL_REDIRECT',
  BUYER_UNAUTHORIZED_SENDER: 'BUYER_UNAUTHORIZED_SENDER',
  VENDOR_UNAUTHORIZED_SENDER: 'VENDOR_UNAUTHORIZED_SENDER',
  VENDOR_QUOTE_ACK: 'VENDOR_QUOTE_ACK',
  VENDOR_INQUIRY_ACK: 'VENDOR_INQUIRY_ACK',
  BUYER_QUOTE_RECEIVED: 'BUYER_QUOTE_RECEIVED',
  BUYER_PROFILE_COMPLETION_REMINDER: 'BUYER_PROFILE_COMPLETION_REMINDER',
});

const VENDOR_INVITE_PORTAL_REDIRECT_NOTIFICATION = Object.freeze({
  SUBJECT: 'Portal Submission Required – Download & Quote RFQ #{rfqNumber} in Procucev',
  SUBJECT_FALLBACK: 'Portal Submission Required – Submit Your Quotation in Procucev',
  HEADLINE: 'PROCUCEV ENTERPRISE',
  SUBLINE: 'Submit Your Quotation in the Portal',
  BUTTON_REGISTERED: 'Download RFQ & Submit Quote in Portal',
  BUTTON_UNREGISTERED: 'Activate Account, Download RFQ & Quote in Portal',
  PORTAL_ONLY_NOTICE:
    'Direct email quotation replies are not enabled for Procucev Network invitations. No quotation or bid has been recorded from your email reply.',
  PORTAL_ACTION_INSTRUCTION:
    'Please open the Procucev Vendor Portal using the link below to download the complete RFQ specifications and submit your quotation directly.',
});

const VENDOR_CM_ONBOARDING_NOTIFICATION = Object.freeze({
  SUBJECT: '[Action Required] Welcome to Procucev – Your Vendor Account Login Credentials',
  HEADLINE: 'PROCUCEV ENTERPRISE',
  SUBLINE: 'Category Manager Supplier Onboarding & Credentials',
  DEFAULT_ORGANIZATION_NAME: 'Procucev Category Management',
  CHANGE_PASSWORD_NOTE:
    'Please sign in at the portal link above and change your temporary password immediately after logging in.',
});

/**
 * Notice sent to a registered buyer whose RFQ email did not become an RFQ.
 * Without it the buyer only ever hears back on success, so a failure looked
 * the same as "still processing".
 */
const RFQ_NOT_CREATED_NOTIFICATION = {
  SUBJECT: 'Action Required – Your RFQ Email Could Not Be Processed',
  HEADLINE: 'PROCUCEV ENTERPRISE',
  SUBLINE: 'RFQ Not Created',
  REASONS: {
    NO_LINE_ITEMS:
      'We could not find any procurement line items in your email. Please list each item with its description, quantity and unit, in the email body or an attached document.',
    TOO_MANY_LINE_ITEMS:
      'Your email contained {count} line items, but an emailed RFQ can carry at most {max}. Please split the requirement across several emails, or raise it on the Buyer Portal.',
    CREDITS_EXHAUSTED:
      'Your free trial RFQ credits have been fully used. Upgrade to a paid plan to keep raising RFQs by email, or raise a V0 Free Starter RFQ on the Buyer Portal.',
    PROCESSING_FAILED:
      'We could not read your requirement because of a temporary problem on our side. Please resend the email in a little while, or raise the RFQ on the Buyer Portal.',
  },
};

/**
 * Default free RFQ credits granted to every vendor, subscribed or not. One
 * credit is consumed per new RFQ downloaded/quoted (re-downloads and quote
 * revisions on the same RFQ are free); once exhausted, a paid plan is needed.
 */
const VENDOR_FREE_CREDITS_LIMIT = 5;

const RFQ_DOWNLOAD_ERRORS = Object.freeze({
  VENDOR_NOT_FOUND: 'Vendor record not found.',
  VENDOR_STORAGE_MISSING: 'Vendor record not found in persistent storage.',
  RFQ_NOT_FOUND: 'RFQ {rfqId} not found.',
  UNAUTHORIZED: 'You do not have permission to access this RFQ.',
  CREDITS_EXHAUSTED: 'You have no free RFQ download credits available. Please upgrade your subscription to download this RFQ.',
  VENDOR_STORAGE_UNAVAILABLE: 'Vendor account storage is temporarily unavailable. Try the download again.',
  UNLOCK_STORAGE_UNAVAILABLE: 'The RFQ download could not be recorded safely. Please retry in a moment.',
  UNKNOWN_FAILURE: 'The RFQ download could not be authorized or recorded. Please retry.',
});

const RFQ_CREATION_ERRORS = Object.freeze({
  TITLE_REQUIRED: 'An RFQ needs a title before it can be created. Enter a title and submit again.',
  GATEWAY_ADDRESS_NOT_CONFIGURED: 'This RFQ asks for an intake mailbox notification, but no gateway address is configured, so the RFQ was not created. Set EMAIL_GATEWAY_ADDRESS on the backend and retry.',
  FREE_CREDITS_EXHAUSTED: `Your ${BUYER_FREE_TRIAL_RFQ_CREDITS} free trial RFQ credits for V1/V2/V3 have been fully used. Upgrade to a paid plan to raise more V1/V2/V3 RFQs, or continue using V0 Free Starter for Procucev Network RFQs.`,
});

const RFQ_INQUIRY_MESSAGES = Object.freeze({
  VENDOR_REPLY_FORBIDDEN:
    'Only the buyer or a category manager can reply to a vendor inquiry. To add to your question, post a new message on it instead.',
});

const RFQ_NOTIFICATION_MESSAGES = Object.freeze({
  VENDOR_CATEGORY_UPDATE_EMAIL_QUEUED:
    'The vendor category update request is saved and queued. Delivery will retry automatically if the email provider is unavailable.',
  VENDOR_CATEGORY_UPDATE_EMAIL_SENT:
    'The email provider accepted the vendor category update request.',
  VENDOR_CATEGORY_UPDATE_EMAIL_UNCONFIRMED:
    'The vendor category update email was not confirmed as sent. Retry shortly; the provider may have accepted the message before the response was lost.',
  VENDOR_CATEGORY_UPDATE_EMAIL_PROVIDER_UNAVAILABLE:
    'Unable to deliver the vendor category update email right now because outbound mail provider authentication is unavailable or cooling down. Please refresh mail credentials and retry.',
  BACKGROUND_EMAIL_PROVIDER_NOT_ACCEPTED: 'The email provider did not confirm acceptance.',
});

const RFQ_NOTIFICATION_ERROR_CODES = Object.freeze({
  EMAIL_DELIVERY_NOT_ACCEPTED: 'EMAIL_DELIVERY_NOT_ACCEPTED',
});

/** Notification email content for vendor credit exhaustion */
const VENDOR_CREDITS_EXHAUSTED_NOTIFICATION = {
  SUBJECT: `Action Required – ${VENDOR_FREE_CREDITS_LIMIT} Free Quotation Credits Exhausted for RFQ #{rfqNumber}`,
  HEADLINE: 'PROCUCEV ENTERPRISE',
  SUBLINE: 'Free Quotation Credits Exhausted',
  EXHAUSTION_MESSAGE: `Your ${VENDOR_FREE_CREDITS_LIMIT} free RFQ quotation credits have been fully utilized.`,
  UPGRADE_BUTTON_LABEL: 'Click Here to Go to Portal and Upgrade Plan',
  REASSURANCE: 'Your quotation has not been submitted yet. To continue submitting quotations and have your bids evaluated by buyers, please upgrade your subscription plan on the vendor portal.',
};

/** Notification email content for unauthorized email senders. */
const UNAUTHORIZED_BUYER_NOTIFICATION = {
  SUBJECT: 'Enterprise QUA - Buyer Registration Required',
  HEADLINE: 'PROCUCEV ENTERPRISE',
  SUBLINE: 'Buyer Registration Required',
};

/** RFQ creation acknowledgement notification sent to the buyer (Qua AI Email 2 Standard). */
const RFQ_ACKNOWLEDGEMENT_NOTIFICATION = {
  SUBJECT: 'Congratulations, RFQ {rfq_id} is live. Qua AI is on it',
  LEGACY_SUBJECT: 'Great news! Your requirement has been converted into RFQ #{rfqNumber}',
  HEADLINE: 'QUA AI AUTONOMOUS PROCUREMENT',
  SUBLINE: 'RFQ Creation Acknowledgement',
  SUPPORT_PHONE: '+91 8247722944',
  SUPPORT_EMAIL: 'info@procucev.com',
  TEAM_SIGNATURE: 'Team Qua AI\nProcucev Enterprise Solutions',
  QUOTES_TIMELINE: 'Suppliers start quoting within about 24 hours. Qua AI follows up with them and sends you the quotations side by side.',
  NEED_IT_FASTER: 'For any further questions or clarifications, please reach out to +91 8247722944/email to info@procucev.com',
  CLOSING: 'Next time, just email your requirement to RFQ@procucev.com again.',
};

/**
 * Qua AI 13 Transactional Email Templates Configuration
 */
const QUA_AI_EMAIL_TEMPLATES = {
  EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED: {
    id: 'EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED',
    number: 1,
    name: 'RFQ created from email, account auto-created',
    who: 'Unregistered buyer',
    trigger: 'An unknown email address writes to RFQ@procucev.com. Qua AI creates a profile with only the email address, creates the RFQ, then sends this email. Other profile details stay blank until the buyer provides them.',
    subject: 'Congratulations, your RFQ {rfq_id} is live on Qua AI',
  },
  EMAIL_2_RFQ_CREATED: {
    id: 'EMAIL_2_RFQ_CREATED',
    number: 2,
    name: 'RFQ created',
    who: 'Registered buyer',
    trigger: "A logged-in buyer creates an RFQ on the platform, or a registered buyer's email to RFQ@procucev.com is converted into an RFQ.",
    subject: 'Congratulations, RFQ {rfq_id} is live. Qua AI is on it',
  },
  EMAIL_3_NEW_RFQ_INTIMATION: {
    id: 'EMAIL_3_NEW_RFQ_INTIMATION',
    number: 3,
    name: 'New RFQ intimation',
    who: 'Unregistered vendor',
    trigger: 'Qua AI matches an RFQ to a supplier in the Procucev network who has no account yet.',
    subject: 'New buyer enquiry for {category}: quote by {quote_deadline}',
  },
  EMAIL_4_NEW_RFQ_TO_QUOTE: {
    id: 'EMAIL_4_NEW_RFQ_TO_QUOTE',
    number: 4,
    name: 'New RFQ to quote',
    who: 'Registered vendor',
    trigger: "A new RFQ matches the categories on a registered vendor's profile.",
    subject: 'New RFQ {rfq_id}: {rfq_title}, quotes close {quote_deadline}',
  },
  EMAIL_5_QUOTATIONS_READY_TO_COMPARE: {
    id: 'EMAIL_5_QUOTATIONS_READY_TO_COMPARE',
    number: 5,
    name: 'Quotations ready to compare',
    who: 'Buyer (registered or auto-created)',
    trigger: 'First quotation received on an RFQ, then a final digest when the quote deadline passes.',
    subject: '{quote_count} quotes in for RFQ {rfq_id}: compare now',
  },
  EMAIL_6_ACTIVATE_YOUR_ACCOUNT: {
    id: 'EMAIL_6_ACTIVATE_YOUR_ACCOUNT',
    number: 6,
    name: 'Activate your account',
    who: 'Unregistered buyer (account auto-created in Email 1)',
    trigger: 'No login 24 hours after Email 1; repeat once at 72 hours.',
    subject: 'Suppliers are waiting on RFQ {rfq_id}',
  },
  EMAIL_7_RFQ_NEEDS_MORE_INFORMATION: {
    id: 'EMAIL_7_RFQ_NEEDS_MORE_INFORMATION',
    number: 7,
    name: 'RFQ needs more information',
    who: 'Buyer (registered or unregistered)',
    trigger: "Qua AI can't confirm a quantity, specification, delivery location or attachment from the buyer's email or upload.",
    subject: 'One detail needed to send RFQ {rfq_id} to suppliers',
  },
  EMAIL_8_NO_QUOTES_YET: {
    id: 'EMAIL_8_NO_QUOTES_YET',
    number: 8,
    name: 'No quotes yet',
    who: 'Buyer',
    trigger: 'Zero quotes received 48 hours before the quote deadline.',
    subject: "RFQ {rfq_id}: let's get you more quotes",
  },
  EMAIL_9_QUOTE_DEADLINE_REMINDER: {
    id: 'EMAIL_9_QUOTE_DEADLINE_REMINDER',
    number: 9,
    name: 'Quote deadline reminder',
    who: 'Vendor (registered or unregistered)',
    trigger: "24 hours before the quote deadline, to vendors who were notified or viewed the RFQ but haven't quoted.",
    subject: '24 hours left to quote on {rfq_title}',
  },
  EMAIL_10_LOW_OR_ZERO_CREDITS: {
    id: 'EMAIL_10_LOW_OR_ZERO_CREDITS',
    number: 10,
    name: 'Low or zero credits',
    who: 'Registered vendor',
    trigger: 'Credit balance falls below 2, or the vendor tries to open an RFQ with zero credits.',
    subject: "You have {credit_balance} credits left: don't miss the next RFQ",
  },
  EMAIL_11_QUOTE_SUBMITTED: {
    id: 'EMAIL_11_QUOTE_SUBMITTED',
    number: 11,
    name: 'Quote submitted',
    who: 'Vendor',
    trigger: 'Vendor submits a quotation on an RFQ.',
    subject: 'Your quote for RFQ {rfq_id} has been received',
  },
  EMAIL_12_RFQ_REVISED_BUYER_QUESTION: {
    id: 'EMAIL_12_RFQ_REVISED_BUYER_QUESTION',
    number: 12,
    name: 'RFQ revised / buyer question',
    who: 'Vendor (notified on or quoted on the RFQ)',
    trigger: 'Buyer edits the RFQ (quantity, spec, date) or posts a clarification question.',
    subject: 'Update on RFQ {rfq_id}: please review',
  },
  EMAIL_13_COMPLETE_YOUR_PROFILE: {
    id: 'EMAIL_13_COMPLETE_YOUR_PROFILE',
    number: 13,
    name: 'Complete your profile',
    who: 'Unregistered vendor (received Email 3)',
    trigger: 'Profile not completed 48 hours after Email 3.',
    subject: 'Your RFQ for {category} closes {quote_deadline}',
  },
};

// Outcome messages for POST /api/transactional-emails/send. A message is reported as
// accepted only when the email provider accepted it.
const TRANSACTIONAL_EMAIL_MESSAGES = Object.freeze({
  ACCEPTED: 'Transactional email {templateId} was accepted by the email provider.',
  NOT_SENT: 'Transactional email {templateId} was not sent. Delivery status: {status}. No email provider accepted it.',
});

const QUA_AI_EMAIL_SUPPORT = {
  PHONE: '+91 8247722944',
  EMAIL: 'info@procucev.com',
  TEAM_SIGNATURE: 'Team Qua AI',
  COMPANY_NAME: 'Procucev Enterprise Solutions',
};

const VENDOR_QUOTE_SUPPORT_CC = (process.env.VENDOR_QUOTE_SUPPORT_CC || '')
  .split(',')
  .map((s) => s.trim())
  .filter((s) => s && !EXCLUDED_NOTIFICATION_RECIPIENTS.includes(s.toLowerCase()))
  .join(', ');

const QUOTE_FAILURE_ALERT = Object.freeze({
  get CC_RECIPIENTS() {
    return resolveActiveNotificationRecipients('QUOTE_FAILURE_CC_EMAILS');
  },
});

const PAYMENT_DUES_ACKNOWLEDGEMENT_STATUSES = [
  'Not Notified',
  'Notification Sent',
  'Delivery Pending',
  'Delivered',
  'Acknowledgement Pending',
  'Acknowledged',
  'Failed',
];

const PAYMENT_DUES_CHANNELS = ['email', 'message', 'whatsapp'];

/** Outcome of preparing an email for extraction. */
const EMAIL_INGESTION_STATUS = {
  READY: 'READY',
  NOT_AN_EMAIL: 'NOT_AN_EMAIL',
  OUTLOOK_MSG_UNSUPPORTED: 'OUTLOOK_MSG_UNSUPPORTED',
  NO_CONTENT: 'NO_CONTENT',
  TOO_LARGE: 'TOO_LARGE',
  UNREADABLE: 'UNREADABLE',
};

/**
 * Buyer-facing explanation for each email ingestion refusal.
 *
 * Every one names the specific recovery step, per the descriptive-error standard:
 * re-export the message, send the workbook through the BOQ tab, or key the items.
 */
const EMAIL_INGESTION_MESSAGES = {
  NOT_AN_EMAIL:
    'That file is not an email message. Upload a .eml file exported from your mail client, or use the BOQ Spreadsheet / Drawing tab for documents.',
  OUTLOOK_MSG_UNSUPPORTED:
    'Outlook .msg files cannot be read. In Outlook, open the message and use File > Save As to save it as a .eml file, then upload that instead.',
  NO_CONTENT:
    'This email has no readable body and no PDF, image or CSV attachment to extract from. If the requisition is in a spreadsheet, upload it through the BOQ Spreadsheet / Drawing tab.',
  TOO_LARGE: `That email is larger than the ${Math.floor(
    Number(process.env.EMAIL_INGESTION_MAX_BYTES || 15 * 1024 * 1024) / (1024 * 1024)
  )}MB limit. Forward just the requisition without the earlier thread, or upload the attachment on its own.`,
  UNREADABLE:
    'This email could not be parsed. Re-export it from your mail client as a .eml file, or add the line items manually.',
  // Appended when the message did yield line items but also carried an
  // attachment this pipeline cannot read.
  SPREADSHEET_ATTACHMENT_SKIPPED:
    'The attachment {fileNames} was not read. Spreadsheet attachments are not extracted from email — upload it through the BOQ Spreadsheet / Drawing tab to include its line items.',
};

// Buyer-facing explanation for each extraction outcome. Every one of these ends
// by pointing at manual line-item entry, because that is the recovery path.
const EXTRACTION_REASON_MESSAGES = {
  NOT_CONFIGURED:
    'AI extraction is not configured on this environment (GEMINI_API_KEY is unset). Add the line items manually to continue.',
  NO_CONTENT:
    'No readable content was found in this file. Add the line items manually to continue.',
  DOCUMENT_TOO_LARGE:
    'This document is too large for AI extraction. Upload a smaller file or add the line items manually.',
  UNSUPPORTED_TYPE:
    'This file type cannot be read by AI extraction. Upload a spreadsheet, PDF or image, or add the line items manually.',
  AI_FAILED:
    'AI extraction could not read the whole document, so nothing was imported. Try again, or add the line items manually to continue.',
  QUOTA_EXCEEDED:
    'AI extraction is temporarily unavailable because the Gemini API quota or rate limit was reached. Check the Google AI project quota or retry later; you can also add the line items manually to continue.',
  NO_ITEMS_FOUND:
    'No procurement line items could be identified in this document. Add the line items manually to continue.',
  // Shared with emailIngestionService's EMAIL_INGESTION_STATUS — a buyer
  // uploading a raw .eml goes through the same status set as the IMAP gateway.
  NOT_AN_EMAIL:
    'That file could not be read as an email. Upload the original .eml file, or add the line items manually.',
  OUTLOOK_MSG_UNSUPPORTED:
    'Outlook .msg files are not supported yet — save the email as .eml and upload that instead, or add the line items manually.',
  UNREADABLE:
    'This email could not be read. Add the line items manually to continue.',
  TOO_LARGE:
    'This email is too large for AI extraction. Add the line items manually to continue.',
};

// MIME types Gemini can read natively as inline data. Spreadsheets are flattened
// to text by the browser first, because Gemini cannot parse xlsx binaries.
const GEMINI_INLINE_MIME_TYPES = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/heic',
  'image/heif',
  'text/plain',
  'text/csv',
];

// Normalisation rules for ingested RFQs. These mirror AutomaticRfqServiceImpl.raiseRfq and
// RFQBuilderService in the Java app. A line item with no stated unit or quantity is never filled in.
const RFQ_INGESTION_CONFIG = {
  DELIVERY_DATE_OFFSET_DAYS: 5,
  MAX_TITLE_LENGTH: 100,
  MAX_LINE_ITEMS_PER_RFQ: 49,
  TITLE_SUFFIX_SINGLE: ' Procurement',
  TITLE_SUFFIX_MULTIPLE: ' & Allied Items Procurement',
};

// Email OTP shape shared with the Java p2pservices app. That service stores
// codes in `otp_store` under the key `<normalisedPhone>_EMAIL_<email>` with a
// 6-character column and a 15-minute expiry, so these values are not free
// parameters: changing them desynchronises the two applications.
const IDENTITY_OTP_CONFIG = {
  OTP_LENGTH: 6,
  OTP_EXPIRY_MS: 15 * 60 * 1000,
  OTP_KEY_SEPARATOR: '_EMAIL_',
};

// ==============================================================================
// BUYER ORGANISATION PROFILE
// ==============================================================================
// Behaviour ported from ProcUserServiceImpl.updateBuyer and
// GMTServiceImpl.getOrgByUserId in the Java p2pservices app, which own the
// `organization` and `org_division_category` rows this feature reads and writes.
const BUYER_PROFILE_CONFIG = {
  // Unlimited major and minor procurement category selections supported.
  // Frontend may enforce display limits, but backend accepts any count.
  MAX_MAJOR_CATEGORIES: null,
  MAX_MINOR_CATEGORIES: null,

  // The rupee sign is rewritten before storage, exactly as updateBuyer does.
  // `organization.annual_turnover` is latin1 in the shared schema, so a literal ₹
  // is written back as mojibake; the Java service sidesteps that by substituting
  // an ASCII currency code, and both applications must agree on the stored form.
  CURRENCY_SYMBOL: '₹',
  CURRENCY_REPLACEMENT: 'INR ',
};

const BUYER_PROFILE_MESSAGES = {
  NOT_A_BUYER: 'Only a buyer account can view or manage a buyer organization profile.',
  SESSION_MISSING_USER:
    'Your session does not identify a user account, so the organization profile could not be resolved. Please sign in again.',
  USER_NOT_FOUND:
    'Your user account could not be found in the Procucev identity database. Please sign in again or contact support.',
  ORGANIZATION_NOT_LINKED:
    'Your user account is not linked to an organization yet, so there is no buyer profile to manage. Contact your Procucev administrator to have your account attached to an organization.',
  ORGANIZATION_NOT_FOUND: 'The organization linked to your account no longer exists in the identity database.',
  PROFILE_LOAD_FAILED:
    'The buyer organization profile could not be read from the identity database. The record was not changed. Please retry in a moment.',
  PROFILE_SAVE_FAILED:
    'The buyer organization profile could not be saved to the identity database. No changes were applied. Please retry in a moment.',
  DETAILS_IDENTIFIER_REQUIRED: 'Provide a buyer email, organization name, or account ID to look up profile details.',
  DETAILS_INVALID_QUERY: 'Correct the highlighted buyer lookup fields and try again.',
  DETAILS_NOT_FOUND: 'No buyer profile matched the supplied email, organization name, or account ID.',
  DETAILS_LOAD_FAILED:
    'Buyer profile details could not be verified because the identity database is temporarily unavailable. Please retry in a moment.',
  TAXONOMY_LOAD_FAILED:
    'The procurement category taxonomy could not be read from the identity database. Please retry in a moment.',
  PROFILE_SAVED: 'Buyer organization profile updated successfully.',
  CATEGORIES_INVALID:
    'Each procurement category must supply both a major category and a minor category.',
  TOO_MANY_MAJOR_CATEGORIES:
    'You can select at most {max} major procurement categories. Clear one before adding another.',
  TOO_MANY_MINOR_CATEGORIES:
    'You can select at most {max} minor procurement categories in total. Clear one before adding another.',
};

/**
 * Substitute {placeholder} tokens in a message template.
 *
 * Keeps parameterised copy in this module rather than assembling strings at the
 * call site, so every user-facing message stays translatable in one place.
 * An unknown placeholder is left verbatim, which makes the omission visible in
 * the message instead of rendering "undefined".
 */
function formatMessage(template, values) {
  if (!template) return '';
  if (!values) return template;
  return String(template).replace(/\{(\w+)\}/g, (match, key) =>
    values[key] === undefined || values[key] === null ? match : String(values[key])
  );
}

const {
  EMAIL_REGEX,
  GSTIN_REGEX,
  GSTIN_MESSAGE,
  PHONE_REGEX,
  INDIAN_MOBILE_REGEX,
  INDIAN_MOBILE_MESSAGE,
  OTP_CODE_REGEX,
  OTP_CODE_MESSAGE,
  PINCODE_REGEX,
  PINCODE_MESSAGE,
  PAN_REGEX,
  PAN_MESSAGE,
  DUMMY_PANS,
  DUMMY_PAN_MESSAGE,
  isDummyPan,
  usablePan,
  clearDummyPanFields,
  CIN_REGEX,
  CIN_MESSAGE,
  WEBSITE_REGEX,
  WEBSITE_MESSAGE,
  INDIAN_PINCODE_REGEX,
  INDIAN_PINCODE_MESSAGE,
  ORGANIZATION_TYPES,
  PASSWORD_MIN_LENGTH,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  ISO_DATE_REGEX,
  ISO_DATE_MESSAGE,
  TIME_HORIZON_TYPES,
  CATEGORY_REVIEW_ACTIONS,
  DISPATCH_TEMPLATES,
  VALIDATION_SCHEMAS,
  validatePayload,
} = require('./validationSchemas');

// ==============================================================================
// VENDOR MASTER & PO DATA INGESTION (buyer module)
// ==============================================================================
// A buyer uploads their Vendor Master, then their historical PO purchase dump,
// and the PO purchasing history — not the company name — is what a supplier is
// categorised from. These are the string enums, caps and user-facing messages
// that flow drives. Nothing below is declared inline at a use site.

/** Lifecycle of one ingestion run. Ordered: each value implies the previous. */
const VENDOR_INGESTION_SESSION_STATUS = {
  DRAFT: 'DRAFT',
  VENDOR_MASTER_STORED: 'VENDOR_MASTER_STORED',
  PO_STORED: 'PO_STORED',
  JOINED: 'JOINED',
  AI_COMPLETED: 'AI_COMPLETED',
  DISPATCHED: 'DISPATCHED',
};

/** Step number each status unlocks, so a forward jump can be refused. */
const VENDOR_INGESTION_STEP = {
  TIME_HORIZON: 1,
  VENDOR_MASTER: 2,
  PO_DUMP: 3,
  AI_CATEGORY_JOIN: 4,
  DISPATCH: 5,
};

/** Time horizon options. CUSTOM is the only one that reads the client's dates. */
const VENDOR_INGESTION_HORIZON = {
  LAST_1_YEAR: 'LAST_1_YEAR',
  LAST_2_YEARS: 'LAST_2_YEARS',
  LAST_3_YEARS: 'LAST_3_YEARS',
  CUSTOM: 'CUSTOM',
};

/** Months back from today for each predefined horizon. */
const VENDOR_INGESTION_HORIZON_MONTHS = {
  LAST_1_YEAR: 12,
  LAST_2_YEARS: 24,
  LAST_3_YEARS: 36,
};

/**
 * Category mapping status.
 *
 * SELF_MAP_REQUIRED is load-bearing: a supplier in the vendor master with no PO
 * history inside the selected horizon has no purchasing evidence, so it is never
 * sent to the categoriser and never carries an AI category. It is asked to map
 * itself instead.
 */
const VENDOR_MAPPING_STATUS = {
  PENDING_REVIEW: 'PENDING_REVIEW',
  AI_MAPPED: 'AI_MAPPED',
  BUYER_APPROVED: 'BUYER_APPROVED',
  SELF_MAP_REQUIRED: 'SELF_MAP_REQUIRED',
  SELF_MAPPED: 'SELF_MAPPED',
  REJECTED: 'REJECTED',
  NEW_CATEGORY_SUGGESTION: 'NEW_CATEGORY_SUGGESTION',
  FAILED: 'FAILED',
};

/** Who decided the stored category. */
const VENDOR_MAPPING_SOURCE = {
  AI: 'AI',
  BUYER: 'BUYER',
  SELF_MAPPED: 'SELF_MAPPED',
};

/** Per-vendor AI job state, persisted so a partial failure is retryable. */
const VENDOR_AI_PROCESSING_STATUS = {
  QUEUED: 'QUEUED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
};

/** Session-level AI job state. IDLE means categorisation has not been run. */
const VENDOR_INGESTION_AI_STATUS = {
  IDLE: 'IDLE',
  QUEUED: 'QUEUED',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  FAILED: 'FAILED',
};

/** Background ingestion job types, as stored in ingestion_jobs.job_type. */
const VENDOR_INGESTION_JOB_TYPE = {
  VENDOR_MASTER: 'VENDOR_MASTER',
  PO_DUMP: 'PO_DUMP',
  AI_CATEGORY: 'AI_CATEGORY',
};

/** Background ingestion job states, as stored in ingestion_jobs.status. */
const VENDOR_INGESTION_JOB_STATUS = {
  PENDING: 'PENDING',
  PROCESSING: 'PROCESSING',
  COMPLETED: 'COMPLETED',
  PARTIAL_FAILURE: 'PARTIAL_FAILURE',
  FAILED: 'FAILED',
};

/** Which category list the AI and the reviewer use: the buyer's own master, or the platform default. */
const VENDOR_CATEGORY_MASTER_SOURCE = {
  ORGANIZATION: 'ORGANIZATION',
  PLATFORM_DEFAULT: 'PLATFORM_DEFAULT',
};

/**
 * Statutory identifiers on a vendor record. They come from the supplier's own registration, so a buyer may read them
 * but may not write them. The supplier can still change them through its self-service profile.
 */
const BUYER_LOCKED_STATUTORY_FIELDS = Object.freeze(['gst', 'gstin', 'pan', 'msme', 'annualTurnover']);

/** How a PO line was attributed to a vendor-master row. */
const VENDOR_MATCH_STRATEGY = {
  VENDOR_CODE: 'VENDOR_CODE',
  GSTIN: 'GSTIN',
  NORMALIZED_NAME: 'NORMALIZED_NAME',
  UNMATCHED: 'UNMATCHED',
};

const VENDOR_DISPATCH_TEMPLATE = {
  CATEGORY_MAPPED: 'CATEGORY_MAPPED',
  SELF_MAP_REQUIRED: 'SELF_MAP_REQUIRED',
  GENERAL_ONBOARDING: 'GENERAL_ONBOARDING',
};

/**
 * Per-recipient email state.
 *
 * DELIVERED and BOUNCED are declared but only ever set by a provider callback.
 * Nodemailer over SMTP reports acceptance, not delivery, so this module stops at
 * SENT rather than claiming a delivery it cannot observe.
 */
const VENDOR_EMAIL_STATUS = {
  PENDING: 'PENDING',
  QUEUED: 'QUEUED',
  SENT: 'SENT',
  FAILED: 'FAILED',
  DELIVERED: 'DELIVERED',
  BOUNCED: 'BOUNCED',
};

const VENDOR_DISPATCH_STATUS = {
  QUEUED: 'QUEUED',
  COMPLETED: 'COMPLETED',
  PARTIAL: 'PARTIAL',
  FAILED: 'FAILED',
};

/** Audit actions. Every state change in the module writes exactly one of these. */
const VENDOR_INGESTION_AUDIT_ACTION = {
  SESSION_CREATED: 'SESSION_CREATED',
  TIME_HORIZON_SELECTED: 'TIME_HORIZON_SELECTED',
  VENDOR_MASTER_UPLOADED: 'VENDOR_MASTER_UPLOADED',
  VENDOR_MASTER_VALIDATED: 'VENDOR_MASTER_VALIDATED',
  PO_DUMP_UPLOADED: 'PO_DUMP_UPLOADED',
  PO_DATA_VALIDATED: 'PO_DATA_VALIDATED',
  VENDOR_MATCHING_COMPLETED: 'VENDOR_MATCHING_COMPLETED',
  AI_CATEGORIZATION_STARTED: 'AI_CATEGORIZATION_STARTED',
  AI_CATEGORIZATION_COMPLETED: 'AI_CATEGORIZATION_COMPLETED',
  AI_RECOMMENDATION: 'AI_RECOMMENDATION',
  AI_RE_RUN: 'AI_RE_RUN',
  BUYER_APPROVAL: 'BUYER_APPROVAL',
  BUYER_EDIT: 'BUYER_EDIT',
  BUYER_REJECTION: 'BUYER_REJECTION',
  SELF_MAP_EMAIL_SENT: 'SELF_MAP_EMAIL_SENT',
  CATEGORY_EMAIL_SENT: 'CATEGORY_EMAIL_SENT',
  EMAIL_FAILED: 'EMAIL_FAILED',
  EMAIL_RETRIED: 'EMAIL_RETRIED',
  EMAIL_SKIPPED_DUPLICATE: 'EMAIL_SKIPPED_DUPLICATE',
};

/**
 * Confidence bands.
 *
 * Anything below REVIEW_THRESHOLD is held at PENDING_REVIEW regardless of what
 * the model returned — a low-confidence guess must not reach a live vendor
 * category without a person agreeing to it.
 */
const VENDOR_CONFIDENCE_BANDS = {
  HIGH_MIN: 90,
  MEDIUM_MIN: 70,
  REVIEW_THRESHOLD: 70,
};

/** Operational caps. All enforced server-side, not just in the browser. */
const VENDOR_INGESTION_CONFIG = {
  // One upload request carries at most this many rows; the client chunks a
  // larger file. Matches MAX_BULK_IMPORT_ROWS_PER_REQUEST in vendorController so
  // both spreadsheet upload paths behave identically.
  MAX_ROWS_PER_REQUEST: 1000,
  MAX_VENDOR_MASTER_ROWS: 20000,
  MAX_PO_ROWS: 200000,
  // R2 object key prefix for a large CSV upload awaiting background
  // processing (see largeFileIngestionService.js). Was a local temp-file
  // directory before the Cloudflare Workers migration — Workers has no
  // persistent local disk, so the raw upload now lives in R2 (the same
  // store RFQ attachments already use) between the streaming upload request
  // and the background ingestion job reading it back.
  UPLOAD_STORAGE_DIR: process.env.VENDOR_INGESTION_UPLOAD_DIR || 'uploads/vendor-ingestion',
  // 200,000 PO rows at a generous ~250 bytes/row is ~50MB; this leaves
  // headroom above that without risking an unbounded buffer.
  MAX_UPLOAD_BYTES: Number(process.env.VENDOR_INGESTION_MAX_UPLOAD_BYTES || 75 * 1024 * 1024),
  // Vendors classified per AI batch. Increased to 50 so normal vendor batches (10-40) finish in 1 batch.
  AI_BATCH_SIZE: 50,
  // A model reply that is not valid JSON of the expected shape is retried this
  // many times in total before the vendor is marked FAILED. Retrying is safe:
  // classification writes no category until a reply validates.
  AI_MAX_ATTEMPTS: 2,
  // A background AI job whose progress has not moved for this long is treated as
  // abandoned (its worker was stopped mid-run), so a new run may start.
  AI_JOB_STALE_AFTER_MS: 60 * 1000,
  // PO lines summarised into one vendor's purchasing profile. Enough to
  // characterise what a supplier sells without sending an entire spend history,
  // which is what makes this one call per vendor rather than one per PO row.
  AI_MAX_PO_LINES_PER_VENDOR: 60,
  AI_MAX_DESCRIPTION_CHARS: 240,
  MAX_MINOR_CATEGORIES_PER_VENDOR: null,
  // Recipients per dispatch request, so one campaign cannot hold the event loop
  // on a few thousand sequential SMTP sends.
  MAX_RECIPIENTS_PER_DISPATCH: 500,
  // Legal-entity suffixes stripped before a vendor name is used as a fallback
  // match key, so "Example Supplies Ltd." and "Example Supplies Limited" collapse to
  // the same key. Vendor Code remains the preferred identifier; this is the last
  // resort, only reached when neither a code nor a GSTIN matched.
  NAME_NORMALIZATION_SUFFIXES: [
    'private limited',
    'pvt limited',
    'pvt ltd',
    'private ltd',
    'limited',
    'ltd',
    'llp',
    'inc',
    'incorporated',
    'corporation',
    'corp',
    'company',
    'co',
    'industries',
    'enterprises',
    'enterprise',
  ],
};

/** User-facing messages. `{param}` placeholders are filled by formatMessage. */
const VENDOR_INGESTION_MESSAGES = {
  NOT_A_BUYER: 'Only a buyer can ingest vendor master and pre-purchase order data.',
  SESSION_MISSING_USER: 'Your session does not identify a user. Please sign in again.',
  ORGANIZATION_NOT_LINKED: 'Your account is not linked to an organisation, so vendor data cannot be scoped to it.',
  SESSION_NOT_FOUND: 'That ingestion session does not exist for your organisation.',
  SESSION_REQUIRED: 'Start an ingestion session before uploading a file.',
  HORIZON_REQUIRED: 'Select a time horizon before uploading the pre-purchase order dump.',
  HORIZON_CUSTOM_DATES_REQUIRED: 'A custom time horizon needs both a start date and an end date.',
  HORIZON_START_AFTER_END: 'The time horizon start date must fall on or before its end date.',
  HORIZON_END_IN_FUTURE: 'The time horizon end date cannot be in the future.',
  VENDOR_MASTER_REQUIRED_FIRST: 'Upload and confirm your Vendor Master before uploading the PO dump.',
  VENDOR_MASTER_EMPTY: 'No valid vendor rows were supplied, so nothing was stored.',
  PO_DUMP_EMPTY: 'No valid pre-purchase order rows were supplied, so nothing was stored.',
  PO_DUMP_REQUIRED_FIRST: 'Upload and confirm your PO dump before running the category match.',
  JOIN_REQUIRED_FIRST: 'Run the vendor and PO match before starting AI categorisation.',
  TOO_MANY_ROWS: 'A single upload request may carry at most {max} rows. Large files are sent in chunks.',
  VENDOR_MASTER_LIMIT: 'A Vendor Master may hold at most {max} suppliers.',
  PO_LIMIT: 'A PO dump may hold at most {max} line items.',
  MAPPING_NOT_FOUND: 'That vendor is not part of this ingestion session.',
  AI_JOB_FAILED: 'AI categorization stopped unexpectedly before every supplier was classified. Run the categorization again to resume.',
  AI_JOB_PARTIAL_FAILED:
    'AI categorization finished with errors: {imported} PO-matched supplier(s) mapped, {failed} failed. Review error details or retry failed classifications.',
  AI_JOB_NONE_CLASSIFIED:
    'AI categorization did not classify any of the {total} PO-matched supplier(s). Verify AI configuration and retry categorization.',
  INGESTION_JOB_PARTIAL_FAILED:
    'Upload finished with errors: {imported} record(s) imported, {failed} failed. Review the error report and re-upload corrected rows.',
  INGESTION_JOB_NO_RECORDS_PROCESSED:
    'Upload failed: 0 of {total} uploaded record(s) could be processed. Check the file columns and error details before trying again.',
  MAPPING_NO_PO_HISTORY:
    'This supplier has no pre-purchase order history inside the selected period, so it cannot be categorised automatically. It is flagged for self-mapping.',
  CATEGORY_MASTER_EMPTY:
    'Your category master is empty, so there is nothing for the categoriser to choose from. Add categories to your organisation profile first.',
  MAJOR_CATEGORY_UNKNOWN: '"{category}" is not a major category in your organisation\'s category master.',
  MINOR_CATEGORY_UNKNOWN: '"{minor}" is not a sub-category of "{major}" in your category master.',
  TOO_MANY_MINOR_CATEGORIES: 'A supplier may carry at most {max} minor categories.',
  EDIT_REQUIRES_CATEGORY: 'Editing a mapping requires a primary major category.',
  AI_NOT_CONFIGURED: 'AI categorisation is not configured on this server, so no suggestions could be generated.',
  AI_ALREADY_RUNNING: 'AI categorisation is already running for this session.',
  AI_INVALID_RESPONSE: 'The categoriser did not return a usable result for this supplier.',
  DISPATCH_NO_RECIPIENTS: 'No eligible recipients were found for that template and category.',
  DISPATCH_TOO_MANY: 'A single dispatch may address at most {max} recipients.',
  DISPATCH_NOT_APPROVED:
    'Only suppliers whose categories you have approved can be sent the category notification. Approve them first.',
  DISPATCH_ALREADY_SENT:
    '{count} of the selected suppliers have already received this email and will be skipped. Use Retry Failed to re-attempt only the failures.',
  DISPATCH_NOTHING_TO_RETRY: 'There are no failed emails to retry for this session.',
  DUPLICATE_EMAIL_EXISTING: 'Duplicate email ({value}) — already exists in Buyer Directory',
  DUPLICATE_EMAIL_FILE: 'Duplicate email ({value}) — already present in uploaded file (row {firstRow})',
  DUPLICATE_GSTIN_EXISTING: 'Duplicate GSTIN ({value}) — already exists in Buyer Directory',
  DUPLICATE_GSTIN_FILE: 'Duplicate GSTIN ({value}) — already present in uploaded file (row {firstRow})',
  DUPLICATE_CODE_EXISTING: 'Duplicate vendor code ({value}) — already exists in Buyer Directory',
  DUPLICATE_CODE_FILE: 'Duplicate vendor code ({value}) — already present in uploaded file (row {firstRow})',
  DUPLICATE_COMPANY_PHONE_EXISTING: 'Duplicate company & phone ({company} / {phone}) — already exists in Buyer Directory',
  DUPLICATE_COMPANY_PHONE_FILE: 'Duplicate company & phone ({company} / {phone}) — already present in uploaded file (row {firstRow})',
  DUPLICATE_EMAIL_BATCH_SKIPPED: 'Skipped duplicate email in uploaded batch: {value}',
  DUPLICATE_PO_EXISTING: 'Duplicate PO record ({summary}) — already uploaded previously',
  DUPLICATE_PO_FILE: 'Duplicate PO record ({summary}) — already present in uploaded file (row {firstRow})',
  PO_DUMP_ALL_DUPLICATES:
    'Upload cannot be successful because all {count} PO line item(s) are duplicates of existing records. Please upload a file with new data.',
  SESSION_LOAD_FAILED: 'Could not load your ingestion session. Please try again.',
  SESSION_SAVE_FAILED: 'Could not save your ingestion progress. Please try again.',
};

/**
 * Normalizes any date value (Excel numeric serial, Date instance, ISO string, DD-MM-YYYY, etc.)
 * into a clean standard ISO date string (YYYY-MM-DD).
 * Prevents Excel date serial numbers (e.g. 45995.00011574074) from being stored as decimals.
 */
function normalizePoDate(value) {
  if (value === null || value === undefined || value === '' || value === 0 || value === '0') return '';

  if (value instanceof Date) {
    if (isNaN(value.getTime())) return '';
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // If numeric (e.g. 45995 or 45995.00011574074 from Excel date serial)
  if (typeof value === 'number') {
    if (value >= 1 && value <= 100000) {
      const utcDays = Math.floor(value - 25569);
      const d = new Date(utcDays * 86400 * 1000);
      if (!isNaN(d.getTime())) {
        const y = d.getUTCFullYear();
        const m = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      }
    }
    return '';
  }

  const str = String(value).trim();
  if (!str) return '';

  // Numeric string check (e.g. "45995.00011574074" or "45995")
  const num = Number(str);
  if (!isNaN(num) && isFinite(num) && !str.includes('-') && !str.includes('/') && !str.includes(':')) {
    if (num >= 1 && num <= 100000) {
      const utcDays = Math.floor(num - 25569);
      const d = new Date(utcDays * 86400 * 1000);
      if (!isNaN(d.getTime())) {
        const y = d.getUTCFullYear();
        const m = String(d.getUTCMonth() + 1).padStart(2, '0');
        const day = String(d.getUTCDate()).padStart(2, '0');
        return `${y}-${m}-${day}`;
      }
    }
    return '';
  }

  // Already ISO format YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
    return str;
  }

  // YYYY/MM/DD or YYYY.MM.DD
  const ymdMatch = str.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/);
  if (ymdMatch) {
    const y = ymdMatch[1];
    const m = String(Number(ymdMatch[2])).padStart(2, '0');
    const d = String(Number(ymdMatch[3])).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }

  // DD-MM-YYYY or MM-DD-YYYY or DD/MM/YYYY
  const dmyMatch = str.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/);
  if (dmyMatch) {
    const p1 = Number(dmyMatch[1]);
    const p2 = Number(dmyMatch[2]);
    const y = dmyMatch[3];
    let day = p1;
    let month = p2;
    if (p1 > 12 && p2 <= 12) {
      day = p1;
      month = p2;
    } else if (p2 > 12 && p1 <= 12) {
      day = p2;
      month = p1;
    }
    return `${y}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }

  // Generic Date.parse fallback
  const parsed = Date.parse(str);
  if (!isNaN(parsed)) {
    const d = new Date(parsed);
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const day = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  }

  return str;
}

const INDIAN_STATES = Object.freeze([
  'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh',
  'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jharkhand',
  'Karnataka', 'Kerala', 'Madhya Pradesh', 'Maharashtra', 'Manipur',
  'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Punjab',
  'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
  'Uttar Pradesh', 'Uttarakhand', 'West Bengal',
  'Andaman and Nicobar Islands', 'Chandigarh', 'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi', 'Jammu and Kashmir', 'Ladakh', 'Lakshadweep', 'Puducherry',
]);


const INDIAN_STATES_AND_CITIES = {
  "Andhra Pradesh": ["Visakhapatnam", "Vijayawada", "Guntur", "Tirupati", "Nellore", "Kurnool", "Kakinada", "Rajahmundry", "Kadapa", "Anantapur", "Eluru", "Ongole", "Chittoor", "Srikakulam", "Vizianagaram", "Machilipatnam", "Tenali", "Narasaraopet", "Chilakaluripet", "Bapatla", "Chirala", "Kavali", "Gudur", "Sullurpeta", "Naidupeta", "Venkatagiri", "Puttur", "Nagari", "Madanapalle", "Punganur", "Palamaner", "Pileru", "Rayachoti", "Proddatur", "Jammalamadugu", "Pulivendula", "Mydukur", "Nandyal", "Adoni", "Yemmiganur", "Dhone", "Atmakur", "Allagadda", "Banaganapalle", "Markapur", "Kanigiri", "Giddalur", "Podili", "Kandukur", "Addanki", "Parchur", "Repalle", "Ponnur", "Mangalagiri", "Tadepalli", "Sattenapalle", "Vinukonda", "Piduguralla", "Macherla", "Gurazala", "Amaravati", "Ibrahimpatnam", "Nuzvid", "Gudivada", "Pedana", "Vuyyuru", "Jaggayyapeta", "Nandigama", "Tiruvuru", "Kaikaluru", "Bhimavaram", "Tadepalligudem", "Tanuku", "Palakollu", "Narasapuram", "Nidadavole", "Kovvur", "Jangareddygudem", "Akividu", "Attili", "Amalapuram", "Mandapeta", "Ramachandrapuram", "Peddapuram", "Samalkot", "Pithapuram", "Tuni", "Yeleswaram", "Anakapalle", "Narsipatnam", "Yelamanchili", "Bheemunipatnam", "Pendurthi", "Parvathipuram", "Bobbili", "Salur", "Palasa", "Ichchapuram", "Tekkali", "Amadalavalasa", "Rajam", "Hindupur", "Dharmavaram", "Tadipatri", "Gooty", "Guntakal", "Rayadurg", "Kalyandurg", "Penukonda", "Puttaparthi", "Kadiri", "Palakonda"],
  "Arunachal Pradesh": ["Itanagar", "Naharlagun", "Pasighat", "Tawang", "Bomdila", "Ziro", "Along (Aalo)", "Tezu", "Roing", "Namsai", "Changlang", "Khonsa", "Seppa", "Daporijo", "Yingkiong", "Anini", "Koloriang", "Basar", "Jairampur", "Miao", "Deomali", "Bordumsa", "Lekang", "Wakro", "Dirang", "Rupa", "Bhalukpong", "Doimukh", "Nirjuli", "Yupia", "Sagalee", "Palin", "Mechuka", "Hawai", "Hayuliang", "Mariyang", "Tuting", "Boleng", "Likabali"],
  "Assam": ["Guwahati", "Dispur", "Silchar", "Dibrugarh", "Jorhat", "Tezpur", "Tinsukia", "Nagaon", "Sivasagar", "Bongaigaon", "Barpeta", "Barpeta Road", "Dhubri", "Goalpara", "Kokrajhar", "Karimganj", "Hailakandi", "Haflong", "Diphu", "North Lakhimpur", "Dhemaji", "Duliajan", "Digboi", "Margherita", "Naharkatia", "Moran", "Nazira", "Sonari", "Golaghat", "Dergaon", "Bokakhat", "Numaligarh", "Biswanath Chariali", "Rangia", "Nalbari", "Mangaldoi", "Pathsala", "Bajali", "Howly", "Sorbhog", "Abhayapuri", "Bilasipara", "Gauripur", "Chapar", "Lakhipur", "Hojai", "Lanka", "Lumding", "Doboka", "Kampur", "Raha", "Morigaon", "Jagiroad", "Sonapur", "Hajo", "Sualkuchi", "Palasbari", "North Guwahati", "Baihata Chariali", "Changsari", "Amingaon", "Titabor", "Mariani", "Sarupathar", "Furkating", "Doom Dooma", "Makum", "Chabua", "Ledo", "Namrup", "Simaluguri", "Amguri", "Gohpur", "Narayanpur", "Bihpuria", "Jonai", "Silapathar", "Dhekiajuli", "Rangapara", "Udalguri", "Tangla", "Gossaigaon", "Bijni", "Basugaon", "Kajalgaon", "Mushalpur", "Hamren", "Bokajan", "Badarpur", "Panchgram"],
  "Bihar": ["Patna", "Gaya", "Muzaffarpur", "Bhagalpur", "Darbhanga", "Purnia", "Bihar Sharif", "Ara", "Begusarai", "Katihar", "Munger", "Chapra", "Samastipur", "Hajipur", "Bettiah", "Motihari", "Sitamarhi", "Madhubani", "Saharsa", "Supaul", "Madhepura", "Araria", "Kishanganj", "Forbesganj", "Jogbani", "Khagaria", "Jamalpur", "Lakhisarai", "Sheikhpura", "Nawada", "Jamui", "Banka", "Buxar", "Sasaram", "Dehri", "Bhabua", "Mohania", "Aurangabad", "Jehanabad", "Arwal", "Hilsa", "Rajgir", "Islampur", "Bakhtiyarpur", "Barh", "Mokama", "Fatuha", "Danapur", "Phulwari Sharif", "Masaurhi", "Bihta", "Maner", "Dighwara", "Sonepur", "Revelganj", "Marhaura", "Siwan", "Maharajganj", "Gopalganj", "Mirganj", "Barauli", "Thawe", "Raxaul", "Narkatiaganj", "Bagaha", "Ramnagar", "Chanpatia", "Sugauli", "Chakia", "Dhaka", "Sheohar", "Bairgania", "Pupri", "Benipatti", "Jhanjharpur", "Jaynagar", "Rosera", "Dalsinghsarai", "Tajpur", "Hasanpur", "Mahnar", "Lalganj", "Mahua", "Patori", "Barhiya", "Barbigha", "Warisaliganj", "Hisua", "Sherghati", "Tekari", "Daudnagar", "Rafiganj", "Nabinagar", "Bikramganj", "Nokha", "Dinara", "Dumraon", "Naugachhia", "Kahalgaon", "Sultanganj", "Amarpur", "Bounsi", "Banmankhi", "Kasba", "Dhamdaha", "Bahadurganj", "Thakurganj", "Raniganj", "Triveniganj", "Birpur", "Simrahi"],
  "Chhattisgarh": ["Raipur", "Bhilai", "Durg", "Bilaspur", "Korba", "Rajnandgaon", "Jagdalpur", "Raigarh", "Ambikapur", "Dhamtari", "Mahasamund", "Kawardha", "Bhatapara", "Baloda Bazar", "Tilda Newra", "Arang", "Abhanpur", "Gobra Nawapara", "Kharora", "Kurud", "Magarlod", "Nagri", "Charama", "Kanker", "Bhanupratappur", "Antagarh", "Kondagaon", "Narayanpur", "Dantewada", "Geedam", "Sukma", "Konta", "Bijapur", "Bhopalpatnam", "Kirandul", "Bacheli", "Barsur", "Dongargarh", "Dongargaon", "Khairagarh", "Chhuikhadan", "Gandai", "Mohla", "Manpur", "Balod", "Dalli-Rajhara", "Gunderdehi", "Gurur", "Dondi", "Dondi Lohara", "Patan", "Utai", "Kumhari", "Ahiwara", "Jamul", "Berla", "Saja", "Bemetara", "Nawagarh", "Mungeli", "Lormi", "Takhatpur", "Ratanpur", "Kota", "Pendra", "Gaurela", "Marwahi", "Sakti", "Champa", "Janjgir", "Akaltara", "Naila Janjgir", "Baloda", "Pamgarh", "Shivrinarayan", "Kharod", "Sarangarh", "Baramkela", "Kharsia", "Dharamjaigarh", "Gharghoda", "Tamnar", "Pathalgaon", "Jashpur Nagar", "Kunkuri", "Bagicha", "Sitapur", "Surajpur", "Bishrampur", "Baikunthpur", "Manendragarh", "Chirmiri", "Pratappur", "Wadrafnagar", "Ramanujganj", "Balrampur"],
  "Goa": ["Panaji", "Margao", "Vasco da Gama", "Mapusa", "Ponda", "Bicholim", "Curchorem", "Sanquelim", "Valpoi", "Canacona", "Pernem", "Quepem", "Sanguem", "Cuncolim", "Navelim", "Fatorda", "Verna", "Cortalim", "Chicalim", "Dabolim", "Colva", "Calangute", "Candolim", "Anjuna", "Vagator", "Siolim", "Arpora", "Porvorim", "Aldona", "Saligao", "Reis Magos", "Bambolim", "Dona Paula", "Taleigao", "Ribandar", "Old Goa", "Mandrem", "Arambol", "Morjim", "Assagao", "Tivim", "Colvale", "Betim", "Nerul", "Betul", "Benaulim", "Varca", "Cavelossim", "Mobor", "Majorda", "Utorda", "Bogmalo", "Agonda", "Palolem", "Chaudi", "Shiroda", "Usgao", "Mollem", "Dharbandora"],
  "Gujarat": ["Ahmedabad", "Surat", "Vadodara", "Rajkot", "Gandhinagar", "Bhavnagar", "Jamnagar", "Junagadh", "Anand", "Nadiad", "Bharuch", "Ankleshwar", "Vapi", "Valsad", "Navsari", "Morbi", "Mehsana", "Patan", "Palanpur", "Deesa", "Siddhpur", "Unjha", "Visnagar", "Kadi", "Kalol", "Himmatnagar", "Modasa", "Idar", "Prantij", "Talod", "Khedbrahma", "Dahod", "Godhra", "Halol", "Lunawada", "Santrampur", "Zalod", "Limkheda", "Chhota Udaipur", "Bodeli", "Dabhoi", "Karjan", "Padra", "Savli", "Waghodia", "Petlad", "Borsad", "Khambhat", "Umreth", "Sojitra", "Dakor", "Kapadvanj", "Mahemdabad", "Kheda", "Dholka", "Bavla", "Sanand", "Viramgam", "Dhandhuka", "Botad", "Gadhada", "Barwala", "Palitana", "Mahuva", "Talaja", "Sihor", "Vallabhipur", "Amreli", "Savarkundla", "Rajula", "Jafrabad", "Bagasara", "Lathi", "Babra", "Dhari", "Kodinar", "Una", "Veraval", "Somnath", "Mangrol", "Keshod", "Manavadar", "Vanthali", "Visavadar", "Porbandar", "Ranavav", "Kutiyana", "Dwarka", "Khambhalia", "Bhanvad", "Jamjodhpur", "Kalavad", "Dhrol", "Lalpur", "Gondal", "Jetpur", "Dhoraji", "Upleta", "Jasdan", "Wankaner", "Tankara", "Halvad", "Surendranagar", "Wadhwan", "Limbdi", "Chotila", "Dhrangadhra", "Thangadh", "Bhuj", "Gandhidham", "Anjar", "Mandvi", "Mundra", "Rapar", "Bhachau", "Nakhatrana", "Adipur", "Kandla", "Vyara", "Songadh", "Bardoli", "Mandvi (Surat)", "Olpad", "Kamrej", "Palsana", "Bilimora", "Gandevi", "Chikhli", "Dharampur", "Pardi", "Umbergaon", "Silvassa (Union Territory)", "Rajpipla", "Kevadia (Ekta Nagar)", "Netrang", "Jambusar", "Amod", "Hansot", "Kosamba", "Kim"],
  "Haryana": ["Gurugram", "Faridabad", "Panipat", "Ambala", "Hisar", "Karnal", "Rohtak", "Sonipat", "Yamunanagar", "Panchkula", "Kurukshetra", "Rewari", "Sirsa", "Bhiwani", "Jind", "Kaithal", "Palwal", "Nuh", "Bahadurgarh", "Jhajjar", "Charkhi Dadri", "Mahendragarh", "Narnaul", "Fatehabad", "Hansi", "Tohana", "Ratia", "Ellenabad", "Dabwali", "Kalanwali", "Barwala", "Narwana", "Safidon", "Uchana", "Julana", "Gohana", "Ganaur", "Kharkhoda", "Samalkha", "Israna", "Assandh", "Gharaunda", "Nilokheri", "Indri", "Taraori", "Shahbad", "Ladwa", "Pehowa", "Thanesar", "Radaur", "Jagadhri", "Chhachhrauli", "Bilaspur", "Naraingarh", "Barara", "Mullana", "Kalka", "Pinjore", "Raipur Rani", "Sohna", "Pataudi", "Manesar", "Farrukhnagar", "Hodal", "Hathin", "Ballabhgarh", "Tigaon", "Punhana", "Ferozepur Jhirka", "Tauru", "Nangal Chaudhary", "Kanina", "Ateli", "Kosli", "Bawal", "Dharuhera", "Beri", "Kalanaur", "Meham", "Tosham", "Loharu", "Siwani", "Bawani Khera", "Pundri", "Cheeka", "Kalayat", "Nissing", "Babain"],
  "Himachal Pradesh": ["Shimla", "Dharamshala", "Solan", "Mandi", "Kullu", "Manali", "Hamirpur", "Una", "Bilaspur", "Chamba", "Nahan", "Baddi", "Nalagarh", "Parwanoo", "Kasauli", "Arki", "Theog", "Rohru", "Rampur Bushahr", "Narkanda", "Jubbal", "Kotkhai", "Chopal", "Kumarsain", "Sundernagar", "Jogindernagar", "Sarkaghat", "Ner Chowk", "Karsog", "Padhar", "Gohar", "Rewalsar", "Palampur", "Kangra", "Nurpur", "Dehra Gopipur", "Jawalamukhi", "Baijnath", "Paprola", "Nagrota Bagwan", "Shahpur", "Indora", "Fatehpur", "Dalhousie", "Khajjiar", "Bharmour", "Tissa", "Banikhet", "Paonta Sahib", "Rajgarh", "Renuka Ji", "Shillai", "Amb", "Gagret", "Mehatpur", "Bangana", "Haroli", "Nadaun", "Sujanpur Tira", "Barsar", "Bhota", "Ghumarwin", "Naina Devi", "Swarghat", "Keylong", "Kaza", "Reckong Peo", "Kalpa", "Sangla", "Pooh", "Udaipur (Lahaul)", "Tabo"],
  "Jharkhand": ["Ranchi", "Jamshedpur", "Dhanbad", "Bokaro Steel City", "Deoghar", "Hazaribagh", "Giridih", "Ramgarh", "Phusro", "Medininagar", "Chaibasa", "Dumka", "Sahibganj", "Pakur", "Godda", "Jamtara", "Madhupur", "Mihijam", "Chirkunda", "Nirsa", "Sindri", "Katras", "Jharia", "Gomoh", "Topchanchi", "Rajganj", "Tundi", "Chandrapura", "Bermo", "Gomia", "Petarwar", "Chas", "Chandankiyari", "Tenughat", "Ramgarh Cantonment", "Patratu", "Kuju", "Barkakana", "Gola", "Mandu", "Simdega", "Gumla", "Lohardaga", "Khunti", "Torpa", "Kolebira", "Jaldega", "Latehar", "Balumath", "Chandwa", "Manika", "Garhwa", "Nagar Untari", "Bhawnathpur", "Bishrampur", "Hussainabad", "Chhatarpur", "Hariharganj", "Panki", "Barwadih", "Daltonganj", "Chatra", "Hunterganj", "Itkhori", "Koderma", "Jhumri Telaiya", "Domchanch", "Barhi", "Barkatha", "Bishnugarh", "Bagodar", "Rajdhanwar", "Jamua", "Sarath", "Jasidih", "Basukinath", "Mahagama", "Pathargama", "Rajmahal", "Barharwa", "Barhait", "Tinpahar", "Chakradharpur", "Adityapur", "Gamharia", "Mango", "Jugsalai", "Ghatsila", "Musabani", "Baharagora", "Seraikela", "Kharsawan", "Chandil", "Ichagarh"],
  "Karnataka": ["Bengaluru", "Mysuru", "Mangaluru", "Hubballi", "Dharwad", "Belagavi", "Kalaburagi", "Davanagere", "Ballari", "Vijayapura", "Shivamogga", "Tumakuru", "Udupi", "Hassan", "Hosapete", "Raichur", "Bidar", "Chikkamagaluru", "Kolar", "Mandya", "Bagalkot", "Gadag", "Haveri", "Chitradurga", "Chikkaballapur", "Ramanagara", "Chamarajanagar", "Yadgir", "Koppal", "Karwar", "Sirsi", "Dandeli", "Kumta", "Honnavar", "Bhatkal", "Ankola", "Haliyal", "Yellapur", "Mundgod", "Siddapur", "Joida", "Gokarna", "Murdeshwar", "Kundapura", "Karkala", "Brahmavar", "Byndoor", "Kapu", "Hebri", "Puttur", "Bantwal", "Moodbidri", "Ullal", "Mulki", "Sullia", "Belthangady", "Dharmasthala", "Vittal", "Surathkal", "Kadaba", "Sakleshpur", "Belur", "Arsikere", "Channarayapatna", "Holenarasipura", "Alur", "Arkalgud", "Shravanabelagola", "Madikeri", "Kushalnagar", "Virajpet", "Somwarpet", "Gonikoppal", "Ponnampet", "Napoklu", "Kollegala", "Gundlupet", "Yelandur", "Hanur", "Nanjangud", "Hunsur", "Periyapatna", "T. Narasipura", "K.R. Nagar", "H.D. Kote", "Bannur", "Srirangapatna", "Maddur", "Malavalli", "Nagamangala", "Pandavapura", "K.R. Pet", "Channapatna", "Kanakapura", "Magadi", "Bidadi", "Harohalli", "Devanahalli", "Doddaballapura", "Nelamangala", "Hoskote", "Anekal", "Attibele", "Sarjapura", "Jigani", "Bommasandra", "Chandapura", "Kolar Gold Fields", "Bangarapet", "Malur", "Mulbagal", "Srinivaspur", "Chintamani", "Sidlaghatta", "Gauribidanur", "Bagepalli", "Gudibanda", "Tiptur", "Gubbi", "Kunigal", "Sira", "Madhugiri", "Pavagada", "Turuvekere", "Chikkanayakanahalli", "Koratagere", "Harihar", "Honnali", "Channagiri", "Jagalur", "Nyamathi", "Bhadravati", "Sagar", "Shikaripura", "Soraba", "Tirthahalli", "Hosanagara", "Ripponpet", "Kadur", "Tarikere", "Koppa", "Sringeri", "Mudigere", "Narasimharajapura", "Ajjampura", "Birur", "Siruguppa", "Sandur", "Kampli", "Kurugodu", "Kottur", "Kudligi", "Hagaribommanahalli", "Harapanahalli", "Hospet", "Gangavathi", "Kushtagi", "Yelburga", "Kanakagiri", "Karatagi", "Sindhanur", "Manvi", "Lingasugur", "Maski", "Devadurga", "Sirwar", "Sedam", "Chittapur", "Afzalpur", "Aland", "Jewargi", "Chincholi", "Shahabad", "Wadi", "Shahapur", "Shorapur", "Gurmitkal", "Hunasagi", "Basavakalyan", "Bhalki", "Humnabad", "Aurad", "Chitguppa", "Indi", "Sindagi", "Muddebihal", "Basavana Bagewadi", "Talikoti", "Devar Hippargi", "Tikota", "Chadchan", "Badami", "Jamkhandi", "Mudhol", "Bilgi", "Hungund", "Ilkal", "Rabkavi Banhatti", "Mahalingpur", "Teradal", "Guledgudd", "Gokak", "Athani", "Chikkodi", "Nipani", "Bailhongal", "Saundatti", "Ramdurg", "Hukkeri", "Khanapur", "Kittur", "Raibag", "Sankeshwar", "Mudalagi", "Betageri", "Ron", "Nargund", "Mundargi", "Shirahatti", "Lakshmeshwar", "Gajendragad", "Ranebennur", "Byadgi", "Hirekerur", "Savanur", "Shiggaon", "Hangal", "Bankapura", "Rattihalli", "Navalgund", "Kundgol", "Kalghatgi", "Annigeri", "Alnavar"],
  "Kerala": ["Thiruvananthapuram", "Kochi", "Kozhikode", "Thrissur", "Kollam", "Kannur", "Alappuzha", "Palakkad", "Kottayam", "Malappuram", "Manjeri", "Kasaragod", "Pathanamthitta", "Ponnani", "Tirur", "Perinthalmanna", "Nilambur", "Kondotty", "Tanur", "Kottakkal", "Valanchery", "Parappanangadi", "Feroke", "Ramanattukara", "Koyilandy", "Vadakara", "Payyoli", "Mukkom", "Thamarassery", "Balussery", "Koduvally", "Thalassery", "Taliparamba", "Payyanur", "Mattannur", "Iritty", "Panoor", "Koothuparamba", "Anthoor", "Sreekandapuram", "Kanhangad", "Nileshwaram", "Cheruvathur", "Uppala", "Manjeshwaram", "Bekal", "Hosdurg", "Sulthan Bathery", "Kalpetta", "Mananthavady", "Vythiri", "Meppadi", "Pulpally", "Ambalavayal", "Changanassery", "Pala", "Ettumanoor", "Vaikom", "Erattupetta", "Kanjirappally", "Mundakayam", "Ponkunnam", "Thodupuzha", "Muvattupuzha", "Kothamangalam", "Perumbavoor", "Aluva", "Angamaly", "Kalamassery", "Thrippunithura", "Maradu", "Eloor", "North Paravur", "Piravom", "Koothattukulam", "Cherthala", "Kayamkulam", "Mavelikkara", "Chengannur", "Haripad", "Ambalappuzha", "Kuttanad", "Adoor", "Thiruvalla", "Pandalam", "Ranni", "Konni", "Mallappally", "Punalur", "Kottarakkara", "Karunagappally", "Paravur", "Chavara", "Anchal", "Pathanapuram", "Varkala", "Attingal", "Neyyattinkara", "Nedumangad", "Kazhakkoottam", "Kovalam", "Balaramapuram", "Kattakada", "Vithura", "Ponmudi", "Guruvayur", "Chavakkad", "Kunnamkulam", "Irinjalakuda", "Chalakudy", "Kodungallur", "Wadakkanchery", "Ottapalam", "Shoranur", "Pattambi", "Mannarkkad", "Chittur", "Alathur", "Cherpulassery", "Kuzhalmannam", "Nenmara", "Kollengode", "Munnar", "Adimali", "Kumily", "Kattappana", "Nedumkandam", "Peermade", "Vandiperiyar", "Devikulam"],
  "Madhya Pradesh": ["Bhopal", "Indore", "Jabalpur", "Gwalior", "Ujjain", "Sagar", "Rewa", "Satna", "Ratlam", "Dewas", "Burhanpur", "Khandwa", "Chhindwara", "Morena", "Singrauli", "Vidisha", "Sehore", "Raisen", "Hoshangabad (Narmadapuram)", "Itarsi", "Harda", "Betul", "Multai", "Amla", "Sarni", "Pipariya", "Sohagpur", "Pachmarhi", "Babai", "Budhni", "Ashta", "Ichhawar", "Nasrullaganj (Bhairunda)", "Shujalpur", "Kalapipal", "Mandsaur", "Neemuch", "Jaora", "Nagda", "Khachrod", "Mahidpur", "Tarana", "Badnagar", "Agar Malwa", "Susner", "Nalkheda", "Shajapur", "Maksi", "Sonkatch", "Hatpipliya", "Kannod", "Khategaon", "Bagli", "Manawar", "Dhar", "Pithampur", "Badnawar", "Sardarpur", "Kukshi", "Rajgarh", "Biaora", "Narsinghgarh", "Sarangpur", "Pachore", "Khilchipur", "Jirapur", "Guna", "Raghogarh", "Chachoda", "Aron", "Ashoknagar", "Chanderi", "Mungaoli", "Shivpuri", "Karera", "Pichhore", "Kolaras", "Pohri", "Sheopur", "Vijaypur", "Baroda", "Datia", "Seondha", "Bhander", "Bhind", "Gohad", "Lahar", "Mehgaon", "Ambah", "Porsa", "Sabalgarh", "Joura", "Kailaras", "Dabra", "Bhitarwar", "Tekanpur", "Orchha", "Niwari", "Prithvipur", "Tikamgarh", "Jatara", "Palera", "Khargapur", "Chhatarpur", "Nowgong", "Maharajpur", "Rajnagar", "Bijawar", "Bada Malhera", "Panna", "Ajaygarh", "Pawai", "Devendranagar", "Katni", "Murwara", "Maihar", "Nagod", "Amarpatan", "Rampur Baghelan", "Sidhi", "Churhat", "Rampur Naikin", "Waidhan", "Bargawan", "Deosar", "Shahdol", "Burhar", "Dhanpuri", "Beohari", "Jaisinghnagar", "Umaria", "Pali", "Nowrozabad", "Anuppur", "Kotma", "Bijuri", "Amarkantak", "Dindori", "Shahpura", "Mandla", "Nainpur", "Bichhiya", "Niwas", "Seoni", "Lakhnadon", "Barghat", "Chhapara", "Keolari", "Balaghat", "Waraseoni", "Katangi", "Baihar", "Lanji", "Paraswada", "Pandhurna", "Sausar", "Amarwara", "Parasia", "Junnardeo", "Harrai", "Narsinghpur", "Gadarwara", "Kareli", "Gotegaon", "Tendukheda", "Damoh", "Hatta", "Patharia", "Jabera", "Khurai", "Bina", "Rehli", "Garhakota", "Rahatgarh", "Deori", "Banda", "Khargone", "Barwaha", "Sanawad", "Kasrawad", "Maheshwar", "Mandleshwar", "Bhikangaon", "Barwani", "Sendhwa", "Anjad", "Pansemal", "Rajpur", "Alirajpur", "Jobat", "Bhabra", "Jhabua", "Thandla", "Petlawad", "Meghnagar", "Ranapur", "Nepanagar", "Harsud"],
  "Maharashtra": ["Mumbai", "Pune", "Nagpur", "Nashik", "Thane", "Navi Mumbai", "Chhatrapati Sambhajinagar", "Solapur", "Kolhapur", "Amravati", "Akola", "Nanded", "Jalgaon", "Sangli", "Satara", "Latur", "Ahmednagar (Ahilyanagar)", "Ratnagiri", "Chandrapur", "Dhule", "Malegaon", "Bhiwandi", "Kalyan", "Dombivli", "Ulhasnagar", "Ambernath", "Badlapur", "Mira-Bhayandar", "Vasai", "Virar", "Palghar", "Boisar", "Dahanu", "Talasari", "Jawhar", "Mokhada", "Wada", "Vikramgad", "Shahapur", "Murbad", "Karjat", "Khopoli", "Panvel", "Uran", "Pen", "Alibag", "Roha", "Mahad", "Mangaon", "Shrivardhan", "Murud", "Matheran", "Lonavala", "Khandala", "Talegaon Dabhade", "Chakan", "Rajgurunagar", "Shirur", "Ranjangaon", "Baramati", "Daund", "Indapur", "Saswad", "Jejuri", "Junnar", "Narayangaon", "Manchar", "Bhor", "Velhe", "Mulshi", "Pimpri-Chinchwad", "Dehu", "Alandi", "Talegaon", "Phaltan", "Karad", "Wai", "Mahabaleshwar", "Panchgani", "Koregaon", "Rahimatpur", "Vaduj", "Dahiwadi", "Mhaswad", "Patan", "Koynanagar", "Islampur", "Ashta", "Tasgaon", "Vita", "Palus", "Kavathe Mahankal", "Jat", "Miraj", "Kupwad", "Ichalkaranji", "Jaysingpur", "Kurundwad", "Kagal", "Gadhinglaj", "Ajra", "Chandgad", "Panhala", "Malkapur", "Shahuwadi", "Radhanagari", "Gargoti", "Kankavli", "Kudal", "Sawantwadi", "Vengurla", "Malvan", "Devgad", "Vaibhavwadi", "Dodamarg", "Chiplun", "Khed", "Dapoli", "Guhagar", "Lanja", "Rajapur", "Sangameshwar", "Mandangad", "Ganpatipule", "Pandharpur", "Barshi", "Akkalkot", "Sangola", "Mangalwedha", "Karmala", "Madha", "Kurduwadi", "Mohol", "Akluj", "Malshiras", "Tembhurni", "Osmanabad (Dharashiv)", "Tuljapur", "Omerga", "Kalamb", "Paranda", "Bhoom", "Washi", "Naldurg", "Beed", "Georai", "Majalgaon", "Parli Vaijnath", "Ambajogai", "Kaij", "Ashti", "Patoda", "Shirur Kasar", "Dharur", "Wadwani", "Jalna", "Ambad", "Partur", "Bhokardan", "Jafrabad", "Badnapur", "Ghansawangi", "Mantha", "Paithan", "Gangapur", "Vaijapur", "Sillod", "Kannad", "Khuldabad", "Soygaon", "Phulambri", "Deglur", "Mukhed", "Kandhar", "Loha", "Hadgaon", "Himayatnagar", "Bhokar", "Biloli", "Naigaon", "Dharmabad", "Umri", "Kinwat", "Mahur", "Ardhapur", "Udgir", "Ausa", "Nilanga", "Ahmedpur", "Chakur", "Renapur", "Shirur Anantpal", "Jalkot", "Deoni", "Parbhani", "Gangakhed", "Jintur", "Selu", "Pathri", "Manwath", "Purna", "Sonpeth", "Palam", "Hingoli", "Kalamnuri", "Basmat", "Sengaon", "Aundha Nagnath", "Washim", "Karanja Lad", "Mangrulpir", "Risod", "Malegaon (Washim)", "Manora", "Akot", "Balapur", "Murtijapur", "Telhara", "Patur", "Barshitakli", "Buldhana", "Khamgaon", "Shegaon", "Nandura", "Jalgaon Jamod", "Chikhli", "Deulgaon Raja", "Mehkar", "Lonar", "Sindkhed Raja", "Motala", "Sangrampur", "Yavatmal", "Pusad", "Wani", "Digras", "Darwha", "Umarkhed", "Ghatanji", "Pandharkawada", "Ralegaon", "Arni", "Babhulgaon", "Ner", "Mahagaon", "Achalpur", "Paratwada", "Chandur Bazar", "Chandur Railway", "Daryapur", "Anjangaon Surji", "Warud", "Morshi", "Dhamangaon Railway", "Nandgaon Khandeshwar", "Chikhaldara", "Kamptee", "Hingna", "Butibori", "Umred", "Katol", "Narkhed", "Saoner", "Kalmeshwar", "Ramtek", "Parseoni", "Mouda", "Kuhi", "Bhiwapur", "Wardha", "Hinganghat", "Arvi", "Pulgaon", "Deoli", "Seloo", "Sindi", "Samudrapur", "Ballarpur", "Warora", "Bhadravati", "Rajura", "Mul", "Brahmapuri", "Nagbhid", "Chimur", "Sindewahi", "Gadchandur", "Gondpipri", "Korpana", "Gadchiroli", "Armori", "Desaiganj", "Chamorshi", "Aheri", "Sironcha", "Dhanora", "Kurkheda", "Bhamragad", "Etapalli", "Gondia", "Tirora", "Amgaon", "Deori", "Arjuni Morgaon", "Goregaon", "Salekasa", "Sadak Arjuni", "Bhandara", "Tumsar", "Pauni", "Sakoli", "Lakhandur", "Mohadi", "Lakhani", "Sinnar", "Igatpuri", "Trimbakeshwar", "Niphad", "Lasalgaon", "Yeola", "Nandgaon", "Manmad", "Satana", "Kalwan", "Dindori", "Pimpalgaon Baswant", "Ozar", "Chandwad", "Deola", "Surgana", "Peth", "Shirpur", "Dondaicha", "Sakri", "Sindkheda", "Nandurbar", "Shahada", "Taloda", "Akkalkuwa", "Navapur", "Dhadgaon", "Bhusawal", "Chalisgaon", "Pachora", "Amalner", "Chopda", "Raver", "Yawal", "Savda", "Faizpur", "Erandol", "Dharangaon", "Parola", "Bhadgaon", "Jamner", "Bodwad", "Muktainagar"],
  "Manipur": ["Imphal", "Thoubal", "Kakching", "Bishnupur", "Churachandpur", "Ukhrul", "Senapati", "Tamenglong", "Jiribam", "Moreh", "Moirang", "Nambol", "Wangoi", "Lilong", "Mayang Imphal", "Yairipok", "Wangkhem", "Heirok", "Sugnu", "Waikhong", "Hiyanglam", "Kumbi", "Oinam", "Ningthoukhong", "Khangabok", "Khongjom", "Sekmai", "Lamshang", "Lamlai", "Andro", "Yambem", "Porompat", "Lamlong", "Khurai", "Singjamei", "Wangjing", "Pallel", "Tengnoupal", "Machi", "Kasom Khullen", "Kamjong", "Phungyar", "Jessami", "Chandel", "Chakpikarong", "Pherzawl", "Parbung", "Thanlon", "Henglep", "Kangpokpi", "Saitu", "Saikul", "Motbung", "Noney", "Nungba", "Tamei", "Tousem", "Khoupum", "Mao", "Maram", "Tadubi", "Paomata"],
  "Meghalaya": ["Shillong", "Tura", "Jowai", "Nongstoin", "Williamnagar", "Baghmara", "Resubelpara", "Khliehriat", "Nongpoh", "Mairang", "Sohra", "Pynursla", "Mawphlang", "Mawkyrwat", "Ranikor", "Amlarem", "Dawki", "Sutnga", "Lad Rymbai", "Cherrapunji", "Shella", "Umsning", "Byrnihat", "Khanapara", "Umiam", "Ri Bhoi", "Mendipathar", "Bajengdoba", "Dadenggre", "Tikrikilla", "Phulbari", "Mahendraganj", "Ampati", "Salmanpara", "Dalu", "Rongram", "Selsella", "Chokpot", "Rongjeng", "Songsak", "Samanda", "Nartiang", "Shangpung", "Laskein", "Raliang", "Nongtalang", "Umkiang"],
  "Mizoram": ["Aizawl", "Lunglei", "Champhai", "Kolasib", "Serchhip", "Saiha", "Lawngtlai", "Mamit", "Saitual", "Khawzawl", "Hnahthial", "Vairengte", "Bairabi", "Bilkhawthlir", "Kawnpui", "Thingdawl", "Zawlnuam", "West Phaileng", "Lengpui", "Sairang", "Darlawn", "Seling", "Keifang", "Thenzawl", "North Vanlaiphai", "East Lungdar", "Hmuifang", "Hualngohmun", "Biate", "Khawhai", "Khawbung", "Zokhawthar", "Ngopa", "Farkawn", "Dungtlang", "Tlabung", "Bunghmun", "Chawngte", "Sangau", "Tuipang", "Phura", "Bualpui", "Demagiri"],
  "Nagaland": ["Kohima", "Dimapur", "Mokokchung", "Wokha", "Tuensang", "Mon", "Zunheboto", "Phek", "Kiphire", "Longleng", "Peren", "Chumoukedima", "Niuland", "Tseminyu", "Shamator", "Noklak", "Pfutsero", "Chozuba", "Meluri", "Jalukie", "Tening", "Medziphema", "Seithekema", "Sovima", "Diphupar", "Kuhuboto", "Dhansiripar", "Bhandari", "Sanis", "Wozhuro", "Aboi", "Tizit", "Naginimora", "Wakching", "Tobu", "Chen", "Mangkolemba", "Changtongya", "Tuli", "Longchem", "Akuluto", "Aghunato", "Satakha", "Suruhuto", "Seyochung", "Pungro", "Thonoknyu", "Chessore", "Noksen", "Longkhim", "Chare", "Chingmei", "Angjangyang"],
  "Odisha": ["Bhubaneswar", "Cuttack", "Rourkela", "Berhampur", "Sambalpur", "Puri", "Balasore", "Baripada", "Bhadrak", "Jharsuguda", "Jeypore", "Angul", "Dhenkanal", "Kendujhar", "Balangir", "Bargarh", "Bhawanipatna", "Rayagada", "Koraput", "Nabarangpur", "Malkangiri", "Paralakhemundi", "Chhatrapur", "Aska", "Hinjilicut", "Digapahandi", "Bhanjanagar", "Polasara", "Buguda", "Kodala", "Kabisuryanagar", "Gopalpur", "Rambha", "Khallikote", "Purushottampur", "Sorada", "Dharakote", "Patrapur", "Chikiti", "Sunabeda", "Semiliguda", "Kotpad", "Boipariguda", "Laxmipur", "Kundra", "Borigumma", "Umerkote", "Dabugam", "Papadahandi", "Tentulikhunti", "Jharigam", "Chandahandi", "Raighar", "Mathili", "Kalimela", "Chitrakonda", "Balimela", "Motu", "Muniguda", "Gunupur", "Gudari", "Bissam Cuttack", "Padmapur", "Kashipur", "Tikiri", "Therubali", "Kalyansinghpur", "Phulbani", "Baliguda", "G. Udayagiri", "Daringbadi", "Raikia", "Tikabali", "K. Nuagaon", "Kotagarh", "Boudh", "Kantamal", "Harabhanga", "Sonepur", "Binka", "Tarbha", "Dunguripali", "Ulunda", "Patnagarh", "Titlagarh", "Kantabanji", "Tusura", "Saintala", "Loisingha", "Khaprakhol", "Belpara", "Bangomunda", "Khariar", "Nuapada", "Sinapali", "Boden", "Komna", "Jonk", "Dharmagarh", "Junagarh", "Kesinga", "Narla", "Lanjigarh", "Kokasara", "Golamunda", "Jaipatna", "Thuamul Rampur", "Karlamunda", "Rengali", "Kuchinda", "Rairakhol", "Bamra", "Burla", "Hirakud", "Brajarajnagar", "Belpahar", "Lakhanpur", "Laikera", "Kolabira", "Sundargarh", "Rajgangpur", "Biramitrapur", "Bonai", "Lahunipara", "Koida", "Lathikata", "Kutra", "Talsara", "Hemgir", "Lephripara", "Deogarh", "Barkote", "Reamal", "Tileibani", "Talcher", "Athmallik", "Pallahara", "Banarpal", "Chhendipada", "Kaniha", "Kamakhyanagar", "Bhuban", "Hindol", "Gondia", "Parjang", "Odapada", "Jajpur", "Jajpur Road", "Vyasanagar", "Dharmasala", "Binjharpur", "Bari", "Dasarathpur", "Korei", "Sukinda", "Danagadi", "Kendrapara", "Pattamundai", "Rajnagar", "Aul", "Rajkanika", "Mahakalapada", "Marsaghai", "Derabish", "Jagatsinghpur", "Paradeep", "Kujang", "Tirtol", "Raghunathpur", "Balikuda", "Ersama", "Naugaon", "Nimapara", "Pipili", "Konark", "Satyabadi", "Brahmagiri", "Kakatpur", "Astaranga", "Delanga", "Khordha", "Jatni", "Banapur", "Balugaon", "Tangi", "Begunia", "Bolagarh", "Nayagarh", "Khandapada", "Daspalla", "Ranpur", "Odagaon", "Gania", "Bhapur", "Nilagiri", "Soro", "Jaleswar", "Basta", "Remuna", "Simulia", "Khaira", "Baliapal", "Bhograi", "Bahanaga", "Oupada", "Udala", "Rairangpur", "Karanjia", "Betnoti", "Bangriposi", "Bisoi", "Jashipur", "Thakurmunda", "Kaptipada", "Tiring", "Bahalda", "Champua", "Barbil", "Joda", "Anandapur", "Ghatagaon", "Harichandanpur", "Telkoi", "Patna", "Banspal", "Hatadihi", "Ghasipura"],
  "Punjab": ["Ludhiana", "Amritsar", "Jalandhar", "Patiala", "Bathinda", "Mohali", "Hoshiarpur", "Pathankot", "Moga", "Batala", "Abohar", "Firozpur", "Kapurthala", "Sangrur", "Khanna", "Phagwara", "Barnala", "Malerkotla", "Rajpura", "Zirakpur", "Kharar", "Kurali", "Dera Bassi", "Banur", "Lalru", "Naya Gaon", "Rupnagar", "Anandpur Sahib", "Nangal", "Morinda", "Chamkaur Sahib", "Kiratpur Sahib", "Fatehgarh Sahib", "Sirhind", "Mandi Gobindgarh", "Bassi Pathana", "Amloh", "Nabha", "Samana", "Patran", "Ghanaur", "Sanaur", "Sunam", "Dhuri", "Lehragaga", "Moonak", "Bhawanigarh", "Dirba", "Ahmedgarh", "Longowal", "Cheema", "Sherpur", "Budhlada", "Mansa", "Sardulgarh", "Bareta", "Bhikhi", "Maur", "Rampura Phul", "Bhucho Mandi", "Goniana", "Talwandi Sabo", "Raman", "Bhagta Bhai Ka", "Kot Fatta", "Kot Shamir", "Muktsar", "Malout", "Gidderbaha", "Lambi", "Bariwala", "Faridkot", "Kotkapura", "Jaitu", "Bajakhana", "Sadiq", "Zira", "Makhu", "Talwandi Bhai", "Guru Har Sahai", "Mamdot", "Fazilka", "Jalalabad", "Arniwala", "Khuian Sarwar", "Balluana", "Sri Ganganagar (Rajasthan)", "Tarn Taran", "Patti", "Khem Karan", "Bhikhiwind", "Goindwal Sahib", "Khadoor Sahib", "Chohla Sahib", "Jandiala Guru", "Ajnala", "Majitha", "Rayya", "Beas", "Baba Bakala", "Ramdas", "Rajasansi", "Attari", "Gurdaspur", "Dhariwal", "Dinanagar", "Qadian", "Kalanaur", "Dera Baba Nanak", "Fatehgarh Churian", "Sri Hargobindpur", "Sujanpur", "Narot Jaimal Singh", "Shahpur Kandi", "Mukerian", "Dasuya", "Tanda Urmar", "Garhdiwala", "Hajipur", "Talwara", "Mahilpur", "Garhshankar", "Hariana", "Sham Chaurasi", "Chabbewal", "Balachaur", "Nawanshahr", "Banga", "Rahon", "Jadla", "Aur", "Phillaur", "Goraya", "Nurmahal", "Nakodar", "Shahkot", "Kartarpur", "Adampur", "Bhogpur", "Alawalpur", "Lohian Khas", "Sultanpur Lodhi", "Begowal", "Bholath", "Nadala", "Dhilwan", "Fattu Dhinga", "Sultanwind", "Samrala", "Machhiwara", "Doraha", "Sahnewal", "Raikot", "Jagraon", "Mullanpur Dakha", "Payal", "Maloud", "Sidhwan Bet", "Bagha Purana", "Nihal Singh Wala", "Dharamkot", "Badhni Kalan", "Kot Ise Khan"],
  "Rajasthan": ["Jaipur", "Jodhpur", "Udaipur", "Kota", "Ajmer", "Bikaner", "Alwar", "Bharatpur", "Bhilwara", "Sikar", "Pali", "Sri Ganganagar", "Chittorgarh", "Barmer", "Jaisalmer", "Tonk", "Bundi", "Baran", "Jhalawar", "Dausa", "Dholpur", "Karauli", "Sawai Madhopur", "Nagaur", "Didwana", "Kuchaman City", "Makrana", "Merta City", "Degana", "Ladnun", "Nawa", "Parbatsar", "Jayal", "Khinvsar", "Mundwa", "Nokha", "Kolayat", "Lunkaransar", "Sri Dungargarh", "Khajuwala", "Chhatargarh", "Anupgarh", "Suratgarh", "Raisinghnagar", "Padampur", "Sadulshahar", "Karanpur", "Kesrisinghpur", "Gajsinghpur", "Gharsana", "Vijaynagar", "Hanumangarh", "Nohar", "Bhadra", "Pilibanga", "Sangaria", "Rawatsar", "Tibbi", "Ellenabad (Haryana)", "Churu", "Ratangarh", "Sujangarh", "Sardarshahar", "Rajgarh", "Taranagar", "Bidasar", "Chhapar", "Rajaldesar", "Jhunjhunu", "Nawalgarh", "Pilani", "Chirawa", "Khetri", "Mandawa", "Mukundgarh", "Udaipurwati", "Surajgarh", "Bissau", "Fatehpur", "Laxmangarh", "Neem Ka Thana", "Sri Madhopur", "Reengus", "Khandela", "Danta Ramgarh", "Ramgarh Shekhawati", "Kotputli", "Behror", "Shahpura", "Viratnagar", "Chomu", "Sambhar", "Phulera", "Jobner", "Bagru", "Chaksu", "Bassi", "Jamwa Ramgarh", "Amer", "Kishangarh", "Nasirabad", "Beawar", "Pushkar", "Kekri", "Sarwar", "Masuda", "Bijainagar", "Bandanwara", "Gulabpura", "Jahazpur", "Mandalgarh", "Asind", "Gangapur", "Raipur", "Banera", "Hurda", "Bijoliya", "Kotri", "Mandal", "Kapasan", "Nimbahera", "Begun", "Rawatbhata", "Bari Sadri", "Dungla", "Gangrar", "Rashmi", "Bhadesar", "Pratapgarh", "Chhoti Sadri", "Dhariyawad", "Arnod", "Peepalkhoont", "Banswara", "Kushalgarh", "Garhi", "Ghatol", "Bagidora", "Sajjangarh", "Dungarpur", "Sagwara", "Aspur", "Simalwara", "Bichhiwara", "Galiyakot", "Sirohi", "Abu Road", "Mount Abu", "Pindwara", "Sheoganj", "Reodar", "Jalore", "Bhinmal", "Sanchore", "Raniwara", "Sayla", "Ahore", "Jaswantpura", "Bilara", "Pipar City", "Osian", "Phalodi", "Bap", "Bhopalgarh", "Shergarh", "Luni", "Tinwari", "Mathania", "Balesar", "Pokaran", "Fatehgarh", "Sam", "Ramgarh", "Baytu", "Balotra", "Siwana", "Pachpadra", "Gudamalani", "Chohtan", "Dhorimanna", "Sheo", "Kherwara", "Salumbar", "Gogunda", "Jhadol", "Mavli", "Vallabhnagar", "Fatehnagar", "Kanore", "Bhinder", "Nathdwara", "Rajsamand", "Kankroli", "Amet", "Deogarh", "Railmagra", "Kumbhalgarh", "Bhim", "Gangapur City", "Hindaun City", "Todabhim", "Mahwa", "Lalsot", "Bandikui", "Baswa", "Sikrai", "Mandawar", "Tijara", "Bhiwadi", "Khairthal", "Kishangarh Bas", "Govindgarh", "Lakshmangarh", "Nadbai", "Deeg", "Kaman", "Nagar", "Kumher", "Bayana", "Weir", "Rupbas", "Bari", "Rajakhera", "Baseri", "Sarmathura", "Sapotra", "Bonli", "Chauth Ka Barwara", "Khandar", "Uniara", "Niwai", "Deoli", "Malpura", "Todaraisingh", "Piplu", "Indergarh", "Lakheri", "Nainwa", "Keshoraipatan", "Mangrol", "Anta", "Chhabra", "Atru", "Kishanganj", "Shahbad", "Ramganj Mandi", "Sangod", "Itawa", "Digod", "Kanwas", "Jhalrapatan", "Bhawani Mandi", "Pirawa", "Aklera", "Khanpur", "Manohar Thana"],
  "Sikkim": ["Gangtok", "Namchi", "Gyalshing", "Mangan", "Rangpo", "Singtam", "Jorethang", "Soreng", "Pakyong", "Rongli", "Rhenock", "Rorathang", "Majitar", "Ranipool", "Tadong", "Deorali", "Arithang", "Sichey", "Burtuk", "Chandmari", "Upper Tadong", "Lower Tadong", "Tashiding", "Yuksom", "Pelling", "Dentam", "Uttarey", "Rinchenpong", "Legship", "Sombaria", "Kaluk", "Melli", "Namthang", "Ravangla", "Yangang", "Temi", "Tarku", "Makha", "Dikchu", "Chungthang", "Lachen", "Lachung", "Phodong", "Kabi", "Dzongu", "Hee Bermiok", "Martam", "Assam Lingzey", "Aritar", "Zuluk", "Kupup"],
  "Tamil Nadu": ["Chennai", "Coimbatore", "Madurai", "Tiruchirappalli", "Salem", "Tiruppur", "Erode", "Tirunelveli", "Vellore", "Thoothukudi", "Dindigul", "Thanjavur", "Hosur", "Nagercoil", "Karur", "Kanchipuram", "Cuddalore", "Sivakasi", "Kumbakonam", "Mayiladuthurai", "Nagapattinam", "Tiruvarur", "Karaikudi", "Pudukkottai", "Ramanathapuram", "Paramakudi", "Rameswaram", "Sivaganga", "Devakottai", "Manamadurai", "Aruppukkottai", "Virudhunagar", "Rajapalayam", "Srivilliputhur", "Sattur", "Tiruchuli", "Watrap", "Sankarankovil", "Tenkasi", "Shenkottai", "Kadayanallur", "Puliyangudi", "Ambasamudram", "Cheranmahadevi", "Valliyur", "Nanguneri", "Thisayanvilai", "Kovilpatti", "Ettayapuram", "Vilathikulam", "Tiruchendur", "Kayalpattinam", "Arumuganeri", "Udangudi", "Sathankulam", "Srivaikuntam", "Eral", "Colachel", "Padmanabhapuram", "Thuckalay", "Marthandam", "Kuzhithurai", "Kaliyakkavilai", "Karungal", "Suchindram", "Bhoothapandi", "Thiruvattar", "Kanyakumari", "Palayamkottai", "Alangulam", "Surandai", "Pavoorchatram", "Papanasam", "Palani", "Oddanchatram", "Vedasandur", "Natham", "Nilakottai", "Batlagundu", "Kodaikanal", "Chinnalapatti", "Athoor", "Theni", "Periyakulam", "Bodinayakanur", "Cumbum", "Uthamapalayam", "Chinnamanur", "Andipatti", "Gudalur", "Kombai", "Devadanapatti", "Melur", "Thirumangalam", "Usilampatti", "Vadipatti", "Sholavandan", "Peraiyur", "T. Kallupatti", "Avaniyapuram", "Thiruparankundram", "Tirumangalam", "Tiruppuvanam", "Ilayangudi", "Kalaiyarkoil", "Singampunari", "Kallal", "Tirupattur (Sivaganga)", "Chettinad", "Kanadukathan", "Aranthangi", "Alangudi", "Keeranur", "Ponnamaravathi", "Gandarvakottai", "Karambakudi", "Viralimalai", "Annavasal", "Manapparai", "Lalgudi", "Musiri", "Thuraiyur", "Thottiyam", "Thiruverumbur", "Srirangam", "Samayapuram", "Pullambadi", "Uppiliapuram", "Thathiengarpet", "Perambalur", "Ariyalur", "Jayankondam", "Udayarpalayam", "Sendurai", "Kunnam", "Veppanthattai", "Alathur", "Pattukkottai", "Peravurani", "Orathanadu", "Thiruvaiyaru", "Thirukattupalli", "Vallam", "Ayyampettai", "Aduthurai", "Swamimalai", "Thirubuvanam", "Sirkazhi", "Vaitheeswaran Koil", "Tharangambadi", "Poraiyar", "Kuthalam", "Manalmedu", "Kollidam", "Velankanni", "Vedaranyam", "Thirukkuvalai", "Kilvelur", "Nagore", "Mannargudi", "Thiruthuraipoondi", "Needamangalam", "Valangaiman", "Nannilam", "Koradacheri", "Muthupet", "Chidambaram", "Neyveli", "Panruti", "Virudhachalam", "Bhuvanagiri", "Parangipettai", "Kattumannarkoil", "Kurinjipadi", "Tittakudi", "Pennadam", "Srimushnam", "Vadalur", "Nellikuppam", "Kullanchavadi", "Villupuram", "Tindivanam", "Gingee", "Kallakurichi", "Ulundurpet", "Sankarapuram", "Tirukoilur", "Marakkanam", "Vikravandi", "Vanur", "Thirunavalur", "Rishivandiyam", "Chinnasalem", "Manalurpet", "Thiyagadurgam", "Tiruvannamalai", "Arani", "Cheyyar", "Vandavasi", "Polur", "Chengam", "Kilpennathur", "Chetpet", "Kalasapakkam", "Peranamallur", "Desur", "Tiruvethipuram", "Vettavalam", "Tirupattur", "Vaniyambadi", "Ambur", "Jolarpettai", "Natrampalli", "Alangayam", "Pernambut", "Gudiyatham", "Katpadi", "Arcot", "Ranipet", "Walajapet", "Sholinghur", "Arakkonam", "Nemili", "Kaveripakkam", "Kalavai", "Timiri", "Sriperumbudur", "Uthiramerur", "Walajabad", "Kundrathur", "Mangadu", "Poonamallee", "Avadi", "Ambattur", "Tiruvallur", "Tiruttani", "Ponneri", "Gummidipoondi", "Minjur", "Tirumazhisai", "Tirunindravur", "Thiruvallur", "Pallipattu", "R.K. Pet", "Red Hills", "Madhavaram", "Manali", "Ennore", "Tiruvottiyur", "Perambur", "Kolathur", "Anna Nagar", "T. Nagar", "Adyar", "Velachery", "Tambaram", "Pallavaram", "Chromepet", "Pammal", "Anakaputhur", "Perungalathur", "Vandalur", "Guduvancheri", "Maraimalai Nagar", "Chengalpattu", "Mahabalipuram", "Thiruporur", "Kelambakkam", "Thirukazhukundram", "Madurantakam", "Acharapakkam", "Tiruporur", "Kalpakkam", "Pollachi", "Mettupalayam", "Valparai", "Sulur", "Annur", "Kinathukadavu", "Madukkarai", "Periyanaickenpalayam", "Thondamuthur", "Karamadai", "Sirumugai", "Negamam", "Anaimalai", "Udumalpet", "Palladam", "Avinashi", "Dharapuram", "Kangeyam", "Vellakoil", "Muthur", "Madathukulam", "Tiruppur North", "Tiruppur South", "Bhavani", "Gobichettipalayam", "Sathyamangalam", "Perundurai", "Chennimalai", "Kodumudi", "Anthiyur", "Nambiyur", "Modakurichi", "Ammapet", "Punjai Puliampatti", "Nallampatti", "Attur", "Mettur", "Edappadi", "Sankagiri", "Omalur", "Yercaud", "Vazhapadi", "Gangavalli", "Thalaivasal", "Pethanaickenpalayam", "Jalakandapuram", "Tharamangalam", "Mecheri", "Namakkal", "Rasipuram", "Tiruchengode", "Kumarapalayam", "Pallipalayam", "Paramathi Velur", "Mohanur", "Sendamangalam", "Kolli Hills", "Erumaipatti", "Velagoundampatti", "Dharmapuri", "Harur", "Palacode", "Pennagaram", "Pappireddipatti", "Karimangalam", "Nallampalli", "Krishnagiri", "Denkanikottai", "Uthangarai", "Bargur", "Pochampalli", "Kelamangalam", "Shoolagiri", "Thally", "Anchetty", "Nilgiris", "Ooty (Udhagamandalam)", "Coonoor", "Kotagiri", "Pandalur", "Wellington", "Ketti", "Aravankadu", "Naduvattam", "Masinagudi", "Devala", "Cherambadi"],
  "Telangana": ["Hyderabad", "Secunderabad", "Warangal", "Hanamkonda", "Karimnagar", "Nizamabad", "Khammam", "Ramagundam", "Mahabubnagar", "Siddipet", "Suryapet", "Nalgonda", "Adilabad", "Mancherial", "Kothagudem", "Sangareddy", "Medak", "Kamareddy", "Jagtial", "Peddapalli", "Nirmal", "Bodhan", "Armoor", "Korutla", "Metpally", "Vemulawada", "Sircilla", "Huzurabad", "Jammikunta", "Husnabad", "Choppadandi", "Dharmapuri", "Raikal", "Mallial", "Kathlapur", "Ibrahimpatnam", "Jagtial Rural", "Nizamabad Rural", "Banswada", "Yellareddy", "Bichkunda", "Pitlam", "Jukkal", "Madnoor", "Varni", "Navipet", "Balkonda", "Mortad", "Bheemgal", "Dichpally", "Jakranpally", "Nandipet", "Nizam Sagar", "Domakonda", "Machareddy", "Nagireddypet", "Tadwai", "Lingampet", "Rajampet", "Gandhari", "Bhiknoor", "Ramareddy", "Sadasivanagar", "Birkur", "Nasrullabad", "Rudrur", "Kotagiri", "Renjal", "Makloor", "Indalwai", "Sirikonda", "Dharpally", "Velpur", "Kammarpally", "Yergatla", "Mupkal", "Utnoor", "Ichoda", "Boath", "Bela", "Jainath", "Tamsi", "Talamadugu", "Bazarhathnoor", "Gudihatnoor", "Indervelly", "Narnoor", "Gadiguda", "Mavala", "Neredigonda", "Kerameri", "Asifabad", "Kagaznagar", "Sirpur", "Rebbena", "Wankidi", "Jainoor", "Lingapur", "Tiryani", "Bejjur", "Dahegaon", "Kouthala", "Chintalamanepally", "Penchikalpet", "Bhainsa", "Khanapur", "Mudhole", "Kubeer", "Basar", "Dilawarpur", "Mamda", "Laxmanchanda", "Sarangapur", "Kaddam", "Soan", "Narsapur G", "Pembi", "Bellampalli", "Mandamarri", "Luxettipet", "Chennur", "Jaipur", "Kotapalli", "Nennel", "Bheemaram", "Dandepalli", "Jannaram", "Kasipet", "Tandur", "Vemanpally", "Hajipur", "Ramakrishnapur", "Srirampur", "Godavarikhani", "Sultanabad", "Manthani", "Ramagiri", "Palakurthy", "Julapalli", "Eligaid", "Dharmaram", "Odela", "Kalva Srirampur", "Mutharam", "Kamanpur", "Yellandu", "Palwancha", "Bhadrachalam", "Manuguru", "Aswaraopeta", "Sathupalli", "Madhira", "Wyra", "Kusumanchi", "Nelakondapalli", "Bonakal", "Chintakani", "Tirumalayapalem", "Mudigonda", "Raghunadhapalem", "Konijerla", "Kallur", "Enkoor", "Tallada", "Penuballi", "Vemsoor", "Dammapeta", "Mulakalapalli", "Burgampahad", "Pinapaka", "Cherla", "Dummugudem", "Venkatapuram", "Wazeed", "Tekulapalli", "Gundala", "Julurpad", "Chandrugonda", "Annapureddypalli", "Sujathanagar", "Laxmidevipalli", "Aswapuram", "Karakagudem", "Kazipet", "Parkal", "Narsampet", "Wardhannapet", "Jangaon", "Station Ghanpur", "Ghanpur", "Zaffergadh", "Bachannapet", "Raghunathpalle", "Devaruppula", "Lingalaghanpur", "Kodakandla", "Cherial", "Maddur", "Komuravelli", "Dhoolmitta", "Pembarthy", "Mulugu", "Eturnagaram", "Mangapet", "Tadvai", "Govindaraopet", "Venkatapur", "Kannaigudem", "Wajedu", "Mahabubabad", "Dornakal", "Maripeda", "Thorrur", "Kesamudram", "Garla", "Bayyaram", "Kuravi", "Nellikudur", "Narsimhulapet", "Chinnagudur", "Gudur", "Kothaguda", "Gangaram", "Danthalapalle", "Pedda Vangara", "Yadadri Bhuvanagiri", "Bhongir", "Yadagirigutta", "Alair", "Mothkur", "Choutuppal", "Pochampally", "Valigonda", "Ramannapet", "Bibinagar", "Bommalaramaram", "Turkapally", "Rajapet", "Atmakur M", "Addagudur", "Narayanpur", "Miryalaguda", "Devarakonda", "Nakrekal", "Huzurnagar", "Kodad", "Nereducherla", "Tirumalagiri", "Chivvemla", "Penpahad", "Munagala", "Mellacheruvu", "Mattampally", "Palakeedu", "Garidepally", "Chilkur", "Ananthagiri", "Mothey", "Nuthankal", "Nagaram", "Jajireddygudem", "Thungathurthy", "Shaligouraram", "Kattangur", "Narketpally", "Chityal", "Munugode", "Chandur", "Marriguda", "Chintapally", "Peddavoora", "Nidamanur", "Tripuraram", "Vemulapally", "Madugulapally", "Kanagal", "Tipparthy", "Kethepally", "Kangal", "Damaracherla", "Adavidevulapally", "Gurazala (Andhra Pradesh)", "Jadcherla", "Badepally", "Narayanpet", "Makthal", "Kosgi", "Kodangal", "Gadwal", "Wanaparthy", "Nagarkurnool", "Achampet", "Kalwakurthy", "Kollapur", "Alampur", "Ieeja", "Pebbair", "Kothakota", "Atmakur", "Amangal", "Shadnagar", "Farooqnagar", "Keshampet", "Kondurg", "Balanagar", "Midjil", "Rajapur", "Nawabpet", "Hanwada", "Bhoothpur", "Addakal", "Devarkadra", "Moosapet", "Koilkonda", "Gandeed", "Mohammadabad", "Dhanwada", "Marikal", "Utkoor", "Damaragidda", "Krishna", "Maganoor", "Narva", "Chinnachintakunta", "Peddamandadi", "Gopalpet", "Pangal", "Revally", "Srirangapur", "Veepanagandla", "Chinnambavi", "Lingal", "Balmoor", "Uppununthala", "Telkapally", "Tadoor", "Bijinapally", "Thimmajipet", "Vangoor", "Charakonda", "Urkonda", "Veldanda", "Madgul", "Talakondapally", "Kadthal", "Kandukur", "Maheshwaram", "Adibatla", "Tukkuguda", "Shamshabad", "Rajendranagar", "Serilingampally", "Kukatpally", "Quthbullapur", "Malkajgiri", "Medchal", "Kompally", "Dundigal", "Bachupally", "Nizampet", "Patancheru", "Ramachandrapuram", "Ameenpur", "Beeramguda", "Tellapur", "Gachibowli", "Kondapur", "Miyapur", "Chandanagar", "Lingampally", "Uppal", "Nagole", "LB Nagar", "Hayathnagar", "Vanasthalipuram", "Badangpet", "Meerpet", "Jalpally", "Balapur", "Boduppal", "Peerzadiguda", "Ghatkesar", "Pocharam", "Keesara", "Shamirpet", "Alwal", "Kapra", "Jawaharnagar", "Dammaiguda", "Thumkunta", "Toopran", "Gajwel", "Dubbak", "Narsapur", "Zaheerabad", "Sadasivpet", "Andole", "Jogipet", "Narayankhed", "Kohir", "Jharasangam", "Nyalkal", "Munipally", "Pulkal", "Hathnoora", "Raikode", "Sirgapoor", "Kalher", "Kangti", "Manoor", "Regode", "Alladurg", "Tekmal", "Papannapet", "Shivampet", "Kowdipally", "Chegunta", "Ramayampet", "Yeldurthy", "Shankarampet", "Kulcharam", "Haveli Ghanpur"],
  "Tripura": ["Agartala", "Udaipur", "Dharmanagar", "Kailashahar", "Belonia", "Ambassa", "Khowai", "Sabroom", "Bishalgarh", "Ranirbazar", "Jirania", "Mohanpur", "Teliamura", "Amarpur", "Kumarghat", "Kamalpur", "Sonamura", "Melaghar", "Santirbazar", "Panisagar", "Kadamtala", "Kanchanpur", "Pecharthal", "Fatikroy", "Jampui Hills", "Vanghmun", "Manu", "Chailengta", "Longtharai Valley", "Gandacherra", "Raishyabari", "Karbook", "Silachari", "Natunbazar", "Ompi", "Kakraban", "Matabari", "Tepania", "Jolaibari", "Hrishyamukh", "Rajnagar", "Rupaichari", "Poangbari", "Kathalia", "Boxanagar", "Nalchar", "Dhanpur", "Charilam", "Dukli", "Bamutia", "Lefunga", "Mandai", "Hezamara", "Tulashikhar", "Padmabil", "Mungiakami", "Kalyanpur", "Kanchanmala", "Champahour", "Durga Chowmuhani", "Salema", "Halahali", "Chandipur", "Gournagar", "Yubarajnagar", "Jubarajnagar", "Damcherra", "Dasda", "Laljuri"],
  "Uttar Pradesh": ["Lucknow", "Kanpur", "Varanasi", "Agra", "Prayagraj", "Ghaziabad", "Noida", "Greater Noida", "Meerut", "Gorakhpur", "Bareilly", "Aligarh", "Moradabad", "Mathura", "Jhansi", "Ayodhya", "Saharanpur", "Firozabad", "Muzaffarnagar", "Rampur", "Shahjahanpur", "Farrukhabad", "Fatehgarh", "Etawah", "Mainpuri", "Etah", "Kasganj", "Hathras", "Bulandshahr", "Hapur", "Modinagar", "Muradnagar", "Loni", "Dadri", "Sikandrabad", "Khurja", "Jewar", "Dankaur", "Rabupura", "Jahangirpur", "Anupshahr", "Dibai", "Shikarpur", "Siyana", "Gulaothi", "Jahangirabad", "Garhmukteshwar", "Pilkhuwa", "Dhaulana", "Dasna", "Sahibabad", "Indirapuram", "Vasundhara", "Kaushambi", "Greater Noida West", "Baraut", "Baghpat", "Khekra", "Chhaprauli", "Budhana", "Khatauli", "Jansath", "Shamli", "Kairana", "Kandhla", "Thana Bhawan", "Un", "Jalalabad", "Deoband", "Gangoh", "Nakur", "Behat", "Chilkana", "Nanauta", "Rampur Maniharan", "Sarsawa", "Nagal", "Chhutmalpur", "Amroha", "Gajraula", "Hasanpur", "Dhanaura", "Joya", "Naugawan Sadat", "Sambhal", "Chandausi", "Bahjoi", "Sirsi", "Babrala", "Gunnaur", "Bilari", "Thakurdwara", "Kanth", "Kundarki", "Bhojpur", "Bilaspur", "Milak", "Shahabad", "Tanda", "Suar", "Kemri", "Bazpur (Uttarakhand)", "Rudrapur (Uttarakhand)", "Bijnor", "Najibabad", "Nagina", "Dhampur", "Chandpur", "Kiratpur", "Seohara", "Afzalgarh", "Haldaur", "Noorpur", "Mandawar", "Sherkot", "Nehtaur", "Nainital (Uttarakhand)", "Pilibhit", "Bisalpur", "Puranpur", "Barkhera", "Jehanabad", "Bilsanda", "Baheri", "Aonla", "Faridpur", "Nawabganj", "Mirganj", "Fatehganj", "Shishgarh", "Richha", "Sirauli", "Budaun", "Ujhani", "Sahaswan", "Bisauli", "Dataganj", "Bilsi", "Islamnagar", "Kakrala", "Alapur", "Wazirganj", "Usawan", "Tilhar", "Powayan", "Khutar", "Katra", "Kant", "Banda (Shahjahanpur)", "Khudaganj", "Nigohi", "Hardoi", "Shahabad (Hardoi)", "Sandila", "Bilgram", "Sandi", "Pihani", "Mallawan", "Madhoganj", "Gopamau", "Beniganj", "Kachhauna", "Pali", "Sawayajpur", "Sitapur", "Biswan", "Laharpur", "Mahmudabad", "Sidhauli", "Khairabad", "Misrikh", "Tambaur", "Hargaon", "Reusa", "Machhrehta", "Naimisharanya", "Lakhimpur", "Kheri", "Gola Gokarannath", "Palia Kalan", "Mohammadi", "Nighasan", "Dhaurahra", "Mailani", "Tikunia", "Singahi", "Bheera", "Oel", "Maigalganj", "Bahraich", "Nanpara", "Kaiserganj", "Jarwal", "Risia", "Payagpur", "Mihipurwa", "Fakharpur", "Balrampur", "Tulsipur", "Utraula", "Pachperwa", "Gonda", "Colonelganj", "Mankapur", "Tarabganj", "Katra Bazar", "Khargupur", "Itiyathok", "Basti", "Harraiya", "Rudhauli", "Babhnan", "Bankati", "Siddharthnagar", "Naugarh", "Bansi", "Shohratgarh", "Itwa", "Dumariyaganj", "Barhni", "Uska Bazar", "Sant Kabir Nagar", "Khalilabad", "Mehdawal", "Hainsar Bazar", "Sahjanwa", "Pipraich", "Chauri Chaura", "Campierganj", "Gola Bazar", "Barhalganj", "Bansgaon", "Khajni", "PPGanj", "Maharajganj", "Nautanwa", "Nichlaul", "Pharenda", "Siswa Bazar", "Ghughuli", "Anandnagar", "Partawal", "Kushinagar", "Padrauna", "Hata", "Kasia", "Tamkuhi Raj", "Seorahi", "Kaptanganj", "Ramkola", "Fazilnagar", "Deoria", "Salempur", "Barhaj", "Rudrapur", "Bhatni", "Bhatpar Rani", "Lar", "Gauri Bazar", "Rampur Karkhana", "Ballia", "Rasra", "Bansdih", "Sikanderpur", "Belthara Road", "Reoti", "Maniyar", "Bairia", "Sahatwar", "Chitbaragaon", "Azamgarh", "Mubarakpur", "Nizamabad", "Phulpur", "Lalganj", "Mehnagar", "Atraulia", "Saraimeer", "Bilariaganj", "Jiyanpur", "Mau", "Ghosi", "Muhammadabad Gohna", "Kopaganj", "Dohrighat", "Madhuban", "Chiraiyakot", "Amila", "Jaunpur", "Shahganj", "Machhlishahr", "Mariahu", "Kerakat", "Badlapur", "Jafarabad", "Jalalpur", "Ramnagar", "Pindra", "Gangapur", "Cholapur", "Babatpur", "Chandauli", "Mughalsarai (Pt. Deen Dayal Upadhyaya Nagar)", "Chakia", "Saiyadraja", "Sakaldiha", "Mirzapur", "Chunar", "Vindhyachal", "Ahraura", "Kachhwa", "Sonbhadra", "Robertsganj", "Obra", "Renukoot", "Anpara", "Shaktinagar", "Duddhi", "Chopan", "Ghorawal", "Pipri", "Babhani", "Myorpur", "Gopiganj", "Bhadohi", "Gyanpur", "Suriyawan", "Khamaria", "Aurai", "Sitamarhi", "Naini", "Handia", "Koraon", "Meja", "Sirsa", "Shankargarh", "Mauaima", "Soraon", "Jhunsi", "Fafamau", "Manjhanpur", "Bharwari", "Sirathu", "Chail", "Karari", "Sarai Akil", "Fatehpur", "Bindki", "Khaga", "Kishanpur", "Hathgaon", "Hussainganj", "Jahanabad", "Unnao", "Shuklaganj", "Safipur", "Bangarmau", "Purwa", "Maurawan", "Asoha", "Bighapur", "Hasanganj", "Kanpur Dehat", "Akbarpur", "Rura", "Pukhrayan", "Jhinjhak", "Rasulabad", "Sikandra", "Derapur", "Shivli", "Maitha", "Amraudha", "Bhognipur", "Kanpur Nagar", "Bilhaur", "Ghatampur", "Bithoor", "Chaubepur", "Shivrajpur", "Maharajpur", "Narwal", "Bidhnu", "Hamirpur", "Rath", "Maudaha", "Kurara", "Sumerpur", "Sarila", "Mahoba", "Charkhari", "Kulpahar", "Kabrai", "Panwari", "Banda", "Atarra", "Baberu", "Naraini", "Tindwari", "Bisanda", "Kartal", "Chitrakoot", "Karwi", "Rajapur", "Manikpur", "Barhgarh", "Mauranipur", "Babina", "Chirgaon", "Moth", "Garautha", "Samthar", "Baruasagar", "Gursarai", "Parichha", "Lalitpur", "Talbehat", "Mahroni", "Jakhora", "Orai", "Jalaun", "Kalpi", "Konch", "Madhogarh", "Rampura", "Kuthaund", "Kadaura", "Bharthana", "Jaswantnagar", "Bakewar", "Lakhna", "Saifai", "Bidhuna", "Achhalda", "Dibiyapur", "Auraiya", "Phaphund", "Ajitmal", "Bela", "Kannauj", "Chhibramau", "Tirwa", "Saurikh", "Gursahaiganj", "Kaimganj", "Kamalganj", "Mohammadabad", "Shamsabad", "Kampil", "Karhal", "Bhongaon", "Kishni", "Bewar", "Kurawali", "Ghiraur", "Aliganj", "Jalesar", "Awagarh", "Nidhauli Kalan", "Sakit", "Soron", "Patiyali", "Ganjdundwara", "Sidhpura", "Sahawar", "Fatehpur Sikri", "Achhnera", "Kiraoli", "Etmadpur", "Bah", "Pinahat", "Kheragarh", "Jagner", "Saiyan", "Fatehabad", "Vrindavan", "Govardhan", "Kosi Kalan", "Chhata", "Raya", "Baldeo", "Barsana", "Nandgaon", "Farah", "Mahavan", "Sadabad", "Sikandra Rao", "Sasni", "Mursan", "Hasayan", "Sahpau", "Atrauli", "Khair", "Iglas", "Gabhana", "Chharra", "Harduaganj", "Jalali", "Piswa", "Pilakhna", "Tappal", "Raebareli", "Dalmau", "Unchahar", "Bachhrawan", "Salon", "Parsadepur", "Amethi", "Gauriganj", "Jais", "Musafirkhana", "Jagdishpur", "Tiloi", "Shukul Bazar", "Sultanpur", "Kadipur", "Lambhua", "Dostpur", "Kurebhar", "Baldirai", "Faizabad", "Rudauli", "Milkipur", "Bikapur", "Gosainganj", "Sohawal", "Ambedkar Nagar", "Baskhari", "Ashrafpur Kichhauchha", "Rajesultanpur", "Barabanki", "Zaidpur", "Ramsanehighat", "Haidergarh", "Dariyabad", "Tikaitnagar", "Satrikh", "Mohanlalganj", "Malihabad", "Kakori", "Bakshi Ka Talab", "Itaunja", "Nigohan"],
  "Uttarakhand": ["Dehradun", "Haridwar", "Roorkee", "Haldwani", "Rishikesh", "Rudrapur", "Kashipur", "Nainital", "Almora", "Pithoragarh", "Kotdwar", "Mussoorie", "Vikasnagar", "Ranikhet", "Ramnagar", "Kichha", "Sitarganj", "Khatima", "Jaspur", "Bajpur", "Gadarpur", "Pantnagar", "Dineshpur", "Shaktigarh", "Nanakmatta", "Kelakhera", "Mahuakheraganj", "Mahuadabra", "Sultanpur Patti", "Kaladhungi", "Lalkuan", "Bhimtal", "Bhowali", "Mukteshwar", "Ramgarh", "Betalghat", "Dhari", "Okhalkanda", "Dwarahat", "Chaukhutiya", "Someshwar", "Bhikiyasain", "Sult", "Syalde", "Lamgara", "Jainti", "Dhauladevi", "Bageshwar", "Kapkot", "Garur", "Kanda", "Baijnath", "Berinag", "Didihat", "Dharchula", "Munsiyari", "Gangolihat", "Thal", "Askot", "Kanalichhina", "Munakot", "Champawat", "Lohaghat", "Tanakpur", "Banbasa", "Pati", "Barakot", "Purnagiri", "Kalsi", "Chakrata", "Tyuni", "Herbertpur", "Sahaspur", "Doiwala", "Raiwala", "Clement Town", "Landour", "Dhanaulti", "Chamba", "New Tehri", "Narendra Nagar", "Devprayag", "Ghansali", "Pratapnagar", "Jakhnidhar", "Kirtinagar", "Hindolakhal", "Uttarkashi", "Barkot", "Purola", "Naugaon", "Mori", "Dunda", "Chinyalisaur", "Bhatwari", "Gangotri", "Yamunotri", "Joshimath", "Chamoli", "Gopeshwar", "Karnaprayag", "Nandprayag", "Gauchar", "Tharali", "Gairsain", "Adibadri", "Pokhari", "Ghat", "Pipalkoti", "Badrinath", "Mana", "Rudraprayag", "Agastyamuni", "Guptkashi", "Ukhimath", "Kedarnath", "Tilwara", "Srinagar", "Pauri", "Lansdowne", "Satpuli", "Dhumakot", "Thalisain", "Bironkhal", "Yamkeshwar", "Dugadda", "Kalagarh", "Swargashram", "Shyampur", "Jwalapur", "Laksar", "Manglaur", "Bhagwanpur", "Landhaura", "Jhabrera", "Narsan", "Bahadrabad", "Pathri", "Khanpur"],
  "West Bengal": ["Kolkata", "Howrah", "Durgapur", "Asansol", "Siliguri", "Darjeeling", "Kharagpur", "Haldia", "Bardhaman", "Malda", "Baharampur", "Jalpaiguri", "Raiganj", "Krishnanagar", "Bankura", "Purulia", "Cooch Behar", "Alipurduar", "Balurghat", "Gangarampur", "Islampur", "Kaliaganj", "Dalkhola", "Hemtabad", "Karandighi", "Itahar", "Chopra", "Goalpokhar", "Kaliyaganj", "Tapan", "Kumarganj", "Buniadpur", "Harirampur", "Kushmandi", "Hili", "English Bazar", "Old Malda", "Chanchal", "Gazole", "Habibpur", "Bamangola", "Manikchak", "Ratua", "Kaliachak", "Sujapur", "Mothabari", "Farakka", "Jangipur", "Raghunathganj", "Dhulian", "Aurangabad", "Suti", "Lalgola", "Bhagwangola", "Domkal", "Jalangi", "Raninagar", "Hariharpara", "Beldanga", "Kandi", "Bharatpur", "Burwan", "Salar", "Nabagram", "Murshidabad", "Jiaganj", "Azimganj", "Lalbagh", "Khagra", "Nabadwip", "Santipur", "Ranaghat", "Kalyani", "Chakdaha", "Haringhata", "Gayeshpur", "Taherpur", "Birnagar", "Karimpur", "Tehatta", "Nakashipara", "Bethuadahari", "Chapra", "Krishnaganj", "Bagula", "Hanskhali", "Phulia", "Badkulla", "Aranghata", "Bangaon", "Barasat", "Madhyamgram", "New Barrackpore", "Barrackpore", "North Barrackpore", "Titagarh", "Khardaha", "Panihati", "Sodepur", "Kamarhati", "Baranagar", "Dum Dum", "South Dum Dum", "North Dum Dum", "Lake Town", "Bidhannagar", "Salt Lake City", "New Town", "Rajarhat", "Baguiati", "Kestopur", "Hatiara", "Gopalpur", "Birati", "Belgharia", "Agarpara", "Naihati", "Halisahar", "Kanchrapara", "Bhatpara", "Jagaddal", "Shyamnagar", "Ichhapur", "Garulia", "Palta", "Ashoknagar Kalyangarh", "Habra", "Gobardanga", "Maslandapur", "Basirhat", "Baduria", "Taki", "Hasnabad", "Hingalganj", "Haroa", "Minakhan", "Sandeshkhali", "Swarupnagar", "Deganga", "Amdanga", "Gaighata", "Bagdah", "Jadavpur", "Tollygunge", "Behala", "Garden Reach", "Metiabruz", "Garia", "Narendrapur", "Sonarpur", "Rajpur", "Baruipur", "Maheshtala", "Budge Budge", "Pujali", "Batanagar", "Bishnupur", "Amtala", "Falta", "Diamond Harbour", "Kakdwip", "Namkhana", "Sagar", "Patharpratima", "Mathurapur", "Raidighi", "Kulpi", "Canning", "Basanti", "Gosaba", "Bhangar", "Joynagar", "Majilpur", "Kultali", "Magrahat", "Usthi", "Burnpur", "Kulti", "Raniganj", "Jamuria", "Andal", "Pandabeswar", "Ukhra", "Kajora", "Kanksa", "Panagarh", "Budbud", "Faridpur", "Laudoha", "Barakar", "Chittaranjan", "Rupnarayanpur", "Salanpur", "Dishergarh", "Neamatpur", "Hirapur", "Sitarampur", "Memari", "Kalna", "Katwa", "Dainhat", "Guskara", "Purbasthali", "Monteswar", "Bhatar", "Galsi", "Raina", "Khandaghosh", "Jamalpur", "Mangalkote", "Ketugram", "Ausgram", "Raghunathpur", "Adra", "Jhalda", "Balarampur", "Kashipur", "Hura", "Manbazar", "Bandwan", "Barabazar", "Arsha", "Baghmundi", "Joypur", "Neturia", "Para", "Santaldih", "Sonamukhi", "Khatra", "Taldangra", "Onda", "Indpur", "Raipur", "Sarenga", "Ranibandh", "Simlapal", "Patrasayer", "Indas", "Kotulpur", "Mejia", "Gangajalghati", "Saltora", "Chhatna", "Barjora", "Beliyatore", "Midnapore", "Ghatal", "Chandrakona", "Keshpur", "Garbeta", "Salboni", "Debra", "Panskura", "Kolaghat", "Tamluk", "Mahishadal", "Nandakumar", "Nandigram", "Contai (Kanthi)", "Egra", "Digha", "Ramnagar", "Junput", "Tajpur", "Mandarmani", "Shankarpur", "Khejuri", "Bhagwanpur", "Patashpur", "Moyna", "Pingla", "Sabang", "Narayangarh", "Dantan", "Belda", "Keshiary", "Jhargram", "Gopiballavpur", "Nayagram", "Sankrail", "Binpur", "Belpahari", "Lalgarh", "Silda", "Chilkigarh", "Suri", "Bolpur", "Santiniketan", "Rampurhat", "Sainthia", "Dubrajpur", "Nalhati", "Murarai", "Margram", "Tarapith", "Labpur", "Nanoor", "Illambazar", "Ahmadpur", "Mayureswar", "Rajnagar", "Khoyrasol", "Mohammad Bazar", "Deucha", "Hetampur", "Bakreswar", "Kurseong", "Kalimpong", "Mirik", "Sukna", "Matigara", "Bagdogra", "Naxalbari", "Kharibari", "Phansidewa", "Sevoke", "Mungpoo", "Sonada", "Ghoom", "Takdah", "Lamahatta", "Lava", "Loleygaon", "Pedong", "Algarah", "Gorubathan", "Jaldhaka", "Rishop", "Rimbick", "Bijanbari", "Jorebunglow", "Maynaguri", "Dhupguri", "Malbazar", "Chalsa", "Nagrakata", "Banarhat", "Birpara", "Madarihat", "Falakata", "Hasimara", "Jaigaon", "Kalchini", "Kumargram", "Kamakhyaguri", "Samuktala", "Dinhata", "Mathabhanga", "Tufanganj", "Mekhliganj", "Haldibari", "Sitalkuchi", "Sitai", "Ghoksadanga", "Nishiganj", "Pundibari", "Baneswar", "Changrabandha", "Union Territories"],
  "Andaman and Nicobar Islands": ["Sri Vijaya Puram (Port Blair)", "Diglipur", "Mayabunder", "Rangat", "Baratang", "Kadamtala", "Ferrargunj", "Bambooflat", "Wimberly Gunj", "Hut Bay", "Campbell Bay", "Car Nicobar", "Nancowry", "Kamorta", "Katchal", "Teressa", "Long Island", "Neil Island (Shaheed Dweep)", "Havelock Island (Swaraj Dweep)"],
  "Chandigarh": ["Chandigarh", "Manimajra", "Dhanas", "Maloya", "Khuda Lahora", "Khuda Jassu", "Khuda Alisher", "Kishangarh", "Raipur Khurd", "Raipur Kalan", "Behlana", "Hallo Majra", "Burail", "Kajheri", "Dadumajra", "Sarangpur", "Mauli Jagran"],
  "Dadra and Nagar Haveli and Daman and Diu": ["Silvassa", "Daman", "Diu", "Dadra", "Naroli", "Rakholi", "Samarvarni", "Amli", "Masat", "Khanvel", "Dudhani", "Kauncha", "Vapi (Gujarat)", "Kachigam", "Dabhel", "Bhimpore", "Nani Daman", "Moti Daman", "Dunetha", "Marwad", "Vanakbara", "Ghoghla", "Fudam"],
  "Delhi": ["New Delhi", "Delhi", "Dwarka", "Rohini", "Narela", "Najafgarh", "Shahdara", "Seelampur", "Seemapuri", "Vivek Vihar", "Preet Vihar", "Mayur Vihar", "Patparganj", "Laxmi Nagar", "Gandhi Nagar", "Krishna Nagar", "Geeta Colony", "Yamuna Vihar", "Bhajanpura", "Karawal Nagar", "Burari", "Timarpur", "Civil Lines", "Model Town", "Adarsh Nagar", "Jahangirpuri", "Azadpur", "Shalimar Bagh", "Pitampura", "Saraswati Vihar", "Keshav Puram", "Tri Nagar", "Ashok Vihar", "Wazirpur", "Kanjhawala", "Bawana", "Sultanpuri", "Mangolpuri", "Nangloi", "Mundka", "Kirari", "Ranhola", "Vikaspuri", "Janakpuri", "Uttam Nagar", "Tilak Nagar", "Rajouri Garden", "Punjabi Bagh", "Paschim Vihar", "Moti Nagar", "Patel Nagar", "Karol Bagh", "Paharganj", "Connaught Place", "Chanakyapuri", "Vasant Vihar", "Vasant Kunj", "Mehrauli", "Chhatarpur", "Saket", "Malviya Nagar", "Hauz Khas", "Green Park", "Greater Kailash", "Kalkaji", "Nehru Place", "Govindpuri", "Tughlakabad", "Badarpur", "Okhla", "Jamia Nagar", "Shaheen Bagh", "Jasola", "Sarita Vihar", "Madanpur Khadar", "Sangam Vihar", "Deoli", "Ambedkar Nagar", "Munirka", "R.K. Puram", "Mahipalpur", "Kapashera", "Bijwasan", "Palam", "Dabri", "Sagarpur", "Delhi Cantonment", "Dhaula Kuan", "Naraina", "Inderpuri"],
  "Jammu and Kashmir": ["Srinagar", "Jammu", "Anantnag", "Baramulla", "Sopore", "Udhampur", "Kathua", "Rajouri", "Poonch", "Pulwama", "Shopian", "Kulgam", "Budgam", "Ganderbal", "Bandipora", "Kupwara", "Handwara", "Uri", "Pattan", "Tangmarg", "Gulmarg", "Kunzer", "Magam", "Beerwah", "Chadoora", "Charar-i-Sharief", "Pampore", "Awantipora", "Tral", "Bijbehara", "Mattan", "Pahalgam", "Kokernag", "Achabal", "Qazigund", "Dooru Verinag", "Kishtwar", "Doda", "Bhaderwah", "Ramban", "Banihal", "Batote", "Reasi", "Katra", "Akhnoor", "R.S. Pura", "Bishnah", "Samba", "Vijaypur", "Hiranagar", "Billawar", "Basohli", "Lakhanpur", "Nowshera", "Sunderbani", "Kalakote", "Thanamandi", "Mendhar", "Surankote", "Gurez", "Sumbal", "Hajin", "Kangan", "Sonamarg"],
  "Ladakh": ["Leh", "Kargil", "Dras", "Diskit", "Hunder", "Nubra", "Sumur", "Panamik", "Turtuk", "Tangtse", "Durbuk", "Nyoma", "Hanle", "Chushul", "Karzok", "Khaltse", "Saspol", "Nimmu", "Basgo", "Likir", "Alchi", "Lamayuru", "Hemis", "Thiksey", "Shey", "Choglamsar", "Spituk", "Stok", "Sankoo", "Panikhar", "Parkachik", "Rangdum", "Padum", "Zanskar", "Batalik", "Shargole", "Mulbekh", "Wakha"],
  "Lakshadweep": ["Kavaratti", "Agatti", "Andrott", "Amini", "Kadmat", "Kiltan", "Chetlat", "Bitra", "Kalpeni", "Minicoy", "Bangaram"],
  "Puducherry": ["Puducherry", "Karaikal", "Mahe", "Yanam", "Ozhukarai", "Villianur", "Ariyankuppam", "Bahour", "Nettapakkam", "Mannadipet", "Thirubuvanai", "Madagadipet", "Lawspet", "Mudaliarpet", "Muthialpet", "Reddiarpalayam", "Nellithope", "Orleanpet", "Kalapet", "Kirumampakkam", "Thavalakuppam", "Karikalampakkam", "Nedungadu", "Thirunallar", "Kottucherry", "Neravy", "Thirumalairayanpattinam", "Palloor", "Pandakkal"],
};

function getIndianStates() {
  return Object.keys(INDIAN_STATES_AND_CITIES).sort((a, b) => a.localeCompare(b));
}

function getCitiesForState(state) {
  if (!state) return [];
  const normalized = String(state).trim();
  const direct = INDIAN_STATES_AND_CITIES[normalized];
  if (direct) return [...direct].sort((a, b) => a.localeCompare(b));
  const key = Object.keys(INDIAN_STATES_AND_CITIES).find((k) => k.toLowerCase() === normalized.toLowerCase());
  return key ? [...INDIAN_STATES_AND_CITIES[key]].sort((a, b) => a.localeCompare(b)) : [];
}

const INDIAN_STATE_CODE_ABBREVIATIONS = {
  ap: 'Andhra Pradesh',
  ar: 'Arunachal Pradesh',
  as: 'Assam',
  br: 'Bihar',
  cg: 'Chhattisgarh',
  ct: 'Chhattisgarh',
  ga: 'Goa',
  gj: 'Gujarat',
  hr: 'Haryana',
  hp: 'Himachal Pradesh',
  jh: 'Jharkhand',
  jk: 'Jammu and Kashmir',
  ka: 'Karnataka',
  kl: 'Kerala',
  la: 'Ladakh',
  ld: 'Lakshadweep',
  mp: 'Madhya Pradesh',
  mh: 'Maharashtra',
  mn: 'Manipur',
  ml: 'Meghalaya',
  mz: 'Mizoram',
  nl: 'Nagaland',
  od: 'Odisha',
  or: 'Odisha',
  pb: 'Punjab',
  py: 'Puducherry',
  rj: 'Rajasthan',
  sk: 'Sikkim',
  tn: 'Tamil Nadu',
  ts: 'Telangana',
  tg: 'Telangana',
  tr: 'Tripura',
  up: 'Uttar Pradesh',
  uk: 'Uttarakhand',
  ua: 'Uttarakhand',
  wb: 'West Bengal',
  dl: 'Delhi',
  ch: 'Chandigarh',
  an: 'Andaman and Nicobar Islands',
};

const INDIAN_STATE_SPELLING_ALIASES = {
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  uttaranchal: 'Uttarakhand',
  tamilnadu: 'Tamil Nadu',
  maharastra: 'Maharashtra',
  karnatka: 'Karnataka',
  telengana: 'Telangana',
  'nct of delhi': 'Delhi',
};

const INDIAN_CITY_SPELLING_ALIASES = [
  ['bangalore', 'Bengaluru', 'Karnataka'],
  ['gurgaon', 'Gurugram', 'Haryana'],
  ['bombay', 'Mumbai', 'Maharashtra'],
  ['calcutta', 'Kolkata', 'West Bengal'],
  ['madras', 'Chennai', 'Tamil Nadu'],
  ['cochin', 'Kochi', 'Kerala'],
  ['trivandrum', 'Thiruvananthapuram', 'Kerala'],
  ['calicut', 'Kozhikode', 'Kerala'],
  ['mysore', 'Mysuru', 'Karnataka'],
  ['mangalore', 'Mangaluru', 'Karnataka'],
  ['hubli', 'Hubballi', 'Karnataka'],
  ['belgaum', 'Belagavi', 'Karnataka'],
  ['baroda', 'Vadodara', 'Gujarat'],
  ['poona', 'Pune', 'Maharashtra'],
  ['allahabad', 'Prayagraj', 'Uttar Pradesh'],
  ['benares', 'Varanasi', 'Uttar Pradesh'],
  ['vizag', 'Visakhapatnam', 'Andhra Pradesh'],
];

const CITY_STATE_TERRITORIES = new Set(['Delhi', 'Chandigarh', 'Puducherry']);
const STREET_FRAGMENT_PATTERN = /\b(plot|flat|floor|flr|door|no\.?|street|st|road|rd|lane|cross|main|sector|sec|phase|layout|colony|enclave|estate|midc|gidc|sez|park|tower|building|bldg|complex|near|opp|behind|beside)\b/i;
const INDIAN_PINCODE_TOKEN_REGEX = /\b([1-9]\d{5})\b/g;

let cachedAddressIndexes = null;

function getIndianAddressIndexes() {
  if (cachedAddressIndexes) return cachedAddressIndexes;
  const stateByLower = new Map();
  const cityToInfo = new Map();

  for (const [stateName, cities] of Object.entries(INDIAN_STATES_AND_CITIES)) {
    stateByLower.set(stateName.toLowerCase(), stateName);
    for (const rawCity of cities) {
      const lower = rawCity.toLowerCase();
      if (!cityToInfo.has(lower)) {
        cityToInfo.set(lower, { city: rawCity, state: stateName });
      }
      const baseName = rawCity.replace(/\s*\([^)]+\)\s*$/, '').trim();
      const baseLower = baseName.toLowerCase();
      if (baseName && baseLower !== lower && !cityToInfo.has(baseLower)) {
        cityToInfo.set(baseLower, { city: baseName, state: stateName });
      }
    }
  }

  for (const [alias, canonical] of Object.entries(INDIAN_STATE_SPELLING_ALIASES)) {
    stateByLower.set(alias, canonical);
  }
  for (const [abbr, canonical] of Object.entries(INDIAN_STATE_CODE_ABBREVIATIONS)) {
    stateByLower.set(abbr, canonical);
  }
  for (const [alias, canonicalCity, canonicalState] of INDIAN_CITY_SPELLING_ALIASES) {
    if (!cityToInfo.has(alias)) {
      cityToInfo.set(alias, { city: canonicalCity, state: canonicalState });
    }
  }

  cachedAddressIndexes = { stateByLower, cityToInfo };
  return cachedAddressIndexes;
}

/**
 * Returns true when a single field appears to hold a full multi-segment address
 * rather than a plain city name.
 */
function looksLikeCombinedAddress(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return false;
  if (/[,;]/.test(trimmed)) return true;
  if (/\b[1-9]\d{5}\b/.test(trimmed)) return true;
  if (/^\d+[\s,/-]/.test(trimmed)) return true;
  return STREET_FRAGMENT_PATTERN.test(trimmed);
}

/**
 * Extracts structured city, state, and 6-digit PIN code from a free-form Indian
 * street address or combined location string.
 */
function extractIndianAddressLocation(rawInput) {
  const raw = String(rawInput || '').trim();
  if (!raw) return { city: '', state: '', pincode: '' };

  const { stateByLower, cityToInfo } = getIndianAddressIndexes();
  const pinMatches = raw.match(INDIAN_PINCODE_TOKEN_REGEX);
  const pincode = pinMatches ? pinMatches[pinMatches.length - 1] : '';

  const withoutPins = raw
    .replace(/[-–—,()\s]*\b[1-9]\d{5}\b[-–—,()\s]*/g, ', ')
    .replace(/(?:[,;\s]+)(?:india|bharat)\.?$/i, '')
    .trim();

  const rawSegments = withoutPins
    .split(/[,;]+/)
    .flatMap((part) => part.split(/\s+[-–—]\s+/))
    .map((part) => part.trim())
    .filter((part) => Boolean(part) && !/^(?:india|bharat)$/i.test(part));

  let city = '';
  let state = '';
  let matchedCityState = '';
  let fallbackCandidate = '';

  for (let i = rawSegments.length - 1; i >= 0; i--) {
    const segment = rawSegments[i];
    if (!/[a-z]/i.test(segment)) continue;
    const lower = segment.toLowerCase();

    const matchedState = stateByLower.get(lower);
    if (matchedState) {
      if (!state) state = matchedState;
      if (CITY_STATE_TERRITORIES.has(matchedState) && lower.length > 2) {
        matchedCityState = matchedState;
      }
      continue;
    }

    if (!city) {
      const exactCity = cityToInfo.get(lower);
      if (exactCity) {
        city = exactCity.city;
        if (!state) state = exactCity.state;
        continue;
      }

      const words = segment.split(/\s+/).filter(Boolean);
      for (const size of [2, 1]) {
        if (words.length > size) {
          const suffix = words.slice(-size).join(' ').toLowerCase();
          if (suffix.length >= 4) {
            const suffixCity = cityToInfo.get(suffix);
            if (suffixCity) {
              city = suffixCity.city;
              if (!state) state = suffixCity.state;
              break;
            }
          }
        }
      }

      if (!city && !fallbackCandidate && !/^\d/.test(segment) && !STREET_FRAGMENT_PATTERN.test(segment)) {
        fallbackCandidate = segment;
      }
    }
  }

  if (!city && matchedCityState) {
    city = matchedCityState;
  }
  if (!city && fallbackCandidate && (state || pincode || (rawSegments.length <= 2 && !/\d/.test(raw)))) {
    city = fallbackCandidate;
  }

  return { city, state, pincode };
}

/**
 * Reconciles supplier location fields across address, location, factoryAddress, city, state, and pincode.
 */
function resolveVendorLocationFields(input) {
  if (!input) {
    return { location: '', address: '', city: '', state: '', pincode: '' };
  }
  const clean = (val) => String(val || '').trim();
  const rawAddress = clean(input.address || input.location || input.factoryAddress);
  const rawCity = clean(input.city);
  const rawState = clean(input.state);
  const rawPincode = clean(input.pincode).replace(/\s+/g, '');

  const cityIsCombined = looksLikeCombinedAddress(rawCity);
  const combinedSource = rawAddress || (cityIsCombined ? rawCity : '');
  const extracted = extractIndianAddressLocation(combinedSource);
  const cityInfo = rawCity && !cityIsCombined ? extractIndianAddressLocation(rawCity) : { city: '', state: '', pincode: '' };

  let state = '';
  if (rawState) {
    const { stateByLower } = getIndianAddressIndexes();
    state = stateByLower.get(rawState.toLowerCase()) || rawState;
  } else {
    state = extracted.state || cityInfo.state || '';
  }

  const city = !cityIsCombined && rawCity ? rawCity : extracted.city || '';
  const pincode = rawPincode || extracted.pincode || '';
  const address = rawAddress || (cityIsCombined ? rawCity : '');
  const location = address || [city, state].filter(Boolean).join(', ');

  return { location, address, city, state, pincode };
}

/**
 * Extracts up to 6 numeric digits from a PIN code input, returning empty string below MIN_PREFIX_LENGTH.
 */
function normalizePincodeDigits(value) {
  const digits = String(value || '').replace(/\D/g, '').trim();
  if (digits.length < PINCODE_LOOKUP_CONFIG.MIN_PREFIX_LENGTH) return '';
  return digits.slice(0, PINCODE_LOOKUP_CONFIG.MAX_PINCODE_DIGITS);
}

/**
 * Computes a locale-independent exclusive upper bound for a digit-only PIN prefix range scan.
 */
function exclusiveDigitPrefixUpperBound(prefix) {
  const clean = String(prefix || '').replace(/\D/g, '');
  if (!clean) return '';
  for (let i = clean.length - 1; i >= 0; i -= 1) {
    const code = clean.charCodeAt(i);
    if (code < 57) {
      return clean.slice(0, i) + String.fromCharCode(code + 1);
    }
  }
  return `${clean}z`;
}

/**
 * Computes the exclusive upper bound for a SQLite `COLLATE NOCASE` prefix
 * range scan (`col COLLATE NOCASE >= prefix AND col COLLATE NOCASE < upper`).
 *
 * SQLite's `COLLATE NOCASE` folds ASCII `A..Z` (65..90) down to `a..z`
 * (97..122), so code point 91 (`'['`) immediately follows code point 64 (`'@'`).
 */
function exclusiveNocasePrefixUpperBound(prefix) {
  const folded = String(prefix || '').replace(/[A-Z]/g, (ch) => ch.toLowerCase());
  if (!folded) return '';
  for (let i = folded.length - 1; i >= 0; i -= 1) {
    const code = folded.charCodeAt(i);
    if (code < 0xFFFF) {
      const nextCode = code === 64 ? 91 : code + 1;
      return folded.slice(0, i) + String.fromCharCode(nextCode);
    }
  }
  return `${folded}\uFFFF`;
}

/**
 * Counts shared leading digits between two numeric PIN strings.
 */
function commonPincodePrefixLength(pinA, pinB) {
  const a = String(pinA || '').replace(/\D/g, '');
  const b = String(pinB || '').replace(/\D/g, '');
  const maxLen = Math.min(a.length, b.length);
  let len = 0;
  while (len < maxLen && a[len] === b[len]) {
    len += 1;
  }
  return len;
}

/**
 * Resolves a vendor's 6-digit PIN from explicit `pincode` or address fallback fields.
 */
function resolveVendorPinDigits(vendor) {
  if (!vendor) return '';
  const direct = String(vendor.pincode || '').replace(/\D/g, '');
  if (direct.length === PINCODE_LOOKUP_CONFIG.MAX_PINCODE_DIGITS) return direct;
  const rawAddr = [vendor.location, vendor.address, vendor.factoryAddress].filter(Boolean).join(' ');
  return rawAddr ? (extractIndianAddressLocation(rawAddr).pincode || direct) : direct;
}

/**
 * Deterministic proximity tie-breaker comparing two vendors against a target delivery pincode.
 */
function compareVendorPincodeProximity(a, b, destPincode) {
  const dest = normalizePincodeDigits(destPincode);
  if (!dest) return 0;
  const aPin = resolveVendorPinDigits(a);
  const bPin = resolveVendorPinDigits(b);
  const prefixDiff = commonPincodePrefixLength(bPin, dest) - commonPincodePrefixLength(aPin, dest);
  if (prefixDiff !== 0) return prefixDiff;
  if (aPin.length === 6 && bPin.length === 6 && dest.length === 6) {
    return Math.abs(Number(aPin) - Number(dest)) - Math.abs(Number(bPin) - Number(dest));
  }
  return 0;
}




function parseSearchTokens(search) {
  if (!search || typeof search !== 'string') return [];
  const raw = search.trim();
  if (!raw) return [];

  if (/[\n\r,;\t]/.test(raw)) {
    const expanded = [];
    for (const segment of raw.split(/[\n\r,;\t]+/)) {
      const trimmed = segment.trim();
      if (!trimmed) continue;
      const spaceParts = trimmed.split(/\s+/).map((s) => s.trim()).filter(Boolean);
      if (spaceParts.length > 1 && spaceParts.every((p) => p.includes('@'))) {
        expanded.push(...spaceParts);
      } else {
        expanded.push(trimmed);
      }
    }
    return Array.from(new Set(expanded)).slice(0, 50);
  }

  const parts = raw.split(/\s+/).map((s) => s.trim()).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => p.includes('@'))) {
    return Array.from(new Set(parts)).slice(0, 50);
  }

  return [raw];
}

const VENDOR_DIRECTORY_SESSION_STATUS = Object.freeze({
  ACTIVE: 'ACTIVE',
  CLOSED: 'CLOSED',
});

const VENDOR_ACTIVE_STATUSES = Object.freeze({
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE',
});

const VENDOR_STATUS_MESSAGES = Object.freeze({
  INVALID_ACTIVE_FLAG: 'Specify whether the vendor should be active or inactive (isActive boolean).',
  BULK_VENDOR_IDS_REQUIRED: 'Select at least one vendor to update active status.',
  VENDOR_ROLE_FORBIDDEN: 'Vendors cannot change their own active status.',
  INACTIVE_EVALUATION_BLOCKED: 'This vendor is marked inactive and cannot receive new evaluation requests. Reactivate the vendor first to request an evaluation.',
  INACTIVE_RFQ_INVITE_BLOCKED: 'This vendor is marked inactive and cannot be invited to future RFQs.',
  MARKED_INACTIVE_SUCCESS: 'Vendor marked inactive. Historical records are preserved and the supplier is excluded from future flows.',
  MARKED_ACTIVE_SUCCESS: 'Vendor reactivated and restored to future sourcing flows.',
  BULK_NO_VENDORS_UPDATED: 'None of the selected vendors could be updated. Please verify your roster permissions or refresh the directory.',
  BULK_OWNERSHIP_DENIED: 'You do not have permission to change the status of the selected vendor(s).',
  BULK_VENDOR_NOT_FOUND: 'Selected vendor record(s) could not be found in storage. Please refresh and retry.',
});

/** Returns true when a vendor record has been disabled / marked inactive. */
function isVendorInactive(vendor) {
  if (!vendor || typeof vendor !== 'object') return false;
  if (vendor.isActive === false || vendor.disabled === true || vendor.active === false) {
    return true;
  }
  return String(vendor.status || '').trim().toUpperCase() === VENDOR_ACTIVE_STATUSES.INACTIVE;
}

/** Returns true when a vendor object is present and eligible for active workflows. */
function isVendorActive(vendor) {
  return Boolean(vendor) && !isVendorInactive(vendor);
}

const VENDOR_DIRECTORY_LOGOUT_REASONS = Object.freeze({
  MANUAL: 'MANUAL',
  INACTIVITY: 'INACTIVITY',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  REVOKED: 'REVOKED',
  SESSION_EXPIRED: 'SESSION_EXPIRED',
});

const PROCUCEV_CORPORATE_EMAIL_DOMAIN = '@procucev.com';
const MASKED_CONFIDENTIAL_VENDOR_PREFIX = 'Procucev Verified Vendor #';
const PROCUCEV_VERIFIED_STATUSES = Object.freeze([
  'EMAIL_VERIFIED',
  'VERIFIED',
  'ACCEPTED',
  'ACTIVE',
]);
const PROCUCEV_UNVERIFIED_STATUSES = Object.freeze([
  'PENDING_ONBOARDING',
  'PENDING_EMAIL_VERIFICATION',
  'UNVERIFIED',
  'REJECTED',
]);

/**
 * Safely checks whether an email address belongs to the @procucev.com corporate domain.
 */
function isProcucevCorporateEmail(email) {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith(PROCUCEV_CORPORATE_EMAIL_DOMAIN);
}

const MODE3_DISPATCH_POLICY = Object.freeze({
  DIRECT_SEND_AND_EVALUATE: 'direct_send_and_evaluate',
  EVALUATE_AND_SEND: 'evaluate_and_send',
});
const MODE3_DISPATCH_POLICY_VALUES = Object.freeze([
  MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE,
  MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND,
]);
const MODE3_MIN_EVAL_SCORE = 80;
const MODE3_BLOCK_REASONS = Object.freeze({
  EVALUATION_REQUIRED: 'evaluation_required',
  EVALUATION_SCORE_BELOW_THRESHOLD: 'evaluation_score_below_threshold',
});
const MODE3_UNEVALUATED_STATUSES = Object.freeze([
  'pending',
  'pending_review',
  'pending review',
  'in_progress',
  'in progress',
  'not_evaluated',
  'not evaluated',
  'draft',
  'queued',
  'requested',
  'incomplete',
]);
const MODE3_AWAITING_EVALUATION_STATUS = 'Awaiting Evaluation';
const MODE3_DOUBLE_BLIND_COPY = Object.freeze({
  EVAL_REQUEST_SUBJECT: 'Action Required: Complete Your Supplier Evaluation on Procucev',
  GENERIC_REJECTION_SUBJECT: 'Update on Your Quotation Submission',
  GENERIC_REJECTION_DETAIL:
    'Your quotation cannot be accepted at this time. Please complete or update your supplier evaluation in the Procucev Vendor Portal.',
  TEASER_NOTICE:
    'Complete your 360° supplier evaluation in the Procucev Vendor Portal (score > 80%) to unlock BOQ download and quotation submission for this enquiry.',
});

/**
 * Safely checks whether an RFQ object or sourcingMode string represents Mode 3.
 */
function isMode3SourcingMode(modeOrRfq) {
  const raw =
    modeOrRfq && typeof modeOrRfq === 'object'
      ? modeOrRfq.sourcingMode
      : modeOrRfq;
  const mode = String(raw || '').trim().toLowerCase();
  return mode === 'mode_3' || mode === 'v3' || mode === 'version_3';
}

/**
 * Normalizes the Mode 3 Procucev Network dispatch/evaluation policy.
 * Defaults to `'direct_send_and_evaluate'`.
 */
function normalizeMode3DispatchPolicy(value) {
  const normalized = String(value || '').trim().toLowerCase();
  if (normalized === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND) {
    return MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND;
  }
  return MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE;
}

/**
 * Parses a vendor evaluation score (0–100) for Mode 3 gating.
 * Preserves numeric 0 as evaluated; treats null/undefined/blank/boolean/non-finite
 * or pending/in-progress evaluation statuses as not evaluated (returns null).
 */
function normalizeMode3EvaluationScore(value, evaluationStatus = null) {
  if (evaluationStatus !== null && evaluationStatus !== undefined) {
    const normStatus = String(evaluationStatus).trim().toLowerCase();
    if (MODE3_UNEVALUATED_STATUSES.includes(normStatus)) {
      return null;
    }
  }
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

/**
 * Single authoritative predicate governing Mode 3 Procucev Network vendor dispatch,
 * portal visibility, and quote submission (strictly score > MODE3_MIN_EVAL_SCORE).
 * Scoped strictly to (mode_3 RFQ && isProcucevNetwork && explicit mode3ProcucevDispatchPolicy).
 * Pre-existing legacy mode_3 RFQs without this field remain unrestricted.
 */
function evaluateMode3ProcucevVendorPolicy({
  rfq = null,
  vendor = null,
  evaluationScore = undefined,
  evaluationStatus = null,
  evaluationCompleted = undefined,
  manualReviewRequired = false,
  pendingReview = false,
  isProcucevNetwork = false,
} = {}) {
  const hasExplicitPolicy = Boolean(
    rfq &&
    typeof rfq === 'object' &&
    typeof rfq.mode3ProcucevDispatchPolicy === 'string' &&
    MODE3_DISPATCH_POLICY_VALUES.includes(rfq.mode3ProcucevDispatchPolicy.trim().toLowerCase())
  );

  if (!isMode3SourcingMode(rfq) || !isProcucevNetwork || !hasExplicitPolicy) {
    return {
      scoped: false,
      policy: hasExplicitPolicy ? normalizeMode3DispatchPolicy(rfq.mode3ProcucevDispatchPolicy) : null,
      isEvaluated: true,
      score: null,
      passedThreshold: true,
      pendingReview: false,
      canViewRfq: true,
      canDownloadRfq: true,
      shouldDispatchInvite: true,
      shouldSendTeaserInvite: false,
      shouldSendEvalRequestEmail: false,
      followUpPaused: false,
      canSubmitQuote: true,
      blockReason: null,
      awaitingEvaluationLabel: null,
    };
  }

  const policy = normalizeMode3DispatchPolicy(rfq.mode3ProcucevDispatchPolicy);
  const effectiveRawScore =
    evaluationScore !== undefined
      ? evaluationScore
      : (vendor && typeof vendor === 'object' ? vendor.evaluationScore : null);
  const effectiveStatus =
    evaluationStatus !== null && evaluationStatus !== undefined
      ? evaluationStatus
      : (vendor && typeof vendor === 'object' ? vendor.evaluationStatus : null);
  const effectiveCompleted =
    evaluationCompleted !== undefined
      ? evaluationCompleted
      : (vendor && typeof vendor === 'object' ? vendor.evaluationCompleted : undefined);
  const isPendingReviewFlag = Boolean(
    pendingReview ||
    manualReviewRequired ||
    (vendor && typeof vendor === 'object' && (vendor.pendingReview === true || vendor.manualReviewRequired === true || vendor.manual_review_required === true)) ||
    String(effectiveStatus || '').trim().toLowerCase() === 'pending_review' ||
    String(effectiveStatus || '').trim().toLowerCase() === 'pending review'
  );
  const isIncomplete = effectiveCompleted === false || isPendingReviewFlag;
  const score = isIncomplete ? null : normalizeMode3EvaluationScore(effectiveRawScore, effectiveStatus);
  const isEvaluated = !isIncomplete && score !== null;
  const passedThreshold = isEvaluated && score > MODE3_MIN_EVAL_SCORE;

  if (passedThreshold) {
    return {
      scoped: true,
      policy,
      isEvaluated: true,
      score,
      passedThreshold: true,
      pendingReview: false,
      canViewRfq: true,
      canDownloadRfq: true,
      shouldDispatchInvite: true,
      shouldSendTeaserInvite: false,
      shouldSendEvalRequestEmail: false,
      followUpPaused: false,
      canSubmitQuote: true,
      blockReason: null,
      awaitingEvaluationLabel: null,
    };
  }

  if (isEvaluated) {
    return {
      scoped: true,
      policy,
      isEvaluated: true,
      score,
      passedThreshold: false,
      pendingReview: false,
      canViewRfq: false,
      canDownloadRfq: false,
      shouldDispatchInvite: false,
      shouldSendTeaserInvite: false,
      shouldSendEvalRequestEmail: false,
      followUpPaused: true,
      canSubmitQuote: false,
      blockReason: MODE3_BLOCK_REASONS.EVALUATION_SCORE_BELOW_THRESHOLD,
      awaitingEvaluationLabel: null,
    };
  }

  const allowDirect = policy === MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE;
  return {
    scoped: true,
    policy,
    isEvaluated: false,
    score: null,
    passedThreshold: false,
    pendingReview: isPendingReviewFlag,
    canViewRfq: allowDirect && !isPendingReviewFlag,
    canDownloadRfq: false,
    shouldDispatchInvite: allowDirect && !isPendingReviewFlag,
    shouldSendTeaserInvite: allowDirect && !isPendingReviewFlag,
    shouldSendEvalRequestEmail: !allowDirect,
    followUpPaused: true,
    canSubmitQuote: false,
    blockReason: MODE3_BLOCK_REASONS.EVALUATION_REQUIRED,
    awaitingEvaluationLabel: !allowDirect ? MODE3_AWAITING_EVALUATION_STATUS : null,
  };
}

/**
 * Checks whether a buyer account currently holds an active Mode 3 (or unlimited) subscription.
 * Reuses hasUnlimitedRfqAccess and resolveBuyerSourcingMode so free trials, expired plans,
 * and lower tiers (V0/V1/V2) return false.
 */
function hasActiveMode3Subscription(buyerAccount) {
  if (!buyerAccount || typeof buyerAccount !== 'object') return false;
  if (hasUnlimitedRfqAccess(buyerAccount)) return true;
  return resolveBuyerSourcingMode(buyerAccount) === RFQ_MODES.MODE_3;
}

/**
 * Determines whether the authenticated user is authorized to view unmasked vendor
 * company names, email addresses, and phone numbers.
 * Granted to category_manager, admin, OTP-verified @procucev.com buyers, or buyers
 * with an active Mode 3 subscription viewing a Mode 3 RFQ.
 */
function canAccessUnmaskedVendorContacts(user, context = null) {
  if (!user || typeof user !== 'object') return false;
  const role = String(user.role || '').trim().toLowerCase();
  if (role === 'category_manager' || role === 'admin') return true;
  if (role !== 'buyer') return false;

  const isProcucevDomainBuyer =
    isProcucevCorporateEmail(user.email) &&
    user.emailVerified !== false &&
    user.procucevEmailVerified !== false &&
    !PROCUCEV_UNVERIFIED_STATUSES.includes(
      String(user.verificationStatus || '').trim().toUpperCase()
    );
  if (isProcucevCorporateEmail(user.email)) {
    return isProcucevDomainBuyer;
  }

  const isMode3Rfq = isMode3SourcingMode(context && context.rfq);
  const buyerAccount = context && context.buyerAccount ? context.buyerAccount : null;
  const canRevealProcucevVendorDetails =
    isProcucevDomainBuyer ||
    (isMode3Rfq && hasActiveMode3Subscription(buyerAccount || user));
  return canRevealProcucevVendorDetails;
}

const VENDOR_DIRECTORY_AUTH_CONFIG = Object.freeze({
  INACTIVITY_TIMEOUT_SECONDS: 300,
  ACTIVITY_WRITE_THROTTLE_SECONDS: 60,
  OTP_TTL_SECONDS: 300,
  MAX_OTP_ATTEMPTS: 5,
  ALLOWED_EMAIL_DOMAIN: PROCUCEV_CORPORATE_EMAIL_DOMAIN,
  REQUIRED_ROLE: 'category_manager',
  SESSION_SCOPE: 'vendor_directory',
});


const INTERNAL_TASK_CATEGORIES = Object.freeze({
  CALL_TASK: 'CALL_TASK',
  EMAIL_TASK: 'EMAIL_TASK',
  SMS_TASK: 'SMS_TASK',
  DEMO_SCHEDULE: 'DEMO_SCHEDULE',
  CREDIT_MANAGEMENT: 'CREDIT_MANAGEMENT',
  SITE_VISITING_MEETING_CLIENTS: 'SITE_VISITING_MEETING_CLIENTS',
  INTERNAL_OPERATIONS: 'INTERNAL_OPERATIONS',
  COMMUNICATION: 'COMMUNICATION',
  DEMO_SCHEDULING: 'DEMO_SCHEDULING',
  BUSINESS_DEVELOPMENT: 'BUSINESS_DEVELOPMENT',
  ONBOARDING: 'ONBOARDING',
});

const INTERNAL_TASK_CATEGORY_LIST = Object.freeze([
  'CALL_TASK',
  'EMAIL_TASK',
  'SMS_TASK',
  'DEMO_SCHEDULE',
  'CREDIT_MANAGEMENT',
  'SITE_VISITING_MEETING_CLIENTS',
  'INTERNAL_OPERATIONS',
]);

const INTERNAL_TASK_CATEGORY_LABELS = Object.freeze({
  CALL_TASK: 'Call Task',
  EMAIL_TASK: 'Email Task',
  SMS_TASK: 'SMS Task',
  DEMO_SCHEDULE: 'Demo schedule',
  CREDIT_MANAGEMENT: 'Credit Management',
  SITE_VISITING_MEETING_CLIENTS: 'Site visiting/Meeting Clients',
  INTERNAL_OPERATIONS: 'Internal operations',
  COMMUNICATION: 'Call Task',
  DEMO_SCHEDULING: 'Demo schedule',
  BUSINESS_DEVELOPMENT: 'Site visiting/Meeting Clients',
  ONBOARDING: 'Internal operations',
});

const INTERNAL_TASK_CATEGORY_TYPES = Object.freeze({
  CALL_TASK: Object.freeze([
    'Phone Call',
    'Outgoing Call',
    'Incoming Call',
    'Follow-up Call',
  ]),
  EMAIL_TASK: Object.freeze([
    'Email',
    'Send Proposal',
    'Send Corporate Email',
    'Email Follow-up',
  ]),
  SMS_TASK: Object.freeze([
    'SMS',
    'SMS Alert',
    'SMS Follow-up',
    'WhatsApp Notification',
  ]),
  DEMO_SCHEDULE: Object.freeze([
    'Schedule Demo',
    'Product Demo',
  ]),
  CREDIT_MANAGEMENT: Object.freeze([
    'Add Credits',
    'Delete Credits',
    'Credit Approval Request',
  ]),
  SITE_VISITING_MEETING_CLIENTS: Object.freeze([
    'Site Visit',
    'Client Meeting',
    'Vendor Facility Inspection',
  ]),
  INTERNAL_OPERATIONS: Object.freeze([
    'Operational Task',
    'Client Onboarding',
    'Internal Review',
  ]),
  COMMUNICATION: Object.freeze([
    'Phone Call',
    'SMS',
    'WhatsApp',
    'Email',
    'New Follow-up',
    'Existing Follow-up',
  ]),
  DEMO_SCHEDULING: Object.freeze([
    'Schedule Demo',
  ]),
  BUSINESS_DEVELOPMENT: Object.freeze([
    'Send Proposal',
    'Send Corporate Email',
  ]),
  ONBOARDING: Object.freeze([
    'Client Onboarding',
  ]),
});

const INTERNAL_TASK_STATUSES = Object.freeze([
  'Open',
  'Pending',
  'Closed',
]);

const INTERNAL_TASK_PRIORITIES = Object.freeze([
  'Low',
  'Medium',
  'High',
  'Critical',
]);

const DEFAULT_INTERNAL_ASSIGNEES = Object.freeze([
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
  'Sudheer',
]);

const INTERNAL_TASK_USERS = Object.freeze([
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
  'Sudheer',
  'Srinu Sir',
]);

// Exact Action Center "All Users" dropdown list shown on the Scorecard by default.
// Note: 'Sudheer', 'Sudheer Kangala', and 'Sudheer Sir' stay separate entries rather than merging.
const SCORECARD_DEFAULT_ROSTER_NAMES = Object.freeze([
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
  'Sudheer',
  'Sudheer Kangala',
  'Anshul Goel',
  'Veerababu V',
  'MN Rao',
  'Srinivas Mukku',
  'Sudheer Sir',
]);

// Stored in existing `user_preferences` table under a reserved global key (zero DDL).
const SCORECARD_ROSTER_USER_KEY = '__global__';
const SCORECARD_ROSTER_PREF_KEY = 'scorecard_roster_config';

const DEMO_STATUSES = Object.freeze([
  'Scheduled',
  'Completed',
  'Rescheduled',
  'Cancelled',
]);

const CREDIT_ACCOUNT_TYPES = Object.freeze([
  'BUYER',
  'SELLER',
]);

/**
 * Roles permitted to approve or reject credit add/delete requests.
 * Checked in approveCreditTask / rejectCreditTask controller handlers.
 */
const CREDIT_APPROVER_ROLES = Object.freeze([
  'admin',
  'category_manager',
]);

// Destination for credit allocation and deduction approval alerts. Read from the
// environment at call time. Returns null when neither variable is set, and callers
// must not send an alert without a recipient.
function getCreditApproverEmail() {
  const configured = [process.env.CREDIT_APPROVER_EMAIL, process.env.ADMIN_NOTIFICATION_EMAIL]
    .map((value) => String(value || '').trim())
    .find(Boolean);
  return configured || null;
}

const CALL_OUTCOMES = Object.freeze([
  'Connected - Interested',
  'Connected - Follow-up Requested',
  'Connected - Not Interested',
  'No Answer / Ringing',
  'Busy / Callback Later',
  'Wrong / Invalid Number',
]);

const PROPOSAL_STATUSES = Object.freeze([
  'Draft',
  'Sent to Client',
  'Under Negotiation',
  'Accepted',
  'Declined',
]);

const ONBOARDING_STAGES = Object.freeze({
  1: 'Registration & Initial Contact',
  2: 'KYC & Document Collection',
  3: 'Compliance & Verification',
  4: 'Agreement & Terms',
  5: 'Live Onboarded',
});


const ACCOUNT_DOCUMENT_CATEGORIES = Object.freeze([
  'Registration',
  'Company Profile',
  'GST',
  'PAN',
  'RFQ',
  'Quotation',
  'Other',
]);

const ACCOUNT_DOCUMENT_ALLOWED_MIME_TYPES = Object.freeze([
  'application/pdf',
  'image/jpeg',
  'image/png',
  'application/msword',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
]);

const ACCOUNT_DOCUMENT_ALLOWED_EXTENSIONS = Object.freeze([
  '.pdf',
  '.jpg',
  '.jpeg',
  '.png',
  '.doc',
  '.docx',
  '.xls',
  '.xlsx',
]);

const ACCOUNT_DOCUMENT_MAX_BYTES = 25 * 1024 * 1024;


const SELLER_QUOTE_CREDITS_ALLOWED = Object.freeze([1, 2, 3, 4, 5]);

const APPROVAL_REQUEST_TYPES = Object.freeze([
  'Buyer Credit Addition',
  'Buyer Credit Deletion',
  'Seller Credit Addition',
  'Seller Credit Deletion',
  'Discounts',
  'Trial Periods',
  'Offline Payments',
]);

const ALL_LEGACY_APPROVAL_REQUEST_TYPES = Object.freeze([
  ...APPROVAL_REQUEST_TYPES,
  'Credit Notes',
  'Purchase Requests',
  'Payment Approvals',
  'Account Approvals',
  'Unit Bookings',
  'Cancellations & Refunds',
  'Packages',
  'Milestones',
]);

const APPROVAL_STATUSES = Object.freeze(['Pending', 'Approved', 'Rejected']);


// Daily RFQ report recipients are not stored here. dailyRfqReportService reads them from
// DAILY_RFQ_REPORT_EMAILS (comma-separated) at call time. An empty value means the report has
// no recipients, and the run is reported as not_configured rather than as delivered.
const EXCLUDED_DAILY_REPORT_RECIPIENTS = Object.freeze([
  'anshul.goel@procucev.com',
  'gmtrfq@procucev.com',
]);

const DAILY_RFQ_REPORT_CONFIG = Object.freeze({
  DEFAULT_SCHEDULE_HOUR: 6, // 6:00 AM
  DEFAULT_SCHEDULE_MINUTE: 0,
  SCHEDULE_GRACE_MINUTES: 5,
  DEFAULT_TIMEZONE: 'Asia/Kolkata',
  MAX_TIMEZONE_LENGTH: 100,
  DEFAULT_ENABLED: true,
  EXCLUDED_RECIPIENTS: EXCLUDED_DAILY_REPORT_RECIPIENTS,
  INGESTION_CHANNEL_LABELS: Object.freeze({
    web_portal: 'Web Portal',
    email_gateway: 'Email Gateway',
    email_upload: 'Email Upload',
    manual_entry: 'Manual Entry',
    ai_extraction: 'AI Extraction',
  }),
});

// Approver list for credit and approval requests. Emails come from the environment only
// (null when unset). Each approver names the environment variable that holds its password.
const APPROVER_CONFIG = Object.freeze([
  {
    id: 'srinu_sir',
    name: 'Srinu Sir',
    title: 'Director / Management Authority',
    email: process.env.SRINU_APPROVER_EMAIL || null,
    passwordEnvironmentVariable: 'SRINU_APPROVER_PASSWORD',
  },
  {
    id: 'rao_sir',
    name: 'Rao Sir',
    title: 'Management Authority',
    email: process.env.RAO_APPROVER_EMAIL || null,
    passwordEnvironmentVariable: 'RAO_APPROVER_PASSWORD',
  },
  {
    id: 'sudheer_sir',
    name: 'Sudheer Sir',
    title: 'Management Authority',
    email: process.env.SUDHEER_APPROVER_EMAIL || null,
    passwordEnvironmentVariable: 'SUDHEER_APPROVER_PASSWORD',
  },
]);

// Approver names are the single source for validation enums. Derived, never typed twice.
const CREDIT_APPROVAL_APPROVERS = Object.freeze(APPROVER_CONFIG.map((approver) => approver.name));

const OFFLINE_PAYMENT_TYPES = Object.freeze([
  'NEFT / RTGS',
  'Cheque',
  'UPI',
  'Cash',
]);

const BUYER_SOURCING_MODES = Object.freeze([
  'Mode 1',
  'Mode 2',
  'Mode 3',
]);

// Matches an approver by exact name or id, case-insensitively. Substring matching is not used.
function findApproverConfig(approverName) {
  const normalizedName = String(approverName || '').trim().toLowerCase();
  if (!normalizedName) return null;
  return APPROVER_CONFIG.find(
    (approver) => approver.name.toLowerCase() === normalizedName || approver.id === normalizedName
  ) || null;
}

function resolveApproverPasswordEnvironmentVariable(approverName) {
  const approver = findApproverConfig(approverName);
  return approver ? approver.passwordEnvironmentVariable : null;
}

function resolveApproverExpectedPassword(approverName) {
  const environmentVariable = resolveApproverPasswordEnvironmentVariable(approverName);
  if (!environmentVariable) return null;
  const dedicated = typeof process.env[environmentVariable] === 'string'
    ? process.env[environmentVariable]
    : '';
  if (dedicated.length > 0) return dedicated;
  const shared = typeof process.env.APPROVER_PASSWORD === 'string'
    ? process.env.APPROVER_PASSWORD
    : '';
  return shared.length > 0 ? shared : null;
}

function isApproverPasswordConfigured(approverName) {
  return Boolean(resolveApproverExpectedPassword(approverName));
}

function verifyApproverPassword(approverName, submittedPassword) {
  if (typeof submittedPassword !== 'string' || submittedPassword.length === 0) return false;
  const expectedPassword = resolveApproverExpectedPassword(approverName);
  if (!expectedPassword) return false;

  const expectedHash = crypto.createHash('sha256').update(expectedPassword, 'utf8').digest();
  const submittedHash = crypto.createHash('sha256').update(submittedPassword, 'utf8').digest();
  return crypto.timingSafeEqual(expectedHash, submittedHash);
}

const DEFAULT_APPROVER_EMAILS = Object.freeze({
  srinu_sir: 'srinivas.mukku@procucev.com',
  rao_sir: 'mnrao@procucev.com',
  sudheer_sir: 'sudheer.kangala@procucev.com',
});

function resolveApproverEmail(approverName) {
  const approver = findApproverConfig(approverName);
  if (!approver) return null;
  const envVar = approver.passwordEnvironmentVariable.replace('_PASSWORD', '_EMAIL');
  return process.env[envVar] || approver.email || DEFAULT_APPROVER_EMAILS[approver.id] || null;
}

function buildApprovalOtpKey(approverId) {
  const clean = String(approverId || '').toLowerCase().trim();
  return `approval_otp:${clean}`;
}

// ==============================================================================
// MESSAGES MOVED FROM SERVICES, BATCH CHASER CHANNELS AND TICKET MESSAGES
// ==============================================================================
// Each message object below was defined inside the service named in its comment.
// That service imports its copy from this module and deletes its local definition.
// Services whose messages are not listed here (emailService, whatsAppService) do not
// import from this module yet, so their messages stay local.

// smsService.js
const SMS_MESSAGES = Object.freeze({
  INVALID_MOBILE: 'Invalid mobile number format',
  INVALID_ACTION_CENTER_MOBILE: 'Invalid mobile number format. A 10-digit Indian mobile number is required.',
  RFQ_NUMBER_REQUIRED: 'An RFQ number is required to send this SMS.',
  QUOTES_COUNT_REQUIRED: 'A whole number of quotes (0 or more) is required to send the buyer comparison SMS.',
  MESSAGE_REQUIRED: 'Message text is required to send an Action Center SMS.',
  RFQ_GATEWAY_NOT_CONFIGURED: 'RFQ SMS gateway credentials are not configured',
  GATEWAY_NOT_CONFIGURED: 'SMS gateway credentials are not configured. Set SMS_GATEWAY_USER and SMS_GATEWAY_PASS before sending.',
  THROTTLED: 'SMS was not dispatched because this recipient is temporarily rate-limited. Retry after 30 seconds.',
  TEST_ENVIRONMENT: 'SMS was not dispatched because the test environment never sends live messages.',
  GATEWAY_REJECTED: 'SMS gateway rejected the message',
  NOT_SPECIFIED: 'Not specified',
});

// actionCenterNotificationService.js
const ACTION_CENTER_MESSAGES = Object.freeze({
  NOT_SPECIFIED: 'Not specified',
  EMAIL_PROVIDER_UNAVAILABLE: 'Email delivery is unavailable: the mailer service has no deliver function.',
  EMAIL_NOT_SENT: 'Email was not sent.',
  SMS_NOT_SENT: 'SMS delivery failed.',
  QUERY_FAILED: 'Action Center communication history could not be loaded from the database.',
});

// dailyRfqReportService.js
const DAILY_REPORT_MESSAGES = Object.freeze({
  NOT_SPECIFIED: 'Not specified',
  NO_RECIPIENTS: 'No recipients are configured. Set DAILY_RFQ_REPORT_EMAILS to a comma-separated list of addresses, then retry.',
});

// transactionalEmailTemplates.js
const TEMPLATE_MESSAGES = Object.freeze({
  NOT_SPECIFIED: 'Not specified',
});

// mailerService.js
// Shown when an optional descriptive field is missing.
const MAILER_NOT_SPECIFIED = 'Not specified';
// Shown for a rating or score that was never computed, for example a vendor with no previous rating.
const MAILER_NOT_EVALUATED = 'Not evaluated';

// Channels a batch chaser may use for one RFQ. Each channel can be chosen only once, so the
// list length is also the most channels one request can name.
const BATCH_CHASER_CHANNELS = Object.freeze(['call', 'whatsapp', 'sms', 'email']);

// Ticket API messages. Placeholders such as {id} are filled with formatMessage().
const TICKET_MESSAGES = Object.freeze({
  SESSION_REQUIRED: 'An authenticated session is required to change a support ticket. Sign in and retry.',
  STORAGE_UNAVAILABLE: 'Ticket storage is temporarily unavailable. No change was saved. Please retry shortly.',
  NOT_FOUND: 'Ticket with ID "{id}" was not found.',
  DELETED: 'Ticket {id} deleted.',
  SUMMARY_FAILED: 'Failed to retrieve ticket summary statistics.',
  LIST_FAILED: 'Failed to retrieve tickets.',
  DETAIL_FAILED: 'Failed to fetch ticket details.',
  CREATE_FAILED: 'Failed to create ticket record.',
  UPDATE_FAILED: 'Failed to update ticket.',
  ESCALATE_FAILED: 'Failed to escalate ticket.',
  COMMENT_FAILED: 'Failed to add comment to ticket.',
  DELETE_FAILED: 'Failed to delete ticket.',
  EXPORT_FAILED: 'Failed to export tickets as CSV.',
  CREATE_VALIDATION_FAILED: 'Validation failed on ticket payload.',
  UPDATE_VALIDATION_FAILED: 'Validation failed on ticket update payload.',
  ESCALATE_VALIDATION_FAILED: 'Validation failed on ticket escalation payload.',
  COMMENT_VALIDATION_FAILED: 'Validation failed on ticket comment payload.',
});

// Form keys accepted on POST /api/tickets, mapped to the camelCase names the schema validates.
// The Action Center form posts snake_case keys. A camelCase value, when present, wins over its alias.
const TICKET_CREATE_FIELD_ALIASES = Object.freeze({
  customer_name: 'customerName',
  customer_email: 'customerEmail',
  customer_phone: 'customerPhone',
  assigned_to_name: 'assignedToName',
});

const RFQ_ATTACHMENT_EXTENSION_MIME_MAP = Object.freeze({
  '.pdf': 'application/pdf',
  '.eml': 'message/rfc822',
  '.msg': 'application/vnd.ms-outlook',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.txt': 'text/plain',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.json': 'application/json',
  '.doc': 'application/msword',
  '.docm': 'application/vnd.ms-word.document.macroenabled.12',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroenabled.12',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
});

const QUOTE_DOCUMENT_EXTRACTOR_CONFIG = Object.freeze({
  MAX_ATTACHMENTS: 10,
  MAX_INLINE_PARTS: 3,
  MAX_ZIP_ENTRIES: 80,
  MAX_UNCOMPRESSED_ENTRY_BYTES: 8 * 1024 * 1024,
  MAX_TOTAL_UNCOMPRESSED_BYTES: 20 * 1024 * 1024,
  MAX_TEXT_CHARS: Number(process.env.QUOTE_ATTACHMENT_MAX_TEXT_CHARS || 60000),
  MAX_PDF_STREAM_BYTES: 2 * 1024 * 1024,
  MAX_OLE2_STREAM_BYTES: 12 * 1024 * 1024,
  MAX_OLE2_SECTORS: 32768,
  OLE2_MAX_CHAIN_STEPS: 65536,
});

/**
 * Resolve a safe Content-Type header for a stored RFQ attachment, falling back
 * to extension-based MIME detection when stored metadata is missing or generic.
 */
function resolveAttachmentContentType(declaredMimeType, fileName) {
  const normalized =
    typeof declaredMimeType === 'string'
      ? declaredMimeType.split(';')[0].trim().toLowerCase()
      : '';
  if (normalized && normalized !== 'application/octet-stream' && normalized !== 'binary/octet-stream') {
    return normalized;
  }
  const safeName = typeof fileName === 'string' ? fileName.trim().toLowerCase() : '';
  const dotIdx = safeName.lastIndexOf('.');
  if (dotIdx > -1) {
    const ext = safeName.slice(dotIdx);
    if (RFQ_ATTACHMENT_EXTENSION_MIME_MAP[ext]) {
      return RFQ_ATTACHMENT_EXTENSION_MIME_MAP[ext];
    }
  }
  return normalized || 'application/octet-stream';
}

/**
 * Folds typographic en-dashes (–) and em-dashes (—) in category labels to a plain ASCII hyphen (-),
 * aligning taxonomy labels ("Others – New Product") with stored database category strings ("Others - New Product").
 */
function foldCategoryDashes(value) {
  return String(value ?? '').replace(/[–—]/g, '-');
}

/**
 * Expands lower-case category values to include their plain-hyphen variant whenever any entry
 * contains an en-dash or em-dash, without adding duplicate entries for already-hyphenated labels.
 */
function expandCategoryDashVariants(values) {
  const expanded = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const lower = String(value || '').trim().toLowerCase();
    if (!lower) continue;
    expanded.add(lower);
    const folded = foldCategoryDashes(lower);
    if (folded !== lower) expanded.add(folded);
  }
  return Array.from(expanded);
}

/**
 * Sentinel / placeholder labels that must never be persisted or treated as real procurement categories.
 */
const VENDOR_CATEGORY_PLACEHOLDERS = Object.freeze([
  'vendor master',
  'uncategorized',
  'uncategorised',
  'uncategorized (no past pos)',
  'uncategorised (no past pos)',
  'pending category',
  'unassigned',
  'none',
  'na',
  'n/a',
  '-',
  '—',
  'category not assigned',
  'not assigned',
  'category unassigned',
  'division unassigned',
  'category required',
]);

const VENDOR_CATEGORY_PLACEHOLDER_SET = new Set(VENDOR_CATEGORY_PLACEHOLDERS);

const VENDOR_CATEGORY_VALIDATION_MESSAGES = Object.freeze({
  CATEGORY_REQUIRED:
    'Every vendor must have a valid Division (majorCategory) and Category. Placeholder values such as "Vendor Master" or "Uncategorized" are not allowed.',
  EVALUATION_REQUIRES_CATEGORY:
    'Assign a Division and Category to this vendor before requesting an evaluation.',
  BULK_BUYER_CATEGORY_REQUIRED:
    'Category is required — a vendor cannot be imported without a category.',
  UPDATE_REQUIRES_CATEGORY:
    'Select a valid Division and at least one Category tag before saving.',
});

/** Returns true when a category value is empty or a non-category placeholder label. */
function isPlaceholderVendorCategory(value) {
  if (typeof value !== 'string') return !value;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return VENDOR_CATEGORY_PLACEHOLDER_SET.has(normalized);
}

/** Trims, removes blank/placeholder labels, and deduplicates category tags case-insensitively. */
function normalizeVendorCategoryList(values) {
  const sourceList = Array.isArray(values) ? values : [];
  const seen = new Set();
  const cleaned = [];
  for (const raw of sourceList) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed || isPlaceholderVendorCategory(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  return cleaned;
}

/** Resolves valid major/minor category fields across incoming vendor payloads and fallback fields. */
function resolveValidVendorCategories(payload = {}) {
  const safePayload = payload && typeof payload === 'object' ? payload : {};
  const rawMajor = [safePayload.majorCategory, safePayload.category]
    .find((candidate) => typeof candidate === 'string' && !isPlaceholderVendorCategory(candidate));
  const cleanMajor = rawMajor ? rawMajor.trim() : '';
  const cleanMinors = normalizeVendorCategoryList([
    ...(Array.isArray(safePayload.minorCategories) ? safePayload.minorCategories : []),
    ...(Array.isArray(safePayload.categories) ? safePayload.categories : []),
    ...(Array.isArray(safePayload.clientMappedCategories) ? safePayload.clientMappedCategories : []),
    ...(Array.isArray(safePayload.vendorSelectedCategories) ? safePayload.vendorSelectedCategories : []),
  ]);
  return {
    majorCategory: cleanMajor,
    minorCategories: cleanMinors,
    hasCategory: Boolean(cleanMajor || cleanMinors.length > 0),
  };
}

function normalizeVendorRating(rating, score) {
  const numRating = typeof rating === 'number' ? rating : (typeof rating === 'string' && rating.trim() !== '' ? Number(rating) : null);
  if (numRating !== null && Number.isFinite(numRating)) {
    if (numRating === 0) return 0;
    if (numRating > 0 && numRating < 1.0) return Math.round(numRating * 50) / 10;
    if (numRating > 5.0) return Math.round((numRating / 20) * 10) / 10;
    return numRating;
  }
  const numScore = typeof score === 'number' ? score : (typeof score === 'string' && score.trim() !== '' ? Number(score) : null);
  if (numScore !== null && Number.isFinite(numScore)) {
    if (numScore === 0) return 0;
    if (numScore <= 5.0) return numScore;
    return Math.round((numScore / 20) * 10) / 10;
  }
  return null;
}

const STANDARDIZED_COMMUNICATION_CATEGORIES = Object.freeze([
  'Credit / Quote (Buyer / Seller)',
  'Follow-up / New',
  'Demo Schedule',
  'Send Proposal',
  'Send Corporate Email',
  'Onboarding Process',
  'Registration Task',
  'Internal Operations (Others)',
]);

const STANDARDIZED_COMMUNICATION_SCENARIO_IDS = Object.freeze({
  CREDIT_QUOTE: 'credit_quote',
  FOLLOWUP_NEW: 'followup_new',
  DEMO_SCHEDULE: 'demo_schedule',
  SEND_PROPOSAL: 'send_proposal',
  SEND_CORPORATE_EMAIL: 'send_corporate_email',
  ONBOARDING_PROCESS: 'onboarding_process',
  REGISTRATION_TASK: 'registration_task',
  INTERNAL_OPERATIONS: 'internal_operations',
});

const SCENARIO_TO_STANDARDIZED_CATEGORY = Object.freeze({
  credit_quote: 'Credit / Quote (Buyer / Seller)',
  followup_new: 'Follow-up / New',
  demo_schedule: 'Demo Schedule',
  send_proposal: 'Send Proposal',
  send_corporate_email: 'Send Corporate Email',
  onboarding_process: 'Onboarding Process',
  registration_task: 'Registration Task',
  internal_operations: 'Internal Operations (Others)',
  'Credit / Quote (Buyer / Seller)': 'Credit / Quote (Buyer / Seller)',
  'Follow-up / New': 'Follow-up / New',
  'Demo Schedule': 'Demo Schedule',
  'Send Proposal': 'Send Proposal',
  'Send Corporate Email': 'Send Corporate Email',
  'Onboarding Process': 'Onboarding Process',
  'Registration Task': 'Registration Task',
  'Internal Operations (Others)': 'Internal Operations (Others)',
});

function resolveStandardizedCommunicationCategory(scenarioIdOrCategory) {
  if (!scenarioIdOrCategory) return 'Follow-up / New';
  const raw = String(scenarioIdOrCategory).trim();
  if (SCENARIO_TO_STANDARDIZED_CATEGORY[raw]) return SCENARIO_TO_STANDARDIZED_CATEGORY[raw];
  const lower = raw.toLowerCase();
  if (lower.includes('credit') || lower.includes('quote')) return 'Credit / Quote (Buyer / Seller)';
  if (lower.includes('demo')) return 'Demo Schedule';
  if (lower.includes('proposal')) return 'Send Proposal';
  if (lower.includes('corporate') || lower.includes('partnership')) return 'Send Corporate Email';
  if (lower.includes('onboard')) return 'Onboarding Process';
  if (lower.includes('regist') || lower.includes('activate')) return 'Registration Task';
  if (lower.includes('internal') || lower.includes('operation')) return 'Internal Operations (Others)';
  return 'Follow-up / New';
}

const USER_PREFERENCE_CONFIG = Object.freeze({
  MAX_KEY_LENGTH: 128,
  MAX_VALUE_BYTES: 32768,
  KEY_PATTERN: /^[a-z0-9][a-z0-9._:-]{0,127}$/i,
  KEYS: Object.freeze({
    EVAL_REVIEW_LAST_SEEN_AT: 'eval_review_last_seen_at',
  }),
  MESSAGES: Object.freeze({
    INVALID_KEY: 'Preference key must be 1–128 alphanumeric, underscore, dot, colon, or hyphen characters.',
    VALUE_REQUIRED: 'Preference value is required.',
    VALUE_TOO_LARGE: 'Preference value exceeds the 32 KB limit.',
    UNAVAILABLE: 'User preferences storage is currently unavailable. Please retry in a moment.',
  }),
});

const VENDOR_UPLOAD_HISTORY_CONFIG = Object.freeze({
  DEFAULT_LIMIT: 30,
  MAX_LIMIT: 50,
  MAX_RECORDS_PER_BATCH: 100,
  MAX_FILENAME_LENGTH: 512,
  MESSAGES: Object.freeze({
    FILENAME_REQUIRED: 'Upload fileName is required.',
    INVALID_ID: 'Upload history batch ID is invalid.',
    UNAVAILABLE: 'Vendor upload history storage is currently unavailable. Please retry in a moment.',
  }),
});

const API_NO_STORE_HEADERS = Object.freeze({
  CACHE_CONTROL: 'private, no-cache, no-store, must-revalidate',
  PRAGMA: 'no-cache',
  EXPIRES: '0',
});

const ADMIN_ACCOUNT_LIMITS = {
  AUTO_FULL_RETURN_THRESHOLD: 2500,
  LARGE_DB_DEFAULT_PAGE_LIMIT: 250,
  MAX_PAGE_LIMIT: 5000,
  COUNTS_CACHE_TTL_MS: 30000,
  MIN_SEARCH_LENGTH: 2,
  PHONE_EXACT_MIN_DIGITS: 7,
};

const ADMIN_ACCOUNT_MESSAGES = {
  CREATED: 'Account created and synced with identity and portal role tables.',
  CONVERTED: 'Account portal role switched and active sessions revoked.',
  DELETED: 'Account deleted and active sessions revoked.',
  NOT_FOUND: 'Account not found.',
  CANNOT_DELETE_SELF: 'You cannot delete the currently authenticated administrator account.',
  CANNOT_MODIFY_STAFF: 'Administrator and Category Manager accounts cannot be converted or deleted from this control plane.',
  EMAIL_ALREADY_EXISTS: 'An account with this email address already exists.',
  PHONE_ALREADY_EXISTS: 'An account with this mobile number already exists.',
  EMAIL_AND_PHONE_EXIST: 'An account with this email address and mobile number already exists.',
  ALREADY_TARGET_ROLE: 'Account is already assigned to this portal role.',
  DEFAULT_VENDOR_CATEGORY: 'General Engineering',
  DEFAULT_VENDOR_STATUS: 'CONDITIONAL / UNDER REVIEW',
  DEFAULT_BUYER_STATUS: 'ACTIVE_VERIFIED',
};

module.exports = {
  USER_PREFERENCE_CONFIG,
  VENDOR_UPLOAD_HISTORY_CONFIG,
  API_NO_STORE_HEADERS,
  normalizeVendorRating,
  BUYER_FREE_TRIAL_RFQ_CREDITS,
  SMS_MESSAGES,
  ACTION_CENTER_MESSAGES,
  DAILY_REPORT_MESSAGES,
  TEMPLATE_MESSAGES,
  MAILER_NOT_SPECIFIED,
  MAILER_NOT_EVALUATED,
  BATCH_CHASER_CHANNELS,
  TICKET_MESSAGES,
  TICKET_CREATE_FIELD_ALIASES,
  REQUEST_ID_CONFIG,
  APPROVER_CONFIG,
  DEFAULT_APPROVER_EMAILS,
  findApproverConfig,
  resolveApproverEmail,
  buildApprovalOtpKey,
  isApproverPasswordConfigured,
  verifyApproverPassword,
  EXCLUDED_DAILY_REPORT_RECIPIENTS,
  DAILY_RFQ_REPORT_CONFIG,
  ACCOUNT_DOCUMENT_CATEGORIES,
  ACCOUNT_DOCUMENT_ALLOWED_MIME_TYPES,
  ACCOUNT_DOCUMENT_ALLOWED_EXTENSIONS,
  ACCOUNT_DOCUMENT_MAX_BYTES,
  CREDIT_APPROVAL_APPROVERS,
  OFFLINE_PAYMENT_TYPES,
  BUYER_SOURCING_MODES,
  SELLER_QUOTE_CREDITS_ALLOWED,
  APPROVAL_REQUEST_TYPES,
  ALL_LEGACY_APPROVAL_REQUEST_TYPES,
  APPROVAL_STATUSES,
  INTERNAL_TASK_CATEGORIES,
  INTERNAL_TASK_CATEGORY_LIST,
  INTERNAL_TASK_CATEGORY_LABELS,
  INTERNAL_TASK_CATEGORY_TYPES,
  INTERNAL_TASK_STATUSES,
  INTERNAL_TASK_PRIORITIES,
  DEFAULT_INTERNAL_ASSIGNEES,
  INTERNAL_TASK_USERS,
  SCORECARD_DEFAULT_ROSTER_NAMES,
  SCORECARD_ROSTER_USER_KEY,
  SCORECARD_ROSTER_PREF_KEY,
  DEMO_STATUSES,
  CREDIT_ACCOUNT_TYPES,
  CREDIT_APPROVER_ROLES,
  getCreditApproverEmail,
  CALL_OUTCOMES,
  PROPOSAL_STATUSES,
  ONBOARDING_STAGES,

  VENDOR_DIRECTORY_SESSION_STATUS,
  VENDOR_DIRECTORY_LOGOUT_REASONS,
  VENDOR_DIRECTORY_AUTH_CONFIG,
  PROCUCEV_CORPORATE_EMAIL_DOMAIN,
  PROCUCEV_VERIFIED_STATUSES,
  PROCUCEV_UNVERIFIED_STATUSES,
  MASKED_CONFIDENTIAL_VENDOR_PREFIX,
  isProcucevCorporateEmail,
  MODE3_DISPATCH_POLICY,
  MODE3_DISPATCH_POLICY_VALUES,
  MODE3_MIN_EVAL_SCORE,
  MODE3_BLOCK_REASONS,
  MODE3_AWAITING_EVALUATION_STATUS,
  MODE3_DOUBLE_BLIND_COPY,
  isMode3SourcingMode,
  normalizeMode3DispatchPolicy,
  normalizeMode3EvaluationScore,
  evaluateMode3ProcucevVendorPolicy,
  hasActiveMode3Subscription,
  canAccessUnmaskedVendorContacts,
  INDIAN_STATES,
  normalizePoDate,
  VENDOR_INGESTION_SESSION_STATUS,
  VENDOR_INGESTION_STEP,
  VENDOR_INGESTION_HORIZON,
  VENDOR_INGESTION_HORIZON_MONTHS,
  VENDOR_MAPPING_STATUS,
  VENDOR_MAPPING_SOURCE,
  VENDOR_AI_PROCESSING_STATUS,
  VENDOR_INGESTION_AI_STATUS,
  VENDOR_INGESTION_JOB_TYPE,
  VENDOR_INGESTION_JOB_STATUS,
  VENDOR_CATEGORY_MASTER_SOURCE,
  VENDOR_MATCH_STRATEGY,
  BUYER_LOCKED_STATUTORY_FIELDS,
  VENDOR_DISPATCH_TEMPLATE,
  VENDOR_EMAIL_STATUS,
  VENDOR_DISPATCH_STATUS,
  VENDOR_INGESTION_AUDIT_ACTION,
  VENDOR_CONFIDENCE_BANDS,
  VENDOR_INGESTION_CONFIG,
  VENDOR_INGESTION_MESSAGES,
  ISO_DATE_REGEX,
  ISO_DATE_MESSAGE,
  TIME_HORIZON_TYPES,
  CATEGORY_REVIEW_ACTIONS,
  DISPATCH_TEMPLATES,
  CHASER_DELAYS,
  FOLLOW_UP_BUSINESS_HOURS,
  RFQ_SUMMARY_CONFIG,
  BUYER_ACCOUNT_RESOLUTION,
  SOURCING_MODES,
  BUYER_SUBSCRIPTION_PLANS,
  VENDOR_SUBSCRIPTION_PLANS,
  VENDOR_PLAN_RFQ_QUOTA,
  VENDOR_RATING_LABELS,
  VENDOR_EVALUATION_REQUEST,
  SYSTEM_CONFIG_MESSAGES,
  SUPPORT_CHAT_STATUS,
  SUPPORT_CHAT_MESSAGES,
  CHASER_CHANNEL_LABELS,
  CHASER_OUTCOME_STATUS,
  CHASER_OUTREACH_MESSAGES,
  DATABASE_HEALTH_SERVICE_LABEL,
  INFRASTRUCTURE_HEALTH,
  DATABASE_QUERY_LOGGING,
  DATABASE_QUERY_CACHE,
  VENDOR_STAT_SNAPSHOT_CONFIG,
  VENDOR_SEARCH_TEXT_CONFIG,
  STORE_HYDRATION_READ_LIMITS,
  PUBLIC_VENDOR_MAJOR_LOOKUP_CONFIG,
  PINCODE_LOOKUP_CONFIG,
  DEPRECATED_DATABASE_TABLES,
  ADMIN_SESSION_AUDIT_ACTIONS,
  AUDIT_IMMUTABILITY_CONFIG,
  GRAPHQL_CONFIG,
  STORE_HYDRATION_CONFIG,
  CHANNEL_DISPATCH_CONCURRENCY,
  D1_OVERLOAD_CONFIG,
  D1_RETRY_CONFIG,
  D1_SESSION_CONFIG,
  SYSTEM_ACTOR_EMAIL,
  RFQ_DEFAULTS,
  QUALIFICATION_PILLARS,
  AES_CONFIG,
  AUTH_MESSAGES,
  DOCUMENT_VAULT_MESSAGES,
  PERSISTENCE_MESSAGES,
  APPROVAL_MESSAGES,
  REGISTRATION_MESSAGES,
  REGISTRATION_DECISION_EMAIL_COPY,
  IDENTITY_ROLE_MAP,
  IDENTITY_MASTER_DATA,
  IDENTITY_PHONE_CONFIG,
  PLACEHOLDER_MOBILE_NUMBER,
  IDENTITY_OTP_CONFIG,
  BUYER_PROFILE_CONFIG,
  BUYER_PROFILE_MESSAGES,
  formatMessage,
  RFQ_CATEGORY_CLASSIFICATION,
  RFQ_INGESTION_CONFIG,
  RFQ_ATTACHMENT_CONFIG,
  RFQ_ATTACHMENT_EXTENSION_MIME_MAP,
  QUOTE_DOCUMENT_EXTRACTOR_CONFIG,
  resolveAttachmentContentType,
  GEMINI_CONFIG,
  SPECIFICATION_CONFIG,
  SPREADSHEET_EXTRACTION_CONFIG,
  GEMINI_INLINE_MIME_TYPES,
  EXTRACTION_REASON_MESSAGES,
  EMAIL_INGESTION_CONFIG,
  EMAIL_INGESTION_STATUS,
  EMAIL_INGESTION_MESSAGES,
  EMAIL_GATEWAY_CONFIG,
  EMAIL_RFQ_SCENARIOS,
  GMAIL_GATEWAY_LABELS,
  VENDOR_MAILBOX_CHANNELS,
  ACCOUNT_CREDENTIALS_MAILBOX_CHANNEL,
  VENDOR_INVITE_ORIGINS,
  VENDOR_EMAIL_GATEWAY_CONFIG,
  getConfiguredVendorMailboxes,
  getConfiguredNotificationsMailbox,
  EMAIL_GATEWAY_MESSAGES,
  EMAIL_GATEWAY_DELIVERY_KIND,
  VENDOR_INVITE_PORTAL_REDIRECT_NOTIFICATION,
  VENDOR_CM_ONBOARDING_NOTIFICATION,
  EMAIL_GATEWAY_STATE,
  EMAIL_GATEWAY_SMTP_PORTS,
  UNAUTHORIZED_BUYER_NOTIFICATION,
  RFQ_ACKNOWLEDGEMENT_NOTIFICATION,
  RFQ_NOT_CREATED_NOTIFICATION,
  VENDOR_FREE_CREDITS_LIMIT,
  RFQ_DOWNLOAD_ERRORS,
  RFQ_CREATION_ERRORS,
  RFQ_INQUIRY_MESSAGES,
  RFQ_NOTIFICATION_MESSAGES,
  RFQ_NOTIFICATION_ERROR_CODES,
  VENDOR_CREDITS_EXHAUSTED_NOTIFICATION,
  ZOHO_CONFIG,
  ZOHO_WEBHOOK_RECEIPT_POLICY,
  ZOHO_WEBHOOK_MESSAGES,
  ZOHO_SUBSCRIPTION_PRICING,
  computeZohoPlanAmount,
  ZOHO_BUYER_SUBSCRIPTION_PRICING,
  computeZohoBuyerPlanAmount,
  getSubscriptionPricingConfig,
  getSubscriptionGstPercent,
  getSubscriptionGstRate,
  getBuyerSubscriptionPricing,
  getSellerSubscriptionPricing,
  EMAIL_REGEX,
  GSTIN_REGEX,
  GSTIN_MESSAGE,
  PHONE_REGEX,
  INDIAN_MOBILE_REGEX,
  INDIAN_MOBILE_MESSAGE,
  OTP_CODE_REGEX,
  OTP_CODE_MESSAGE,
  PINCODE_REGEX,
  PINCODE_MESSAGE,
  PAN_REGEX,
  PAN_MESSAGE,
  DUMMY_PANS,
  DUMMY_PAN_MESSAGE,
  isDummyPan,
  usablePan,
  clearDummyPanFields,
  CIN_REGEX,
  CIN_MESSAGE,
  WEBSITE_REGEX,
  WEBSITE_MESSAGE,
  INDIAN_PINCODE_REGEX,
  INDIAN_PINCODE_MESSAGE,
  ORGANIZATION_TYPES,
  PASSWORD_MIN_LENGTH,
  VALIDATION_SCHEMAS,
  validatePayload,
  BUYER_SUBSCRIPTION_TO_SOURCING_MODE,
  resolveBuyerSourcingMode,
  SUBSCRIPTION_MODE_ENTITLEMENTS,
  getEntitledRfqCreationModes,
  resolveActivePaidBuyerPlan,
  isBuyerSubscriptionExpired,
  hasExplicitUnlimitedRfqAccess,
  isTrialActive,
  getActiveTrialModes,
  normalizeTrialBoundaryToIso,
  BUYER_TRIAL_TRANSACTION_TYPE,
  BUYER_TRIAL_GRANTED_DESCRIPTION,
  hasUnlimitedRfqAccess,
  hasUnlimitedQuoteAccess,
  hasUnlimitedDownloadAccess,
  CHASER_DELAYS,
  SMS_DLT_TEMPLATES,
  PRESENCE_ONLINE_THRESHOLD_MS,
  PRESENCE_MIN_WRITE_INTERVAL_MS,
  VENDOR_PRESENCE_MAX_IDENTIFIERS,
  VENDOR_PRESENCE_VENDOR_ID_MAX_LENGTH,
  VENDOR_ASSIGNMENT_LIMITS,
  VENDOR_DIRECTORY_QUERY_CONFIG,
  VENDOR_DIRECTORY_SEARCH_MAX_LENGTH,
  RFQ_MINOR_INVITE_LOOKUP,
  INTERNAL_NOTIFICATION_DEFAULT_RECIPIENTS,
  EXCLUDED_NOTIFICATION_RECIPIENTS,
  RFQ_MINOR_SHORTFALL_ALERT,
  QUOTE_FAILURE_ALERT,
  MAX_INVITE_VENDORS_PER_REQUEST,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  RFQ_MODE_MAP,
  EXTENSION_HOURS_PER_DAY,
  DEFAULT_EXTENSION_DAYS,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  RFQ_QUOTE_WRITE_RETRIES,
  RFQ_QUOTE_WRITE_BACKOFF,
  RFQ_STATE_WRITE_RETRIES,
  PERSISTED_RECORD_WRITE_RETRIES,
  AUDIT_CHAIN_WRITE_MAX_ATTEMPTS,
  AUDIT_CHAIN_VERIFY_PAGE_SIZE,
  AUDIT_CHAIN_VERIFY_MAX_ROWS,
  AUDIT_CHAIN_VERIFY_SNAPSHOT_ATTEMPTS,
  EVENT_OUTBOX_TYPES,
  PORTAL_DAILY_RFQ_SUMMARY_CONFIG,
  EVENT_OUTBOX_DEFERRED_STATUS,
  EVENT_OUTBOX_MAX_ATTEMPTS,
  EVENT_OUTBOX_MAX_BATCH_SIZE,
  EVENT_OUTBOX_LEASE_MS,
  EVENT_OUTBOX_RETRY_BASE_MS,
  EVENT_OUTBOX_RETRY_MAX_MS,
  EVENT_OUTBOX_MAIL_COOLDOWN_DEFER_MIN_MS,
  EVENT_OUTBOX_MAIL_COOLDOWN_DEFER_MAX_MS,
  EVENT_OUTBOX_ENQUEUE_ATTEMPTS,
  EVENT_OUTBOX_ENQUEUE_RETRY_MS,
  EVENT_OUTBOX_POLL_INTERVAL_MS,
  EVENT_OUTBOX_RETENTION_DAYS,
  EVENT_OUTBOX_PURGE_BATCH_SIZE,
  EVENT_OUTBOX_PURGE_MAX_BATCHES_PER_RUN,
  D1_NOTIFICATION_INSERT_BATCH_SIZE,
  EVENT_OUTBOX_NOTIFICATION_BATCH_SIZE,
  RFQ_AUTO_CLOSE_AFTER_MS,
  RFQ_SECOND_AUTO_EXTEND_MS,
  RFQ_FINAL_EXTENSION_GRACE_MS,
  RFQ_MAX_AUTO_EXTENSIONS,
  RFQ_AUTO_CLOSE_MIN_QUOTES,
  RFQ_FINAL_AUTO_CLOSE_REASON,
  RFQ_MANUAL_EXTENSION_AUTO_CLOSE_REASON,
  VENDOR_BUYER_VISIBILITY_WINDOW_MS,
  VENDOR_RFQ_HIDDEN_FIELDS,
  VENDOR_RFQ_AWARD_FIELDS,
  RFQ_AUTO_CLOSE_POLL_INTERVAL_MS,
  RFQ_AUTO_CLOSE_REASON,
  RFQ_QUOTES_SEALED_REASON,
  parseRfqTimestampMs,
  isRfqConcluded,
  resolveRfqBiddingWindowEndMs,
  RFQ_CLOSURE_MESSAGES,
  STRICT_BUYER_RFQ_MAILBOX,
  STRICT_VENDOR_INVITATION_MAILBOX,
  NON_BUYER_MAILBOX_BLOCKLIST,
  V0_QUOTES_DISPATCH_WINDOW_MS,
  MODE_0_QUOTE_EMAIL_INTERVAL_MS,
  RFQ_COMPARISON_NOTIFICATION_DELAY_MS,
  RFQ_COMPARISON_RETRY_DELAY_MS,
  RFQ_COMPARISON_MAX_ATTEMPTS,
  RFQ_COMPARISON_STALE_CLAIM_MS,
  RFQ_COMPARISON_QUEUE_MAX_LIMIT,
  RFQ_COMPARISON_ERROR_MAX_LENGTH,
  RFQ_COMPARISON_MEMORY_DEDUPE_LIMIT,
  RFQ_CHASER_MAX_ATTEMPTS,
  RFQ_CHASER_RETRY_BASE_MS,
  RFQ_CHASER_RETRY_MAX_MS,
  RFQ_CHASER_ERROR_MAX_LENGTH,
  RFQ_CHASER_BATCH_UPDATE_SIZE,
  DEFAULT_CATEGORY_TAXONOMY,
  MAJOR_CATEGORY_ALIASES: RFQ_CATEGORY_CLASSIFICATION.MAJOR_CATEGORY_ALIASES,
  QUA_AI_EMAIL_TEMPLATES,
  QUA_AI_EMAIL_SUPPORT,
  TRANSACTIONAL_EMAIL_MESSAGES,
  VENDOR_QUOTE_SUPPORT_CC,
  INDIAN_STATES_AND_CITIES,
  getIndianStates,
  getCitiesForState,
  looksLikeCombinedAddress,
  extractIndianAddressLocation,
  resolveVendorLocationFields,
  normalizePincodeDigits,
  exclusiveDigitPrefixUpperBound,
  exclusiveNocasePrefixUpperBound,
  commonPincodePrefixLength,
  resolveVendorPinDigits,
  compareVendorPincodeProximity,
  foldCategoryDashes,
  expandCategoryDashVariants,
  VENDOR_CATEGORY_PLACEHOLDERS,
  VENDOR_CATEGORY_VALIDATION_MESSAGES,
  isPlaceholderVendorCategory,
  normalizeVendorCategoryList,
  resolveValidVendorCategories,
  parseSearchTokens,
  PAYMENT_DUES_ACKNOWLEDGEMENT_STATUSES,
  PAYMENT_DUES_CHANNELS,
  ACTION_CENTER_CHANNELS,
  ACTION_CENTER_ENTITY_TYPES,
  ACTION_CENTER_COMM_STATUSES,
  DOSSIER_MESSAGES,
  VENDOR_ACTIVE_STATUSES,
  VENDOR_STATUS_MESSAGES,
  isVendorInactive,
  isVendorActive,
  STANDARDIZED_COMMUNICATION_CATEGORIES,
  STANDARDIZED_COMMUNICATION_SCENARIO_IDS,
  SCENARIO_TO_STANDARDIZED_CATEGORY,
  resolveStandardizedCommunicationCategory,
  ADMIN_ACCOUNT_LIMITS,
  ADMIN_ACCOUNT_MESSAGES,
  normalizeSourcingMode,
  isDirectVendorAddSupportedRfqMode,
  DEFAULT_CURRENCY,
  CUSTOM_CURRENCY_OPTION,
  CUSTOM_CURRENCY_CODE_PATTERN,
  SUPPORTED_CURRENCIES,
  SUPPORTED_CURRENCY_MAP,
  SUPPORTED_CURRENCY_CODES,
  isPresetCurrencyCode,
  normalizeCurrencyName,
  resolveCurrencyNameForCode,
  normalizeCurrencyCode,
  getCurrencyConfig,
  getCurrencySymbol,
  getCurrencyHeaderTag,
  formatCurrencyNumber,
  formatCurrencyValue,
  BUYER_MODE_TO_SUBSCRIPTION_PLAN,
  SELLER_MODE_TO_SUBSCRIPTION_PLAN,
  CANONICAL_SUBSCRIPTION_MODES,
  parseCanonicalSubscriptionMode,
  reconcileBuyerSubscriptionFields,
  resolveCanonicalSubscriptionMode,
  hasExplicitSubscriptionModeHint,
  resolveBuyerOfflinePaymentPlan,
  resolveSellerOfflinePaymentPlan,
  formatCurrencyAmount,
};

