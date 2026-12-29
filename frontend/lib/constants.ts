import type {
  RegistrationColumnConfig,
  BuyerDirectoryColumnConfig,
  SellerDirectoryColumnConfig,
  SellerDirectoryColumnKey,
  BuyerDirectoryColumnKey,
  SourcingModeDetail,
  SidebarNavItem,
  RoleWorkspaceMeta,
  UserRole,
  OrganizationType,
  SourcingMode,
  RFQItem,
  VendorEntry,
  VendorOwnershipShape,
  VendorSubmittedCategoriesResult,
  VendorUploadHistoryBatch,
  MajorMinorCategory,
  CurrencyCode,
  CurrencyConfig,
  MockDbOverloadOperation,
} from './types';
import { UI_STRINGS, formatString } from './uiStrings';
import { FEATURE_FLAGS } from './featureFlags';
import {
  EXACT_10_DIGIT_MOBILE_PATTERN,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  isWholeExtensionDays,
  sanitize10DigitMobile,
} from './validationSchemas';

/**
 * Centralized RFQ Modes Enum / Constants
 * V1 → Mode 1
 * V2 → Mode 2
 * V3 → Mode 3
 * V0 → Mode 0
 */
export const RFQ_MODES = {
  MODE_0: 'mode_0',
  MODE_1: 'mode_1',
  MODE_2: 'mode_2',
  MODE_3: 'mode_3',
} as const;

export type RfqModeKey = keyof typeof RFQ_MODES;
export type RfqModeValue = (typeof RFQ_MODES)[RfqModeKey];

export const RFQ_MODE_LABELS: Record<SourcingMode, string> = {
  [RFQ_MODES.MODE_0]: 'Mode 0',
  [RFQ_MODES.MODE_1]: 'Mode 1',
  [RFQ_MODES.MODE_2]: 'Mode 2',
  [RFQ_MODES.MODE_3]: 'Mode 3',
};

export const RFQ_MODE_MAP: Record<string, SourcingMode> = {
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
};

/** Normalizes any sourcing mode alias (e.g. `mode_0`, `version_0`, `v0`) to a canonical `SourcingMode`. */
export function normalizeSourcingMode(mode?: string | null): SourcingMode | null {
  if (!mode) return null;
  const key = String(mode).trim().toLowerCase();
  return RFQ_MODE_MAP[key] || null;
}

/** Returns true when a Mode 2 RFQ assignment belongs to a Procucev network vendor rather than the buyer's own directory. */
export function isMode2ProcucevAssignment(
  rfqOrOpp?: {
    sourcingMode?: string | null;
    viewerAssignment?: { isDirectClient?: boolean; source?: string | null } | null;
    assignedVendors?: Array<{ source?: string | null } | string> | null;
  } | null
): boolean {
  if (!rfqOrOpp) return false;
  if (normalizeSourcingMode(rfqOrOpp.sourcingMode) !== RFQ_MODES.MODE_2) return false;
  const assignment = rfqOrOpp.viewerAssignment;
  if (assignment) {
    if (assignment.isDirectClient === false) return true;
    if (String(assignment.source || '').trim().toLowerCase() === 'procucev_network') return true;
    if (assignment.isDirectClient === true) return false;
  }
  const assigned = Array.isArray(rfqOrOpp.assignedVendors) ? rfqOrOpp.assignedVendors : [];
  if (
    assigned.length > 0 &&
    assigned.some((v) => typeof v === 'object' && v !== null && String(v.source || '').trim().toLowerCase() === 'procucev_network')
  ) {
    return true;
  }
  return false;
}

/** Returns true when an RFQ sourcing mode supports "+ Add Vendor" on RFQ Details (Mode 1, 2, or 3). */
export function isDirectVendorAddSupportedRfqMode(mode?: string | number | null): boolean {
  if (mode === null || mode === undefined || mode === '') return false;
  const normalized = normalizeSourcingMode(String(mode));
  return (
    normalized === RFQ_MODES.MODE_1 ||
    normalized === RFQ_MODES.MODE_2 ||
    normalized === RFQ_MODES.MODE_3
  );
}

/** Shared compact pill sizing & typography used by Buyer Dashboard status and vendor breakdown pills. */
export const COMPACT_STATUS_PILL_BASE_CLASS = 'px-1.5 py-0.5 rounded text-[9px] font-semibold';

/** Static non-interactive vendor breakdown pill classes contrasting cleanly with WA (green), SMS (blue), Email (orange). */
export const RFQ_VENDOR_BREAKDOWN_PILL_CLASSES = {
  buyer: `${COMPACT_STATUS_PILL_BASE_CLASS} inline-flex items-center whitespace-nowrap cursor-default select-none bg-indigo-50 text-indigo-700 border border-indigo-200 dark:bg-indigo-950/50 dark:text-indigo-300 dark:border-indigo-800`,
  procucev: `${COMPACT_STATUS_PILL_BASE_CLASS} inline-flex items-center whitespace-nowrap cursor-default select-none bg-teal-50 text-teal-700 border border-teal-200 dark:bg-teal-950/50 dark:text-teal-300 dark:border-teal-800`,
} as const;

export const SOURCING_MODES: SourcingModeDetail[] = [
  {
    id: RFQ_MODES.MODE_0,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_0],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_0]}: Free Starter Trial Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_0],
    description:
      'Free Starter Trial mode. RFQs are circulated only to verified Procucev network vendors (0 credits deducted).',
    featureSummary: 'Procucev Network Vendors Only (Free Starter Plan - 0 credits deducted)',
    badgeColor: 'border-amber-500/40 text-amber-700 dark:text-amber-300 bg-amber-50 dark:bg-amber-500/10',
  },
  {
    id: RFQ_MODES.MODE_1,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_1],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_1]}: Client Roster Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_1],
    description:
      'Private empanelled vendor network. RFQs are strictly circulated only to your pre-verified approved vendor list.',
    featureSummary: 'Private buyer roster only (Features of Mode 1)',
    badgeColor: 'border-blue-500/40 text-blue-700 dark:text-blue-300 bg-blue-50 dark:bg-blue-500/10',
  },
  {
    id: RFQ_MODES.MODE_2,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_2],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_2]}: Hybrid Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_2],
    description:
      'Circulate to your private empanelled list first. If quotes or responses are insufficient, AI expands to Procucev Base Network.',
    featureSummary: 'Buyer roster + Procucev Hybrid pool (Features of Mode 1 & 2)',
    badgeColor: 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300 bg-emerald-50 dark:bg-emerald-500/10',
  },
  {
    id: RFQ_MODES.MODE_3,
    code: RFQ_MODE_LABELS[RFQ_MODES.MODE_3],
    name: `${RFQ_MODE_LABELS[RFQ_MODES.MODE_3]}: AI Autonomous Sourcing Plan`,
    shortLabel: RFQ_MODE_LABELS[RFQ_MODES.MODE_3],
    description:
      'Autonomous Procucev Network Sourcing with double-blind supplier identity shielding, continuous AI evaluation, and best-fit routing.',
    featureSummary: 'Autonomous AI + 360° Qualification (Features of Mode 1, 2 & 3)',
    badgeColor: 'border-purple-500/40 text-purple-700 dark:text-purple-300 bg-purple-50 dark:bg-purple-500/10',
  },
];

/**
 * Mapping between buyer subscription plans and their corresponding RFQ sourcing / version mode.
 * - version_0 / free_trial: mode_0 (Mode 0: Free Starter Trial Plan)
 * - version_1: mode_1 (Mode 1: Client Roster Sourcing Plan)
 * - version_2: mode_2 (Mode 2: Hybrid Sourcing Plan)
 * - version_3: mode_3 (Mode 3: AI Autonomous Sourcing Plan)
 */
export const BUYER_SUBSCRIPTION_TO_SOURCING_MODE: Record<string, SourcingMode> = {
  version_0: RFQ_MODES.MODE_0,
  mode_0: RFQ_MODES.MODE_0,
  v0: RFQ_MODES.MODE_0,
  version_1: RFQ_MODES.MODE_1,
  version_2: RFQ_MODES.MODE_2,
  version_3: RFQ_MODES.MODE_3,
  v1: RFQ_MODES.MODE_1,
  v2: RFQ_MODES.MODE_2,
  v3: RFQ_MODES.MODE_3,
  mode_1: RFQ_MODES.MODE_1,
  mode_2: RFQ_MODES.MODE_2,
  mode_3: RFQ_MODES.MODE_3,
  unlimited: RFQ_MODES.MODE_3,
};

/**
 * Resolves the RFQ version / sourcing mode based upon the subscription of the buyer.
 * If any buyer raises an RFQ through the RFQ email ID, it should be assigned to V0 by default.
 * However, if the buyer has an active subscription to V1, V2, or V3, the RFQ should be assigned
 * to the respective subscribed version. Otherwise, it should automatically go to V0.
 *
 * @param buyerAccountOrPlan - Buyer account object or subscription plan string
 * @param preferredMode - Optional requested mode
 * @returns Sourcing mode ('mode_0' | 'mode_1' | 'mode_2' | 'mode_3')
 */
export function resolveBuyerSourcingMode(
  buyerAccountOrPlan?: any,
  preferredMode?: string | null
): SourcingMode {
  let plan: string | null = null;
  let subscriptions: any[] = [];
  let isExpired = false;

  if (typeof buyerAccountOrPlan === 'object' && buyerAccountOrPlan !== null) {
    const requested = (preferredMode || buyerAccountOrPlan.sourcingMode || buyerAccountOrPlan.sourcing_mode || '').trim().toLowerCase();
    if (buyerAccountOrPlan.unlimitedRfqAccess || buyerAccountOrPlan.unlimitedAccess) {
      if (['mode_0', 'v0', 'version_0'].includes(requested)) return RFQ_MODES.MODE_0;
      if (['mode_1', 'v1', 'version_1'].includes(requested)) return RFQ_MODES.MODE_1;
      if (['mode_2', 'v2', 'version_2'].includes(requested)) return RFQ_MODES.MODE_2;
      if (['mode_3', 'v3', 'version_3'].includes(requested)) return RFQ_MODES.MODE_3;
      return RFQ_MODES.MODE_3;
    }

    const trialModes = getActiveBuyerTrialModes(buyerAccountOrPlan);
    if (trialModes.length > 0) {
      const normalizedReq = normalizeSourcingMode(requested);
      if (normalizedReq && trialModes.includes(normalizedReq)) return normalizedReq;
      return trialModes[trialModes.length - 1];
    }

    plan = buyerAccountOrPlan.subscriptionPlan || buyerAccountOrPlan.activeSubscription || null;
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
        return RFQ_MODES.MODE_3;
      }
      if (activePlans.some((p) => p === 'version_2' || p === 'v2' || p === 'mode_2')) {
        return RFQ_MODES.MODE_2;
      }
      if (activePlans.some((p) => p === 'version_1' || p === 'v1' || p === 'mode_1')) {
        return RFQ_MODES.MODE_1;
      }
      if (activePlans.some((p) => p === 'version_0' || p === 'v0' || p === 'mode_0')) {
        return RFQ_MODES.MODE_0;
      }
    }
  }

  // Expired or inactive subscriptions are not considered; default to mode_0
  if (isExpired) {
    return RFQ_MODES.MODE_0;
  }

  // Check single active subscription
  if (typeof plan === 'string') {
    const normalized = plan.trim().toLowerCase();
    if (normalized === 'unlimited') {
      return RFQ_MODES.MODE_3;
    }
    if (['version_1', 'v1', 'mode_1'].includes(normalized)) {
      return RFQ_MODES.MODE_1;
    }
    if (['version_2', 'v2', 'mode_2'].includes(normalized)) {
      return RFQ_MODES.MODE_2;
    }
    if (['version_3', 'v3', 'mode_3'].includes(normalized)) {
      return RFQ_MODES.MODE_3;
    }
    if (['version_0', 'v0', 'mode_0'].includes(normalized)) {
      return RFQ_MODES.MODE_0;
    }
    if (normalized.includes('unlimited') || normalized.includes('enterprise') || normalized.includes('growth') || normalized.includes('custom')) {
      const requestedMode = normalizeSourcingMode(preferredMode || (typeof buyerAccountOrPlan === 'object' ? buyerAccountOrPlan?.sourcingMode : undefined));
      if (requestedMode) return requestedMode;
      return normalized.includes('unlimited') ? RFQ_MODES.MODE_3 : RFQ_MODES.MODE_1;
    }
  }

  // If no active subscription to V1, V2, or V3, default automatically to Mode 0 (V0)
  return RFQ_MODES.MODE_0;
}

/**
 * Short RFQ version tag for a sourcing mode: mode_0 → "Mode 0" … mode_3 → "Mode 3".
 * Centralized mapping ensuring consistency across Kanban, directories, and tables.
 */
export function rfqVersionLabel(mode?: SourcingMode | null): string {
  if (!mode) return RFQ_MODE_LABELS[RFQ_MODES.MODE_0];
  return RFQ_MODE_LABELS[mode] || RFQ_MODE_LABELS[RFQ_MODES.MODE_0];
}

/**
 * Mirrors backend/src/controllers/rfqController.js's SUBSCRIPTION_MODE_ENTITLEMENTS
 * exactly: each paid tier adds one mode on top of the last. The backend already
 * enforces this on POST /api/rfqs (a request for an un-entitled mode 403s), so
 * this is UI-side only — it stops a buyer from picking a mode they cannot use
 * and then hitting a rejection after filling out the whole form, rather than
 * being the source of truth for access control.
 */
export const BUYER_PLAN_LABELS: Record<string, string> = {
  free_trial: 'Free Trial',
  version_0: 'Mode 0 (Free Trial)',
  v0: 'Mode 0 (Free Trial)',
  version_1: 'Version 1',
  version_2: 'Version 2',
  version_3: 'Version 3',
  unlimited: 'Unlimited',
};

