const crypto = require('crypto');
const pool = require('../db/pool');
const d1Bridge = require('../db/d1Bridge');
const { logger } = require('./loggerService');
const {
  RFQ_MODES,
  RFQ_MODE_LABELS,
  parseCanonicalSubscriptionMode,
} = require('../config/constants');

const LOG_CATEGORY = 'BUYER_EVALUATION_POLICY';

const EVALUATION_MONTHLY_LIMITS = Object.freeze({
  mode_0: 0,
  mode_1: 10,
  mode_2: 25,
  mode_3: 50,
});

const BUYER_EVALUATION_ERRORS = Object.freeze({
  SUBSCRIPTION_REQUIRED: {
    status: 403,
    code: 'SUBSCRIPTION_REQUIRED',
    error: 'Active subscription required to evaluate vendors. Upgrade from Mode 0 (Free Trial) to unlock evaluations.',
  },
  VENDOR_NOT_OWNED: {
    status: 403,
    code: 'VENDOR_NOT_OWNED',
    error: 'You can only evaluate vendors belonging to your organization.',
  },
  EVALUATION_QUOTA_EXCEEDED: {
    status: 429,
    code: 'EVALUATION_QUOTA_EXCEEDED',
  },
});

const INACTIVE_SUBSCRIPTION_STATUSES = new Set([
  'expired',
  'inactive',
  'canceled',
  'cancelled',
  'unpaid',
  'past_due',
  'suspended',
  'revoked',
]);

const FREE_PLAN_IDS = new Set([
  '',
  'free_trial',
  'free_tier',
  'free',
  'none',
  'version_0',
  'v0',
  'mode_0',
]);

const NETWORK_SOURCE_SET = new Set([
  'procucev_network',
  'category_manager_upload',
  'self_onboarded',
  'self_registration',
  'platform_roster',
]);

const BUYER_OWNED_SOURCE_SET = new Set([
  'buyer_uploaded',
  'buyer_manual',
  'buyer_excel',
  'vendor_master_ingestion',
  'historical_purchase_dump',
  'buyer',
  'buyer_vendor',
  'private_roster',
  'manual_buyer_upload',
]);

const BUYER_ID_PREFIXES = ['v-hist-', 'v-buyer-', 'vm-', 'v-ingest-', 'v-bulk-'];

// In-memory ledger fallback when no database pool is configured (e.g. unit tests / local memory mode).
const inMemoryUsageLedger = new Map();

function resetInMemoryEvaluationUsage() {
  inMemoryUsageLedger.clear();
}

function getInMemoryBucket(buyerScopeId, periodKey) {
  const key = `${buyerScopeId}::${periodKey}`;
  if (!inMemoryUsageLedger.has(key)) {
    inMemoryUsageLedger.set(key, new Map());
  }
  return inMemoryUsageLedger.get(key);
}

function normalizeLower(value) {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : '';
}

