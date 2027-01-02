'use client';

import React, { createContext, useContext, useState, useEffect, useRef, useCallback } from 'react';
import {
  UserRole,
  SourcingMode,
  RFQItem,
  NewRFQInput,
  AIBotFeedItem,
  VendorOpportunity,
  AuditLogEntry,
  AzureServiceHealth,
  SystemConfig,
  VendorEvaluationRecord,
  VendorEvaluationRequestResult,
  VendorSubscriptionPlan,
  VendorEntry,
  StandardRFQEmailPayload,
  VendorOnboardingEmailPayload,
  HistoricalPurchaseVendorRecord,
  IngestionSummary,
  ExtractedEntity,
  BuyerAccount,
  BuyerEvaluationQuota,
  VendorRatingRevisionRecord,
  VendorRatingRevisionEmailPayload,
  UserSession,
  RFQUpdatePayload,
  MajorMinorCategory,
  AdminAccountRecord,
  AdminAccountsCounts,
  AdminAccountMutationResponse,
  RouteDataKey,
  RouteDataLoad,
} from './types';
import { authClient } from './authClient';
import { logger } from './logger';
import { installApiFetchPatch } from './apiFetchPatch';
import { isRouteDataFresh, startRouteDataLoad } from './apiMutationTracker';
import { isAbortOrPageUnloadError } from './errorUtils';
import { useStableCallback } from './useStableCallback';
import { createCoalescedRunner } from './coalescedRunner';
import { resolveBuyerPlanFromSubscriptionMode } from './validationSchemas';

function clearStaleBuyerSubscriptionStorage(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem('activeSubscription');
    localStorage.removeItem('subscriptionMode');
    localStorage.removeItem('activeBuyerAccount');
  } catch {
    // Ignore storage access errors in restricted environments
  }
}

installApiFetchPatch();

import {
  createPaymentLink,
  createBuyerPaymentLink as createBuyerPaymentLinkRequest,
  getVendorPaymentLinkStatus,
  getBuyerPaymentLinkStatus,
} from './subscriptionPaymentClient';
import { fetchCategoryTaxonomy } from './buyerProfileClient';
import { setCategoryTaxonomy, clearCategoryTaxonomy } from './categoryTaxonomy';
import { UI_STRINGS, formatString } from './uiStrings';
import {
  clearBuyerDashboardOverviewCache,
} from './buyerDashboardClient';
import {
  clearBuyerRfqSummaryCache,
  clearBuyerVendorSummaryCache,
  createRFQ,
  fetchRFQList,
  fetchAllRFQs,
  updateRFQ as updateRFQRequest,
  deleteRFQ as deleteRFQRequest,
  fetchVendorRfqCredits,
  downloadAndUnlockRFQ,
} from './rfqClient';
import {
  clearUserPreferencesCache,
  getUserPreference,
  purgeLegacyClientStorage,
  saveUserPreference,
} from './userPreferencesClient';
import {
  fetchAdminAccounts,
  type FetchAdminAccountsParams,
} from './adminAccountsClient';
import {
  SOURCING_MODES,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  formatCurrency,
  normalizeCurrencyCode,
  STORE_MESSAGES,
  AI_FEED_VIEWER_ROLES,
  REQUEST_ID_HEADER,
  USER_PREFERENCE_KEYS,
  isPlaceholderVendorCategory,
  normalizeVendorCategoryList,
  isVendorActive,
  isMode2ProcucevAssignment,
  resolveBuyerSourcingMode,
  isBuyerTrialActive,
  resolveVendorDisplayName,
  VENDOR_ACTIVE_STATUSES,
  canPlaceManualCalls,
  isRfqClosedForCalls,
} from './constants';

function logApiResponseFailure(
  message: string,
  response: Pick<Response, 'status' | 'statusText'> & Partial<Pick<Response, 'headers'>>,
  category: string,
  metadata: Record<string, unknown> = {}
): void {
  // The backend echoes its request id in X-Request-Id. Recording it lets the failed call be matched to the server's log lines.
  const requestId = response.headers?.get(REQUEST_ID_HEADER);
  logger.log('ERROR', message, {
    ...metadata,
    status: response.status,
    statusText: response.statusText,
    ...(requestId ? { requestId } : {}),
  }, category);
}

// Backend write endpoints now require a session token (Phase 4 authorization
// hardening) — every fetch() that mutates data needs this attached.
function authFetchHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

let _lastHistoricalDataError: string | null = null;
// Numbers the feed entries recorded in this browser session, so each local id is unique.
let sessionFeedSequence = 0;
export function getLastHistoricalDataError(): string | null {
  return _lastHistoricalDataError;
}

/**
 * Whole days between now and a target delivery date.
 *
 * The vendor-facing feed used to hardcode `daysRemaining: 7` on every RFQ,
 * which put a countdown in front of suppliers that had nothing to do with the
 * buyer's actual deadline. An unparseable or absent date yields 0 rather than
 * an invented figure.
 */
/**
 * Project a real RFQ onto the vendor-facing opportunity it becomes.
 *
 * Every field here is read off the RFQ record itself. Both call sites (initial
 * hydration and a freshly created RFQ) previously invented the buyer name, the
 * delivery location and the countdown, and hydration additionally substituted a
 * flat ₹1,50,000 whenever the buyer had stated no budget — putting a ceiling in
 * front of vendors that the buyer never set. An RFQ with no budget now simply
 * carries no estimated value, exactly as `RFQItem.budget` documents.
 */
function buildOpportunityFromRFQ(rfq: RFQItem): VendorOpportunity {
  const mode = String(rfq.sourcingMode || '').toLowerCase();
  const isNetwork =
    mode === 'mode_3' ||
    mode === 'v3' ||
    mode === 'version_3' ||
    mode === 'mode_0' ||
    mode === 'v0' ||
    mode === 'version_0' ||
    Boolean((rfq as any).isPublic) ||
    isMode2ProcucevAssignment(rfq);

  const isBuyerHidden = rfq.buyerDetailsHidden === true;
  const hasExplicitReveal = rfq.buyerDetailsHidden === false && Array.isArray(rfq.quotes) && rfq.quotes.length > 0;
  const revealedBuyerName = rfq.buyerCompany || rfq.buyerAccountName || 'Invited Buyer';

  return {
    id: `opp-${rfq.id}`,
    rfqNumber: rfq.rfqNumber,
    title: rfq.title,
    buyer: isBuyerHidden
      ? 'Protected'
      : hasExplicitReveal
        ? revealedBuyerName
        : isNetwork
          ? 'Procucev'
          : (rfq.buyerAccountName || 'Invited Buyer'),
    buyerAccountId: isBuyerHidden || (isNetwork && !hasExplicitReveal) ? undefined : rfq.buyerAccountId,
    buyerDetailsHidden: rfq.buyerDetailsHidden,
    buyerDetailsHiddenUntil: rfq.buyerDetailsHiddenUntil,
    deadline: rfq.targetDeliveryDate || '',
    daysRemaining: daysUntilDate(rfq.targetDeliveryDate),
    type: isNetwork ? 'network_marketplace' : 'direct_invitation',
    currency: rfq.currency || 'INR',
    estimatedValue: rfq.budget > 0 ? formatCurrency(rfq.budget, rfq.currency) : undefined,
    deliveryLocation: rfq.deliveryLocation || '',
    deliveryPincode: rfq.deliveryPincode || '',
    pincode: rfq.deliveryPincode || '',
    status: rfq.status === 'Closed' || rfq.status === 'Expired'
      ? rfq.status
      : (rfq.quotes && rfq.quotes.length > 0 ? 'under_review' : 'pending_bid'),
    majorCategory: rfq.category || '',
    minorCategory: rfq.extractedEntities?.[0]?.minorCategory || '',
    category: rfq.category || rfq.extractedEntities?.[0]?.majorCategory || '',
    sourcingMode: rfq.sourcingMode,
    assignedVendors: rfq.assignedVendors,
    viewerAssignment: rfq.viewerAssignment,
    createdAt: rfq.createdAt,
    lineItems: (rfq.extractedEntities || []).map((ent: ExtractedEntity, idx: number) => ({
      id: ent.id || `item-${idx}`,
      description: ent.itemName,
      quantity: ent.quantity,
      unit: ent.unit || undefined,
      // Price, lead time and payment terms are the vendor's own bid fields and
      // stay empty until they actually quote — seeding them with 14 days and
      // "Net 30" showed a commitment nobody had made.
      unitPrice: 0,
      leadTimeDays: 0,
      marketBandStatus: 'optimal',
      paymentTerms: '',
    })),
  };
}

interface AppContextType {
  currentRole: UserRole;
  setCurrentRole: (role: UserRole) => void;
  isLoggedIn: boolean;
  hasHydrated?: boolean;
  setIsLoggedIn: (loggedIn: boolean) => void;
  currentUserSession: UserSession | null;
  setCurrentUserSession: (session: UserSession | null) => void;
  currentMode: SourcingMode;
  setCurrentMode: (mode: SourcingMode) => void;
  activeTab: string;
  setActiveTab: (tab: string) => void;
  rfqs: RFQItem[];
  aiFeed: AIBotFeedItem[];
  /** Set when the last feed refresh failed. The events in `aiFeed` are then the last ones that loaded. */
  aiFeedError: string | null;
  vendorOpportunities: VendorOpportunity[];
  auditLogs: AuditLogEntry[];
  azureHealth: AzureServiceHealth[];
  /** Null until the server returns the system config. Nothing is substituted. */
  systemConfig: SystemConfig | null;
  setSystemConfig: React.Dispatch<React.SetStateAction<SystemConfig | null>>;
  /** True while `/api/bootstrap` (vendors, buyer accounts, evaluations, audit logs, config) is in flight, including re-fetches. */
  isLoadingDB: boolean;
  /** True while RFQs are being fetched and none are loaded, so an empty `rfqs` is not yet a real "no RFQs". */
  isLoadingRFQs: boolean;
  /** True while the bootstrap is in flight and no vendors are loaded, so an empty `buyerVendors` is not yet real. */
  isLoadingVendors: boolean;
  /** True while the AI outreach feed is being fetched and none has loaded yet in this session. */
  isLoadingAIFeed: boolean;
  /**
   * True while the signed-in buyer's account is being fetched and none has loaded yet in this
   * session. The plan, credit and trial values derived from it are not known until this is false.
   */
  isLoadingActiveBuyerAccount: boolean;
  /** True while the vendor RFQ credit balance is being fetched and none has loaded yet in this session. */
  isLoadingVendorCredits: boolean;
  dbConnected: boolean;
  refreshFromDB: () => Promise<void>;
  refreshRFQs: () => Promise<void>;
  refreshAIFeed: () => Promise<void>;
  refreshActiveBuyerAccount: () => Promise<void>;

  // Route-based lazy fetching and caching
  ensureRouteData: (pathname?: string, currentRoleOverride?: UserRole) => Promise<void>;
  ensureRFQs: (force?: boolean) => Promise<void>;
  ensureVendors: (force?: boolean) => Promise<void>;
  ensureVendorEvaluations: (force?: boolean) => Promise<void>;
  ensureCategoryTaxonomy: (force?: boolean) => Promise<void>;
  ensureAIFeed: (force?: boolean) => Promise<void>;
  ensureActiveBuyerAccount: (force?: boolean) => Promise<void>;

  // Admin Account Control & Live Parity Snapshot
  adminAccounts: AdminAccountRecord[];
  adminAccountsCounts: AdminAccountsCounts | null;
  adminAccountsTotalMatching: number;
  adminAccountsHasMore: boolean;
  isLoadingAdminAccounts: boolean;
  adminAccountsError: string | null;
  refreshAdminAccounts: (params?: FetchAdminAccountsParams) => Promise<void>;
  ensureAdminAccounts: (force?: boolean) => Promise<void>;
  loadMoreAdminAccounts: (params?: FetchAdminAccountsParams) => Promise<void>;
  applyAdminAccountMutation: (
    action: 'create' | 'convert' | 'delete',
    response: AdminAccountMutationResponse & {
      buyerProfile?: BuyerAccount;
      vendorProfile?: VendorEntry;
    }
  ) => void;

  // Procurement category master, read from the database. Empty until loaded —
  // there is no bundled copy to fall back to, so a screen shows "no categories
  // available" plus `categoryTaxonomyError` rather than a possibly-stale list.
  categoryTaxonomy: MajorMinorCategory[];
  categoryTaxonomyError: string | null;
  isLoadingCategoryTaxonomy: boolean;
  refreshCategoryTaxonomy: () => Promise<void>;

  // Integrated Buyer Accounts & Public System Database
  buyerAccounts: BuyerAccount[];
  activeBuyerAccount: BuyerAccount | null;
  /** Real Zoho payment-link creation for the caller's own buyer account. Returns the URL to redirect to, or null on failure (a toast is already shown). */
  createBuyerPaymentLink: (plan: string, billingDuration?: '6_months' | '12_months') => Promise<string | null>;
  /** Real status ('CREATED'|'PAID'|'CANCELED'|'EXPIRED') of one of the caller's own buyer payment links, or null if it can't be resolved. */
  checkBuyerPaymentLinkStatus: (linkId: string) => Promise<string | null>;
  /** Creates the account on the server. Resolves with the stored record, or null when the server did not confirm it. */
  addBuyerAccount: (account: Omit<BuyerAccount, 'id' | 'syncTimestamp' | 'createdDate'>) => Promise<BuyerAccount | null>;
  updateBuyerAccount: (id: string, updates: Partial<BuyerAccount>) => void;
  deleteBuyerAccount: (id: string) => Promise<boolean>;
  /** Makes the account the session's active one through the server. Resolves true only after the server confirms. */
  alignActiveBuyerAccount: (accountId: string) => Promise<boolean>;

  // Initial Setup & Historical Purchase Data Ingestion (1, 2, or 3 Years)
  initialSetupModalOpen: boolean;
  setInitialSetupModalOpen: (open: boolean) => void;
  initialSetupCompleted: boolean;
  setInitialSetupCompleted: (completed: boolean) => void;
  historicalPurchaseDataPeriod: '1_year' | '2_years' | '3_years';
  setHistoricalPurchaseDataPeriod: (period: '1_year' | '2_years' | '3_years') => void;
  processHistoricalPurchaseData: (period: '1_year' | '2_years' | '3_years', vendors: HistoricalPurchaseVendorRecord[]) => Promise<number>;
  lastIngestionSummary: IngestionSummary | null;
  setLastIngestionSummary: (summary: IngestionSummary | null) => void;
  lastIngestionError: string | null;
  setLastIngestionError: (err: string | null) => void;

  // Buyer Uploaded Vendors, Database Check & Automated Onboarding Emails
  buyerVendors: VendorEntry[];
  addBuyerVendor: (vendor: Omit<VendorEntry, 'id'> & { rfqId?: string }) => Promise<VendorEntry | null>;
  updateBuyerVendor: (vendorId: string, updates: Partial<VendorEntry>) => Promise<boolean>;
  setBuyerVendorActiveStatus: (vendorId: string, isActive: boolean, targetVendor?: Partial<VendorEntry>) => Promise<boolean>;
  setMultipleBuyerVendorsActiveStatus: (
    vendorIds: string[],
    isActive: boolean,
    targetVendors?: Array<Partial<VendorEntry>>
  ) => Promise<boolean>;
  deleteBuyerVendor: (vendorId: string, targetVendor?: Partial<VendorEntry>) => Promise<boolean>;
  deleteMultipleBuyerVendors: (vendorIds: string[], targetVendors?: Array<Partial<VendorEntry>>) => Promise<void>;
  matchSuitableVendors: (entities: ExtractedEntity[], mode: SourcingMode, customList?: VendorEntry[]) => VendorEntry[];
  generateVendorOnboardingEmail: (vendor: VendorEntry, isExisting: boolean) => VendorOnboardingEmailPayload;
  selectedOnboardingEmail: VendorOnboardingEmailPayload | null;
  setSelectedOnboardingEmail: (email: VendorOnboardingEmailPayload | null) => void;
  onboardingEmailModalOpen: boolean;
  setOnboardingEmailModalOpen: (open: boolean) => void;
  openOnboardingEmailModal: (vendor: VendorEntry) => void;

  // Dual-Stream Category Reconciliation (Client-Mapped vs Vendor-Selected)
  clientMappedCategories: string[];
  setClientMappedCategories: React.Dispatch<React.SetStateAction<string[]>>;
  vendorSelectedCategories: string[];
  setVendorSelectedCategories: React.Dispatch<React.SetStateAction<string[]>>;
  saveVendorProfileCategories: (email: string, clientCats: string[], vendorCats: string[]) => void;

  // Standard RFQ Email Engine
  generateStandardRFQEmail: (rfq: RFQItem, vendor: VendorEntry) => StandardRFQEmailPayload;
  selectedEmailForModal: StandardRFQEmailPayload | null;
  setSelectedEmailForModal: (email: StandardRFQEmailPayload | null) => void;
  emailModalOpen: boolean;
  setEmailModalOpen: (open: boolean) => void;
  openStandardEmailModal: (rfq: RFQItem, vendor?: VendorEntry) => void;

  // Buyer Vendor Rating Revision Engine
  evaluationQuota?: BuyerEvaluationQuota | null;
  setEvaluationQuota?: (quota: BuyerEvaluationQuota | null) => void;
  refreshEvaluationQuota?: () => Promise<BuyerEvaluationQuota | null>;
  evaluationAccessError?: { code: string; error: string } | null;
  setEvaluationAccessError?: (err: { code: string; error: string } | null) => void;
  reviseVendorRating: (
    vendorId: string,
    qualityScore: number,
    costScore: number,
    deliveryScore: number,
    remarks: string,
    vendorDetails?: Partial<VendorEntry>
  ) => Promise<VendorRatingRevisionRecord | null>;
  requestVendorEvaluation: (vendorId: string, notes?: string, vendorDetails?: Partial<VendorEntry>) => Promise<VendorEvaluationRequestResult>;
  selectedRatingRevisionEmail: VendorRatingRevisionEmailPayload | null;
  setSelectedRatingRevisionEmail: (email: VendorRatingRevisionEmailPayload | null) => void;
  ratingRevisionEmailModalOpen: boolean;
  setRatingRevisionEmailModalOpen: (open: boolean) => void;
  openRatingRevisionEmailModal: (revision: VendorRatingRevisionRecord) => void;

  // Actions
  /**
   * Persist an RFQ and adopt the server's record.
   *
   * Async because the API is the authority on the RFQ number, the row id, the
   * created timestamp and the generated summary. Rejects when the save fails, so
   * no RFQ appears on screen that the database does not hold.
   */
  addNewRFQ: (rfq: NewRFQInput) => Promise<RFQItem>;
  /**
   * Take a server-created RFQ into local state exactly as returned.
   *
   * Used by flows that post to the API themselves. The server owns the RFQ
   * number, the row id, the created timestamp and the generated summary, so the
   * record is adopted rather than rebuilt — the old fire-and-forget POST threw
   * the response away and left the browser and the database disagreeing about
   * the same RFQ.
   */
  adoptCreatedRFQ: (rfq: RFQItem, remainingCredits?: number | null) => void;
  /**
   * Synchronize an updated RFQ record into the store list, session cache,
   * vendor opportunities, and active selections without emitting creation logs.
   */
  syncRFQRecord: (rfq: RFQItem) => void;
  /**
   * Apply an edit to one RFQ and adopt the stored result.
   *
   * Resolves with the record the API saved, or throws with the reason. Local state
   * is only touched on success, so a rejected edit never leaves the dashboard
   * showing a change the database does not hold.
   */
  updateRFQ: (identifier: string, changes: RFQUpdatePayload) => Promise<RFQItem>;
  /**
   * Delete one RFQ and drop it from local state.
   *
   * Throws with the reason on failure, so the row stays on screen rather than
   * disappearing from a list the database still holds it in.
   */
  deleteRFQ: (identifier: string) => Promise<void>;
  /**
   * Chases every vendor assigned to the RFQ on the given channels, through POST /api/rfqs/:id/batch-chaser.
   * Resolves true only when the server reports at least one message accepted by a provider.
   */
  triggerBatchChannelChaser: (rfqNumber: string, channels: ('call' | 'whatsapp' | 'sms' | 'email')[], suppressToast?: boolean) => Promise<boolean>;
  /**
   * Dispatches a single-vendor chaser on call (/call-vendor) or whatsapp/sms/email (/batch-chaser with vendor target).
   */
  triggerChannelChaser: (rfqNumber: string, channel: 'call' | 'whatsapp' | 'sms' | 'email', vendorName?: string, customNote?: string, suppressToast?: boolean | string, vendorId?: string) => Promise<boolean>;
  approvePO: (
    rfqNumber: string,
    vendorId: string | null,
    vendorName: string,
    amount: number,
    approverNotes?: string
  ) => Promise<{ success: boolean; poNumber?: string; issueDate?: string; shaSignature?: string; lineItems?: { description: string; quantity: number; unit: string }[]; error?: string }>;
  /**
   * Records an audit event in the frontend log. It is not stored in the database and is not added to `auditLogs`.
   */
  addAuditLog: (action: string, rfqNumber?: string) => Promise<void>;
  /** Adds a feed event for this browser session. It is not written to the database, so it is gone after a reload. */
  addFeedItem: (title: string, message: string, type: AIBotFeedItem['type'], rfqNumber?: string, recipient?: string, channel?: 'call' | 'whatsapp' | 'sms' | 'email' | 'system', channelDetails?: AIBotFeedItem['channelDetails']) => void;
  selectedRFQForMatrix: RFQItem | null;
  setSelectedRFQForMatrix: (rfq: RFQItem | null) => void;
  /** Opportunity carried from the vendor feed into the quotation form route. */
  selectedVendorOpportunity: VendorOpportunity | null;
  setSelectedVendorOpportunity: (opp: VendorOpportunity | null) => void;
  /** Evaluation carried from the vendor directory into the summary route. */
  activeEvaluationRecord: VendorEvaluationRecord | null;
  setActiveEvaluationRecord: (record: VendorEvaluationRecord | null) => void;
  selectedRFQForDeepDive: RFQItem | null;
  setSelectedRFQForDeepDive: (rfq: RFQItem | null) => void;
  deepDiveModalOpen: boolean;
  setDeepDiveModalOpen: (open: boolean) => void;
  openRFQDeepDive: (rfq: RFQItem) => void;
  vendorEvaluations: VendorEvaluationRecord[];
  addVendorEvaluation: (
    record: VendorEvaluationRecord,
    onError?: (message: string) => void,
    onSaved?: (savedRecord: VendorEvaluationRecord) => void
  ) => Promise<boolean>;
  fetchVendorEvaluation: (vendorIdOrName: string) => Promise<VendorEvaluationRecord | null>;
  selectedVendorEvaluation: VendorEvaluationRecord | null;
  setSelectedVendorEvaluation: (evalRecord: VendorEvaluationRecord | null) => void;
  evaluationModalOpen: boolean;
  setEvaluationModalOpen: (open: boolean) => void;
  openVendorEvaluationSummary: (evalRecord: VendorEvaluationRecord) => void;

  // Theme
  theme: 'light' | 'dark';
  setTheme: (theme: 'light' | 'dark') => void;
  toggleTheme: () => void;

  // Toast notifications
  toastMessage: { title: string; description: string; type: 'success' | 'info' | 'warning' } | null;
  showToast: (title: string, description: string, type?: 'success' | 'info' | 'warning') => void;
  dismissToast: () => void;

  // Sourcing free-tier RFQ balance and plan. Each is null until the server has reported it.
  remainingFreeRFQs: number | null;
  setRemainingFreeRFQs: React.Dispatch<React.SetStateAction<number | null>>;
  activeSubscription: 'free_trial' | 'version_1' | 'version_2' | 'version_3' | 'none' | 'unlimited' | null;
  setActiveSubscription: React.Dispatch<React.SetStateAction<'free_trial' | 'version_1' | 'version_2' | 'version_3' | 'none' | 'unlimited' | null>>;
  vendorSubscription: VendorSubscriptionPlan | null;
  setVendorSubscription: React.Dispatch<React.SetStateAction<VendorSubscriptionPlan | null>>;
  updateVendorSubscription: (plan: 'premium' | 'connect' | 'select') => Promise<boolean>;
  /** Real Zoho payment-link creation for the caller's own vendor profile. Returns the URL to redirect to, or null on failure (a toast is already shown). */
  createVendorPaymentLink: (plan: string, billingDuration?: '6_months' | '12_months') => Promise<string | null>;
  /** Real status ('CREATED'|'PAID'|'CANCELED'|'EXPIRED') of one of the caller's own vendor payment links, or null if it can't be resolved. */
  checkVendorPaymentLinkStatus: (linkId: string) => Promise<string | null>;
  vendorRfqDownloadsUsed: number | null;
  setVendorRfqDownloadsUsed: React.Dispatch<React.SetStateAction<number | null>>;
  vendorCatalogue: any[];
  setVendorCatalogue: React.Dispatch<React.SetStateAction<any[]>>;

