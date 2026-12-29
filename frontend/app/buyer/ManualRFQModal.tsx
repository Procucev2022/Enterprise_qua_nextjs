'use client';

// ==============================================================================
// MANUAL RFQ ENTRY MODAL
// ==============================================================================
// Opened from the Manual tab on the ingestion wizard. Everything the buyer keys
// lives in a single ManualRFQForm from lib/manualRfqModel, so the rules about when
// an RFQ may be dispatched are stated once and tested without rendering a screen.
//
// The RFQ number is not shown or chosen here. The server allocates it under the
// same scheme the Java p2pservices application uses, and this dialog adopts what
// the server returns rather than assuming what it saved.
// ==============================================================================

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import { isBuyerUploaded, isProcucevVendor } from './vendor-summary';
import { resolveConfirmationVendorCount, resolveOwnVendorCount, V2_V3_SOURCING_MODES } from './ingestion-wizard';
import {
  checkVendorRfqCategoryMatch,
  compareMode3TierItems,
  compareVendorPincodeProximity,
  computeMode3LocationTier,
  extractRfqCategoryFilters,
  extractRfqCategorySignals,
  getCategoryMatchedProcucevVendors,
  isVendorSubscribedForMode3,
  matchVendorAgainstSignals,
  normalizeMode3EvaluationScore,
  scoreVendorLocation,
  selectVendorsForCategories,
} from '@/lib/vendorMatching';
import {
  Plus,
  Trash2,
  X,
  Loader2,
  Send,
  AlertCircle,
  Paperclip,
  FileText,
  Sparkles,
  CheckCircle2,
  Building2,
  Mail,
  Phone,
  Users,
  Star,
  ShieldCheck,
  Info,
  Check,
  CheckSquare,
  Square,
  Search,
  ExternalLink,
  Zap,
  Clock,
} from 'lucide-react';
import { getMajorCategories, getMinorCategories, dominantMajorCategory, hasMajorCategory, hasMinorCategory, isPlaceholderMajor, needsAutoCategorize } from '@/lib/categoryTaxonomy';
import {
  createBackdropClickHandler,
  CURRENCY,
  CUSTOM_CURRENCY_OPTION,
  DEFAULT_CURRENCY,
  formatCurrency,
  getCurrencySymbol,
  normalizeCurrencyCode,
  normalizeCurrencyName,
  isPresetCurrencyCode,
  SOURCING_MODES,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  entitledSourcingModes,
  getSourcingModeAccessStatus,
  formatSourcingModeAccessNote,
  resolveActivePaidBuyerPlan,
  isBuyerTrialActive,
  RFQ_DOCUMENT_LIMITS,
  VENDOR_ASSIGNMENT_LIMITS,
  MODE3_DISPATCH_POLICY,
  MODE3_MIN_EVAL_SCORE,
  isVendorActive,
  canViewUnmaskedVendorContacts,
} from '@/lib/constants';
import { createRFQ, extractLineItemsFromDocument, classifyLineItems, fetchAllVendors, uploadRFQAttachment, requestVendorCategoryUpdateEmail } from '@/lib/rfqClient';
import { buildExtractionRequest } from '@/lib/documentExtraction';
import RfqUpgradePlanModal from './RfqUpgradePlanModal';
import RequiredMarker from '@/app/components/RequiredMarker';
import PincodeNotice from '@/app/components/PincodeNotice';
import CategorySearchInput from '@/app/components/CategorySearchInput';
import CurrencySelectorFields from '@/app/components/CurrencySelectorFields';
import ExpandableCellInput from '@/app/components/ExpandableCellInput';
import {
  addManualRFQLineItem,
  createEmptyManualRFQForm,
  removeManualRFQLineItem,
  toRFQCreatePayload,
  syncHeaderCategory,
  fromExtractedEntity,
  updateManualRFQLineItem,
  validateManualRFQForm,
  isPastDateString,
  getAllowedUnitsForCategory,
} from '@/lib/manualRfqModel';
import { PINCODE_PATTERN, isDummyPincode, validatePincode, PostOfficeDetail, resolveLocationFromPostalResult } from '@/lib/validationSchemas';
import { UI_STRINGS, formatString, extractionReasonMessage } from '@/lib/uiStrings';
import type {
  ManualRFQForm,
  ManualRFQLineItem,
  RFQAttachment,
  RFQItem,
  SourcingMode,
  VendorEntry,
  VendorEvaluationRecord,
} from '@/lib/types';

const EXTRACTION = UI_STRINGS.rfqExtraction;

const MANUAL = UI_STRINGS.manualRfq;
const MODAL = UI_STRINGS.manualRfqModal;

const ALL_SOURCING_MODES: SourcingMode[] = SOURCING_MODES.map((mode) => mode.id);

// Plans that include paid sourcing modes, so an exhausted free balance does not block them.
const PAID_PLANS: string[] = ['version_1', 'version_2', 'version_3', 'unlimited'];

/** A count the store reported, or null when none has been reported yet. */
function toReportedCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** A plan name the store reported, or null when the value is missing or is not text. */
function toReportedPlan(value: unknown): string | null {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

// Read at render time from the taxonomy registry the store populates from the
// database, not captured at module scope from a bundled JSON file. A bundled copy
// could offer a category the master no longer contains, and the row is dispatched
// to vendors under whatever is selected here.
function taxonomyMajors(): string[] {
  return getMajorCategories();
}

function minorsFor(major: string): string[] {
  return getMinorCategories(major);
}

function withStoredValue(options: string[], value: string): string[] {
  const trimmed = (value || '').trim();
  if (trimmed === '' || options.some((o) => o.toLowerCase() === trimmed.toLowerCase())) return options;
  return [trimmed, ...options];
}

interface ManualRFQModalProps {
  isOpen: boolean;
  onClose: () => void;
  /** Called with the server's saved record once the RFQ is created. */
  onCreated: (rfq: RFQItem) => void;
}

/** Resolve a vendor's latest evaluation score (0-100) from evaluation records or vendor metadata. */
export function getVendorEvaluationScore(
  vendor: VendorEntry,
  vendorEvaluations: VendorEvaluationRecord[]
): number | null {
  const vId = String(vendor?.id || '').trim().toLowerCase();
  const vEmail = String(vendor?.email || '').trim().toLowerCase();
  const vName = String(vendor?.name || '').trim().toLowerCase();

  let matchedEval: VendorEvaluationRecord | undefined;
  if (Array.isArray(vendorEvaluations) && vendorEvaluations.length > 0) {
    const matches = vendorEvaluations.filter((ev) => {
      const evId = String(ev?.vendorId || '').trim().toLowerCase();
      const evEmail = String(ev?.email || '').trim().toLowerCase();
      const evName = String(ev?.vendorName || '').trim().toLowerCase();
      return (
        (vId !== '' && evId === vId) ||
        (vEmail !== '' && evEmail === vEmail) ||
        (vName !== '' && evName === vName)
      );
    });
    if (matches.length > 0) {
      matchedEval = matches.sort((a, b) => {
        const aTime = Date.parse(String(a.submissionDate || '')) || 0;
        const bTime = Date.parse(String(b.submissionDate || '')) || 0;
        return bTime - aTime;
      })[0];
    }
  }

  if (matchedEval) {
    const score = normalizeMode3EvaluationScore(matchedEval.overallScore);
    if (score !== null) return score;
  }
  return normalizeMode3EvaluationScore((vendor as { evaluationScore?: unknown })?.evaluationScore);
}

export interface RankedMode3VendorItem {
  vendor: VendorEntry;
  evalScore: number | null;
  isSubscribed: boolean;
  isActive: boolean;
  locationTier: number;
  locationReason: string;
}

/** Rank active vendors for Mode 3 using the shared 4-tier Top-50 priority order. */
export function rankTopMode3Vendors(
  vendors: VendorEntry[],
  vendorEvaluations: VendorEvaluationRecord[],
  destination: { location?: string; pincode?: string },
  deliveryPincode = '',
  limit = VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS
): RankedMode3VendorItem[] {
  const effectiveDest = { ...destination, pincode: destination.pincode || deliveryPincode };
  const deduped = new Map<string, VendorEntry>();
  for (const v of vendors || []) {
    if (!v || !isVendorActive(v)) continue;
    const key = String(v.id || v.email || v.name || '').trim().toLowerCase();
    if (!key || deduped.has(key)) continue;
    deduped.set(key, v);
  }

  const items = Array.from(deduped.values()).map((vendor) => {
    const vRaw = vendor as {
      isSubscribed?: unknown;
      isActiveAccount?: unknown;
      isActive?: unknown;
      locationTier?: unknown;
      locationReason?: unknown;
      matchedBucketCategory?: unknown;
      matchedCategoryBucket?: unknown;
    };
    const loc = computeMode3LocationTier(vendor, effectiveDest);
    return {
      vendor,
      evalScore: getVendorEvaluationScore(vendor, vendorEvaluations),
      isSubscribed: vRaw.isSubscribed === true || isVendorSubscribedForMode3(vendor),
      isActive:
        typeof vRaw.isActiveAccount === 'boolean'
          ? vRaw.isActiveAccount
          : vRaw.isActive === true || String(vendor.status || '').trim().toUpperCase() === 'ACTIVE',
      locationTier: typeof vRaw.locationTier === 'number' ? vRaw.locationTier : loc.tier,
      locationReason: typeof vRaw.locationReason === 'string' && vRaw.locationReason ? vRaw.locationReason : loc.reason,
      hasBucket: vRaw.matchedBucketCategory !== undefined || vRaw.matchedCategoryBucket !== undefined,
    };
  });
  const preserveOrder = items.some((it) => it.hasBucket);
  if (!preserveOrder) {
    items.sort((a, b) => compareMode3TierItems(a, b));
  }
  return items.slice(0, limit).map(({ hasBucket: _hasBucket, ...rest }) => rest);
}

/** A field-level validation message, rendered only once the buyer has submitted. */
function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="text-[10px] text-rose-700 dark:text-rose-400 mt-1">{message}</p>;
}