function parseDateMs(value) {
  if (!value) return NaN;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

function resolveModeFromPlanString(rawPlan) {
  const norm = normalizeLower(String(rawPlan || ''));
  if (!norm || FREE_PLAN_IDS.has(norm)) return null;
  if (norm === 'unlimited' || norm === 'version_3' || norm === 'v3' || norm === 'mode_3') {
    return RFQ_MODES.MODE_3;
  }
  if (norm === 'version_2' || norm === 'v2' || norm === 'mode_2') {
    return RFQ_MODES.MODE_2;
  }
  if (norm === 'version_1' || norm === 'v1' || norm === 'mode_1') {
    return RFQ_MODES.MODE_1;
  }
  const parsed = parseCanonicalSubscriptionMode(norm, 'plan');
  if (parsed && parsed.sourcingMode && parsed.sourcingMode !== RFQ_MODES.MODE_0) {
    return parsed.sourcingMode;
  }
  return null;
}

/**
 * Resolves the buyer's server-side effective subscription mode and active status.
 * Never trusts client-supplied currentMode or stale mode_1/mode_2 overrides on unpaid free_trial accounts.
 */
function resolveBuyerSubscriptionEntitlement(buyerAccount, now = new Date()) {
  const nowMs = now.getTime();
  if (!buyerAccount || typeof buyerAccount !== 'object') {
    return {
      effectiveMode: RFQ_MODES.MODE_0,
      subscriptionActive: false,
      monthlyLimit: EVALUATION_MONTHLY_LIMITS.mode_0,
      activeSubscription: null,
    };
  }

  // 1. Check active subscriptions array if present (V3 > V2 > V1).
  if (Array.isArray(buyerAccount.subscriptions) && buyerAccount.subscriptions.length > 0) {
    const activeSubs = buyerAccount.subscriptions.filter((sub) => {
      if (!sub || typeof sub !== 'object') return false;
      const subStatus = normalizeLower(String(sub.status || ''));
      if (INACTIVE_SUBSCRIPTION_STATUSES.has(subStatus) || sub.active === false) return false;
      const expiryMs = parseDateMs(sub.expiresAt || sub.expiryDate || sub.validUntil || sub.currentPeriodEnd || sub.current_period_end);
      if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return false;
      return Boolean(resolveModeFromPlanString(sub.plan || sub.subscriptionPlan || sub.mode || sub.id));
    });

    if (activeSubs.length > 0) {
      let bestMode = RFQ_MODES.MODE_0;
      let bestSub = null;
      const rank = { mode_0: 0, mode_1: 1, mode_2: 2, mode_3: 3 };
      for (const sub of activeSubs) {
        const candidateMode = resolveModeFromPlanString(sub.plan || sub.subscriptionPlan || sub.mode || sub.id);
        if (candidateMode && rank[candidateMode] > rank[bestMode]) {
          bestMode = candidateMode;
          bestSub = sub;
        }
      }
      if (bestMode !== RFQ_MODES.MODE_0) {
        return {
          effectiveMode: bestMode,
          subscriptionActive: true,
          monthlyLimit: EVALUATION_MONTHLY_LIMITS[bestMode] || 0,
          activeSubscription: bestSub,
        };
      }
    }
  }

  // 2. Check top-level account subscription status & expiry.
  const status = normalizeLower(String(buyerAccount.subscriptionStatus || buyerAccount.status || ''));
  if (INACTIVE_SUBSCRIPTION_STATUSES.has(status)) {
    return {
      effectiveMode: RFQ_MODES.MODE_0,
      subscriptionActive: false,
      monthlyLimit: 0,
      activeSubscription: null,
    };
  }

  const expiryMs = parseDateMs(
    buyerAccount.subscriptionExpiry ||
      buyerAccount.expiresAt ||
      buyerAccount.currentPeriodEnd ||
      buyerAccount.current_period_end
  );
  if (Number.isFinite(expiryMs) && expiryMs <= nowMs) {
    return {
      effectiveMode: RFQ_MODES.MODE_0,
      subscriptionActive: false,
      monthlyLimit: 0,
      activeSubscription: null,
    };
  }

  if (
    buyerAccount.unlimitedRfqAccess === true ||
    buyerAccount.unlimitedAccess === true ||
    buyerAccount.isUnlimited === true
  ) {
    return {
      effectiveMode: RFQ_MODES.MODE_3,
      subscriptionActive: true,
      monthlyLimit: EVALUATION_MONTHLY_LIMITS.mode_3,
      activeSubscription: buyerAccount,
    };
  }

  // 3. Strictly inspect canonical paid plan (never let stale mode/subscriptionMode override an unpaid free_trial).
  const rawPlan = normalizeLower(String(buyerAccount.subscriptionPlan || buyerAccount.plan || ''));
  if (buyerAccount.isFreeTrial === true || buyerAccount.is_free_trial === true || FREE_PLAN_IDS.has(rawPlan)) {
    return {
      effectiveMode: RFQ_MODES.MODE_0,
      subscriptionActive: false,
      monthlyLimit: 0,
      activeSubscription: null,
    };
  }

  const paidMode = resolveModeFromPlanString(rawPlan);
  if (!paidMode) {
    return {
      effectiveMode: RFQ_MODES.MODE_0,
      subscriptionActive: false,
      monthlyLimit: 0,
      activeSubscription: null,
    };
  }

  return {
    effectiveMode: paidMode,
    subscriptionActive: true,
    monthlyLimit: EVALUATION_MONTHLY_LIMITS[paidMode] || 0,
    activeSubscription: buyerAccount,
  };
}

/**
 * Computes the billing-cycle period key when available, falling back to IST calendar month YYYY-MM.
 */
function resolveEvaluationPeriod(buyerAccount, activeSubscription = null, now = new Date()) {
  const source = activeSubscription || buyerAccount || {};
  const startRaw = source.currentPeriodStart || source.current_period_start || buyerAccount?.currentPeriodStart || buyerAccount?.current_period_start;
  const endRaw = source.currentPeriodEnd || source.current_period_end || buyerAccount?.currentPeriodEnd || buyerAccount?.current_period_end;
  const startMs = parseDateMs(startRaw);
  const endMs = parseDateMs(endRaw);
  const nowMs = now.getTime();

  if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs && nowMs >= startMs && nowMs < endMs) {
    const startIso = new Date(startMs).toISOString();
    const endIso = new Date(endMs).toISOString();
    return {
      periodKey: `${startIso.slice(0, 10)}_${endIso.slice(0, 10)}`,
      periodStart: startIso,
      periodEnd: endIso,
      resetsAt: endIso,
    };
  }

  // IST (Asia/Kolkata = UTC+05:30) calendar month fallback
  const IST_OFFSET_MS = 330 * 60 * 1000;
  const istNow = new Date(nowMs + IST_OFFSET_MS);
  const year = istNow.getUTCFullYear();
  const monthIndex = istNow.getUTCMonth(); // 0-11
  const monthStr = String(monthIndex + 1).padStart(2, '0');
  const nextYear = monthIndex === 11 ? year + 1 : year;
  const nextMonthStr = String(monthIndex === 11 ? 1 : monthIndex + 2).padStart(2, '0');

  const periodStartIso = new Date(Date.UTC(year, monthIndex, 1, 0, 0, 0, 0) - IST_OFFSET_MS).toISOString();
  const nextStartIso = new Date(Date.UTC(nextYear, monthIndex === 11 ? 0 : monthIndex + 1, 1, 0, 0, 0, 0) - IST_OFFSET_MS).toISOString();

  return {
    periodKey: `${year}-${monthStr}`,
    periodStart: periodStartIso,
    periodEnd: nextStartIso,
    resetsAt: nextStartIso,
  };
}