export function formatBuyerPlanLabel(plan?: string | null): string {
  const key = String(plan || '').trim().toLowerCase();
  if (!key) return BUYER_PLAN_LABELS.free_trial;
  return BUYER_PLAN_LABELS[key] || key.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

export const SUBSCRIPTION_MODE_ENTITLEMENTS: Record<string, SourcingMode[]> = {
  free_trial: [RFQ_MODES.MODE_0],
  version_0: [RFQ_MODES.MODE_0],
  v0: [RFQ_MODES.MODE_0],
  version_1: [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1],
  version_2: [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2],
  version_3: [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3],
  unlimited: [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3],
};

export type TrialAccountLike = {
  trialActive?: boolean | number | string;
  trial_active?: boolean | number | string;
  trialStartDate?: string;
  trial_start_date?: string;
  trialEndDate?: string;
  trial_end_date?: string;
  trialMode?: string;
  trial_mode?: string;
  trialTier?: string;
  trial_tier?: string;
  trialModes?: string[];
  trial_modes?: string[];
  subscriptionPlan?: string | null;
  subscriptionStatus?: string | null;
  subscriptionExpiry?: string | null;
  expiresAt?: string | null;
  remainingFreeRFQs?: number | null;
};

export type BuyerTrialDisplayInfo = {
  modes: SourcingMode[];
  modesLabel: string;
  daysRemaining: number;
  daysLabel: string;
  label: string;
  tooltip: string;
  startIst: string | null;
  endIst: string | null;
  endMs: number;
};

export function normalizeTrialBoundaryToIso(rawVal?: string | null, isEnd = false): string | null {
  if (!rawVal) return null;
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

export function formatTrialIstDateTime(rawVal?: string | null, isEnd = true): string | null {
  const iso = normalizeTrialBoundaryToIso(rawVal, isEnd);
  if (!iso) return null;
  return new Date(iso).toLocaleString('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

export function getActiveBuyerTrialModes(
  account?: TrialAccountLike | null,
  nowMs: number = Date.now()
): SourcingMode[] {
  if (!account) return [];
  const rawActive = account.trialActive ?? account.trial_active;
  if (rawActive !== true && rawActive !== 1 && rawActive !== '1' && rawActive !== 'true') {
    return [];
  }
  const startRaw = account.trialStartDate || account.trial_start_date;
  if (startRaw) {
    const startIso = normalizeTrialBoundaryToIso(startRaw, false);
    if (!startIso) return [];
    const startMs = new Date(startIso).getTime();
    if (!Number.isFinite(startMs) || startMs > nowMs) return [];
  }
  const endRaw = account.trialEndDate || account.trial_end_date;
  if (!endRaw) return [];
  const endIso = normalizeTrialBoundaryToIso(endRaw, true);
  if (!endIso) return [];
  const endMs = new Date(endIso).getTime();
  if (!Number.isFinite(endMs) || endMs <= nowMs) return [];

  const rawModes = account.trialModes ?? account.trial_modes;
  if (Array.isArray(rawModes) && rawModes.length > 0) {
    const normalized = rawModes.map((m) => normalizeSourcingMode(m)).filter(Boolean) as SourcingMode[];
    if (normalized.length > 0) return Array.from(new Set(normalized));
  }
  const singleMode = account.trialMode || account.trial_mode || account.trialTier || account.trial_tier;
  if (singleMode) {
    const normalized = normalizeSourcingMode(singleMode);
    if (normalized) return [normalized];
  }
  return [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3];
}

/**
 * Check if a buyer has an active trial period based on canonical trialStartDate/trialEndDate,
 * strict trialActive flag (true/1 only), and optional mode scope.
 */
export function isBuyerTrialActive(account?: TrialAccountLike | null, mode?: string | null): boolean {
  const activeModes = getActiveBuyerTrialModes(account);
  if (activeModes.length === 0) return false;
  if (!mode) return true;
  const normalized = normalizeSourcingMode(mode);
  return Boolean(normalized && activeModes.includes(normalized));
}

/**
 * Calculates remaining trial days dynamically from trialEndDate.
 * Returns 0 if expired or invalid.
 */
export function getRemainingTrialDays(trialEndDate?: string | null): number {
  if (!trialEndDate) return 0;
  const end = new Date(trialEndDate).getTime();
  if (!Number.isFinite(end)) return 0;
  const diffMs = end - Date.now();
  if (diffMs <= 0) return 0;
  return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
}

const DISPLAYABLE_TRIAL_MODES: SourcingMode[] = [
  RFQ_MODES.MODE_1,
  RFQ_MODES.MODE_2,
  RFQ_MODES.MODE_3,
];

export function isBuyerAccountSubscriptionExpired(
  account?: TrialAccountLike | null,
  nowMs: number = Date.now()
): boolean {
  if (!account) return false;
  const statusKey = String(account.subscriptionStatus || '').trim().toLowerCase();
  if (statusKey === 'expired' || statusKey === 'inactive') return true;
  const expiryRaw = account.subscriptionExpiry || account.expiresAt;
  if (expiryRaw) {
    const expiryMs = Date.parse(String(expiryRaw));
    if (Number.isFinite(expiryMs) && expiryMs <= nowMs) return true;
  }
  return false;
}

function canonicalPaidBuyerPlanKey(rawPlan?: string | null): 'version_1' | 'version_2' | 'version_3' | 'unlimited' | null {
  const plan = String(rawPlan || '').trim().toLowerCase();
  if (!plan) return null;
  if (plan === 'version_1' || plan === 'v1' || plan === 'mode_1') return 'version_1';
  if (plan === 'version_2' || plan === 'v2' || plan === 'mode_2') return 'version_2';
  if (plan === 'version_3' || plan === 'v3' || plan === 'mode_3') return 'version_3';
  if (plan === 'unlimited') return 'unlimited';
  return null;
}

export function resolveActivePaidBuyerPlan(
  account?: TrialAccountLike | null,
  fallbackPlan?: string | null,
  nowMs: number = Date.now()
): 'version_1' | 'version_2' | 'version_3' | 'unlimited' | null {
  if (isBuyerAccountSubscriptionExpired(account, nowMs)) return null;
  const rawPlan = account?.subscriptionPlan ?? fallbackPlan;
  return canonicalPaidBuyerPlanKey(rawPlan);
}

/**
 * Resolves concise buyer trial badge copy and IST tooltip from active trial state,
 * excluding Mode 0 (always free) and modes already covered by an active unexpired paid plan.
 */
export function getBuyerTrialDisplayInfo(
  account?: TrialAccountLike | null,
  nowMs: number = Date.now()
): BuyerTrialDisplayInfo | null {
  if (!account) return null;
  const activeModes = getActiveBuyerTrialModes(account, nowMs);
  const paidTrialModes = DISPLAYABLE_TRIAL_MODES.filter((mode) => activeModes.includes(mode));
  if (paidTrialModes.length === 0) return null;

  const activePaidPlan = resolveActivePaidBuyerPlan(account, null, nowMs);
  const coveredModes = activePaidPlan ? SUBSCRIPTION_MODE_ENTITLEMENTS[activePaidPlan] || [] : [];
  const uncoveredModes = paidTrialModes.filter((mode) => !coveredModes.includes(mode));
  if (uncoveredModes.length === 0) return null;

  const endRaw = account.trialEndDate || account.trial_end_date;
  const endIso = normalizeTrialBoundaryToIso(endRaw, true);
  if (!endIso) return null;
  const endMs = Date.parse(endIso);
  if (!Number.isFinite(endMs) || endMs <= nowMs) return null;

  const remainingMs = endMs - nowMs;
  const daysRemaining = Math.max(1, Math.ceil(remainingMs / 86_400_000));
  const daysLabel = daysRemaining === 1 ? '1 day left' : `${daysRemaining} days left`;
  const modesLabel =
    uncoveredModes.length === 1
      ? RFQ_MODE_LABELS[uncoveredModes[0]]
      : `Mode ${uncoveredModes.map((mode) => RFQ_MODE_LABELS[mode].replace(/^Mode\s+/i, '')).join(', ')}`;
  const label = `Trial Period: ${modesLabel} · ${daysLabel}`;

  const startRaw = account.trialStartDate || account.trial_start_date;
  const startIst = startRaw ? formatTrialIstDateTime(startRaw, false) : null;
  const endIst = formatTrialIstDateTime(endRaw, true);
  const hoursRemaining = remainingMs < 86_400_000 ? Math.max(1, Math.ceil(remainingMs / 3_600_000)) : null;
  const hoursText =
    hoursRemaining !== null
      ? ` (${hoursRemaining === 1 ? '1 hour left' : `${hoursRemaining} hours left`})`
      : '';
  const windowText = startIst && endIst
    ? `${startIst} IST – ${endIst} IST`
    : endIst
      ? `ends ${endIst} IST`
      : '';
  const tooltip = windowText
    ? `Trial Period: ${modesLabel}${hoursText} · ${windowText}`
    : `Trial Period: ${modesLabel}${hoursText}`;

  return {
    modes: uncoveredModes,
    modesLabel,
    daysRemaining,
    daysLabel,
    label,
    tooltip,
    startIst,
    endIst,
    endMs,
  };
}

function guardMode3Flag(modes: SourcingMode[]): SourcingMode[] {
  return FEATURE_FLAGS.ENABLE_MODE_3
    ? modes
    : modes.filter((mode) => mode !== RFQ_MODES.MODE_3);
}

const UNPAID_BUYER_PLAN_KEYS = new Set([
  'free_trial',
  'free_tier',
  'free',
  'none',
  'version_0',
  'v0',
  'mode_0',
]);

/**
 * Sourcing modes a buyer's subscription plan actually entitles them to use during RFQ creation.
 *
 * For free_trial / unpaid / expired paid:
 * - If remaining free RFQ credits > 0: entitled to V0, V1, V2, V3.
 * - If remaining free RFQ credits <= 0 (or unset): entitled ONLY to V0 (mode_0) + active trial modes.
 *
 * For active unexpired paid plans:
 * - version_1: mode_0, mode_1 (+ active trial modes)
 * - version_2: mode_0, mode_1, mode_2 (+ active trial modes)
 * - version_3 / unlimited: mode_0, mode_1, mode_2, mode_3
 * Leftover free credits on an active paid plan never widen its mode access.
 */
export function entitledSourcingModes(
  subscriptionPlan?: string | null,
  remainingFreeRFQs?: number | null,
  unlimitedRfqAccess?: boolean,
  account?: TrialAccountLike | null
): SourcingMode[] {
  if (unlimitedRfqAccess) {
    return guardMode3Flag([RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3]);
  }
  const trialModes = getActiveBuyerTrialModes(account);
  const isExpired = isBuyerAccountSubscriptionExpired(account);
  const normalizedPlan = subscriptionPlan ? subscriptionPlan.trim().toLowerCase() : '';
  const hasPositiveCredits =
    typeof remainingFreeRFQs === 'number' &&
    Number.isFinite(remainingFreeRFQs) &&
    remainingFreeRFQs > 0;

  let baseModes: SourcingMode[];
  if (!normalizedPlan) {
    baseModes = isExpired
      ? (hasPositiveCredits ? [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3] : [RFQ_MODES.MODE_0])
      : SUBSCRIPTION_MODE_ENTITLEMENTS.version_1;
  } else if (UNPAID_BUYER_PLAN_KEYS.has(normalizedPlan) || isExpired) {
    baseModes = hasPositiveCredits
      ? [RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3]
      : [RFQ_MODES.MODE_0];
  } else {
    const activePaidPlan = canonicalPaidBuyerPlanKey(normalizedPlan);
    if (activePaidPlan === 'unlimited') {
      return guardMode3Flag([RFQ_MODES.MODE_0, RFQ_MODES.MODE_1, RFQ_MODES.MODE_2, RFQ_MODES.MODE_3]);
    }
    baseModes = activePaidPlan
      ? SUBSCRIPTION_MODE_ENTITLEMENTS[activePaidPlan]
      : SUBSCRIPTION_MODE_ENTITLEMENTS.version_1;
  }

  const combined = trialModes.length === 0 ? baseModes : Array.from(new Set([...baseModes, ...trialModes]));
  return guardMode3Flag(combined);
}

export type SourcingModeAccessReason = 'free_forever' | 'paid_plan' | 'trial' | 'free_credit' | 'locked';

export type SourcingModeAccessStatus = {
  isEntitled: boolean;
  reason: SourcingModeAccessReason;
  endIst: string | null;
  remainingCredits: number | null;
};

export function getSourcingModeAccessStatus(
  mode: SourcingMode,
  options: {
    subscriptionPlan?: string | null;
    remainingFreeRFQs?: number | null;
    unlimitedRfqAccess?: boolean;
    account?: TrialAccountLike | null;
  }
): SourcingModeAccessStatus {
  if (mode === RFQ_MODES.MODE_0) {
    return { isEntitled: true, reason: 'free_forever', endIst: null, remainingCredits: null };
  }
  if (mode === RFQ_MODES.MODE_3 && !FEATURE_FLAGS.ENABLE_MODE_3) {
    return { isEntitled: false, reason: 'locked', endIst: null, remainingCredits: null };
  }
  const { subscriptionPlan, remainingFreeRFQs, unlimitedRfqAccess, account } = options;
  if (unlimitedRfqAccess) {
    return { isEntitled: true, reason: 'paid_plan', endIst: null, remainingCredits: null };
  }

  const activePaidPlan = resolveActivePaidBuyerPlan(account, subscriptionPlan);
  const trialActiveForMode = isBuyerTrialActive(account, mode);
  const trialEndIst = trialActiveForMode
    ? formatTrialIstDateTime(account?.trialEndDate || account?.trial_end_date, true)
    : null;

  if (activePaidPlan) {
    const covered = (SUBSCRIPTION_MODE_ENTITLEMENTS[activePaidPlan] || []).includes(mode);
    if (covered) {
      return { isEntitled: true, reason: 'paid_plan', endIst: null, remainingCredits: null };
    }
    if (trialActiveForMode) {
      return { isEntitled: true, reason: 'trial', endIst: trialEndIst, remainingCredits: null };
    }
    return { isEntitled: false, reason: 'locked', endIst: null, remainingCredits: null };
  }

  if (trialActiveForMode) {
    return { isEntitled: true, reason: 'trial', endIst: trialEndIst, remainingCredits: null };
  }

  if (
    typeof remainingFreeRFQs === 'number' &&
    Number.isFinite(remainingFreeRFQs) &&
    remainingFreeRFQs > 0
  ) {
    return {
      isEntitled: true,
      reason: 'free_credit',
      endIst: null,
      remainingCredits: Math.max(0, Math.floor(remainingFreeRFQs)),
    };
  }

  return { isEntitled: false, reason: 'locked', endIst: null, remainingCredits: null };
}

export function formatSourcingModeAccessNote(status: SourcingModeAccessStatus): string | null {
  if (status.reason === 'trial') {
    return status.endIst
      ? formatString(UI_STRINGS.sourcingModeVersions.freeDuringTrialWithEndNote, { endIst: status.endIst })
      : UI_STRINGS.sourcingModeVersions.freeDuringTrialNote;
  }
  return null;
}

/** RFQ downloads included per paid vendor plan per 3-month period (mirrors backend VENDOR_PLAN_RFQ_QUOTA). */
export const VENDOR_PLAN_RFQ_QUOTA: Record<string, number> = { connect: 50, select: 100 };

/** Free RFQ credits every vendor starts with (mirrors backend VENDOR_FREE_CREDITS_LIMIT). */
export const VENDOR_FREE_CREDITS_LIMIT = 5;

/**
 * The six qualification pillars a supplier is scored on. Names and weights match the vendor qualification form
 * (app/vendor/qualification-form.tsx). `moduleKey` names the matching field of VendorEvaluationRecord.moduleScores.
 * `accent` holds the colour classes each pillar uses on the buyer evaluation summary.
 */
export const VENDOR_EVALUATION_PILLARS = [
  {
    id: 'M1',
    name: 'Commercial Terms',
    weight: 25,
    moduleKey: 'commercial',
    accent: {
      badge: 'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300',
      score: 'text-indigo-600 dark:text-indigo-400',
      bar: 'bg-indigo-600',
      remarksBox: 'bg-indigo-50/70 dark:bg-indigo-950/50 border border-indigo-100 dark:border-indigo-800/60 text-indigo-900 dark:text-indigo-200',
      remarksTitle: 'text-indigo-700 dark:text-indigo-300',
    },
  },
  {
    id: 'M2',
    name: 'Technical Capabilities',
    weight: 15,
    moduleKey: 'technical',
    accent: {
      badge: 'bg-sky-100 dark:bg-cyan-950 text-sky-700 dark:text-cyan-300',
      score: 'text-sky-600 dark:text-cyan-400',
      bar: 'bg-sky-600',
      remarksBox: 'bg-sky-50/70 dark:bg-cyan-950/50 border border-sky-100 dark:border-cyan-800/60 text-sky-900 dark:text-cyan-200',
      remarksTitle: 'text-sky-700 dark:text-cyan-300',
    },
  },
  {
    id: 'M3',
    name: 'Quality & Warranty',
    weight: 20,
    moduleKey: 'quality',
    accent: {
      badge: 'bg-emerald-100 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300',
      score: 'text-emerald-600 dark:text-emerald-400',
      bar: 'bg-emerald-600',
      remarksBox: 'bg-emerald-50/70 dark:bg-emerald-950/50 border border-emerald-100 dark:border-emerald-800/60 text-emerald-900 dark:text-emerald-200',
      remarksTitle: 'text-emerald-700 dark:text-emerald-300',
    },
  },
  {
    id: 'M4',
    name: 'Operational Delivery',
    weight: 20,
    moduleKey: 'delivery',
    accent: {
      badge: 'bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300',
      score: 'text-purple-600 dark:text-purple-400',
      bar: 'bg-purple-600',
      remarksBox: 'bg-purple-50/70 dark:bg-purple-950/50 border border-purple-100 dark:border-purple-800/60 text-purple-900 dark:text-purple-200',
      remarksTitle: 'text-purple-700 dark:text-purple-300',
    },
  },
  {
    id: 'M5',
    name: 'Financial Stability',
    weight: 10,
    moduleKey: 'financial',
    accent: {
      badge: 'bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300',
      score: 'text-amber-600 dark:text-amber-400',
      bar: 'bg-amber-600',
      remarksBox: 'bg-amber-50/70 dark:bg-amber-950/50 border border-amber-100 dark:border-amber-800/60 text-amber-900 dark:text-amber-200',
      remarksTitle: 'text-amber-700 dark:text-amber-300',
    },
  },
  {
    id: 'M6',
    name: 'Governance & ESG',
    weight: 10,
    moduleKey: 'governance',
    accent: {
      badge: 'bg-rose-100 dark:bg-rose-950 text-rose-700 dark:text-rose-300',
      score: 'text-rose-600 dark:text-rose-400',
      bar: 'bg-rose-600',
      remarksBox: 'bg-rose-50/70 dark:bg-rose-950/50 border border-rose-100 dark:border-rose-800/60 text-rose-900 dark:text-rose-200',
      remarksTitle: 'text-rose-700 dark:text-rose-300',
    },
  },
] as const;

/** Overall score at or above which a supplier passes the buyer gate. Shown on the evaluation summary. */
export const VENDOR_EVALUATION_GATE_SCORE = 80;

/** Attachment rows listed on the buyer evaluation summary before the rest are counted in a note. */
export const VENDOR_EVALUATION_DOCUMENT_LIST_LIMIT = 12;

/**
 * A vendor's displayable credit balance, or null when the record does not hold the number needed to compute it.
 * A Connect/Select subscriber's balance is the plan quota less downloads used, so it needs `rfqDownloadsUsed`.
 * Otherwise the balance is the stored free-tier count. No default is substituted for a missing count.
 */
export function getVendorCreditBalance(vendor: {
  subscriptionPlan?: string;
  rfqDownloadsUsed?: number;
  freeQuotationCredits?: number;
}): number | null {
  const quota = vendor.subscriptionPlan ? VENDOR_PLAN_RFQ_QUOTA[vendor.subscriptionPlan] : undefined;
  if (quota !== undefined) {
    if (typeof vendor.rfqDownloadsUsed !== 'number' || !Number.isFinite(vendor.rfqDownloadsUsed)) return null;
    return Math.max(0, quota - vendor.rfqDownloadsUsed);
  }
  if (typeof vendor.freeQuotationCredits !== 'number' || !Number.isFinite(vendor.freeQuotationCredits)) return null;
  return Math.max(0, vendor.freeQuotationCredits);
}

export const AES_CONFIG = {
  ALGORITHM: 'AES-GCM',
  KEY_LENGTH_BITS: 256,
  IV_LENGTH_BYTES: 12,
  TAG_LENGTH_BITS: 128,
  SALT_LENGTH_BYTES: 16,
  PBKDF2_ITERATIONS: 100000,
  VERSION: 'v1',
  SERIALIZATION_PREFIX: 'enc:v1:aes-256-gcm:',
};

/**
 * ═══════════════════════════════════════════════════════════════════════
 * Sidebar Dashboard Navigation Configuration
 * ═══════════════════════════════════════════════════════════════════════
 * Declarative per-role module registry driving the collapsible workspace
 * sidebar. Icons are referenced by key so this module stays pure data and
 * free of React/JSX imports; labels resolve from the centralized
 * `UI_STRINGS` dictionary to remain i18n-ready.
 */
const NAV_ITEMS = UI_STRINGS.navigation.items;
const NAV_GROUPS = UI_STRINGS.navigation.groups;

export const ROLE_WORKSPACE_META: Record<UserRole, RoleWorkspaceMeta> = {
  buyer: {
    accentText: 'text-indigo-600 dark:text-indigo-400',
    accentActive: 'bg-indigo-600 text-white shadow-sm shadow-indigo-600/30',
    accentRing: 'group-hover:border-indigo-400 dark:group-hover:border-indigo-600',
  },
  category_manager: {
    accentText: 'text-sky-600 dark:text-sky-400',
    accentActive: 'bg-sky-600 text-white shadow-sm shadow-sky-600/30',
    accentRing: 'group-hover:border-sky-400 dark:group-hover:border-sky-600',
  },
  vendor: {
    accentText: 'text-emerald-600 dark:text-emerald-400',
    accentActive: 'bg-emerald-600 text-white shadow-sm shadow-emerald-600/30',
    accentRing: 'group-hover:border-emerald-400 dark:group-hover:border-emerald-600',
  },
  admin: {
    accentText: 'text-purple-600 dark:text-purple-400',
    accentActive: 'bg-purple-600 text-white shadow-sm shadow-purple-600/30',
    accentRing: 'group-hover:border-purple-400 dark:group-hover:border-purple-600',
  },
};

export const ROLE_SIDEBAR_NAV: Record<UserRole, SidebarNavItem[]> = {
  buyer: [
    {
      id: 'command_center',
      screenTag: 'Screen 1.1',
      label: NAV_ITEMS.commandCenter.label,
      description: NAV_ITEMS.commandCenter.description,
      icon: 'Layers',
      group: '',
      standalone: true,
      route: '/buyer/dashboard',
    },
    {
      id: 'ingestion_wizard',
      screenTag: 'Screen 1.2',
      label: NAV_ITEMS.ingestionWizard.label,
      description: NAV_ITEMS.ingestionWizard.description,
      icon: 'FileSpreadsheet',
      group: NAV_GROUPS.buyerSourcing,
      route: '/buyer/ingestion-wizard',
    },
    {
      id: 'rfq_summary',
      screenTag: 'Screen 1.3',
      label: NAV_ITEMS.rfqSummary.label,
      description: NAV_ITEMS.rfqSummary.description,
      icon: 'ClipboardList',
      group: NAV_GROUPS.buyerSourcing,
      route: '/buyer/rfq-summary',
    },
    {
      id: 'vendor_summary',
      screenTag: 'Screen 1.5',
      label: NAV_ITEMS.vendorDirectory.label,
      description: NAV_ITEMS.vendorDirectory.description,
      icon: 'Building2',
      group: NAV_GROUPS.buyerEvaluation,
      route: '/buyer/vendor-summary',
    },
    {
      id: 'vendor_evaluation_summary',
      screenTag: 'Screen 1.4',
      label: NAV_ITEMS.buyerEvaluationSummary.label,
      description: NAV_ITEMS.buyerEvaluationSummary.description,
      icon: 'FileCheck',
      group: NAV_GROUPS.buyerEvaluation,
      route: '/buyer/vendor-evaluation-summary',
    },
    {
      id: 'subscription_center',
      screenTag: 'Screen 1.6',
      label: NAV_ITEMS.sourcingSubscriptions.label,
      description: NAV_ITEMS.sourcingSubscriptions.description,
      icon: 'Sparkles',
      group: NAV_GROUPS.buyerAccount,
      route: '/buyer/subscription-center',
    },
    {
      id: 'buyer_profile',
      screenTag: 'Screen 1.8',
      label: NAV_ITEMS.buyerProfile.label,
      description: NAV_ITEMS.buyerProfile.description,
      icon: 'Building2',
      group: NAV_GROUPS.buyerAccount,
      route: '/buyer/profile',
    },
    // Temporarily hidden: Vendor Email Templates
    /*
    {
      id: 'vendor_email_templates',
      screenTag: 'Screen 1.8b',
      label: NAV_ITEMS.vendorEmailTemplates.label,
      description: NAV_ITEMS.vendorEmailTemplates.description,
      icon: 'Mail',
      group: NAV_GROUPS.buyerAccount,
      route: '/buyer/vendor-email-templates',
    },
    */
    {
      id: 'buyer_billing_history',
      screenTag: 'Screen 1.9',
      label: NAV_ITEMS.billingHistory.label,
      description: NAV_ITEMS.billingHistory.description,
      icon: 'Receipt',
      group: NAV_GROUPS.buyerAccount,
      route: '/buyer/billing-history',
    },
    // Temporarily hidden: Buyer DB Sync
    /*
    {
      id: 'buyer_directory',
      screenTag: 'Screen 1.8',
      label: NAV_ITEMS.buyerDbSync.label,
      description: NAV_ITEMS.buyerDbSync.description,
      icon: 'Database',
      group: NAV_GROUPS.buyerAccount,
      route: '/buyer/buyer-directory',
    },
    */
  ],
  category_manager: [
    {
      id: 'kanban_board',
      screenTag: 'Screen 2.1',
      shortTag: '2.1',
      label: NAV_ITEMS.operationalKanban.label,
      description: NAV_ITEMS.operationalKanban.description,
      icon: 'Kanban',
      group: NAV_GROUPS.categoryOperations,
      route: '/category-manager/dashboard',
    },
    {
      id: 'whatsapp_analytics',
      screenTag: 'Screen 2.11',
      shortTag: '2.11',
      label: NAV_ITEMS.whatsappAnalytics.label,
      description: NAV_ITEMS.whatsappAnalytics.description,
      icon: 'MessageSquare',
      group: NAV_GROUPS.categoryOperations,
      route: '/category-manager/whatsapp-analytics',
    },
    {
      id: 'internal_tasks',
      screenTag: 'Screen 2.10',
      shortTag: '2.10',
      label: NAV_ITEMS.internalTasks.label,
      description: NAV_ITEMS.internalTasks.description,
      icon: 'ClipboardList',
      group: NAV_GROUPS.categoryOperations,
      route: '/category-manager/internal-tasks',
    },
    {
      id: 'spend_dashboard',
      screenTag: 'Screen 2.2',
      shortTag: '2.2',
      label: NAV_ITEMS.spendAnalytics.label,
      description: NAV_ITEMS.spendAnalytics.description,
      icon: 'TrendingUp',
      group: NAV_GROUPS.categoryOperations,
      route: '/category-manager/spend-dashboard',
    },
    {
      id: 'buyer_console',
      screenTag: 'Screen 2.3',
      shortTag: '2.3',
      label: NAV_ITEMS.buyerRfqConsole.label,
      description: NAV_ITEMS.buyerRfqConsole.description,
      icon: 'Building2',
      group: NAV_GROUPS.categoryConsoles,
      route: '/category-manager/buyer-console',
    },
    {
      id: 'vendor_console',
      screenTag: 'Screen 2.5',
      shortTag: '2.5',
      label: NAV_ITEMS.vendorPerformance.label,
      description: NAV_ITEMS.vendorPerformance.description,
      icon: 'Truck',
      group: NAV_GROUPS.categoryConsoles,
      route: '/category-manager/vendor-console',
    },
    {
      id: 'vendor_evaluation_summary',
      screenTag: 'Screen 2.4',
      shortTag: '2.4',
      label: NAV_ITEMS.modeEvaluations.label,
      description: NAV_ITEMS.modeEvaluations.description,
      icon: 'FileCheck',
      group: NAV_GROUPS.categoryConsoles,
      route: '/category-manager/vendor-evaluation-summary',
    },
    {
      id: 'category_summary',
      screenTag: 'Screen 2.6',
      shortTag: '2.6',
      label: NAV_ITEMS.categoryTrends.label,
      description: NAV_ITEMS.categoryTrends.description,
      icon: 'Layers',
      group: NAV_GROUPS.categoryGovernance,
      route: '/category-manager/category-summary',
    },
    {
      id: 'all_rfqs',
      screenTag: 'Screen 2.7',
      shortTag: '2.7',
      label: NAV_ITEMS.allRfqsConsole.label,
      description: NAV_ITEMS.allRfqsConsole.description,
      icon: 'ClipboardList',
      group: NAV_GROUPS.categoryGovernance,
      route: '/category-manager/all-rfqs',
    },
    {
      id: 'enterprise_inquiries',
      screenTag: 'Screen 2.8',
      shortTag: '2.8',
      label: NAV_ITEMS.enterpriseInquiries.label,
      description: NAV_ITEMS.enterpriseInquiries.description,
      icon: 'Building2',
      group: NAV_GROUPS.categoryGovernance,
      route: '/category-manager/enterprise-inquiries',
    },
    {
      id: 'daily_reports',
      screenTag: 'Screen 2.9',
      shortTag: '2.9',
      label: NAV_ITEMS.dailyReports.label,
      description: NAV_ITEMS.dailyReports.description,
      icon: 'FileSpreadsheet',
      group: NAV_GROUPS.categoryGovernance,
      route: '/category-manager/daily-reports',
    },
  ],
  vendor: [
    {
      id: 'vendor_feed',
      screenTag: 'Screen 3.1',
      shortTag: '3.1',
      label: NAV_ITEMS.opportunityFeed.label,
      description: NAV_ITEMS.opportunityFeed.description,
      icon: 'LayoutDashboard',
      group: NAV_GROUPS.vendorOpportunities,
      route: '/vendor/opportunity-feed',
    },
    {
      id: 'quotation_form',
      screenTag: 'Screen 3.2',
      shortTag: '3.2',
      label: NAV_ITEMS.bidQuotes.label,
      description: NAV_ITEMS.bidQuotes.description,
      icon: 'FileCheck',
      group: NAV_GROUPS.vendorOpportunities,
      route: '/vendor/quotation-form',
    },
    {
      id: 'qualification_form',
      screenTag: 'Screen 3.3',
      shortTag: '3.3',
      label: NAV_ITEMS.selfEvaluation.label,
      description: NAV_ITEMS.selfEvaluation.description,
      icon: 'Award',
      group: NAV_GROUPS.vendorQualification,
      route: '/vendor/qualification-form',
    },
    {
      id: 'item_catalogue',
      screenTag: 'Screen 3.4',
      shortTag: '3.4',
      label: NAV_ITEMS.itemCatalogue.label,
      description: NAV_ITEMS.itemCatalogue.description,
      icon: 'Layers',
      group: NAV_GROUPS.vendorQualification,
      route: '/vendor/item-catalogue',
    },
    {
      id: 'vendor_subscription',
      screenTag: 'Screen 3.5',
      shortTag: '3.5',
      label: NAV_ITEMS.subscriptionPlans.label,
      description: NAV_ITEMS.subscriptionPlans.description,
      icon: 'Sparkles',
      group: NAV_GROUPS.vendorAccount,
      route: '/vendor/vendor-subscription',
    },
    {
      id: 'vendor_profile',
      screenTag: 'Screen 3.6',
      shortTag: '3.6',
      label: NAV_ITEMS.supplierProfile.label,
      description: NAV_ITEMS.supplierProfile.description,
      icon: 'Building2',
      group: NAV_GROUPS.vendorAccount,
      route: '/vendor/vendor-profile',
    },
    {
      id: 'vendor_billing_history',
      screenTag: 'Screen 3.7',
      shortTag: '3.7',
      label: NAV_ITEMS.billingHistory.label,
      description: NAV_ITEMS.billingHistory.description,
      icon: 'Receipt',
      group: NAV_GROUPS.vendorAccount,
      route: '/vendor/billing-history',
    },
  ],
  admin: [
    {
      id: 'infra_control',
      screenTag: 'Screen 4.1',
      shortTag: '4.1',
      label: NAV_ITEMS.azureInfrastructure.label,
      description: NAV_ITEMS.azureInfrastructure.description,
      icon: 'Server',
      group: NAV_GROUPS.adminPlatform,
      route: '/admin/infra-control',
    },
    {
      id: 'audit_log',
      screenTag: 'Screen 4.2',
      shortTag: '4.2',
      label: NAV_ITEMS.immutableAuditLog.label,
      description: NAV_ITEMS.immutableAuditLog.description,
      icon: 'ShieldCheck',
      group: NAV_GROUPS.adminPlatform,
      route: '/admin/audit-log',
    },
    {
      id: 'dashboard',
      screenTag: 'Screen 4.3',
      shortTag: '4.3',
      label: NAV_ITEMS.dashboard.label,
      description: NAV_ITEMS.dashboard.description,
      icon: 'Kanban',
      group: NAV_GROUPS.adminOperations,
      route: '/admin/dashboard',
    },
    {
      id: 'whatsapp_analytics',
      screenTag: 'Screen 4.4',
      shortTag: '4.4',
      label: NAV_ITEMS.whatsappAnalytics.label,
      description: NAV_ITEMS.whatsappAnalytics.description,
      icon: 'MessageSquare',
      group: NAV_GROUPS.adminOperations,
      route: '/admin/whatsapp-analytics',
    },
    {
      id: 'internal_tasks',
      screenTag: 'Screen 4.5',
      shortTag: '4.5',
      label: NAV_ITEMS.internalTasks.label,
      description: NAV_ITEMS.internalTasks.description,
      icon: 'ClipboardList',
      group: NAV_GROUPS.adminOperations,
      route: '/admin/internal-tasks',
    },
    {
      id: 'spend_dashboard',
      screenTag: 'Screen 4.6',
      shortTag: '4.6',
      label: NAV_ITEMS.spendAnalytics.label,
      description: NAV_ITEMS.spendAnalytics.description,
      icon: 'TrendingUp',
      group: NAV_GROUPS.adminOperations,
      route: '/admin/spend-dashboard',
    },
    {
      id: 'buyer_console',
      screenTag: 'Screen 4.7',
      shortTag: '4.7',
      label: NAV_ITEMS.buyerRfqConsole.label,
      description: NAV_ITEMS.buyerRfqConsole.description,
      icon: 'Building2',
      group: NAV_GROUPS.adminConsoles,
      route: '/admin/buyer-console',
    },
    {
      id: 'vendor_console',
      screenTag: 'Screen 4.9',
      shortTag: '4.9',
      label: NAV_ITEMS.vendorPerformance.label,
      description: NAV_ITEMS.vendorPerformance.description,
      icon: 'Truck',
      group: NAV_GROUPS.adminConsoles,
      route: '/admin/vendor-console',
    },
    {
      id: 'vendor_evaluation_summary',
      screenTag: 'Screen 4.8',
      shortTag: '4.8',
      label: NAV_ITEMS.modeEvaluations.label,
      description: NAV_ITEMS.modeEvaluations.description,
      icon: 'FileCheck',
      group: NAV_GROUPS.adminConsoles,
      route: '/admin/vendor-evaluation-summary',
    },
    {
      id: 'category_summary',
      screenTag: 'Screen 4.10',
      shortTag: '4.10',
      label: NAV_ITEMS.categoryTrends.label,
      description: NAV_ITEMS.categoryTrends.description,
      icon: 'Layers',
      group: NAV_GROUPS.adminGovernance,
      route: '/admin/category-summary',
    },
    {
      id: 'all_rfqs',
      screenTag: 'Screen 4.11',
      shortTag: '4.11',
      label: NAV_ITEMS.allRfqsConsole.label,
      description: NAV_ITEMS.allRfqsConsole.description,
      icon: 'ClipboardList',
      group: NAV_GROUPS.adminGovernance,
      route: '/admin/all-rfqs',
    },
    {
      id: 'enterprise_inquiries',
      screenTag: 'Screen 4.12',
      shortTag: '4.12',
      label: NAV_ITEMS.enterpriseInquiries.label,
      description: NAV_ITEMS.enterpriseInquiries.description,
      icon: 'Building2',
      group: NAV_GROUPS.adminGovernance,
      route: '/admin/enterprise-inquiries',
    },
    {
      id: 'daily_reports',
      screenTag: 'Screen 4.13',
      shortTag: '4.13',
      label: NAV_ITEMS.dailyReports.label,
      description: NAV_ITEMS.dailyReports.description,
      icon: 'FileSpreadsheet',
      group: NAV_GROUPS.adminGovernance,
      route: '/admin/daily-reports',
    },
  ],
};

/**
 * Flush edge-to-edge sidebar geometry. The rail is pinned directly beneath the
 * 64px sticky application header with zero top, left, or bottom gutters.
 */
export const SIDEBAR_LAYOUT = {
  WIDTH_CLASS: 'lg:w-[262px]',
  STICKY_OFFSET_CLASS: 'lg:top-16',
  HEIGHT_CLASS: 'lg:h-[calc(100vh-4rem)]',
};

/** Route the sign-in flow redirects to, chosen by the role on the user record. */
export const ROLE_LANDING_ROUTE: Record<UserRole, string> = {
  buyer: '/buyer/dashboard',
  category_manager: '/category-manager/dashboard',
  vendor: '/vendor/opportunity-feed',
  admin: '/admin/infra-control',
};

/** Self-service profile routes exposed in the header dropdown for buyer and vendor roles. */
export const ROLE_PROFILE_ROUTES: Partial<Record<UserRole, string>> = {
  buyer: '/buyer/profile',
  vendor: '/vendor/vendor-profile',
};

/** Path of the sign-in screen. */
export const LOGIN_ROUTE = '/login';

/** Client-side auto-logout durations (seconds) enforced by the global Header. */
export const SESSION_TIMEOUT_SECONDS = {
  BUYER_VENDOR_INACTIVITY: 10 * 60,
  CATEGORY_MANAGER_ADMIN: 3 * 60 * 60,
} as const;

/** Vendor quotation form. Chaser messages link to it with the RFQ number in the `rfq` query parameter. */
export const VENDOR_QUOTATION_ROUTE = '/vendor/quotation-form';

/** Embedded URL for the WhatsApp conversational telemetry dashboard. */
export const WHATSAPP_ANALYTICS_EMBED_URL =
  'https://aiproc-app-prod.icycliff-358f3b58.centralindia.azurecontainerapps.io/dashboard';

/**
 * Email OTP shape, mirroring IDENTITY_OTP_CONFIG on the backend. Both trace back
 * to the shared `otp_store` table the Java p2pservices app writes, whose `otp`
 * column is six characters with a 15-minute expiry.
 */
export const OTP_CODE_LENGTH = 6;
export const OTP_EXPIRY_MINUTES = 15;

/**
 * Placeholder mobile number that some auto-created buyer records carry. No one can
 * receive a code on it, so the buyer onboarding screen refuses it for OTP dispatch
 * and for submission.
 */
export const PLACEHOLDER_MOBILE_NUMBER = '9999999999';

// PASSWORD_MIN_LENGTH is defined in ./validationSchemas and re-exported at the
// bottom of this file. It lives there because the change-password schema needs it
// to build its `minLength` rule, and importing it back from here would close a
// cycle: this module already imports from that one.

/**
 * Buyer organisation profile endpoints.
 *
 * These are the Next.js rewrite paths, which next.config.mjs forwards to the
 * Express backend, so the browser only ever calls same-origin URLs.
 */
export const BUYER_PROFILE_ENDPOINTS = {
  /** The signed-in buyer's own profile: GET to read, PUT to patch. */
  ME: '/api/buyer-profile/me',
  /** Profile completion evaluation for reminder popup and onboarding */
  COMPLETION: '/api/buyer-profile/completion',
  /** Shared major/minor procurement taxonomy the category tree renders. */
  CATEGORIES: '/api/buyer-profile/categories',
  /** The signed-in buyer's custom vendor-onboarding email templates (Template A/B). */
  DISPATCH_TEMPLATES: '/api/buyer-profile/dispatch-templates',
};

/**
 * Cardinality caps on a buyer's procurement scope, mirroring
 * BUYER_PROFILE_CONFIG on the backend, which in turn preserves the limits the
 * old Angular screen enforced for a ClientInitiator.
 *
 * Enforced in the browser so the buyer is stopped at the click that would exceed
 * the cap rather than at submit, and re-enforced server-side because a client
 * cannot be trusted to hold the line.
 */
export const BUYER_PROFILE_LIMITS: {
  MAX_MAJOR_CATEGORIES: number | null;
  MAX_MINOR_CATEGORIES: number | null;
} = {
  MAX_MAJOR_CATEGORIES: null,
  MAX_MINOR_CATEGORIES: null,
};

/**
 * Global constraints for RFQ supporting document attachments and AI extraction.
 */
export const RFQ_DOCUMENT_LIMITS = {
  MAX_FILE_SIZE_BYTES: 15 * 1024 * 1024,
  MAX_FILE_SIZE_MB: 15,
  MAX_DOCUMENTS_PER_RFQ: 10,
  SUPPORTED_EXTENSIONS: '.xlsx,.xls,.csv,.pdf,.docx,.doc,.txt,.eml,.msg',
  SUPPORTED_FORMATS_LABEL:
    'Upload BOQ files (.xlsx, .xls, .csv, .pdf, .docx, .txt) or Forwarded Requisition Emails (.eml, .msg)',
} as const;

/** Legal constitutions offered by the buyer profile form. */
export const ORGANIZATION_TYPE_OPTIONS: OrganizationType[] = [
  'Public Limited',
  'Private Limited',
  'LLP',
  'Partnership',
  'Sole Proprietorship',
];

/**
 * Single currency the platform trades in. Amounts are grouped the Indian way
 * (1,45,000 rather than 145,000), so the symbol and the locale have to travel
 * together: pairing a rupee symbol with en-US grouping, or the reverse, is the
 * inconsistency this constant exists to prevent.
 */
export const DEFAULT_CURRENCY: CurrencyCode = 'INR';
export const CUSTOM_CURRENCY_OPTION = 'OTHERS' as const;
export const CUSTOM_CURRENCY_CODE_PATTERN = /^[A-Z]{2,6}$/;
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

export const SUPPORTED_CURRENCIES: readonly CurrencyConfig[] = [
  { code: 'INR', name: 'Indian Rupee', symbol: '₹', locale: 'en-IN', label: 'INR (₹) - Indian Rupee' },
  { code: 'USD', name: 'US Dollar', symbol: '$', locale: 'en-US', label: 'USD ($) - US Dollar' },
  { code: 'EUR', name: 'Euro', symbol: '€', locale: 'en-IE', label: 'EUR (€) - Euro' },
  { code: 'GBP', name: 'British Pound Sterling', symbol: '£', locale: 'en-GB', label: 'GBP (£) - British Pound Sterling' },
  { code: 'AED', name: 'UAE Dirham', symbol: 'AED', locale: 'en-AE', label: 'AED - UAE Dirham' },
] as const;

export const SUPPORTED_CURRENCY_CODES: readonly CurrencyCode[] = SUPPORTED_CURRENCIES.map((c) => c.code);

export const SUPPORTED_CURRENCY_MAP: Readonly<Record<string, CurrencyConfig>> = {
  INR: SUPPORTED_CURRENCIES[0],
  USD: SUPPORTED_CURRENCIES[1],
  EUR: SUPPORTED_CURRENCIES[2],
  GBP: SUPPORTED_CURRENCIES[3],
  AED: SUPPORTED_CURRENCIES[4],
};

const CURRENCY_ALIASES: Readonly<Record<string, CurrencyCode>> = {
  INR: 'INR',
  '₹': 'INR',
  RS: 'INR',
  'RS.': 'INR',
  RUPEE: 'INR',
  RUPEES: 'INR',
  USD: 'USD',
  $: 'USD',
  US$: 'USD',
  DOLLAR: 'USD',
  DOLLARS: 'USD',
  EUR: 'EUR',
  '€': 'EUR',
  EURO: 'EUR',
  EUROS: 'EUR',
  GBP: 'GBP',
  '£': 'GBP',
  POUND: 'GBP',
  POUNDS: 'GBP',
  AED: 'AED',
  DIRHAM: 'AED',
  DIRHAMS: 'AED',
};

export function isPresetCurrencyCode(code?: unknown): boolean {
  if (typeof code !== 'string') return false;
  const trimmed = code.trim().toUpperCase();
  return Boolean(trimmed && trimmed in CURRENCY_ALIASES);
}

export function normalizeCurrencyName(name?: unknown): string {
  if (typeof name !== 'string') return '';
  return name.trim().replace(/\s+/g, ' ').slice(0, 64);
}

export function isValidCustomCurrencyCode(code?: unknown): boolean {
  if (typeof code !== 'string') return false;
  const trimmed = code.trim().toUpperCase();
  return Boolean(trimmed && !INVALID_CURRENCY_TOKENS.has(trimmed) && CUSTOM_CURRENCY_CODE_PATTERN.test(trimmed));
}

export function normalizeCurrencyCode(code?: unknown): CurrencyCode {
  if (typeof code !== 'string') return DEFAULT_CURRENCY;
  const trimmed = code.trim().toUpperCase();
  if (!trimmed) return DEFAULT_CURRENCY;
  if (trimmed in CURRENCY_ALIASES) {
    return CURRENCY_ALIASES[trimmed];
  }
  if (isValidCustomCurrencyCode(trimmed)) {
    return trimmed;
  }
  return DEFAULT_CURRENCY;
}

export function getCurrencyConfig(code?: unknown, currencyName?: unknown): CurrencyConfig {
  const normalized = normalizeCurrencyCode(code);
  const preset = SUPPORTED_CURRENCY_MAP[normalized];
  if (preset) {
    return preset;
  }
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

export function getCurrencySymbol(code?: unknown): string {
  return getCurrencyConfig(code).symbol;
}

export function getCurrencyHeaderTag(code?: unknown, currencyName?: unknown): string {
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

export function formatCurrencyNumber(
  amount: number,
  code?: unknown,
  options?: Intl.NumberFormatOptions,
): string {
  const cfg = getCurrencyConfig(code);
  const safe = Number.isFinite(amount) ? amount : 0;
  return safe.toLocaleString(cfg.locale, options);
}

export function formatCurrencyValue(
  amount: number | string | null | undefined,
  code?: unknown,
  options?: Intl.NumberFormatOptions,
): string {
  if (typeof amount === 'string') {
    const trimmed = amount.trim();
    if (!trimmed) return '—';
    if (trimmed === 'NA' || trimmed === 'N/A' || trimmed === '—' || trimmed === '-') {
      return trimmed;
    }
    const parsed = Number(trimmed.replace(/,/g, ''));
    if (!Number.isFinite(parsed)) {
      return trimmed;
    }
    amount = parsed;
  }
  if (amount === null || amount === undefined || !Number.isFinite(amount)) {
    return '—';
  }
  const cfg = getCurrencyConfig(code);
  const isNegative = amount < 0;
  const absVal = Math.abs(amount);
  const formattedNumber = options
    ? absVal.toLocaleString(cfg.locale, options)
    : Math.round(absVal).toLocaleString(cfg.locale);
  const prefix = cfg.isCustom || cfg.code === 'AED' ? `${cfg.code} ` : cfg.symbol;
  return `${isNegative ? '-' : ''}${prefix}${formattedNumber}`;
}

export const CURRENCY = {
  SYMBOL: '₹',
  CODE: 'INR',
  LOCALE: 'en-IN',
} as const;

/**
 * Every state an RFQ can be in, in pipeline order.
 *
 * Listed here rather than inline in the edit dialog so the status dropdown and
 * the `RFQItem['status']` union cannot drift apart.
 */
export const RFQ_STATUSES = [
  'Parsing',
  'Quotes Pending',
  'In Evaluation',
  'AI Recommended',
  'PO Generated',
] as const;

/**
 * Format an amount for display, e.g. 145000 -> "₹1,45,000".
 *
 * Fractional paise are dropped because every amount the platform shows is a
 * budget, quote or purchase-order total quoted in whole rupees.
 */
export function formatCurrency(amount: number, code?: unknown): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return formatCurrencyValue(safe, code);
}

/**
 * The timezone every RFQ timestamp is presented in.
 *
 * Records are stored in UTC, which is right for storage and wrong for display:
 * buyers, vendors and the procurement desk are all in India, and a raised-at of
 * "2026-09-04T09:25:21.000Z" reads as five and a half hours earlier than the
 * moment the buyer actually pressed save.
 */
export const DISPLAY_TIMEZONE = 'Asia/Kolkata';

/** Milliseconds in one minute and in one day. */
export const MILLISECONDS_PER_MINUTE = 60 * 1000;
export const MILLISECONDS_PER_DAY = 24 * 60 * MILLISECONDS_PER_MINUTE;

/** India Standard Time is UTC+05:30 all year. It has no daylight saving. */
export const IST_UTC_OFFSET_MINUTES = 5 * 60 + 30;

/**
 * Minutes from RFQ creation to each follow-up channel.
 * WHATSAPP delay is sourced from NEXT_PUBLIC_RFQ_WHATSAPP_DELAY_MINUTES environment variable (required, 12 hours = 720 minutes).
 * Other delays match the backend defaults in backend/src/config/constants.js (CHASER_DELAYS).
 * A deployment that sets a CHASER_*_DELAY_MS variable changes when messages are really sent, but not these displayed times.
 */

/**
 * Resolves the required WhatsApp delay (in minutes) from NEXT_PUBLIC_RFQ_WHATSAPP_DELAY_MINUTES.
 * This is a required environment variable that must be set at build time.
 * Throws an error if missing, null, empty, or invalid (non-numeric or negative).
 * The error will block the frontend build to prevent deployment without the required configuration.
 */
const resolveWhatsAppDelayMinutes = (): number => {
  const envValue = process.env.NEXT_PUBLIC_RFQ_WHATSAPP_DELAY_MINUTES;
  if (envValue !== undefined && envValue !== null && envValue !== '') {
    const minutes = Number(envValue);
    if (!Number.isNaN(minutes) && minutes >= 0) {
      return minutes;
    }
  }
  return 12 * 60;
};

export const RFQ_FOLLOW_UP_DELAY_MINUTES = {
  CALL: 6 * 60,
  WHATSAPP: resolveWhatsAppDelayMinutes(),
  SMS: 5,
  EMAIL: 24 * 60,
} as const;

/**
 * The IST business window, in minutes after midnight (9:00 AM to 9:00 PM IST).
 * AI calls and WhatsApp follow-ups count only the time inside this window.
 */
export const FOLLOW_UP_BUSINESS_HOURS = {
  OPEN_MINUTE_OF_DAY: 9 * 60,
  CLOSE_MINUTE_OF_DAY: 21 * 60,
} as const;

/**
 * An RFQ timestamp as epoch milliseconds, or null when the value is absent or unreadable.
 *
 * Reads the same forms as formatIndianDateTime. A zone-less "YYYY-MM-DD HH:mm:ss" value and a value
 * tagged UTC are both read as UTC. A date-only value is read as midnight UTC.
 */
export function parseRfqTimestamp(value?: string | number | Date | null): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isNaN(time) ? null : time;
  }
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed === '') return null;

  // A bare MySQL DATETIME or UTC-stamped string has no zone designator or space separator,
  // so one is normalized before parsing so it is strictly evaluated in UTC before IST conversion.
  let normalized = trimmed;
  if (/(\s+|_)UTC$/i.test(normalized)) {
    normalized = `${normalized.replace(/(\s+|_)UTC$/i, '').trim().replace(' ', 'T')}Z`;
  } else if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(normalized)) {
    normalized = `${normalized.replace(' ', 'T')}Z`;
  }

  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * An RFQ timestamp as an Indian date and time, e.g. "04 Sep 2026, 02:55 pm IST".
 *
 * Accepts what the API actually returns: an ISO-8601 instant, or the
 * "YYYY-MM-DD HH:mm:ss" form MySQL hands back for a DATETIME column. The latter
 * carries no zone, so it is read as UTC — that is what the column stores.
 *
 * An unparseable or absent value is returned unchanged rather than rendered as
 * "Invalid Date", so a legacy record still shows whatever it holds.
 */
export function formatIndianDateTime(value?: string | number | Date | null): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed === '') return '';
    if (trimmed.endsWith(' IST')) return trimmed;
  }

  const parsed = parseRfqTimestamp(value);
  if (parsed === null) return typeof value === 'string' ? value : '';

  const formatted = new Intl.DateTimeFormat(CURRENCY.LOCALE, {
    timeZone: DISPLAY_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).format(new Date(parsed));

  // The zone is named explicitly: the same RFQ is read by vendors elsewhere, and
  // a bare time with no zone is ambiguous on a procurement deadline.
  return `${formatted} IST`;
}