export default function ManualRFQModal({ isOpen, onClose, onCreated }: ManualRFQModalProps) {
  // Plan, balance and supplier list come only from the store. A null plan or balance means the server has not reported it.
  let store: ReturnType<typeof useApp> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    store = useApp();
  } catch {
    store = null;
  }
  const storeBuyerVendors = store?.buyerVendors;
  const buyerVendors: VendorEntry[] = useMemo(
    () => (Array.isArray(storeBuyerVendors) ? storeBuyerVendors : []),
    [storeBuyerVendors]
  );
  const storeVendorEvaluations = store?.vendorEvaluations;
  const vendorEvaluations: VendorEvaluationRecord[] = useMemo(
    () => (Array.isArray(storeVendorEvaluations) ? storeVendorEvaluations : []),
    [storeVendorEvaluations]
  );
  const ensureVendors = store?.ensureVendors;
  const ensureVendorEvaluations = store?.ensureVendorEvaluations;
  const activeBuyerAccount = store?.activeBuyerAccount ?? null;
  const canViewVendorContacts = canViewUnmaskedVendorContacts(store?.currentUserSession, store?.currentRole);
  const hasRequestedVendorsRef = useRef(false);

  useEffect(() => {
    if (!isOpen) {
      hasRequestedVendorsRef.current = false;
      return;
    }
    if (!hasRequestedVendorsRef.current) {
      hasRequestedVendorsRef.current = true;
      if (buyerVendors.length === 0 && typeof ensureVendors === 'function') {
        void ensureVendors();
      }
      if (vendorEvaluations.length === 0 && typeof ensureVendorEvaluations === 'function') {
        void ensureVendorEvaluations();
      }
    }
  }, [isOpen, buyerVendors.length, ensureVendors, vendorEvaluations.length, ensureVendorEvaluations]);

  // All buyer vendors come exclusively from backend API state (never localStorage).
  const reconciledBuyerVendors = buyerVendors;

  // Exclude inactive/disabled suppliers from all future RFQ creation and invitation flows
  const activeReconciledVendors = useMemo<VendorEntry[]>(
    () => reconciledBuyerVendors.filter((v) => isVendorActive(v)),
    [reconciledBuyerVendors]
  );
  const hasUnlimited = Boolean(activeBuyerAccount?.unlimitedRfqAccess || activeBuyerAccount?.unlimitedAccess);
  const reportedPlan = toReportedPlan(activeBuyerAccount?.subscriptionPlan ?? store?.activeSubscription);
  const reportedBalance = toReportedCount(activeBuyerAccount?.remainingFreeRFQs ?? store?.remainingFreeRFQs);
  // With no plan reported, the modes are not restricted here. The server checks the plan on every RFQ it receives.
  const entitledModes: SourcingMode[] = reportedPlan === null && !hasUnlimited
    ? ALL_SOURCING_MODES
    : entitledSourcingModes(reportedPlan, reportedBalance ?? undefined, hasUnlimited, activeBuyerAccount);
  const [form, setForm] = useState<ManualRFQForm>(createEmptyManualRFQForm);
  // Keep the RFQ-level category in step with the rows so vendor matching and the
  // submitted RFQ never use a stale one.
  useEffect(() => {
    setForm((prev) => syncHeaderCategory(prev));
  }, [form.lineItems]);
  const isTrialActiveForMode = isBuyerTrialActive(activeBuyerAccount, form.sourcingMode);
  const activePaidPlan = resolveActivePaidBuyerPlan(activeBuyerAccount, reportedPlan);
  const isPaidPlan = hasUnlimited || isTrialActiveForMode || Boolean(activePaidPlan && PAID_PLANS.includes(activePaidPlan));
  // The upgrade prompt appears only when the store reports the free balance as used up.
  const isQuotaExhausted = !isPaidPlan && reportedBalance !== null && reportedBalance <= 0 && form.sourcingMode !== 'mode_0';

  useEffect(() => {
    if (isOpen && activeBuyerAccount) {
      const defaultLoc = activeBuyerAccount.city && activeBuyerAccount.state
        ? `${activeBuyerAccount.city}, ${activeBuyerAccount.state}`
        : (activeBuyerAccount.primaryPlantLocation || '');
      const defaultPin = activeBuyerAccount.pincode || '';
      setForm((prev) => {
        if (!prev.deliveryLocation && !prev.deliveryPincode && (defaultLoc || defaultPin)) {
          return {
            ...prev,
            deliveryLocation: prev.deliveryLocation || defaultLoc,
            deliveryPincode: prev.deliveryPincode || defaultPin,
          };
        }
        return prev;
      });
    }
  }, [isOpen, activeBuyerAccount]);
  let router: any = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [selectedVendorIds, setSelectedVendorIds] = useState<string[]>([]);
  const [selectedMode3VendorIds, setSelectedMode3VendorIds] = useState<string[]>([]);
  const [mode3VisibleCount, setMode3VisibleCount] = useState<number>(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
  const [vendorSearchQuery, setVendorSearchQuery] = useState<string>('');
  const [modalVendorCategoryTab, setModalVendorCategoryTab] = useState<'matched' | 'all' | 'mismatched'>('matched');
  const [confirmationRfq, setConfirmationRfq] = useState<RFQItem | null>(null);
  const [sendingCategoryEmailVendors, setSendingCategoryEmailVendors] = useState<string[]>([]);
  const [completedCategoryEmailVendors, setCompletedCategoryEmailVendors] = useState<string[]>([]);
  const categoryUpdateIdempotencyKeys = useRef<Record<string, string>>({});
  const [isUpgradeModalOpen, setIsUpgradeModalOpen] = useState(false);
  const [upgradeModalTargetMode, setUpgradeModalTargetMode] = useState<SourcingMode>('mode_1');

  const handleSendCategoryUpdateEmail = async (vendor: any, signals: string[]) => {
    const vendorKey = vendor?.id || vendor?.email;
    if (!vendorKey) return;
    setSendingCategoryEmailVendors((prev) => [...prev, vendorKey]);
    try {
      const res = await requestVendorCategoryUpdateEmail({
        vendorId: vendor.id,
        vendorEmail: vendor.email,
        vendorName: vendor.name || vendor.contactPerson,
        rfqCategory: signals.join(', ') || form.lineItems?.[0]?.majorCategory || '',
        rfqTitle: form.title || '',
        idempotencyKey: categoryUpdateIdempotencyKeys.current[vendorKey],
      });
      if (res.success) {
        delete categoryUpdateIdempotencyKeys.current[vendorKey];
        setCompletedCategoryEmailVendors((prev) => [...prev, vendorKey]);
        const isQueued = res.deliveryStatus === 'queued';
        store?.showToast?.(
          isQueued ? UI_STRINGS.vendorCategoryUpdate.queuedTitle : UI_STRINGS.vendorCategoryUpdate.sentTitle,
          formatString(
            isQueued ? UI_STRINGS.vendorCategoryUpdate.queuedMessage : UI_STRINGS.vendorCategoryUpdate.sentMessage,
            { vendorName: vendor.name || vendor.contactPerson || UI_STRINGS.recordPlaceholders.notRecorded, vendorEmail: vendor.email || '' }
          ),
          'success'
        );
      } else {
        if (res.idempotencyKey) categoryUpdateIdempotencyKeys.current[vendorKey] = res.idempotencyKey;
        store?.showToast?.(
          UI_STRINGS.vendorCategoryUpdate.failureTitle,
          res.error || UI_STRINGS.vendorCategoryUpdate.failureMessage,
          'warning'
        );
      }
    } catch (err: any) {
      store?.showToast?.(
        UI_STRINGS.vendorCategoryUpdate.unexpectedFailureTitle,
        err?.message || UI_STRINGS.vendorCategoryUpdate.unexpectedFailureMessage,
        'warning'
      );
    } finally {
      setSendingCategoryEmailVendors((prev) => prev.filter((id) => id !== vendorKey));
    }
  };
  const [isAttaching, setIsAttaching] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [isExtracting, setIsExtracting] = useState(false);
  const [extractError, setExtractError] = useState<string | null>(null);
  const [extractSummary, setExtractSummary] = useState<{ accepted: number; durationSeconds: string } | null>(null);
  const [hasExtracted, setHasExtracted] = useState(false);
  const [showAiInfo, setShowAiInfo] = useState(false);
  const attachInputRef = useRef<HTMLInputElement>(null);
  /**
   * The chosen File objects, kept only so extraction can re-read their bytes.
   *
   * A ref rather than state: the uploaded attachment metadata is what the form
   * carries, and re-rendering on every file selection buys nothing. The bytes
   * themselves are never put on the form, because a 10MB PDF is roughly 13MB of
   * base64 in every subsequent render.
   */
  const pendingFilesRef = useRef<File[]>([]);

  // Mode 2/3's "Procucev marketplace matches" used to score-match against
  // `buyerVendors` — the same 500-row bootstrap-capped list used app-wide for
  // startup. Once the real directory grew into the tens of thousands, that
  // cap became dominated by whatever category happened to be uploaded most
  // recently (e.g. 495/500 "bearings and accessories" after one bulk
  // import), so a buyer creating an RFQ for almost any other category saw
  // next to nothing — not because no matches existed, but because the form
  // never looked past the first 500 rows of an 80k+-row table. Fetched from
  // the real paginated/searchable directory instead, scoped to the RFQ's
  // own category signals, same as every other screen fixed this session.
  const categorySignalSet = useMemo(() => extractRfqCategorySignals(form), [form]);
  const categoryFetchSignals = categorySignalSet.rawSignals;
  const mode3CategoryFilters = useMemo(() => extractRfqCategoryFilters(form), [form]);
  const [fetchedCategoryVendors, setFetchedCategoryVendors] = useState<VendorEntry[]>([]);
  const lastFetchedCategorySignalsRef = useRef<string>('');
  const mode3FetchSeqRef = useRef(0);
  useEffect(() => {
    const isMode3 = form.sourcingMode === 'mode_3';
    const cleanPin = String(form.deliveryPincode || '').replace(/\D/g, '').slice(0, 6);
    const key = isMode3
      ? `m3|${mode3CategoryFilters.majors.join(',')}|${mode3CategoryFilters.minors.join(',')}|${cleanPin}|${form.deliveryLocation || ''}`
      : categoryFetchSignals.slice().sort().join('|');
    if (isMode3 ? (mode3CategoryFilters.majors.length === 0 && mode3CategoryFilters.minors.length === 0) : !key) {
      mode3FetchSeqRef.current += 1;
      setFetchedCategoryVendors([]);
      setSelectedMode3VendorIds([]);
      setMode3VisibleCount(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
      lastFetchedCategorySignalsRef.current = '';
      return;
    }
    if (key === lastFetchedCategorySignalsRef.current) return;
    const t = setTimeout(() => {
      lastFetchedCategorySignalsRef.current = key;
      if (isMode3) {
        const seq = ++mode3FetchSeqRef.current;
        const mode3Buckets = form.lineItems
          .map((it) => ({
            division: String(it.majorCategory || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim(),
            category: String(it.minorCategory || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim(),
          }))
          .filter((b) => b.category.length > 0 && b.category.toLowerCase() !== 'all');
        setSelectedMode3VendorIds([]);
        setMode3VisibleCount(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
        void fetchAllVendors({
          page: 1,
          pageSize: VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS,
          publicOnly: true,
          mode3: true,
          ...(mode3CategoryFilters.majors.length > 0 ? { majors: mode3CategoryFilters.majors } : {}),
          ...(mode3CategoryFilters.minors.length > 0 ? { minors: mode3CategoryFilters.minors } : {}),
          ...(mode3Buckets.length > 0 ? { buckets: mode3Buckets } : {}),
          ...(cleanPin.length >= 3 ? { preferredPincode: cleanPin } : {}),
          ...(form.deliveryLocation ? { preferredLocation: form.deliveryLocation } : {}),
        }).then((result) => {
          if (seq !== mode3FetchSeqRef.current) return;
          if (result.success) {
            const activeRows = result.candidates.filter((v) => isVendorActive(v)) as unknown as VendorEntry[];
            setFetchedCategoryVendors(activeRows);
            setSelectedMode3VendorIds((prev) => prev.filter((id) => activeRows.some((v) => v.id === id)));
          } else {
            setFetchedCategoryVendors([]);
          }
        });
        return;
      }
      void Promise.all(
        categoryFetchSignals.slice(0, 5).map((signal) =>
          fetchAllVendors({ page: 1, pageSize: 50, search: signal })
        )
      ).then((results) => {
        const byId = new Map<string, VendorEntry>();
        for (const result of results) {
          if (result.success) {
            for (const v of result.candidates) byId.set(v.id, v as unknown as VendorEntry);
          }
        }
        setFetchedCategoryVendors(Array.from(byId.values()).filter((v) => isVendorActive(v)));
      });
    }, 350);
    return () => clearTimeout(t);
  }, [categoryFetchSignals, form.sourcingMode, form.deliveryPincode, form.deliveryLocation, form.lineItems, mode3CategoryFilters]);

  const [pincodeError, setPincodeError] = useState<string | null>(null);
  const [pincodeValidating, setPincodeValidating] = useState(false);
  const [pincodePostOffices, setPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  // Set when the postal records service could not check the PIN. A notice, not an error: it does not block the RFQ.
  const [pincodeNotice, setPincodeNotice] = useState<string | null>(null);
  const pincodeDebounceRef = useRef<NodeJS.Timeout | null>(null);

  const validation = useMemo(() => validateManualRFQForm(form, pincodeError, pincodePostOffices), [form, pincodeError, pincodePostOffices]);

  // Held back until the buyer tries to save. Validating on open would greet them
  // with a screen of red against fields they have not reached.
  const formErrors = submitAttempted ? validation.formErrors : {};
  const lineItemErrors = submitAttempted ? validation.lineItemErrors : {};

  const patchForm = useCallback(<K extends keyof ManualRFQForm>(key: K, value: ManualRFQForm[K]) => {
    // Category is never guessed from the title in the browser: the local keyword
    // table drifted out of sync with the real taxonomy. Categories come from
    // document extraction or the server-backed Auto-Categorize action instead.
    setForm((prev) => ({ ...prev, [key]: value }));
  }, []);

  const [isCategorizing, setIsCategorizing] = useState(false);
  const [categorizingProgress, setCategorizingProgress] = useState<string | null>(null);

  /**
   * Auto-categorize blank line items against the shared taxonomy via the server
   * (/api/rfqs/ingest), which owns the full category_division master. The browser
   * no longer guesses with a local keyword table — that table drifted out of sync
   * with the real taxonomy and produced category names no dropdown could render.
   * Rows the server cannot confidently place stay blank rather than being guessed.
   */
  const handleAutoCategorizeAll = async () => {
    setIsCategorizing(true);
    setCategorizingProgress(null);
    try {
      const toClassify = form.lineItems.filter(needsAutoCategorize);

      if (toClassify.length === 0) {
        store?.showToast?.(EXTRACTION.classifySuccessTitle, 'All line items already have a category.', 'info');
        return;
      }

      const result = await classifyLineItems(
        toClassify.map((item) => ({
          id: item.id,
          itemName: item.itemName,
          technicalSpecs: item.technicalSpecs,
          quantity: Number(item.quantity) || 0,
          unit: item.unit || '',
          targetDate: item.targetDate || '',
          category: '',
          majorCategory: '',
          minorCategory: '',
          confidence: 0,
        })),
        (prog) => {
          setCategorizingProgress(`${prog.processed}/${prog.total}`);
        }
      );

      if (!result.success || !result.data || !Array.isArray(result.data.extractedEntities)) {
        store?.showToast?.(EXTRACTION.fallbackTitle, result.error || EXTRACTION.classifyFailed, 'warning');
        return;
      }

      const classified = new Map(result.data.extractedEntities.map((e) => [e.id, e]));
      let detectedMajor = '';
      const updatedLineItems = form.lineItems.map((item) => {
        if (!needsAutoCategorize(item)) {
          if (!detectedMajor && item.majorCategory) detectedMajor = item.majorCategory;
          return item;
        }
        const matched = classified.get(item.id);
        if (!matched || !matched.majorCategory) return item;
        const validMajor = hasMajorCategory(matched.majorCategory) ? matched.majorCategory : '';
        const validMinor = validMajor && hasMinorCategory(validMajor, matched.minorCategory) ? matched.minorCategory : '';
        if (!validMajor) return item;
        if (!detectedMajor) detectedMajor = validMajor;
        return {
          ...item,
          majorCategory: validMajor,
          minorCategory: validMinor,
        };
      });

      const dominant = dominantMajorCategory(updatedLineItems);
      setForm((prev) => ({
        ...prev,
        majorCategory: (isPlaceholderMajor(prev.majorCategory) ? '' : prev.majorCategory) || dominant || detectedMajor || prev.majorCategory,
        lineItems: updatedLineItems,
      }));
    } catch {
      store?.showToast?.(EXTRACTION.fallbackTitle, EXTRACTION.classifyFailed, 'warning');
    } finally {
      setIsCategorizing(false);
      setCategorizingProgress(null);
    }
  };

  useEffect(() => {
    const raw = form.deliveryPincode.trim();
    if (pincodeDebounceRef.current) {
      clearTimeout(pincodeDebounceRef.current);
    }
    setPincodeNotice(null);
    if (!raw) {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      return;
    }

    if (isDummyPincode(raw)) {
      setPincodeError(UI_STRINGS.manualRfq.deliveryPincodeDummy);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      setForm((prev) => ({ ...prev, deliveryLocation: '' }));
      return;
    }

    if (raw.length >= 3 && !PINCODE_PATTERN.test(raw)) {
      setPincodeError(UI_STRINGS.manualRfq.deliveryPincodeInvalid);
      setPincodeValidating(false);
      setPincodePostOffices([]);
      setForm((prev) => ({ ...prev, deliveryLocation: '' }));
      return;
    }

    if (/^\d{6}$/.test(raw)) {
      setPincodeValidating(true);
      pincodeDebounceRef.current = setTimeout(async () => {
        try {
          const res = await validatePincode(raw);
          if (res.unverified) {
            // The postal service could not check the PIN. It passed the format checks, so the buyer
            // continues and types the delivery location; the PIN is not shown as valid and fills nothing.
            setPincodeError(null);
            setPincodePostOffices([]);
            setPincodeNotice(res.message || UI_STRINGS.pincodeVerification.unverified);
          } else if (!res.isValid) {
            setPincodeError(res.message || UI_STRINGS.manualRfq.deliveryPincodeInvalid);
            setPincodePostOffices([]);
            setForm((prev) => ({ ...prev, deliveryLocation: '' }));
          } else {
            setPincodeError(null);
            const offices = res.postOffices || [];
            setPincodePostOffices(offices);
            const resolvedLoc = resolveLocationFromPostalResult(raw, offices);
            if (resolvedLoc) {
              setForm((prev) => ({
                ...prev,
                deliveryLocation: resolvedLoc,
              }));
            }
          }
        } catch {
          setPincodeError(null);
        } finally {
          setPincodeValidating(false);
        }
      }, 350);
    } else {
      setPincodeError(null);
      setPincodeValidating(false);
      setPincodePostOffices([]);
    }
    return () => {
      if (pincodeDebounceRef.current) {
        clearTimeout(pincodeDebounceRef.current);
        pincodeDebounceRef.current = null;
      }
    };
  }, [form.deliveryPincode]);

  const handlePincodeBlur = useCallback(async () => {
    if (pincodeDebounceRef.current) {
      clearTimeout(pincodeDebounceRef.current);
      pincodeDebounceRef.current = null;
    }
    const raw = form.deliveryPincode.trim();
    if (!raw) return;
    if (isDummyPincode(raw) || (raw.length >= 3 && !PINCODE_PATTERN.test(raw))) {
      setPincodePostOffices([]);
      setForm((prev) => ({ ...prev, deliveryLocation: '' }));
      return;
    }
    if (/^\d{6}$/.test(raw)) {
      try {
        const res = await validatePincode(raw);
        if (res.unverified) {
          setPincodeError(null);
          setPincodePostOffices([]);
          setPincodeNotice(res.message || UI_STRINGS.pincodeVerification.unverified);
        } else if (res.isValid) {
          setPincodeError(null);
          const offices = res.postOffices || [];
          setPincodePostOffices(offices);
          const resolvedLoc = resolveLocationFromPostalResult(raw, offices);
          if (resolvedLoc) {
            setForm((prev) => ({
              ...prev,
              deliveryLocation: resolvedLoc,
            }));
          }
        } else {
          setPincodeError(res.message || UI_STRINGS.manualRfq.deliveryPincodeInvalid);
          setPincodePostOffices([]);
          setForm((prev) => ({ ...prev, deliveryLocation: '' }));
        }
      } catch {
        // silent
      } finally {
        setPincodeValidating(false);
      }
    } else if (raw.length < 6) {
      setPincodeError(UI_STRINGS.manualRfq.deliveryPincodeInvalid);
      setPincodePostOffices([]);
      setForm((prev) => ({ ...prev, deliveryLocation: '' }));
    }
  }, [form.deliveryPincode]);

  const patchItem = useCallback((id: string, patch: Partial<ManualRFQLineItem>) => {
    setForm((prev) => updateManualRFQLineItem(prev, id, patch));
  }, []);

  /**
   * Upload each chosen file and keep only its metadata on the form.
   *
   * Uploaded one at a time so a single rejected file is reported against that
   * file rather than failing the whole selection.
   */
  const handleAttach = async (files: FileList | null) => {
    if (!files || files.length === 0) return;

    setIsAttaching(true);
    setAttachError(null);
    // Retained for extraction, which needs the bytes rather than the metadata.
    pendingFilesRef.current = [...pendingFilesRef.current, ...Array.from(files)];
    const stored: RFQAttachment[] = [];
    const failures: string[] = [];

    for (const file of Array.from(files)) {
      if (file.size > RFQ_DOCUMENT_LIMITS.MAX_FILE_SIZE_BYTES) {
        failures.push(`${file.name}: File exceeds the 15 MB limit`);
        continue;
      }
      // eslint-disable-next-line no-await-in-loop -- reported per file, so each
      // upload has to resolve before the next is attempted.
      try {
        const result = await uploadRFQAttachment(file);
        if (result.success && result.data) {
          stored.push(result.data);
        } else {
          failures.push(`${file.name}: ${result.error || ''}`.trim());
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err || '');
        failures.push(`${file.name}: ${message}`.trim());
      }
    }

    if (stored.length > 0) {
      setForm((prev) => ({ ...prev, attachments: [...prev.attachments, ...stored] }));
    }
    if (failures.length > 0) setAttachError(failures.join(' | '));

    setIsAttaching(false);
    // Cleared so choosing the same file again still fires a change event.
    if (attachInputRef.current) attachInputRef.current.value = '';
  };

  /**
   * Read the attached documents and fill the line-item table from them.
   *
   * Optional on this path: the buyer may key everything by hand. When extraction
   * succeeds the rows are replaced with what was read, and they remain fully
   * editable — nothing is locked, because the model can misread a scan and the
   * buyer is the one who has to stand behind the numbers sent to vendors.
   *
   * A failure is reported and changes nothing, so a bad extraction never costs the
   * buyer rows they had already keyed.
   */
  const handleExtractFromDocuments = async () => {
    const files = pendingFilesRef.current;
    if (files.length === 0) return;

    const extractionStartedAt = Date.now();
    setIsExtracting(true);
    setExtractError(null);
    setExtractSummary(null);

    const extracted: ManualRFQLineItem[] = [];
    const failures: string[] = [];
    let derivedTitle = '';
    let derivedBudget: number | null = null;
    let derivedCurrency = DEFAULT_CURRENCY;
    let derivedCurrencyName = '';
    let hasDerivedCurrency = false;
    let derivedDate = '';

    // Bounded concurrency (2 files at once) cuts multi-file wait time in half
    // while keeping deterministic file ordering and per-file failure reporting.
    const perFileResults: Array<{
      items?: ManualRFQLineItem[];
      title?: string;
      budget?: number | null;
      currency?: string;
      currencyName?: string;
      date?: string;
      failure?: string;
    }> = new Array(files.length);

    let nextIndex = 0;
    const workerCount = Math.min(2, files.length);
    const workers = Array.from({ length: workerCount }, async () => {
      while (nextIndex < files.length) {
        const currentIdx = nextIndex;
        nextIndex += 1;
        const file = files[currentIdx];

        if (file.size > RFQ_DOCUMENT_LIMITS.MAX_FILE_SIZE_BYTES) {
          perFileResults[currentIdx] = { failure: `${file.name}: File exceeds the 15 MB limit` };
          continue;
        }
        let request;
        try {
          request = await buildExtractionRequest(file);
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : 'Document upload failed.';
          perFileResults[currentIdx] = { failure: `${file.name}: ${message}` };
          continue;
        }
        const result = await extractLineItemsFromDocument(request);

        if (!result.success || !result.data) {
          perFileResults[currentIdx] = {
            failure: `${file.name}: ${extractionReasonMessage(result.reason, result.error)}`,
          };
          continue;
        }

        const itemEntities = result.data.extractedEntities.map(fromExtractedEntity);
        const rawDate =
          result.data.targetDeliveryDate || itemEntities.find((e) => e.targetDate)?.targetDate || '';
        perFileResults[currentIdx] = {
          items: itemEntities,
          title: result.data.title || '',
          budget: result.data.estimatedBudget ?? null,
          currency: result.data.currency,
          currencyName: result.data.currencyName,
          date: isPastDateString(rawDate) ? '' : rawDate,
        };
      }
    });

    await Promise.all(workers);

    for (const outcome of perFileResults) {
      if (!outcome) continue;
      if (outcome.failure) {
        failures.push(outcome.failure);
        continue;
      }
      if (!derivedTitle && outcome.title) derivedTitle = outcome.title;
      if (derivedBudget === null && outcome.budget) derivedBudget = outcome.budget;
      if (!hasDerivedCurrency && outcome.currency) {
        derivedCurrency = normalizeCurrencyCode(outcome.currency);
        derivedCurrencyName = !isPresetCurrencyCode(derivedCurrency)
          ? normalizeCurrencyName(outcome.currencyName)
          : '';
        hasDerivedCurrency = true;
      }
      if (!derivedDate && outcome.date) derivedDate = outcome.date;
      if (outcome.items) extracted.push(...outcome.items);
    }

    setIsExtracting(false);

    if (failures.length > 0) setExtractError(failures.join(' | '));
    if (extracted.length === 0) return;

    // Header major = dominant category across the extracted line items (not
    // just the first), left unselected if no category was extracted.
    const headerMajor = dominantMajorCategory(extracted) || '';

    const durationSeconds = (Math.max(0, Date.now() - extractionStartedAt) / 1000).toFixed(1);
    setHasExtracted(true);
    setExtractSummary({ accepted: extracted.length, durationSeconds });
    setForm((prev) => ({
      ...prev,
      title: prev.title || derivedTitle,
      currency: prev.currency === DEFAULT_CURRENCY && hasDerivedCurrency ? derivedCurrency : prev.currency,
      currencyName: prev.currency === DEFAULT_CURRENCY && hasDerivedCurrency ? derivedCurrencyName : prev.currencyName,
      estimatedBudget: prev.estimatedBudget ?? derivedBudget,
      majorCategory: prev.majorCategory || headerMajor,
      targetDeliveryDate: prev.targetDeliveryDate || derivedDate,
      lineItems: extracted,
    }));
  };

  /**
   * Recovery action from the extraction-failure notice: clear the error and make
   * sure there is at least one blank row to key into, so the buyer can proceed
   * manually without hunting for the add-item button.
   */
  const handleEnterManually = () => {
    setExtractError(null);
    setForm((prev) => (prev.lineItems.length === 0 ? addManualRFQLineItem(prev) : prev));
  };

  const handleSubmit = async () => {
    setSubmitAttempted(true);
    setSubmitError(null);

    // No mode is preselected. An unchosen mode stops the submit, and the same message shows under the mode cards.
    if (form.sourcingMode === null) {
      setSubmitError(MANUAL.sourcingModeRequired);
      return;
    }

    if (isQuotaExhausted) {
      setSubmitError(MODAL.quotaExhaustedMessage);
      setUpgradeModalTargetMode(form.sourcingMode);
      setIsUpgradeModalOpen(true);
      return;
    }

    if (!validateManualRFQForm(form, pincodeError, pincodePostOffices).isValid || !!pincodeError) return;

    setIsSaving(true);
    let mode1AssignedVendors: Array<{
      id?: string;
      name: string;
      email?: string | null;
      contactPerson?: string | null;
      phone?: string | null;
    }> | undefined = undefined;

    if (form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_2' || form.sourcingMode === 'mode_3') {
      if (Array.isArray(activeReconciledVendors)) {
        const pool = (form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_3')
          ? activeReconciledVendors.filter((v) => isBuyerUploaded(v))
          : activeReconciledVendors;
        const { signals, minorOnly } = extractRfqCategorySignals(form);
        const candidatePool = selectedVendorIds.length > 0
          ? pool.filter((v) => selectedVendorIds.includes(v.id))
          : pool;

        let finalMatching: typeof candidatePool = [];

        if (selectedVendorIds.length > 0) {
          // Explicitly selected vendors are always assigned regardless of category
          finalMatching = candidatePool;
        } else {
          const matchingVendors: typeof candidatePool = [];
          const mismatchedVendors: typeof candidatePool = [];

          for (const v of candidatePool) {
            const matchEval = checkVendorRfqCategoryMatch(v, {
              signals: categorySignalSet.signals,
              rawSignals: categorySignalSet.rawSignals,
              minorOnly: categorySignalSet.minorOnly,
              majorCategory: form.majorCategory,
              minorCategory: form.minorCategory,
            });
            if (categoryFetchSignals.length === 0 || matchEval.isMatch) {
              matchingVendors.push(v);
            } else {
              mismatchedVendors.push(v);
            }
          }

          if (typeof window !== 'undefined' && candidatePool.length > 0 && categoryFetchSignals.length > 0) {
            console.info(
              `[RFQ_VENDOR_MATCHING] Evaluated ${candidatePool.length} vendors: ${matchingVendors.length} matched, ${mismatchedVendors.length} mismatched for category signals [${categoryFetchSignals.join(', ')}]`
            );
          }

          if (mismatchedVendors.length > 0) {
            store?.showToast?.(
              MODAL.shortlistAdjustedTitle,
              formatString(MODAL.shortlistMismatchNotice, { count: mismatchedVendors.length }),
              'info'
            );
          }

          const effectiveClientLimitPerCategory =
            form.notificationMode === 'fast'
              ? Math.min(VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY, 10)
              : VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY;

          finalMatching = signals.length > 0
            ? selectVendorsForCategories(
                matchingVendors,
                signals,
                effectiveClientLimitPerCategory,
                { location: form.deliveryLocation, pincode: form.deliveryPincode },
                minorOnly
              ).map((r) => r.vendor)
            : matchingVendors.slice(0, effectiveClientLimitPerCategory);

          if (finalMatching.length === 0 && matchingVendors.length > 0) {
            finalMatching = matchingVendors.slice(0, effectiveClientLimitPerCategory);
          }
        }

        if (finalMatching.length > 0) {
          mode1AssignedVendors = finalMatching.map((v) => ({
            id: v.id,
            name: v.name ?? '',
            email: v.email || null,
            contactPerson: v.contactPerson || v.name || null,
            phone: v.phone || (v as any).mobile || (v as any).mobileNumber || null,
          }));
        }
      }

      if (form.sourcingMode === 'mode_3' && Array.isArray(fetchedCategoryVendors) && fetchedCategoryVendors.length > 0) {
        const already = new Set((mode1AssignedVendors || []).map((v) => v.id));
        const destination = { location: form.deliveryLocation, pincode: form.deliveryPincode };
        const candidatePool = fetchedCategoryVendors.filter((v) => !already.has(v.id));
        const rankedAll = rankTopMode3Vendors(
          candidatePool,
          vendorEvaluations,
          destination,
          form.deliveryPincode,
          VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS
        );
        const fastModeCap = form.notificationMode === 'fast'
          ? Math.max(form.lineItems.length, 1) * 10
          : null;
        const chosen = selectedMode3VendorIds.length > 0
          ? rankedAll.filter((item) => selectedMode3VendorIds.includes(item.vendor.id))
          : (fastModeCap ? rankedAll.slice(0, fastModeCap) : rankedAll);
        const procAdditions = chosen.map(({ vendor: v }) => ({
          id: v.id,
          name: v.name ?? '',
          email: v.email || null,
          contactPerson: v.contactPerson || v.name || null,
          phone: v.phone || (v as any).mobile || (v as any).mobileNumber || null,
        }));
        if (procAdditions.length > 0) {
          mode1AssignedVendors = [...(mode1AssignedVendors || []), ...procAdditions];
        }
      }
      if (form.sourcingMode === RFQ_MODES.MODE_1 && (!mode1AssignedVendors || mode1AssignedVendors.length === 0)) {
        setIsSaving(false);
        setSubmitError(`${RFQ_MODE_LABELS[RFQ_MODES.MODE_1]} (Client Sourcing) requires at least one private vendor to be selected before creating the RFQ.`);
        return;
      }
    }

    // Upload any pending attached documents to R2 on final RFQ submission if they were not already uploaded
    const alreadyUploadedFileNames = new Set((form.attachments || []).map((a) => a.fileName));
    const uploadedAttachments: RFQAttachment[] = [];
    const filesToUpload = pendingFilesRef.current.filter((f) => !alreadyUploadedFileNames.has(f.name));
    if (filesToUpload && filesToUpload.length > 0) {
      for (const file of filesToUpload) {
        try {
          const res = await uploadRFQAttachment(file);
          if (res.success && res.data) {
            uploadedAttachments.push(res.data);
          }
        } catch {
          // continue with other attachments
        }
      }
    }
    const finalAttachments = [...(form.attachments || []), ...uploadedAttachments];
    const formWithFinalAttachments = { ...form, attachments: finalAttachments };

    const result = await createRFQ(
      toRFQCreatePayload(formWithFinalAttachments, mode1AssignedVendors, hasExtracted ? 'ai_extraction' : 'manual_entry')
    );
    setIsSaving(false);

    if (!result.success) {
      setSubmitError(result.error);
      return;
    }

    if (store?.adoptCreatedRFQ) {
      if (typeof result.remainingFreeRFQs === 'number') {
        store.adoptCreatedRFQ(result.rfq, result.remainingFreeRFQs);
      } else {
        store.adoptCreatedRFQ(result.rfq);
      }
    }
    onCreated(result.rfq);
    setConfirmationRfq(result.rfq);
    setSubmitAttempted(false);
  };

  const handleClose = () => {
    if (isSaving) return;
    pendingFilesRef.current = [];
    setSubmitError(null);
    setConfirmationRfq(null);
    onClose();
  };

  if (!isOpen) return null;

  return (
    <div
      onClick={createBackdropClickHandler(handleClose)}
      className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto bg-slate-900/60 backdrop-blur-sm p-4 sm:p-8"
      role="dialog"
      aria-modal="true"
      aria-labelledby="manual-rfq-modal-title"
      data-testid="manual-rfq-modal"
    >
      <div className="w-full max-w-5xl rounded-2xl bg-white dark:bg-gray-900 shadow-2xl border border-slate-200 dark:border-gray-800 my-auto">
        {/* Header */}
        <header className="flex items-start justify-between gap-3 px-5 py-4 border-b border-slate-200 dark:border-gray-800">
          <div>
            <h2
              id="manual-rfq-modal-title"
              className="text-base font-bold text-slate-900 dark:text-white"
            >
              {MODAL.title}
            </h2>
            <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5 max-w-2xl">
              {MODAL.subtitle}
            </p>
          </div>
          <button
            onClick={handleClose}
            disabled={isSaving}
            aria-label={MODAL.closeAria}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-900 dark:hover:text-white disabled:opacity-40"
          >
            <X size={18} />
          </button>
        </header>

        {confirmationRfq ? (
          <div className="p-8 text-center space-y-6 animate-in fade-in zoom-in-95 duration-200">
            <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto shadow-inner">
              <CheckCircle2 size={36} />
            </div>
            <div className="space-y-2">
              <h3 className="text-xl font-bold text-slate-900 dark:text-white">
                {(() => {
                  const mode = confirmationRfq.sourcingMode as any;
                  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
                  const hasCat = Boolean(confirmationRfq.category || (Array.isArray(confirmationRfq.extractedEntities) && confirmationRfq.extractedEntities.some((e: any) => e.majorCategory || e.minorCategory || e.category)));
                  return (isV0 && !hasCat) ? 'RFQ Created & Forwarded to Category Manager' : 'RFQ Created & Dispatched Successfully!';
                })()}
              </h3>
              <p className="text-sm text-slate-500 dark:text-gray-400 max-w-md mx-auto">
                {(() => {
                  const mode = confirmationRfq.sourcingMode as any;
                  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
                  const hasCat = Boolean(confirmationRfq.category || (Array.isArray(confirmationRfq.extractedEntities) && confirmationRfq.extractedEntities.some((e: any) => e.majorCategory || e.minorCategory || e.category)));
                  if (isV0 && !hasCat) {
                    return (
                      <>
                        Your V0 RFQ <strong className="text-indigo-600 dark:text-indigo-400 font-mono">{confirmationRfq.rfqNumber}</strong> has been submitted without a category and forwarded to the <strong>Category Manager</strong> for manual vendor assignment.
                      </>
                    );
                  }
                  return (
                    <>
                      Your RFQ <strong className="text-indigo-600 dark:text-indigo-400 font-mono">{confirmationRfq.rfqNumber}</strong> has been saved.
                    </>
                  );
                })()}
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 max-w-2xl mx-auto text-left">
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">RFQ Number</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200 font-mono">{confirmationRfq.rfqNumber}</span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">Category</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200 truncate block">
                  {confirmationRfq.category || (((confirmationRfq.sourcingMode as any) === 'mode_0' || (confirmationRfq.sourcingMode as any) === 'v0' || (confirmationRfq.sourcingMode as any) === 'version_0') ? ((!Boolean(confirmationRfq.category || (Array.isArray(confirmationRfq.extractedEntities) && confirmationRfq.extractedEntities.some((e: any) => e.majorCategory || e.minorCategory || e.category)))) ? 'Uncategorized (Pending CM)' : confirmationRfq.title) : confirmationRfq.title)}
                </span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">Items / Budget</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200">
                  {Array.isArray(confirmationRfq.extractedEntities)
                    ? formatString(MODAL.itemsCount, { count: confirmationRfq.extractedEntities.length })
                    : UI_STRINGS.recordPlaceholders.notRecorded} {confirmationRfq.budget ? `· ${formatCurrency(confirmationRfq.budget, confirmationRfq.currency)}` : ''}
                </span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">
                  {V2_V3_SOURCING_MODES.includes(String(confirmationRfq.sourcingMode || ''))
                    ? 'Your Invited Vendors'
                    : 'Mode & Vendors'}
                </span>
                <span data-testid="confirmation-vendor-count" className="text-xs font-bold text-indigo-600 dark:text-indigo-400 font-mono">
                  {(() => {
                    const mode = confirmationRfq.sourcingMode as any;
                    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
                    const hasCat = Boolean(confirmationRfq.category || (Array.isArray(confirmationRfq.extractedEntities) && confirmationRfq.extractedEntities.some((e: any) => e.majorCategory || e.minorCategory || e.category)));
                    if (isV0 && !hasCat && (!confirmationRfq.assignedVendors || confirmationRfq.assignedVendors.length === 0)) {
                      return '0 (Pending CM Assignment)';
                    }
                    return V2_V3_SOURCING_MODES.includes(String(confirmationRfq.sourcingMode || ''))
                      ? resolveOwnVendorCount(confirmationRfq)
                      : resolveConfirmationVendorCount(confirmationRfq);
                  })()}
                </span>
              </div>
              {V2_V3_SOURCING_MODES.includes(String(confirmationRfq.sourcingMode || '')) && (
                <div
                  data-testid="confirmation-procucev-vendor-box"
                  className="p-3 bg-emerald-50/60 dark:bg-emerald-950/30 rounded-xl border border-emerald-200/60 dark:border-emerald-800/50"
                >
                  <span className="text-[10px] font-semibold text-emerald-600 dark:text-emerald-400 block uppercase tracking-wider">
                    Procucev Vendors
                  </span>
                  <span
                    data-testid="confirmation-procucev-vendor-count"
                    className="text-xs font-bold text-emerald-700 dark:text-emerald-300 font-mono"
                  >
                    {resolveConfirmationVendorCount(confirmationRfq)}
                  </span>
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center justify-center gap-3 pt-4 border-t border-slate-200 dark:border-gray-800">
              <button
                onClick={() => {
                  setConfirmationRfq(null);
                  setForm(createEmptyManualRFQForm());
                }}
                className="btn btn-secondary btn-md font-bold"
              >
                Create Another RFQ
              </button>
              <button
                onClick={() => {
                  handleClose();
                  router.push(`/buyer/quote-matrix?rfq=${encodeURIComponent(confirmationRfq.rfqNumber)}`);
                }}
                className="btn btn-secondary btn-md font-bold inline-flex items-center gap-1.5"
              >
                <span>View Quotation Matrix</span>
                <ExternalLink size={14} />
              </button>
              <button
                onClick={handleClose}
                className="btn btn-primary btn-md font-bold inline-flex items-center gap-1.5"
              >
                <Check size={16} />
                <span>Done / Close</span>
              </button>
            </div>
          </div>
        ) : (
          <>
            <div className="px-5 py-4 space-y-5 text-xs">
          {isQuotaExhausted && (
            <div
              data-testid="manual-rfq-quota-exhausted-banner"
              className="p-4 rounded-xl bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-emerald-500/10 border border-amber-500/30 dark:bg-amber-950/40 dark:border-amber-700/50 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-xs"
            >
              <div className="flex items-start gap-2.5">
                <AlertCircle className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" size={18} />
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <h4 className="text-xs font-bold text-amber-900 dark:text-amber-200">
                      {MODAL.quotaExhaustedTitle}
                    </h4>
                    <span className="badge badge-emerald text-[10px] font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                      <Zap size={10} className="fill-current" />
                      {MODAL.v0FreeBadge}
                    </span>
                  </div>
                  <p className="text-[11px] text-amber-800 dark:text-amber-300">
                    {MODAL.quotaExhaustedMessage}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, sourcingMode: 'mode_0' }))}
                  className="btn btn-sm bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Zap size={13} className="fill-current" />
                  <span>{MODAL.useV0Action}</span>
                </button>
                <a
                  href="/buyer/subscription-center"
                  onClick={(e) => {
                    e.preventDefault();
                    setUpgradeModalTargetMode(form.sourcingMode === null || form.sourcingMode === 'mode_0' ? 'mode_1' : form.sourcingMode);
                    setIsUpgradeModalOpen(true);
                  }}
                  className="btn btn-primary btn-sm font-bold shrink-0 inline-flex items-center gap-1.5 shadow-xs"
                >
                  <Sparkles size={13} />
                  <span>{MODAL.upgradePlanAction}</span>
                </a>
              </div>
            </div>
          )}

          {/* ── Supporting documents ──────────────────────────────────────── */}
          {/* Stored server-side and downloadable from the RFQ. Never sent for AI
              extraction: this is the manual path, so the document is evidence to
              attach rather than something to be read. */}
          <section className="p-3 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/60 dark:bg-gray-950/40 space-y-2">
            <div className="flex items-start justify-between gap-2 flex-wrap">
              <div>
                <h3 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                  <Paperclip size={13} className="text-slate-500 dark:text-gray-400" />
                  {MODAL.attachHeading}
                </h3>
                <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5 max-w-xl">
                  {MODAL.attachHint}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => attachInputRef.current?.click()}
                  disabled={isAttaching || isExtracting}
                  className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  <Paperclip size={13} />
                  {isAttaching ? MODAL.attachingAction : MODAL.attachAction}
                </button>
                {/* Optional. Extraction reads the document and fills the table
                    below; the buyer can still key or correct every row after. */}
                <button
                  onClick={handleExtractFromDocuments}
                  disabled={isAttaching || isExtracting || pendingFilesRef.current.length === 0}
                  data-testid="manual-extract"
                  className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isExtracting ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  {isExtracting ? MODAL.extractingAction : MODAL.extractAction}
                </button>
              </div>
              <input
                ref={attachInputRef}
                type="file"
                multiple
                accept=".xlsx,.xls,.csv,.pdf,.docx,.doc,.txt,.eml,.msg"
                data-testid="manual-modal-attachment-input"
                className="hidden"
                onChange={(e) => handleAttach(e.target.files)}
              />
            </div>

            {attachError && (
              <p role="alert" className="text-[11px] text-rose-700 dark:text-rose-400">
                {attachError}
              </p>
            )}
            {extractSummary && (
              <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 text-xs">
                <div className="font-bold text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
                  <span className="inline-flex items-center gap-1.5">
                    <Sparkles size={14} /> {EXTRACTION.extractionCompleteHeading}
                  </span>
                  <span
                    data-testid="manual-extraction-duration-badge"
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 text-[11px] font-semibold tabular-nums"
                  >
                    <Clock size={11} />
                    {formatString(EXTRACTION.extractedDurationBadge, { seconds: extractSummary.durationSeconds })}
                  </span>
                </div>
                <p className="text-[11px] text-emerald-900/80 dark:text-emerald-200 mt-0.5">
                  {EXTRACTION.extractedSummaryLead}{' '}
                  <strong>
                    {formatString(EXTRACTION.extractedLineItemsCount, { accepted: extractSummary.accepted })}
                  </strong>{' '}
                  {formatString(EXTRACTION.extractedModalSummaryTrail, { seconds: extractSummary.durationSeconds })}
                </p>
              </div>
            )}
            {/* An extraction failure changes nothing, so it is reported without
                disturbing rows the buyer has already keyed. */}
            {extractError && (
              <div role="alert" className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700/60 text-xs space-y-2">
                <div className="font-bold text-amber-900 dark:text-amber-300 flex items-center gap-1.5">
                  <AlertCircle size={14} /> {EXTRACTION.fallbackTitle}
                </div>
                <p className="text-[11px] text-amber-900/90 dark:text-amber-200">{extractError}</p>
                <button
                  type="button"
                  onClick={handleEnterManually}
                  data-testid="manual-enter-fallback"
                  className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
                >
                  <Plus size={13} />
                  <span>{EXTRACTION.manualEntryAction}</span>
                </button>
              </div>
            )}

            {form.attachments.length > 0 && (
              <ul className="space-y-1.5">
                {form.attachments.map((file) => (
                  <li
                    key={file.id}
                    className="flex items-center justify-between gap-2 p-2 rounded-lg bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800"
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <FileText size={13} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                      <span className="text-[11px] font-semibold text-slate-800 dark:text-gray-200 truncate">
                        {file.fileName}
                      </span>
                    </span>
                    <button
                      onClick={() => {
                        pendingFilesRef.current = pendingFilesRef.current.filter((f) => f.name !== file.fileName);
                        patchForm(
                          'attachments',
                          form.attachments.filter((a) => a.id !== file.id)
                        );
                      }}
                      aria-label={formatString(MODAL.removeAttachmentAria, { fileName: file.fileName })}
                      className="p-1 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 shrink-0"
                    >
                      <Trash2 size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>

          {/* ── Header fields ─────────────────────────────────────────────── */}
          <section className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
            <div className="xl:col-span-2">
              <label htmlFor="manual-rfq-title" className="block font-semibold text-slate-600 dark:text-gray-400 mb-1">
                {MODAL.titleLabel}
                <RequiredMarker />
              </label>
              <input
                id="manual-rfq-title"
                type="text"
                required
                aria-required
                aria-invalid={!!formErrors.title}
                value={form.title}
                onChange={(e) => patchForm('title', e.target.value)}
                placeholder={MODAL.titlePlaceholder}
                maxLength={200}
                className="font-medium"
              />
              <FieldError message={formErrors.title} />
            </div>

            <CurrencySelectorFields
              selectId="manual-rfq-currency"
              currency={form.currency || DEFAULT_CURRENCY}
              currencyName={form.currencyName}
              label={MODAL.currencyLabel}
              othersOptionLabel={MODAL.currencyOptionOthers}
              nameLabel={MODAL.currencyNameLabel}
              namePlaceholder={MODAL.currencyNamePlaceholder}
              codeLabel={MODAL.currencyCodeLabel}
              codePlaceholder={MODAL.currencyCodePlaceholder}
              currencyError={formErrors.currency}
              currencyNameError={formErrors.currencyName}
              onCurrencyChange={(nextCode) => patchForm('currency', nextCode)}
              onCurrencyNameChange={(nextName) => patchForm('currencyName', nextName)}
            />

            <div>
              <label htmlFor="manual-rfq-budget" className="block font-semibold text-slate-600 dark:text-gray-400 mb-1">
                {formatString(MODAL.budgetLabel, {
                  symbol:
                    form.currency === CUSTOM_CURRENCY_OPTION
                      ? CURRENCY.SYMBOL
                      : getCurrencySymbol(form.currency) || CURRENCY.SYMBOL,
                })}{' '}
                <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">
                  ({MODAL.optionalTag})
                </span>
              </label>
              <input
                id="manual-rfq-budget"
                type="number"
                step="any"
                min={0}
                inputMode="numeric"
                value={form.estimatedBudget ?? ''}
                onChange={(e) =>
                  patchForm('estimatedBudget', e.target.value === '' ? null : Number(e.target.value))
                }
                onPaste={(e) => {
                  const paste = e.clipboardData?.getData('text') || '';
                  const cleaned = paste.replace(/[^0-9.]/g, '');
                  if (cleaned !== '') {
                    e.preventDefault();
                    patchForm('estimatedBudget', Number(cleaned));
                  }
                }}
                onKeyDown={(e) => {
                  if (e.key === ',' || e.key === '₹' || e.key === '$') {
                    e.preventDefault();
                  }
                }}
                placeholder={MODAL.budgetPlaceholder}
                className="mono font-semibold"
              />
              <FieldError message={formErrors.estimatedBudget} />
            </div>

            {/* Delivery Pincode */}
            <div>
              <label
                htmlFor="manual-rfq-pincode"
                className="block font-semibold text-slate-600 dark:text-gray-400 mb-1"
              >
                {MODAL.deliveryPincodeLabel}
                <span className="text-rose-600 dark:text-rose-400 font-bold" aria-hidden="true">
                  *
                </span>
              </label>
              <div className="relative">
                <input
                  id="manual-rfq-pincode"
                  type="text"
                  required
                  aria-required
                  aria-invalid={!!formErrors.deliveryPincode || !!pincodeError}
                  value={form.deliveryPincode}
                  onChange={(e) => patchForm('deliveryPincode', e.target.value)}
                  onBlur={handlePincodeBlur}
                  placeholder={MODAL.deliveryPincodePlaceholder}
                  maxLength={10}
                  className="mono font-semibold pr-20"
                />
                <div className="absolute right-2.5 top-1/2 -translate-y-1/2 flex items-center gap-1 pointer-events-none">
                  {pincodeValidating && (
                    <span className="text-indigo-500 flex items-center gap-1 text-xs">
                      <Loader2 size={14} className="animate-spin" />
                    </span>
                  )}
                  {!pincodeValidating && pincodePostOffices.length > 0 && !pincodeError && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 dark:bg-emerald-950/60 dark:text-emerald-300 dark:border-emerald-800 shadow-xs">
                      <CheckCircle2 size={11} className="shrink-0 text-emerald-600 dark:text-emerald-400" /> Valid
                    </span>
                  )}
                  {!pincodeValidating && pincodeError && form.deliveryPincode.trim().length >= 6 && (
                    <span className="inline-flex items-center gap-1 text-[10px] font-bold px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200 dark:bg-rose-950/60 dark:text-rose-300 dark:border-rose-800 shadow-xs">
                      <AlertCircle size={11} className="shrink-0 text-rose-600 dark:text-rose-400" /> Invalid
                    </span>
                  )}
                </div>
              </div>
              <FieldError message={formErrors.deliveryPincode || pincodeError || undefined} />
              <PincodeNotice message={formErrors.deliveryPincode || pincodeError ? null : pincodeNotice} />
            </div>

            {/* Delivery Location */}
            <div>
              <label
                htmlFor="manual-rfq-location"
                className="block font-semibold text-slate-600 dark:text-gray-400 mb-1"
              >
                {MODAL.deliveryLocationLabel}
                <span className="text-rose-600 dark:text-rose-400 font-bold" aria-hidden="true">
                  *
                </span>
              </label>
              <input
                id="manual-rfq-location"
                type="text"
                required
                aria-required
                aria-invalid={!!formErrors.deliveryLocation}
                value={form.deliveryLocation}
                onChange={(e) => patchForm('deliveryLocation', e.target.value)}
                placeholder={MODAL.deliveryLocationPlaceholder}
                maxLength={200}
                className="font-medium"
              />
              <FieldError message={formErrors.deliveryLocation} />
            </div>

            <div>
              <label htmlFor="manual-rfq-date" className="block font-semibold text-slate-600 dark:text-gray-400 mb-1">
                {MODAL.targetDateLabel}
                <RequiredMarker />
              </label>
              <input
                id="manual-rfq-date"
                type="date"
                required
                aria-required
                aria-invalid={!!formErrors.targetDeliveryDate}
                min={new Date().toISOString().slice(0, 10)}
                value={form.targetDeliveryDate}
                onChange={(e) => patchForm('targetDeliveryDate', e.target.value)}
                className="date-input-whole-field font-medium"
              />
              <FieldError message={formErrors.targetDeliveryDate} />
            </div>

          </section>

          {/* ── Line items ────────────────────────────────────────────────── */}
          <section className="space-y-2">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                {formatString(MODAL.lineItemsHeading, { count: form.lineItems.length })}
              </h3>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleAutoCategorizeAll}
                  disabled={isCategorizing || form.lineItems.length === 0}
                  className="btn btn-secondary btn-sm text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800 flex items-center gap-1 font-semibold disabled:opacity-50"
                  title={MODAL.autoCategorizeTitle}
                >
                  {isCategorizing ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
                  {isCategorizing ? (categorizingProgress ? `Classifying (${categorizingProgress})...` : 'Classifying...') : 'Auto-Categorize All (AI)'}
                </button>
                <button
                  onClick={() => setForm(addManualRFQLineItem(form))}
                  className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5"
                >
                  <Plus size={13} /> {MODAL.addItemAction}
                </button>
              </div>
            </div>

            <FieldError message={formErrors.lineItems} />

            {form.lineItems.length === 0 ? (
              <p className="p-6 text-center rounded-xl border border-dashed border-slate-300 dark:border-gray-700 text-slate-500 dark:text-gray-400">
                {MODAL.noItemsMessage}
              </p>
            ) : (
              <div className="overflow-x-auto lg:overflow-visible rounded-xl border border-slate-200 dark:border-gray-800">
                <table className="w-full text-left min-w-[1080px]">
                  <thead className="bg-slate-50 dark:bg-gray-950/60 text-[10px] uppercase tracking-wide text-slate-500 dark:text-gray-400">
                    <tr>
                      <th className="px-2 py-2 font-bold">{MODAL.colItem}<RequiredMarker /></th>
                      <th className="px-2 py-2 font-bold">{MODAL.colSpecs}<RequiredMarker /></th>
                      <th className="px-2 py-2 font-bold">{MODAL.colMajor}<RequiredMarker /></th>
                      <th className="px-2 py-2 font-bold">{MODAL.colMinor}<RequiredMarker /></th>
                      <th className="px-2 py-2 font-bold">{MODAL.colQty}<RequiredMarker /></th>
                      <th className="px-2 py-2 font-bold">{MODAL.colUnit}<RequiredMarker /></th>
                      <th className="px-2 py-2" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {form.lineItems.map((item) => {
                      const errors = lineItemErrors[item.id] || {};
                      return (
                        <tr key={item.id} data-testid={`manual-row-${item.id}`}>
                          <td className="px-2 py-2 align-top">
                            <ExpandableCellInput
                              label={MODAL.colItem}
                              invalid={!!errors.itemName}
                              value={item.itemName}
                              onChange={(val) => patchItem(item.id, { itemName: val })}
                              placeholder={MODAL.itemPlaceholder}
                              className="font-medium w-56"
                            />
                            <FieldError message={errors.itemName} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <ExpandableCellInput
                              label={MODAL.colSpecs}
                              required
                              invalid={!!errors.technicalSpecs}
                              value={item.technicalSpecs}
                              onChange={(val) => patchItem(item.id, { technicalSpecs: val })}
                              placeholder={MODAL.specsPlaceholder}
                              className="w-48"
                            />
                            <FieldError message={errors.technicalSpecs} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <select
                              aria-label={MODAL.colMajor}
                              aria-required
                              aria-invalid={!!errors.majorCategory}
                              value={item.majorCategory}
                              onChange={(e) => {
                                const newMajor = e.target.value;
                                const keepMinor = newMajor && hasMinorCategory(newMajor, item.minorCategory) ? item.minorCategory : '';
                                patchItem(item.id, { majorCategory: newMajor, minorCategory: keepMinor });
                              }}
                              className="w-44"
                            >
                              <option value="">{MODAL.selectPlaceholder}</option>
                              {withStoredValue(taxonomyMajors(), item.majorCategory).map((major) => (
                                <option key={major} value={major}>
                                  {major}
                                </option>
                              ))}
                            </select>
                            <FieldError message={errors.majorCategory} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <CategorySearchInput
                              label={MODAL.colMinor}
                              required
                              invalid={!!errors.minorCategory}
                              value={item.minorCategory}
                              options={minorsFor(item.majorCategory)}
                              onChange={(minor) => patchItem(item.id, { minorCategory: minor })}
                              disabled={!item.majorCategory}
                              placeholder={item.majorCategory ? UI_STRINGS.categorySearch.searchPlaceholder : MODAL.selectPlaceholder}
                            />
                            <FieldError message={errors.minorCategory} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <input
                              type="number"
                              min={1}
                              aria-label={MODAL.colQty}
                              aria-invalid={!!errors.quantity}
                              // Empty string for null so a blank row shows blank
                              // rather than a zero the buyer never typed.
                              value={item.quantity ?? ''}
                              onChange={(e) => {
                                const qtyVal = e.target.value === '' ? null : Number(e.target.value);
                                patchItem(item.id, {
                                  quantity: qtyVal,
                                  ...(qtyVal !== null && qtyVal > 0 && !item.unit ? { unit: 'Nos' } : {}),
                                });
                              }}
                              placeholder={MODAL.qtyPlaceholder}
                              className="mono w-28"
                            />
                            <FieldError message={errors.quantity} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <input
                              type="text"
                              aria-label={MODAL.colUnit}
                              aria-invalid={!!errors.unit}
                              title={`Allowed units: ${getAllowedUnitsForCategory(item.majorCategory, item.minorCategory).join(', ')}`}
                              value={item.unit}
                              onChange={(e) => patchItem(item.id, { unit: e.target.value })}
                              placeholder={MODAL.unitPlaceholder}
                              className="w-28"
                            />
                            <FieldError message={errors.unit} />
                          </td>
                          <td className="px-2 py-2 align-top">
                            <button
                              onClick={() => setForm(removeManualRFQLineItem(form, item.id))}
                              aria-label={formatString(MODAL.removeItemAria, {
                                item: item.itemName || MODAL.untitledItem,
                              })}
                              className="p-1.5 rounded text-slate-400 hover:text-rose-600 dark:hover:text-rose-400"
                            >
                              <Trash2 size={14} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          {/* ── Sourcing mode ─────────────────────────────────────────────────
              Last, because it is the dispatch decision: it only makes sense once
              the buyer can see what is actually being sourced. Cards rather than a
              dropdown so the three modes can be compared before choosing. */}
          {/* ── Sourcing mode ─────────────────────────────────────────────── */}
          <section className="space-y-3">
            <div>
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {MODAL.sourcingModeLabel}
                </h3>

                <span className="text-[10px] font-medium text-slate-400 dark:text-gray-500">
                  Choose how vendors will be sourced
                </span>
              </div>
            </div>

            <div
              aria-label={MODAL.sourcingModeLabel}
              className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3"
            >
              {SOURCING_MODES.map((mode) => {
                const isSelected = form.sourcingMode === mode.id;
                const isEntitled = entitledModes.includes(mode.id as SourcingMode);
                const accessStatus = getSourcingModeAccessStatus(mode.id as SourcingMode, {
                  subscriptionPlan: reportedPlan,
                  remainingFreeRFQs: reportedBalance,
                  unlimitedRfqAccess: hasUnlimited,
                  account: activeBuyerAccount,
                });
                const accessNote = isEntitled ? formatSourcingModeAccessNote(accessStatus) : null;

                const modeConfigMap: Record<string, { icon: string; accent: string; badge: string | null }> = {
                  mode_0: {
                    icon: "🌱",
                    accent: "sky",
                    badge: "FREE STARTER",
                  },
                  mode_1: {
                    icon: "🎯",
                    accent: "indigo",
                    badge: "STARTER",
                  },
                  mode_2: {
                    icon: "⚡",
                    accent: "violet",
                    badge: "RECOMMENDED",
                  },
                  mode_3: {
                    icon: "🚀",
                    accent: "emerald",
                    badge: "FULL REACH",
                  },
                };

                const modeConfig = modeConfigMap[mode.id] || {
                  icon: "📦",
                  accent: "indigo",
                  badge: null,
                };

                return (
                  <div
                    key={mode.id}
                    data-testid={`manual-mode-${mode.id}`}
                    onClick={() => {
                      if (!isEntitled) {
                        setUpgradeModalTargetMode(mode.id as SourcingMode);
                        setIsUpgradeModalOpen(true);
                        return;
                      }
                      patchForm("sourcingMode", mode.id as SourcingMode);
                    }}
                    className={`
            group relative text-left rounded-2xl border p-4 cursor-pointer
            transition-all duration-200
            ${!isEntitled
                        ? "border-slate-200 bg-slate-50/70 hover:border-amber-400 dark:border-gray-800 dark:bg-gray-900/40"
                        : isSelected
                        ? "border-indigo-500 bg-indigo-50/80 dark:bg-indigo-950/30 shadow-sm ring-2 ring-indigo-500/15"
                        : "border-slate-200 bg-white hover:border-indigo-300 hover:bg-slate-50/70 dark:border-gray-800 dark:bg-gray-900 dark:hover:border-gray-700"
                      }
          `}
                  >
                    {/* Top row */}
                    <div className="flex items-start justify-between gap-3">
                      <div
                        aria-hidden="true"
                        className={`
                flex h-9 w-9 shrink-0 items-center justify-center
                rounded-xl text-base
                ${isSelected
                            ? "bg-indigo-100 dark:bg-indigo-900/50"
                            : "bg-slate-100 dark:bg-gray-800"
                          }
              `}
                      >
                        {modeConfig.icon}
                      </div>

                      <div className="flex items-center gap-2">
                        {!isEntitled && (
                          <span
                            title="Click to upgrade your plan and unlock this mode"
                            className="rounded-full px-2 py-0.5 text-[8px] font-extrabold tracking-wider bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-400"
                          >
                            LOCKED
                          </span>
                        )}
                        {isEntitled && modeConfig.badge && (
                          <span
                            className={`
                    rounded-full px-2 py-0.5 text-[8px]
                    font-extrabold tracking-wider
                    ${isSelected
                                ? "bg-indigo-600 text-white"
                                : "bg-slate-100 text-slate-500 dark:bg-gray-800 dark:text-gray-400"
                              }
                  `}
                          >
                            {modeConfig.badge}
                          </span>
                        )}

                        <input
                          type="checkbox"
                          checked={isSelected}
                          disabled={!isEntitled}
                          aria-label={mode.shortLabel}
                          onChange={() => {
                            if (!isEntitled) {
                              setUpgradeModalTargetMode(mode.id as SourcingMode);
                              setIsUpgradeModalOpen(true);
                              return;
                            }
                            patchForm("sourcingMode", mode.id as SourcingMode);
                          }}
                          className="h-4 w-4 rounded text-indigo-600 border-slate-300 dark:border-gray-600 focus:ring-indigo-500 cursor-pointer"
                        />
                      </div>
                    </div>

                    {/* Title */}
                    <div className="mt-3">
                      <h4
                        className={`
                text-sm font-bold
                ${isSelected
                            ? "text-indigo-950 dark:text-indigo-100"
                            : "text-slate-900 dark:text-white"
                          }
              `}
                      >
                        {mode.shortLabel}
                      </h4>

                      <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-gray-400">
                        {mode.description}
                      </p>
                    </div>

                    {/* Main feature */}
                    <div
                      className={`
              mt-3 rounded-lg px-2.5 py-2
              ${isSelected
                          ? "bg-white/80 dark:bg-gray-900/60"
                          : "bg-slate-50 dark:bg-gray-950/60"
                        }
            `}
                    >
                      <div className="flex items-start gap-2">
                        <CheckCircle2
                          aria-hidden="true"
                          size={13}
                          className={`
                  mt-0.5 shrink-0
                  ${isSelected
                              ? "text-indigo-600"
                              : "text-slate-400 dark:text-gray-500"
                            }
                `}
                        />

                        <span className="text-[10px] font-semibold leading-relaxed text-slate-700 dark:text-gray-300">
                          {mode.featureSummary}
                        </span>
                      </div>
                    </div>

                    {/* Selected / locked footer */}
                    {isEntitled && accessNote && (
                      <div
                        data-testid={`manual-mode-access-note-${mode.id}`}
                        className={`mt-2 text-[10px] font-semibold ${
                          accessStatus.reason === 'trial'
                            ? 'text-emerald-700 dark:text-emerald-400'
                            : 'text-slate-500 dark:text-gray-400'
                        }`}
                      >
                        {accessNote}
                      </div>
                    )}
                    {isEntitled && isSelected && (
                      <div className="mt-3 flex items-center gap-1.5 text-[10px] font-bold text-indigo-600 dark:text-indigo-400">
                        <CheckCircle2 size={12} />
                        Selected sourcing mode
                      </div>
                    )}
                    {!isEntitled && (
                      <div className="mt-3 flex items-center gap-1.5 text-[10px] font-bold text-amber-600 dark:text-amber-400">
                        <AlertCircle size={12} />
                        Upgrade your subscription to unlock
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {(form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_2' || form.sourcingMode === 'mode_3' || (form.sourcingMode === null && entitledModes.some((m) => m !== 'mode_0'))) && (
              <div
                className="mt-4 rounded-xl border border-slate-200 dark:border-gray-700 bg-slate-50/70 dark:bg-gray-800/50 p-3.5"
                data-testid="manual-notification-mode-section"
              >
                <div className="mb-2.5">
                  <span className="text-xs font-bold text-slate-800 dark:text-gray-200">
                    Vendor Notification Timing Mode
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5" role="radiogroup" aria-label="Notification Timing Mode">
                  <label
                    data-testid="manual-notification-mode-normal"
                    className={`flex items-start gap-2.5 rounded-lg border p-2.5 cursor-pointer transition-colors ${form.notificationMode !== 'fast'
                      ? 'border-indigo-600 bg-indigo-50/70 dark:bg-indigo-950/40'
                      : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800'
                      }`}
                  >
                    <input
                      type="radio"
                      name="manual-notification-mode"
                      value="normal"
                      checked={form.notificationMode !== 'fast'}
                      onChange={() => patchForm('notificationMode', 'normal')}
                      className="mt-0.5 h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className="flex flex-col">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white">Normal Mode</span>
                      <span className="text-[11px] text-slate-500 dark:text-gray-400">
                        Standard AI voice call (6 hrs) &amp; WhatsApp (12 hrs) schedule
                      </span>
                    </span>
                  </label>
                  <label
                    data-testid="manual-notification-mode-fast"
                    className={`flex items-start gap-2.5 rounded-lg border p-2.5 cursor-pointer transition-colors ${form.notificationMode === 'fast'
                      ? 'border-indigo-600 bg-indigo-50/70 dark:bg-indigo-950/40'
                      : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800'
                      }`}
                  >
                    <input
                      type="radio"
                      name="manual-notification-mode"
                      value="fast"
                      checked={form.notificationMode === 'fast'}
                      onChange={() => patchForm('notificationMode', 'fast')}
                      className="mt-0.5 h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
                    />
                    <span className="flex flex-col">
                      <span className="text-xs font-semibold text-slate-900 dark:text-white">Express Mode</span>
                      <span className="text-[11px] text-slate-500 dark:text-gray-400">
                        AI Voice Call in 1 hr &amp; WhatsApp in 2 hrs after invitation
                      </span>
                    </span>
                  </label>
                </div>
              </div>
            )}



            <FieldError message={formErrors.sourcingMode} />

            {/* ── Mode 1: Private Approved Vendor Roster Preview ── */}
            {form.sourcingMode === 'mode_1' && (
              <div className="mt-4 rounded-xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20 p-4 space-y-3 animate-fade-in shadow-2xs">
                <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-blue-100 dark:border-blue-900/40 pb-2.5">
                  <div className="flex items-center gap-2">
                    <div className="p-1 rounded-lg bg-blue-600 text-white shadow-2xs">
                      <Building2 size={14} />
                    </div>
                    <div>
                      <h4 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                        <span>Mode 1: Buyer&apos;s Approved Vendor Roster</span>
                        <span className="badge badge-blue text-[9px] font-bold">
                          {activeReconciledVendors.filter((v) => isBuyerUploaded(v)).length} Suppliers Found
                        </span>
                      </h4>
                      <p className="text-[10px] text-slate-500 dark:text-gray-400">
                        This RFQ will strictly be dispatched to your selected private suppliers below.
                      </p>
                    </div>
                  </div>
                  <span className="text-[9px] font-bold text-blue-700 dark:text-blue-300 bg-blue-100/70 dark:bg-blue-900/50 px-2 py-0.5 rounded-full border border-blue-200 dark:border-blue-800 shrink-0">
                    🔒 Private Roster Only
                  </span>
                </div>

                {(() => {
                  const allMyVendors = activeReconciledVendors.filter((v) => isBuyerUploaded(v));
                  if (allMyVendors.length === 0) {
                    return (
                      <div className="p-4 text-center rounded-lg bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 space-y-1">
                        <Users size={22} className="mx-auto text-slate-400 opacity-60" />
                        <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Private Vendors Uploaded Yet</p>
                        <p className="text-[10px] text-slate-500 dark:text-gray-400">
                          Please ingest your PO history or add approved vendors in the Vendor Directory to dispatch in Mode 1.
                        </p>
                      </div>
                    );
                  }

                  const matchingVendors = categoryFetchSignals.length > 0
                    ? allMyVendors.filter((v) =>
                        checkVendorRfqCategoryMatch(v, {
                          signals: categorySignalSet.signals,
                          rawSignals: categorySignalSet.rawSignals,
                          minorOnly: categorySignalSet.minorOnly,
                          majorCategory: form.majorCategory,
                          minorCategory: form.minorCategory,
                        }).isMatch
                      )
                    : allMyVendors;
                  const mismatchedVendors = categoryFetchSignals.length > 0
                    ? allMyVendors.filter((v) =>
                        !checkVendorRfqCategoryMatch(v, {
                          signals: categorySignalSet.signals,
                          rawSignals: categorySignalSet.rawSignals,
                          minorOnly: categorySignalSet.minorOnly,
                          majorCategory: form.majorCategory,
                          minorCategory: form.minorCategory,
                        }).isMatch
                      )
                    : [];

                  let pool = allMyVendors;
                  if (modalVendorCategoryTab === 'matched') {
                    pool = matchingVendors;
                  } else if (modalVendorCategoryTab === 'mismatched') {
                    pool = mismatchedVendors;
                  }

                  const term = vendorSearchQuery.trim().toLowerCase();
                  const myVendors = pool.filter((v) => {
                    if (!term) return true;
                    return (
                      (v.name || '').toLowerCase().includes(term) ||
                      (v.email || '').toLowerCase().includes(term) ||
                      (v.majorCategory || '').toLowerCase().includes(term) ||
                      (v.contactPerson || '').toLowerCase().includes(term)
                    );
                  });

                  const isAllSelected = myVendors.length > 0 && myVendors.every((v) => selectedVendorIds.includes(v.id));

                  return (
                    <div className="space-y-2.5">
                      {/* Search & Category Tabs Toolbar */}
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
                        {categoryFetchSignals.length > 0 && (
                          <div className="flex items-center gap-1 bg-slate-100 dark:bg-gray-800 p-0.5 rounded-lg text-[10px] font-semibold">
                            <button
                              type="button"
                              onClick={() => setModalVendorCategoryTab('all')}
                              className={`px-2 py-0.5 rounded-md transition-all ${
                                modalVendorCategoryTab === 'all'
                                  ? 'bg-white dark:bg-gray-900 text-blue-700 dark:text-blue-300 shadow-2xs font-bold'
                                  : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                              }`}
                            >
                              All ({allMyVendors.length})
                            </button>
                            <button
                              type="button"
                              onClick={() => setModalVendorCategoryTab('matched')}
                              className={`px-2 py-0.5 rounded-md transition-all ${
                                modalVendorCategoryTab === 'matched'
                                  ? 'bg-white dark:bg-gray-900 text-emerald-700 dark:text-emerald-300 shadow-2xs font-bold'
                                  : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                              }`}
                            >
                              Matched ({matchingVendors.length})
                            </button>
                            {mismatchedVendors.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setModalVendorCategoryTab('mismatched')}
                                className={`px-2 py-0.5 rounded-md transition-all flex items-center gap-1 ${
                                  modalVendorCategoryTab === 'mismatched'
                                    ? 'bg-white dark:bg-gray-900 text-amber-700 dark:text-amber-300 shadow-2xs font-bold'
                                    : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                                }`}
                              >
                                <span>⚠️ Mismatch ({mismatchedVendors.length})</span>
                              </button>
                            )}
                          </div>
                        )}

                        <div className="relative flex-1">
                          <Search size={12} className="absolute left-2.5 top-2 text-slate-400" />
                          <input
                            type="search"
                            value={vendorSearchQuery}
                            onChange={(e) => setVendorSearchQuery(e.target.value)}
                            placeholder="Search suppliers by name, category, or email..."
                            className="w-full text-xs pl-7 pr-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                          />
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => {
                              if (isAllSelected) {
                                setSelectedVendorIds((prev) => prev.filter((id) => !myVendors.some((v) => v.id === id)));
                              } else {
                                const newIds = Array.from(new Set([...selectedVendorIds, ...myVendors.map((v) => v.id)]));
                                setSelectedVendorIds(newIds);
                              }
                            }}
                            className="btn btn-secondary btn-xs text-[10px] font-bold inline-flex items-center gap-1"
                          >
                            {isAllSelected ? <Square size={11} /> : <CheckSquare size={11} />}
                            <span>{isAllSelected ? 'Deselect All' : 'Select All'}</span>
                          </button>
                          <span className="text-[10px] text-slate-500 font-semibold mono">
                            {selectedVendorIds.length > 0 ? selectedVendorIds.length : matchingVendors.length} / {allMyVendors.length} selected
                          </span>
                        </div>
                      </div>

                      {myVendors.length === 0 ? (
                        <div className="p-4 text-center rounded-lg bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 space-y-1">
                          <Users size={20} className="mx-auto text-slate-400 opacity-60" />
                          <p className="text-xs font-bold text-slate-700 dark:text-gray-300">
                            {modalVendorCategoryTab === 'matched' ? 'No Category-Matched Vendors' : 'No Vendors Found'}
                          </p>
                          <p className="text-[10px] text-slate-500 dark:text-gray-400">
                            {modalVendorCategoryTab === 'matched'
                              ? `No vendors in your directory match the selected RFQ category (${categoryFetchSignals.join(', ') || 'selected'}).`
                              : 'No vendors match your search term.'}
                          </p>
                          {modalVendorCategoryTab === 'matched' && allMyVendors.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setModalVendorCategoryTab('all')}
                              className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline inline-block mt-1"
                            >
                              View all {allMyVendors.length} private vendors →
                            </button>
                          )}
                        </div>
                      ) : (
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-56 overflow-y-auto pr-1">
                        {myVendors.map((vendor, idx) => {
                          const isSelected = selectedVendorIds.length === 0 || selectedVendorIds.includes(vendor.id);
                          const rawMinor = vendor.minorCategories as string | string[] | undefined;
                          const minorList: string[] = Array.isArray(rawMinor)
                            ? rawMinor
                            : typeof rawMinor === 'string'
                            ? (rawMinor as string).split(',').map((s: string) => s.trim()).filter(Boolean)
                            : Array.isArray(vendor.vendorSelectedCategories)
                            ? vendor.vendorSelectedCategories
                            : [];

                          const matchResult = categoryFetchSignals.length > 0
                            ? checkVendorRfqCategoryMatch(vendor, {
                                signals: categorySignalSet.signals,
                                rawSignals: categorySignalSet.rawSignals,
                                minorOnly: categorySignalSet.minorOnly,
                                majorCategory: form.majorCategory,
                                minorCategory: form.minorCategory,
                              })
                            : { isMatch: true };
                          const isCategoryMismatch = categoryFetchSignals.length > 0 && !matchResult.isMatch;

                          return (
                            <div
                              key={vendor.id || idx}
                              onClick={() => {
                                setSelectedVendorIds((prev) => {
                                  const currentlySelected = prev.length === 0 ? allMyVendors.map((v) => v.id) : prev;
                                  if (currentlySelected.includes(vendor.id)) {
                                    return currentlySelected.filter((id) => id !== vendor.id);
                                  } else {
                                    return [...currentlySelected, vendor.id];
                                  }
                                });
                              }}
                              className={`rounded-lg border p-2.5 space-y-1.5 shadow-2xs cursor-pointer transition-all ${
                                isSelected
                                  ? isCategoryMismatch
                                    ? 'border-amber-400 dark:border-amber-600 bg-amber-50/30 dark:bg-amber-950/20 ring-1 ring-amber-400/40'
                                    : 'border-emerald-400 dark:border-emerald-600 bg-emerald-50/30 dark:bg-emerald-950/20 ring-1 ring-emerald-400/40'
                                  : 'border-slate-200/80 dark:border-gray-800 bg-white dark:bg-gray-900 opacity-60'
                              }`}
                            >
                              <div className="flex items-start justify-between gap-1">
                                <div className="flex items-center gap-1.5 min-w-0">
                                  <div className={`w-3.5 h-3.5 rounded flex items-center justify-center shrink-0 border text-[9px] ${
                                    isSelected
                                      ? isCategoryMismatch
                                        ? 'bg-amber-600 border-amber-600 text-white'
                                        : 'bg-emerald-600 border-emerald-600 text-white'
                                      : 'border-slate-300 dark:border-gray-600 bg-white dark:bg-gray-800'
                                  }`}>
                                    {isSelected && <Check size={10} />}
                                  </div>
                                  <span className="text-[11px] font-bold text-slate-900 dark:text-white truncate" title={vendor.name}>
                                    {idx + 1}. {vendor.name}
                                  </span>
                                </div>
                                {isCategoryMismatch ? (
                                  <span
                                    data-testid="category-mismatch-badge"
                                    className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border border-amber-300 dark:border-amber-700 shrink-0"
                                    title="Category mismatch with RFQ. Excluded from shortlist until updated."
                                  >
                                    ⚠️ Mismatch
                                  </span>
                                ) : (
                                  <span className="badge badge-emerald text-[8px] font-bold shrink-0">
                                    Preferred
                                  </span>
                                )}
                              </div>

                              <div className="space-y-0.5 text-[10px] text-slate-500 dark:text-gray-400 pl-5">
                                {vendor.contactPerson && (
                                  <div className="flex items-center gap-1 text-slate-700 dark:text-gray-300">
                                    <Users size={10} className="text-slate-400 shrink-0" />
                                    <span className="truncate">{vendor.contactPerson}</span>
                                  </div>
                                )}
                                {vendor.email && (
                                  <div className="flex items-center gap-1">
                                    <Mail size={10} className="text-blue-500 shrink-0" />
                                    <span className="font-mono truncate">{vendor.email}</span>
                                  </div>
                                )}
                                {vendor.phone && (
                                  <div className="flex items-center gap-1">
                                    <Phone size={10} className="text-emerald-500 shrink-0" />
                                    <span className="font-mono">{vendor.phone}</span>
                                  </div>
                                )}
                              </div>

                              {/* Category Badges */}
                              <div className="pt-1.5 border-t border-slate-100 dark:border-gray-800 space-y-1">
                                <div className="flex items-center justify-between text-[9px] text-slate-500 dark:text-gray-400">
                                  <span className="font-semibold text-blue-700 dark:text-blue-300 truncate">
                                    {vendor.majorCategory || UI_STRINGS.recordPlaceholders.notRecorded}
                                  </span>
                                  <span className="truncate">{vendor.city || vendor.state || vendor.location || UI_STRINGS.recordPlaceholders.notRecorded}</span>
                                </div>
                                {minorList.length > 0 && (
                                  <div className="flex flex-wrap gap-1">
                                    {minorList.slice(0, 2).map((cat: string, ci: number) => (
                                      <span
                                        key={ci}
                                        className="inline-flex items-center px-1.5 py-0.5 rounded text-[8px] font-medium bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 border border-slate-200/60 dark:border-gray-700/60 truncate max-w-[120px]"
                                        title={cat}
                                      >
                                        {cat}
                                      </span>
                                    ))}
                                    {minorList.length > 2 && (
                                      <span className="text-[8px] font-bold text-slate-400 dark:text-gray-500 self-center">
                                        +{minorList.length - 2}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                              {isCategoryMismatch && (
                                <div className="pt-1.5 border-t border-amber-200/60 dark:border-amber-900/40">
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handleSendCategoryUpdateEmail(vendor, categoryFetchSignals);
                                    }}
                                    disabled={sendingCategoryEmailVendors.includes(vendor.id || vendor.email)}
                                    className="w-full py-1 px-2 rounded-md text-[9px] font-bold bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white flex items-center justify-center gap-1 transition-all shadow-2xs cursor-pointer disabled:opacity-50"
                                    title="Send email requesting vendor to update category"
                                  >
                                    {sendingCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                      <>
                                        <Loader2 size={10} className="animate-spin" />
                                        <span>{UI_STRINGS.vendorCategoryUpdate.sendingButton}</span>
                                      </>
                                    ) : completedCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                      <>
                                        <CheckCircle2 size={10} />
                                        <span>{UI_STRINGS.vendorCategoryUpdate.completedButton}</span>
                                      </>
                                    ) : (
                                      <>
                                        <Mail size={10} />
                                        <span>Send Email to Update Category</span>
                                      </>
                                    )}
                                  </button>
                                </div>
                              )}
                            </div>
                          );
                        })}
                      </div>
                      )}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* ── Mode 2: Hybrid Sourcing Pool (Private Roster + AI Routing) ── */}
            {form.sourcingMode === 'mode_2' && (
              <div className="mt-4 rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 p-4 space-y-3 animate-fade-in shadow-2xs">
                {(() => {
                  const allMyVendors = activeReconciledVendors.filter((v) => isBuyerUploaded(v));

                  return (
                    <>
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-emerald-100 dark:border-emerald-900/40 pb-2.5">
                        <div className="flex items-center gap-2">
                          <div className="p-1 rounded-lg bg-emerald-600 text-white shadow-2xs">
                            <Sparkles size={14} />
                          </div>
                          <div>
                            <h4 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                              <span>Mode 2: Hybrid Sourcing Pool</span>
                              <span className="badge badge-emerald text-[9px] font-bold">
                                {allMyVendors.length} Approved Suppliers
                              </span>
                            </h4>
                            <p className="text-[10px] text-slate-500 dark:text-gray-400">
                              Dispatches to your approved internal roster below + automatically matched Procucev verified network suppliers in the background.
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => setShowAiInfo(!showAiInfo)}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 dark:hover:text-emerald-100 bg-emerald-100/70 dark:bg-emerald-900/50 px-2 py-0.5 rounded-full border border-emerald-200 dark:border-emerald-800 transition-colors"
                            title="Learn how AI categorizes and matches suppliers"
                          >
                            <Info size={11} />
                            <span>AI Matching Info</span>
                          </button>
                        </div>
                      </div>

                      {/* AI Matching Info Panel */}
                      {showAiInfo && (
                        <div className="p-3 rounded-xl bg-white dark:bg-gray-900 border border-emerald-200 dark:border-emerald-800/60 text-slate-800 dark:text-gray-200 space-y-2 animate-fade-in shadow-2xs">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-1.5 font-bold text-[11px] text-emerald-800 dark:text-emerald-200">
                              <Sparkles size={13} className="text-emerald-600 dark:text-emerald-400" />
                              <span>How QUA AI Categorizes & Matches Suppliers</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowAiInfo(false)}
                              className="text-[9px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                            >
                              ✕ Close
                            </button>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px] leading-relaxed">
                            <div className="p-2 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                              <strong className="text-emerald-800 dark:text-emerald-300 block mb-0.5">1. BOQ & Line-Item Classification</strong>
                              Extracts items and maps keywords against our 280+ standard industrial category taxonomy.
                            </div>
                            <div className="p-2 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                              <strong className="text-emerald-800 dark:text-emerald-300 block mb-0.5">2. Multi-Signal Supplier Scoring</strong>
                              Matches vendor primary capabilities, registered categories, and historical PO delivery records.
                            </div>
                            <div className="p-2 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                              <strong className="text-emerald-800 dark:text-emerald-300 block mb-0.5">3. ≥80% Relevance Threshold</strong>
                              Ensures only verified suppliers with direct capability overlap receive RFQ invitations.
                            </div>
                            <div className="p-2 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                              <strong className="text-emerald-800 dark:text-emerald-300 block mb-0.5">4. Category Benchmarking</strong>
                              Evaluates vendor reliability ratings, location proximity, and verified product specifications.
                            </div>
                          </div>
                        </div>
                      )}

                      {allMyVendors.length === 0 ? (
                        <div className="p-3 text-center rounded-lg bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[10px] text-slate-500 space-y-1">
                          <p className="font-semibold text-slate-600 dark:text-gray-400">No vendors found in directory.</p>
                          <p className="text-[9px] text-slate-400">Please ingest your approved vendor directory or explore Procucev network vendors.</p>
                        </div>
                      ) : (() => {
                        const matchingVendors = categoryFetchSignals.length > 0
                          ? allMyVendors.filter((v) =>
                              checkVendorRfqCategoryMatch(v, {
                                signals: categorySignalSet.signals,
                                rawSignals: categorySignalSet.rawSignals,
                                minorOnly: categorySignalSet.minorOnly,
                                majorCategory: form.majorCategory,
                                minorCategory: form.minorCategory,
                              }).isMatch
                            )
                          : allMyVendors;
                        const mismatchedVendors = categoryFetchSignals.length > 0
                          ? allMyVendors.filter((v) =>
                              !checkVendorRfqCategoryMatch(v, {
                                signals: categorySignalSet.signals,
                                rawSignals: categorySignalSet.rawSignals,
                                minorOnly: categorySignalSet.minorOnly,
                                majorCategory: form.majorCategory,
                                minorCategory: form.minorCategory,
                              }).isMatch
                            )
                          : [];

                        let pool = allMyVendors;
                        if (modalVendorCategoryTab === 'matched') {
                          pool = matchingVendors;
                        } else if (modalVendorCategoryTab === 'mismatched') {
                          pool = mismatchedVendors;
                        }

                        const term = vendorSearchQuery.trim().toLowerCase();
                        const myVendors = pool.filter((v) => {
                          if (!term) return true;
                          return (
                            (v.name || '').toLowerCase().includes(term) ||
                            (v.email || '').toLowerCase().includes(term) ||
                            (v.majorCategory || '').toLowerCase().includes(term) ||
                            (v.contactPerson || '').toLowerCase().includes(term)
                          );
                        });

                        const isAllSelected = myVendors.length > 0 && myVendors.every((v) => selectedVendorIds.includes(v.id));

                        return (
                          <div className="space-y-2.5">
                            {/* Search & Bulk Select Toolbar */}
                            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px]">
                              {categoryFetchSignals.length > 0 && (
                                <div className="flex items-center gap-1 bg-slate-100 dark:bg-gray-800 p-0.5 rounded-lg text-[10px] font-semibold">
                                  <button
                                    type="button"
                                    onClick={() => setModalVendorCategoryTab('all')}
                                    className={`px-2 py-0.5 rounded-md transition-all ${
                                      modalVendorCategoryTab === 'all'
                                        ? 'bg-white dark:bg-gray-900 text-blue-700 dark:text-blue-300 shadow-2xs font-bold'
                                        : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                                    }`}
                                  >
                                    All ({allMyVendors.length})
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setModalVendorCategoryTab('matched')}
                                    className={`px-2 py-0.5 rounded-md transition-all ${
                                      modalVendorCategoryTab === 'matched'
                                        ? 'bg-white dark:bg-gray-900 text-emerald-700 dark:text-emerald-300 shadow-2xs font-bold'
                                        : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                                    }`}
                                  >
                                    Matched ({matchingVendors.length})
                                  </button>
                                  {mismatchedVendors.length > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setModalVendorCategoryTab('mismatched')}
                                      className={`px-2 py-0.5 rounded-md transition-all flex items-center gap-1 ${
                                        modalVendorCategoryTab === 'mismatched'
                                          ? 'bg-white dark:bg-gray-900 text-amber-700 dark:text-amber-300 shadow-2xs font-bold'
                                          : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                                      }`}
                                    >
                                      <span>⚠️ Mismatch ({mismatchedVendors.length})</span>
                                    </button>
                                  )}
                                </div>
                              )}

                              <div className="relative flex-1">
                                <Search size={12} className="absolute left-2.5 top-2 text-slate-400" />
                                <input
                                  type="search"
                                  value={vendorSearchQuery}
                                  onChange={(e) => setVendorSearchQuery(e.target.value)}
                                  placeholder="Search suppliers by name, category, or email..."
                                  className="w-full text-xs pl-7 pr-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                                />
                              </div>
                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => {
                                    if (isAllSelected) {
                                      setSelectedVendorIds((prev) => prev.filter((id) => !myVendors.some((v) => v.id === id)));
                                    } else {
                                      const newIds = Array.from(new Set([...selectedVendorIds, ...myVendors.map((v) => v.id)]));
                                      setSelectedVendorIds(newIds);
                                    }
                                  }}
                                  className="btn btn-secondary btn-xs text-[10px] font-bold inline-flex items-center gap-1"
                                >
                                  {isAllSelected ? <Square size={11} /> : <CheckSquare size={11} />}
                                  <span>{isAllSelected ? 'Deselect All' : 'Select All'}</span>
                                </button>
                                <span className="text-[10px] text-slate-500 font-semibold mono">
                                  {selectedVendorIds.length > 0 ? selectedVendorIds.length : matchingVendors.length} / {allMyVendors.length} selected
                                </span>
                              </div>
                            </div>

                            {myVendors.length === 0 ? (
                              <div className="p-4 text-center rounded-lg bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 space-y-1">
                                <Users size={20} className="mx-auto text-slate-400 opacity-60" />
                                <p className="text-xs font-bold text-slate-700 dark:text-gray-300">
                                  {modalVendorCategoryTab === 'matched' ? 'No Category-Matched Vendors' : 'No Vendors Found'}
                                </p>
                                <p className="text-[10px] text-slate-500 dark:text-gray-400">
                                  {modalVendorCategoryTab === 'matched'
                                    ? `No vendors in your directory match the selected RFQ category (${categoryFetchSignals.join(', ') || 'selected'}).`
                                    : 'No vendors match your search term.'}
                                </p>
                                {modalVendorCategoryTab === 'matched' && allMyVendors.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => setModalVendorCategoryTab('all')}
                                    className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline inline-block mt-1"
                                  >
                                    View all {allMyVendors.length} private vendors →
                                  </button>
                                )}
                              </div>
                            ) : (

                            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-56 overflow-y-auto pr-1">
                              {myVendors.map((vendor, idx) => {
                                const isSelected = selectedVendorIds.length === 0 || selectedVendorIds.includes(vendor.id);
                                const rawMinor = vendor.minorCategories as string | string[] | undefined;
                                const minorList: string[] = Array.isArray(rawMinor)
                                  ? rawMinor
                                  : typeof rawMinor === 'string'
                                  ? (rawMinor as string).split(',').map((s: string) => s.trim()).filter(Boolean)
                                  : Array.isArray(vendor.vendorSelectedCategories)
                                  ? vendor.vendorSelectedCategories
                                  : [];

                                const matchResult = categoryFetchSignals.length > 0
                                  ? checkVendorRfqCategoryMatch(vendor, {
                                      signals: categorySignalSet.signals,
                                      rawSignals: categorySignalSet.rawSignals,
                                      minorOnly: categorySignalSet.minorOnly,
                                      majorCategory: form.majorCategory,
                                      minorCategory: form.minorCategory,
                                    })
                                  : { isMatch: true };
                                const isCategoryMismatch = categoryFetchSignals.length > 0 && !matchResult.isMatch;

                                return (
                                  <div
                                    key={vendor.id || idx}
                                    onClick={() => {
                                      setSelectedVendorIds((prev) => {
                                        const currentlySelected = prev.length === 0 ? allMyVendors.map((v) => v.id) : prev;
                                        if (currentlySelected.includes(vendor.id)) {
                                          return currentlySelected.filter((id) => id !== vendor.id);
                                        } else {
                                          return [...currentlySelected, vendor.id];
                                        }
                                      });
                                    }}
                                    className={`rounded-lg border p-2.5 space-y-1.5 shadow-2xs cursor-pointer transition-all ${
                                      isSelected
                                        ? isCategoryMismatch
                                          ? 'border-amber-400 dark:border-amber-600 bg-amber-50/30 dark:bg-amber-950/20 ring-1 ring-amber-400/40'
                                          : 'border-emerald-400 dark:border-emerald-600 bg-emerald-50/30 dark:bg-emerald-950/20 ring-1 ring-emerald-400/40'
                                        : 'border-slate-200/80 dark:border-gray-800 bg-white dark:bg-gray-900 opacity-60'
                                    }`}
                                  >
                                    <div className="flex items-start justify-between gap-1">
                                      <div className="flex items-center gap-1.5 min-w-0">
                                        <div className={`w-3.5 h-3.5 rounded flex items-center justify-center shrink-0 border text-[9px] ${
                                          isSelected
                                            ? isCategoryMismatch
                                              ? 'bg-amber-600 border-amber-600 text-white'
                                              : 'bg-emerald-600 border-emerald-600 text-white'
                                            : 'border-slate-300 dark:border-gray-600 bg-white dark:bg-gray-800'
                                        }`}>
                                          {isSelected && <Check size={10} />}
                                        </div>
                                        <span className="text-[11px] font-bold text-slate-900 dark:text-white truncate" title={vendor.name}>
                                          <span className="mr-1">{idx + 1}.</span>
                                          <span>{vendor.name}</span>
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-1 shrink-0">
                                        {isBuyerUploaded(vendor) ? (
                                          <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-slate-100 text-slate-700 dark:bg-gray-800 dark:text-gray-300 border border-slate-200 dark:border-gray-700">
                                            📁 Internal
                                          </span>
                                        ) : (
                                          <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300 border border-sky-300 dark:border-sky-700">
                                            ✨ Procucev Vetted
                                          </span>
                                        )}
                                        {isCategoryMismatch ? (
                                          <span
                                            data-testid="category-mismatch-badge"
                                            className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border border-amber-300 dark:border-amber-700 shrink-0"
                                            title="Category mismatch with RFQ. Excluded from shortlist until updated."
                                          >
                                            ⚠️ Mismatch
                                          </span>
                                        ) : (
                                          <span className="badge badge-emerald text-[8px] font-bold shrink-0">
                                            Preferred
                                          </span>
                                        )}
                                      </div>
                                    </div>

                                    <div className="space-y-0.5 text-[10px] text-slate-500 dark:text-gray-400 pl-5">
                                      {vendor.contactPerson && (
                                        <div className="flex items-center gap-1 text-slate-700 dark:text-gray-300">
                                          <Users size={10} className="text-slate-400 shrink-0" />
                                          <span className="truncate">{vendor.contactPerson}</span>
                                        </div>
                                      )}
                                      {vendor.email && (
                                        <div className="flex items-center gap-1">
                                          <Mail size={10} className="text-blue-500 shrink-0" />
                                          <span className="font-mono truncate">{vendor.email}</span>
                                        </div>
                                      )}
                                      {vendor.phone && (
                                        <div className="flex items-center gap-1">
                                          <Phone size={10} className="text-emerald-500 shrink-0" />
                                          <span className="font-mono">{vendor.phone}</span>
                                        </div>
                                      )}
                                    </div>

                                    {/* Category Badges */}
                                    <div className="pt-1.5 border-t border-slate-100 dark:border-gray-800 space-y-1">
                                      <div className="flex items-center justify-between text-[9px] text-slate-500 dark:text-gray-400">
                                        <span className="font-semibold text-blue-700 dark:text-blue-300 truncate">
                                          {vendor.majorCategory || UI_STRINGS.recordPlaceholders.notRecorded}
                                        </span>
                                        <span className="truncate">{vendor.city || vendor.state || vendor.location || UI_STRINGS.recordPlaceholders.notRecorded}</span>
                                      </div>
                                      {minorList.length > 0 && (
                                        <div className="flex flex-wrap gap-1">
                                          {minorList.slice(0, 2).map((cat: string, ci: number) => (
                                            <span
                                              key={ci}
                                              className="inline-flex items-center px-1.5 py-0.5 rounded text-[8px] font-medium bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 border border-slate-200/60 dark:border-gray-700/60 truncate max-w-[120px]"
                                              title={cat}
                                            >
                                              {cat}
                                            </span>
                                          ))}
                                          {minorList.length > 2 && (
                                            <span className="text-[8px] font-bold text-slate-400 dark:text-gray-500 self-center">
                                              +{minorList.length - 2}
                                            </span>
                                          )}
                                        </div>
                                      )}
                                    </div>
                                    {isCategoryMismatch && (
                                      <div className="pt-1.5 border-t border-amber-200/60 dark:border-amber-900/40">
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleSendCategoryUpdateEmail(vendor, categoryFetchSignals);
                                          }}
                                          disabled={sendingCategoryEmailVendors.includes(vendor.id || vendor.email)}
                                          className="w-full py-1 px-2 rounded-md text-[9px] font-bold bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white flex items-center justify-center gap-1 transition-all shadow-2xs cursor-pointer disabled:opacity-50"
                                          title="Send email requesting vendor to update category"
                                        >
                                          {sendingCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                            <>
                                              <Loader2 size={10} className="animate-spin" />
                                              <span>{UI_STRINGS.vendorCategoryUpdate.sendingButton}</span>
                                            </>
                                          ) : completedCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                            <>
                                              <CheckCircle2 size={10} />
                                              <span>{UI_STRINGS.vendorCategoryUpdate.completedButton}</span>
                                            </>
                                          ) : (
                                            <>
                                              <Mail size={10} />
                                              <span>Send Email to Update Category</span>
                                            </>
                                          )}
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                            )}
                          </div>
                        );
                      })()}
                    </>
                  );
                })()}
              </div>
            )}

            {/* ── Mode 3: Autonomous Sourcing & Double-Blind Verification Protocol (Version 3) ── */}
            {form.sourcingMode === 'mode_3' && (
              <div className="mt-4 rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-4 space-y-3 animate-fade-in shadow-2xs">
                {(() => {
                  const combinedMode3Pool = [
                    ...activeReconciledVendors.filter(isBuyerUploaded),
                    ...(Array.isArray(fetchedCategoryVendors) ? fetchedCategoryVendors : []),
                  ];
                  const topMode3Vendors = rankTopMode3Vendors(
                    combinedMode3Pool,
                    vendorEvaluations,
                    { location: form.deliveryLocation, pincode: form.deliveryPincode },
                    form.deliveryPincode,
                    VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS
                  );
                  const visibleMode3Vendors = topMode3Vendors.slice(0, mode3VisibleCount);
                  const remainingMode3Count = Math.max(0, topMode3Vendors.length - visibleMode3Vendors.length);
                  const toggleMode3Vendor = (id: string) => {
                    if (!id) return;
                    setSelectedMode3VendorIds((prev) =>
                      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]
                    );
                  };

                  return (
                    <>
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-indigo-100 dark:border-indigo-900/40 pb-2.5">
                        <div className="flex items-center gap-2">
                          <div className="p-1 rounded-lg bg-indigo-600 text-white shadow-2xs">
                            <ShieldCheck size={14} />
                          </div>
                          <div>
                            <h4 className="text-xs font-bold text-slate-900 dark:text-white flex items-center gap-2">
                              <span>Mode 3: Double-Blind Autonomous Sourcing</span>
                              <span className="badge badge-indigo text-[9px] font-bold">
                                Top {topMode3Vendors.length} Verified Suppliers
                              </span>
                            </h4>
                            <p className="text-[10px] text-slate-500 dark:text-gray-400">
                              Showing {visibleMode3Vendors.length} of {topMode3Vendors.length} vendors
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => setShowAiInfo(!showAiInfo)}
                            className="inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-700 dark:text-indigo-300 hover:text-indigo-900 dark:hover:text-indigo-100 bg-indigo-100/70 dark:bg-indigo-900/50 px-2 py-0.5 rounded-full border border-indigo-200 dark:border-indigo-800 transition-colors"
                            title="Learn how AI categorizes and matches suppliers"
                          >
                            <Info size={11} />
                            <span>AI Matching Info</span>
                          </button>
                          <span className="text-[9px] font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-100/70 dark:bg-indigo-900/50 px-2 py-0.5 rounded-full border border-indigo-200 dark:border-indigo-800 shrink-0">
                            🛡️ Double-Blind Active
                          </span>
                        </div>
                      </div>

                      {/* AI Matching Info Panel */}
                      {showAiInfo && (
                        <div className="p-3 rounded-xl bg-white dark:bg-gray-900 border border-indigo-200 dark:border-indigo-800/60 text-slate-800 dark:text-gray-200 space-y-2 animate-fade-in shadow-2xs">
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-1.5 font-bold text-[11px] text-indigo-800 dark:text-indigo-200">
                              <Sparkles size={13} className="text-indigo-600 dark:text-indigo-400" />
                              <span>How QUA AI Categorizes &amp; Matches Suppliers</span>
                            </div>
                            <button
                              type="button"
                              onClick={() => setShowAiInfo(false)}
                              className="text-[9px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                            >
                              ✕ Close
                            </button>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[10px] leading-relaxed">
                            <div className="p-2 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                              <strong className="text-indigo-800 dark:text-indigo-300 block mb-0.5">1. BOQ &amp; Line-Item Classification</strong>
                              Extracts items and maps keywords against our 280+ standard industrial category taxonomy.
                            </div>
                            <div className="p-2 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                              <strong className="text-indigo-800 dark:text-indigo-300 block mb-0.5">2. 4-Tier Supplier Priority</strong>
                              Subscribed, Evaluated (incl. 0%), Active account, and Nearby location proximity.
                            </div>
                            <div className="p-2 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                              <strong className="text-indigo-800 dark:text-indigo-300 block mb-0.5">3. Top-50 Shortlist Cap</strong>
                              Exact minor matches lead first, topped up from parent major category up to 50 vendors.
                            </div>
                            <div className="p-2 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                              <strong className="text-indigo-800 dark:text-indigo-300 block mb-0.5">4. Double-Blind Confidentiality Protocol</strong>
                              Supplier capability invites are anonymized; buyer identity is withheld until qualification.
                            </div>
                          </div>
                        </div>
                      )}

                      {/* Mode 3 Procucev Network Dispatch / Evaluation Policy */}
                      <div
                        className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-3 py-2 rounded-lg border border-indigo-200/80 dark:border-indigo-900/60 bg-white dark:bg-gray-900/80"
                        data-testid="modal-mode3-dispatch-policy-section"
                      >
                        <span className="text-[11px] font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5 shrink-0">
                          <ShieldCheck size={13} className="text-indigo-600 dark:text-indigo-400" />
                          Procucev Network Evaluation Policy
                        </span>
                        <div
                          className="flex flex-wrap items-center gap-2"
                          role="radiogroup"
                          aria-label="Procucev Network Evaluation Policy"
                        >
                          <label
                            data-testid="modal-mode3-policy-direct"
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 cursor-pointer transition-colors ${
                              form.mode3ProcucevDispatchPolicy !== MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
                                ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                                : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                            }`}
                          >
                            <input
                              type="radio"
                              name="modal-mode3-procucev-dispatch-policy"
                              value={MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE}
                              checked={form.mode3ProcucevDispatchPolicy !== MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                              onChange={() =>
                                patchForm('mode3ProcucevDispatchPolicy', MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE)
                              }
                              className="h-3 w-3 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="text-[11px] font-semibold">Direct Send &amp; Evaluate</span>
                          </label>
                          <label
                            data-testid="modal-mode3-policy-evaluate-first"
                            className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 cursor-pointer transition-colors ${
                              form.mode3ProcucevDispatchPolicy === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
                                ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                                : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                            }`}
                          >
                            <input
                              type="radio"
                              name="modal-mode3-procucev-dispatch-policy"
                              value={MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                              checked={form.mode3ProcucevDispatchPolicy === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                              onChange={() =>
                                patchForm('mode3ProcucevDispatchPolicy', MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND)
                              }
                              className="h-3 w-3 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span className="text-[11px] font-semibold">Evaluate &amp; Send (Score &gt; {MODE3_MIN_EVAL_SCORE}%)</span>
                          </label>
                        </div>
                      </div>

                      {topMode3Vendors.length === 0 ? (
                        <div className="p-3 text-center rounded-lg bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[10px] text-slate-500 space-y-1">
                          <p className="font-semibold text-slate-600 dark:text-gray-400">No private vendors uploaded yet.</p>
                          <p className="text-[9px] text-slate-400">The RFQ will be routed through autonomous AI category matching once vendors are added.</p>
                        </div>
                      ) : (
                        <>
                          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                            {visibleMode3Vendors.map(({ vendor }, idx) => {
                              const isSelected = selectedMode3VendorIds.includes(vendor.id);
                              // Double-blind safeguard: backend `maskVendorResponseForCaller` masks public
                              // vendor contacts for non-staff callers, and the UI only renders contacts for
                              // the buyer's own private (non-network) vendors or verified internal staff.
                              const isPrivateBuyerVendor =
                                isBuyerUploaded(vendor) &&
                                (vendor as { isProcucevNetwork?: boolean }).isProcucevNetwork !== true;
                              const showContacts = isPrivateBuyerVendor || canViewVendorContacts;
                              return (
                                <button
                                  type="button"
                                  key={vendor.id || idx}
                                  data-testid="modal-mode3-vendor-card"
                                  aria-pressed={isSelected}
                                  onClick={() => toggleMode3Vendor(vendor.id)}
                                  className={`text-left p-3 rounded-xl border space-y-1.5 shadow-2xs transition-colors ${
                                    isSelected
                                      ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-400 dark:border-indigo-600'
                                      : 'bg-white dark:bg-gray-900 border-indigo-200/70 dark:border-indigo-900/50 hover:border-indigo-300'
                                  }`}
                                >
                                  <div className="flex items-center justify-between gap-1">
                                    <span className="flex items-center gap-1.5 min-w-0">
                                      <span
                                        className={`w-3.5 h-3.5 rounded border flex items-center justify-center shrink-0 ${
                                          isSelected ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-300 dark:border-gray-600'
                                        }`}
                                      >
                                        {isSelected && <Check size={10} />}
                                      </span>
                                      <span className="text-[11px] font-bold text-slate-900 dark:text-white truncate" title={vendor.name}>
                                        {vendor.name}
                                      </span>
                                    </span>
                                    <span className="badge badge-indigo text-[8px] font-bold shrink-0">#{idx + 1}</span>
                                  </div>
                                  {showContacts && (
                                    <div className="space-y-0.5 text-[10px] text-slate-500 dark:text-gray-400">
                                      {vendor.contactPerson && (
                                        <div className="flex items-center gap-1 text-slate-700 dark:text-gray-300">
                                          <Users size={10} className="text-slate-400 shrink-0" />
                                          <span className="truncate">{vendor.contactPerson}</span>
                                        </div>
                                      )}
                                      {vendor.email && (
                                        <div className="flex items-center gap-1">
                                          <Mail size={10} className="text-blue-500 shrink-0" />
                                          <span className="font-mono truncate">{vendor.email}</span>
                                        </div>
                                      )}
                                      {vendor.phone && (
                                        <div className="flex items-center gap-1">
                                          <Phone size={10} className="text-emerald-500 shrink-0" />
                                          <span className="font-mono">{vendor.phone}</span>
                                        </div>
                                      )}
                                    </div>
                                  )}
                                  {(() => {
                                    const vMeta = vendor as {
                                      matchedBucketCategory?: string;
                                      matchedCategoryBucket?: string;
                                      matchedRfqCategories?: string[];
                                      matchedExactCount?: number;
                                      matchType?: string;
                                    };
                                    const chipCategory =
                                      vMeta.matchedBucketCategory ||
                                      vMeta.matchedCategoryBucket ||
                                      vendor.majorCategory ||
                                      UI_STRINGS.recordPlaceholders.notRecorded;
                                    const isMajorFb = vMeta.matchType === 'major_fallback';
                                    const exactCount =
                                      typeof vMeta.matchedExactCount === 'number' && Number.isFinite(vMeta.matchedExactCount)
                                        ? vMeta.matchedExactCount
                                        : Array.isArray(vMeta.matchedRfqCategories)
                                          ? vMeta.matchedRfqCategories.length
                                          : isMajorFb ? 0 : 1;
                                    const distinctLineItemMinors = Array.from(
                                      new Set(
                                        (Array.isArray(form.lineItems) ? form.lineItems : [])
                                          .map((it) => String(it?.minorCategory || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase())
                                          .filter((m) => m.length > 0 && m !== 'all')
                                      )
                                    );
                                    const totalK = Math.max(distinctLineItemMinors.length || mode3CategoryFilters.minors.length, exactCount, 1);
                                    const matchBadge = isMajorFb
                                      ? 'Broader Category Match'
                                      : (vMeta.matchType === 'exact' || !vMeta.matchType) && (totalK === 1 || exactCount === totalK)
                                        ? 'Exact Match'
                                        : exactCount > 0 && totalK > exactCount
                                          ? `Matches ${exactCount}/${totalK} categories`
                                          : 'Broader Category Match';
                                    return (
                                      <div className="pt-1 border-t border-indigo-100 dark:border-indigo-900/40 text-[9px] text-slate-500 dark:text-gray-400 flex items-center justify-between gap-2">
                                        <span className="truncate font-semibold text-indigo-700 dark:text-indigo-300" title={chipCategory}>
                                          {chipCategory}
                                        </span>
                                        <span className="shrink-0 font-semibold text-emerald-600 dark:text-emerald-400">
                                          {matchBadge}
                                        </span>
                                      </div>
                                    );
                                  })()}
                                </button>
                              );
                            })}
                          </div>
                          {remainingMode3Count > 0 && (
                            <button
                              type="button"
                              data-testid="modal-mode3-load-more"
                              onClick={() =>
                                setMode3VisibleCount((prev) =>
                                  Math.min(VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS, prev + VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE)
                                )
                              }
                              className="w-full py-2 rounded-lg border border-indigo-300 dark:border-indigo-800 bg-white dark:bg-gray-900 text-xs font-bold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 transition-colors cursor-pointer"
                            >
                              Load {VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE} more
                            </button>
                          )}
                        </>
                      )}
                    </>
                  );
                })()}
              </div>
            )}
          </section>

          {submitError && (
            <p
              role="alert"
              className="flex items-start gap-2 p-3 rounded-lg bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-300"
            >
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span>{submitError}</span>
            </p>
          )}
        </div>

        {/* Footer */}
        <footer className="flex items-center justify-between gap-3 px-5 py-4 border-t border-slate-200 dark:border-gray-800">
          <p className="text-[11px] text-slate-400 dark:text-gray-500">
            {isQuotaExhausted ? MODAL.quotaExhaustedMessage : MODAL.serverAllocatesNumber}
          </p>
          <div className="flex items-center gap-2">
            <button onClick={handleClose} disabled={isSaving} className="btn btn-secondary btn-sm font-bold">
              {MODAL.cancelAction}
            </button>
            {isQuotaExhausted ? (
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setForm((f) => ({ ...f, sourcingMode: 'mode_0' }))}
                  className="btn btn-sm bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5 shadow-xs cursor-pointer"
                >
                  <Zap size={13} className="fill-current" />
                  <span>{MODAL.useV0Action}</span>
                </button>
                <a
                  href="/buyer/subscription-center"
                  onClick={(e) => {
                    e.preventDefault();
                    setUpgradeModalTargetMode(form.sourcingMode === null || form.sourcingMode === 'mode_0' ? 'mode_1' : form.sourcingMode);
                    setIsUpgradeModalOpen(true);
                  }}
                  className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
                >
                  <Sparkles size={14} />
                  <span>Please Upgrade Your Plan</span>
                </a>
              </div>
            ) : (
              <button
                onClick={handleSubmit}
                disabled={isSaving}
                className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5 disabled:opacity-60"
              >
                {isSaving ? <Loader2 size={14} className="animate-spin" /> : <Send size={14} />}
                {isSaving ? MODAL.savingAction : MODAL.saveAction}
              </button>
            )}
          </div>
        </footer>
          </>
        )}
      </div>

      <RfqUpgradePlanModal
        isOpen={isUpgradeModalOpen}
        onClose={() => setIsUpgradeModalOpen(false)}
        targetMode={upgradeModalTargetMode}
        remainingCredits={reportedBalance ?? undefined}
        onSwitchToMode0={() => {
          patchForm('sourcingMode', 'mode_0');
          setIsUpgradeModalOpen(false);
        }}
      />
    </div>
  );
}