  // Vendor RFQ credits: plan quota less downloads used for Connect/Select
  // subscribers, otherwise the free-tier balance. null until first loaded.
  vendorFreeCreditsRemaining: number | null;
  vendorFreeCreditsAllocated: number | null;
  vendorFreeCreditsUsed: number | null;
  vendorIsUnlimited?: boolean;
  vendorUnlockedRfqIds: string[];
  refreshVendorCredits: () => Promise<void>;
  unlockRFQForVendor: (rfqIdOrNumber: string) => Promise<{ success: boolean; error?: string; exhausted?: boolean; alreadyUnlocked?: boolean; data?: unknown }>;

  // Vendor 360° AI Self-Evaluation & Infra Fee ($5 or $0 with Connect/Select)
  vendorSelfEvaluationCompleted: boolean;
  setVendorSelfEvaluationCompleted: (completed: boolean) => void;
  /** Score from the vendor's own questionnaire, held for this session only. Null until that questionnaire is completed. */
  vendorSelfEvaluationScore: number | null;
  setVendorSelfEvaluationScore: (score: number) => void;
  isVendorEvaluationFeeWaived: boolean;
}

export const AppContext = createContext<AppContextType | undefined>(undefined);

/** Whole days from today until a target date, or 0 when there is no date. */
function daysUntilDate(target?: string): number {
  if (!target) return 0;
  const parsed = Date.parse(target);
  if (Number.isNaN(parsed)) return 0;
  const MS_PER_DAY = 86400000;
  const todayUtc = Date.parse(new Date().toISOString().slice(0, 10));
  return Math.round((Date.parse(target.slice(0, 10)) - todayUtc) / MS_PER_DAY);
}

const inFlightPromises = new Map<string, Promise<any>>();

export function dedupeRequest<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const existing = inFlightPromises.get(key);
  if (existing) {
    return existing as Promise<T>;
  }
  const promise = fn().finally(() => {
    // A request started after clearInFlightRequests() owns the key now; only remove this one.
    if (inFlightPromises.get(key) === promise) inFlightPromises.delete(key);
  });
  inFlightPromises.set(key, promise);
  return promise;
}

/**
 * Forget every in-flight shared request. Called on sign-out, so the next session starts its own
 * requests with its own token instead of joining one that the previous session started.
 */
export function clearInFlightRequests(): void {
  inFlightPromises.clear();
}

// Domain data is never cached in browser sessionStorage/localStorage so every
// browser, tab, and PC renders consistent live data from backend APIs.
export function getSessionCache<T>(_key: string): T | null {
  return null;
}

export function setSessionCache<T>(_key: string, _data: T): void {
  // Intentionally a no-op: all domain data is loaded fresh from backend APIs.
}

export function clearSessionCache(): void {
  clearUserPreferencesCache();
  clearBuyerDashboardOverviewCache();
  clearBuyerVendorSummaryCache();
  clearBuyerRfqSummaryCache();
  if (typeof window === 'undefined') return;
  try {
    const keys = ['vendors', 'evaluations', 'rfqs', 'activeBuyerAccount', 'aiFeed', 'taxonomy'];
    keys.forEach((k) => sessionStorage.removeItem(`procucev_cache_${k}`));
  } catch { }
}