function resolveBuyerScopeId(buyerContextOrAccount) {
  if (!buyerContextOrAccount) return '';
  if (typeof buyerContextOrAccount === 'string') return buyerContextOrAccount.trim().toLowerCase();
  const candidate =
    buyerContextOrAccount.resolvedOrgId ||
    buyerContextOrAccount.organizationId ||
    buyerContextOrAccount.orgId ||
    buyerContextOrAccount.buyerAccount?.organizationId ||
    buyerContextOrAccount.buyerAccount?.id ||
    buyerContextOrAccount.buyerId ||
    buyerContextOrAccount.id ||
    buyerContextOrAccount.uEmail ||
    buyerContextOrAccount.email ||
    '';
  return String(candidate).trim().toLowerCase();
}

function buildQuotaSummary({ effectiveMode, subscriptionActive, monthlyLimit, usedThisPeriod, period }) {
  const used = Math.max(0, Number(usedThisPeriod) || 0);
  const limit = Math.max(0, Number(monthlyLimit) || 0);
  return {
    effectiveMode,
    modeLabel: RFQ_MODE_LABELS[effectiveMode] || 'Mode 0',
    subscriptionActive: Boolean(subscriptionActive),
    monthlyLimit: limit,
    used,
    usedThisPeriod: used,
    remaining: Math.max(0, limit - used),
    periodKey: period.periodKey,
    periodStart: period.periodStart,
    periodEnd: period.periodEnd,
    resetsAt: period.resetsAt,
    canEvaluate: Boolean(subscriptionActive && limit > 0),
  };
}