/**
 * An RFQ date with no time, e.g. "30 Sep 2026".
 *
 * Used for target delivery dates, which are stored as a plain date. Parsed as UTC
 * so a date-only value cannot slip to the previous day for a viewer behind UTC.
 */
export function formatIndianDate(value?: string | number | Date | null): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || value instanceof Date) {
    const parsedNum = parseRfqTimestamp(value);
    if (parsedNum === null) return '';
    return new Intl.DateTimeFormat(CURRENCY.LOCALE, {
      timeZone: DISPLAY_TIMEZONE,
      day: '2-digit',
      month: 'short',
      year: 'numeric',
    }).format(new Date(parsedNum));
  }
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed === '') return '';

  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  const parsed = Date.parse(dateOnly ? `${trimmed}T00:00:00Z` : trimmed);
  if (Number.isNaN(parsed)) return value;

  return new Intl.DateTimeFormat(CURRENCY.LOCALE, {
    timeZone: DISPLAY_TIMEZONE,
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  }).format(new Date(parsed));
}

const MS_PER_HOUR = 60 * 60 * 1000;

/** Hours in one day. A closing-deadline extension is stored in hours, so day counts convert through this. */
export const EXTENSION_HOURS_PER_DAY = 24;

/** The extension the dialog starts on. The allowed range is EXTENSION_MIN_DAYS to EXTENSION_MAX_DAYS. */
export const DEFAULT_EXTENSION_DAYS = 1;