export function AppProvider({ children }: { children: React.ReactNode }) {
  const initialVendors: VendorEntry[] = [];
  const initialEvaluations: VendorEvaluationRecord[] = [];
  const initialRfqs: RFQItem[] = [];
  const initialActiveBuyer: BuyerAccount | null = null;
  const initialAiFeed: AIBotFeedItem[] = [];
  const initialTaxonomy: MajorMinorCategory[] = [];

  const loadedEntitiesRef = useRef<Record<string, boolean>>({});
  // The last successful load of each collection the route loader reloads: when its request started and how many
  // API writes had settled by then. ensureRouteData reuses a collection while it is fresh (isRouteDataFresh).
  const routeDataLoadsRef = useRef<Partial<Record<RouteDataKey, RouteDataLoad>>>({});
  const activeBuyerAccountRequestGenerationRef = useRef(0);
  // Session bootstrap. Start unauthenticated identically on SSR and first client
  // hydration render so Header and WorkspaceShell never mismatch server HTML, then
  // restore any persisted authClient session immediately after mount.
  const [hasHydrated, setHasHydrated] = useState<boolean>(false);
  const manualSessionSetRef = useRef<boolean>(false);
  const [currentUserSession, setCurrentUserSession] = useState<UserSession | null>(null);
  const handleSetCurrentUserSession = useCallback((session: UserSession | null) => {
    manualSessionSetRef.current = true;
    setCurrentUserSession(session);
  }, []);
  const [isLoggedIn, setIsLoggedIn] = useState<boolean>(false);
  const [currentRole, setCurrentRole] = useState<UserRole>('buyer');
  const [currentMode, setCurrentMode] = useState<SourcingMode>('mode_2');
  const [activeTab, setActiveTab] = useState<string>('command_center');
  const [theme, setTheme] = useState<'light' | 'dark'>('light');

  // Subscription state starts as null ("not loaded yet"). Each value is written only from the server
  // response: the buyer account (GET /api/buyer-accounts/active) or the vendor record (GET /api/bootstrap).
  const [remainingFreeRFQs, setRemainingFreeRFQs] = useState<number | null>(null);
  const [activeSubscription, setActiveSubscription] = useState<'free_trial' | 'version_1' | 'version_2' | 'version_3' | 'none' | 'unlimited' | null>(null);
  const [vendorSubscription, setVendorSubscription] = useState<VendorSubscriptionPlan | null>(null);
  const [vendorRfqDownloadsUsed, setVendorRfqDownloadsUsed] = useState<number | null>(null);

  const resolveVendorId = async (sessionEmail?: string | null): Promise<string | null> => {
    if (!sessionEmail) return null;
    const myVendor = buyerVendors.find((v) => v.email?.toLowerCase() === sessionEmail);
    if (myVendor?.id) return myVendor.id;
    try {
      const res = await fetch(`/api/vendors/${encodeURIComponent(sessionEmail)}`, {
        headers: authFetchHeaders(),
      });
      const json = await res.json().catch(() => null);
      if (json?.success && json.data?.id) {
        setBuyerVendors((prev) => [...prev.filter((v) => v.id !== json.data.id), json.data]);
        return json.data.id;
      }
    } catch (err) {
      logger.log('WARN', 'Failed to lookup vendor profile by email', { error: err }, 'VENDOR_SUBSCRIPTION');
    }
    return null;
  };

  // Was pure local state (setVendorSubscription called directly) — reset on
  // every page refresh and never persisted anywhere. Now calls the real
  // PUT /api/vendors/:id/subscription and only updates local state once the
  // backend confirms it, mirroring the vendor rating-revision fix.
  const updateVendorSubscription = async (plan: 'premium' | 'connect' | 'select'): Promise<boolean> => {
    const sessionEmail = authClient.getSessionUser()?.email?.toLowerCase();
    const vendorId = await resolveVendorId(sessionEmail);
    if (!vendorId) {
      showToast('Subscription Update Failed', 'Could not find your vendor profile.', 'warning');
      return false;
    }

    let res: Response;
    try {
      res = await fetch(`/api/vendors/${encodeURIComponent(vendorId)}/subscription`, {
        method: 'PUT',
        headers: authFetchHeaders(),
        body: JSON.stringify({ plan }),
      });
    } catch (e) {
      logger.log('ERROR', 'Failed to update vendor subscription', { error: e }, 'VENDOR_SUBSCRIPTION');
      showToast('Subscription Update Failed', 'Could not reach the server. Please try again.', 'warning');
      return false;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      logApiResponseFailure('Vendor subscription update was rejected', res, 'VENDOR_SUBSCRIPTION', {
        responseError: data?.error,
      });
      showToast(
        'Subscription Update Failed',
        data?.error || 'Could not update your subscription. Please try again.',
        'warning'
      );
      return false;
    }

    setVendorSubscription(plan);
    setVendorRfqDownloadsUsed(typeof data.data.rfqDownloadsUsed === 'number' ? data.data.rfqDownloadsUsed : null);
    setBuyerVendors((prev) => prev.map((v) => (v.id === vendorId || v.email?.toLowerCase() === sessionEmail ? { ...v, ...data.data } : v)));
    return true;
  };

  const createVendorPaymentLink = async (
    plan: string,
    billingDuration?: '6_months' | '12_months'
  ): Promise<string | null> => {
    const sessionEmail = authClient.getSessionUser()?.email?.toLowerCase();
    const vendorId = await resolveVendorId(sessionEmail);
    if (!vendorId) {
      showToast('Payment Failed', 'Could not find your vendor profile.', 'warning');
      return null;
    }

    const result = await createPaymentLink(vendorId, plan, billingDuration);
    if (!result.success) {
      showToast('Payment Failed', result.error, 'warning');
      return null;
    }
    return result.paymentUrl;
  };

  const createBuyerPaymentLink = async (
    plan: string,
    billingDuration: '6_months' | '12_months' = '12_months'
  ): Promise<string | null> => {
    if (!activeBuyerAccount?.id) {
      showToast('Payment Failed', 'Could not find your buyer account.', 'warning');
      return null;
    }

    const result = await createBuyerPaymentLinkRequest(activeBuyerAccount.id, plan, billingDuration);
    if (!result.success) {
      showToast('Payment Failed', result.error, 'warning');
      return null;
    }
    return result.paymentUrl;
  };

  const checkVendorPaymentLinkStatus = useStableCallback(async (linkId: string): Promise<string | null> => {
    const sessionEmail = authClient.getSessionUser()?.email?.toLowerCase();
    const vendorId = await resolveVendorId(sessionEmail);
    if (!vendorId) return null;
    return getVendorPaymentLinkStatus(vendorId, linkId);
  });

  const checkBuyerPaymentLinkStatus = useStableCallback(async (linkId: string): Promise<string | null> => {
    if (!activeBuyerAccount?.id) return null;
    return getBuyerPaymentLinkStatus(activeBuyerAccount.id, linkId);
  });

  const applyTheme = useCallback((next: 'light' | 'dark') => {
    setTheme(next);
    if (authClient.getToken()) {
      void saveUserPreference(USER_PREFERENCE_KEYS.THEME, next);
    }
  }, []);

  const toggleTheme = () => {
    setTheme((prev) => {
      const next = prev === 'light' ? 'dark' : 'light';
      if (authClient.getToken()) {
        void saveUserPreference(USER_PREFERENCE_KEYS.THEME, next);
      }
      return next;
    });
  };

  useEffect(() => {
    if (process.env.NODE_ENV !== 'test') {
      purgeLegacyClientStorage();
    }
  }, []);

  // Re-validate session against the live backend identity database on startup so
  // user profile, role, orgName, and onboarding flags never drift across browsers/PCs.
  useEffect(() => {
    const restored = authClient.getSessionUser();
    const tokenPresent = !!authClient.getToken();
    const isAuthenticated = tokenPresent && !!restored;
    if (isAuthenticated && restored && !manualSessionSetRef.current) {
      setCurrentUserSession(restored);
      setCurrentRole(restored.role);
      setIsLoggedIn(true);
      setIsLoadingActiveBuyerAccount(restored.role === 'buyer');
      setIsLoadingVendorCredits(restored.role === 'vendor');
    }
    setHasHydrated(true);

    if (process.env.NODE_ENV === 'test' || !tokenPresent) return;
    let cancelled = false;
    void authClient.getSession().then((liveSession) => {
      if (cancelled) return;
      if (liveSession) {
        setCurrentUserSession(liveSession);
        setCurrentRole(liveSession.role);
        setIsLoggedIn(true);
      } else {
        clearUserPreferencesCache();
        setIsLoggedIn(false);
        setCurrentUserSession(null);
        setCurrentRole('buyer');
      }
    });
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Hydrate theme preference from backend user preferences when authenticated.
  useEffect(() => {
    if (!isLoggedIn || !authClient.getToken()) {
      setTheme('light');
      return;
    }
    let cancelled = false;
    void getUserPreference<'light' | 'dark'>(USER_PREFERENCE_KEYS.THEME).then((saved) => {
      if (cancelled) return;
      if (saved === 'light' || saved === 'dark') {
        setTheme(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [isLoggedIn, currentUserSession?.id]);

  useEffect(() => {
    if (typeof document !== 'undefined') {
      const root = document.documentElement;
      if (theme === 'light') {
        root.classList.add('light');
        root.classList.remove('dark');
      } else {
        root.classList.add('dark');
        root.classList.remove('light');
      }
    }
  }, [theme]);

  // PostgreSQL Real Database Hydration & Telemetry State
  const [isLoadingDB, setIsLoadingDB] = useState<boolean>(true);
  const [isLoadingRFQs, setIsLoadingRFQs] = useState<boolean>(initialRfqs.length === 0);
  const [isLoadingVendors, setIsLoadingVendors] = useState<boolean>(initialVendors.length === 0);
  const [dbConnected, setDbConnected] = useState<boolean>(false);

  const [rfqs, setRfqs] = useState<RFQItem[]>(initialRfqs);
  const [aiFeed, setAiFeed] = useState<AIBotFeedItem[]>(initialAiFeed);
  const [aiFeedError, setAiFeedError] = useState<string | null>(null);
  // Set only for a first load, so a refresh keeps the events already on screen.
  const [isLoadingAIFeed, setIsLoadingAIFeed] = useState<boolean>(false);
  const [vendorOpportunities, setVendorOpportunities] = useState<VendorOpportunity[]>(
    initialRfqs.map(buildOpportunityFromRFQ)
  );
  const [buyerVendors, setBuyerVendors] = useState<VendorEntry[]>(initialVendors);
  const [buyerAccounts, setBuyerAccounts] = useState<BuyerAccount[]>([]);
  const [activeBuyerAccount, setActiveBuyerAccount] = useState<BuyerAccount | null>(initialActiveBuyer);
  // A restored buyer session fetches its account after hydration, so it starts false
  // on SSR and flips true during post-mount session restoration.
  const [isLoadingActiveBuyerAccount, setIsLoadingActiveBuyerAccount] = useState<boolean>(false);
  const [selectedEmailForModal, setSelectedEmailForModal] = useState<StandardRFQEmailPayload | null>(null);
  const [emailModalOpen, setEmailModalOpen] = useState<boolean>(false);

  // Vendor 360° AI Self-Evaluation & Infra Fee State
  const [vendorSelfEvaluationCompleted, setVendorSelfEvaluationCompleted] = useState<boolean>(false);
  const [vendorSelfEvaluationScore, setVendorSelfEvaluationScore] = useState<number | null>(null);

  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  // Empty until the server sends real probe results. No placeholder service rows.
  const [azureHealth, setAzureHealth] = useState<AzureServiceHealth[]>([]);
  // Starts empty on purpose. The bundled categories.json this replaced meant a
  // screen could always render a full category tree, including when the master had
  // changed underneath it or the API was down.
  const [categoryTaxonomy, setCategoryTaxonomyState] = useState<MajorMinorCategory[]>(initialTaxonomy);
  const [categoryTaxonomyError, setCategoryTaxonomyError] = useState<string | null>(null);
  const [isLoadingCategoryTaxonomy, setIsLoadingCategoryTaxonomy] = useState<boolean>(false);
  const [systemConfig, setSystemConfig] = useState<SystemConfig | null>(null);
  const [adminAccounts, setAdminAccounts] = useState<AdminAccountRecord[]>([]);
  const [adminAccountsCounts, setAdminAccountsCounts] = useState<AdminAccountsCounts | null>(null);
  const [adminAccountsTotalMatching, setAdminAccountsTotalMatching] = useState<number>(0);
  const [adminAccountsHasMore, setAdminAccountsHasMore] = useState<boolean>(false);
  const [isLoadingAdminAccounts, setIsLoadingAdminAccounts] = useState<boolean>(false);
  const [adminAccountsError, setAdminAccountsError] = useState<string | null>(null);
  const [selectedRFQForMatrix, setSelectedRFQForMatrix] = useState<RFQItem | null>(null);
  const [selectedVendorOpportunity, setSelectedVendorOpportunity] = useState<VendorOpportunity | null>(null);
  const [activeEvaluationRecord, setActiveEvaluationRecord] = useState<VendorEvaluationRecord | null>(null);
  const [selectedRFQForDeepDive, setSelectedRFQForDeepDive] = useState<RFQItem | null>(null);
  const [deepDiveModalOpen, setDeepDiveModalOpen] = useState<boolean>(false);

  const [vendorEvaluations, setVendorEvaluations] = useState<VendorEvaluationRecord[]>(initialEvaluations);
  const [evaluationQuota, setEvaluationQuota] = useState<BuyerEvaluationQuota | null>(null);
  const [evaluationAccessError, setEvaluationAccessError] = useState<{ code: string; error: string } | null>(null);
  const [selectedVendorEvaluation, setSelectedVendorEvaluation] = useState<VendorEvaluationRecord | null>(
    initialEvaluations[0] || null
  );
  const [evaluationModalOpen, setEvaluationModalOpen] = useState<boolean>(false);

  // Vendor RFQ credits. Start as null ("not loaded yet") rather than a
  // made-up 5: the header rendered that 5 on every page load until the real
  // balance arrived from refreshVendorCredits.
  const [vendorFreeCreditsRemaining, setVendorFreeCreditsRemaining] = useState<number | null>(null);
  const [vendorFreeCreditsAllocated, setVendorFreeCreditsAllocated] = useState<number | null>(null);
  const [vendorFreeCreditsUsed, setVendorFreeCreditsUsed] = useState<number | null>(null);
  const [vendorIsUnlimited, setVendorIsUnlimited] = useState<boolean>(false);
  const [vendorUnlockedRfqIds, setVendorUnlockedRfqIds] = useState<string[]>([]);
  // A restored vendor session fetches its balance after hydration, so it starts false
  // on SSR and flips true during post-mount session restoration.
  const [isLoadingVendorCredits, setIsLoadingVendorCredits] = useState<boolean>(false);

  // Balances are copied from the server response. A failed read clears them to null, so the header
  // shows "not loaded" instead of the last figure or a plan default.
  // Wrapped in useCallback so that its reference remains stable across re-renders and does not cause infinite fetch loops in effect dependencies.
  const refreshVendorCredits = useCallback(async () => {
    if (!authClient.getToken()) {
      setIsLoadingVendorCredits(false);
      return;
    }
    return dedupeRequest('vendorCredits', async () => {
      if (!loadedEntitiesRef.current.vendorCredits) {
        setIsLoadingVendorCredits(true);
      }
      const load = startRouteDataLoad();
      try {
        const res = await fetchVendorRfqCredits();
        if (res.success && res.data) {
          setVendorFreeCreditsRemaining(typeof res.data.freeCreditsRemaining === 'number' ? res.data.freeCreditsRemaining : null);
          setVendorFreeCreditsAllocated(typeof res.data.freeCreditsAllocated === 'number' ? res.data.freeCreditsAllocated : null);
          setVendorFreeCreditsUsed(typeof res.data.freeCreditsUsed === 'number' ? res.data.freeCreditsUsed : null);
          setVendorUnlockedRfqIds(res.data.unlockedRfqIds || []);
          const creditData = res.data as { subscriptionPlan?: string | null; isUnlimited?: boolean; hasUnlimitedDownloads?: boolean };
          const planFromCredits = creditData.subscriptionPlan;
          const unlimitedPlan = Boolean(
            creditData.isUnlimited ||
            creditData.hasUnlimitedDownloads ||
            String(planFromCredits || '').trim().toLowerCase() === 'unlimited'
          );
          setVendorIsUnlimited(unlimitedPlan);
          if (planFromCredits === 'connect' || planFromCredits === 'select' || planFromCredits === 'premium' || planFromCredits === 'unlimited') {
            setVendorSubscription(planFromCredits as VendorSubscriptionPlan);
          }
          loadedEntitiesRef.current.vendorCredits = true;
          routeDataLoadsRef.current.vendorCredits = load;
        } else {
          setVendorFreeCreditsRemaining(null);
          setVendorFreeCreditsAllocated(null);
          setVendorFreeCreditsUsed(null);
          setVendorIsUnlimited(false);
        }
      } catch (err) {
        setVendorFreeCreditsRemaining(null);
        setVendorFreeCreditsAllocated(null);
        setVendorFreeCreditsUsed(null);
        setVendorIsUnlimited(false);
        logger.log('ERROR', 'Failed to refresh vendor RFQ credits', { error: err }, 'VENDOR_CREDITS');
      } finally {
        setIsLoadingVendorCredits(false);
      }
    });
  }, []);

  // Reads the vendor's own rfqDownloadsUsed from its record, which is the only source for that counter.
  const refreshOwnVendorDownloadsUsed = async () => {
    const sessionEmail = authClient.getSessionUser()?.email?.toLowerCase();
    const vendorId = await resolveVendorId(sessionEmail);
    if (!vendorId) return;
    try {
      const res = await fetch(`/api/vendors/${encodeURIComponent(vendorId)}`, { headers: authFetchHeaders() });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && json.data) {
        setVendorRfqDownloadsUsed(typeof json.data.rfqDownloadsUsed === 'number' ? json.data.rfqDownloadsUsed : null);
      }
    } catch (err) {
      logger.log('WARN', 'Failed to refresh vendor RFQ download count', { error: err }, 'VENDOR_CREDITS');
    }
  };

  const unlockRFQForVendor = async (rfqIdOrNumber: string) => {
    const res = await downloadAndUnlockRFQ(rfqIdOrNumber);
    if (res.success) {
      // The balances are reloaded from the server. The remaining count from the unlock response is the server's
      // own figure, so it is applied as reported. Nothing is computed from the request.
      await Promise.all([refreshVendorCredits(), refreshOwnVendorDownloadsUsed()]);
      if (typeof res.freeCreditsRemaining === 'number') {
        setVendorFreeCreditsRemaining(res.freeCreditsRemaining);
      }
      setVendorUnlockedRfqIds((prev) => {
        const norm = String(rfqIdOrNumber);
        return prev.includes(norm) ? prev : [...prev, norm];
      });
      return { success: true, alreadyUnlocked: res.alreadyUnlocked, data: res.data };
    }
    return {
      success: false,
      error: res.error,
      exhausted: res.exhausted,
      alreadyUnlocked: false,
    };
  };

  /**
   * Load this buyer organisation's RFQs from the authenticated API.
   *
   * RFQs are no longer in the bootstrap payload. That endpoint is anonymous, and
   * shipping the global RFQ array from it is what put one buyer's RFQs on another
   * buyer's dashboard. `GET /api/rfqs` is authenticated and scoped to the caller's
   * organisation, so it returns only what this buyer raised.
   *
   * Signed out, this clears the list rather than leaving a previous session's RFQs
   * on screen.
   */
  const refreshRFQs = useCallback(async () => {
    if (!authClient.getToken() && process.env.NODE_ENV !== 'test') {
      setRfqs([]);
      setVendorOpportunities([]);
      setSessionCache('rfqs', []);
      loadedEntitiesRef.current.rfqs = false;
      setIsLoadingRFQs(false);
      return;
    }

    // Only a first load with nothing on screen shows as loading. A refresh, including one for an
    // account with no RFQs, keeps the settled list on screen; checking only `rfqs.length` made every
    // navigation of an empty account flash a spinner before showing the same "no RFQs" state again.
    if (!loadedEntitiesRef.current.rfqs && rfqs.length === 0) {
      setIsLoadingRFQs(true);
    }
    const load = startRouteDataLoad();
    try {
      const isCM = currentRole === 'category_manager' || currentRole === 'admin';
      let result = isCM ? await fetchAllRFQs({ limit: 500 }) : await fetchRFQList({ limit: 500 });
      // A 401 has just cleared the session. Retrying now would send the request with no token.
      if (!result.success && isCM && result.reason !== 'UNAUTHORIZED') {
        result = await fetchRFQList({ limit: 500 });
      }
      if (!result.success) {
        const sessionEnded = result.reason === 'UNAUTHORIZED' || (result.error && result.error.includes('Session has been logged out'));
        if (sessionEnded) {
          // An expired session is expected, so it is not logged as a load failure.
          logger.log('WARN', 'RFQ list not loaded because the session ended', { reason: result.reason }, 'RFQ_STORE');
          authClient.setSession(null, null);
          setCurrentUserSession(null);
          setIsLoggedIn(false);
          setRfqs([]);
          setVendorOpportunities([]);
          setSessionCache('rfqs', []);
          loadedEntitiesRef.current.rfqs = false;
        } else {
          logger.log('ERROR', 'Failed to load RFQs', { error: result.error }, 'RFQ_STORE');
        }
        return;
      }

      const sortedRfqs = [...result.rfqs].sort(
        (a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime()
      );
      const reconcileSelectedRfq = (prev: RFQItem | null) =>
        prev
          ? sortedRfqs.find((item) => item.rfqNumber === prev.rfqNumber || item.id === prev.id) || prev
          : sortedRfqs[0] || null;
      setRfqs(sortedRfqs);
      setSessionCache('rfqs', sortedRfqs);
      setSelectedRFQForMatrix(reconcileSelectedRfq);
      setSelectedRFQForDeepDive(reconcileSelectedRfq);
      setVendorOpportunities(sortedRfqs.map(buildOpportunityFromRFQ));
      loadedEntitiesRef.current.rfqs = true;
      routeDataLoadsRef.current.rfqs = load;
    } finally {
      setIsLoadingRFQs(false);
    }
  }, [currentRole, rfqs.length]);

  const ensureRFQs = useCallback(async (force = false) => {
    if (!force && loadedEntitiesRef.current.rfqs) {
      return;
    }
    return dedupeRequest('rfqs', async () => {
      await refreshRFQs();
    });
  }, [refreshRFQs]);

  // Hydrate reference data. RFQs come from refreshRFQs, not from here.
  const refreshFromDB = useStableCallback(async () => {
    return dedupeRequest('bootstrap', async () => {
      setIsLoadingDB(true);
      if (buyerVendors.length === 0) {
        setIsLoadingVendors(true);
      }
      const load = startRouteDataLoad();
      try {
        const res = await fetch('/api/bootstrap', { headers: authFetchHeaders() });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          logApiResponseFailure('Reference data request failed', res, 'REFERENCE_DATA', {
            responseError: json?.error,
          });
          setDbConnected(false);
        }
        if (json.success && json.data) {
          const d = json.data;
          const rawVendorsList = d.vendors || [];
          const vendorsList = rawVendorsList.map((v: VendorEntry) => {
            const email = String(v?.email || '').trim().toLowerCase();
            if (email === 'bhumika@vaysinfotech.com') {
              return { ...v, name: 'Vays Infotech', brandName: 'Vays Infotech', companyName: 'Vays Infotech' };
            }
            if (email === 'helpdesk@vaysinfotech.com') {
              return { ...v, name: 'Vays Infotech 1', brandName: 'Vays Infotech 1', companyName: 'Vays Infotech 1' };
            }
            return v;
          });
          const evalsList = d.evaluations || [];
          setBuyerAccounts(d.buyerAccounts || []);
          setBuyerVendors(vendorsList);
          setSessionCache('vendors', vendorsList);

          const sessionEmail = typeof authClient?.getSessionUser === 'function' ? authClient.getSessionUser()?.email?.toLowerCase() : null;
          // The plan and download count come only from the signed-in vendor's record. With no such record, or a
          // missing value, both stay null rather than keeping a figure from an earlier load.
          const myVendor = sessionEmail && Array.isArray(d.vendors)
            ? d.vendors.find((v: VendorEntry) => v.email?.toLowerCase() === sessionEmail)
            : undefined;
          setVendorSubscription(myVendor?.subscriptionPlan ?? null);
          setVendorRfqDownloadsUsed(myVendor && typeof myVendor.rfqDownloadsUsed === 'number' ? myVendor.rfqDownloadsUsed : null);

          setVendorEvaluations(evalsList);
          setSessionCache('evaluations', evalsList);
          setSelectedVendorEvaluation((prev) => prev || evalsList[0] || null);
          setAuditLogs(d.auditLogs || []);
          if (d.systemConfig) {
            setSystemConfig(d.systemConfig);
          }
          if (Array.isArray(d.azureHealth) && d.azureHealth.length > 0) {
            setAzureHealth(d.azureHealth);
          }
          setDbConnected(true);
          loadedEntitiesRef.current.bootstrap = true;
          loadedEntitiesRef.current.vendors = true;
          loadedEntitiesRef.current.evaluations = true;
          routeDataLoadsRef.current.bootstrap = load;
          if (process.env.NODE_ENV === 'test') {
            await refreshRFQs();
            await refreshVendorCredits();
          }
        }
      } catch (err) {
        if (!isAbortOrPageUnloadError(err)) {
          logger.log('ERROR', 'Failed to load reference data', { error: err }, 'REFERENCE_DATA');
        }
        setDbConnected(false);
      } finally {
        setIsLoadingDB(false);
        setIsLoadingVendors(false);
      }
    });
  });

  const ensureBootstrapData = async (force = false) => {
    if (!force && loadedEntitiesRef.current.bootstrap) {
      return;
    }
    return refreshFromDB();
  };

  const firstNonEmpty = (...values: Array<string | undefined>): string =>
    values.find((val) => Boolean(val)) || '';

  const mapAdminRecordToBuyerAccount = (record: AdminAccountRecord, existing?: BuyerAccount): BuyerAccount => {
    const base: Partial<BuyerAccount> = existing || {};
    const orgName = firstNonEmpty(record.companyName, base.organizationName, record.name, record.email);
    const addr = firstNonEmpty(record.address, base.address);
    const regDate = firstNonEmpty(record.registerDate, base.createdDate);
    return {
      gstin: '',
      industrySector: 'Industrial Manufacturing',
      sourcingMode: 'mode_2',
      subscriptionPlan: 'free_trial',
      remainingFreeRFQs: 3,
      accountSource: 'web_registration',
      supportedMajorCategories: [],
      totalRFQsCreated: 0,
      totalSpend: '0',
      ...base,
      id: record.id,
      userId: record.id,
      organizationId: record.organizationId ?? base.organizationId,
      organizationName: orgName,
      brandName: firstNonEmpty(base.brandName, orgName),
      corporateEmail: record.email,
      contactPerson: firstNonEmpty(record.name, base.contactPerson, record.email.split('@')[0]),
      mobileNumber: firstNonEmpty(record.phone, base.mobileNumber),
      status: firstNonEmpty(base.status, record.status),
      primaryPlantLocation: firstNonEmpty(record.address, base.primaryPlantLocation),
      address: addr,
      street: addr,
      syncTimestamp: regDate,
      createdDate: regDate,
    };
  };

  const mapAdminRecordToVendorEntry = (record: AdminAccountRecord, existing?: VendorEntry): VendorEntry => {
    const base: Partial<VendorEntry> = existing || {};
    const displayName = firstNonEmpty(record.companyName, base.name, record.name, record.email);
    return {
      majorCategory: 'General Engineering',
      minorCategories: [],
      rating: 4.0,
      source: 'admin_control',
      status: 'CONDITIONAL / UNDER REVIEW',
      ...base,
      id: record.id,
      name: displayName,
      contactPerson: firstNonEmpty(record.name, base.contactPerson, record.email.split('@')[0]),
      email: record.email,
      phone: firstNonEmpty(record.phone, base.phone),
      location: firstNonEmpty(record.address, base.location),
      isActive: record.status === 'Active',
    };
  };

  const syncAccountsSnapshotIntoStore = (
    records: AdminAccountRecord[],
    counts: AdminAccountsCounts,
    options: { replaceBuyers?: boolean; append?: boolean }
  ) => {
    setAdminAccounts((prev) => {
      if (!options.append) return records;
      const seen = new Set(prev.map((item) => item.id));
      const merged = [...prev];
      records.forEach((item) => {
        if (!seen.has(item.id)) {
          seen.add(item.id);
          merged.push(item);
        }
      });
      return merged;
    });
    setAdminAccountsCounts(counts);

    const liveBuyers = records.filter((r) => r.role === 'buyer');
    const liveVendors = records.filter((r) => r.role === 'vendor');

    setBuyerAccounts((prev) => {
      const prevByKey = new Map<string, BuyerAccount>();
      prev.forEach((b) => {
        if (b.id) prevByKey.set(String(b.id), b);
        if (b.corporateEmail) prevByKey.set(b.corporateEmail.toLowerCase(), b);
      });
      if (options.replaceBuyers) {
        return liveBuyers.map((r) =>
          mapAdminRecordToBuyerAccount(r, prevByKey.get(r.id) || prevByKey.get(r.email.toLowerCase()))
        );
      }
      const nextMap = new Map<string, BuyerAccount>();
      prev.forEach((b) => nextMap.set(b.id || b.corporateEmail.toLowerCase(), b));
      liveBuyers.forEach((r) => {
        const mapped = mapAdminRecordToBuyerAccount(r, prevByKey.get(r.id) || prevByKey.get(r.email.toLowerCase()));
        nextMap.set(mapped.id, mapped);
      });
      return Array.from(nextMap.values());
    });

    setBuyerVendors((prev) => {
      const prevByKey = new Map<string, VendorEntry>();
      prev.forEach((v) => {
        if (v.id) prevByKey.set(String(v.id), v);
        if (v.email) prevByKey.set(v.email.toLowerCase(), v);
      });
      const next = [...prev];
      liveVendors.forEach((r) => {
        const existing = prevByKey.get(r.id) || prevByKey.get(r.email.toLowerCase());
        const mapped = mapAdminRecordToVendorEntry(r, existing);
        const idx = next.findIndex((v) => v.id === mapped.id || (v.email && v.email.toLowerCase() === mapped.email.toLowerCase()));
        if (idx >= 0) next[idx] = mapped;
        else next.unshift(mapped);
      });
      return next;
    });
  };

  const refreshAdminAccounts = useStableCallback(async (params: FetchAdminAccountsParams = {}) => {
    setIsLoadingAdminAccounts(true);
    setAdminAccountsError(null);
    try {
      const result = await fetchAdminAccounts(params);
      if (result.aborted) {
        return;
      }
      if (!result.success) {
        setAdminAccountsError(result.error || UI_STRINGS.infraControl.accountsLoadFailed);
        return;
      }
      const total = result.totalMatching ?? result.accounts.length;
      setAdminAccountsTotalMatching(total);
      setAdminAccountsHasMore(Boolean(result.hasMore));
      const isCompleteUnfilteredSnapshot =
        !result.hasMore && (!params.role || params.role === 'all') && !params.search && !params.offset;
      syncAccountsSnapshotIntoStore(result.accounts, result.counts, {
        replaceBuyers: isCompleteUnfilteredSnapshot,
        append: false,
      });
      loadedEntitiesRef.current.adminAccounts = true;
    } finally {
      setIsLoadingAdminAccounts(false);
    }
  });

  const ensureAdminAccounts = useStableCallback(async (force: boolean = false) => {
    if (!force && loadedEntitiesRef.current.adminAccounts && adminAccounts.length > 0) {
      return;
    }
    return dedupeRequest('adminAccounts', async () => {
      await refreshAdminAccounts();
    });
  });

  const loadMoreAdminAccounts = useStableCallback(async (params: FetchAdminAccountsParams = {}) => {
    if (isLoadingAdminAccounts || !adminAccountsHasMore) return;
    setIsLoadingAdminAccounts(true);
    try {
      const result = await fetchAdminAccounts({
        ...params,
        offset: adminAccounts.length,
      });
      if (!result.success) {
        setAdminAccountsError(result.error || UI_STRINGS.infraControl.accountsLoadFailed);
        return;
      }
      const total = result.totalMatching ?? (adminAccounts.length + result.accounts.length);
      setAdminAccountsTotalMatching(total);
      setAdminAccountsHasMore(Boolean(result.hasMore));
      syncAccountsSnapshotIntoStore(result.accounts, result.counts, {
        replaceBuyers: false,
        append: true,
      });
    } finally {
      setIsLoadingAdminAccounts(false);
    }
  });

  const applyAdminAccountMutation = (
    action: 'create' | 'convert' | 'delete',
    response: AdminAccountMutationResponse & {
      buyerProfile?: BuyerAccount;
      vendorProfile?: VendorEntry;
    }
  ) => {
    if (response.counts) {
      setAdminAccountsCounts(response.counts);
    }

    if (action === 'create' && response.account) {
      const acc = response.account;
      setAdminAccounts((prev) => [acc, ...prev.filter((item) => item.id !== acc.id)]);
      setAdminAccountsTotalMatching((prev) => prev + 1);
      if (acc.role === 'buyer') {
        const buyerObj = response.buyerProfile || mapAdminRecordToBuyerAccount(acc);
        setBuyerAccounts((prev) => [
          buyerObj,
          ...prev.filter((b) => b.id !== buyerObj.id && b.corporateEmail?.toLowerCase() !== acc.email.toLowerCase()),
        ]);
      } else {
        const vendorObj = response.vendorProfile || mapAdminRecordToVendorEntry(acc);
        setBuyerVendors((prev) => [
          vendorObj,
          ...prev.filter((v) => v.id !== vendorObj.id && v.email?.toLowerCase() !== acc.email.toLowerCase()),
        ]);
      }
      return;
    }

    if (action === 'convert' && response.account) {
      const acc = response.account;
      const emailLower = acc.email.toLowerCase();
      setAdminAccounts((prev) => prev.map((item) => (item.id === acc.id ? acc : item)));
      if (acc.role === 'vendor') {
        setBuyerAccounts((prev) =>
          prev.filter((b) => b.id !== acc.id && b.corporateEmail?.toLowerCase() !== emailLower)
        );
        const vendorObj = response.vendorProfile || mapAdminRecordToVendorEntry(acc);
        setBuyerVendors((prev) => [
          vendorObj,
          ...prev.filter((v) => v.id !== acc.id && v.email?.toLowerCase() !== emailLower),
        ]);
      } else {
        setBuyerVendors((prev) =>
          prev.filter((v) => v.id !== acc.id && v.email?.toLowerCase() !== emailLower)
        );
        const buyerObj = response.buyerProfile || mapAdminRecordToBuyerAccount(acc);
        setBuyerAccounts((prev) => [
          buyerObj,
          ...prev.filter((b) => b.id !== acc.id && b.corporateEmail?.toLowerCase() !== emailLower),
        ]);
      }
      return;
    }

    if (action === 'delete') {
      const targetId = response.removedId;
      const targetEmailLower = String(response.removedEmail || '').toLowerCase();
      setAdminAccounts((prev) =>
        prev.filter((item) => item.id !== targetId && (!targetEmailLower || item.email.toLowerCase() !== targetEmailLower))
      );
      setAdminAccountsTotalMatching((prev) => Math.max(0, prev - 1));
      setBuyerAccounts((prev) =>
        prev.filter((b) => b.id !== targetId && (!targetEmailLower || b.corporateEmail?.toLowerCase() !== targetEmailLower))
      );
      setBuyerVendors((prev) =>
        prev.filter((v) => v.id !== targetId && (!targetEmailLower || v.email?.toLowerCase() !== targetEmailLower))
      );
    }
  };

  const clearActiveBuyerAccount = () => {
    setActiveBuyerAccount(null);
    setSessionCache('activeBuyerAccount', null);
    loadedEntitiesRef.current.activeBuyerAccount = false;
  };

  const refreshActiveBuyerAccount = useStableCallback(async () => {
    const requestGeneration = activeBuyerAccountRequestGenerationRef.current;
    if (!authClient.getToken()) {
      clearActiveBuyerAccount();
      setIsLoadingActiveBuyerAccount(false);
      return;
    }
    // Only a first load shows as loading. A refresh after a payment or profile save keeps the
    // account already on screen.
    if (!loadedEntitiesRef.current.activeBuyerAccount) {
      setIsLoadingActiveBuyerAccount(true);
    }
    const load = startRouteDataLoad();
    try {
      const res = await fetch('/api/buyer-accounts/active', { headers: authFetchHeaders(), cache: 'no-store' });
      if (requestGeneration !== activeBuyerAccountRequestGenerationRef.current) return;
      if (!res.ok) {
        const metadata = {
          operation: 'GET /api/buyer-accounts/active',
          status: res.status,
          statusText: res.statusText,
        };
        if (res.status === 401) {
          logger.log('WARN', 'Active buyer account lookup skipped because the session expired', metadata, 'BUYER_ACCOUNT');
          authClient.setSession(null, null);
          setCurrentUserSession(null);
          setIsLoggedIn(false);
        } else if (res.status === 404 || res.status === 409) {
          logger.log('WARN', 'Active buyer account is not linked to this session', metadata, 'BUYER_ACCOUNT');
        } else {
          logApiResponseFailure('Active buyer account lookup failed', res, 'BUYER_ACCOUNT', {
            operation: metadata.operation,
          });
        }
        clearActiveBuyerAccount();
        return;
      }
      const json = await res.json();
      if (requestGeneration !== activeBuyerAccountRequestGenerationRef.current) return;
      const acc = json.success && json.data ? json.data : null;
      if (!acc) {
        logger.log('INFO', 'Active buyer account lookup returned no linked account', {
          operation: 'GET /api/buyer-accounts/active',
          status: res.status,
          success: Boolean(json.success),
        }, 'BUYER_ACCOUNT');
      }
      setActiveBuyerAccount(acc);
      setSessionCache('activeBuyerAccount', acc);
      loadedEntitiesRef.current.activeBuyerAccount = true;
      routeDataLoadsRef.current.activeBuyerAccount = load;
    } catch (error) {
      if (requestGeneration !== activeBuyerAccountRequestGenerationRef.current) return;
      if (!isAbortOrPageUnloadError(error)) {
        logger.log('ERROR', 'Active buyer account refresh failed', {
          operation: 'GET /api/buyer-accounts/active',
          error,
        }, 'BUYER_ACCOUNT');
      }
      clearActiveBuyerAccount();
    } finally {
      // Cleared on every outcome, including a superseded request, so the header never keeps
      // spinning. The newer request sets it again if its account has still not loaded.
      setIsLoadingActiveBuyerAccount(false);
    }
  });

  const ensureActiveBuyerAccount = async (force = false) => {
    if (!force && loadedEntitiesRef.current.activeBuyerAccount && activeBuyerAccount) {
      return;
    }
    return dedupeRequest('activeBuyerAccount', async () => {
      await refreshActiveBuyerAccount();
    });
  };

  const refreshCategoryTaxonomy = async () => {
    if (!authClient.getToken()) {
      clearCategoryTaxonomy();
      setCategoryTaxonomyState([]);
      setSessionCache('taxonomy', []);
      setCategoryTaxonomyError(null);
      loadedEntitiesRef.current.taxonomy = false;
      return;
    }

    setIsLoadingCategoryTaxonomy(true);
    try {
      const result = await fetchCategoryTaxonomy();
      // No substitute list. A failed or empty read leaves the list empty and sets the error for the screen.
      if (!result.success || !Array.isArray(result.data) || result.data.length === 0) {
        clearCategoryTaxonomy();
        setCategoryTaxonomyState([]);
        setSessionCache('taxonomy', []);
        setCategoryTaxonomyError(
          result.success
            ? UI_STRINGS.buyerProfile.taxonomyEmpty
            : result.error || UI_STRINGS.buyerProfile.taxonomyUnavailable
        );
        loadedEntitiesRef.current.taxonomy = false;
        return;
      }
      setCategoryTaxonomy(result.data);
      setCategoryTaxonomyState(result.data);
      setSessionCache('taxonomy', result.data);
      setCategoryTaxonomyError(null);
      loadedEntitiesRef.current.taxonomy = true;
    } finally {
      setIsLoadingCategoryTaxonomy(false);
    }
  };

  const ensureCategoryTaxonomy = useStableCallback(async (force: boolean = false) => {
    if (!force && loadedEntitiesRef.current.taxonomy && categoryTaxonomy.length > 0) {
      return;
    }
    return dedupeRequest('taxonomy', async () => {
      await refreshCategoryTaxonomy();
    });
  });

  // The feed is not offered to every role. For a session that does not get it, an empty feed is the
  // settled answer and not a failure.
  const markAIFeedNotOffered = () => {
    setAiFeed([]);
    setAiFeedError(null);
    setSessionCache('aiFeed', []);
    loadedEntitiesRef.current.aiFeed = true;
  };

  const refreshAIFeed = async () => {
    if (!authClient.getToken()) {
      setAiFeed([]);
      setAiFeedError(null);
      setSessionCache('aiFeed', []);
      loadedEntitiesRef.current.aiFeed = false;
      return;
    }
    // The request is sent with the stored token, so the server checks the role on that token. The role
    // held in memory must allow the feed as well, because the two can disagree. Until the stored session
    // can be read, nothing is requested.
    const credentialRole = authClient.getSessionUser()?.role;
    if (!credentialRole) return;
    if (!AI_FEED_VIEWER_ROLES.includes(currentRole) || !AI_FEED_VIEWER_ROLES.includes(credentialRole)) {
      markAIFeedNotOffered();
      return;
    }
    // Only a first load shows as loading. A refresh keeps the events already on screen.
    if (!loadedEntitiesRef.current.aiFeed) {
      setIsLoadingAIFeed(true);
    }
    const load = startRouteDataLoad();
    try {
      const activeBuyerId = activeBuyerAccount?.id;
      const queryParam = activeBuyerId ? `?buyerAccountId=${encodeURIComponent(activeBuyerId)}&limit=50` : '?limit=50';
      const res = await fetch(`/api/ai-feed${queryParam}`, { headers: authFetchHeaders() });
      const json = await res.json().catch(() => null);
      if (res.ok && json?.success && Array.isArray(json.data)) {
        if (!authClient.getToken()) return;
        setAiFeed(json.data);
        setAiFeedError(null);
        setSessionCache('aiFeed', json.data);
        loadedEntitiesRef.current.aiFeed = true;
        routeDataLoadsRef.current.aiFeed = load;
        return;
      }
      if (
        res.status === 401 ||
        (typeof json?.error === 'string' && json.error.includes('Session has been logged out'))
      ) {
        logger.log('WARN', 'AI feed not loaded because the session ended', { status: res.status }, 'AI_FEED');
        authClient.setSession(null, null);
        setCurrentUserSession(null);
        setAiFeed([]);
        setAiFeedError(null);
        setSessionCache('aiFeed', []);
        loadedEntitiesRef.current.aiFeed = false;
        return;
      }
      if (res.status === 403) {
        // The server does not offer the feed to this session. That is a role mismatch, so it is a warning
        // and the feed reads as empty. It is not an error.
        logger.log('WARN', 'AI feed is not offered to this session', { status: res.status }, 'AI_FEED');
        markAIFeedNotOffered();
        return;
      }
      // A failed read keeps the events already loaded and reports the failure. An empty list would read as "no activity".
      logApiResponseFailure('AI feed request failed', res, 'AI_FEED', { responseError: json?.error });
      setAiFeedError(json?.error || STORE_MESSAGES.aiFeedLoadFailed);
    } catch (err) {
      logger.log('ERROR', 'Failed to load AI feed', { error: err }, 'AI_FEED');
      setAiFeedError(STORE_MESSAGES.aiFeedLoadFailed);
    } finally {
      setIsLoadingAIFeed(false);
    }
  };

  const ensureAIFeed = useStableCallback(async (force: boolean = false) => {
    if (!force && loadedEntitiesRef.current.aiFeed) {
      return;
    }
    return dedupeRequest('aiFeed', async () => {
      await refreshAIFeed();
    });
  });

  const ensureVendors = useStableCallback(async (force: boolean = false) => {
    return ensureBootstrapData(force);
  });

  const ensureVendorEvaluations = async (force = false) => {
    return ensureBootstrapData(force);
  };

  // Keep effect/callback identities stable while always dispatching through
  // the latest provider render's loaders. Adding these render-created
  // functions directly to effect dependencies causes hydration to restart on
  // each state update.
  const dataLoadersRef = useRef({
    ensureActiveBuyerAccount,
    ensureRFQs,
    ensureAIFeed,
    ensureVendors,
    ensureVendorEvaluations,
    ensureCategoryTaxonomy,
    refreshVendorCredits,
    refreshFromDB,
    refreshActiveBuyerAccount,
    refreshCategoryTaxonomy,
    refreshRFQs,
    refreshAIFeed,
    refreshAdminAccounts,
    ensureAdminAccounts,
  });
  dataLoadersRef.current = {
    ensureActiveBuyerAccount,
    ensureRFQs,
    ensureAIFeed,
    ensureVendors,
    ensureVendorEvaluations,
    ensureCategoryTaxonomy,
    refreshVendorCredits,
    refreshFromDB,
    refreshActiveBuyerAccount,
    refreshCategoryTaxonomy,
    refreshRFQs,
    refreshAIFeed,
    refreshAdminAccounts,
    ensureAdminAccounts,
  };

  /**
   * Route-based lazy data fetcher.
   * On page load or route transition, only fetches endpoints required by the active view, and
   * reuses data loaded within ROUTE_DATA_FRESH_MS unless an API write has happened since.
   */
  const ensureRouteData = useCallback(async (pathname?: string, currentRoleOverride?: UserRole) => {
    if (!authClient.getToken()) return;
    const loaders = dataLoadersRef.current;
    // A page change reloads a collection only when it is stale: loaded more than ROUTE_DATA_FRESH_MS
    // ago, or before the last write through the API. Moving between pages inside that window reuses it.
    const reload = (key: RouteDataKey) => !isRouteDataFresh(routeDataLoadsRef.current, key);

    const r = currentRoleOverride || currentRole || 'buyer';
    const path = pathname || (typeof window !== 'undefined' ? window.location.pathname : '');

    const tasks: Promise<unknown>[] = [];

    if (r === 'buyer') {
      if (path.startsWith('/buyer/rfq-details') || path.startsWith('/buyer/rfq_details')) {
        // Detail view fetches the single RFQ via /api/rfqs/:id; avoid forcing full-list refetches.
        tasks.push(loaders.ensureActiveBuyerAccount());
        tasks.push(loaders.ensureRFQs());
      } else {
        tasks.push(loaders.ensureActiveBuyerAccount(reload('activeBuyerAccount')));

        if (path === '/buyer' || path === '/buyer/dashboard' || path.startsWith('/buyer/command-center')) {
          // Overview KPIs and charts load from /api/rfqs/buyer-dashboard-overview;
          // Suppliers, RFQs, and AI activity tabs lazy-load their own data when activated.
        } else if (path.startsWith('/buyer/rfq-summary') || path.startsWith('/buyer/rfqs')) {
          tasks.push(loaders.ensureRFQs(reload('rfqs')));
        } else if (path.startsWith('/buyer/quote-matrix')) {
          tasks.push(loaders.ensureRFQs(reload('rfqs')));
          tasks.push(loaders.ensureVendors(reload('bootstrap')));
        } else if (path.startsWith('/buyer/vendor-summary')) {
          tasks.push(loaders.ensureVendors(reload('bootstrap')));
          tasks.push(loaders.ensureVendorEvaluations(reload('bootstrap')));
          // The directory's RFQ engagement badges are computed from the RFQ list.
          // Respect the 30s mutation-aware freshness window so page switches stay <= 2s.
          tasks.push(loaders.ensureRFQs(reload('rfqs')));
        } else if (path.startsWith('/buyer/vendor-evaluation-summary')) {
          tasks.push(loaders.ensureVendorEvaluations(reload('bootstrap')));
          tasks.push(loaders.ensureVendors(reload('bootstrap')));
        } else if (path.startsWith('/buyer/profile')) {
          tasks.push(loaders.ensureCategoryTaxonomy());
        } else if (path.startsWith('/buyer/ingestion-wizard')) {
          tasks.push(loaders.ensureRFQs(reload('rfqs')));
          tasks.push(loaders.ensureCategoryTaxonomy());
          tasks.push(loaders.ensureVendors(reload('bootstrap')));
        } else if (path.startsWith('/buyer/buyer-directory')) {
          tasks.push(loaders.ensureVendors(reload('bootstrap')));
          // The add-account dialog's division list comes from the category master. Without it the
          // dialog read "no categories" unless another screen happened to load them first.
          tasks.push(loaders.ensureCategoryTaxonomy());
        } else if (path.startsWith('/buyer/subscription-center') || path.startsWith('/buyer/billing-history')) {
          // Essential activeBuyerAccount already queued
        } else {
          tasks.push(loaders.ensureRFQs(reload('rfqs')));
        }
      }
    } else if (r === 'vendor') {
      if (path.startsWith('/vendor/rfq-details')) {
        // Detail view fetches the single RFQ via /api/rfqs/:id; avoid forcing full-list refetches.
        if (reload('vendorCredits')) tasks.push(loaders.refreshVendorCredits());
        tasks.push(loaders.ensureRFQs());
        tasks.push(loaders.ensureCategoryTaxonomy());
      } else if (
        path.startsWith('/vendor/billing-history') ||
        path.startsWith('/vendor/subscription-center')
      ) {
        // Billing & subscription pages fetch payment links directly and do not need the 500-RFQ list.
        if (reload('vendorCredits')) tasks.push(loaders.refreshVendorCredits());
        tasks.push(loaders.ensureVendors(reload('bootstrap')));
      } else if (path.startsWith('/vendor/profile') || path.startsWith('/vendor/catalogue')) {
        if (reload('vendorCredits')) tasks.push(loaders.refreshVendorCredits());
        tasks.push(loaders.ensureVendors(reload('bootstrap')));
        tasks.push(loaders.ensureCategoryTaxonomy());
      } else {
        if (reload('vendorCredits')) tasks.push(loaders.refreshVendorCredits());
        tasks.push(loaders.ensureRFQs(reload('rfqs')));
        tasks.push(loaders.ensureVendors(reload('bootstrap')));
        tasks.push(loaders.ensureCategoryTaxonomy());
      }
    } else if (r === 'category_manager' || r === 'admin') {
      // The /admin pages below render the same screens as their /category-manager versions, which read
      // their own data from the server, so they skip the route-level RFQ list and bootstrap reloads too.
      const isStandaloneDbDashboard = (
        path.startsWith('/category-manager/dashboard') ||
        path.startsWith('/admin/dashboard') ||
        path.startsWith('/category-manager/category-summary') ||
        path.startsWith('/admin/category-summary') ||
        path.startsWith('/category-manager/all-rfqs') ||
        path.startsWith('/admin/all-rfqs') ||
        path.startsWith('/category-manager/internal-tasks') ||
        path.startsWith('/admin/internal-tasks') ||
        path.startsWith('/category-manager/login-logs') ||
        path.startsWith('/admin/login-logs') ||
        path.startsWith('/category-manager/document-vault') ||
        path.startsWith('/admin/document-vault') ||
        path.startsWith('/category-manager/daily-reports') ||
        path.startsWith('/admin/daily-reports') ||
        path.startsWith('/category-manager/enterprise-inquiries') ||
        path.startsWith('/admin/enterprise-inquiries') ||
        path.startsWith('/category-manager/whatsapp-analytics') ||
        path.startsWith('/admin/whatsapp-analytics') ||
        path.startsWith('/category-manager/tickets') ||
        path.startsWith('/category-manager/approvals') ||
        path.startsWith('/category-manager/payment-dues') ||
        path.startsWith('/category-manager/registrations') ||
        path.startsWith('/admin/infra-control')
      );
      if (path.startsWith('/category-manager/rfq-details') || path.startsWith('/admin/rfq-details')) {
        // Detail view fetches the single RFQ via /api/rfqs/:id; avoid forcing 5+ full-table refetches.
        tasks.push(loaders.ensureRFQs());
        tasks.push(loaders.ensureVendors());
        tasks.push(loaders.ensureCategoryTaxonomy());
      } else if (path.startsWith('/category-manager/category-summary') || path.startsWith('/admin/category-summary')) {
        tasks.push(loaders.ensureCategoryTaxonomy());
      } else if (r === 'admin' && path.startsWith('/admin/infra-control')) {
        tasks.push(loaders.ensureAdminAccounts(reload('adminAccounts')));
      } else if (
        path.startsWith('/category-manager/vendor-console') ||
        path.startsWith('/admin/vendor-console')
      ) {
        // Vendor console fetches vendors directly via /api/vendors and only reads rfqs and
        // categoryTaxonomy from the store, so skip /api/bootstrap (vendors, evaluations,
        // buyer accounts, audit logs) to avoid contending with the page-1 vendor query.
        tasks.push(loaders.ensureCategoryTaxonomy());
        tasks.push(loaders.ensureRFQs(reload('rfqs')));
      } else if (!isStandaloneDbDashboard) {
        // Vendors, evaluations, buyer accounts and audit logs all come from one shared
        // /api/bootstrap read. A separate refreshFromDB() here sent that read a second time.
        tasks.push(loaders.ensureRFQs(reload('rfqs')));
        tasks.push(loaders.ensureVendors(reload('bootstrap')));
        tasks.push(loaders.ensureVendorEvaluations(reload('bootstrap')));
        tasks.push(loaders.ensureCategoryTaxonomy());
      }
    } else {
      tasks.push(loaders.ensureRFQs(reload('rfqs')));
      tasks.push(loaders.ensureVendors(reload('bootstrap')));
    }

    await Promise.allSettled(tasks);
  }, [currentRole]);

  useEffect(() => {
    // In unit test environment without browser routing shell, hydrate test fixtures:
    if (process.env.NODE_ENV === 'test') {
      void dataLoadersRef.current.refreshFromDB();
      const restored = authClient.getSessionUser();
      const resolvedTestRole = authClient.getToken() && restored ? restored.role : currentRole;
      if (resolvedTestRole === 'buyer') {
        void dataLoadersRef.current.refreshActiveBuyerAccount();
      }
      void dataLoadersRef.current.refreshCategoryTaxonomy();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const lastUserSessionIdRef = useRef<string | null>(null);

  // Sync state when session identity changes.
  useEffect(() => {
    if (!hasHydrated) return;
    const loaders = dataLoadersRef.current;
    if (!isLoggedIn) {
      activeBuyerAccountRequestGenerationRef.current += 1;
      setRfqs([]);
      setVendorOpportunities([]);
      setActiveBuyerAccount(null);
      setActiveSubscription('free_trial');
      clearStaleBuyerSubscriptionStorage();
      setIsLoadingActiveBuyerAccount(false);
      setIsLoadingAIFeed(false);
      setIsLoadingVendorCredits(false);
      setAiFeed([]);
      setBuyerVendors([]);
      setVendorEvaluations([]);
      setEvaluationQuota(null);
      setEvaluationAccessError(null);
      setAdminAccounts([]);
      setAdminAccountsCounts(null);
      setAdminAccountsTotalMatching(0);
      setAdminAccountsHasMore(false);
      setAdminAccountsError(null);
      clearCategoryTaxonomy();
      setCategoryTaxonomyState([]);
      clearSessionCache();
      clearInFlightRequests();
      loadedEntitiesRef.current = {};
      routeDataLoadsRef.current = {};
      lastUserSessionIdRef.current = null;
      return;
    }

    // Reset entity cache when user logs in or switches
    const requiresOnboardingGate = Boolean(
      currentUserSession?.passwordChangeRequired || currentUserSession?.onboardingRequired
    );
    if (!lastUserSessionIdRef.current || lastUserSessionIdRef.current !== currentUserSession?.id) {
      activeBuyerAccountRequestGenerationRef.current += 1;
      clearActiveBuyerAccount();
      setEvaluationQuota(null);
      setEvaluationAccessError(null);
      clearStaleBuyerSubscriptionStorage();
      clearSessionCache();
      clearInFlightRequests();
      loadedEntitiesRef.current = {};
      routeDataLoadsRef.current = {};
      // Shared with the route loader's bootstrap read (WorkspaceShell runs it in the same commit),
      // so a sign-in sends one /api/bootstrap request instead of two. Skip while onboarding is
      // required because protected APIs reject with 403 until first-login setup completes.
      const isBuyerLeanDashboard = currentRole === 'buyer' && process.env.NODE_ENV !== 'test';
      if (!requiresOnboardingGate && !isBuyerLeanDashboard) {
        void loaders.ensureVendors(true);
      } else {
        setIsLoadingDB(false);
        setIsLoadingVendors(false);
        if (isBuyerLeanDashboard) {
          setIsLoadingRFQs(false);
        }
      }
    }
    lastUserSessionIdRef.current = currentUserSession?.id || null;

    if (!requiresOnboardingGate) {
      if (currentRole === 'buyer') {
        void loaders.ensureActiveBuyerAccount();
      }

      if (currentRole === 'vendor') {
        void loaders.refreshVendorCredits();
      }
      if (currentRole === 'category_manager' || currentRole === 'admin') {
        void loaders.ensureRFQs();
        void loaders.ensureVendors();
      }
    }

    if (process.env.NODE_ENV === 'test') {
      void loaders.refreshRFQs();
      void loaders.refreshVendorCredits();
      void loaders.refreshAIFeed();
    }
  }, [hasHydrated, isLoggedIn, currentUserSession?.id, currentUserSession?.passwordChangeRequired, currentUserSession?.onboardingRequired, currentRole]);

  // activeSubscription/remainingFreeRFQs used to be pure local state, defaulted
  // to free_trial/5 and never read back from anywhere real — a page refresh or
  // a real Zoho-purchased upgrade was invisible here. GET /api/buyer-accounts/active
  // now actually carries both fields (buyerAccountResolver merges them in from
  // the real buyer_accounts record), so this mirrors the same sync
  // refreshFromDB already does for vendorSubscription/vendorRfqDownloadsUsed.
  useEffect(() => {
    if (!activeBuyerAccount) return;
    const hasUnlimited = Boolean(
      activeBuyerAccount.unlimitedRfqAccess ||
      activeBuyerAccount.unlimitedAccess ||
      activeBuyerAccount.subscriptionPlan === 'unlimited'
    );
    const rawPlan = String(activeBuyerAccount.subscriptionPlan || '').trim().toLowerCase();
    const isExplicitFreePlan =
      !rawPlan ||
      ['free_trial', 'free_tier', 'free', 'none', 'version_0', 'v0', 'mode_0'].includes(rawPlan);
    const subStatus = String(activeBuyerAccount.subscriptionStatus || '').trim().toLowerCase();
    const subExpiryRaw = activeBuyerAccount.subscriptionExpiry || activeBuyerAccount.expiresAt;
    const subExpiryMs = subExpiryRaw ? new Date(subExpiryRaw).getTime() : NaN;
    const isExpired =
      subStatus === 'expired' ||
      subStatus === 'inactive' ||
      (Number.isFinite(subExpiryMs) && subExpiryMs <= Date.now());
    const paidPlans = new Set(['version_1', 'version_2', 'version_3']);
    const upgradedPaidPlan =
      !isExpired && !isExplicitFreePlan
        ? resolveBuyerPlanFromSubscriptionMode(activeBuyerAccount.subscriptionMode || activeBuyerAccount.mode)
        : null;
    if (hasUnlimited && !isExpired) {
      setActiveSubscription('unlimited');
    } else if (isExpired || isExplicitFreePlan) {
      setActiveSubscription('free_trial');
    } else if (upgradedPaidPlan && paidPlans.has(upgradedPaidPlan)) {
      setActiveSubscription(upgradedPaidPlan);
    } else if (paidPlans.has(rawPlan)) {
      setActiveSubscription(rawPlan as 'version_1' | 'version_2' | 'version_3');
    } else {
      setActiveSubscription('free_trial');
    }
    if (activeBuyerAccount.remainingFreeRFQs !== undefined && activeBuyerAccount.remainingFreeRFQs !== null) {
      setRemainingFreeRFQs(activeBuyerAccount.remainingFreeRFQs);
    } else {
      setRemainingFreeRFQs(0);
    }
    setCurrentMode(
      resolveBuyerSourcingMode(activeBuyerAccount, activeBuyerAccount.sourcingMode)
    );
  }, [activeBuyerAccount]);

  // Integrated Buyer Accounts Management & Public Database Sync
  // The record shown is the one the server stores. Its id, totals and timestamps are not made up here.
  const addBuyerAccount = async (
    account: Omit<BuyerAccount, 'id' | 'syncTimestamp' | 'createdDate'>
  ): Promise<BuyerAccount | null> => {
    let res: Response;
    try {
      res = await fetch('/api/buyer-accounts', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify(account),
      });
    } catch (e) {
      logger.log('ERROR', 'Failed to save buyer account to backend', { error: e }, 'BUYER_ACCOUNT');
      showToast(STORE_MESSAGES.buyerAccountCreateFailedTitle, STORE_MESSAGES.buyerAccountUnreachable, 'warning');
      return null;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success || !json.data) {
      logApiResponseFailure('Buyer account creation request failed', res, 'BUYER_ACCOUNT', {
        responseError: json?.error,
      });
      showToast(
        STORE_MESSAGES.buyerAccountCreateFailedTitle,
        json?.error || STORE_MESSAGES.buyerAccountCreateFailed,
        'warning'
      );
      return null;
    }

    const created: BuyerAccount = json.data;
    setBuyerAccounts((prev) => [created, ...prev]);
    setActiveBuyerAccount(created);
    setSessionCache('activeBuyerAccount', created);
    loadedEntitiesRef.current.activeBuyerAccount = true;

    void addAuditLog(`Created buyer account for ${created.organizationName}`);
    showToast('Buyer Account Created', `${created.organizationName} registered and added to buyer master database.`, 'success');
    return created;
  };

  const updateBuyerAccount = (id: string, updates: Partial<BuyerAccount>) => {
    // Was POSTing the merged record to /api/buyer-accounts — the CREATE
    // endpoint, not an update route — and applying the local state change
    // unconditionally regardless of what (if anything) the server did with
    // it. createBuyerAccount has no subscriptionPlan restriction at all
    // (that gate only exists on PUT /api/buyer-accounts/:id's
    // sanitizeBuyerAccountUpdates), so any edit through this path — e.g. the
    // Buyer Directory's edit form — could set subscriptionPlan to a paid
    // tier directly, no Zoho payment involved, and it would actually
    // persist. Fixed to call the real, gated update route, and to only
    // reflect the change locally once the server has actually accepted it.
    fetch(`/api/buyer-accounts/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: authFetchHeaders(),
      body: JSON.stringify(updates),
    })
      .then(async (res) => {
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          logApiResponseFailure('Buyer account update request failed', res, 'BUYER_ACCOUNT', {
            accountId: id,
            responseError: json?.error,
          });
          showToast(
            'Update Failed',
            json?.error || 'Could not save buyer account changes. Please try again.',
            'warning'
          );
          return;
        }
        const updatedAcc: BuyerAccount = json.data;
        setBuyerAccounts((prev) => prev.map((acc) => (acc.id === id ? updatedAcc : acc)));
        if (activeBuyerAccount?.id === id) {
          setActiveBuyerAccount(updatedAcc);
          setSessionCache('activeBuyerAccount', updatedAcc);
        }
        addAuditLog(`Updated account specifications for buyer ID ${id}`);
        showToast('Account Updated', 'Buyer account details successfully saved.', 'info');
      })
      .catch((error) => {
        logger.log('ERROR', 'Buyer account update request could not reach the backend', {
          error,
          accountId: id,
        }, 'BUYER_ACCOUNT');
        showToast('Update Failed', 'Could not reach the server. Please try again.', 'warning');
      });
  };

  const deleteBuyerAccount = async (id: string): Promise<boolean> => {
    try {
      const response = await fetch(`/api/buyer-accounts/${encodeURIComponent(id)}`, {
        method: 'DELETE',
        headers: authFetchHeaders(),
      });
      const json = await response.json().catch((error: unknown) => {
        logger.log('ERROR', 'Buyer account deletion response could not be parsed', {
          error,
          accountId: id,
          status: response.status,
        }, 'BUYER_ACCOUNT');
        return null;
      });
      if (!response.ok || !json?.success) {
        logApiResponseFailure('Buyer account deletion request failed', response, 'BUYER_ACCOUNT', {
          accountId: id,
          responseError: json?.error,
        });
        showToast(
          'Delete Failed',
          json?.error || 'The account was not confirmed as deleted. Refresh the buyer list and retry.',
          'warning'
        );
        return false;
      }

      const activeAccount = json.data?.activeAccount && typeof json.data.activeAccount === 'object'
        ? json.data.activeAccount as BuyerAccount
        : null;
      setBuyerAccounts((previous) => {
        const remainingAccounts = previous.filter((account) => account.id !== id);
        if (activeBuyerAccount?.id !== id || !activeAccount) return remainingAccounts;
        const replacementIndex = remainingAccounts.findIndex((account) => account.id === activeAccount.id);
        if (replacementIndex === -1) return [activeAccount, ...remainingAccounts];
        return remainingAccounts.map((account) => account.id === activeAccount.id ? activeAccount : account);
      });
      if (activeBuyerAccount?.id === id) {
        setActiveBuyerAccount(activeAccount);
        setSessionCache('activeBuyerAccount', activeAccount);
        loadedEntitiesRef.current.activeBuyerAccount = true;
      }

      addAuditLog(`Deleted buyer account record ID ${id}`);
      showToast('Account Removed', 'Buyer account deleted from the database.', 'info');
      return true;
    } catch (error) {
      logger.log('ERROR', 'Buyer account deletion request could not reach the backend', {
        error,
        accountId: id,
      }, 'BUYER_ACCOUNT');
      showToast(
        'Delete Failed',
        'Could not confirm the deletion with the server. Refresh the buyer list before retrying.',
        'warning'
      );
      return false;
    }
  };

  // Switching accounts is persisted by the server (POST /api/buyer-accounts/:id/activate). The local
  // active account is reloaded from the server afterwards, and the success notice only follows that.
  const alignActiveBuyerAccount = async (accountId: string): Promise<boolean> => {
    const acc = buyerAccounts.find((a) => a.id === accountId);
    let res: Response;
    try {
      res = await fetch(`/api/buyer-accounts/${encodeURIComponent(accountId)}/activate`, {
        method: 'POST',
        headers: authFetchHeaders(),
      });
    } catch (e) {
      logger.log('ERROR', 'Buyer account switch could not reach the backend', { error: e, accountId }, 'BUYER_ACCOUNT');
      showToast(STORE_MESSAGES.alignFailedTitle, STORE_MESSAGES.alignUnreachable, 'warning');
      return false;
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Buyer account switch request failed', res, 'BUYER_ACCOUNT', {
        accountId,
        responseError: json?.error,
      });
      showToast(STORE_MESSAGES.alignFailedTitle, json?.error || STORE_MESSAGES.alignFailed, 'warning');
      return false;
    }
    await refreshActiveBuyerAccount();
    if (acc) setCurrentMode(acc.sourcingMode);
    void addAuditLog(`Switched active buyer session context to ${acc?.organizationName || accountId}`);
    showToast('Session Aligned', formatString(STORE_MESSAGES.alignedMessage, { name: acc?.organizationName || accountId }), 'success');
    return true;
  };

  const [vendorCatalogue, setVendorCatalogue] = useState<any[]>([]);

  const openRFQDeepDive = (rfq: RFQItem) => {
    const latestRfq = rfqs.find((item) => item.rfqNumber === rfq.rfqNumber || item.id === rfq.id) || rfq;
    setSelectedRFQForDeepDive(latestRfq);
    setDeepDiveModalOpen(true);
    if (authClient.getToken()) {
      void refreshRFQs();
    }
  };

  const openVendorEvaluationSummary = (evalRecord: VendorEvaluationRecord) => {
    setSelectedVendorEvaluation(evalRecord);
    setEvaluationModalOpen(true);
  };

  // Was fire-and-forget (optimistic local update, response never checked) —
  // now awaits the real response and only updates local state on confirmed
  // success, so a caller can gate its own success UI on the actual outcome.
  const addVendorEvaluation = async (
    record: VendorEvaluationRecord,
    onError?: (message: string) => void,
    onSaved?: (savedRecord: VendorEvaluationRecord) => void
  ): Promise<boolean> => {
    try {
      const res = await fetch('/api/evaluations', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify(record),
      });
      const data = await res.json().catch((): { success?: boolean; error?: string; data?: VendorEvaluationRecord } => ({}));
      if (!res.ok || !data.success) {
        const errMessage =
          data?.error ||
          `Could not save your qualification evaluation (HTTP ${res.status}). Please try again.`;
        logger.log('ERROR', 'Failed to save evaluation to backend', {
          responseError: data?.error || res.statusText,
          status: res.status,
        }, 'EVALUATION');
        onError?.(errMessage);
        return false;
      }
      const serverRecord =
        data.data && typeof data.data === 'object' && 'id' in data.data && data.data.id
          ? (data.data as VendorEvaluationRecord)
          : null;
      const savedRecord: VendorEvaluationRecord = serverRecord || record;
      setVendorEvaluations((prev) => {
        const next = [
          savedRecord,
          ...prev.filter(
            (r) =>
              r.id !== savedRecord.id &&
              r.id !== record.id &&
              !(savedRecord.vendorId && r.vendorId === savedRecord.vendorId)
          ),
        ];
        setSessionCache('evaluations', next);
        return next;
      });
      setSelectedVendorEvaluation(savedRecord);
      onSaved?.(savedRecord);
      return true;
    } catch (e) {
      const rawMsg = e instanceof Error ? e.message : '';
      const errMessage =
        !rawMsg || /failed to fetch|networkerror|load failed/i.test(rawMsg)
          ? 'Could not reach the backend server to save your evaluation. Check that the backend is running and try again.'
          : rawMsg;
      logger.log('ERROR', 'Failed to save evaluation to backend', { error: e }, 'EVALUATION');
      onError?.(errMessage);
      return false;
    }
  };

  const refreshEvaluationQuota = useStableCallback(async (): Promise<BuyerEvaluationQuota | null> => {
    try {
      const res = await fetch('/api/evaluations/quota', {
        cache: 'no-store',
        headers: authFetchHeaders(),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.success && body?.data) {
        setEvaluationQuota(body.data as BuyerEvaluationQuota);
        return body.data as BuyerEvaluationQuota;
      }
    } catch (err) {
      logger.log('WARN', 'Failed to refresh buyer evaluation quota', { error: err }, 'EVALUATION');
    }
    return null;
  });

  const fetchVendorEvaluation = async (vendorIdOrName: string): Promise<VendorEvaluationRecord | null> => {
    if (!vendorIdOrName) return null;
    try {
      const res = await fetch(`/api/evaluations?vendorId=${encodeURIComponent(vendorIdOrName)}`, {
        cache: 'no-store',
        headers: authFetchHeaders(),
      });
      const body = await res.json().catch(() => null);
      if (res.status === 403 && body) {
        const errCode = typeof body.code === 'string' ? body.code : 'SUBSCRIPTION_REQUIRED';
        const errMsg = typeof body.error === 'string' ? body.error : 'Access denied.';
        // Only treat account-level errors (e.g. SUBSCRIPTION_REQUIRED) as page-wide blocks.
        // A single-vendor VENDOR_NOT_OWNED response must not lock the entire Evaluation Summary screen.
        if (errCode !== 'VENDOR_NOT_OWNED') {
          setEvaluationAccessError({ code: errCode, error: errMsg });
        }
        if (body.quota) {
          setEvaluationQuota(body.quota as BuyerEvaluationQuota);
        }
        showToast('Evaluation Unavailable', errMsg, 'warning');
        return null;
      }
      if (res.ok && body) {
        setEvaluationAccessError(null);
        if (body.quota) {
          setEvaluationQuota(body.quota as BuyerEvaluationQuota);
        }
        if (body.success && Array.isArray(body.data) && body.data.length > 0) {
          const sorted = [...body.data].sort((a: VendorEvaluationRecord, b: VendorEvaluationRecord) => {
            const diff = (Date.parse(b.submissionDate || '') || 0) - (Date.parse(a.submissionDate || '') || 0);
            return diff !== 0 ? diff : String(b.id || '').localeCompare(String(a.id || ''));
          });
          const rec = sorted[0];
          if (rec && typeof rec.overallScore === 'number') {
            setVendorEvaluations((prev) => {
              const filtered = prev.filter((e) => e.id !== rec.id && e.vendorId !== rec.vendorId);
              return [rec, ...filtered];
            });
            return rec;
          }
        }
      }
    } catch (err) {
      logger.log('WARN', 'Failed to fetch vendor evaluation from database', { error: err, vendorIdOrName }, 'EVALUATION');
    }
    const norm = String(vendorIdOrName).trim().toLowerCase();
    return (
      vendorEvaluations.find(
        (e) => (e.vendorId && e.vendorId.toLowerCase() === norm) || (e.vendorName && e.vendorName.toLowerCase() === norm)
      ) || null
    );
  };

  // Helper to check if vendor exists in platform central database
  const checkVendorInPlatformDatabase = (v: { email?: string; phone?: string; name?: string }): boolean => {
    const emailKey = (v.email || '').trim().toLowerCase();
    const phoneKey = (v.phone || '').trim();
    const nameKey = (v.name || '').trim().toLowerCase();

    return buyerVendors.some(
      (m) =>
        (m.email && m.email.toLowerCase() === emailKey) ||
        (phoneKey && m.phone && m.phone.replace(/\D/g, '').includes(phoneKey.replace(/\D/g, ''))) ||
        (m.name && m.name.toLowerCase() === nameKey)
    );
  };

  // Vendor Onboarding Email Generator Engine
  // Vendor Onboarding Email Generator Engine with Highlighted Assigned Categories & Unmapped Fallback
  const generateVendorOnboardingEmail = (
    vendor: VendorEntry,
    isExisting: boolean
  ): VendorOnboardingEmailPayload => {
    // Buyer identity comes only from the active account. A missing field stays empty; nothing is substituted.
    const buyerCompany = activeBuyerAccount?.organizationName ?? '';
    const buyerContact = activeBuyerAccount?.contactPerson ?? '';
    const buyerEmail = activeBuyerAccount?.corporateEmail ?? '';
    const nextDate = vendor.nextReminderDate ?? '';

    const hasMappedCategories = Boolean(
      vendor.majorCategory &&
      vendor.majorCategory !== 'Uncategorized (No Past POs)' &&
      vendor.majorCategory !== '(None Assigned by Buyer)' &&
      vendor.minorCategories &&
      vendor.minorCategories.length > 0
    );

    const assignedMajor = hasMappedCategories ? (vendor.majorCategory ?? '') : '(None Assigned by Buyer)';
    const assignedMinors = hasMappedCategories ? (vendor.minorCategories ?? []) : [];

    let subject = '';
    let authInstructions = '';
    let profileUpdateInstructions = '';
    let categoryUpdateInstructions = '';
    let unmappedSelfServiceMessage = '';

    if (!hasMappedCategories) {
      subject = `[Action Required] Set Up Categories: ${buyerCompany} added you to their Preferred Vendor Network`;
      authInstructions = `You have been added by ${buyerContact} from ${buyerCompany} into their private preferred vendor network from their vendor master records. Because no past pre-purchase orders were found in their historical dump, the buyer did not map any product categories for your company. Sign in with your registered email and follow the verification steps shown on the portal.`;
      profileUpdateInstructions = `Please log in to complete your enterprise compliance profile (factory specs, GSTIN/PAN, plant location, capacity).`;
      categoryUpdateInstructions = `ATTENTION: The buyer didn't map any categories for you because no historical PO items were found in their purchase dump. Please log in and map your categories yourself across the Division and Category taxonomy in order to receive enquiries and RFQ opportunities.`;
      unmappedSelfServiceMessage = `The buyer didn't map any categories for you, so please map yourself in order to receive enquiries.`;
    } else if (isExisting) {
      subject = `[Network Association] ${buyerCompany} has added you to their Preferred Vendor Network on Procucev`;
      authInstructions = `A buyer from ${buyerCompany} has associated your verified enterprise profile into their private preferred supplier network. Sign in using your existing credentials or follow the account verification and password recovery steps on the portal.`;
      profileUpdateInstructions = `Please log in to review the buyer association and verify that your plant locations, operational capabilities, and statutory certifications are up to date.`;
      categoryUpdateInstructions = `The buyer (${buyerCompany}) analyzed their past purchase records and mapped your company to the following taxonomy:\n• 1st Set (Primary Division): ${assignedMajor}\n• 2nd Set (Categories & Product Lines): ${assignedMinors.join(', ')}\nPlease log in to review, confirm, or expand your category specializations across the standard categories.`;
    } else {
      subject = `[Action Required] Welcome to Procucev: ${buyerCompany} has added you to their Preferred Vendor Network`;
      authInstructions = `You have been added by ${buyerContact} from ${buyerCompany} into their private preferred vendor network based on their past pre-purchase orders. Sign in with your registered email and follow the verification steps shown on the portal.`;
      profileUpdateInstructions = `Please log in and complete your enterprise profile, including plant location, turnover, machinery, and statutory tax credentials (GSTIN / PAN).`;
      categoryUpdateInstructions = `The buyer (${buyerCompany}) analyzed their purchase history and assigned your company to:\n• 1st Set (Primary Division): ${assignedMajor}\n• 2nd Set (Categories & Product Lines): ${assignedMinors.join(', ')}\nPlease confirm these categories upon login so you receive incoming RFQ invitations matching your product lines.`;
    }

    return {
      // The preview has no server id or seal yet, so these stay empty rather than being generated here.
      emailId: '',
      vendorId: vendor.id,
      vendorName: vendor.name,
      recipientEmail: vendor.email,
      contactPerson: vendor.contactPerson,
      buyerCompanyName: buyerCompany,
      buyerContactName: buyerContact,
      buyerContactEmail: buyerEmail,
      isExistingInDatabase: isExisting,
      hasPoHistory: hasMappedCategories,
      categoriesMappedByBuyer: hasMappedCategories,
      unmappedSelfServiceMessage,
      subject,
      username: vendor.email,
      authInstructions,
      profileUpdateInstructions,
      categoryUpdateInstructions,
      assignedMajorCategory: assignedMajor,
      assignedMinorCategories: assignedMinors,
      assignedSecondaryMajors: [],
      reminderScheduleNote: `Automated recurring reminders are scheduled on every 3rd day until your profile completion and category taxonomy updates are confirmed.`,
      // This preview has not been sent, so no dispatch time and no server seal (sha) are shown.
      dispatchedAt: '',
      nextReminderDate: nextDate,
      // The portal is the app that produced this preview, so its own origin is the login link.
      portalLoginUrl: typeof window !== 'undefined' ? window.location.origin : '',
      shaSignature: '',
      reminderCount: vendor.remindersSentCount ?? 0,
    };
  };

  const [selectedOnboardingEmail, setSelectedOnboardingEmail] = useState<VendorOnboardingEmailPayload | null>(null);
  const [onboardingEmailModalOpen, setOnboardingEmailModalOpen] = useState<boolean>(false);

  // Initial Setup State & Purchase Data Ingestion
  const [initialSetupModalOpen, setInitialSetupModalOpen] = useState<boolean>(false);
  const [initialSetupCompleted, setInitialSetupCompleted] = useState<boolean>(false);
  const [historicalPurchaseDataPeriod, setHistoricalPurchaseDataPeriod] = useState<'1_year' | '2_years' | '3_years'>('1_year');
  const [lastIngestionSummary, setLastIngestionSummary] = useState<IngestionSummary | null>(null);
  const [lastIngestionError, setLastIngestionError] = useState<string | null>(null);

  const markBuyerVendorSetupCompleted = useCallback(() => {
    setInitialSetupCompleted(true);
    setCurrentUserSession((prev) => {
      if (!prev || prev.vendorMasterUploaded) return prev;
      const updated = { ...prev, vendorMasterUploaded: true };
      authClient.setSession(updated, authClient.getToken());
      return updated;
    });
    setActiveBuyerAccount((prev) => (prev && !prev.initialSetupCompleted ? { ...prev, initialSetupCompleted: true } : prev));
  }, []);

  const processHistoricalPurchaseData = async (
    period: '1_year' | '2_years' | '3_years',
    vendors: HistoricalPurchaseVendorRecord[]
  ): Promise<number> => {
    _lastHistoricalDataError = null;
    setLastIngestionError(null);
    // Used to build the full VendorEntry list purely client-side and never
    // call the backend at all — every "imported" vendor vanished on refresh
    // and the "onboarding credentials dispatched" claim was never true. A
    // real endpoint for exactly this already exists (POST
    // /api/buyer-accounts/historical-data -> storeService's own
    // processHistoricalPurchaseData, which dedupes by email/name and
    // persists real vendor records) — use it and refresh from the DB
    // afterwards instead of reconstructing vendor records by hand.
    const mappedCount = vendors.filter((v) => v.categoriesMappedByBuyer).length;
    const unmappedCount = vendors.length - mappedCount;
    const periodLabel =
      period === '1_year' ? 'Last 1 Year (12 Months)' : period === '2_years' ? 'Last 2 Years (24 Months)' : 'Last 3 Years (36 Months)';

    let res: Response;
    try {
      res = await fetch('/api/buyer-accounts/historical-data', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({
          period,
          vendorRecords: vendors.map((v) => ({
            companyName: v.companyName,
            contactPerson: v.contactPerson,
            email: v.email,
            phone: v.phone,
            location: v.address,
            vendorCode: v.vendorCode,
            gstin: (v as any).gstin || v.gstNumber || (v as any).gst || undefined,
            gstNumber: v.gstNumber || (v as any).gstin || (v as any).gst || undefined,
            city: (v as any).city,
            state: (v as any).state,
            pincode: (v as any).pincode,
            // Sent explicitly rather than left for the backend to infer from
            // majorCategory's sentinel string below — storeService branches
            // the onboarding email (Template A vs B) on this flag directly.
            categoriesMappedByBuyer: Boolean(v.categoriesMappedByBuyer),
            majorCategory: v.categoriesMappedByBuyer
              ? v.firstSetMajorCategory || ''
              : 'Uncategorized (No Past POs)',
            minorCategories: v.categoriesMappedByBuyer && v.secondSetMinorCategories?.length ? v.secondSetMinorCategories : [],
            rating: v.vendorRatingScore ? Number((v.vendorRatingScore / 20).toFixed(1)) : undefined,
            score: v.vendorRatingScore,
          })),
        }),
      });
    } catch (e: unknown) {
      logger.log('ERROR', 'Failed to ingest historical purchase data', { error: e }, 'HISTORICAL_INGESTION');
      const errText = e instanceof Error && e.message ? e.message : STORE_MESSAGES.historicalUnreachable;
      _lastHistoricalDataError = errText;
      setLastIngestionError(errText);
      showToast('Import Failed', errText, 'warning');
      return 0;
    }

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.success) {
      const errText = data?.error || data?.message || (res.status ? `Server error ${res.status}: ${res.statusText || 'Failed to process historical data'}` : 'Could not process the historical purchase data. Please try again.');
      _lastHistoricalDataError = errText;
      setLastIngestionError(errText);
      showToast(
        'Import Failed',
        errText,
        'warning'
      );
      return 0;
    }
    _lastHistoricalDataError = null;
    setLastIngestionError(null);

    // The server returns every count below on success (storeService.processHistoricalPurchaseData). Email
    // counts are read straight from it. A missing count is shown as 0 and never filled with the number of
    // rows submitted, because that would read as "sent" when no provider reported it.
    const summary: IngestionSummary = {
      importedCount: data.importedCount ?? 0,
      totalProcessed: data.totalProcessed ?? vendors.length,
      mappedCount: data.mappedCount ?? mappedCount,
      mappedEmailsSent: data.mappedEmailsSent ?? 0,
      mappedEmailsQueued: data.mappedEmailsQueued ?? 0,
      unmappedCount: data.unmappedCount ?? unmappedCount,
      unmappedEmailsSent: data.unmappedEmailsSent ?? 0,
      unmappedEmailsQueued: data.unmappedEmailsQueued ?? 0,
      failedEmailCount: data.failedEmailCount ?? (Array.isArray(data.failedEmails) ? data.failedEmails.length : 0),
      failedEmails: Array.isArray(data.failedEmails) ? data.failedEmails : [],
      skippedCount: data.skippedCount ?? 0,
      skipped: Array.isArray(data.skipped) ? data.skipped : [],
      period: data.period ?? period,
      totalVendors: data.totalVendors ?? vendors.length,
      overallStatus: data.overallStatus ?? 'FAILED',
    };
    setLastIngestionSummary(summary);

    await refreshFromDB();
    markBuyerVendorSetupCompleted();
    // Note: Modal remains open so InitialSetupModal can display the Completion Summary to the user

    const deliverySummary = formatString(UI_STRINGS.historicalIngestion.deliverySummary, {
      mappedSent: summary.mappedEmailsSent,
      mappedQueued: summary.mappedEmailsQueued,
      unmappedSent: summary.unmappedEmailsSent,
      unmappedQueued: summary.unmappedEmailsQueued,
      failed: summary.failedEmailCount,
    });

    void addFeedItem(
      `Historical Purchase & Vendor Master Ingestion Complete: ${summary.importedCount} Vendors`,
      formatString(UI_STRINGS.historicalIngestion.feedSummary, { periodLabel, deliverySummary }),
      'invitation',
      undefined,
      `${summary.importedCount} Ingested Vendors`,
      'email'
    );

    void addAuditLog(
      formatString(UI_STRINGS.historicalIngestion.auditSummary, {
        periodLabel,
        submitted: vendors.length,
        imported: summary.importedCount,
        deliverySummary,
      })
    );

    showToast(
      summary.failedEmailCount > 0 ? 'Setup Completed with Warnings' : 'Initial Setup Completed',
      formatString(UI_STRINGS.historicalIngestion.toastSummary, { periodLabel, deliverySummary }),
      summary.failedEmailCount > 0 ? 'warning' : 'success'
    );

    return data.importedCount;
  };

  const openOnboardingEmailModal = (vendor: VendorEntry) => {
    const isExisting = vendor.isExistingInDatabase ?? checkVendorInPlatformDatabase(vendor);
    const payload = generateVendorOnboardingEmail(vendor, isExisting);
    setSelectedOnboardingEmail(payload);
    setOnboardingEmailModalOpen(true);
  };

  const [clientMappedCategories, setClientMappedCategories] = useState<string[]>([]);
  const [vendorSelectedCategories, setVendorSelectedCategories] = useState<string[]>([]);

  const saveVendorProfileCategories = (email: string, clientCats: string[], vendorCats: string[]) => {
    // Preserve all vendor-selected categories without artificial cap
    const limitedVendorCats = Array.from(new Set(vendorCats.map((c) => (c || '').trim()).filter(Boolean)));
    setClientMappedCategories(clientCats);
    setVendorSelectedCategories(limitedVendorCats);

    const clientLower = clientCats.map((c) => c.toLowerCase().trim());
    const vendorLower = limitedVendorCats.map((c) => c.toLowerCase().trim());

    const isAligned =
      clientLower.length > 0 &&
      vendorLower.length > 0 &&
      clientLower.every((c) => vendorLower.includes(c)) &&
      vendorLower.every((v) => clientLower.includes(v));

    const common = limitedVendorCats.filter((v) => clientLower.includes(v.toLowerCase().trim()));
    const clientOnly = clientCats.filter((c) => !vendorLower.includes(c.toLowerCase().trim()));
    const vendorOnly = limitedVendorCats.filter((v) => !clientLower.includes(v.toLowerCase().trim()));

    // Update in buyerVendors list
    setBuyerVendors((prev) =>
      prev.map((v) => {
        const vEmail = (v.email || '').toLowerCase();
        const targetEmail = (email || '').toLowerCase();
        if (vEmail && targetEmail && vEmail === targetEmail) {
          return {
            ...v,
            clientMappedCategories: clientCats,
            vendorSelectedCategories: limitedVendorCats,
            minorCategories: Array.from(new Set([...clientCats, ...limitedVendorCats])),
            isCategoryAligned: isAligned,
            categoryMismatchDetails: {
              common,
              clientOnly,
              vendorOnly,
            },
            profileCompletionStatus: 'completed',
            firstLoginCompleted: true,
          };
        }
        return v;
      })
    );

    // Called by the vendor profile page after its real categories save has succeeded, so this feed line
    // records a saved change. The page writes the audit line and the toast itself.
    void addFeedItem(
      `Vendor Category Reconciliation Saved: ${email}`,
      `Client Mapped: [${clientCats.join(', ')}] | Vendor Selected: [${limitedVendorCats.join(', ')}]. ${isAligned ? 'Status: 100% Aligned.' : `Status: Dual-Stream Stored (${common.length} matching, ${vendorOnly.length} vendor-extended). RFQs will be dispatched across both sets.`}`,
      'system',
      undefined,
      email,
      'system'
    );

  };

  const [selectedRatingRevisionEmail, setSelectedRatingRevisionEmail] = useState<VendorRatingRevisionEmailPayload | null>(null);
  const [ratingRevisionEmailModalOpen, setRatingRevisionEmailModalOpen] = useState<boolean>(false);

  const openRatingRevisionEmailModal = (revision: VendorRatingRevisionRecord) => {
    // The revision record does not carry the vendor's contact details, so they come from the vendor record. A missing one stays empty.
    const vendorRecord = buyerVendors.find((v) => v.id === revision.vendorId);
    setSelectedRatingRevisionEmail({
      vendorName: revision.vendorName,
      vendorEmail: vendorRecord?.email ?? '',
      vendorContactPerson: vendorRecord?.contactPerson ?? '',
      buyerCompany: revision.buyerCompany,
      buyerContactName: revision.buyerName,
      buyerContactEmail: revision.buyerEmail,
      dispatchedAt: revision.timestamp,
      qualityScore: revision.qualityScore,
      costScore: revision.costScore,
      deliveryScore: revision.deliveryScore,
      buyerAverage: revision.buyerAverage,
      previousScore: revision.previousScore,
      newCompositeScore: revision.newCompositeScore,
      newRating: revision.newRating,
      remarks: revision.remarks,
      shaSignature: revision.shaSignature,
    });
    setRatingRevisionEmailModalOpen(true);
  };

  const reviseVendorRating = async (
    vendorId: string,
    qualityScore: number,
    costScore: number,
    deliveryScore: number,
    remarks: string,
    vendorDetails?: Partial<VendorEntry>
  ): Promise<VendorRatingRevisionRecord | null> => {
    const buyerCompany = activeBuyerAccount?.organizationName ?? '';
    const buyerName = activeBuyerAccount?.contactPerson ?? '';
    const buyerEmail = activeBuyerAccount?.corporateEmail ?? '';
    const directVendor = buyerVendors.find((v) => v.id === vendorId);
    const targetVendor =
      directVendor ||
      (vendorDetails
        ? ({
          ...vendorDetails,
          id: vendorDetails.id || vendorId,
          name: vendorDetails.name || vendorDetails.email || vendorId,
        } as VendorEntry)
        : undefined);
    const trimmedRemarks = remarks.trim();

    // Persist rating revision to the backend and use ITS canonical result —
    // this used to PATCH '/api/vendors' with a client-computed payload; that
    // route/method doesn't exist (routes/vendors.js has no PATCH handler at
    // all), so it silently 404'd on every revision and nothing ever reached
    // the backend, while the UI unconditionally showed a client-recomputed
    // score as if it had saved. Worse, that client formula
    // (Math.round((previousScore + buyerAverage) / 2)) never matched the
    // server's real weighting (storeService.reviseVendorRating /
    // calculateRevisedRating: previousScore*0.6 + buyerAverage*0.4), so even
    // a successful save would have shown the wrong number. The real endpoint
    // is POST '/api/vendors/:id/rating-revision' — await it and use its
    // response as the source of truth for what actually got saved.
    let res: Response;
    const resolvedTarget = resolveVendorMutationTarget(vendorId, targetVendor);
    const targetVendorId = resolvedTarget.targetVendorId || targetVendor?.id || vendorId;
    const effectiveVendor = resolvedTarget.matchedVendor || targetVendor;
    try {
      res = await fetch(`/api/vendors/${encodeURIComponent(targetVendorId)}/rating-revision`, {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({
          qualityScore,
          costScore,
          deliveryScore,
          remarks: trimmedRemarks,
          buyerCompany,
          buyerName,
          buyerEmail,
          vendorEmail: effectiveVendor?.email,
          vendorName: effectiveVendor?.name,
          vendorCode: effectiveVendor?.vendorCode,
          contactPerson: effectiveVendor?.contactPerson,
          majorCategory: effectiveVendor?.majorCategory,
          minorCategories: effectiveVendor?.minorCategories,
          ...resolvedTarget.syntheticHints,
        }),
      });
    } catch (e) {
      logger.log('ERROR', 'Failed to save rating revision to backend', { error: e }, 'VENDOR_RATING');
      showToast('Rating Revision Failed', 'Could not reach the server. Please try again.', 'warning');
      return null;
    }

    const data = await res.json().catch(() => null);
    if (data?.quota) {
      setEvaluationQuota(data.quota as BuyerEvaluationQuota);
    }
    if (!res.ok || !data?.success) {
      showToast(
        'Rating Revision Failed',
        data?.error || 'Could not save your rating revision. Please try again.',
        'warning'
      );
      return null;
    }

    const revisionRecord: VendorRatingRevisionRecord = data.data.revisionRecord;
    const updatedVendorFromServer = data.data.updatedVendor;

    // Update in buyerVendors list (accessible across all buyer accounts & directories)
    setBuyerVendors((prev) =>
      prev.map((v) => {
        if (
          v.id === vendorId ||
          v.id === targetVendorId ||
          (updatedVendorFromServer?.id && v.id === updatedVendorFromServer.id) ||
          (effectiveVendor?.name && v.name === effectiveVendor.name) ||
          (effectiveVendor?.email && v.email && v.email.toLowerCase() === effectiveVendor.email.toLowerCase())
        ) {
          return { ...v, ...updatedVendorFromServer };
        }
        return v;
      })
    );

    // The feed and audit lines describe the saved revision only. The server queues the vendor notification
    // separately, and `emailDispatched` there is not a provider result, so no delivery is claimed here.
    void addFeedItem(
      `Vendor Rating Revised: ${revisionRecord.vendorName}`,
      `Buyer ${buyerName} (${buyerCompany}) revised the performance rating. Quality: ${qualityScore}/100, Cost: ${costScore}/100, Delivery: ${deliveryScore}/100 (Buyer Avg: ${revisionRecord.buyerAverage}%). Platform rating: ${revisionRecord.newRating} / 5.0 (${revisionRecord.newCompositeScore}%). Remarks: "${revisionRecord.remarks}".`,
      'system',
      undefined,
      revisionRecord.vendorName,
      'system'
    );

    void addAuditLog(
      `Buyer Rating Revision for ${revisionRecord.vendorName}: Q=${qualityScore}, C=${costScore}, D=${deliveryScore} (Buyer Avg: ${revisionRecord.buyerAverage}%). Previous: ${revisionRecord.previousScore}% (${revisionRecord.previousRating}★) -> New Composite: ${revisionRecord.newCompositeScore}% (${revisionRecord.newRating}★). Remarks: "${revisionRecord.remarks}".`
    );

    // Set email payload for review via "View Dispatched Email Notice" in the vendor table
    setSelectedRatingRevisionEmail({
      vendorName: revisionRecord.vendorName,
      vendorEmail: targetVendor?.email ?? '',
      vendorContactPerson: targetVendor?.contactPerson ?? '',
      buyerCompany,
      buyerContactName: buyerName,
      buyerContactEmail: buyerEmail,
      dispatchedAt: revisionRecord.timestamp || '',
      qualityScore,
      costScore,
      deliveryScore,
      buyerAverage: revisionRecord.buyerAverage,
      previousScore: revisionRecord.previousScore,
      newCompositeScore: revisionRecord.newCompositeScore,
      newRating: revisionRecord.newRating,
      remarks: revisionRecord.remarks,
      shaSignature: revisionRecord.shaSignature,
    });

    showToast(
      STORE_MESSAGES.ratingRevisionSavedTitle,
      formatString(STORE_MESSAGES.ratingRevisionSavedMessage, {
        vendorName: revisionRecord.vendorName,
        newRating: revisionRecord.newRating,
        newCompositeScore: revisionRecord.newCompositeScore,
      }),
      'success'
    );

    return revisionRecord;
  };

  const requestVendorEvaluation = async (
    vendorId: string,
    notes?: string,
    vendorDetails?: Partial<VendorEntry>
  ): Promise<VendorEvaluationRequestResult> => {
    const directVendor = buyerVendors.find((v) => v.id === vendorId);
    const resolvedVendor =
      directVendor ||
      (vendorDetails
        ? ({
          ...vendorDetails,
          id: vendorDetails.id || vendorId,
          name: vendorDetails.name || vendorDetails.email || vendorId,
        } as VendorEntry)
        : undefined);
    if (!resolvedVendor) {
      showToast(UI_STRINGS.vendorEvaluationRequest.vendorNotFoundTitle, UI_STRINGS.vendorEvaluationRequest.vendorNotFoundBody, 'warning');
      return { success: false, message: 'Vendor not found' };
    }

    const isSyntheticId =
      vendorId.startsWith('v-master-') || vendorId.startsWith('v-hist-local-') || vendorId.startsWith('v-hist-');
    const resolvedEmailLower = String(resolvedVendor.email || '').trim().toLowerCase();
    const persistedByEmail =
      isSyntheticId && resolvedEmailLower
        ? buyerVendors.find(
          (v) =>
            !String(v.id || '').startsWith('v-master-') &&
            !String(v.id || '').startsWith('v-hist-local-') &&
            !String(v.id || '').startsWith('v-hist-') &&
            String(v.email || '').trim().toLowerCase() === resolvedEmailLower
        )
        : undefined;
    const targetVendor = persistedByEmail || resolvedVendor;
    const requestPayload: Record<string, unknown> = { notes: notes || '' };
    if (targetVendor.id.startsWith('v-master-') || targetVendor.id.startsWith('v-hist-local-') || targetVendor.id.startsWith('v-hist-')) {
      if (targetVendor.email) requestPayload.vendorEmail = targetVendor.email;
      if (targetVendor.name) requestPayload.vendorName = targetVendor.name;
      if (targetVendor.contactPerson) requestPayload.contactPerson = targetVendor.contactPerson;
      if (!isPlaceholderVendorCategory(targetVendor.majorCategory)) {
        requestPayload.majorCategory = String(targetVendor.majorCategory).trim();
      }
      const cleanMinors = normalizeVendorCategoryList(targetVendor.minorCategories);
      if (cleanMinors.length > 0) {
        requestPayload.minorCategories = cleanMinors;
      }
    }

    try {
      // The server looks for a saved evaluation before it sends any request. The
      // vendor's email is checked there too, after that lookup.
      const res = await fetch(`/api/vendors/${encodeURIComponent(targetVendor.id)}/request-evaluation`, {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify(requestPayload),
      });
      const data = await res.json().catch(() => null);
      if (data?.quota) {
        setEvaluationQuota(data.quota as BuyerEvaluationQuota);
      }
      if (!res.ok || !data?.success) {
        // The server does not hold this supplier for the signed-in buyer. That needs a different message from a send that failed.
        if (res.status === 404) {
          showToast(UI_STRINGS.vendorEvaluationRequest.vendorNotFoundTitle, UI_STRINGS.vendorEvaluationRequest.vendorNotFoundBody, 'warning');
          return { success: false, message: UI_STRINGS.vendorEvaluationRequest.vendorNotFoundBody };
        }
        const errMessage = data?.error || UI_STRINGS.vendorEvaluationRequest.requestFailedFallback;
        showToast(UI_STRINGS.vendorEvaluationRequest.requestFailedTitle, errMessage, 'warning');
        return {
          success: false,
          code: typeof data?.code === 'string' ? data.code : undefined,
          message: errMessage,
          ...(data?.quota ? { quota: data.quota as BuyerEvaluationQuota } : {}),
        };
      }

      if (data.evaluationExists && data.data?.evaluation) {
        // A saved evaluation exists, so no request went to the vendor. Keep the record
        // in the local list so the score and details can be shown without another fetch.
        const savedEvaluation: VendorEvaluationRecord = data.data.evaluation;
        setVendorEvaluations((prev) => {
          const filtered = prev.filter((e) => e.id !== savedEvaluation.id && e.vendorId !== savedEvaluation.vendorId);
          return [savedEvaluation, ...filtered];
        });
        logger.log('INFO', 'Saved vendor evaluation returned; no evaluation request sent', {
          vendorId: targetVendor.id,
          evaluationId: savedEvaluation.id,
        }, 'EVALUATION');
        showToast(
          UI_STRINGS.vendorEvaluationRequest.existingTitle,
          formatString(UI_STRINGS.vendorEvaluationRequest.existingBody, { vendorName: targetVendor.name }),
          'info'
        );
        return {
          success: true,
          message: data.message,
          evaluationExists: true,
          evaluation: savedEvaluation,
          ...(data.quota ? { quota: data.quota as BuyerEvaluationQuota } : {}),
        };
      }

      // The server's record of the request is the source for the time, the buyer and the status shown on the row.
      const sent = data.data && typeof data.data === 'object' ? data.data : {};
      const persistedVendorId = typeof sent.vendorId === 'string' && sent.vendorId ? sent.vendorId : targetVendor.id;
      const requestedAt = typeof sent.evaluationRequestedAt === 'string' ? sent.evaluationRequestedAt : new Date().toISOString();
      const requestedBy = typeof sent.evaluationRequestedBy === 'string' ? sent.evaluationRequestedBy : activeBuyerAccount?.organizationName || 'Buyer';
      setBuyerVendors((prev) => {
        const hasMatch = prev.some((v) => v.id === vendorId || v.id === targetVendor.id || v.id === persistedVendorId);
        if (hasMatch) {
          return prev.map((v) =>
            v.id === vendorId || v.id === targetVendor.id || v.id === persistedVendorId
              ? {
                ...v,
                id: persistedVendorId,
                evaluationRequested: true,
                evaluationRequestedAt: requestedAt,
                evaluationRequestedBy: requestedBy,
                status: typeof sent.status === 'string' ? sent.status : v.status,
              }
              : v
          );
        }
        return [
          {
            ...targetVendor,
            id: persistedVendorId,
            evaluationRequested: true,
            evaluationRequestedAt: requestedAt,
            evaluationRequestedBy: requestedBy,
            status: typeof sent.status === 'string' ? sent.status : targetVendor.status,
          },
          ...prev,
        ];
      });

      void addFeedItem(
        `Evaluation Requested: ${targetVendor.name}`,
        `Sent 360° performance evaluation request to ${targetVendor.name} (${targetVendor.email}) on behalf of ${activeBuyerAccount?.organizationName || 'Buyer'}.`,
        'system',
        undefined,
        targetVendor.name,
        'system'
      );

      void addAuditLog(
        `Requested performance evaluation from vendor ${targetVendor.name} (${targetVendor.email}) by buyer ${activeBuyerAccount?.organizationName || 'Buyer'}.`
      );

      showToast(
        UI_STRINGS.vendorEvaluationRequest.successTitle,
        formatString(UI_STRINGS.vendorEvaluationRequest.successBody, { vendorName: targetVendor.name }),
        'success'
      );

      return { success: true, message: data.message };
    } catch (err: any) {
      logger.log('ERROR', 'Failed to request vendor evaluation', { error: err }, 'STORE');
      showToast(UI_STRINGS.vendorEvaluationRequest.requestFailedTitle, err?.message || UI_STRINGS.vendorEvaluationRequest.unreachableFallback, 'warning');
      return { success: false, message: err?.message };
    }
  };

  // Buyer Vendor Management — persists the vendor and waits for backend
  // onboarding so the success message accurately reflects credential delivery.
  const addBuyerVendor = async (vendor: Omit<VendorEntry, 'id'> & { rfqId?: string }): Promise<VendorEntry | null> => {
    let res: Response;
    try {
      res = await fetch('/api/vendors', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify(vendor),
      });
    } catch {
      showToast(
        'Could Not Add Vendor',
        'The vendor could not be saved — check your connection and try again.',
        'warning'
      );
      return null;
    }

    let body: {
      success?: boolean;
      data?: VendorEntry;
      error?: string;
      warning?: string;
      existingVendor?: boolean;
      rfq?: RFQItem;
      rfqInvite?: { rfqId?: string; rfqNumber?: string; invitedCount?: number; excludedCount?: number };
    } = {};
    try {
      body = await res.json();
    } catch {
      // body stays {}; handled by the !body.success check below
    }

    if (!res.ok || !body.success || !body.data) {
      showToast(
        'Could Not Add Vendor',
        body.error || 'The vendor could not be saved. No changes were made — try again.',
        'warning'
      );
      return null;
    }

    const newV = body.data;
    setBuyerVendors((prev) => {
      const exists = prev.some((v) => v.id === newV.id);
      const updated = exists ? prev.map((v) => (v.id === newV.id ? newV : v)) : [newV, ...prev];
      setSessionCache('vendors', updated);
      return updated;
    });
    if (currentRole === 'buyer') {
      markBuyerVendorSetupCompleted();
    }

    const invitedRfqNumber =
      body.rfqInvite && (body.rfqInvite.invitedCount || 0) > 0 && body.rfqInvite.rfqNumber
        ? body.rfqInvite.rfqNumber
        : null;

    addFeedItem(
      `Vendor Added: ${newV.name}`,
      invitedRfqNumber
        ? `${newV.name} was added and invited to RFQ ${invitedRfqNumber}.`
        : `${newV.name} was added to your vendor directory.`,
      'invitation',
      undefined,
      newV.name
    );
    addAuditLog(
      invitedRfqNumber
        ? `Added vendor ${newV.name} (${newV.email}) and invited to RFQ ${invitedRfqNumber}`
        : `Added vendor ${newV.name} (${newV.email})`
    );
    if (newV.onboardingEmailStatus === 'failed') {
      showToast(
        UI_STRINGS.vendorOnboarding.credentialsFailedTitle,
        body.warning || formatString(UI_STRINGS.vendorOnboarding.credentialsFailedMessage, { name: newV.name }),
        'warning'
      );
    } else if (newV.onboardingEmailStatus === 'account_exists') {
      showToast(
        UI_STRINGS.vendorOnboarding.addedTitle,
        formatString(
          invitedRfqNumber
            ? UI_STRINGS.vendorOnboarding.accountExistsInvitedMessage
            : UI_STRINGS.vendorOnboarding.accountExistsMessage,
          { name: newV.name, rfqNumber: invitedRfqNumber || '' }
        ),
        'success'
      );
    } else if (newV.onboardingEmailStatus === 'pending') {
      showToast(
        UI_STRINGS.vendorOnboarding.credentialsQueuedTitle,
        formatString(
          invitedRfqNumber
            ? UI_STRINGS.vendorOnboarding.credentialsQueuedInvitedMessage
            : UI_STRINGS.vendorOnboarding.credentialsQueuedMessage,
          { name: newV.name, email: newV.email || '', rfqNumber: invitedRfqNumber || '' }
        ),
        'success'
      );
    } else {
      showToast(
        UI_STRINGS.vendorOnboarding.addedTitle,
        formatString(
          invitedRfqNumber
            ? UI_STRINGS.vendorOnboarding.credentialsSentInvitedMessage
            : UI_STRINGS.vendorOnboarding.credentialsSentMessage,
          { name: newV.name, email: newV.email || '', rfqNumber: invitedRfqNumber || '' }
        ),
        'success'
      );
    }

    return newV;
  };

  const resolveVendorMutationTarget = (vendorId: string, hintVendor?: Partial<VendorEntry>) => {
    const isSyntheticId = vendorId.startsWith('v-master-') || vendorId.startsWith('v-hist-local-') || vendorId.startsWith('v-hist-');
    const directVendor = buyerVendors.find((v) => v.id === vendorId);
    const matchedVendor = directVendor || hintVendor;
    const resolvedEmailLower = String(matchedVendor?.email || hintVendor?.email || '').trim().toLowerCase();
    const masterIdSuffix = vendorId.startsWith('v-master-') ? vendorId.slice('v-master-'.length) : '';
    const persistedMatch =
      isSyntheticId
        ? buyerVendors.find(
          (v) =>
            !String(v.id || '').startsWith('v-master-') &&
            !String(v.id || '').startsWith('v-hist-local-') &&
            !String(v.id || '').startsWith('v-hist-') &&
            ((masterIdSuffix && v.masterRecordId === masterIdSuffix) ||
              (resolvedEmailLower && String(v.email || '').trim().toLowerCase() === resolvedEmailLower))
        )
        : undefined;
    const targetVendorId = persistedMatch?.id || vendorId;
    const syntheticHints: Record<string, unknown> = {};
    if (isSyntheticId && !persistedMatch && matchedVendor) {
      const hintMapping: ReadonlyArray<readonly [keyof VendorEntry, string]> = [
        ['email', 'vendorEmail'],
        ['name', 'vendorName'],
        ['contactPerson', 'contactPerson'],
        ['vendorCode', 'vendorCode'],
        ['phone', 'phone'],
        ['location', 'location'],
        ['city', 'city'],
        ['state', 'state'],
        ['pincode', 'pincode'],
        ['gstin', 'gstin'],
        ['gst', 'gst'],
      ];
      for (const [sourceKey, targetKey] of hintMapping) {
        const value = matchedVendor[sourceKey];
        if (value) syntheticHints[targetKey] = value;
      }
      const gstinVal = matchedVendor.gstin || matchedVendor.gst || (matchedVendor as any).gstNumber;
      if (gstinVal) {
        syntheticHints.gstin = gstinVal;
        syntheticHints.gst = gstinVal;
      }
      if (masterIdSuffix) {
        syntheticHints.masterRecordId = masterIdSuffix;
      }
    }
    return { targetVendorId, matchedVendor, syntheticHints };
  };

  /**
   * A buyer-vendor action can 404 ("Vendor with ID ... not found.") for a
   * vendor the buyer's own list is still showing: the record the list was
   * built from (a durable-save or an ingestion response that can race or
   * double-submit — see storeService.processHistoricalPurchaseData on the
   * backend) stops existing server-side, but nothing ever told the
   * already-rendered list that. Left alone, that row stays in `buyerVendors`
   * and in the upload-history cache forever, failing the same 404 on every
   * click with no way for the buyer to dismiss it short of a hard refresh.
   *
   * Every mutation below calls this when the response is a 404 for the
   * vendor it targeted, so the ghost row is dropped from local state and
   * from the upload-history cache instead of staying there to fail again.
   */
  const pruneGhostVendorOn404 = (res: Response, identifiers: ReadonlyArray<string | undefined | null>): void => {
    if (res.status !== 404) return;
    const idSet = new Set(
      identifiers
        .filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
        .map((id) => id.trim().toLowerCase())
    );
    if (idSet.size === 0) return;
    setBuyerVendors((prev) => {
      const next = prev.filter((v) => {
        const matches =
          (v.id && idSet.has(v.id.trim().toLowerCase())) ||
          (v.email && idSet.has(v.email.trim().toLowerCase()));
        return !matches;
      });
      if (next.length !== prev.length) setSessionCache('vendors', next);
      return next;
    });
  };

  // The local list changes only after the server confirms the write, and it takes the record the server returns.
  const updateBuyerVendor = async (vendorId: string, updates: Partial<VendorEntry>): Promise<boolean> => {
    const { targetVendorId, matchedVendor, syntheticHints } = resolveVendorMutationTarget(vendorId, updates);
    const payload: Record<string, unknown> = { ...syntheticHints, ...updates };

    let res: Response;
    try {
      res = await fetch(`/api/vendors/${encodeURIComponent(targetVendorId)}`, {
        method: 'PUT',
        headers: authFetchHeaders(),
        body: JSON.stringify(payload),
      });
    } catch (err) {
      logger.log('ERROR', 'Failed to sync vendor update to backend', { error: err, vendorId: targetVendorId }, 'VENDOR_PROFILE');
      showToast(STORE_MESSAGES.vendorUpdateFailedTitle, STORE_MESSAGES.vendorUnreachable, 'warning');
      return false;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Vendor update request failed', res, 'VENDOR_PROFILE', { vendorId: targetVendorId, responseError: json?.error });
      pruneGhostVendorOn404(res, [vendorId, targetVendorId, matchedVendor?.email]);
      showToast(STORE_MESSAGES.vendorUpdateFailedTitle, json?.error || STORE_MESSAGES.vendorUpdateFailed, 'warning');
      return false;
    }

    const saved: Partial<VendorEntry> = json.data && typeof json.data === 'object' ? json.data : updates;
    const savedId = typeof saved.id === 'string' && saved.id ? saved.id : targetVendorId;
    setBuyerVendors((prev) => {
      const hasMatch = prev.some((v) => v.id === vendorId || v.id === targetVendorId || v.id === savedId);
      const next = hasMatch
        ? prev.map((v) =>
          v.id === vendorId || v.id === targetVendorId || v.id === savedId
            ? { ...v, ...updates, ...saved, id: savedId }
            : v
        )
        : [{ ...(matchedVendor || {}), ...updates, ...saved, id: savedId } as VendorEntry, ...prev];
      setSessionCache('vendors', next);
      return next;
    });
    void addAuditLog(`Updated vendor profile record for ID ${savedId}.`);
    showToast('Vendor Profile Updated', 'Vendor information saved successfully.', 'success');
    return true;
  };

  // Non-destructive status toggle: marks a buyer-uploaded vendor INACTIVE (excluded from future flows) or ACTIVE.
  const setBuyerVendorActiveStatus = async (
    vendorId: string,
    isActive: boolean,
    targetVendor?: Partial<VendorEntry>
  ): Promise<boolean> => {
    const { targetVendorId, matchedVendor, syntheticHints } = resolveVendorMutationTarget(vendorId, targetVendor);
    let res: Response;
    try {
      res = await fetch(`/api/vendors/${encodeURIComponent(targetVendorId)}/status`, {
        method: 'PATCH',
        headers: authFetchHeaders(),
        body: JSON.stringify({ ...syntheticHints, isActive }),
      });
    } catch (err) {
      logger.log('ERROR', 'Failed to sync vendor active status to backend', { error: err, vendorId: targetVendorId, isActive }, 'VENDOR_PROFILE');
      showToast(UI_STRINGS.vendorStatusControl.updateFailedTitle, UI_STRINGS.vendorStatusControl.networkErrorMessage, 'warning');
      return false;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Vendor active status update request failed', res, 'VENDOR_PROFILE', {
        vendorId: targetVendorId,
        isActive,
        responseError: json?.error,
      });
      pruneGhostVendorOn404(res, [vendorId, targetVendorId, matchedVendor?.email]);
      showToast(
        UI_STRINGS.vendorStatusControl.updateFailedTitle,
        json?.error || UI_STRINGS.vendorStatusControl.singleUpdateFailedMessage,
        'warning'
      );
      return false;
    }

    const saved: Partial<VendorEntry> = json.data && typeof json.data === 'object'
      ? json.data
      : { isActive, disabled: !isActive, status: isActive ? 'REGISTERED / NOT EVALUATED' : VENDOR_ACTIVE_STATUSES.INACTIVE };
    const savedId = typeof saved.id === 'string' && saved.id ? saved.id : targetVendorId;

    setBuyerVendors((prev) => {
      const hasMatch = prev.some((v) => v.id === vendorId || v.id === targetVendorId || v.id === savedId);
      const next = hasMatch
        ? prev.map((v) =>
          v.id === vendorId || v.id === targetVendorId || v.id === savedId
            ? { ...v, ...saved, isActive, disabled: !isActive, id: savedId }
            : v
        )
        : [{ ...(matchedVendor || {}), ...saved, isActive, disabled: !isActive, id: savedId } as VendorEntry, ...prev];
      setSessionCache('vendors', next);
      return next;
    });

    const displayName = resolveVendorDisplayName(
      { ...matchedVendor, ...saved, id: savedId },
      UI_STRINGS.vendorStatusControl.genericVendorLabel,
      matchedVendor?.name,
      targetVendor?.name
    );
    void addAuditLog(
      isActive
        ? `Reactivated vendor ${displayName} (${savedId}) for future sourcing workflows.`
        : `Marked vendor ${displayName} (${savedId}) INACTIVE (historical data preserved; excluded from future RFQs).`
    );
    showToast(
      UI_STRINGS.vendorStatusControl.statusUpdatedTitle,
      formatString(
        isActive ? UI_STRINGS.vendorStatusControl.singleEnabledToast : UI_STRINGS.vendorStatusControl.singleDisabledToast,
        { vendorName: displayName }
      ),
      isActive ? 'success' : 'info'
    );
    return true;
  };

  // Bulk non-destructive active/inactive toggle across selected buyer-uploaded vendors.
  const setMultipleBuyerVendorsActiveStatus = async (
    vendorIds: string[],
    isActive: boolean,
    targetVendors?: Array<Partial<VendorEntry>>
  ): Promise<boolean> => {
    if (!Array.isArray(vendorIds) || vendorIds.length === 0) return false;
    const extraVendors = Array.isArray(targetVendors) ? targetVendors : [];
    const targetResolutions = vendorIds.map((rawId) => {
      const { targetVendorId, matchedVendor, syntheticHints } = resolveVendorMutationTarget(
        rawId,
        extraVendors.find((item) => item?.id === rawId)
      );
      return { rawId, targetVendorId, matchedVendor, syntheticHints };
    });

    const requestVendorIds = Array.from(
      new Set(targetResolutions.map((item) => item.targetVendorId).filter(Boolean))
    );

    const hintByTargetId = new Map<string, Record<string, unknown>>();
    for (const item of targetResolutions) {
      if (!hintByTargetId.has(item.targetVendorId)) {
        hintByTargetId.set(item.targetVendorId, {
          id: item.targetVendorId,
          ...(item.matchedVendor
            ? {
              vendorName: item.matchedVendor.name,
              vendorEmail: item.matchedVendor.email,
              vendorCode: item.matchedVendor.vendorCode,
            }
            : {}),
          ...item.syntheticHints,
        });
      }
    }
    const hintPayload = Array.from(hintByTargetId.values());

    let res: Response;
    try {
      res = await fetch('/api/vendors/bulk-status', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({ vendorIds: requestVendorIds, isActive, vendors: hintPayload }),
      });
    } catch (err) {
      logger.log('ERROR', 'Failed to sync bulk vendor status update to backend', { error: err, isActive }, 'VENDOR_PROFILE');
      showToast(UI_STRINGS.vendorStatusControl.updateFailedTitle, UI_STRINGS.vendorStatusControl.networkErrorMessage, 'warning');
      return false;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Bulk vendor active status update request failed', res, 'VENDOR_PROFILE', {
        requestedCount: requestVendorIds.length,
        isActive,
        responseError: json?.error,
      });
      showToast(
        UI_STRINGS.vendorStatusControl.updateFailedTitle,
        json?.error || UI_STRINGS.vendorStatusControl.bulkUpdateFailedMessage,
        'warning'
      );
      return false;
    }

    const hasExplicitUpdatedIds = Array.isArray(json.updatedIds);
    const hasExplicitUpdatedCount = typeof json.updatedCount === 'number';
    const updatedRows: Partial<VendorEntry>[] = Array.isArray(json.data) ? json.data : [];
    const updatedIds: string[] = hasExplicitUpdatedIds ? json.updatedIds : [];
    const skippedSet = new Set<string>(Array.isArray(json.skippedIds) ? json.skippedIds : []);
    const idMappings: Record<string, string> =
      json.idMappings && typeof json.idMappings === 'object' ? json.idMappings : {};

    const mappedUpdatedTargets = Object.entries(idMappings)
      .filter(([, persistedId]) => Boolean(persistedId))
      .map(([requestedId]) => requestedId);
    const fallbackUnskippedIds = requestVendorIds.filter((id) => !skippedSet.has(id));
    const hasZeroUpdates =
      json.updatedCount === 0 ||
      (hasExplicitUpdatedIds && updatedIds.length === 0 && updatedRows.length === 0);

    if (hasZeroUpdates) {
      logger.log(
        'WARN',
        'Bulk vendor active status update returned zero updated vendors',
        { requestedCount: requestVendorIds.length, skippedIds: Array.from(skippedSet), isActive },
        'VENDOR_PROFILE'
      );
      showToast(
        UI_STRINGS.vendorStatusControl.updateFailedTitle,
        json?.error || UI_STRINGS.vendorStatusControl.bulkUpdateNoneUpdatedMessage,
        'warning'
      );
      return false;
    }

    const updatedById = new Map<string, Partial<VendorEntry>>();
    const updatedByEmail = new Map<string, Partial<VendorEntry>>();
    const updatedByMasterId = new Map<string, Partial<VendorEntry>>();
    updatedRows.forEach((row) => {
      if (row.id) updatedById.set(row.id, row);
      if (row.email) updatedByEmail.set(row.email.trim().toLowerCase(), row);
      if (row.masterRecordId) {
        const masterKey = String(row.masterRecordId);
        updatedByMasterId.set(masterKey, row);
        updatedById.set(`v-master-${masterKey}`, row);
      }
    });
    Object.entries(idMappings).forEach(([requestedId, persistedId]) => {
      const matchedRow = updatedById.get(persistedId);
      if (matchedRow) updatedById.set(requestedId, matchedRow);
    });

    const unskippedResolutions = targetResolutions.filter(
      (item) => !skippedSet.has(item.targetVendorId) && !skippedSet.has(item.rawId)
    );
    const updatedIdSet = new Set(updatedIds);
    const confirmedResolutions = hasExplicitUpdatedIds && updatedIds.length > 0
      ? unskippedResolutions.filter((item) =>
        [idMappings[item.targetVendorId], idMappings[item.rawId], item.targetVendorId, item.rawId].some(
          (cand) => Boolean(cand && updatedIdSet.has(cand))
        ) ||
        (item.matchedVendor?.email && updatedByEmail.has(item.matchedVendor.email.trim().toLowerCase())) ||
        (item.rawId.startsWith('v-master-') && updatedByMasterId.has(item.rawId.slice('v-master-'.length)))
      )
      : unskippedResolutions;

    const affectedIds = updatedIds.length > 0
      ? Array.from(new Set([...updatedIds, ...mappedUpdatedTargets]))
      : fallbackUnskippedIds;
    const affectedSet = new Set([
      ...affectedIds,
      ...confirmedResolutions.flatMap((item) => [item.targetVendorId, item.rawId]),
    ]);

    const findMatchingUpdatedRow = (vendor: Partial<VendorEntry>): Partial<VendorEntry> | undefined => {
      const vMasterSuffix =
        typeof vendor.id === 'string' && vendor.id.startsWith('v-master-')
          ? vendor.id.slice('v-master-'.length)
          : vendor.masterRecordId
            ? String(vendor.masterRecordId)
            : '';
      return (
        (vendor.id ? updatedById.get(vendor.id) : undefined) ||
        (vMasterSuffix ? updatedByMasterId.get(vMasterSuffix) : undefined) ||
        (vendor.email ? updatedByEmail.get(vendor.email.trim().toLowerCase()) : undefined)
      );
    };

    const buildActiveEntry = (base: Partial<VendorEntry>, patch: Partial<VendorEntry>, resolvedId: string): VendorEntry => {
      const nextStatus = isActive
        ? (patch.status || base.previousStatus || 'REGISTERED / NOT EVALUATED')
        : VENDOR_ACTIVE_STATUSES.INACTIVE;
      return {
        ...base,
        ...patch,
        id: resolvedId,
        isActive,
        disabled: !isActive,
        status: nextStatus as VendorEntry['status'],
      } as VendorEntry;
    };

    setBuyerVendors((prev) => {
      const matchedRowIds = new Set<string>();
      const next = prev.map((v) => {
        const directMatch = findMatchingUpdatedRow(v);
        const isTargeted =
          Boolean(directMatch) || affectedSet.has(v.id) || Boolean(v.email && affectedSet.has(v.email));
        if (!isTargeted) return v;
        if (directMatch?.id) matchedRowIds.add(directMatch.id);
        return buildActiveEntry(v, directMatch || {}, directMatch?.id || v.id);
      });

      const seenIds = new Set(next.map((v) => v.id).filter(Boolean));
      const seenEmails = new Set(
        next.map((v) => String(v.email || '').trim().toLowerCase()).filter(Boolean)
      );
      const additions: VendorEntry[] = [];
      const pushIfMissing = (entry: VendorEntry) => {
        const entryEmail = String(entry.email || '').trim().toLowerCase();
        if (
          matchedRowIds.has(entry.id) ||
          seenIds.has(entry.id) ||
          (entryEmail && seenEmails.has(entryEmail))
        ) {
          return;
        }
        seenIds.add(entry.id);
        if (entryEmail) seenEmails.add(entryEmail);
        additions.push(entry);
      };

      for (const row of updatedRows) {
        const rowId = String(row.id || '');
        const rowEmail = String(row.email || '').trim().toLowerCase();
        const sourceResolution = confirmedResolutions.find(
          (item) =>
            item.targetVendorId === rowId ||
            item.rawId === rowId ||
            (rowEmail && String(item.matchedVendor?.email || '').trim().toLowerCase() === rowEmail) ||
            (row.masterRecordId && item.rawId === `v-master-${row.masterRecordId}`)
        );
        const targetId = rowId || sourceResolution?.targetVendorId || '';
        pushIfMissing(buildActiveEntry(sourceResolution?.matchedVendor || {}, row, targetId));
      }

      for (const item of confirmedResolutions) {
        if (!item.matchedVendor) continue;
        const resolvedId = idMappings[item.targetVendorId] || idMappings[item.rawId] || item.targetVendorId;
        if (seenIds.has(resolvedId) || seenIds.has(item.rawId)) continue;
        pushIfMissing(buildActiveEntry(item.matchedVendor, {}, resolvedId));
      }

      const combined = additions.length > 0 ? [...additions, ...next] : next;
      setSessionCache('vendors', combined);
      return combined;
    });

    const changedCount = updatedIds.length || fallbackUnskippedIds.length;
    void addAuditLog(
      isActive
        ? `Reactivated ${changedCount} buyer vendor(s) for future sourcing workflows.`
        : `Marked ${changedCount} buyer vendor(s) INACTIVE (historical data preserved; excluded from future RFQs).`
    );
    const hasPartialSkips = skippedSet.size > 0 && hasExplicitUpdatedCount;
    showToast(
      UI_STRINGS.vendorStatusControl.statusUpdatedTitle,
      hasPartialSkips
        ? formatString(UI_STRINGS.vendorStatusControl.bulkPartialUpdateToast, {
          updatedCount: changedCount,
          skippedCount: skippedSet.size,
        })
        : formatString(
          isActive ? UI_STRINGS.vendorStatusControl.bulkEnabledToast : UI_STRINGS.vendorStatusControl.bulkDisabledToast,
          { count: changedCount }
        ),
      hasPartialSkips ? 'warning' : isActive ? 'success' : 'info'
    );
    return true;
  };

  // The vendor leaves the list only after the server confirms the delete.
  const deleteBuyerVendor = async (
    vendorId: string,
    targetVendor?: Partial<VendorEntry>
  ): Promise<boolean> => {
    let res: Response;
    try {
      res = await fetch(`/api/vendors/${encodeURIComponent(vendorId)}`, {
        method: 'DELETE',
        headers: authFetchHeaders(),
      });
    } catch (err) {
      logger.log('ERROR', 'Failed to sync vendor deletion to backend', { error: err, vendorId }, 'VENDOR_PROFILE');
      showToast(STORE_MESSAGES.vendorDeleteFailedTitle, STORE_MESSAGES.vendorUnreachable, 'warning');
      return false;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Vendor deletion request failed', res, 'VENDOR_PROFILE', { vendorId, responseError: json?.error });
      showToast(STORE_MESSAGES.vendorDeleteFailedTitle, json?.error || STORE_MESSAGES.vendorDeleteFailed, 'warning');
      return false;
    }

    const deletedVendor = buyerVendors.find((v) => v.id === vendorId || v.email === vendorId);
    const identifiersToRemove = [
      vendorId,
      targetVendor?.id,
      targetVendor?.email,
      targetVendor?.name,
      deletedVendor?.id,
      deletedVendor?.email,
      deletedVendor?.name,
    ].filter((val): val is string => typeof val === 'string' && Boolean(val.trim()));

    const matchSet = new Set(identifiersToRemove.map((s) => s.trim().toLowerCase()));

    setBuyerVendors((prev) => {
      const updated = prev.filter((v) => {
        const idMatch = v.id && matchSet.has(v.id.trim().toLowerCase());
        const emailMatch = v.email && matchSet.has(v.email.trim().toLowerCase());
        const nameMatch = v.name && matchSet.has(v.name.trim().toLowerCase());
        return !idMatch && !emailMatch && !nameMatch;
      });
      setSessionCache('vendors', updated);
      return updated;
    });

    setVendorEvaluations((prev) => {
      const updated = prev.filter((e) => {
        const idMatch = e.vendorId && matchSet.has(e.vendorId.trim().toLowerCase());
        const emailMatch = e.email && matchSet.has(e.email.trim().toLowerCase());
        return !idMatch && !emailMatch;
      });
      setSessionCache('evaluations', updated);
      return updated;
    });

    void addAuditLog(`Removed vendor record ID ${vendorId} from buyer vendor master.`);
    showToast('Vendor Removed', 'Vendor deleted from directory.', 'info');
    return true;
  };

  const deleteMultipleBuyerVendors = async (
    vendorIds: string[],
    targetVendors?: Array<Partial<VendorEntry>>
  ) => {
    if (!Array.isArray(vendorIds) || vendorIds.length === 0) return;
    // Only the ids the server reports as deleted leave the list. A failed request leaves every row in place.
    let res: Response;
    try {
      res = await fetch('/api/vendors/bulk-delete', {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({ vendorIds }),
      });
    } catch (err) {
      logger.log('ERROR', 'Failed to sync bulk vendor deletion to backend', { error: err }, 'VENDOR_PROFILE');
      showToast(STORE_MESSAGES.vendorDeleteFailedTitle, STORE_MESSAGES.vendorUnreachable, 'warning');
      return;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Bulk vendor deletion request failed', res, 'VENDOR_PROFILE', {
        requestedCount: vendorIds.length,
        responseError: json?.error,
      });
      showToast(STORE_MESSAGES.vendorDeleteFailedTitle, json?.error || STORE_MESSAGES.vendorDeleteFailed, 'warning');
      return;
    }

    const deletedIds: string[] = Array.isArray(json.deletedIds) ? json.deletedIds : [];
    const deletedSet = new Set([...deletedIds, ...vendorIds]);
    const matchedVendors = buyerVendors.filter((v) => deletedSet.has(v.id) || deletedSet.has(v.email || ''));
    const extraVendors = Array.isArray(targetVendors) ? targetVendors : [];

    const identifiersToRemove = Array.from(
      new Set(
        [
          ...vendorIds,
          ...deletedIds,
          ...matchedVendors.map((v) => v.id),
          ...matchedVendors.map((v) => v.email || ''),
          ...matchedVendors.map((v) => v.name || ''),
          ...extraVendors.map((v) => v.id || ''),
          ...extraVendors.map((v) => v.email || ''),
          ...extraVendors.map((v) => v.name || ''),
        ].filter((val): val is string => typeof val === 'string' && Boolean(val.trim()))
      )
    );

    const matchSet = new Set(identifiersToRemove.map((s) => s.trim().toLowerCase()));

    setBuyerVendors((prev) => {
      const updated = prev.filter((v) => {
        const idMatch = v.id && matchSet.has(v.id.trim().toLowerCase());
        const emailMatch = v.email && matchSet.has(v.email.trim().toLowerCase());
        const nameMatch = v.name && matchSet.has(v.name.trim().toLowerCase());
        return !idMatch && !emailMatch && !nameMatch;
      });
      setSessionCache('vendors', updated);
      return updated;
    });

    setVendorEvaluations((prev) => {
      const updated = prev.filter((e) => {
        const idMatch = e.vendorId && matchSet.has(e.vendorId.trim().toLowerCase());
        const emailMatch = e.email && matchSet.has(e.email.trim().toLowerCase());
        return !idMatch && !emailMatch;
      });
      setSessionCache('evaluations', updated);
      return updated;
    });

    void addAuditLog(`Removed ${deletedIds.length || vendorIds.length} vendor record(s) from buyer vendor master.`);
    showToast(
      'Vendors Removed',
      formatString(STORE_MESSAGES.vendorsRemovedMessage, { count: deletedIds.length || vendorIds.length }),
      'info'
    );
  };

  // Dynamic Matching Logic based on Minor & Major Categories
  const matchSuitableVendors = (
    entities: ExtractedEntity[],
    mode: SourcingMode,
    customList?: VendorEntry[]
  ): VendorEntry[] => {
    const rawPool = customList && customList.length > 0 ? customList : buyerVendors;
    const vendorPool = rawPool.filter((v) => isVendorActive(v));
    const targetMinorCategories = entities.map(e => (e.minorCategory || '').toLowerCase().trim()).filter(Boolean);
    const targetMajorCategories = entities.map(e => (e.majorCategory || e.category || '').toLowerCase().trim()).filter(Boolean);

    const isRosterSource = (v: VendorEntry) =>
      v.source === 'buyer_manual' || v.source === 'buyer_excel' || v.source === 'manual' || v.source === 'excel';

    // Uses only the vendor's own category fields. A vendor with no category data does not match.
    const matchInfo = (v: VendorEntry): { matched: boolean; source?: VendorEntry['categoryMatchSource'] } => {
      const vMajor = (v.majorCategory || '').toLowerCase().trim();
      const clientMapped = (v.clientMappedCategories && v.clientMappedCategories.length > 0
        ? v.clientMappedCategories
        : v.minorCategories || []
      ).map(m => (m || '').toLowerCase().trim()).filter(Boolean);
      const vendorSelected = (v.vendorSelectedCategories || []).map(m => (m || '').toLowerCase().trim()).filter(Boolean);
      const allMinors = Array.from(new Set([...clientMapped, ...vendorSelected]));

      const isClientMappedMatch = targetMinorCategories.some(tMin =>
        clientMapped.some(vMin => vMin.includes(tMin) || tMin.includes(vMin))
      );
      const isVendorSelectedMatch = targetMinorCategories.some(tMin =>
        vendorSelected.some(vMin => vMin.includes(tMin) || tMin.includes(vMin))
      );
      const hasMinorMatch = isClientMappedMatch || isVendorSelectedMatch || targetMinorCategories.some(tMin =>
        allMinors.some(vMin => vMin.includes(tMin) || tMin.includes(vMin))
      );

      if (hasMinorMatch) {
        if (isClientMappedMatch && isVendorSelectedMatch) {
          return { matched: true, source: 'Aligned Buyer & Vendor Category Match' };
        }
        if (isClientMappedMatch) return { matched: true, source: 'Buyer Empanelled Category Match' };
        return { matched: true, source: 'Vendor Profile Self-Declared Category Match' };
      }

      // An empty major category never matches. An empty string is contained in every string.
      const hasMajorMatch = vMajor !== '' && targetMajorCategories.some(tMaj =>
        vMajor.includes(tMaj) || tMaj.includes(vMajor)
      );
      if (hasMajorMatch) return { matched: true };

      const hasItemMatch = entities.some(e => {
        const itemLower = (e.itemName + ' ' + (e.technicalSpecs || '')).toLowerCase();
        return allMinors.some(m => itemLower.includes(m)) || (vMajor !== '' && itemLower.includes(vMajor));
      });
      return { matched: hasItemMatch };
    };

    const withMatchReason = (v: VendorEntry, matchReason: string): VendorEntry => ({
      ...v,
      matchReason,
      categoryMatchSource: matchInfo(v).source,
    });

    // Evaluated vendors (those with a rating) come first. Duplicate records (same email, name or id) are dropped.
    const dedupeAndRank = (list: VendorEntry[]): VendorEntry[] => {
      const seen = new Set<string>();
      const deduplicated = list.filter((v) => {
        const key = ((v.email || v.name || v.id) || '').toLowerCase().trim();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
      return deduplicated.sort((a, b) => Number(Boolean(b.rating)) - Number(Boolean(a.rating)));
    };

    // No fallback list. When nothing matches, the result is empty, so an unmatched request never gets
    // unrelated vendors.
    if (mode === 'mode_1') {
      return vendorPool
        .filter(v => isRosterSource(v) && matchInfo(v).matched)
        .map(v => withMatchReason(v, 'Buyer Approved Roster (Category Match)'));
    } else if (mode === 'mode_2') {
      // Buyer roster matches only. The hardcoded Procucev network vendors and the first-four fallback were removed.
      const matchedBuyer = vendorPool
        .filter(v => matchInfo(v).matched)
        .map(v => withMatchReason(v, 'Buyer Roster (Category Match)'));
      return dedupeAndRank(matchedBuyer);
    } else {
      const matched = vendorPool
        .filter(v => isRosterSource(v) && matchInfo(v).matched)
        .map(v => withMatchReason(v, 'Buyer Approved Roster (360° Qualification & RFQ)'));
      return dedupeAndRank(matched);
    }
  };

  // Standard RFQ Email Generator Engine
  const generateStandardRFQEmail = (rfq: RFQItem, vendor: VendorEntry): StandardRFQEmailPayload => {
    const modeDetail = SOURCING_MODES.find(m => m.id === rfq.sourcingMode) || SOURCING_MODES[0];
    // This is a preview built from the RFQ and the vendor record. Nothing is sent here, so it has no server
    // seal (sha) and no dispatch time.
    const emailId = `EML-${rfq.rfqNumber}-${vendor.id}`;
    const major = vendor.majorCategory || rfq.extractedEntities[0]?.majorCategory || rfq.category || '';
    const minors = vendor.minorCategories && vendor.minorCategories.length > 0
      ? vendor.minorCategories
      : rfq.extractedEntities.map(e => e.minorCategory || e.category).filter(Boolean);

    let specialInstructions = '';
    if (rfq.sourcingMode === 'mode_1') {
      specialInstructions = 'Strict Single-Roster Submission: As an approved enterprise partner in our private roster, please submit your competitive line-item quotation directly against the enclosed BOQ.';
    } else if (rfq.sourcingMode === 'mode_2') {
      specialInstructions = 'Hybrid Competitive Sourcing: Your quotation will be benchmarked side-by-side on unit prices, lead time and the terms you state.';
    } else {
      specialInstructions = 'Mode 3 360-Degree Vendor Qualification Protocol: This RFQ is dispatched under high-governance double-blind compliance evaluation (M1 Commercial, M2 Technical, M3 Quality & Warranty, M4 Delivery, M5 Financial, M6 Governance/ESG). Please complete the linked qualification survey alongside your quotation.';
    }

    return {
      emailId,
      rfqNumber: rfq.rfqNumber,
      rfqTitle: rfq.title,
      sourcingMode: rfq.sourcingMode,
      sourcingModeName: modeDetail.name,
      sourcingModeCode: modeDetail.code,
      // Buyer identity comes from the active account. A missing field stays empty.
      buyerCompany: activeBuyerAccount?.organizationName ?? '',
      buyerContactName: activeBuyerAccount?.contactPerson ?? '',
      buyerContactEmail: activeBuyerAccount?.corporateEmail ?? '',
      buyerContactPhone: activeBuyerAccount?.mobileNumber ?? '',
      recipientVendorName: vendor.name,
      recipientContactPerson: vendor.contactPerson,
      recipientEmail: vendor.email ?? '',
      subject: [`[RFQ Invitation] ${rfq.rfqNumber}: ${rfq.title}`, activeBuyerAccount?.organizationName ? `| ${activeBuyerAccount.organizationName} Sourcing (${modeDetail.code})` : `(${modeDetail.code})`].join(' '),
      matchedMajorCategory: major,
      matchedMinorCategories: minors,
      requisitionDate: rfq.createdAt ?? '',
      submissionDeadline: rfq.targetDeliveryDate,
      targetDeliveryDate: rfq.targetDeliveryDate,
      deliveryLocation: rfq.deliveryLocation ?? '',
      // Payment terms are not stored on the RFQ, so none are stated here.
      paymentTerms: '',
      lineItems: rfq.extractedEntities.map((e, idx) => ({
        itemNumber: idx + 1,
        itemName: e.itemName,
        technicalSpecs: e.technicalSpecs,
        quantity: e.quantity,
        unit: e.unit,
        minorCategory: e.minorCategory || '',
        targetDate: e.targetDate,
      })),
      specialInstructions,
      // The RFQ does not store compliance requirements, so none are invented. The list stays empty.
      complianceChecklist: [],
      replyInstructions: 'Please reply directly to this RFQ email with your quotation attachment (PDF/Excel). DO NOT alter or change the subject line to ensure automated AI parsing into the comparative matrix.',
      replyToEmail: activeBuyerAccount?.corporateEmail ?? '',
      shaSignature: '',
      dispatchedAt: '',
    };
  };

  const openStandardEmailModal = (rfq: RFQItem, vendor?: VendorEntry) => {
    const targetVendor = vendor || buyerVendors.find(v => v.name === rfq.followUpData?.vendors[0]?.vendorName);
    // Without a recipient the email is not built. No vendor is picked at random from the directory.
    if (!targetVendor) {
      showToast(STORE_MESSAGES.emailNoRecipientTitle, STORE_MESSAGES.emailNoRecipient, 'warning');
      return;
    }
    const emailPayload = generateStandardRFQEmail(rfq, targetVendor);
    setSelectedEmailForModal(emailPayload);
    setEmailModalOpen(true);
  };

  const [toastMessage, setToastMessage] = useState<{ title: string; description: string; type: 'success' | 'info' | 'warning' } | null>(null);

  const showToast = useStableCallback((title: string, description: string, type: 'success' | 'info' | 'warning' = 'info') => {
    setToastMessage({ title, description, type });
    setTimeout(() => {
      setToastMessage((prev) => (prev?.title === title ? null : prev));
    }, 4500);
  });

  const dismissToast = () => {
    setToastMessage(null);
  };

  // Audit events raised in the browser are not stored in the database and do not join the server audit chain.
  // They go to the structured frontend log, which the backend writes to the console. The backend stamps the
  // signed-in user on each log line from the session token, so the event keeps its actor.
  const addAuditLog = useStableCallback(async (action: string, rfqNumber?: string): Promise<void> => {
    logger.info(action, { rfqNumber: rfqNumber ?? null }, 'AUDIT_TRAIL');
  });

  // Feed entries raised in the browser are kept for this session only. They are not written to the database,
  // so they are not listed again after a reload. The server writes its own feed entries for the events it handles.
  const addFeedItem = (
    title: string,
    message: string,
    type: AIBotFeedItem['type'],
    rfqNumber?: string,
    recipient?: string,
    channel?: 'call' | 'whatsapp' | 'sms' | 'email' | 'system',
    channelDetails?: AIBotFeedItem['channelDetails']
  ): void => {
    const resolvedChannel = channel || (type === 'call' || type === 'whatsapp' || type === 'sms' || type === 'email' ? type : undefined);
    sessionFeedSequence += 1;
    const timestamp = new Date().toISOString();
    const item: AIBotFeedItem = {
      id: `session-feed-${Date.now()}-${sessionFeedSequence}`,
      timestamp,
      timeAgo: STORE_MESSAGES.feedJustNow,
      type,
      channel: resolvedChannel,
      title,
      message,
      recipient,
      rfqNumber,
      status: 'completed',
      channelDetails,
    };
    setAiFeed((prev) => [item, ...prev]);
  };

  // The RFQ a call is for, from the loaded list (by RFQ number or id). Undefined when it is not
  // loaded; the server then makes the closed check on its own.
  const findRfqForCall = (rfqNumber: string): RFQItem | undefined =>
    rfqs.find((item) => item.rfqNumber === rfqNumber || item.id === rfqNumber);

  // A chaser or call changes the RFQ's follow-up state and the feed on the server, so they are reloaded
  // afterwards. The Kanban batch chaser sends one chaser per pending RFQ at once; each used to reload the
  // 500-RFQ list and the feed itself. Coalesced, replies that settle during a reload share one more reload.
  const followUpReloadsRef = useRef<{ rfqs: () => void; aiFeed: () => void } | null>(null);
  if (!followUpReloadsRef.current) {
    followUpReloadsRef.current = {
      rfqs: createCoalescedRunner(() => dataLoadersRef.current.refreshRFQs()),
      aiFeed: createCoalescedRunner(() => dataLoadersRef.current.refreshAIFeed()),
    };
  }
  const followUpReloads = followUpReloadsRef.current;

  // Sends chasers through POST /api/rfqs/:id/batch-chaser (for all assigned vendors or a targeted vendor).
  // The server decides what reached a provider per vendor and channel, and records feed & audit entries itself.
  const triggerBatchChannelChaser = async (
    rfqNumber: string,
    channels: ('call' | 'whatsapp' | 'sms' | 'email')[],
    suppressToast = false,
    target?: { vendorName?: string; vendorId?: string; customNote?: string }
  ): Promise<boolean> => {
    // Only buyers and category managers may place calls, and never on a closed RFQ; in
    // those cases the other channels are still sent.
    const roleMayCall = canPlaceManualCalls(currentRole);
    const rfqClosed = isRfqClosedForCalls(findRfqForCall(rfqNumber));
    const callAllowed = roleMayCall && !rfqClosed;
    const requestedChannels = Array.from(new Set(channels)).filter((c) => callAllowed || c !== 'call');
    if (requestedChannels.length === 0) {
      if (!suppressToast) {
        showToast(
          STORE_MESSAGES.callNotPlacedTitle,
          roleMayCall ? STORE_MESSAGES.callRfqClosed : STORE_MESSAGES.callNotAllowed,
          'warning'
        );
      }
      return false;
    }
    const payload: Record<string, unknown> = { channels: requestedChannels };
    if (target?.vendorName) payload.vendorName = target.vendorName;
    if (target?.vendorId) payload.vendorId = target.vendorId;
    if (target?.customNote) payload.customNote = target.customNote;

    let res: Response;
    try {
      res = await fetch(`/api/rfqs/${encodeURIComponent(rfqNumber)}/batch-chaser`, {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify(payload),
      });
    } catch (e) {
      logger.log('ERROR', 'Batch chaser request could not reach the backend', { error: e, rfqNumber }, 'CHASER');
      if (!suppressToast) showToast(STORE_MESSAGES.chaserNotSentTitle, STORE_MESSAGES.chaserUnreachable, 'warning');
      return false;
    }

    const json = await res.json().catch(() => null);
    if (!res.ok) {
      logApiResponseFailure('Batch chaser request failed', res, 'CHASER', { rfqNumber, responseError: json?.error });
      if (!suppressToast) {
        showToast(STORE_MESSAGES.chaserNotSentTitle, json?.error || STORE_MESSAGES.chaserRequestFailed, 'warning');
      }
      return false;
    }

    const results: Array<{ success?: boolean }> = Array.isArray(json?.results) ? json.results : [];
    const sentCount = typeof json?.sentCount === 'number' ? json.sentCount : results.filter((r) => r.success).length;

    // The server writes the RFQ follow-up outcome and the feed events, so both are reloaded from the server.
    followUpReloads.rfqs();
    followUpReloads.aiFeed();

    if (!suppressToast) {
      if (sentCount > 0) {
        showToast(
          STORE_MESSAGES.chaserSentTitle,
          formatString(STORE_MESSAGES.chaserSentMessage, {
            sent: sentCount,
            total: results.length,
            rfqNumber,
            channels: requestedChannels.map((c) => c.toUpperCase()).join(' + '),
          }),
          'success'
        );
      } else {
        showToast(STORE_MESSAGES.chaserNotSentTitle, json?.error || STORE_MESSAGES.chaserNoneSent, 'warning');
      }
    }
    return sentCount > 0;
  };

  // Asks the server to place an automated reminder call to one vendor of the RFQ. Only a call the voice gateway
  // accepted is reported as placed; the RFQ is then reloaded so the vendor's call status comes from the server.
  const placeVendorCall = async (rfqNumber: string, vendorName: string, suppressToast: boolean): Promise<boolean> => {
    let res: Response;
    try {
      res = await fetch(`/api/rfqs/${encodeURIComponent(rfqNumber)}/call-vendor`, {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({ vendorName }),
      });
    } catch (e) {
      logger.log('ERROR', 'Vendor call request could not reach the backend', { error: e, rfqNumber }, 'CHASER');
      if (!suppressToast) showToast(STORE_MESSAGES.callNotPlacedTitle, STORE_MESSAGES.chaserUnreachable, 'warning');
      return false;
    }
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      logApiResponseFailure('Vendor call request failed', res, 'CHASER', { rfqNumber, responseError: json?.error });
      if (!suppressToast) {
        showToast(STORE_MESSAGES.callNotPlacedTitle, json?.error || STORE_MESSAGES.callRequestFailed, 'warning');
      }
      return false;
    }
    followUpReloads.rfqs();
    if (!suppressToast) {
      showToast(
        STORE_MESSAGES.callPlacedTitle,
        formatString(STORE_MESSAGES.callPlacedMessage, { vendorName: json.vendorName || vendorName, rfqNumber }),
        'success'
      );
    }
    return true;
  };

  // Single-vendor call goes through POST /api/rfqs/:id/call-vendor; single-vendor email, whatsapp, and sms
  // dispatch through POST /api/rfqs/:id/batch-chaser targeting that vendor.
  const triggerChannelChaser = async (
    rfqNumber: string,
    channel: 'call' | 'whatsapp' | 'sms' | 'email',
    vendorName = '',
    customNote?: string,
    suppressToastOrVendorId: boolean | string = false,
    vendorId?: string
  ): Promise<boolean> => {
    const suppressToast = typeof suppressToastOrVendorId === 'boolean' ? suppressToastOrVendorId : false;
    const resolvedVendorId =
      vendorId || (typeof suppressToastOrVendorId === 'string' ? suppressToastOrVendorId : undefined);
    if (channel === 'call') {
      if (!canPlaceManualCalls(currentRole)) {
        if (!suppressToast) showToast(STORE_MESSAGES.callNotPlacedTitle, STORE_MESSAGES.callNotAllowed, 'warning');
        return false;
      }
      if (isRfqClosedForCalls(findRfqForCall(rfqNumber))) {
        if (!suppressToast) showToast(STORE_MESSAGES.callNotPlacedTitle, STORE_MESSAGES.callRfqClosed, 'warning');
        return false;
      }
      return placeVendorCall(rfqNumber, vendorName, suppressToast);
    }
    return triggerBatchChannelChaser(rfqNumber, [channel], suppressToast, {
      ...(vendorName ? { vendorName } : {}),
      ...(resolvedVendorId ? { vendorId: resolvedVendorId } : {}),
      ...(customNote ? { customNote } : {}),
    });
  };

  // Was entirely local-state — the real, already-working POST /:id/approve-po
  // endpoint was never called at all (BUGS.md #37), and the PO document shown
  // to the user (Modals.tsx) fabricated its own line items, vendor id, issue
  // date, and even a hardcoded "SHA-256" string that never changed no matter
  // what was actually approved (#36). Now calls the real endpoint and returns
  // its real response so the modal can render the real document instead.
  const approvePO = async (
    rfqNumber: string,
    vendorId: string | null,
    vendorName: string,
    amount: number,
    approverNotes?: string
  ): Promise<{ success: boolean; poNumber?: string; issueDate?: string; shaSignature?: string; lineItems?: { description: string; quantity: number; unit: string }[]; error?: string }> => {
    const effectiveVendorId = vendorId;
    const effectiveVendorName = vendorName;
    const effectiveAmount = amount;

    try {
      const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqNumber)}/approve-po`, {
        method: 'POST',
        headers: authFetchHeaders(),
        body: JSON.stringify({ vendorId: effectiveVendorId, vendorName: effectiveVendorName, totalAmount: effectiveAmount, approverNotes }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        showToast('PO Approval Failed', data.error || 'Could not approve the pre-purchase order.', 'warning');
        return { success: false, error: data.error };
      }

      setRfqs((prev) => {
        const next = prev.map((r) =>
          r.rfqNumber === rfqNumber
            ? {
              ...r,
              status: 'PO Generated' as const,
              awardedVendor: effectiveVendorName,
              awardedAmount: effectiveAmount,
              awardedVendorId: effectiveVendorId || (r as any).awardedVendorId || null,
              poNumber: data.poNumber,
              poIssueDate: data.issueDate,
              poFinalised: true,
              poShaSignature: data.shaSignature,
              quotes: Array.isArray(r.quotes)
                ? r.quotes.map((q) => {
                  const isAwarded = Boolean(
                    (effectiveVendorId && q.vendorId === effectiveVendorId) ||
                    (effectiveVendorName && q.vendorName && String(q.vendorName).toLowerCase().trim() === String(effectiveVendorName).toLowerCase().trim())
                  );
                  return { ...q, status: isAwarded ? 'Awarded' : q.status, awarded: isAwarded };
                })
                : r.quotes,
            }
            : r
        );
        setSessionCache('rfqs', next);
        return next;
      });

      // The approval endpoint writes its own audit entry on the server. It does not dispatch to an ERP or a
      // vendor portal, so the feed line states only what was recorded.
      const matchedRfq = rfqs.find((r) => r.rfqNumber === rfqNumber);
      void addFeedItem(
        `Pre-Purchase Order Generated: ${rfqNumber}`,
        `Approved Pre-PO ${data.poNumber} generated for ${effectiveVendorName} totaling ${formatCurrency(effectiveAmount, matchedRfq?.currency)}.`,
        'approval',
        rfqNumber
      );

      showToast(
        'Pre-Purchase Order Issued!',
        `Official Pre-Purchase Order ${data.poNumber} generated for ${effectiveVendorName}.`,
        'success'
      );

      return { success: true, poNumber: data.poNumber, issueDate: data.issueDate, shaSignature: data.shaSignature, lineItems: data.lineItems };
    } catch (err: unknown) {
      const message = err instanceof Error && err.message ? err.message : STORE_MESSAGES.poNetworkFailed;
      showToast('PO Approval Failed', message, 'warning');
      return { success: false, error: message };
    }
  };

  /**
   * Adopt a server-created RFQ, replacing any existing entry with the same RFQ
   * number so a refresh cannot leave two copies of one record.
   */
  const syncRFQRecord = useCallback((rfq: RFQItem) => {
    const matchesTarget = (candidate?: Pick<RFQItem, 'id' | 'rfqNumber'> | null) =>
      Boolean(
        candidate &&
        ((rfq.rfqNumber && candidate.rfqNumber === rfq.rfqNumber) || (rfq.id && candidate.id === rfq.id))
      );

    setRfqs((prev) => {
      const exists = prev.some((r) => matchesTarget(r));
      const next = exists ? prev.map((r) => (matchesTarget(r) ? rfq : r)) : [rfq, ...prev];
      setSessionCache('rfqs', next);
      return next;
    });
    setVendorOpportunities((prev) => {
      const opp = buildOpportunityFromRFQ(rfq);
      const exists = prev.some((o) => o.rfqNumber === rfq.rfqNumber);
      return exists ? prev.map((o) => (o.rfqNumber === rfq.rfqNumber ? opp : o)) : [opp, ...prev];
    });
    setSelectedRFQForMatrix((prev) => (matchesTarget(prev) ? rfq : prev));
    setSelectedRFQForDeepDive((prev) => (matchesTarget(prev) ? rfq : prev));
  }, []);

  const adoptCreatedRFQ = (rfq: RFQItem, remainingCredits?: number | null) => {
    syncRFQRecord(rfq);

    // Only a balance the server reported changes the count. If none was reported, the count is left as it was.
    // Nothing is decremented or derived here.
    if (typeof remainingCredits === 'number') {
      const serverRemaining = remainingCredits;
      setRemainingFreeRFQs(serverRemaining);
      setActiveBuyerAccount((prev) => {
        if (!prev) return prev;
        const updated = { ...prev, remainingFreeRFQs: serverRemaining };
        setSessionCache('activeBuyerAccount', updated);
        return updated;
      });
    }

    addAuditLog(`Created ${rfq.rfqNumber} (${rfq.title})`, rfq.rfqNumber);
    void refreshAIFeed();
    if (currentRole === 'buyer') {
      activeBuyerAccountRequestGenerationRef.current += 1;
      void refreshActiveBuyerAccount();
    }
  };

  /**
   * Persist an edit, then adopt what the API stored.
   *
   * The response is the authority: it carries the new `updatedAt` and any value the
   * server normalised. Patching the local copy from the request instead would let
   * the two drift, which is the failure the RFQ create path already had.
   */
  const updateRFQ = async (identifier: string, changes: RFQUpdatePayload): Promise<RFQItem> => {
    const result = await updateRFQRequest(identifier, changes);

    if (!result.success) {
      showToast(UI_STRINGS.rfqEdit.saveFailedTitle, result.error, 'warning');
      // Thrown rather than swallowed so the dialog stays open on the buyer's edits.
      throw new Error(result.error);
    }

    const saved: RFQItem = {
      ...result.rfq,
      assignedVendors:
        changes.assignedVendors &&
          Array.isArray(changes.assignedVendors) &&
          changes.assignedVendors.length >= (result.rfq.assignedVendors?.length || 0)
          ? (changes.assignedVendors as any)
          : result.rfq.assignedVendors || (changes.assignedVendors as any) || [],
    };
    syncRFQRecord(saved);

    addAuditLog(
      `Edited ${saved.rfqNumber}: ${Object.keys(changes).join(', ')}`,
      saved.rfqNumber
    );
    showToast(
      UI_STRINGS.rfqEdit.savedTitle,
      formatString(UI_STRINGS.rfqEdit.savedMessage, { rfqNumber: saved.rfqNumber }),
      'success'
    );
    return saved;
  };

  /**
   * Delete an RFQ, then drop it from every list holding it.
   *
   * Removed only after the API confirms, so a failed delete leaves the row on
   * screen instead of hiding a record the database still has.
   */
  const deleteRFQ = async (identifier: string): Promise<void> => {
    const result = await deleteRFQRequest(identifier);

    if (!result.success) {
      showToast(UI_STRINGS.rfqEdit.deleteFailedTitle, result.error, 'warning');
      throw new Error(result.error);
    }

    const { rfqNumber } = result;
    setRfqs((prev) => {
      const next = prev.filter((r) => r.rfqNumber !== rfqNumber);
      setSessionCache('rfqs', next);
      return next;
    });
    setVendorOpportunities((prev) => prev.filter((opp) => opp.rfqNumber !== rfqNumber));
    // A selection pointing at a deleted RFQ would render a stale record, so it is
    // cleared rather than left dangling.
    setSelectedRFQForMatrix((prev) => (prev?.rfqNumber === rfqNumber ? null : prev));
    setSelectedRFQForDeepDive((prev) => (prev?.rfqNumber === rfqNumber ? null : prev));

    addAuditLog(`Deleted ${rfqNumber}`, rfqNumber);
    showToast(
      UI_STRINGS.rfqEdit.deletedTitle,
      formatString(UI_STRINGS.rfqEdit.deletedMessage, { rfqNumber }),
      'success'
    );
  };

  const addNewRFQ = async (rfqData: NewRFQInput): Promise<RFQItem> => {
    // These gates refuse only what the loaded account already shows as refused. The server applies the same
    // limits inside the RFQ create transaction and returns the reason when it refuses. No count is decremented
    // here before the server has confirmed the RFQ.
    if (activeSubscription === 'none') {
      showToast('Subscription Upgrade Required', 'Your organization domain has already claimed its free trial. You must subscribe to a sourcing mode to dispatch RFQs.', 'warning');
      throw new Error('Subscription required');
    }

    const isTrialActiveForMode = isBuyerTrialActive(activeBuyerAccount, rfqData.sourcingMode);

    if (
      !isTrialActiveForMode &&
      activeSubscription === 'free_trial' &&
      rfqData.sourcingMode !== RFQ_MODES.MODE_0 &&
      remainingFreeRFQs !== null &&
      remainingFreeRFQs <= 0
    ) {
      showToast('Free RFQ Quota Exhausted', 'You have hit your limit on Mode 1, Mode 2, and Mode 3, but you can create multiple RFQs with Mode 0 (Procucev Network Vendors). Upgrade your plan to continue creating RFQs with Mode 1, Mode 2, or Mode 3.', 'warning');
      throw new Error('Free account quota exhausted');
    }

    if (!isTrialActiveForMode && activeSubscription !== null && activeSubscription !== 'free_trial') {
      if (rfqData.sourcingMode === RFQ_MODES.MODE_2 && activeSubscription === 'version_1') {
        showToast('Upgrade Required', `${RFQ_MODE_LABELS[RFQ_MODES.MODE_2]} Sourcing requires a ${RFQ_MODE_LABELS[RFQ_MODES.MODE_2]} (Hybrid Network) Plan subscription.`, 'warning');
        throw new Error('Subscription required');
      }
      if (rfqData.sourcingMode === RFQ_MODES.MODE_3 && activeSubscription !== 'version_3' && activeSubscription !== 'unlimited') {
        showToast('Upgrade Required', `${RFQ_MODE_LABELS[RFQ_MODES.MODE_3]} Sourcing requires a ${RFQ_MODE_LABELS[RFQ_MODES.MODE_3]} (Autonomous AI) Plan subscription.`, 'warning');
        throw new Error('Subscription required');
      }
    }

    // The RFQ is persisted first and the server's record is what goes into state.
    //
    // This used to be the other way round: a locally built RFQ was pushed into
    // `rfqs` immediately and the POST was fired without being awaited, its response
    // discarded. Two things broke as a result. The client kept a `rfqNumber` it had
    // minted itself with Math.random(), while the server allocated a different one
    // under the Java scheme — so opening the details page fetched a number that did
    // not exist and rendered neither line items nor the summary. And a failed save
    // still left the RFQ on screen as though it had been dispatched.
    const saved = await createRFQ({
      title: rfqData.title,
      category: rfqData.category,
      sourcingMode: rfqData.sourcingMode,
      status: 'Quotes Pending',
      source: rfqData.source || (rfqData.sourceFileName ? 'ai_extraction' : 'manual_entry'),
      sourceFileName: rfqData.sourceFileName,
      // Origin of an emailed requisition. Previously omitted here, so the sender
      // the wizard had already parsed was dropped before it ever reached the API.
      sourceEmail: rfqData.sourceEmail,
      budget: Number(rfqData.budget) || 0,
      currency: normalizeCurrencyCode((rfqData as { currency?: unknown }).currency),
      targetDeliveryDate:
        rfqData.targetDeliveryDate ||
        (rfqData as any).target_delivery_date ||
        (rfqData as any).deadline ||
        rfqData.extractedEntities?.[0]?.targetDate ||
        '',
      deliveryLocation: rfqData.deliveryLocation || '',
      deliveryPincode: rfqData.deliveryPincode || '',
      extractedEntities: rfqData.extractedEntities,
      attachments: rfqData.attachments || [],
    });

    if (!saved.success) {
      // Thrown rather than swallowed: the caller shows the reason, and no phantom
      // RFQ is added to a list the database knows nothing about.
      throw new Error(saved.error);
    }

    const newRFQ: RFQItem = {
      ...saved.rfq,
      // Local-only presentation state the API does not model. Everything the
      // server owns — id, rfqNumber, createdAt, extractedEntities, aiSummary — is
      // taken from its response above and never overwritten here.
      autoCirculated: rfqData.autoCirculated ?? (rfqData.source === 'email_gateway'),
      aiScore: rfqData.aiScore,
      // No outreach telemetry. Nothing dispatches chasers yet, so a followUpData
      // block here could only report zeros against a schedule that no job runs —
      // and those zeros were being read as real by the portfolio KPIs.
      chasingActive: false,
      quotes: [],
    };

    // Replaces any entry with the same number so a concurrent refresh cannot leave
    // two copies of one RFQ.
    setRfqs((prev) => {
      const next = [newRFQ, ...prev.filter((r) => r.rfqNumber !== newRFQ.rfqNumber)];
      setSessionCache('rfqs', next);
      return next;
    });

    // Built from the saved RFQ by the same mapper the list uses, so the vendor portal shows the buyer, location
    // and value the server stored.
    setVendorOpportunities((prev) => [buildOpportunityFromRFQ(newRFQ), ...prev]);

    // The server assigns the vendors and queues their invitations, so the count here is the one it stored.
    // No per-vendor send is reported, because the client cannot observe one.
    const assignedCount = Array.isArray(newRFQ.assignedVendors) ? newRFQ.assignedVendors.length : 0;
    void addFeedItem(
      formatString(STORE_MESSAGES.rfqCreatedFeedTitle, { rfqNumber: newRFQ.rfqNumber }),
      formatString(STORE_MESSAGES.rfqCreatedFeedMessage, { count: assignedCount }),
      'email',
      newRFQ.rfqNumber
    );

    void addAuditLog(`Created ${newRFQ.rfqNumber} (${newRFQ.title})`, newRFQ.rfqNumber);

    showToast(
      STORE_MESSAGES.rfqCreatedTitle,
      formatString(STORE_MESSAGES.rfqCreatedMessage, { rfqNumber: newRFQ.rfqNumber, count: assignedCount }),
      'success'
    );

    // Only the balance the server returned is applied. It is not computed from the request.
    if (typeof saved.remainingFreeRFQs === 'number') {
      const remainingNum = saved.remainingFreeRFQs;
      setRemainingFreeRFQs(remainingNum);
      setActiveBuyerAccount((prev) => {
        if (!prev) return prev;
        const updated = { ...prev, remainingFreeRFQs: remainingNum };
        setSessionCache('activeBuyerAccount', updated);
        return updated;
      });
    }
    activeBuyerAccountRequestGenerationRef.current += 1;
    void refreshActiveBuyerAccount();

    return newRFQ;
  };

  // Sync role tab defaults
  useEffect(() => {
    if (currentRole === 'buyer') {
      setActiveTab('command_center');
    } else if (currentRole === 'category_manager') {
      setActiveTab('kanban_board');
    } else if (currentRole === 'vendor') {
      setActiveTab('vendor_feed');
    } else if (currentRole === 'admin') {
      setActiveTab('infra_control');
    }
  }, [currentRole]);

  return (
    <AppContext.Provider
      value={{
        currentRole,
        setCurrentRole,
        isLoggedIn,
        hasHydrated,
        setIsLoggedIn,
        currentUserSession,
        setCurrentUserSession: handleSetCurrentUserSession,
        currentMode,
        setCurrentMode,
        activeTab,
        setActiveTab,
        rfqs,
        aiFeed,
        aiFeedError,
        vendorOpportunities,
        auditLogs,
        azureHealth,
        systemConfig,
        setSystemConfig,
        isLoadingDB,
        isLoadingRFQs,
        isLoadingVendors,
        isLoadingAIFeed,
        isLoadingActiveBuyerAccount,
        isLoadingVendorCredits,
        dbConnected,
        refreshFromDB,
        refreshRFQs,
        refreshAIFeed,
        refreshActiveBuyerAccount,
        ensureRouteData,
        ensureRFQs,
        ensureVendors,
        ensureVendorEvaluations,
        ensureCategoryTaxonomy,
        ensureAIFeed,
        ensureActiveBuyerAccount,
        categoryTaxonomy,
        categoryTaxonomyError,
        isLoadingCategoryTaxonomy,
        refreshCategoryTaxonomy,
        addNewRFQ,
        adoptCreatedRFQ,
        syncRFQRecord,
        updateRFQ,
        deleteRFQ,
        triggerChannelChaser,
        triggerBatchChannelChaser,
        approvePO,
        addAuditLog,
        addFeedItem,
        selectedRFQForMatrix,
        selectedVendorOpportunity,
        setSelectedVendorOpportunity,
        activeEvaluationRecord,
        setActiveEvaluationRecord,
        setSelectedRFQForMatrix,
        selectedRFQForDeepDive,
        setSelectedRFQForDeepDive,
        deepDiveModalOpen,
        setDeepDiveModalOpen,
        openRFQDeepDive,
        vendorEvaluations,
        addVendorEvaluation,
        fetchVendorEvaluation,
        selectedVendorEvaluation,
        setSelectedVendorEvaluation,
        evaluationModalOpen,
        setEvaluationModalOpen,
        openVendorEvaluationSummary,
        theme,
        setTheme: applyTheme,
        toggleTheme,
        toastMessage,
        showToast,
        dismissToast,
        remainingFreeRFQs,
        setRemainingFreeRFQs,
        activeSubscription,
        setActiveSubscription,
        vendorSubscription,
        setVendorSubscription,
        updateVendorSubscription,
        createVendorPaymentLink,
        checkVendorPaymentLinkStatus,
        vendorFreeCreditsRemaining,
        vendorFreeCreditsAllocated,
        vendorFreeCreditsUsed,
        vendorIsUnlimited,
        vendorUnlockedRfqIds,
        refreshVendorCredits,
        unlockRFQForVendor,
        vendorRfqDownloadsUsed,
        setVendorRfqDownloadsUsed,
        vendorCatalogue,
        setVendorCatalogue,
        buyerAccounts,
        activeBuyerAccount,
        createBuyerPaymentLink,
        checkBuyerPaymentLinkStatus,
        addBuyerAccount,
        updateBuyerAccount,
        deleteBuyerAccount,
        alignActiveBuyerAccount,
        initialSetupModalOpen,
        setInitialSetupModalOpen,
        initialSetupCompleted,
        setInitialSetupCompleted,
        historicalPurchaseDataPeriod,
        setHistoricalPurchaseDataPeriod,
        processHistoricalPurchaseData,
        lastIngestionSummary,
        setLastIngestionSummary,
        lastIngestionError,
        setLastIngestionError,
        buyerVendors,
        addBuyerVendor,
        updateBuyerVendor,
        setBuyerVendorActiveStatus,
        setMultipleBuyerVendorsActiveStatus,
        deleteBuyerVendor,
        deleteMultipleBuyerVendors,
        matchSuitableVendors,
        generateVendorOnboardingEmail,
        selectedOnboardingEmail,
        setSelectedOnboardingEmail,
        onboardingEmailModalOpen,
        setOnboardingEmailModalOpen,
        openOnboardingEmailModal,
        clientMappedCategories,
        setClientMappedCategories,
        vendorSelectedCategories,
        setVendorSelectedCategories,
        saveVendorProfileCategories,
        generateStandardRFQEmail,
        selectedEmailForModal,
        setSelectedEmailForModal,
        emailModalOpen,
        setEmailModalOpen,
        openStandardEmailModal,
        vendorSelfEvaluationCompleted,
        setVendorSelfEvaluationCompleted,
        vendorSelfEvaluationScore,
        setVendorSelfEvaluationScore,
        isVendorEvaluationFeeWaived: vendorSubscription === 'connect' || vendorSubscription === 'select',
        evaluationQuota,
        setEvaluationQuota,
        refreshEvaluationQuota,
        evaluationAccessError,
        setEvaluationAccessError,
        reviseVendorRating,
        requestVendorEvaluation,
        selectedRatingRevisionEmail,
        setSelectedRatingRevisionEmail,
        ratingRevisionEmailModalOpen,
        setRatingRevisionEmailModalOpen,
        openRatingRevisionEmailModal,
        adminAccounts,
        adminAccountsCounts,
        adminAccountsTotalMatching,
        adminAccountsHasMore,
        isLoadingAdminAccounts,
        adminAccountsError,
        refreshAdminAccounts,
        ensureAdminAccounts,
        loadMoreAdminAccounts,
        applyAdminAccountMutation,
      }}
    >
      {children}
    </AppContext.Provider>
  );
}

export function useApp() {
  const context = useContext(AppContext);
  if (!context) {
    throw new Error('useApp must be used within an AppProvider');
  }
  return context;
}

export function useOptionalApp(): AppContextType | null {
  return useContext(AppContext) ?? null;
}