function formatResetDateLabel(resetsAt) {
  if (!resetsAt) return 'next billing period';
  const d = new Date(resetsAt);
  if (Number.isNaN(d.getTime())) return 'next billing period';
  return d.toLocaleDateString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function buildQuotaExceededError(quota) {
  const modeLabel = quota.modeLabel || RFQ_MODE_LABELS[quota.effectiveMode] || 'Current Plan';
  const resetDate = formatResetDateLabel(quota.resetsAt);
  return {
    status: 429,
    code: BUYER_EVALUATION_ERRORS.EVALUATION_QUOTA_EXCEEDED.code,
    error: `Monthly vendor evaluation limit reached (${quota.used}/${quota.monthlyLimit} for ${modeLabel}). Resets on ${resetDate}.`,
    quota,
  };
}

/**
 * Strictly checks whether a vendor belongs to the buyer's organization.
 * Rejects procucev_network vendors across ALL modes (including Mode 2 even if quoted or in roster).
 */
function assertBuyerOwnsVendor(buyerContextOrAccount, vendor) {
  if (!vendor || typeof vendor !== 'object') {
    return { ok: false, ...BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED };
  }

  const scopeSet = new Set();
  const addId = (val) => {
    const clean = normalizeLower(String(val || ''));
    if (clean) scopeSet.add(clean);
  };

  if (buyerContextOrAccount && typeof buyerContextOrAccount === 'object') {
    if (buyerContextOrAccount.scopeSet instanceof Set) {
      buyerContextOrAccount.scopeSet.forEach(addId);
    }
    if (Array.isArray(buyerContextOrAccount.buyerScope)) {
      buyerContextOrAccount.buyerScope.forEach(addId);
    }
    addId(buyerContextOrAccount.buyerId);
    addId(buyerContextOrAccount.resolvedOrgId);
    addId(buyerContextOrAccount.id);
    addId(buyerContextOrAccount.organizationId);
    addId(buyerContextOrAccount.orgId);
    addId(buyerContextOrAccount.buyerAccount?.id);
    addId(buyerContextOrAccount.buyerAccount?.organizationId);
  }

  const buyerEmail = normalizeLower(
    buyerContextOrAccount?.uEmail ||
      buyerContextOrAccount?.email ||
      buyerContextOrAccount?.buyerAccount?.corporateEmail ||
      ''
  );
  const buyerCompany = normalizeLower(
    buyerContextOrAccount?.orgName ||
      buyerContextOrAccount?.buyerCompany ||
      buyerContextOrAccount?.buyerAccount?.organizationName ||
      buyerContextOrAccount?.organizationName ||
      ''
  );

  const src = normalizeLower(String(vendor.source || vendor.uploadSource || ''));
  const vBuyerId = normalizeLower(String(vendor.buyerId || vendor.buyer_id || ''));
  const vBuyerAccountId = normalizeLower(String(vendor.buyerAccountId || vendor.buyer_account_id || ''));
  const vOwnerBuyerId = normalizeLower(String(vendor.ownerBuyerId || vendor.owner_buyer_id || ''));
  const vOrgId = normalizeLower(String(vendor.organizationId || vendor.orgId || vendor.buyerOrganizationId || vendor.organization_id || ''));
  const vBuyerEmail = normalizeLower(String(vendor.buyerEmail || vendor.buyer_email || ''));
  const vCompany = normalizeLower(String(vendor.addedByBuyerCompany || ''));

  const buyerOwnerIds = [vBuyerId, vBuyerAccountId, vOwnerBuyerId].filter(Boolean);
  const hasExplicitBuyerId = buyerOwnerIds.length > 0;
  const ownerIds = [...buyerOwnerIds, vOrgId].filter(Boolean);
  const hasExplicitOwnerId = ownerIds.length > 0;
  const matchesOwnerId = ownerIds.some((id) => scopeSet.has(id));
  const matchesEmail = Boolean(vBuyerEmail && (vBuyerEmail === buyerEmail || scopeSet.has(vBuyerEmail)));

  // Strictly block network/platform vendors unless explicitly owned by this buyer's org.
  const isNetworkVendor =
    NETWORK_SOURCE_SET.has(src) ||
    vendor.isProcucevNetwork === true ||
    vendor.isBuyerUploaded === false;
  if (isNetworkVendor && !matchesOwnerId) {
    return { ok: false, ...BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED };
  }

  if (matchesOwnerId) {
    return { ok: true };
  }

  // Allow vendors attributed by buyerEmail when no conflicting buyerId/buyerAccountId is set
  // (matches canonical buyer directory scoping in buyerDashboardQueries.js).
  if (!isNetworkVendor && !hasExplicitBuyerId && matchesEmail) {
    return { ok: true };
  }

  // If owned explicitly by a DIFFERENT buyer, always deny.
  if (hasExplicitOwnerId && !matchesOwnerId) {
    return { ok: false, ...BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED };
  }

  if (!hasExplicitOwnerId) {
    const matchesCompany = Boolean(vCompany && buyerCompany && vCompany === buyerCompany);
    if (matchesCompany) {
      return { ok: true };
    }
    if (vBuyerEmail && buyerEmail && vBuyerEmail !== buyerEmail) {
      return { ok: false, ...BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED };
    }
  }

  // Buyer-uploaded source or prefix without conflicting owner
  const hasBuyerPrefix = Boolean(
    vendor.id && BUYER_ID_PREFIXES.some((prefix) => String(vendor.id).startsWith(prefix))
  );
  if (
    !isNetworkVendor &&
    (BUYER_OWNED_SOURCE_SET.has(src) || vendor.isUploaded === true || vendor.isBuyerUploaded === true || hasBuyerPrefix)
  ) {
    return { ok: true };
  }

  return { ok: false, ...BUYER_EVALUATION_ERRORS.VENDOR_NOT_OWNED };
}

async function countUsageInPeriod(buyerScopeId, periodKey) {
  if (!buyerScopeId || !periodKey) return 0;
  if (!pool.hasStorage()) {
    return getInMemoryBucket(buyerScopeId, periodKey).size;
  }

  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  const sql = isD1
    ? 'SELECT COUNT(*) AS cnt FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = ? AND period_key = ?'
    : 'SELECT COUNT(*)::int AS cnt FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND period_key = $2';
  const res = await pool.query(sql, [buyerScopeId, periodKey], { d1: true, useCache: false });
  const row = res?.rows?.[0];
  return Number(row?.cnt ?? row?.COUNT ?? 0) || 0;
}

async function isVendorCountedInPeriod(buyerScopeId, vendorId, periodKey) {
  if (!buyerScopeId || !vendorId || !periodKey) return false;
  if (!pool.hasStorage()) {
    return getInMemoryBucket(buyerScopeId, periodKey).has(String(vendorId));
  }

  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  const sql = isD1
    ? 'SELECT id FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = ? AND vendor_id = ? AND period_key = ? LIMIT 1'
    : 'SELECT id FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND vendor_id = $2 AND period_key = $3 LIMIT 1';
  const res = await pool.query(sql, [buyerScopeId, String(vendorId), periodKey], { d1: true, useCache: false });
  return Boolean(res?.rows && res.rows.length > 0);
}

/**
 * Resolves full buyer evaluation entitlement including live usage count for the active period.
 */
async function resolveBuyerEvaluationEntitlement(buyerContextOrAccount, now = new Date()) {
  const buyerAccount = buyerContextOrAccount?.buyerAccount || buyerContextOrAccount || null;
  const sub = resolveBuyerSubscriptionEntitlement(buyerAccount, now);
  const period = resolveEvaluationPeriod(buyerAccount, sub.activeSubscription, now);
  const buyerScopeId = resolveBuyerScopeId(buyerContextOrAccount) || 'unknown';
  const usedThisPeriod = await countUsageInPeriod(buyerScopeId, period.periodKey);

  return {
    buyerScopeId,
    ...buildQuotaSummary({
      effectiveMode: sub.effectiveMode,
      subscriptionActive: sub.subscriptionActive,
      monthlyLimit: sub.monthlyLimit,
      usedThisPeriod,
      period,
    }),
  };
}

/**
 * Atomically reserves a monthly evaluation slot for (buyerScopeId, vendorId, periodKey).
 * Deduplicates repeat requests for the same vendor in the same period.
 */
async function reserveBuyerEvaluationSlot({
  buyerScopeId,
  vendorId,
  entitlement,
  actionType = 'request_evaluation',
}) {
  const scopeId = String(buyerScopeId || '').trim().toLowerCase();
  const vId = String(vendorId || '').trim();
  const { periodKey, monthlyLimit, effectiveMode } = entitlement;

  if (!entitlement.subscriptionActive || monthlyLimit <= 0) {
    return {
      reserved: false,
      subscriptionRequired: true,
      errorPayload: BUYER_EVALUATION_ERRORS.SUBSCRIPTION_REQUIRED,
      quota: entitlement,
    };
  }

  // In-memory fallback
  if (!pool.hasStorage()) {
    const bucket = getInMemoryBucket(scopeId, periodKey);
    if (bucket.has(vId)) {
      return {
        reserved: true,
        alreadyCounted: true,
        reservedByThisCall: false,
        quota: buildQuotaSummary({
          ...entitlement,
          usedThisPeriod: bucket.size,
          period: entitlement,
        }),
      };
    }
    if (bucket.size >= monthlyLimit) {
      const quota = buildQuotaSummary({
        ...entitlement,
        usedThisPeriod: bucket.size,
        period: entitlement,
      });
      return {
        reserved: false,
        quotaExceeded: true,
        errorPayload: buildQuotaExceededError(quota),
        quota,
      };
    }
    bucket.set(vId, { id: crypto.randomUUID(), effectiveMode, actionType, createdAt: new Date().toISOString() });
    return {
      reserved: true,
      alreadyCounted: false,
      reservedByThisCall: true,
      quota: buildQuotaSummary({
        ...entitlement,
        usedThisPeriod: bucket.size,
        period: entitlement,
      }),
    };
  }

  const d1 = d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient();
  if (d1) {
    // 1. Check if already counted for this vendor in this period.
    const alreadyExists = await isVendorCountedInPeriod(scopeId, vId, periodKey);
    if (alreadyExists) {
      const used = await countUsageInPeriod(scopeId, periodKey);
      return {
        reserved: true,
        alreadyCounted: true,
        reservedByThisCall: false,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }

    // 2. Atomic conditional insert guarded by COUNT(*) < monthlyLimit.
    const entryId = crypto.randomUUID();
    const insertRes = await pool.query(
      `INSERT OR IGNORE INTO buyer_vendor_evaluation_usage
        (id, buyer_scope_id, vendor_id, period_key, effective_mode, action_type)
        SELECT ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = ? AND period_key = ?) < ?`,
      [entryId, scopeId, vId, periodKey, effectiveMode, actionType, scopeId, periodKey, monthlyLimit],
      { d1: true, useCache: false }
    );

    const changes = Number(insertRes?.rowCount ?? insertRes?.meta?.changes ?? 0);
    const used = await countUsageInPeriod(scopeId, periodKey);

    if (changes > 0) {
      return {
        reserved: true,
        alreadyCounted: false,
        reservedByThisCall: true,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }

    // Verify if another concurrent request for the SAME vendor inserted it, or if quota was full.
    const existsAfter = await isVendorCountedInPeriod(scopeId, vId, periodKey);
    if (existsAfter) {
      return {
        reserved: true,
        alreadyCounted: true,
        reservedByThisCall: false,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }

    const quota = buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement });
    return {
      reserved: false,
      quotaExceeded: true,
      errorPayload: buildQuotaExceededError(quota),
      quota,
    };
  }

  // PostgreSQL transactional lock + atomic check-and-insert
  const client = typeof pool.connect === 'function' ? await pool.connect() : null;
  if (!client) {
    logger.warn('PostgreSQL client unavailable; falling back to query-level quota reservation', { scopeId }, LOG_CATEGORY);
    const alreadyExists = await isVendorCountedInPeriod(scopeId, vId, periodKey);
    if (alreadyExists) {
      const used = await countUsageInPeriod(scopeId, periodKey);
      return {
        reserved: true,
        alreadyCounted: true,
        reservedByThisCall: false,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }
    const entryId = crypto.randomUUID();
    const res = await pool.query(
      `INSERT INTO buyer_vendor_evaluation_usage (id, buyer_scope_id, vendor_id, period_key, effective_mode, action_type)
       SELECT $1, $2, $3, $4, $5, $6
       WHERE (SELECT COUNT(*)::int FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $2 AND period_key = $4) < $7
       ON CONFLICT (buyer_scope_id, vendor_id, period_key) DO NOTHING`,
      [entryId, scopeId, vId, periodKey, effectiveMode, actionType, monthlyLimit]
    );
    const used = await countUsageInPeriod(scopeId, periodKey);
    if ((res?.rowCount || 0) > 0) {
      return {
        reserved: true,
        alreadyCounted: false,
        reservedByThisCall: true,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }
    const quota = buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement });
    return {
      reserved: false,
      quotaExceeded: true,
      errorPayload: buildQuotaExceededError(quota),
      quota,
    };
  }

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${scopeId}:${periodKey}`]);

    const existing = await client.query(
      'SELECT id FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND vendor_id = $2 AND period_key = $3 LIMIT 1',
      [scopeId, vId, periodKey]
    );
    if (existing?.rows?.length > 0) {
      const cntRes = await client.query(
        'SELECT COUNT(*)::int AS cnt FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND period_key = $2',
        [scopeId, periodKey]
      );
      await client.query('COMMIT');
      const used = Number(cntRes?.rows?.[0]?.cnt ?? 0);
      return {
        reserved: true,
        alreadyCounted: true,
        reservedByThisCall: false,
        quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: used, period: entitlement }),
      };
    }

    const cntRes = await client.query(
      'SELECT COUNT(*)::int AS cnt FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND period_key = $2',
      [scopeId, periodKey]
    );
    const currentCount = Number(cntRes?.rows?.[0]?.cnt ?? 0);
    if (currentCount >= monthlyLimit) {
      await client.query('ROLLBACK');
      const quota = buildQuotaSummary({ ...entitlement, usedThisPeriod: currentCount, period: entitlement });
      return {
        reserved: false,
        quotaExceeded: true,
        errorPayload: buildQuotaExceededError(quota),
        quota,
      };
    }

    const entryId = crypto.randomUUID();
    await client.query(
      `INSERT INTO buyer_vendor_evaluation_usage (id, buyer_scope_id, vendor_id, period_key, effective_mode, action_type)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (buyer_scope_id, vendor_id, period_key) DO NOTHING`,
      [entryId, scopeId, vId, periodKey, effectiveMode, actionType]
    );
    await client.query('COMMIT');

    return {
      reserved: true,
      alreadyCounted: false,
      reservedByThisCall: true,
      quota: buildQuotaSummary({ ...entitlement, usedThisPeriod: currentCount + 1, period: entitlement }),
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // ignore rollback error
    }
    throw err;
  } finally {
    client.release();
  }
}

/**
 * Releases a slot reserved by the current request when email delivery or evaluation persistence fails.
 */
async function releaseBuyerEvaluationSlot({ buyerScopeId, vendorId, periodKey, reservedByThisCall }) {
  if (!reservedByThisCall) return false;
  const scopeId = String(buyerScopeId || '').trim().toLowerCase();
  const vId = String(vendorId || '').trim();
  if (!scopeId || !vId || !periodKey) return false;

  if (!pool.hasStorage()) {
    return getInMemoryBucket(scopeId, periodKey).delete(vId);
  }

  const isD1 = Boolean(d1Bridge.getD1Binding() || d1Bridge.getD1HttpClient());
  const sql = isD1
    ? 'DELETE FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = ? AND vendor_id = ? AND period_key = ?'
    : 'DELETE FROM buyer_vendor_evaluation_usage WHERE buyer_scope_id = $1 AND vendor_id = $2 AND period_key = $3';
  await pool.query(sql, [scopeId, vId, periodKey], { d1: true, useCache: false });
  return true;
}

module.exports = {
  EVALUATION_MONTHLY_LIMITS,
  BUYER_EVALUATION_ERRORS,
  resolveBuyerSubscriptionEntitlement,
  resolveEvaluationPeriod,
  resolveBuyerScopeId,
  resolveBuyerEvaluationEntitlement,
  assertBuyerOwnsVendor,
  reserveBuyerEvaluationSlot,
  releaseBuyerEvaluationSlot,
  countUsageInPeriod,
  isVendorCountedInPeriod,
  resetInMemoryEvaluationUsage,
};