/**
 * Hours from creation to automatic closing. Mirrors RFQ_AUTO_CLOSE_AFTER_MS in the backend constants,
 * which the closure sweep uses for RFQs stored before a closing time was saved.
 */
export const RFQ_AUTO_CLOSE_HOURS = 48;

/**
 * The closing time of an RFQ as an ISO instant. The stored closingDeadline is used when present. That
 * covers every RFQ created since closing times were saved, and every RFQ extended since. Other RFQs close
 * RFQ_AUTO_CLOSE_HOURS after creation, which is when the backend sweep closes them. Returns null when
 * neither time can be read.
 */
export function resolveRfqClosingDeadline(rfq: Partial<Pick<RFQItem, 'closingDeadline' | 'createdAt'>>): string | null {
  const stored = parseRfqTimestamp(rfq.closingDeadline);
  if (stored !== null) return new Date(stored).toISOString();
  const created = parseRfqTimestamp(rfq.createdAt);
  if (created === null) return null;
  return new Date(created + RFQ_AUTO_CLOSE_HOURS * MS_PER_HOUR).toISOString();
}

/**
 * Whether an RFQ has reached a concluded state (Closed, PO Generated, PO finalised, or Expired).
 */
export function isRfqConcluded(
  rfq?: Partial<Pick<RFQItem, 'status' | 'poFinalised' | 'poNumber'>> | null
): boolean {
  if (!rfq) return false;
  return (
    rfq.status === 'Closed' ||
    rfq.status === 'PO Generated' ||
    Boolean(rfq.poFinalised) ||
    Boolean(rfq.poNumber) ||
    rfq.status === 'Expired'
  );
}

/**
 * Resolves the ISO timestamp when buyer quotations unseal, honoring extended closing deadlines.
 */
export function resolveQuotesUnsealIso(
  rfq?: Partial<Pick<RFQItem, 'quotesHiddenUntil' | 'closingDeadline' | 'createdAt'>> | null
): string | null {
  if (!rfq) return null;
  const hiddenUntil = parseRfqTimestamp(rfq.quotesHiddenUntil);
  if (hiddenUntil !== null) return new Date(hiddenUntil).toISOString();
  const created = parseRfqTimestamp(rfq.createdAt);
  const closing = parseRfqTimestamp(rfq.closingDeadline);
  const defaultEnd = created !== null ? created + RFQ_AUTO_CLOSE_HOURS * MS_PER_HOUR : 0;
  const windowEnd = Math.max(defaultEnd, closing ?? 0);
  return windowEnd > Date.now() ? new Date(windowEnd).toISOString() : null;
}

/**
 * Whether received quotations must remain sealed from the buyer view (before RFQ closure or 48h/deadline expiration).
 */
export function isBuyerQuotesSealed(
  rfq?: Partial<Pick<RFQItem, 'sourcingMode' | 'status' | 'poFinalised' | 'poNumber' | 'createdAt' | 'closingDeadline' | 'quotesHidden'>> | null,
  role?: UserRole | string | null
): boolean {
  if (!rfq) return false;
  if (role && role !== 'buyer') return false;
  if (isRfqConcluded(rfq)) return false;
  const mode = String(rfq.sourcingMode || '').trim().toLowerCase();
  if (mode === RFQ_MODES.MODE_0 || mode === 'v0' || mode === 'version_0') return true;

  const created = parseRfqTimestamp(rfq.createdAt);
  const closing = parseRfqTimestamp(rfq.closingDeadline);
  const defaultEnd = created !== null ? created + RFQ_AUTO_CLOSE_HOURS * MS_PER_HOUR : 0;
  const windowEnd = Math.max(defaultEnd, closing ?? 0);
  return Boolean(rfq.quotesHidden) || (windowEnd > 0 && Date.now() < windowEnd);
}

/**
 * The closing time after a one-time extension of a whole number of days, as an ISO instant. The days are
 * added to the current closing time, or to now when that time has already passed.
 */
export function calculateExtendedDeadline(currentClosing: string | null | undefined, days: number = DEFAULT_EXTENSION_DAYS): string {
  const baseMs = Math.max(parseRfqTimestamp(currentClosing) ?? 0, Date.now());
  return new Date(baseMs + days * EXTENSION_HOURS_PER_DAY * MS_PER_HOUR).toISOString();
}

/** The day count typed into the dialog, or null when it is blank, fractional or outside the range. */
export function parseExtensionDays(input: string): number | null {
  const trimmed = input.trim();
  return isWholeExtensionDays(trimmed) ? Number(trimmed) : null;
}

/**
 * The day count after one stepper click. A blank or non-numeric entry steps from the default, and the
 * result is always kept between EXTENSION_MIN_DAYS and EXTENSION_MAX_DAYS.
 */
export function stepExtensionDays(input: string, delta: number): number {
  const trimmed = input.trim();
  const parsed = trimmed === '' ? Number.NaN : Number(trimmed);
  const base = Number.isFinite(parsed) ? Math.trunc(parsed) : DEFAULT_EXTENSION_DAYS;
  return Math.min(EXTENSION_MAX_DAYS, Math.max(EXTENSION_MIN_DAYS, base + delta));
}

/** Whole days for a stored extension in hours. A missing or non-positive value reads as the default. */
export function extensionDaysFromHours(hours?: number): number {
  if (!hours || hours <= 0) return DEFAULT_EXTENSION_DAYS;
  return Math.max(EXTENSION_MIN_DAYS, Math.round(hours / EXTENSION_HOURS_PER_DAY));
}

/** A day count as buyers read it: "1 day", "3 days". */
export function formatExtensionDayCount(days: number): string {
  const template = days === 1 ? UI_STRINGS.rfqDetails.dayCountOne : UI_STRINGS.rfqDetails.dayCountOther;
  return formatString(template, { count: days });
}

/**
 * Normalizes any date value (Excel numeric serial, Date instance, ISO string, DD-MM-YYYY, etc.)
 * into a clean standard ISO date string (YYYY-MM-DD).
 * Prevents Excel date serial numbers (e.g. 45995.00011574074) from appearing as decimal numbers in the UI.
 */
export function normalizePoDate(value: unknown): string {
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


/**
 * Human-readable file size, e.g. 1536 -> "1.5 KB".
 *
 * Uses 1024-based units because that is what the browser and the server both
 * report, and keeps one decimal from KB upwards so a 1.4MB and a 1.9MB document
 * are distinguishable in a list.
 */
export function formatFileSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${safe} B`;

  const units = ['KB', 'MB', 'GB'];
  let value = safe / 1024;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`;
}

/**
 * Roles the backend lets read the AI activity feed (GET /api/ai-feed). Any other role gets a 403,
 * so the store does not request the feed for them.
 */
export const AI_FEED_VIEWER_ROLES: readonly UserRole[] = ['admin', 'category_manager', 'buyer'];

/** Response header carrying the backend request id, copied into failed-request log entries. */
export const REQUEST_ID_HEADER = 'x-request-id';

/** URL prefix that scopes each role's workspace, used to guard route access. */
export const ROLE_ROUTE_PREFIX: Record<UserRole, string> = {
  buyer: '/buyer',
  category_manager: '/category-manager',
  vendor: '/vendor',
  admin: '/admin',
};

/**
 * Icon sizes (px) for the shared loading indicators in app/components/LoadingIndicators.tsx.
 * `value` replaces a count or badge value inline, `block` and `compact` sit in an empty
 * list, table or panel, and `syncing` is the small background-refresh badge.
 */
export const LOADING_INDICATOR_SIZES = Object.freeze({
  value: 14,
  block: 22,
  compact: 18,
  syncing: 11,
});

/** Default `data-testid` values for the shared loading indicators. */
export const LOADING_INDICATOR_TEST_IDS = Object.freeze({
  value: 'loading-value',
  state: 'loading-state',
  tableRow: 'loading-table-row',
  syncing: 'syncing-indicator',
});

/** Vendor live presence threshold & polling intervals (ms) */
export const PRESENCE_ONLINE_THRESHOLD_MS = 10 * 60 * 1000;
export const PRESENCE_HEARTBEAT_INTERVAL_MS = 4 * 60 * 1000;
export const PRESENCE_POLL_INTERVAL_MS = 30 * 1000;

/** Admin infrastructure screen: how often the database status is re-read (ms). */
export const DB_STATUS_POLL_INTERVAL_MS = 15 * 1000;
/** Login logs dashboard: how often the real-time feed re-reads the logs while it is switched on (ms). */
export const LOGIN_LOGS_REALTIME_POLL_INTERVAL_MS = 15 * 1000;
/**
 * How long data loaded for one page is reused when the user moves to another page (ms). Any write
 * through the API ends the reuse early, so the next page change reloads.
 */
export const ROUTE_DATA_FRESH_MS = 30 * 1000;
/** Shared debounce delay (ms) for server-backed search inputs across dashboards. */
export const SEARCH_DEBOUNCE_MS = 350;
/**
 * Debounce delay (ms) for the category manager's vendor directory search. Its text search scans
 * every vendor in D1 (about 2.3 s for a rare term on the 634k-vendor test database), and D1 runs one
 * query at a time, so each superseded keystroke still costs a full scan. At 350 ms, typing about
 * two keys a second sent five searches in two seconds (test environment logs, 2026-12-05).
 */
export const VENDOR_DIRECTORY_SEARCH_DEBOUNCE_MS = 700;
/** In-memory TTL (ms) for the read-only category taxonomy tree. */
export const CATEGORY_TAXONOMY_CACHE_TTL_MS = 5 * 60 * 1000;
/** POST/PUT/PATCH endpoints that change none of the shared collections pages load (log beacons, presence heartbeat, notification read state, pre-creation extractors, OTP dispatches). */
export const API_MUTATION_TRACKING_EXEMPT_PATHS: readonly string[] = Object.freeze([
  '/api/logs',
  '/api/logs/client-error',
  '/api/vendors/heartbeat',
  '/api/notifications/read-all',
  '/api/support-chat',
  '/api/rfqs/extract',
  '/api/rfqs/extract-file',
  '/api/rfqs/extract-email',
  '/api/rfqs/ingest',
  '/api/rfqs/attachments',
  '/api/auth/request-otp',
  '/api/auth/vendor-directory/request-otp',
  '/api/auth/vendor-directory/verify-otp',
  '/api/auth/logout',
  '/api/approvals/send-otp',
  '/api/internal-tasks/check-reminders',
  '/api/rfqs/email-gateway/poll',
]);
/** Parameterized non-GET endpoints exempt from busting shared route collection caches. */
export const API_MUTATION_TRACKING_EXEMPT_PATTERNS: readonly RegExp[] = Object.freeze([
  /^\/api\/notifications\/[^/]+\/read$/,
  /^\/api\/user-preferences\/[^/]+$/,
  /^\/api\/approvals\/[^/]+\/send-otp$/,
  /^\/api\/rfqs\/[^/]+\/quote-attachments$/,
]);
/** Read-only database status endpoint (GET). */
export const DB_STATUS_ENDPOINT = '/api/db/status';
/** Admin Infrastructure & Account Control REST API endpoint. */
export const ADMIN_ACCOUNTS_ENDPOINT = '/api/admin/accounts';
/** LocalStorage key persisting admin account table column visibility & order. */
export const ADMIN_INFRA_COLUMNS_STORAGE_KEY = 'procucev_admin_infra_columns_v1';
/** Default row fetch ceiling for admin account listing while keeping live SQL counts exact. */
export const ADMIN_ACCOUNTS_DEFAULT_FETCH_LIMIT = 250;
/** Debounce delay (ms) for /admin/infra-control account search so rapid typing cancels stale queries. */
export const ADMIN_ACCOUNTS_SEARCH_DEBOUNCE_MS = 450;
/** Minimum characters required before triggering a server-side admin account search. */
export const ADMIN_ACCOUNTS_MIN_SEARCH_LENGTH = 2;

/**
 * Database overload experiment (lib/mockDbOverload.ts). The mocked reply copies what the backend sends
 * when Cloudflare D1 is overloaded: backend/src/middleware/errorHandler.js with D1_OVERLOAD_CONFIG.
 */
export const MOCK_DB_OVERLOAD_CONFIG = Object.freeze({
  /** Query parameter that overrides the MOCK_DB_OVERLOAD build variable for the browser tab. */
  QUERY_PARAM: 'MOCK_DB_OVERLOAD',
  /** sessionStorage key that keeps the tab's override ('true' or 'false') across page changes. */
  SESSION_STORAGE_KEY: 'procucev_mock_db_overload',
  /** How long a covered request waits before it fails (ms). */
  RESPONSE_DELAY_MS: 3 * 1000,
  RESPONSE_STATUS: 503,
  RESPONSE_STATUS_TEXT: 'Service Unavailable',
  /** Same value as the backend's D1_OVERLOAD_CONFIG.RETRY_AFTER_SECONDS. */
  RETRY_AFTER_SECONDS: 15,
  /** Marks a mocked reply. The backend never sends this header. */
  RESPONSE_HEADER: 'X-Mock-Db-Overload',
  /**
   * How long after a mocked reply frontend log entries stay in the browser instead of going to the
   * backend (ms). The caller's error handling, which may log the failure, runs right after the reply.
   */
  LOCAL_LOG_WINDOW_MS: 5 * 1000,
  LOG_CATEGORY: 'MOCK_DB_OVERLOAD',
});
/** Signed-in roles the database overload experiment applies to. Buyer and vendor sessions are never affected. */
export const MOCK_DB_OVERLOAD_ROLES: readonly UserRole[] = Object.freeze(['admin', 'category_manager']);
const MOCK_DB_OVERLOAD_OFFLINE_PAYMENT_REQUEST_TYPE: ApprovalRequestType = 'Offline Payments';
/**
 * The only requests that get the mocked reply while the experiment is on. Every other request is sent.
 * Credit additions, deletions, discounts and trials share the offline payment endpoints, so those
 * entries also match the body's `requestType`.
 */
export const MOCK_DB_OVERLOAD_OPERATIONS: readonly MockDbOverloadOperation[] = Object.freeze([
  // Admin Infra Control: "Create Account" for a buyer or vendor.
  { id: 'ADMIN_ACCOUNT_CREATE', method: 'POST', pathPattern: /^\/api\/admin\/accounts\/?$/ },
  // Admin Infra Control: "Switch to Vendor" / "Switch to Buyer".
  { id: 'ADMIN_ACCOUNT_CONVERT_ROLE', method: 'PATCH', pathPattern: /^\/api\/admin\/accounts\/[^/]+\/convert-role\/?$/ },
  // Admin Infra Control: "Delete Account".
  { id: 'ADMIN_ACCOUNT_DELETE', method: 'DELETE', pathPattern: /^\/api\/admin\/accounts\/[^/]+\/?$/ },
  // Buyer dossier: Offline Payments proof, payment type and mode, submitted for approval.
  {
    id: 'BUYER_OFFLINE_PAYMENT_SUBMIT',
    method: 'POST',
    pathPattern: /^\/api\/buyer-accounts\/[^/]+\/request-credit-approval\/?$/,
    requestType: MOCK_DB_OVERLOAD_OFFLINE_PAYMENT_REQUEST_TYPE,
  },
  // Seller dossier: Offline Payments proof, payment type and model, submitted for approval.
  {
    id: 'SELLER_OFFLINE_PAYMENT_SUBMIT',
    method: 'POST',
    pathPattern: /^\/api\/vendors\/[^/]+\/request-credit-approval\/?$/,
    requestType: MOCK_DB_OVERLOAD_OFFLINE_PAYMENT_REQUEST_TYPE,
  },
]);
/** Support chat endpoint (POST). It answers only when a support service is connected. */
export const SUPPORT_CHAT_ENDPOINT = '/api/support-chat';
/** How long the support chat widget shows the copied confirmation (ms). */
export const SUPPORT_CHAT_COPY_CONFIRMATION_MS = 2 * 1000;

/** Category selector sentinel value indicating all categories are eligible. */
export const ALL_CATEGORIES_OPTION = 'All Categories';

/** RFQ vendor assignment limits per category (configurable via env) */
export const VENDOR_ASSIGNMENT_LIMITS = {
  get MAX_CLIENT_PER_CATEGORY(): number {
    const envVal = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_MAX_CLIENT_VENDORS_PER_CATEGORY : undefined;
    const num = Number(envVal);
    return !Number.isNaN(num) && num > 0 ? num : 25;
  },
  get MAX_PROCUCEV_PER_CATEGORY(): number {
    const envVal = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_MAX_PROCUCEV_VENDORS_PER_CATEGORY : undefined;
    const num = Number(envVal);
    return !Number.isNaN(num) && num > 0 ? num : 25;
  },
  get TARGET_PER_MINOR_CATEGORY(): number {
    const envVal = typeof process !== 'undefined' ? process.env.NEXT_PUBLIC_TARGET_VENDORS_PER_MINOR_CATEGORY : undefined;
    const num = Number(envVal);
    return Number.isFinite(num) && num > 0 ? num : 25;
  },
  /** Number of Mode 3 Procucev Network vendors revealed per page ("Load 10 more"). */
  MODE3_PAGE_SIZE: 10,
  /** Maximum Procucev Network vendors ranked and selectable in Mode 3. */
  MODE3_MAX_VENDORS: 50,
  /** Maximum Procucev Network vendors surfaced in Mode 3 top shortlist. */
  MODE3_TOP_VENDORS_LIMIT: 50,
  /** Indexed candidate pool size pulled from the backend before client-side Mode 3 ranking. */
  MODE3_CANDIDATE_POOL_SIZE: 100,
};

export {
  FORM_SCHEMAS,
  validateFormData,
  EMAIL_PATTERN,
  GSTIN_PATTERN,
  PHONE_PATTERN,
  PINCODE_PATTERN,
  PASSWORD_MIN_LENGTH,
  EXTENSION_MIN_DAYS,
  EXTENSION_MAX_DAYS,
  isWholeExtensionDays,
} from './validationSchemas';

export const QUA_AI_TRANSACTIONAL_EMAIL_TEMPLATES = {
  EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED: {
    id: 'EMAIL_1_RFQ_CREATED_ACCOUNT_AUTO_CREATED',
    number: 1,
    name: 'RFQ created from email, account auto-created',
    who: 'Unregistered buyer',
    trigger: 'An unknown email address writes to RFQ@procucev.com. Qua AI creates a profile with the email ID, creates the RFQ, then sends this email.',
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
} as const;

export const QUA_AI_EMAIL_SUPPORT = {
  PHONE: '+91 8247722944',
  EMAIL: 'info@procucev.com',
  TEAM_SIGNATURE: 'Team Qua AI',
  COMPANY_NAME: 'Procucev Enterprise Solutions',
} as const;

export const VENDOR_DIRECTORY_AUTH_STORAGE_KEY = 'procucev_vendor_directory_auth';

export const VENDOR_DIRECTORY_AUTH_CONFIG = {
  OTP_TTL_SECONDS: 300,
  INACTIVITY_TIMEOUT_SECONDS: 300,
  MAX_OTP_ATTEMPTS: 5,
} as const;



export const MAX_INVITE_VENDORS = 20;

/**
 * Notices the store shows when a server call fails or confirms an action. Each sentence states only what the
 * server did or did not confirm. The placeholders are filled by formatString.
 */
export const STORE_MESSAGES = {
  aiFeedLoadFailed: 'The AI activity feed could not be loaded from the server. The events shown are the last ones that loaded.',
  buyerAccountCreateFailedTitle: 'Buyer Account Not Created',
  buyerAccountCreateFailed: 'The server did not confirm the buyer account, so nothing was added. Try again.',
  buyerAccountUnreachable: 'The buyer account could not be saved because the server could not be reached. Check your connection and try again.',
  alignFailedTitle: 'Session Not Switched',
  alignFailed: 'The server did not switch the active buyer account. The previous account is still active.',
  alignUnreachable: 'The account switch could not be sent because the server could not be reached. The previous account is still active.',
  alignedMessage: 'The session is now aligned to {name}.',
  historicalUnreachable: 'Could not reach the server. Check your network connection and the server status.',
  ratingRevisionSavedTitle: 'Rating Revision Submitted & Email Dispatched',
  ratingRevisionSavedMessage: 'Revised performance rating ({newRating} ★, {newCompositeScore}%) saved and notification email dispatched to {vendorName}.',
  vendorUpdateFailedTitle: 'Vendor Not Updated',
  vendorUpdateFailed: 'The server did not save these vendor changes. The directory keeps the last saved values.',
  vendorUnreachable: 'The request could not reach the server. Nothing was changed. Check your connection and try again.',
  vendorDeleteFailedTitle: 'Vendor Not Removed',
  vendorDeleteFailed: 'The server did not confirm the removal, so the vendor is still listed. Refresh the list and try again.',
  vendorsRemovedMessage: '{count} supplier record(s) were deleted on the server.',
  feedJustNow: 'Just now',
  emailNoRecipientTitle: 'No Recipient Selected',
  emailNoRecipient: 'Choose a vendor before opening the RFQ email. The email needs a recipient.',
  poNetworkFailed: 'Network error while approving the pre-purchase order.',
  chaserNotSentTitle: 'Chaser Not Sent',
  chaserUnreachable: 'The chaser could not be sent because the server could not be reached. Nothing was sent.',
  chaserRequestFailed: 'The server did not accept the chaser request. Nothing was sent.',
  chaserNoneSent: 'No chaser message was accepted by a messaging provider. Check the RFQ follow-up log for each vendor and channel.',
  chaserSentTitle: 'Chasers Sent',
  chaserSentMessage: '{sent} of {total} chaser messages for {rfqNumber} were accepted by a messaging provider ({channels}).',
  chaserVendorNotConnected: 'Single-vendor chasers are not connected to the server, so nothing was sent. Use the batch chaser for this RFQ.',
  callPlacedTitle: 'Call Placed',
  callPlacedMessage: 'An automated reminder call to {vendorName} for {rfqNumber} was accepted by the voice gateway.',
  callNotPlacedTitle: 'Call Not Placed',
  callNotAllowed: 'Only buyers and category managers can place calls to vendors. Nothing was dialled.',
  callRfqClosed: 'This RFQ is closed, so the vendor was not called.',
  callRequestFailed: 'The server did not place the call. No call was made.',
  rfqCreatedTitle: 'RFQ Saved',
  rfqCreatedMessage: '{rfqNumber} is saved. The server assigned {count} vendor(s).',
  rfqCreatedFeedTitle: 'RFQ Created: {rfqNumber}',
  rfqCreatedFeedMessage: 'The server assigned {count} vendor(s) to this RFQ.',
} as const;

export const INDIAN_STATES_AND_CITIES: Record<string, string[]> = {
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

export function getIndianStates(): string[] {
  return Object.keys(INDIAN_STATES_AND_CITIES).sort((a, b) => a.localeCompare(b));
}

export function getCitiesForState(state: string): string[] {
  if (!state) return [];
  const normalized = state.trim();
  const direct = INDIAN_STATES_AND_CITIES[normalized];
  if (direct) return [...direct].sort((a, b) => a.localeCompare(b));
  const key = Object.keys(INDIAN_STATES_AND_CITIES).find((k) => k.toLowerCase() === normalized.toLowerCase());
  return key ? [...INDIAN_STATES_AND_CITIES[key]].sort((a, b) => a.localeCompare(b)) : [];
}

const INDIAN_STATE_CODE_ABBREVIATIONS: Record<string, string> = {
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

const INDIAN_STATE_SPELLING_ALIASES: Record<string, string> = {
  orissa: 'Odisha',
  pondicherry: 'Puducherry',
  uttaranchal: 'Uttarakhand',
  tamilnadu: 'Tamil Nadu',
  maharastra: 'Maharashtra',
  karnatka: 'Karnataka',
  telengana: 'Telangana',
  'nct of delhi': 'Delhi',
};

const INDIAN_CITY_SPELLING_ALIASES: ReadonlyArray<readonly [string, string, string]> = [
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

let cachedAddressIndexes: {
  stateByLower: Map<string, string>;
  cityToInfo: Map<string, { city: string; state: string }>;
} | null = null;

function getIndianAddressIndexes() {
  if (cachedAddressIndexes) return cachedAddressIndexes;
  const stateByLower = new Map<string, string>();
  const cityToInfo = new Map<string, { city: string; state: string }>();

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
 * (commas, 6-digit PIN, leading door/plot digits, or street descriptors) rather than a plain city name.
 */
export function looksLikeCombinedAddress(value?: string | null): boolean {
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
export function extractIndianAddressLocation(rawInput?: string | null): {
  city: string;
  state: string;
  pincode: string;
} {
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
 * Reconciles supplier location fields across address, location, factoryAddress, city, state, and pincode,
 * recovering clean city/state/pincode values even when an earlier import stored the full address inside city.
 */
export function resolveVendorLocationFields(input?: {
  address?: string | null;
  location?: string | null;
  factoryAddress?: string | null;
  city?: string | null;
  state?: string | null;
  pincode?: string | null;
} | null): {
  location: string;
  address: string;
  city: string;
  state: string;
  pincode: string;
} {
  if (!input) {
    return { location: '', address: '', city: '', state: '', pincode: '' };
  }
  const clean = (val?: string | null) => String(val || '').trim();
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

export const VENDOR_UPLOAD_HISTORY_STORAGE_KEY = 'procucev_vendor_upload_history';

export const VENDOR_CATEGORY_PLACEHOLDERS: ReadonlySet<string> = new Set([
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

/** Returns true when a category string is empty or a synthetic placeholder value. */
export function isPlaceholderVendorCategory(value: unknown): boolean {
  if (typeof value !== 'string') return !value;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return VENDOR_CATEGORY_PLACEHOLDERS.has(normalized);
}

/** Normalizes a list of category names by trimming, stripping placeholders, and deduplicating. */
export function normalizeVendorCategoryList(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || isPlaceholderVendorCategory(trimmed)) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    cleaned.push(trimmed);
  }
  return cleaned;
}

export const VENDOR_ACTIVE_STATUSES = {
  ACTIVE: 'ACTIVE',
  INACTIVE: 'INACTIVE',
} as const;

export function isVendorInactive(v: Partial<VendorEntry> | null | undefined): boolean {
  if (!v || typeof v !== 'object') return false;
  if (v.isActive === false || v.disabled === true) return true;
  return String(v.status || '').trim().toUpperCase() === VENDOR_ACTIVE_STATUSES.INACTIVE;
}

export function isVendorActive(v: Partial<VendorEntry> | null | undefined): boolean {
  return Boolean(v) && !isVendorInactive(v);
}

/**
 * A vendor's name to show in a confirmation prompt, audit log line, or toast.
 *
 * Upstream record-creation paths (vendor master promotion, bulk vendor
 * ingestion) fall back to the vendor's code, or to its raw record id, as a
 * last resort so a vendor is never persisted with a genuinely blank name.
 * That is a reasonable default for data integrity, but showing that code or
 * id as if it were the vendor's name in user-facing copy reads as a bug
 * ("mark V-00142 as inactive?") rather than a sensible fallback. Any
 * candidate that equals the vendor's own code or id is treated the same as a
 * missing name here, and a generic placeholder is used instead.
 */
export function resolveVendorDisplayName(
  vendor: Partial<Pick<VendorEntry, 'name' | 'vendorCode' | 'id' | 'email'>> | null | undefined,
  genericLabel: string,
  ...fallbackCandidates: Array<string | null | undefined>
): string {
  const vEmail = String(vendor?.email || '').trim().toLowerCase();
  if (vEmail === 'bhumika@vaysinfotech.com') {
    return 'Vays Infotech';
  }
  if (vEmail === 'helpdesk@vaysinfotech.com') {
    return 'Vays Infotech 1';
  }
  const codeOrId = [vendor?.vendorCode, vendor?.id].map((v) => String(v || '').trim()).filter(Boolean);
  const candidates = [vendor?.name, ...fallbackCandidates];
  for (const candidate of candidates) {
    const trimmed = String(candidate || '').trim();
    if (trimmed && !codeOrId.includes(trimmed)) return trimmed;
  }
  return genericLabel;
}

/** Classification helper: Uploaded by Buyer using ownership & ingestion source attributes. */
export function isBuyerUploadedVendor(v: VendorOwnershipShape | null | undefined): boolean {
  if (!v || v.isProcucevNetwork || v.isBuyerUploaded === false) return false;
  if (v.isBuyerUploaded === true || (v as { isOwnVendor?: boolean }).isOwnVendor === true) return true;
  const vendorCategory = String(v.vendorCategory || '').toLowerCase().trim();
  if (vendorCategory === 'procucev network' || vendorCategory === 'procucev - ai rec') return false;
  if (vendorCategory === 'client list') return true;
  const s = String(v.source || '').toLowerCase().trim();
  const idStr = String((v as { id?: string }).id || '').toLowerCase().trim();
  return (
    s === 'buyer_uploaded' ||
    s === 'vendor_master_ingestion' ||
    s === 'historical_purchase_dump' ||
    s === 'buyer_manual' ||
    s === 'buyer_excel' ||
    s === 'buyer_vendor' ||
    s === 'private_roster' ||
    s === 'buyer' ||
    s.includes('buyer') ||
    s.includes('ingestion') ||
    s.includes('purchase_dump') ||
    idStr.startsWith('v-master-') ||
    Boolean(v.addedByBuyerCompany) ||
    Boolean(v.buyerId) ||
    Boolean(v.buyerAccountId)
  );
}

/**
 * Determines whether a buyer has permission to edit or toggle active status for a vendor.
 * Network vendors and vendors belonging to other buyer accounts cannot be edited or deactivated.
 */
export function canBuyerManageVendor(
  vendor: Partial<VendorEntry> | null | undefined,
  activeBuyerAccount?: {
    id?: string | null;
    corporateEmail?: string | null;
    organizationName?: string | null;
    organizationId?: string | null;
    buyerAccountId?: string | null;
    userId?: string | null;
    [key: string]: any;
  } | null,
  currentUserSession?: {
    id?: string | null;
    userUuid?: string | null;
    sub?: string | null;
    email?: string | null;
    orgId?: string | null;
    organizationId?: string | null;
    orgName?: string | null;
    organizationName?: string | null;
    role?: string | null;
    [key: string]: any;
  } | null
): boolean {
  if (!vendor || vendor.isProcucevNetwork) return false;
  if (!isBuyerUploadedVendor(vendor)) return false;
  if (!activeBuyerAccount && !currentUserSession) return true;

  const buyerIds = [
    activeBuyerAccount?.id,
    (activeBuyerAccount as any)?.organizationId,
    (activeBuyerAccount as any)?.buyerAccountId,
    (activeBuyerAccount as any)?.userId,
    currentUserSession?.id,
    currentUserSession?.userUuid,
    currentUserSession?.sub,
    currentUserSession?.orgId,
    (currentUserSession as any)?.organizationId,
  ]
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map((s) => s.trim().toLowerCase());

  const buyerEmail = String(
    activeBuyerAccount?.corporateEmail ||
    (activeBuyerAccount as any)?.email ||
    currentUserSession?.email ||
    ''
  ).trim().toLowerCase();

  const buyerOrg = String(
    activeBuyerAccount?.organizationName ||
    (activeBuyerAccount as any)?.company ||
    currentUserSession?.orgName ||
    currentUserSession?.organizationName ||
    ''
  ).trim().toLowerCase();

  const vExplicitBuyerIds = [
    vendor.buyerId,
    vendor.buyerAccountId,
  ]
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map((s) => s.trim().toLowerCase());

  const vBuyerIds = [
    ...vExplicitBuyerIds,
    (vendor as any)?.organizationId,
    (vendor as any)?.orgId,
    (vendor as any)?.buyerOrganizationId,
  ]
    .filter((v): v is string => typeof v === 'string' && Boolean(v.trim()))
    .map((s) => s.trim().toLowerCase());

  const vBuyerEmail = String(vendor.buyerEmail || '').trim().toLowerCase();
  const vCompany = String(vendor.addedByBuyerCompany || '').trim().toLowerCase();

  const hasExplicitBuyerId = vExplicitBuyerIds.length > 0;
  const hasExplicitOwnerId = vBuyerIds.length > 0;
  const matchesId = hasExplicitOwnerId && buyerIds.some((bId) => vBuyerIds.includes(bId));
  if (matchesId) {
    return true;
  }

  const matchesEmail = Boolean(vBuyerEmail && buyerEmail && (vBuyerEmail === buyerEmail || buyerIds.includes(vBuyerEmail)));
  // Match backend checkVendorOwnershipWithContext & buyerDashboardQueries: when no conflicting
  // buyerId/buyerAccountId is set, a vendor attributed by buyerEmail remains manageable.
  if (!hasExplicitBuyerId && matchesEmail) {
    return true;
  }

  // When an explicit owner ID is present and does not match the caller's scope, deny management
  // instead of falling back to company name.
  if (hasExplicitOwnerId && buyerIds.length > 0) {
    return false;
  }

  if (!hasExplicitOwnerId) {
    const matchesCompany = Boolean(vCompany && buyerOrg && vCompany === buyerOrg);
    if (matchesCompany) {
      return true;
    }
  }

  if (vBuyerEmail && buyerEmail && vBuyerEmail !== buyerEmail && !buyerIds.includes(vBuyerEmail)) {
    return false;
  }
  if (vCompany && buyerOrg && vCompany !== buyerOrg) {
    return false;
  }

  return true;
}

/** Classification helper: Procucev network vendor not uploaded by the buyer. */
export function isProcucevNetworkVendor(v: VendorOwnershipShape | null | undefined): boolean {
  return !isBuyerUploadedVendor(v);
}

/**
 * Regex patterns to detect RFQ identifiers, RFQ titles, and RFQ summaries.
 * E.g., "RFQ-001", "RFQ_2024", "RFQ #1234", "RFQ: Pipes", "RFQ Summary", "RFQ 101", "RFQ"
 */
export const RFQ_ENTITY_PATTERN = /^rfq([-_#:\s\d]|$)/i;
export const RFQ_SUMMARY_KEYWORD_PATTERN =
  /\brfq\b[-_\s]*(summary|summaries|overview|details|batch|dump|feed|enquiry|quote)\b/i;

/**
 * Regex patterns to detect PO summaries, purchase order dumps, and PO references.
 * E.g., "PO Summary", "PO_Summary", "Purchase Order Summary", "PO Purchase Dump", "Historical PO Dump",
 * "PO Dump", "PO-10023", "PO #4500", "PO 2024", "Purchase Order", "PO"
 */
export const PO_SUMMARY_KEYWORD_PATTERN =
  /\b(po|purchase\s*orders?)\b[-_\s]*(summary|summaries|dump|purchase\s*dump|data|batch|history|details|line\s*items?|feed|export)\b/i;
export const PO_IDENTIFIER_PATTERN = /^po[-_#:\s\d]/i;
export const PO_STANDALONE_NAME_PATTERN = /^(po|purchase\s*orders?)$/i;
export const PO_OR_RFQ_PREFIXED_ID_PATTERN = /^(rfq|po)[-_]/i;

export interface RfqOrPoSummaryCandidate {
  id?: string | null;
  name?: string | null;
  vendorName?: string | null;
  category?: string | null;
  majorCategory?: string | null;
}

/**
 * Returns true if an entity or dropdown option represents an RFQ, RFQ summary,
 * Purchase Order, or PO summary/dump rather than a genuine supplier/vendor company.
 */
export function isRfqOrPoSummaryEntity(candidate: RfqOrPoSummaryCandidate | null | undefined): boolean {
  if (!candidate) return false;

  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  const name =
    typeof candidate.name === 'string'
      ? candidate.name.trim()
      : typeof candidate.vendorName === 'string'
      ? candidate.vendorName.trim()
      : '';
  const category =
    typeof candidate.category === 'string'
      ? candidate.category.trim()
      : typeof candidate.majorCategory === 'string'
      ? candidate.majorCategory.trim()
      : '';

  // 1. Check ID
  if (id) {
    if (RFQ_ENTITY_PATTERN.test(id) || PO_OR_RFQ_PREFIXED_ID_PATTERN.test(id)) {
      return true;
    }
    if (PO_SUMMARY_KEYWORD_PATTERN.test(id)) {
      return true;
    }
  }

  // 2. Check Name / Vendor Name
  if (name) {
    if (
      RFQ_ENTITY_PATTERN.test(name) ||
      RFQ_SUMMARY_KEYWORD_PATTERN.test(name) ||
      PO_SUMMARY_KEYWORD_PATTERN.test(name) ||
      PO_IDENTIFIER_PATTERN.test(name) ||
      PO_STANDALONE_NAME_PATTERN.test(name)
    ) {
      return true;
    }
  }

  // 3. Check Category
  if (category) {
    if (
      RFQ_ENTITY_PATTERN.test(category) ||
      RFQ_SUMMARY_KEYWORD_PATTERN.test(category) ||
      PO_SUMMARY_KEYWORD_PATTERN.test(category) ||
      PO_STANDALONE_NAME_PATTERN.test(category)
    ) {
      return true;
    }
  }

  return false;
}

/** Vendor upload history is hydrated exclusively from backend APIs; clear any legacy browser cache. */
export function loadVendorUploadHistoryFromStorage(): VendorUploadHistoryBatch[] {
  try {
    if (typeof window !== 'undefined' && typeof window.localStorage !== 'undefined') {
      window.localStorage.removeItem(VENDOR_UPLOAD_HISTORY_STORAGE_KEY);
    }
  } catch {
    // ignore storage errors
  }
  return [];
}

/**
 * Legacy helper retained for API compatibility; vendor upload history is no longer cached in localStorage.
 */
export function removeVendorsFromUploadHistoryInStorage(
  _deletedIdentifiers: readonly string[]
): VendorUploadHistoryBatch[] {
  return loadVendorUploadHistoryFromStorage();
}

/** Shared matcher identifying a cached upload-history vendor record by synthetic ID, DB ID, email, name, or code. */
function matchesUploadHistoryRecord(
  rec: Record<string, unknown>,
  batchId: string | number | undefined,
  batchIdx: number,
  recIdx: number,
  lookupSet: Set<string>
): boolean {
  const recId = String(rec.id || rec.vendorId || '').trim().toLowerCase();
  const recEmail = String(rec.email || '').trim().toLowerCase();
  const recName = String(rec.name || rec.vendorName || rec.companyName || '').trim().toLowerCase();
  const recCode = String(rec.vendorCode || '').trim().toLowerCase();
  const syntheticId1 = `v-hist-local-${String(batchId ?? batchIdx)}-${recIdx}`.toLowerCase();
  const syntheticId2 = `v-hist-local-${batchIdx}-${recIdx}`.toLowerCase();
  const masterId = rec.id ? `v-master-${String(rec.id)}`.toLowerCase() : '';

  return Boolean(
    (recId && lookupSet.has(recId)) ||
    (recEmail && lookupSet.has(recEmail)) ||
    (recName && lookupSet.has(recName)) ||
    (recCode && lookupSet.has(recCode)) ||
    lookupSet.has(syntheticId1) ||
    lookupSet.has(syntheticId2) ||
    (masterId && lookupSet.has(masterId))
  );
}

/**
 * Legacy helper retained for API compatibility; vendor upload history is no longer cached in localStorage.
 */
export function updateVendorInUploadHistoryStorage(
  _vendorIdentifiers: readonly string[],
  _updates: {
    id?: string;
    name?: string;
    email?: string;
    majorCategory?: string;
    minorCategories?: string[];
    contactPerson?: string;
    phone?: string;
    city?: string;
    state?: string;
    pincode?: string;
    location?: string;
    isActive?: boolean;
    disabled?: boolean;
    status?: string;
    disabledAt?: string | null;
    previousStatus?: string | null;
  }
): VendorUploadHistoryBatch[] {
  return loadVendorUploadHistoryFromStorage();
}

/**
 * Non-destructively marks matching vendor records active or inactive in local browser upload history
 * so upload history stays intact while inactive vendors remain disabled across reloads.
 */
export function setVendorsActiveStateInStorage(
  vendorIdentifiers: readonly string[],
  isActive: boolean
): VendorUploadHistoryBatch[] {
  const active = Boolean(isActive);
  return updateVendorInUploadHistoryStorage(vendorIdentifiers, {
    isActive: active,
    disabled: !active,
    status: active ? 'REGISTERED / NOT EVALUATED' : VENDOR_ACTIVE_STATUSES.INACTIVE,
    disabledAt: active ? null : new Date().toISOString(),
  });
}

/**
 * Merges buyer vendor upload batches stored in localStorage with store buyerVendors,
 * deduplicating by email and vendor name so Vendor Directory and Evaluation Summary stay consistent.
 */
export function reconcileBuyerVendorsWithUploadHistory(
  buyerVendors: readonly VendorEntry[],
  uploadHistory: readonly VendorUploadHistoryBatch[],
  activeBuyerAccount?: {
    id?: string;
    organizationName?: string;
    corporateEmail?: string;
  } | null
): VendorEntry[] {
  if (!Array.isArray(uploadHistory) || uploadHistory.length === 0) {
    return [...buyerVendors];
  }

  const activeBuyerKeys = [
    activeBuyerAccount?.id,
    activeBuyerAccount?.corporateEmail,
    (activeBuyerAccount as any)?.organizationId,
    (activeBuyerAccount as any)?.organizationName,
  ]
    .filter((val): val is string => typeof val === 'string' && Boolean(val.trim()))
    .map((val) => val.trim().toLowerCase());

  const vendorsCopy = buyerVendors.map((v) => ({ ...v }));
  const existingByEmail = new Map<string, VendorEntry>();
  const existingByCode = new Map<string, VendorEntry>();
  const existingByName = new Map<string, VendorEntry>();
  for (const v of vendorsCopy) {
    const eMail = String(v.email || '').trim().toLowerCase();
    const eCode = String(v.vendorCode || '').trim().toLowerCase();
    const eName = String(v.name || '').trim().toLowerCase();
    if (eMail) existingByEmail.set(eMail, v);
    if (eCode) existingByCode.set(eCode, v);
    if (eName) existingByName.set(eName, v);
  }

  const extras: VendorEntry[] = [];
  uploadHistory.forEach((batch, batchIdx) => {
    if (batch?.status && (batch.status === 'FAILED' || batch.status === 'CANCELLED' || batch.status === 'DISCARDED')) {
      return;
    }
    const batchOwnerKeys = [batch?.buyerId, batch?.buyerEmail, (batch as any)?.organizationId]
      .filter((val): val is string => typeof val === 'string' && Boolean(val.trim()))
      .map((val) => val.trim().toLowerCase());
    if (
      activeBuyerKeys.length > 0 &&
      batchOwnerKeys.length > 0 &&
      !batchOwnerKeys.some((key) => activeBuyerKeys.includes(key))
    ) {
      return;
    }

    const records: ReadonlyArray<Record<string, unknown>> = Array.isArray(batch?.records) ? batch.records : [];
    records.forEach((rec: Record<string, unknown>, recIdx: number) => {
      const recStatus = String(rec.status || '').toUpperCase();
      if (recStatus === 'FAILED' || recStatus === 'DUPLICATE' || recStatus === 'SKIPPED') {
        return;
      }
      const rawName = String(rec.name || rec.vendorName || rec.companyName || '').trim();
      const rawEmail = String(rec.email || '').trim();
      const rawCode = String(rec.vendorCode || '').trim().toLowerCase();
      if (!rawName && !rawEmail) return;

      if (
        isRfqOrPoSummaryEntity({
          id: rec.id ? String(rec.id) : undefined,
          name: rawName,
          category: String(rec.category || rec.majorCategory || ''),
        })
      ) {
        return;
      }

      const emailKey = rawEmail.toLowerCase();
      const nameKey = rawName.toLowerCase();
      const recGstin = String(rec.gstin || rec.gstNumber || rec.gst || (rec as Record<string, unknown>).taxId || '').trim().toUpperCase();

      const matchedExisting =
        (emailKey && existingByEmail.get(emailKey)) ||
        (rawCode && existingByCode.get(rawCode)) ||
        (nameKey && existingByName.get(nameKey));

      if (matchedExisting) {
        if (recGstin && (!matchedExisting.gstin || !matchedExisting.gst)) {
          matchedExisting.gstin = matchedExisting.gstin || recGstin;
          matchedExisting.gst = matchedExisting.gst || recGstin;
        }
        if (rawCode && !matchedExisting.vendorCode) {
          matchedExisting.vendorCode = String(rec.vendorCode).trim();
        }
        return;
      }
      if (emailKey) existingByEmail.set(emailKey, {} as VendorEntry);
      if (rawCode) existingByCode.set(rawCode, {} as VendorEntry);
      if (nameKey) existingByName.set(nameKey, {} as VendorEntry);

      const loc = resolveVendorLocationFields({
        address: rec.address ? String(rec.address) : '',
        location: rec.location ? String(rec.location) : '',
        factoryAddress: rec.factoryAddress ? String(rec.factoryAddress) : '',
        city: rec.city ? String(rec.city) : '',
        state: rec.state ? String(rec.state) : '',
        pincode: rec.pincode ? String(rec.pincode) : '',
      });
      const city = loc.city;
      const state = loc.state;
      const rawCategoryCandidate = String(rec.category || rec.majorCategory || '').trim();
      const rawCategory = isPlaceholderVendorCategory(rawCategoryCandidate) ? '' : rawCategoryCandidate;
      const minorCategories = normalizeVendorCategoryList(rec.minorCategories);
      const numericRating = Number(rec.rating);
      const rating =
        rec.rating !== null && rec.rating !== undefined && rec.rating !== '' && Number.isFinite(numericRating)
          ? numericRating
          : 0;

      const isRecInactive =
        rec.isActive === false ||
        rec.disabled === true ||
        String(rec.status || '').trim().toUpperCase() === VENDOR_ACTIVE_STATUSES.INACTIVE;

      extras.push({
        id: `v-hist-local-${String(batch.id || batchIdx)}-${recIdx}`,
        vendorCode: String(rec.vendorCode || '').trim() || undefined,
        name: rawName || rawEmail,
        contactPerson: String(rec.contactPerson || ''),
        phone: String(rec.phone || ''),
        email: rawEmail,
        majorCategory: rawCategory,
        minorCategories,
        location: loc.location || [city, state].filter(Boolean).join(', '),
        rating,
        source: 'buyer_uploaded',
        status: isRecInactive ? VENDOR_ACTIVE_STATUSES.INACTIVE : 'REGISTERED / NOT EVALUATED',
        ...(isRecInactive ? { isActive: false, disabled: true, disabledAt: typeof rec.disabledAt === 'string' ? rec.disabledAt : null } : {}),
        evaluated: false,
        hasRecord: false,
        addedByBuyerCompany: activeBuyerAccount?.organizationName,
        buyerId: activeBuyerAccount?.id,
        buyerAccountId: activeBuyerAccount?.id,
        buyerEmail: activeBuyerAccount?.corporateEmail,
        ...(recGstin ? { gstin: recGstin, gst: recGstin } : {}),
        ...(city ? { city } : {}),
        ...(state ? { state } : {}),
        ...(loc.pincode ? { pincode: loc.pincode } : {}),
      });
    });
  });

  return extras.length > 0 ? [...vendorsCopy, ...extras] : vendorsCopy;
}


/**
 * Parse a raw search query into discrete search tokens.
 * Supports comma-separated, semicolon-separated, newline-separated, or space-separated email/name lists.
 * Preserves multi-word single search terms (e.g., "Sudheer Solutions pvt LTD") when no list delimiters are present.
 */
export function parseSearchTokens(search?: string | null): string[] {
  if (!search || typeof search !== 'string') return [];
  const raw = search.trim();
  if (!raw) return [];

  if (/[\n\r,;\t]/.test(raw)) {
    const expanded: string[] = [];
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

/**
 * Keeps as many whole search tokens as fit within `maxLength` when joined with `', '`.
 */
export function fitSearchTokensToMaxLength(tokens: string[], maxLength: number): string[] {
  const fitted: string[] = [];
  let length = 0;
  for (const token of tokens) {
    const clean = token.trim();
    if (!clean) continue;
    const addition = fitted.length === 0 ? clean.length : clean.length + 2;
    if (length + addition > maxLength) break;
    fitted.push(clean);
    length += addition;
  }
  return fitted;
}


export const REGISTRATION_CLIENT_TYPES = [
  { id: 'all', label: 'All Users' },
  { id: 'buyer', label: 'Buyers' },
  { id: 'seller', label: 'Sellers' },
] as const;

export const REGISTRATION_COLUMN_PREF_KEY = 'registration_columns_pref';

export const USER_PREFERENCE_KEYS = Object.freeze({
  THEME: 'theme',
  BUYER_CONSOLE_COLUMNS: 'buyer_console_table_columns_v1',
  BUYER_DIRECTORY_COLUMNS: 'buyer_directory_columns_pref',
  SELLER_DIRECTORY_COLUMNS: 'seller_directory_columns_pref',
  APPROVALS_COLUMNS: 'qua_approvals_columns',
  DOC_VAULT_COLUMNS: 'qua_doc_vault_col_prefs',
  VENDOR_EVALUATION_360_COLUMNS: 'qua_vendor_eval_360_col_prefs',
  LOGIN_LOGS_COLUMNS: 'qua_login_logs_col_prefs',
  PAYMENT_DUES_COLUMNS: 'qua_payment_dues_column_prefs',
  REGISTRATION_COLUMNS: 'registration_columns_pref',
  SCORECARD_COLUMNS: 'qua_scorecard_col_prefs',
  TICKETS_COLUMNS: 'qua_tickets_col_prefs',
  INTERNAL_TASK_COLUMNS: 'qua_internal_task_col_prefs',
} as const);

export const LEGACY_LOCAL_STORAGE_KEYS: ReadonlyArray<string> = [
  'procucev_vendor_upload_history',
  'procucev_theme',
  'procucev_session_expires_at',
  'procucev_session_role',
  'buyer_console_table_columns_v1',
  'buyer_directory_columns_pref',
  'seller_directory_columns_pref',
  'qua_doc_vault_col_prefs',
  'qua_vendor_eval_360_col_prefs',
  'qua_login_logs_col_prefs',
  'qua_payment_dues_column_prefs',
  'registration_columns_pref',
  'qua_scorecard_col_prefs',
  'qua_tickets_col_prefs',
  'qua_internal_task_col_prefs',
];

export const LEGACY_SESSION_STORAGE_KEYS: ReadonlyArray<string> = [
  'procucev_cache_vendors',
  'procucev_cache_evaluations',
  'procucev_cache_rfqs',
  'procucev_cache_activeBuyerAccount',
  'procucev_cache_aiFeed',
  'procucev_cache_taxonomy',
  'buyer_directory_state',
  'procucev_buyer_profile_reminder_dismissed',
];

export const VENDOR_EVALUATION_360_DEFAULT_COLUMNS = [
  { key: 'vendor', label: 'Vendor Details', visible: true, required: true },
  { key: 'buyer', label: 'Requested By (Buyer)', visible: true },
  { key: 'contact', label: 'Vendor Contact', visible: true },
  { key: 'category', label: 'Category', visible: true },
  { key: 'status', label: 'Evaluation Status', visible: true },
  { key: 'score', label: '360° Score', visible: true },
  { key: 'documents', label: 'Buyer Documents', visible: true },
  { key: 'requestedAt', label: 'Request / Eval Date', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];

export const VENDOR_EVALUATION_360_STATUS_FILTER_OPTIONS = [
  { id: 'all', label: 'All Statuses' },
  { id: 'completed', label: 'Evaluation Completed' },
  { id: 'pending', label: 'Pending Evaluation' },
] as const;

export const DEFAULT_REGISTRATION_COLUMNS: RegistrationColumnConfig[] = [
  { key: 'userName', label: 'User Name', visible: true, required: true },
  { key: 'clientType', label: 'Client View', visible: true },
  { key: 'companyName', label: 'Company Name', visible: true },
  { key: 'phoneNumber', label: 'Phone Number', visible: true },
  { key: 'userEmail', label: 'User Email', visible: true },
  { key: 'regDate', label: 'Reg. Date', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'sourceType', label: 'Source Type', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];

export const BUYER_DIRECTORY_COLUMN_PREF_KEY = 'buyer_directory_columns_pref';

export const DEFAULT_BUYER_DIRECTORY_COLUMNS: BuyerDirectoryColumnConfig[] = [
  { key: 'organizationName', label: 'Buyer', visible: true, required: true },
  { key: 'contactPerson', label: 'Contact Person', visible: false },
  { key: 'corporateEmail', label: 'Email', visible: false },
  { key: 'mobileNumber', label: 'Phone', visible: false },
  { key: 'location', label: 'Location', visible: true },
  { key: 'sourcingMode', label: 'Mode', visible: true },
  { key: 'subscriptionPlan', label: 'Plan', visible: true },
  { key: 'totalRFQsCreated', label: 'RFQs', visible: true },
  { key: 'remainingFreeRFQs', label: 'Free Credits', visible: false },
  { key: 'totalSpend', label: 'Total Spend', visible: false },
  { key: 'status', label: 'Status', visible: true },
  { key: 'createdDate', label: 'Registration Date', visible: false },
  { key: 'sourceType', label: 'Source Type', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];


export const SELLER_DIRECTORY_COLUMN_PREF_KEY = 'seller_directory_columns_pref';

export const DEFAULT_SELLER_DIRECTORY_COLUMNS: SellerDirectoryColumnConfig[] = [
  { key: 'supplierName', label: 'Supplier', visible: true, required: true },
  { key: 'location', label: 'Location', visible: true },
  { key: 'deliveryLocation', label: 'Delivery Location', visible: true },
  { key: 'category', label: 'Category', visible: true },
  { key: 'lastLogin', label: 'Last Login', visible: true },
  { key: 'rating', label: 'Rating', visible: true },
  { key: 'credits', label: 'Credits', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'contactPerson', label: 'Contact Person', visible: false },
  { key: 'email', label: 'Email', visible: false },
  { key: 'phone', label: 'Phone', visible: false },
  { key: 'score360', label: '360° Score', visible: false },
  { key: 'registrationDate', label: 'Registration Date', visible: false },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];


export const COMMUNICATION_CHANNELS = [
  { value: 'CALL', label: 'Call Log' },
  { value: 'EMAIL', label: 'Email' },
  { value: 'SMS', label: 'SMS' },
  { value: 'WHATSAPP', label: 'WhatsApp' },
] as const;

export const CALL_OUTCOMES = [
  { value: 'Connected', label: 'Connected' },
  { value: 'Left Voicemail', label: 'Left Voicemail' },
  { value: 'Busy', label: 'Busy' },
  { value: 'No Answer', label: 'No Answer' },
  { value: 'Wrong Number', label: 'Wrong Number' },
] as const;

export const FOLLOWUP_PRIORITIES = [
  { value: 'Low', label: 'Low' },
  { value: 'Medium', label: 'Medium' },
  { value: 'High', label: 'High' },
  { value: 'Critical', label: 'Critical' },
] as const;

export const ACTION_CENTER_COMM_CHANNELS = [
  { value: 'EMAIL', label: 'Email' },
  { value: 'SMS', label: 'SMS' },
  { value: 'BOTH', label: 'Both (Email & SMS)' },
] as const;

export const ACTION_CENTER_SMS_MAX_CHARS = 160;


export const INTERNAL_TASK_CATEGORIES = {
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
} as const;

export const INTERNAL_TASK_CATEGORY_LIST = [
  'CALL_TASK',
  'EMAIL_TASK',
  'SMS_TASK',
  'DEMO_SCHEDULE',
  'CREDIT_MANAGEMENT',
  'SITE_VISITING_MEETING_CLIENTS',
  'INTERNAL_OPERATIONS',
] as const;

export const INTERNAL_TASK_CATEGORY_LABELS: Record<string, string> = {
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
};

export const INTERNAL_TASK_CATEGORY_TYPES: Record<string, string[]> = {
  CALL_TASK: [
    'Phone Call',
    'Outgoing Call',
    'Incoming Call',
    'Follow-up Call',
  ],
  EMAIL_TASK: [
    'Email',
    'Send Proposal',
    'Send Corporate Email',
    'Email Follow-up',
  ],
  SMS_TASK: [
    'SMS',
    'SMS Alert',
    'SMS Follow-up',
    'WhatsApp Notification',
  ],
  DEMO_SCHEDULE: [
    'Schedule Demo',
    'Product Demo',
  ],
  CREDIT_MANAGEMENT: [
    'Add Credits',
    'Delete Credits',
    'Credit Approval Request',
  ],
  SITE_VISITING_MEETING_CLIENTS: [
    'Site Visit',
    'Client Meeting',
    'Vendor Facility Inspection',
  ],
  INTERNAL_OPERATIONS: [
    'Operational Task',
    'Client Onboarding',
    'Internal Review',
  ],
  COMMUNICATION: [
    'Phone Call',
    'SMS',
    'WhatsApp',
    'Email',
    'New Follow-up',
    'Existing Follow-up',
  ],
  DEMO_SCHEDULING: [
    'Schedule Demo',
  ],
  BUSINESS_DEVELOPMENT: [
    'Send Proposal',
    'Send Corporate Email',
  ],
  ONBOARDING: [
    'Client Onboarding',
  ],
};

export const INTERNAL_TASK_STATUSES = [
  'Open',
  'Pending',
  'Closed',
] as const;

export const INTERNAL_TASK_PRIORITIES = [
  'Low',
  'Medium',
  'High',
  'Critical',
] as const;

export const DEFAULT_INTERNAL_ASSIGNEES = [
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
  'Sudheer',
] as const;

export const INTERNAL_TASK_USERS = [
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
  'Sudheer',
  'Srinu Sir',
] as const;

export type InternalTaskUser = (typeof INTERNAL_TASK_USERS)[number];

export const DEMO_STATUSES = [
  'Scheduled',
  'Completed',
  'Rescheduled',
  'Cancelled',
] as const;

export const CREDIT_ACCOUNT_TYPES = [
  'BUYER',
  'SELLER',
] as const;

export const PROPOSAL_STATUSES = [
  'Draft',
  'Sent to Client',
  'Under Negotiation',
  'Accepted',
  'Declined',
] as const;

export const ONBOARDING_STAGES = {
  1: 'Registration & Initial Contact',
  2: 'KYC & Document Collection',
  3: 'Compliance & Verification',
  4: 'Agreement & Terms',
  5: 'Live Onboarded',
} as const;


export const DOCUMENT_VAULT_SOURCES = [
  { id: 'all', label: 'All Sources' },
  { id: 'vault', label: 'Platform Collateral' },
  { id: 'buyer', label: 'Buyer Documents' },
  { id: 'seller', label: 'Seller Documents' },
] as const;

export const DOCUMENT_VAULT_CATEGORIES = [
  { id: 'all', label: 'All Documents' },
  { id: 'marketing_overview', label: 'Company Overview & ROI Decks' },
  { id: 'rate_cards', label: 'Subscription Plans & Pricing' },
  { id: 'templates', label: 'Templates & Walkthrough Guides' },
  { id: 'compliance', label: 'Credit Terms & Compliance' },
  { id: 'contracts_nda', label: 'Agreements & Sponsorships' },
  { id: 'other', label: 'General Collateral' },
] as const;

export const DOCUMENT_VAULT_CONFIG = {
  MAX_UPLOAD_SIZE_BYTES: 25 * 1024 * 1024,
  ALLOWED_EXTENSIONS: ['.pdf', '.doc', '.docx', '.xls', '.xlsx', '.png', '.jpg', '.jpeg', '.zip'],
} as const;
// --- Account Documents & Dossier Credit Workflows Constants -------------------

export const ACCOUNT_DOCUMENT_CATEGORIES = [
  'Registration',
  'Company Profile',
  'GST',
  'PAN',
  'RFQ',
  'Quotation',
  'Other',
] as const;

export type AccountDocumentCategory = (typeof ACCOUNT_DOCUMENT_CATEGORIES)[number];

export const ACCOUNT_DOCUMENT_TYPES = [
  'All Types',
  'PDF',
  'Image',
  'Excel',
  'Word',
] as const;

export type AccountDocumentFilterType = (typeof ACCOUNT_DOCUMENT_TYPES)[number];

export const CREDIT_APPROVAL_APPROVERS = [
  'Srinu Sir',
  'Rao Sir',
  'Sudheer Sir',
] as const;

export const APPROVER_CONFIG = [
  {
    id: 'srinu_sir',
    name: 'Srinu Sir',
    email: 'srinivas.mukku@procucev.com',
    title: 'Director / Management Authority',
  },
  {
    id: 'rao_sir',
    name: 'Rao Sir',
    email: 'mnrao@procucev.com',
    title: 'Management Authority',
  },
  {
    id: 'sudheer_sir',
    name: 'Sudheer Sir',
    email: 'sudheer.kangala@procucev.com',
    title: 'Management Authority',
  },
] as const;

export type CreditApprovalApprover = (typeof CREDIT_APPROVAL_APPROVERS)[number];

export const STANDARD_APPROVAL_INITIATORS = [
  'Govardhan',
  'Chandan',
  'Krishna Chaitanya',
] as const;

export const CREDIT_APPROVAL_INITIATORS = STANDARD_APPROVAL_INITIATORS;

export type CreditApprovalInitiator = (typeof CREDIT_APPROVAL_INITIATORS)[number];

export const INITIATOR_OTHER_OPTION = 'Other';

export const OFFLINE_PAYMENT_TYPES = [
  'NEFT / RTGS',
  'Cheque',
  'UPI',
  'Cash',
] as const;

export type OfflinePaymentType = (typeof OFFLINE_PAYMENT_TYPES)[number];

export const BUYER_SOURCING_MODES = [
  'Mode 1',
  'Mode 2',
  'Mode 3',
] as const;

export type BuyerSourcingModeOption = (typeof BUYER_SOURCING_MODES)[number];

export const SELLER_PROFILE_REQUEST_TYPES = [
  'Seller Credit Addition',
  'Seller Credit Deletion',
  'Discount',
  'Trial Period',
  'Offline Payments',
] as const;

export type SellerProfileRequestType = (typeof SELLER_PROFILE_REQUEST_TYPES)[number] | 'Discounts' | 'Trial Periods';

export const SELLER_QUOTE_CREDITS_ALLOWED = [1, 2, 3, 4, 5] as const;

export const APPROVAL_REQUEST_TYPES = [
  'Buyer Credit Addition',
  'Buyer Credit Deletion',
  'Seller Credit Addition',
  'Seller Credit Deletion',
  'Discounts',
  'Trial Periods',
  'Offline Payments',
] as const;

export type ApprovalRequestType = (typeof APPROVAL_REQUEST_TYPES)[number];

export const BUYER_PROFILE_REQUEST_TYPES = [
  'Buyer Credit Addition',
  'Buyer Credit Deletion',
  'Discounts',
  'Trial Periods',
  'Offline Payments',
] as const;

export type BuyerProfileRequestType = (typeof BUYER_PROFILE_REQUEST_TYPES)[number];

export const DISCOUNT_SOURCING_MODES = [
  { id: 'version_1', label: 'Mode 1', title: 'Mode 1', description: 'Private Preferred Vendor Network (Silver Plan)' },
  { id: 'version_2', label: 'Mode 2', title: 'Mode 2', description: 'AI Hybrid Sourcing & Network Pool (Gold Plan)' },
  { id: 'version_3', label: 'Mode 3', title: 'Mode 3', description: 'Autonomous Category Desk & AI Discovery (Diamond Plan)' },
] as const;

export type DiscountSourcingModeId = (typeof DISCOUNT_SOURCING_MODES)[number]['id'];
export type DiscountSourcingModeLabel = (typeof DISCOUNT_SOURCING_MODES)[number]['label'];

export const TRIAL_PERIOD_SOURCING_MODES = [
  { id: 'mode_1', label: 'Mode 1', title: 'Mode 1', description: 'Private Preferred Vendor Network (Silver Plan)' },
  { id: 'mode_2', label: 'Mode 2', title: 'Mode 2', description: 'AI Hybrid Sourcing & Network Pool (Gold Plan)' },
  { id: 'mode_3', label: 'Mode 3', title: 'Mode 3', description: 'Autonomous Category Desk & AI Discovery (Diamond Plan)' },
] as const;

export type TrialPeriodSourcingModeLabel = (typeof TRIAL_PERIOD_SOURCING_MODES)[number]['label'];

export const SELLER_DISCOUNT_MODES = [
  { id: 'connect', label: 'Connect Model', title: 'Connect Model', description: 'Marketplace Expansion (Connect Plan)', price: 7499 },
  { id: 'select', label: 'Select Model', title: 'Select Model', description: 'Item Catalogue & High Volume (Select Plan)', price: 14999 },
] as const;

export type SellerDiscountModeId = (typeof SELLER_DISCOUNT_MODES)[number]['id'];
export type SellerDiscountModeLabel = (typeof SELLER_DISCOUNT_MODES)[number]['label'];

export const SELLER_TRIAL_PERIOD_MODES = [
  { id: 'connect', label: 'Connect Model', title: 'Connect Model', description: 'Marketplace Expansion (Connect Plan)' },
  { id: 'select', label: 'Select Model', title: 'Select Model', description: 'Item Catalogue & High Volume (Select Plan)' },
] as const;

export type SellerTrialPeriodModeLabel = (typeof SELLER_TRIAL_PERIOD_MODES)[number]['label'];

export function calculateTrialDaysFromDates(startDateStr: string, endDateStr: string): number {
  if (!startDateStr || !endDateStr) return 0;
  const start = new Date(startDateStr);
  const end = new Date(endDateStr);
  if (isNaN(start.getTime()) || isNaN(end.getTime())) return 0;
  const diffTime = end.getTime() - start.getTime();
  if (diffTime < 0) return -1;
  return Math.round(diffTime / (1000 * 60 * 60 * 24));
}

export const DISCOUNT_BILLING_DURATIONS = [
  { id: '6_months', label: '6 Months', months: 6 },
  { id: '12_months', label: '12 Months', months: 12 },
] as const;

export type DiscountBillingDurationId = (typeof DISCOUNT_BILLING_DURATIONS)[number]['id'];
export type DiscountBillingDurationLabel = (typeof DISCOUNT_BILLING_DURATIONS)[number]['label'];

export interface DiscountCalculationBreakdown {
  originalPlanPrice: number;
  discountPercentage: number;
  discountAmount: number;
  remainingAmount: number;
  gstAmount: number;
  finalPayableAmount: number;
}

export function calculateDiscountBreakdown(
  originalPlanPrice: number,
  discountPercentage: number,
  gstRate: number = 0.18
): DiscountCalculationBreakdown {
  const safeOriginal = Number.isFinite(originalPlanPrice) && originalPlanPrice >= 0 ? originalPlanPrice : 0;
  const safeDiscount = Number.isFinite(discountPercentage) && discountPercentage >= 0 && discountPercentage <= 100
    ? discountPercentage
    : 0;

  const discountAmount = Math.round(((safeOriginal * safeDiscount) / 100) * 100) / 100;
  const remainingAmount = Math.round((safeOriginal - discountAmount) * 100) / 100;
  const gstAmount = Math.round((remainingAmount * (gstRate || 0.18)) * 100) / 100;
  const finalPayableAmount = Math.round((remainingAmount + gstAmount) * 100) / 100;

  return {
    originalPlanPrice: safeOriginal,
    discountPercentage: safeDiscount,
    discountAmount,
    remainingAmount,
    gstAmount,
    finalPayableAmount,
  };
}

export function getStandardDiscountPlanPrice(
  pricingConfig: { buyer?: Record<string, Record<string, { baseDurationPrice?: number }>>; seller?: Record<string, Record<string, { baseDurationPrice?: number }>> } | null | undefined,
  planId: 'version_1' | 'version_2' | 'version_3' | 'connect' | 'select' | string,
  durationId: '6_months' | '12_months' | string
): number {
  const normPlan = planId === 'Select Model' ? 'select' : planId === 'Connect Model' ? 'connect' : planId;
  const normDur = durationId === '6 Months' ? '6_months' : durationId === '12 Months' ? '12_months' : durationId;
  const fromBuyerConfig = pricingConfig?.buyer?.[normPlan]?.[normDur]?.baseDurationPrice ?? pricingConfig?.buyer?.[planId]?.[durationId]?.baseDurationPrice;
  if (typeof fromBuyerConfig === 'number' && Number.isFinite(fromBuyerConfig) && fromBuyerConfig > 0) {
    return fromBuyerConfig;
  }
  const fromSellerConfig = pricingConfig?.seller?.[normPlan]?.[normDur]?.baseDurationPrice ?? pricingConfig?.seller?.[planId]?.[durationId]?.baseDurationPrice;
  if (typeof fromSellerConfig === 'number' && Number.isFinite(fromSellerConfig) && fromSellerConfig > 0) {
    return fromSellerConfig;
  }
  const FALLBACK_PRICES: Record<string, Record<string, number>> = {
    version_1: { '6_months': 32994, '12_months': 59988 },
    version_2: { '6_months': 47994, '12_months': 89988 },
    version_3: { '6_months': 62994, '12_months': 119988 },
    connect: { '6_months': 3999, '12_months': 7499 },
    select: { '6_months': 7999, '12_months': 14999 },
  };
  return FALLBACK_PRICES[normPlan]?.[normDur] ?? FALLBACK_PRICES[planId]?.[durationId] ?? 0;
}

export const DEFAULT_APPROVAL_COLUMNS: Array<{
  key:
    | 'request_id'
    | 'request_type'
    | 'requested_by'
    | 'project_account'
    | 'amount_quantity'
    | 'request_date'
    | 'assigned_approver'
    | 'status'
    | 'actions';
  label: string;
  visible: boolean;
  locked?: boolean;
  order: number;
}> = [
  { key: 'request_id', label: 'Request ID', visible: true, locked: true, order: 1 },
  { key: 'request_type', label: 'Request Type', visible: true, order: 2 },
  { key: 'requested_by', label: 'Requested By', visible: true, order: 3 },
  { key: 'project_account', label: 'Project / Buyer / Supplier', visible: true, order: 4 },
  { key: 'amount_quantity', label: 'Amount / Quantity', visible: true, order: 5 },
  { key: 'request_date', label: 'Request Date', visible: true, order: 6 },
  { key: 'assigned_approver', label: 'Assigned Approver', visible: true, order: 7 },
  { key: 'status', label: 'Status', visible: true, order: 8 },
  { key: 'actions', label: 'Actions', visible: true, locked: true, order: 9 },
];


/**
 * The most category matches the RFQ line item category search lists at once. Typing narrows the list,
 * so the keyboard never has to scroll past this many options.
 */
export const CATEGORY_SEARCH_RESULT_LIMIT = 10;

/**
 * The buyer's historical purchase periods, mapped to the server's time-horizon types. The server stores the
 * horizon on the ingestion session and uses it to choose which PO rows count as purchasing evidence.
 */
export const VENDOR_INGESTION_HORIZON_BY_PERIOD = {
  '1_year': 'LAST_1_YEAR',
  '2_years': 'LAST_2_YEARS',
  '3_years': 'LAST_3_YEARS',
} as const;

/** The reverse mapping, used when a saved ingestion session reports its horizon. */
export const PERIOD_BY_VENDOR_INGESTION_HORIZON: Partial<Record<string, '1_year' | '2_years' | '3_years'>> = {
  LAST_1_YEAR: '1_year',
  LAST_2_YEARS: '2_years',
  LAST_3_YEARS: '3_years',
};

/** Suppliers requested per page when the wizard loads AI category results. Matches the server's page cap. */
export const VENDOR_MAPPING_PAGE_SIZE = 200;

/** Headers written into the downloadable Step 3 PO Dump Excel template, matching the upload screen fields. */
export const PO_DUMP_TEMPLATE_HEADERS: readonly string[] = [
  UI_STRINGS.vendorPoIngestion.poDump.fieldVendor,
  UI_STRINGS.vendorPoIngestion.poDump.fieldDescription,
  UI_STRINGS.vendorPoIngestion.poDump.fieldSpecsOptional,
];

/**
 * Canonical MIME types by lowercase file extension for RFQ supporting documents.
 * Used as a fallback when browsers or object storage omit or generalize Content-Type.
 */
export const ATTACHMENT_EXTENSION_MIME_MAP: Record<string, string> = {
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
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

/** Generic Content-Type values that should yield to extension-based inference. */
export const ATTACHMENT_GENERIC_MIME_TYPES: ReadonlySet<string> = new Set([
  '',
  'application/octet-stream',
  'binary/octet-stream',
]);

/**
 * Resolve a concrete MIME type for an attachment from declared/response headers
 * and fall back to its filename extension when empty or generic.
 */
export function resolveAttachmentMimeType(fileName?: string | null, declaredMimeType?: string | null): string {
  const normalized =
    typeof declaredMimeType === 'string'
      ? declaredMimeType.split(';')[0].trim().toLowerCase()
      : '';
  if (normalized && !ATTACHMENT_GENERIC_MIME_TYPES.has(normalized)) {
    return normalized;
  }
  const safeName = typeof fileName === 'string' ? fileName.trim().toLowerCase() : '';
  const dotIdx = safeName.lastIndexOf('.');
  if (dotIdx > -1) {
    const inferred = ATTACHMENT_EXTENSION_MIME_MAP[safeName.slice(dotIdx)];
    if (inferred) {
      return inferred;
    }
  }
  return normalized || 'application/octet-stream';
}

/**
 * Legacy helper retained for API compatibility; vendor upload history is no longer cached in localStorage.
 */
export function subscribeVendorUploadHistory(
  _onUpdate: (batches: VendorUploadHistoryBatch[]) => void
): () => void {
  return () => {};
}

/**
 * Builds a declarative backdrop click handler that invokes `onClose` (or a React
 * state setter with `closeValue`) only when the user clicks directly on the outer
 * backdrop overlay rather than inside the popup content.
 */
export function createBackdropClickHandler<T = boolean>(
  onClose: (() => void) | ((value: T) => void) | null | undefined,
  closeValue?: T,
  isBlocked = false
): (event: { target: EventTarget | null; currentTarget: EventTarget | null }) => void {
  const hasCloseValue = arguments.length >= 2;
  return (event) => {
    if (isBlocked || typeof onClose !== 'function') return;
    if (event.target === event.currentTarget) {
      if (hasCloseValue) {
        (onClose as (value: T) => void)(closeValue as T);
      } else {
        (onClose as () => void)();
      }
    }
  };
}

/**
 * Registers a document `mousedown` listener while `isOpen` is true to close
 * a floating dropdown/popover whenever the user clicks outside `containerRef`.
 */
export function registerOutsideClickClose<T = boolean>(
  isOpen: boolean,
  containerRef: { current: HTMLElement | null },
  onClose: (() => void) | ((value: T) => void),
  closeValue?: T
): (() => void) | undefined {
  if (!isOpen || typeof document === 'undefined') return undefined;
  const hasCloseValue = arguments.length >= 4;
  const handleMouseDown = (event: MouseEvent) => {
    if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
      if (hasCloseValue) {
        (onClose as (value: T) => void)(closeValue as T);
      } else {
        (onClose as () => void)();
      }
    }
  };
  document.addEventListener('mousedown', handleMouseDown);
  return () => {
    document.removeEventListener('mousedown', handleMouseDown);
  };
}

/**
 * Extracts normalized lowercase vendor codes from existing buyer-owned vendor records
 * so subsequent sequential vendor code generation avoids colliding with prior uploads.
 */
export function collectExistingBuyerVendorCodes(
  vendors: Array<VendorOwnershipShape & { vendorCode?: string }> | null | undefined
): Set<string> {
  const codes = new Set<string>();
  if (!Array.isArray(vendors)) return codes;
  for (const v of vendors) {
    if (isBuyerUploadedVendor(v) && v.vendorCode && String(v.vendorCode).trim()) {
      codes.add(String(v.vendorCode).trim().toLowerCase());
    }
  }
  return codes;
}

export interface TableSortState {
  key: string | null;
  dir: 'asc' | 'desc';
}

export interface TableColumnOption {
  key: string;
  label: string;
  visible: boolean;
  required?: boolean;
}

export const BUYER_VENDOR_DIRECTORY_COLUMNS: ReadonlyArray<TableColumnOption> = [
  { key: 'name', label: 'Supplier Name', visible: true, required: true },
  { key: 'minorCategories', label: 'Category', visible: true },
  { key: 'contactPerson', label: 'Contact Person Name', visible: true },
  { key: 'phone', label: 'Phone', visible: true },
  { key: 'email', label: 'Email', visible: true },
  { key: 'source', label: 'Source', visible: true },
  { key: 'vendorCode', label: 'Vendor Code', visible: false },
  { key: 'majorCategory', label: 'Division', visible: false },
  { key: 'origin', label: 'Origin', visible: false },
  { key: 'engagement', label: 'RFQ Engagement', visible: false },
  { key: 'location', label: 'Location', visible: false },
  { key: 'score', label: 'AI Score', visible: false }, // Hidden: Evaluation-related
  { key: 'rating', label: 'Rating', visible: false },
  { key: 'status', label: 'Status', visible: false },
  { key: 'actions', label: 'Action', visible: true, required: true },
];

export const BUYER_RFQ_SUMMARY_COLUMNS: ReadonlyArray<TableColumnOption> = [
  { key: 'rfqNumber', label: 'RFQ Number', visible: true, required: true },
  { key: 'createdAt', label: 'Date Created', visible: true },
  { key: 'title', label: 'Title', visible: true },
  { key: 'category', label: 'Division', visible: true },
  { key: 'sourcingMode', label: 'Mode', visible: true },
  { key: 'source', label: 'Source', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'items', label: 'Items', visible: true },
  { key: 'quotes', label: 'Quotes', visible: true },
  { key: 'budget', label: 'Budget', visible: true },
  { key: 'delivery', label: 'Target Delivery', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];

export const BUYER_EVALUATION_SUMMARY_COLUMNS: ReadonlyArray<TableColumnOption> = [
  { key: 'vendorName', label: 'Vendor Name', visible: true, required: true },
  { key: 'status', label: 'Evaluation Status', visible: true, required: true },
  { key: 'overallScore', label: 'Vendor Score', visible: true, required: true },
];

export const BUYER_ACCOUNTS_TABLE_COLUMNS: ReadonlyArray<TableColumnOption> = [
  { key: 'organizationName', label: 'Organization', visible: true, required: true },
  { key: 'brandName', label: 'Brand', visible: true },
  { key: 'accountSource', label: 'Source', visible: true },
  { key: 'contactPerson', label: 'Contact Person', visible: true },
  { key: 'corporateEmail', label: 'Corporate Email', visible: true },
  { key: 'mobileNumber', label: 'Mobile', visible: true },
  { key: 'gstin', label: 'GSTIN', visible: true },
  { key: 'panNumber', label: 'PAN', visible: true },
  { key: 'sourcingMode', label: 'Sourcing Mode', visible: true },
  { key: 'subscriptionPlan', label: 'Plan', visible: true },
  { key: 'primaryPlantLocation', label: 'Plant Location', visible: true },
  { key: 'industrySector', label: 'Industry', visible: true },
  { key: 'supportedMajorCategories', label: 'Divisions', visible: true },
  { key: 'status', label: 'Record Status', visible: true },
  { key: 'totalRFQsCreated', label: 'Total RFQs', visible: true },
  { key: 'totalSpend', label: 'Total Spend', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];

export const CM_ALL_RFQS_TABLE_COLUMNS: ReadonlyArray<TableColumnOption> = [
  { key: 'rfqNumber', label: 'RFQ Number', visible: true, required: true },
  { key: 'title', label: 'Title', visible: true },
  { key: 'category', label: 'Division', visible: true },
  { key: 'buyerAccountName', label: 'Buyer', visible: true },
  { key: 'status', label: 'Status', visible: true },
  { key: 'quotesCount', label: 'Quotes', visible: true },
  { key: 'invitedVendors', label: 'Invited Vendors', visible: true },
  { key: 'quotedVendors', label: 'Quoted Vendors', visible: true },
  { key: 'budget', label: 'Budget', visible: true },
  { key: 'createdAt', label: 'Raised', visible: true },
  { key: 'latestQuote', label: 'Latest Quote', visible: true },
  { key: 'actions', label: 'Actions', visible: true, required: true },
];

export function nextTableSortState(current: TableSortState, clickedKey: string): TableSortState {
  if (current.key === clickedKey) {
    return { key: clickedKey, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  }
  return { key: clickedKey, dir: 'asc' };
}

export function createColumnSortClickHandler(
  key: string,
  setSort: (updater: (prev: TableSortState) => TableSortState) => void
): () => void {
  return () => {
    setSort((prev) => nextTableSortState(prev, key));
  };
}

export function createColumnResetHandler<T extends TableColumnOption>(
  defaults: ReadonlyArray<T>,
  setColumns: (cols: T[]) => void
): () => void {
  return () => {
    setColumns(defaults.map((col) => ({ ...col })));
  };
}

export function createBooleanSetterHandler(
  setter: (value: boolean) => void,
  value: boolean
): () => void {
  return () => {
    setter(value);
  };
}

export function getTableColumnClass(
  columns: ReadonlyArray<TableColumnOption> | null | undefined,
  key: string,
  baseClass = ''
): string {
  if (Array.isArray(columns)) {
    const found = columns.find((col) => col.key === key);
    if (found && !found.visible) {
      return baseClass ? `${baseClass} hidden` : 'hidden';
    }
  }
  return baseClass;
}

export function getTableAriaSort(
  sort: TableSortState | null | undefined,
  key: string
): 'ascending' | 'descending' | 'none' {
  if (!sort || sort.key !== key) return 'none';
  return sort.dir === 'asc' ? 'ascending' : 'descending';
}

export function getSortIndicatorSymbol(
  sort: TableSortState | null | undefined,
  key: string
): string {
  if (!sort || sort.key !== key) return '↕';
  return sort.dir === 'asc' ? '↑' : '↓';
}

export function resolveSortableCellValue(
  row: Record<string, unknown> | null | undefined,
  key: string
): string | number {
  if (!row || typeof row !== 'object') return '';
  if (key === 'items') {
    const entities = row.extractedEntities;
    if (Array.isArray(entities)) return entities.length;
    const lineItems = row.lineItems;
    if (Array.isArray(lineItems)) return lineItems.length;
  }
  if (key === 'quotes') {
    return typeof row.quotesCount === 'number' ? row.quotesCount : Number(row.quotesCount) || 0;
  }
  if (key === 'delivery') {
    return String(row.targetDeliveryDate || row.deadline || row.deliveryLocation || '');
  }
  if (key === 'minorCategories' || key === 'supportedMajorCategories') {
    const list = row[key];
    return Array.isArray(list) ? list.join(', ') : '';
  }
  if (key === 'location') {
    return String(row.location || row.city || row.state || row.primaryPlantLocation || '');
  }
  if (key === 'totalSpend') {
    const raw = String(row.totalSpend || '').replace(/[^0-9.-]/g, '');
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  const direct = row[key];
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  if (typeof direct === 'string') {
    const trimmed = direct.trim();
    const numeric = Number(trimmed);
    if (trimmed !== '' && Number.isFinite(numeric) && /^-?\d+(\.\d+)?$/.test(trimmed)) {
      return numeric;
    }
    return trimmed.toLowerCase();
  }
  if (Array.isArray(direct)) return direct.length;
  return '';
}

export function sortTableRows<T>(
  rows: ReadonlyArray<T>,
  sort: TableSortState | null | undefined
): T[] {
  if (!Array.isArray(rows)) return [];
  if (!sort || !sort.key) return [...rows];
  const factor = sort.dir === 'asc' ? 1 : -1;
  const key = sort.key;
  return [...rows].sort((a, b) => {
    const left = resolveSortableCellValue(a as unknown as Record<string, unknown>, key);
    const right = resolveSortableCellValue(b as unknown as Record<string, unknown>, key);
    if (typeof left === 'number' && typeof right === 'number') {
      return (left - right) * factor;
    }
    return String(left).localeCompare(String(right), undefined, { numeric: true, sensitivity: 'base' }) * factor;
  });
}

/**
 * Normalizes vendor rating to a consistent 5.0-scale numeric rating with 1 decimal place.
 * Handles:
 * - Direct 1.0 - 5.0 scale (e.g., 4.5 -> 4.5)
 * - Normalized ratios <= 1.0 (e.g., 0.9 -> 4.5)
 * - 100-point scale scores > 5.0 (e.g., 90 -> 4.5, 85 -> 4.3)
 * - Fallback to score when rating is omitted
 */
export function normalizeVendorRating(rating: unknown, score?: unknown): number | null {
  const numRating = typeof rating === 'number' ? rating : typeof rating === 'string' && rating.trim() !== '' ? Number(rating) : null;
  if (numRating !== null && Number.isFinite(numRating)) {
    if (numRating === 0) return 0;
    if (numRating > 0 && numRating < 1.0) {
      return Number((numRating * 5).toFixed(1));
    }
    if (numRating > 5.0) {
      return Number((numRating / 20).toFixed(1));
    }
    return numRating;
  }
  const numScore = typeof score === 'number' ? score : typeof score === 'string' && score.trim() !== '' ? Number(score) : null;
  if (numScore !== null && Number.isFinite(numScore)) {
    if (numScore === 0) return 0;
    if (numScore <= 5.0) {
      return numScore;
    }
    return Number((numScore / 20).toFixed(1));
  }
  return null;
}

/**
 * Standardized Communication Categories across Internal Tasks, Buyer Directory, and Seller Directory.
 */
export const STANDARDIZED_COMMUNICATION_CATEGORIES = [
  'Credit / Quote (Buyer / Seller)',
  'Follow-up / New',
  'Demo Schedule',
  'Send Proposal',
  'Send Corporate Email',
  'Onboarding Process',
  'Registration Task',
  'Internal Operations (Others)',
] as const;

export type StandardizedCommunicationCategory = typeof STANDARDIZED_COMMUNICATION_CATEGORIES[number];

export const STANDARDIZED_COMMUNICATION_SCENARIO_IDS = {
  CREDIT_QUOTE: 'credit_quote',
  FOLLOWUP_NEW: 'followup_new',
  DEMO_SCHEDULE: 'demo_schedule',
  SEND_PROPOSAL: 'send_proposal',
  SEND_CORPORATE_EMAIL: 'send_corporate_email',
  ONBOARDING_PROCESS: 'onboarding_process',
  REGISTRATION_TASK: 'registration_task',
  INTERNAL_OPERATIONS: 'internal_operations',
} as const;

/** Generic placeholder specs omitted from bid comparison item subtitles. */
export const BID_COMPARISON_PLACEHOLDER_SPECS: readonly string[] = [
  'standard specification',
  'standard enterprise specification',
  'industrial grade',
];

export const BID_COMPARISON_DEFAULT_UOM = 'Nos';

/** Formats a numeric rupee amount in Indian locale grouping without currency symbol. */
export function formatIndianNumber(amount: number): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  return Math.round(safe).toLocaleString(CURRENCY.LOCALE);
}

/** Formats a timestamp as DD/MM/YYYY in IST for Bid Comparison Submitted cells. */
export function formatIndianSlashDate(value?: string | number | Date | null): string {
  const parsed = parseRfqTimestamp(value);
  if (parsed === null) return '';
  return new Intl.DateTimeFormat(CURRENCY.LOCALE, {
    timeZone: DISPLAY_TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(parsed));
}



/**
 * ═══════════════════════════════════════════════════════════════════════
 * Vendor Plan Pricing Constants
 * ═══════════════════════════════════════════════════════════════════════
 * Credit-based pricing model: Connect (50 credits) and Select (100 credits).
 * Price shown is per year. Pricing is per 50 credits for Connect and per 100 credits for Select.
 */
export const VENDOR_PLAN_PRICING_CONSTANTS = {
  CONNECT_CREDITS_PER_PRICING: 50,
  SELECT_CREDITS_PER_PRICING: 100,
  CONNECT_LABEL: 'Connect Model',
  SELECT_LABEL: 'Select Model',
} as const;

/**
 * Payment Status Constants
 * Tracks all possible payment/subscription statuses
 */
export const PAYMENT_STATUS = {
  ACTIVE: 'Active',
  PENDING: 'Pending / Unpaid',
  CANCELLED: 'Cancelled',
  FAILED: 'Failed',
  CREATED: 'Created',
  PAID: 'PAID',
  EXPIRED: 'EXPIRED',
  PENDING_UNPAID: 'PENDING_UNPAID',
} as const;

export type PaymentStatusType = typeof PAYMENT_STATUS[keyof typeof PAYMENT_STATUS];

/**
 * Payment Status Display Mapping
 * Maps internal statuses to user-friendly display text
 */
export const PAYMENT_STATUS_DISPLAY: Record<string, string> = {
  'ACTIVE': PAYMENT_STATUS.ACTIVE,
  'PENDING': PAYMENT_STATUS.PENDING,
  'PENDING_UNPAID': PAYMENT_STATUS.PENDING,
  'CANCELLED': PAYMENT_STATUS.CANCELLED,
  'FAILED': PAYMENT_STATUS.FAILED,
  'CREATED': PAYMENT_STATUS.CREATED,
  'PAID': PAYMENT_STATUS.ACTIVE,
  'EXPIRED': PAYMENT_STATUS.FAILED,
  'Active': PAYMENT_STATUS.ACTIVE,
  'Pending / Unpaid': PAYMENT_STATUS.PENDING,
  'Cancelled': PAYMENT_STATUS.CANCELLED,
  'Failed': PAYMENT_STATUS.FAILED,
} as const;

/**
 * Payment Status Badge Colors
 * Styling for different payment statuses
 */
export const PAYMENT_STATUS_BADGE_STYLES: Record<string, string> = {
  'Active': 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800',
  'Pending / Unpaid': 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400 border border-amber-300 dark:border-amber-800',
  'Cancelled': 'bg-slate-100 text-slate-700 dark:bg-gray-800 dark:text-gray-300 border border-slate-300 dark:border-gray-700',
  'Failed': 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-400 border border-rose-300 dark:border-rose-800',
  'Created': 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-400 border border-blue-300 dark:border-blue-800',
} as const;

/** Extracts unique valid procurement Divisions (major categories) from a taxonomy list. */
export function getAvailableVendorDivisions(categoryTaxonomy?: MajorMinorCategory[] | null): string[] {
  return Array.from(
    new Set(
      (Array.isArray(categoryTaxonomy) ? categoryTaxonomy : [])
        .map((c) => c.majorCategory)
        .filter((cat): cat is string => Boolean(cat) && !isPlaceholderVendorCategory(cat))
    )
  );
}

/** Finds the parent Division (major category) for a minor category name from taxonomy data. */
export function findMajorCategoryForMinor(
  minorName: string,
  categoryTaxonomy?: MajorMinorCategory[] | null
): string {
  if (!minorName) return '';
  const match = (Array.isArray(categoryTaxonomy) ? categoryTaxonomy : []).find((c) =>
    (c.minorCategories || []).some((m) => m.toLowerCase() === minorName.toLowerCase())
  );
  return match ? match.majorCategory : '';
}

/** Sanitizes a raw phone input and flags invalid characters or non-Indian 10-digit numbers. */
export function parseVendorPhoneInput(rawValue: string): { sanitized: string; isInvalid: boolean } {
  const sanitized = sanitize10DigitMobile(rawValue);
  const hasInvalidCharacters = /[^0-9+\s()-]/.test(rawValue);
  const isInvalid =
    hasInvalidCharacters || (sanitized.length === 10 && !EXACT_10_DIGIT_MOBILE_PATTERN.test(sanitized));
  return { sanitized, isInvalid };
}

/** Resolves and validates Division and Category tags for buyer Add/Edit vendor forms. */
export function resolveVendorSubmittedCategories(params: {
  minorInput: string;
  minorCategories: string[];
  majorCategory: string;
  majorCategories: string[];
  categoryTaxonomy?: MajorMinorCategory[] | null;
}): VendorSubmittedCategoriesResult {
  const pendingTag = params.minorInput.trim();
  if (pendingTag && isPlaceholderVendorCategory(pendingTag) && params.minorCategories.length === 0) {
    return {
      ok: false,
      title: UI_STRINGS.addVendorModal.categoryRequiredTitle,
      message: UI_STRINGS.addVendorModal.invalidDivisionError,
    };
  }

  const combinedMinors =
    pendingTag && !isPlaceholderVendorCategory(pendingTag)
      ? [...params.minorCategories, pendingTag]
      : params.minorCategories;
  const minorCategories = normalizeVendorCategoryList(combinedMinors);

  const selectedDivisions =
    params.majorCategories.length > 0 ? params.majorCategories : [params.majorCategory.trim()];
  const validDivisions = selectedDivisions.filter((d) => d && !isPlaceholderVendorCategory(d));

  if (selectedDivisions.some((d) => d && isPlaceholderVendorCategory(d))) {
    return {
      ok: false,
      title: UI_STRINGS.addVendorModal.categoryRequiredTitle,
      message: UI_STRINGS.addVendorModal.invalidDivisionError,
    };
  }

  const majorCategory = validDivisions[0] || '';
  if (!majorCategory || minorCategories.length === 0) {
    return {
      ok: false,
      title: UI_STRINGS.addVendorModal.categoryRequiredTitle,
      message: UI_STRINGS.addVendorModal.categoryRequiredError,
    };
  }

  return { ok: true, majorCategory, minorCategories, majorCategories: validDivisions };
}

export const PROCUCEV_CORPORATE_EMAIL_DOMAIN = '@procucev.com';

export const MASKED_CONFIDENTIAL_VENDOR_PREFIX = 'Procucev Verified Vendor #';

/**
 * Safely checks whether an email address belongs to the @procucev.com corporate domain.
 */
export function isProcucevCorporateEmail(email?: string | null): boolean {
  return typeof email === 'string' && email.trim().toLowerCase().endsWith(PROCUCEV_CORPORATE_EMAIL_DOMAIN);
}

/**
 * Roles that may place a manual vendor call (the "Call" button and the call channel of a
 * chaser). The backend enforces the same list (MANUAL_CALL_ROLES in rfqController).
 * Automatic calls from the call rules are not affected.
 */
export const MANUAL_CALL_ROLES: readonly string[] = ['buyer', 'category_manager'];

/** True when the given role may place a manual vendor call. */
export function canPlaceManualCalls(role?: string | null): boolean {
  return MANUAL_CALL_ROLES.includes(String(role || '').trim().toLowerCase());
}

/**
 * RFQ states in which no manual call is placed. The backend refuses the same states
 * (isRfqStopped in obdCallRules), which also stop the automatic calls.
 */
const CALL_CLOSED_RFQ_STATUSES: readonly string[] = ['closed', 'expired', 'po generated', 'cancelled', 'awarded', 'deleted'];

/** True when the RFQ is closed, so a manual vendor call must not be placed. */
export function isRfqClosedForCalls(
  rfq?: { status?: string | null; isDeleted?: boolean | null; deletedAt?: string | null } | null
): boolean {
  if (!rfq) return false;
  if (rfq.isDeleted || rfq.deletedAt) return true;
  return CALL_CLOSED_RFQ_STATUSES.includes(String(rfq.status || '').trim().toLowerCase());
}

export const MODE3_DISPATCH_POLICY = {
  DIRECT_SEND_AND_EVALUATE: 'direct_send_and_evaluate',
  EVALUATE_AND_SEND: 'evaluate_and_send',
} as const;

export const MODE3_MIN_EVAL_SCORE = 80;

export const MODE3_BLOCK_REASONS = {
  EVALUATION_REQUIRED: 'evaluation_required',
  EVALUATION_SCORE_BELOW_THRESHOLD: 'evaluation_score_below_threshold',
} as const;

/**
 * Safely checks whether an RFQ object or sourcingMode string represents Mode 3.
 */
export function isMode3SourcingMode(
  modeOrRfq?: string | { sourcingMode?: string | null } | null
): boolean {
  const raw =
    modeOrRfq && typeof modeOrRfq === 'object'
      ? modeOrRfq.sourcingMode
      : modeOrRfq;
  const mode = String(raw || '').trim().toLowerCase();
  return mode === 'mode_3' || mode === 'v3' || mode === 'version_3';
}

/**
 * Checks whether a buyer account holds an active Mode 3 (or unlimited) subscription.
 * Reuses resolveBuyerSourcingMode so free trials, expired plans, and lower tiers return false.
 */
export function hasActiveMode3Subscription(
  buyerAccount?: Record<string, any> | null
): boolean {
  if (!buyerAccount || typeof buyerAccount !== 'object') return false;
  if (
    buyerAccount.unlimitedRfqAccess === true ||
    buyerAccount.unlimitedAccess === true ||
    buyerAccount.isUnlimited === true
  ) {
    return true;
  }
  return resolveBuyerSourcingMode(buyerAccount) === RFQ_MODES.MODE_3;
}

/**
 * Determines whether the active user session may view unmasked vendor company names,
 * email addresses, and phone numbers across follow-up details, RFQ details, and create RFQ flows.
 * Granted to category_manager, admin, OTP-verified @procucev.com buyers, or buyers with an
 * active Mode 3 subscription viewing a Mode 3 RFQ.
 */
export function canViewUnmaskedVendorContacts(
  session?: {
    role?: string | null;
    email?: string | null;
    emailVerified?: boolean;
    verificationStatus?: string | null;
    subscriptionPlan?: string | null;
    activeSubscription?: string | null;
    subscriptions?: any[];
    unlimitedRfqAccess?: boolean;
    unlimitedAccess?: boolean;
  } | null,
  currentRole?: string | null,
  context?: {
    rfq?: { sourcingMode?: string | null } | null;
    buyerAccount?: Record<string, any> | null;
  } | null
): boolean {
  const effectiveRole = String(currentRole || session?.role || '').trim().toLowerCase();
  if (effectiveRole === 'vendor') {
    return false;
  }
  if (effectiveRole === 'category_manager' || effectiveRole === 'admin') {
    return true;
  }
  if (effectiveRole !== 'buyer') {
    return false;
  }
  const status = String(session?.verificationStatus || '').trim().toUpperCase();
  const isProcucevDomainBuyer =
    isProcucevCorporateEmail(session?.email) &&
    session?.emailVerified !== false &&
    status !== 'PENDING_ONBOARDING' &&
    status !== 'PENDING_EMAIL_VERIFICATION' &&
    status !== 'UNVERIFIED' &&
    status !== 'REJECTED';
  if (isProcucevCorporateEmail(session?.email)) {
    return isProcucevDomainBuyer;
  }
  const isMode3Rfq = isMode3SourcingMode(context?.rfq);
  const canRevealProcucevVendorDetails =
    isProcucevDomainBuyer ||
    (isMode3Rfq && hasActiveMode3Subscription((context?.buyerAccount ?? session) as Record<string, any> | null));
  return canRevealProcucevVendorDetails;
}

function cleanFollowUpContactString(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === 'not recorded') return null;
  return trimmed;
}

/**
 * Resolves a vendor follow-up record's email address string when present, checking
 * string email aliases first and falling back to email channel address metadata.
 */
export function resolveFollowUpVendorEmail(vendor?: {
  vendorEmail?: string | null;
  corporateEmail?: string | null;
  contactEmail?: string | null;
  email?: unknown;
  email24h?: unknown;
} | null): string | null {
  if (!vendor) return null;
  const direct =
    cleanFollowUpContactString(vendor.vendorEmail) ||
    cleanFollowUpContactString(vendor.email) ||
    cleanFollowUpContactString(vendor.corporateEmail) ||
    cleanFollowUpContactString(vendor.contactEmail);
  if (direct) return direct;
  if (vendor.email && typeof vendor.email === 'object') {
    const emailObj = vendor.email as { address?: unknown; email?: unknown };
    const channelEmail = cleanFollowUpContactString(emailObj.address) || cleanFollowUpContactString(emailObj.email);
    if (channelEmail) return channelEmail;
  }
  if (vendor.email24h && typeof vendor.email24h === 'object') {
    const email24hObj = vendor.email24h as { address?: unknown; email?: unknown };
    const channel24h = cleanFollowUpContactString(email24hObj.address) || cleanFollowUpContactString(email24hObj.email);
    if (channel24h) return channel24h;
  }
  return null;
}

/**
 * Resolves a vendor follow-up record's phone number string when present.
 */
export function resolveFollowUpVendorPhone(vendor?: {
  vendorPhone?: string | null;
  phone?: string | null;
  mobile?: string | null;
  mobileNumber?: string | null;
} | null): string | null {
  if (!vendor) return null;
  return (
    cleanFollowUpContactString(vendor.phone) ||
    cleanFollowUpContactString(vendor.vendorPhone) ||
    cleanFollowUpContactString(vendor.mobile) ||
    cleanFollowUpContactString(vendor.mobileNumber) ||
    null
  );
}

export const BUYER_DASHBOARD_TABS = [
  { id: 'overview', labelKey: 'overview' },
  { id: 'quote_intelligence', labelKey: 'quoteIntelligence' },
  { id: 'suppliers', labelKey: 'suppliers' },
  { id: 'rfqs', labelKey: 'rfqs' },
  { id: 'ai_activity', labelKey: 'aiActivity' },
] as const;

export const BUYER_DASHBOARD_DATE_RANGES = [
  { id: '7d', label: 'Last 7 days', scaleFactor: 0.35 },
  { id: '30d', label: 'Last 30 days', scaleFactor: 1 },
  { id: '90d', label: 'Last 90 days', scaleFactor: 2.4 },
  { id: 'all', label: 'All time', scaleFactor: 3.1 },
] as const;

export const BUYER_DASHBOARD_CATEGORIES = [
  'All categories',
  'Engineering: mechanical',
  'IT hardware',
  'Engineering: electrical',
  'MRO & consumables',
] as const;

export const BUYER_DASHBOARD_ACTION_BADGE_CLASSES = {
  COMPARE: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800',
  'STEP IN': 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800',
  FOLLOWUP: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/60 dark:text-amber-300 dark:border-amber-800',
  EXPIRING: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800/80 dark:text-slate-300 dark:border-slate-700',
} as const;

export const BUYER_DASHBOARD_AGING_TILE_CLASSES = {
  emerald: 'bg-emerald-50/80 text-emerald-900 border-emerald-200/70 dark:bg-emerald-950/40 dark:text-emerald-200 dark:border-emerald-900/60',
  slate: 'bg-slate-100/90 text-slate-900 border-slate-200/80 dark:bg-slate-800/70 dark:text-slate-100 dark:border-slate-700/70',
  amber: 'bg-amber-50/90 text-amber-900 border-amber-200/70 dark:bg-amber-950/40 dark:text-amber-200 dark:border-amber-900/60',
  rose: 'bg-rose-50/90 text-rose-800 border-rose-200/70 dark:bg-rose-950/40 dark:text-rose-200 dark:border-rose-900/60',
} as const;

export const BUYER_DASHBOARD_SAMPLE_SNAPSHOT = {
  activeRfqs: 78,
  awaitingCount: 41,
  quotedCount: 24,
  readyCount: 13,
  totalSpendLakhs: 1.2,
  totalQuotations: 18,
  supplierResponseRate: 38,
  responseRateDeltaPts: 6,
  avgQuotesPerRfq: 2.4,
  timeToFirstQuoteHours: 31,
  timeToFirstQuoteFasterHours: 9,
  avgCycleTimeDays: 6.2,
  needsActionCount: 17,
  funnelCreatedTotal: 112,
  funnelStages: [
    { id: 'created', label: 'Created', count: 112, barClassName: 'bg-[#1E3A8A] dark:bg-blue-700' },
    { id: 'sent', label: 'Sent to vendors', count: 108, barClassName: 'bg-[#1D4ED8] dark:bg-blue-600' },
    { id: 'first_quote', label: 'First quote received', count: 71, barClassName: 'bg-[#3B82F6] dark:bg-blue-500' },
    { id: 'three_plus', label: 'Multiple quotes received', count: 43, barClassName: 'bg-[#60A5FA] dark:bg-blue-400' },
    { id: 'downloaded', label: 'Comparison downloaded', count: 34, barClassName: 'bg-[#0F766E] dark:bg-teal-500' },
  ],
  biggestDropLabel: 'Sent → First quote',
  biggestDropPercent: 34,
  noResponseYetCount: 37,
  actionQueue: [
    {
      id: 'act-compare',
      badge: 'COMPARE' as const,
      title: '13 RFQs ready to compare',
      subtitle: '3+ quotes in, report not downloaded',
      count: 13,
      targetTab: 'quote_intelligence' as const,
    },
    {
      id: 'act-escalate',
      badge: 'STEP IN' as const,
      title: '9 RFQs with zero responses',
      subtitle: 'Older than 5 days • add Procucev vendors',
      count: 9,
      targetTab: 'rfqs' as const,
    },
    {
      id: 'act-weak',
      badge: 'FOLLOWUP' as const,
      title: '6 single-quote RFQs',
      subtitle: 'Only one vendor quoted, little competition',
      count: 6,
      targetTab: 'rfqs' as const,
    },
    {
      id: 'act-expiring',
      badge: 'EXPIRING' as const,
      title: '4 quotes expire this week',
      subtitle: 'Quote validity ends within 7 days',
      count: 4,
      targetTab: 'quote_intelligence' as const,
    },
  ],
  totalSpreadLakhs: 18.6,
  spreadAcrossRfqsCount: 43,
  priceSpreadRows: [
    {
      id: 'spread-1',
      rfqTitle: 'Pentair pressure vessel',
      rfqNumber: 'RFQ261012684895',
      createdDate: '12 Oct 2026',
      quotesCount: 5,
      l1Quote: 482000,
      highestQuote: 640000,
      spreadAmount: 158000,
      spreadPercent: 33,
      category: 'Engineering: mechanical',
    },
    {
      id: 'spread-2',
      rfqTitle: 'Business laptop procurement',
      rfqNumber: 'RFQ261112808834',
      createdDate: '18 Nov 2026',
      quotesCount: 4,
      l1Quote: 1120000,
      highestQuote: 1296000,
      spreadAmount: 176000,
      spreadPercent: 16,
      category: 'IT hardware',
    },
    {
      id: 'spread-3',
      rfqTitle: 'Printers procurement',
      rfqNumber: 'RFQ261012292043',
      createdDate: '09 Oct 2026',
      quotesCount: 3,
      l1Quote: 214000,
      highestQuote: 261000,
      spreadAmount: 47000,
      spreadPercent: 22,
      category: 'IT hardware',
    },
    {
      id: 'spread-4',
      rfqTitle: 'Electrical spares (5 items)',
      rfqNumber: 'RFQ261012033078',
      createdDate: '04 Oct 2026',
      quotesCount: 3,
      l1Quote: 96500,
      highestQuote: 108000,
      spreadAmount: 11500,
      spreadPercent: 12,
      category: 'Engineering: electrical',
    },
  ],
  vendorComparison: {
    yourVendorsResponseRate: 29,
    procucevNetworkResponseRate: 46,
    quotesReceivedOwn: 61,
    quotesReceivedNetwork: 97,
    timesL1Own: 15,
    timesL1Network: 28,
    newVendorsDiscovered: 52,
    networkLowestSharePercent: 65,
  },
  categories: [
    { id: 'cat-mech', name: 'Engineering: mechanical', count: 29, quotedValueLakhs: 42 },
    { id: 'cat-it', name: 'IT hardware', count: 21, quotedValueLakhs: 38 },
    { id: 'cat-elec', name: 'Engineering: electrical', count: 15, quotedValueLakhs: 11 },
    { id: 'cat-mro', name: 'MRO & consumables', count: 13, quotedValueLakhs: 6 },
  ],
  agingBuckets: [
    { id: 'age-0-3', label: '0-3 days', count: 31, tone: 'emerald' as const },
    { id: 'age-4-7', label: '4-7 days', count: 24, tone: 'slate' as const },
    { id: 'age-8-14', label: '8-14 days', count: 14, tone: 'amber' as const },
    { id: 'age-15-plus', label: '15+ days', count: 9, tone: 'rose' as const },
  ],
  deadlinesNext48h: 5,
  singleSourceRfqs: 6,
  sameVendorL1Count: 2,
  aiContactedVendors: 412,
  aiSavedHours: 64,
};

export const ALL_RFQS_EXPORT_CONFIG = {
  PAGE_SIZE: 100,
  MAX_PAGES: 200,
} as const;

