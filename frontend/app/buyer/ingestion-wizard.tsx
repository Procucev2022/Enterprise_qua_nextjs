'use client';

import React, { useState, useRef, useMemo, useCallback, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import { authClient } from '@/lib/authClient';
import { useApp } from '@/lib/store';
import {
  SOURCING_MODES,
  RFQ_MODES,
  RFQ_MODE_LABELS,
  CURRENCY,
  CUSTOM_CURRENCY_OPTION,
  DEFAULT_CURRENCY,
  formatCurrency,
  getCurrencySymbol,
  normalizeCurrencyCode,
  normalizeCurrencyName,
  isPresetCurrencyCode,
  formatFileSize,
  RFQ_DOCUMENT_LIMITS,
  VENDOR_ASSIGNMENT_LIMITS,
  MODE3_DISPATCH_POLICY,
  MODE3_MIN_EVAL_SCORE,
  entitledSourcingModes,
  getSourcingModeAccessStatus,
  formatSourcingModeAccessNote,
  resolveActivePaidBuyerPlan,
  isBuyerTrialActive,
  isVendorActive,
  createBackdropClickHandler,
  canViewUnmaskedVendorContacts,
  SEARCH_DEBOUNCE_MS,
} from '@/lib/constants';
import { FEATURE_FLAGS } from '@/lib/featureFlags';
import { getVendorEvaluationScore } from './ManualRFQModal';
import { UI_STRINGS, formatString, extractionReasonMessage } from '@/lib/uiStrings';
import {
  createRFQ,
  extractLineItemsFromDocument,
  classifyLineItems,
  uploadRFQAttachment,
  fetchAllVendors,
  requestVendorCategoryUpdateEmail,
  rfqAttachmentUrl,
} from '@/lib/rfqClient';
import { withVendorFetchSignal } from '@/lib/vendorFetchSignal';
import { useDebouncedValue } from '@/lib/useDebouncedValue';
import { buildExtractionRequest } from '@/lib/documentExtraction';
import ExpandableCellInput from '@/app/components/ExpandableCellInput';
import PincodeNotice from '@/app/components/PincodeNotice';
import {
  addManualRFQLineItem,
  createEmptyManualRFQForm,
  removeManualRFQLineItem,
  toRFQCreatePayload,
  syncHeaderCategory,
  fromExtractedEntity,
  updateManualRFQLineItem,
  validateManualRFQForm,
  getAllowedUnitsForCategory,
  resolveClientVendorLimitPerCategory,
  resolveMode3AutoPoolLimit,
} from '@/lib/manualRfqModel';
import { PINCODE_PATTERN, isDummyPincode, validatePincode, PostOfficeDetail, resolveLocationFromPostalResult } from '@/lib/validationSchemas';
import { getMajorCategories, getMinorCategories, dominantMajorCategory, hasMajorCategory, hasMinorCategory, isPlaceholderMajor, needsAutoCategorize } from '@/lib/categoryTaxonomy';
import { isBuyerUploaded, isProcucevVendor } from './vendor-summary';
import {
  extractRfqCategoryFilters,
  extractRfqCategorySignals,
  checkVendorRfqCategoryMatch,
  compareMode3TierItems,
  computeMode3LocationTier,
  isVendorSubscribedForMode3,
  matchVendorAgainstSignals,
  selectTopProcucevVendorsForMode3,
  selectVendorsForCategories,
  type RankedProcucevVendor,
} from '@/lib/vendorMatching';
import RfqUpgradePlanModal from './RfqUpgradePlanModal';
import RequiredMarker from '@/app/components/RequiredMarker';
import CurrencySelectorFields from '@/app/components/CurrencySelectorFields';
import CategorySearchInput from '@/app/components/CategorySearchInput';
import type {
  ManualRFQForm,
  ManualRFQLineItem,
  RFQAttachment,
  RFQExtractionResult,
  RFQVendorCandidate,
  RFQSource,
  SourcingMode,
  VendorEntry,
  VendorPageMeta,
} from '@/lib/types';
import {
  UploadCloud,
  FileSpreadsheet,
  CheckCircle2,
  Sparkles,
  ArrowRight,
  Trash2,
  Plus,
  FileText,
  AlertCircle,
  Paperclip,
  Loader2,
  Mail,
  FileCheck,
  RotateCcw,
  Building2,
  Phone,
  Star,
  Users,
  ShieldCheck,
  Tag,
  Info,
  Check,
  X,
  CheckSquare,
  Square,
  Search,
  ExternalLink,
  Zap,
  Clock,
} from 'lucide-react';

export let ENABLE_MODE_3 = FEATURE_FLAGS.ENABLE_MODE_3;
export const setEnableMode3 = (val: boolean) => {
  ENABLE_MODE_3 = val;
};

const EXTRACTION = UI_STRINGS.rfqExtraction;
const MODAL = UI_STRINGS.manualRfqModal;

// A synthetic major-category value, never sent to the server as a real
// category (sanitized back to '' before submission) — opts a line item out
// of category-narrowed supplier matching so the marketplace-suppliers panel
// shows the whole real directory instead. Distinct from the "" placeholder
// value so the Minor Category select and validation still treat it as "a
// category was chosen", not "nothing chosen yet".
const ALL_CATEGORIES_OPTION = 'All Categories';
const ALL_VENDORS_PAGE_SIZE = 100;
const ALL_VENDORS_SEARCH_DEBOUNCE_MS = 350;

const SOURCING_VERSION_LABELS: Record<string, string> = {
  mode_0: UI_STRINGS.sourcingModeVersions.mode_0,
  mode_1: UI_STRINGS.sourcingModeVersions.mode_1,
  mode_2: UI_STRINGS.sourcingModeVersions.mode_2,
  mode_3: UI_STRINGS.sourcingModeVersions.mode_3,
};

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

/** Placeholder for a line item's category field: not needed for All Categories, and waits for a division otherwise. */
function categoryFieldPlaceholder(major: string): string {
  if (major === ALL_CATEGORIES_OPTION) return UI_STRINGS.categorySearch.notRequired;
  if (!major) return MODAL.selectPlaceholder;
  return UI_STRINGS.categorySearch.searchPlaceholder;
}

/**
 * Resolves the dynamically retrieved Procucev vendor count from the backend response.
 * For Version 0, Version 2, and Version 3, it displays the actual number of Procucev
 * network vendors associated with that RFQ version based on the backend response.
 */
type ConfirmationVendor = string | {
  id?: string;
  name?: string;
  source?: string | null;
  addedByBuyerCompany?: boolean | string | null;
  vendorCategory?: string;
  [key: string]: any;
};

interface ConfirmationRFQ {
  sourcingMode?: string;
  procucevVendorCount?: number;
  assignedVendors?: ConfirmationVendor[];
  category?: string | null;
  extractedEntities?: Array<{ category?: string | null; majorCategory?: string | null; minorCategory?: string | null }>;
}

/**
 * Whether an RFQ carries any category signal at all (header category or a line
 * item's category/major/minor). With none, a Procucev network match is
 * undefined — the backend's category-less query matches the entire directory,
 * so its procucevVendorCount is meaningless and must not be shown.
 */
function rfqHasCategorySignal(rfq: ConfirmationRFQ): boolean {
  if (rfq.category && String(rfq.category).trim()) return true;
  for (const item of Array.isArray(rfq.extractedEntities) ? rfq.extractedEntities : []) {
    if (
      (item.category && String(item.category).trim()) ||
      (item.majorCategory && String(item.majorCategory).trim()) ||
      (item.minorCategory && String(item.minorCategory).trim())
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Classify one assigned-vendor entry as a Procucev network vendor, honouring an
 * explicit `vendorCategory` tag first (what the wizard now stamps) and falling
 * back to the source-based `isProcucevVendor` heuristic for untagged entries.
 */
function isProcucevAssignedVendor(vendor: ConfirmationVendor): boolean {
  const v = typeof vendor === 'string' ? { id: vendor } : vendor;
  if ((v as { vendorCategory?: string }).vendorCategory === 'Procucev Network') return true;
  if ((v as { vendorCategory?: string }).vendorCategory === 'Client List') return false;
  return isProcucevVendor(v);
}

export function resolveConfirmationVendorCount(rfq: ConfirmationRFQ | null | undefined): number {
  if (!rfq) return 0;
  const mode = rfq.sourcingMode;
  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
  const isV1 = mode === 'mode_1' || mode === 'v1' || mode === 'version_1';
  const isV2 = mode === 'mode_2' || mode === 'v2' || mode === 'version_2';
  const isV3 = mode === 'mode_3' || mode === 'v3' || mode === 'version_3';

  // With no category selected, a Procucev network match is undefined: the
  // backend's procucevVendorCount is a category-less whole-directory tally
  // (e.g. 20030) and must never be shown. Report the vendors actually invited
  // (assignedVendors) instead — zero when none were.
  const hasCategory = rfqHasCategorySignal(rfq);
  if ((isV0 || isV2 || isV3) && !hasCategory) {
    return Array.isArray(rfq.assignedVendors)
      ? rfq.assignedVendors.filter((vendor) => isProcucevAssignedVendor(vendor)).length
      : 0;
  }

  // V0 reports the vendors ACTUALLY invited to this RFQ, taken from its own
  // assignedVendors — not the backend's procucevVendorCount, which is a
  // directory-wide category-match tally (it can read in the tens of thousands)
  // and does not represent who was invited. Only when no assignment list is
  // present do we fall back to the server figure.
  if (isV0 && Array.isArray(rfq.assignedVendors) && rfq.assignedVendors.length > 0) {
    return rfq.assignedVendors.filter((vendor) => isProcucevAssignedVendor(vendor)).length;
  }

  // V2/V3 (and V0 without an assignment list): use the backend's dynamic count.
  if (
    (isV0 || isV2 || isV3) &&
    typeof rfq.procucevVendorCount === 'number' &&
    Number.isFinite(rfq.procucevVendorCount)
  ) {
    return Math.max(0, rfq.procucevVendorCount);
  }

  // Fallback: derive from assignedVendors when the backend field is absent:
  if (Array.isArray(rfq.assignedVendors)) {
    if (isV0 || isV2 || isV3) {
      // V0, V2, V3: only Procucev network vendors are counted.
      return rfq.assignedVendors.filter((vendor) => isProcucevAssignedVendor(vendor)).length;
    }
    if (isV1) {
      // V1: all assigned vendors from the private roster.
      return rfq.assignedVendors.length;
    }
  }

  return 0;
}

/**
 * The buyer's own (private roster) invited vendor count for the confirmation
 * modal's "Mode & Vendors" box.
 *
 * For V2/V3 this is the complement of the Procucev network count — the private
 * suppliers the buyer approved — so the modal shows a meaningful breakdown
 * (private roster vs Procucev network) instead of repeating the Procucev
 * number in both boxes. For V0/V1 it falls back to the single relevant total.
 */
export function resolveOwnVendorCount(rfq: ConfirmationRFQ | null | undefined): number {
  if (!rfq) return 0;
  const mode = rfq.sourcingMode;
  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
  const isV1 = mode === 'mode_1' || mode === 'v1' || mode === 'version_1';
  const isV2 = mode === 'mode_2' || mode === 'v2' || mode === 'version_2';
  const isV3 = mode === 'mode_3' || mode === 'v3' || mode === 'version_3';

  if (Array.isArray(rfq.assignedVendors)) {
    const privateCount = rfq.assignedVendors.filter(
      (vendor) => !isProcucevAssignedVendor(vendor)
    ).length;
    if (isV2 || isV3) return privateCount;
    if (isV1) return rfq.assignedVendors.length;
  }

  // V0 has no private roster concept; fall back to the single total.
  if (isV0) return resolveConfirmationVendorCount(rfq);
  return 0;
}

/**
 * Every alias the backend may send for V2 (Hybrid) and V3 (Autonomous) — the
 * only two versions that expand an RFQ into the Procucev network. Single source
 * of truth for both the exported helper and the inline modal check.
 */
export const V2_V3_SOURCING_MODES: readonly string[] = [
  RFQ_MODES.MODE_2,
  'v2',
  'version_2',
  RFQ_MODES.MODE_3,
  'v3',
  'version_3',
];

/**
 * Whether a sourcing mode is V2 (Hybrid) or V3 (Autonomous) — the only versions
 * for which a dedicated "Procucev Vendors" count is meaningful.
 */
export function isV2OrV3SourcingMode(mode: string | null | undefined): boolean {
  return V2_V3_SOURCING_MODES.includes(String(mode || ''));
}

/**
 * Whether a vendor card in the Mode 1 / Mode 2 roster panel can be toggled by the buyer.
 * Category-matched vendors are always selectable; Category Mismatch vendors are selectable
 * strictly when they belong to the buyer's own internal roster (buyer-uploaded).
 */
export function isRosterVendorSelectable(vendor: VendorEntry, isCategoryMismatch: boolean): boolean {
  return !isCategoryMismatch || isBuyerUploaded(vendor);
}

/**
 * Resolves whether a Mode 1 / Mode 2 roster vendor card is currently selected.
 * Non-internal Category Mismatch vendors can never be selected.
 */
export function isRosterVendorSelected(params: {
  vendor: VendorEntry;
  isCategoryMismatch: boolean;
  hasExplicitSelection: boolean;
  selectedVendorIds: string[];
  defaultSelectedIds: string[];
}): boolean {
  const { vendor, isCategoryMismatch, hasExplicitSelection, selectedVendorIds, defaultSelectedIds } = params;
  if (!isRosterVendorSelectable(vendor, isCategoryMismatch) || !vendor.id) return false;
  const activeIds = hasExplicitSelection ? selectedVendorIds : defaultSelectedIds;
  return activeIds.includes(vendor.id);
}

/**
 * Resolves the card container and selection checkbox Tailwind classes for a Mode 1 / Mode 2
 * roster vendor card so internal Category Mismatch vendors reuse the exact Matched card
 * checkbox and selected state styling while non-internal mismatches stay visually disabled.
 */
export function getRosterVendorCardClasses(params: {
  isSelected: boolean;
  isCategoryMismatch: boolean;
  isSelectable: boolean;
  accent: 'blue' | 'emerald' | 'indigo';
}): { cardClass: string; checkboxClass: string } {
  const { isSelected, isCategoryMismatch, isSelectable, accent } = params;
  const cursorClass = isSelectable ? 'cursor-pointer' : 'cursor-not-allowed';

  if (!isSelectable) {
    return {
      cardClass: `${cursorClass} border-amber-300 dark:border-amber-700/80 bg-amber-50/40 dark:bg-amber-950/20 shadow-2xs`,
      checkboxClass: 'bg-amber-500 border-amber-500 text-white opacity-80',
    };
  }

  if (isSelected) {
    const selectedStyles = accent === 'blue'
      ? {
          card: 'border-blue-500 bg-blue-50/30 dark:bg-blue-950/20 dark:border-blue-600 shadow-xs',
          checkbox: 'bg-blue-600 border-blue-600 text-white',
        }
      : accent === 'indigo'
        ? {
            card: 'border-indigo-500 bg-indigo-50/30 dark:bg-indigo-950/20 dark:border-indigo-600 shadow-xs',
            checkbox: 'bg-indigo-600 border-indigo-600 text-white',
          }
        : {
            card: 'border-emerald-500 bg-emerald-50/30 dark:bg-emerald-950/20 dark:border-emerald-600 shadow-xs',
            checkbox: 'bg-emerald-600 border-emerald-600 text-white',
          };
    return {
      cardClass: `${cursorClass} ${selectedStyles.card}`,
      checkboxClass: selectedStyles.checkbox,
    };
  }

  return {
    cardClass: isCategoryMismatch
      ? `${cursorClass} border-amber-300 dark:border-amber-700/80 bg-amber-50/40 dark:bg-amber-950/20 shadow-2xs`
      : `${cursorClass} border-slate-200/80 dark:border-gray-800 bg-white dark:bg-gray-900 opacity-60`,
    checkboxClass: 'border-slate-300 dark:border-gray-600 bg-white dark:bg-gray-800',
  };
}

/**
 * Selection checkbox indicator shared across Mode 1 and Mode 2 vendor cards.
 * Disabled (non-internal mismatch) cards show a non-interactive warning icon.
 */
export function RosterVendorCheckbox({
  isSelectable,
  isSelected,
  checkboxClass,
}: {
  isSelectable: boolean;
  isSelected: boolean;
  checkboxClass: string;
}) {
  return (
    <span className={`flex h-5 w-5 shrink-0 items-center justify-center rounded border ${checkboxClass}`}>
      {!isSelectable ? (
        <AlertCircle size={12} strokeWidth={2.5} />
      ) : isSelected ? (
        <Check size={12} strokeWidth={3} />
      ) : null}
    </span>
  );
}

interface IngestionWizardProps {
  onComplete: () => void;
  onCancel?: () => void;
  forceSubscription?: 'free_trial' | 'version_1' | 'version_2' | 'version_3' | 'none';
  forceRemainingFreeRFQs?: number;
}

function FieldError({ message }: { message?: string }) {
  if (!message) return null;
  return <p className="text-[10px] text-rose-600 dark:text-rose-400 mt-1 font-medium">{message}</p>;
}

export default function IngestionWizard({
  onComplete,
  forceSubscription,
  forceRemainingFreeRFQs,
}: IngestionWizardProps) {
  const {
    addNewRFQ,
    adoptCreatedRFQ,
    setCurrentMode,
    showToast,
    activeSubscription: storeSubscription,
    buyerVendors,
    addBuyerVendor,
    categoryTaxonomy,
    remainingFreeRFQs: storeRemaining,
    activeBuyerAccount,
    currentRole,
    currentUserSession,
    vendorEvaluations: storeVendorEvaluations,
    ensureVendorEvaluations,
  } = useApp();
  const vendorEvaluations = useMemo(
    () => (Array.isArray(storeVendorEvaluations) ? storeVendorEvaluations : []),
    [storeVendorEvaluations]
  );
  const canViewVendorContacts = canViewUnmaskedVendorContacts(currentUserSession, currentRole);

  // All buyer vendors come exclusively from backend API state (never localStorage).
  const reconciledBuyerVendors = useMemo<VendorEntry[]>(
    () => buyerVendors || [],
    [buyerVendors]
  );

  // Exclude inactive/disabled vendors from all future RFQ creation and invitation flows
  const activeReconciledVendors = useMemo<VendorEntry[]>(
    () => reconciledBuyerVendors.filter((v) => isVendorActive(v)),
    [reconciledBuyerVendors]
  );

  const effectivePlan = forceSubscription ?? activeBuyerAccount?.subscriptionPlan ?? storeSubscription ?? 'free_trial';
  const effectiveRemaining =
    forceRemainingFreeRFQs !== undefined
      ? forceRemainingFreeRFQs
      : (activeBuyerAccount?.remainingFreeRFQs ?? storeRemaining ?? 5);
  const hasUnlimitedAccess = Boolean(activeBuyerAccount?.unlimitedRfqAccess || activeBuyerAccount?.unlimitedAccess);

  let entitledModes: ReturnType<typeof entitledSourcingModes> = entitledSourcingModes(null);
  try {
    entitledModes = hasUnlimitedAccess
      ? entitledSourcingModes(effectivePlan, effectiveRemaining, true, activeBuyerAccount)
      : entitledSourcingModes(effectivePlan, effectiveRemaining, false, activeBuyerAccount);
  } catch {
    entitledModes = ['mode_0', 'mode_1'];
  }

  const [isUpgradeModalOpen, setIsUpgradeModalOpen] = useState(false);
  const [upgradeModalTargetMode, setUpgradeModalTargetMode] = useState<SourcingMode | string>('mode_1');

  // No sourcing mode is preselected. The buyer chooses one before the RFQ can be dispatched.
  const [form, setForm] = useState<ManualRFQForm>(createEmptyManualRFQForm);
  // The RFQ-level category is not shown in the wizard; keep it in step with the
  // rows so vendor matching and the submitted RFQ never use a stale one.
  useEffect(() => {
    setForm((prev) => syncHeaderCategory(prev));
  }, [form.lineItems]);
  const isTrialActiveForMode = isBuyerTrialActive(activeBuyerAccount, form.sourcingMode);
  const activePaidPlan = resolveActivePaidBuyerPlan(activeBuyerAccount, effectivePlan);
  const isPaidPlan = Boolean(activePaidPlan) || isTrialActiveForMode || hasUnlimitedAccess;
  const isQuotaExhausted = !isPaidPlan && effectiveRemaining <= 0 && form.sourcingMode !== 'mode_0';

  // Delivery location and pincode must come from the uploaded document, via
  // "Extract Line Items with AI" — not be silently pre-filled from the buyer
  // profile the moment the page loads, before any document is even uploaded.
  // The buyer profile is only consulted as a fallback inside
  // handleExtractFromFiles, for whichever of these fields the document
  // itself doesn't state. See the deliveryLocation/deliveryPincode fallback
  // chain there.
  const [mode1VendorSearch, setMode1VendorSearch] = useState('');
  const [isAddVendorModalOpen, setIsAddVendorModalOpen] = useState(false);
  const [vendorFormName, setVendorFormName] = useState('');
  const [vendorFormContactPerson, setVendorFormContactPerson] = useState('');
  const [vendorFormPhone, setVendorFormPhone] = useState('');
  const [vendorFormEmail, setVendorFormEmail] = useState('');
  const [vendorFormMajorCategory, setVendorFormMajorCategory] = useState('');
  const [vendorFormMinorCategories, setVendorFormMinorCategories] = useState<string[]>([]);
  const [vendorFormCity, setVendorFormCity] = useState('');
  const [vendorFormState, setVendorFormState] = useState('');
  const [vendorFormPincode, setVendorFormPincode] = useState('');
  const [vendorFormPincodeError, setVendorFormPincodeError] = useState<string | null>(null);
  const [vendorFormPincodeValidating, setVendorFormPincodeValidating] = useState(false);
  const [vendorFormPincodePostOffices, setVendorFormPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  const [vendorFormPincodeNotice, setVendorFormPincodeNotice] = useState<string | null>(null);
  const vendorFormPincodeDebounceRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    const raw = vendorFormPincode.trim();
    if (vendorFormPincodeDebounceRef.current) clearTimeout(vendorFormPincodeDebounceRef.current);
    setVendorFormPincodeNotice(null);
    if (!raw) {
      setVendorFormPincodeError(null);
      setVendorFormPincodeValidating(false);
      setVendorFormPincodePostOffices([]);
      return;
    }
    if (isDummyPincode(raw)) {
      setVendorFormPincodeError('Invalid or dummy PIN code');
      setVendorFormPincodeValidating(false);
      setVendorFormPincodePostOffices([]);
      return;
    }
    if (raw.length >= 3 && !PINCODE_PATTERN.test(raw)) {
      setVendorFormPincodeError('Invalid PIN code format');
      setVendorFormPincodeValidating(false);
      setVendorFormPincodePostOffices([]);
      return;
    }
    if (/^\d{6}$/.test(raw)) {
      setVendorFormPincodeValidating(true);
      vendorFormPincodeDebounceRef.current = setTimeout(async () => {
        try {
          const res = await validatePincode(raw);
          if (res.unverified) {
            // Not checked by the postal service: a notice, so adding the vendor is not blocked.
            setVendorFormPincodeError(null);
            setVendorFormPincodePostOffices([]);
            setVendorFormPincodeNotice(res.message || UI_STRINGS.pincodeVerification.unverified);
          } else if (!res.isValid) {
            setVendorFormPincodeError(res.message || 'Invalid PIN code');
            setVendorFormPincodePostOffices([]);
          } else {
            setVendorFormPincodeError(null);
            setVendorFormPincodePostOffices(res.postOffices || []);
          }
        } catch {
          setVendorFormPincodeError(null);
        } finally {
          setVendorFormPincodeValidating(false);
        }
      }, 350);
    } else {
      setVendorFormPincodeError(null);
      setVendorFormPincodeValidating(false);
      setVendorFormPincodePostOffices([]);
    }
  }, [vendorFormPincode]);
  const [vendorFormGstin, setVendorFormGstin] = useState('');
  const [isSubmittingVendor, setIsSubmittingVendor] = useState(false);
  const [sendingCategoryEmailVendors, setSendingCategoryEmailVendors] = useState<string[]>([]);
  const [completedCategoryEmailVendors, setCompletedCategoryEmailVendors] = useState<string[]>([]);
  const categoryUpdateIdempotencyKeys = useRef<Record<string, string>>({});
  const [vendorCategoryFilterTab, setVendorCategoryFilterTab] = useState<'all' | 'matched' | 'mismatched'>('matched');
  const [mode2VendorSearch, setMode2VendorSearch] = useState('');
  const [mode2VendorCategoryFilterTab, setMode2VendorCategoryFilterTab] = useState<'all' | 'matched' | 'mismatched'>('matched');
  const [mode3VendorSearch, setMode3VendorSearch] = useState('');
  const [mode3VendorCategoryFilterTab, setMode3VendorCategoryFilterTab] = useState<'all' | 'matched' | 'mismatched'>('matched');

  const handleSendCategoryUpdateEmail = async (vendor: any, rfqCategorySignals: string[]) => {
    const vendorKey = vendor?.id || vendor?.email;
    if (!vendorKey) return;
    setSendingCategoryEmailVendors((prev) => [...prev, vendorKey]);
    try {
      const res = await requestVendorCategoryUpdateEmail({
        vendorId: vendor.id,
        vendorEmail: vendor.email,
        vendorName: vendor.name || vendor.contactPerson,
        rfqCategory: rfqCategorySignals.join(', ') || form.lineItems?.[0]?.majorCategory || 'Requested Category',
        rfqTitle: form.title || 'Procurement Requisition',
        idempotencyKey: categoryUpdateIdempotencyKeys.current[vendorKey],
      });
      if (res.success) {
        delete categoryUpdateIdempotencyKeys.current[vendorKey];
        setCompletedCategoryEmailVendors((prev) => [...prev, vendorKey]);
        const isQueued = res.deliveryStatus === 'queued';
        showToast(
          isQueued ? UI_STRINGS.vendorCategoryUpdate.queuedTitle : UI_STRINGS.vendorCategoryUpdate.sentTitle,
          formatString(
            isQueued ? UI_STRINGS.vendorCategoryUpdate.queuedMessage : UI_STRINGS.vendorCategoryUpdate.sentMessage,
            { vendorName: vendor.name || vendor.contactPerson || 'Vendor', vendorEmail: vendor.email || '' }
          ),
          'success'
        );
      } else {
        if (res.idempotencyKey) categoryUpdateIdempotencyKeys.current[vendorKey] = res.idempotencyKey;
        showToast(UI_STRINGS.vendorCategoryUpdate.failureTitle, res.error || UI_STRINGS.vendorCategoryUpdate.failureMessage, 'warning');
      }
    } catch (err: any) {
      showToast(
        UI_STRINGS.vendorCategoryUpdate.unexpectedFailureTitle,
        err?.message || UI_STRINGS.vendorCategoryUpdate.unexpectedFailureMessage,
        'warning'
      );
    } finally {
      setSendingCategoryEmailVendors((prev) => prev.filter((id) => id !== vendorKey));
    }
  };

  const resetAddVendorForm = () => {
    setVendorFormName('');
    setVendorFormContactPerson('');
    setVendorFormPhone('');
    setVendorFormEmail('');
    setVendorFormMajorCategory(taxonomyMajors()[0] || 'IT');
    setVendorFormMinorCategories([]);
    setVendorFormCity('');
    setVendorFormState('');
    setVendorFormPincode('');
    setVendorFormGstin('');
  };

  const handleAddVendorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (
      !vendorFormName.trim() ||
      !vendorFormContactPerson.trim() ||
      !vendorFormPhone.trim() ||
      !vendorFormEmail.trim() ||
      !vendorFormMajorCategory ||
      !vendorFormCity.trim() ||
      !vendorFormState.trim() ||
      !vendorFormPincode.trim() ||
      !vendorFormGstin.trim()
    ) {
      showToast('Missing Details', 'Please fill in all mandatory fields including City, State, Pincode, and GSTIN.', 'warning');
      return;
    }

    if (!/^[1-9][0-9]{5}$/.test(vendorFormPincode.trim())) {
      showToast('Invalid Pincode', 'Please enter a valid 6-digit PIN code.', 'warning');
      return;
    }
    if (vendorFormPincodeError) {
      showToast('Invalid Pincode', vendorFormPincodeError, 'warning');
      return;
    }

    setIsSubmittingVendor(true);
    try {
      await addBuyerVendor({
        name: vendorFormName.trim(),
        contactPerson: vendorFormContactPerson.trim(),
        phone: vendorFormPhone.trim(),
        email: vendorFormEmail.trim().toLowerCase(),
        majorCategory: vendorFormMajorCategory,
        minorCategories: vendorFormMinorCategories,
        city: vendorFormCity.trim(),
        state: vendorFormState.trim(),
        pincode: vendorFormPincode.trim(),
        gst: vendorFormGstin.trim().toUpperCase(),
        location: `${vendorFormCity.trim()}, ${vendorFormState.trim()}`,
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        rating: 4.5,
        score: 90,
        source: 'buyer_uploaded',
        addedByBuyerCompany: activeBuyerAccount?.organizationName || 'My Organization',
        annualTurnover: '₹1 Cr - ₹10 Cr',
      });
      showToast('Vendor Added', `${vendorFormName.trim()} was successfully added to your approved vendor roster.`, 'success');
      setIsAddVendorModalOpen(false);
      resetAddVendorForm();
    } catch (err: any) {
      showToast('Failed to Add Vendor', err?.message || 'Could not save vendor.', 'warning');
    } finally {
      setIsSubmittingVendor(false);
    }
  };

  let router: any = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  const [selectedVendorIds, setSelectedVendorIds] = useState<string[]>([]);
  const [hasExplicitVendorSelection, setHasExplicitVendorSelection] = useState(false);

  const toggleRosterVendorSelection = (
    vendor: VendorEntry,
    isCategoryMismatch: boolean,
    defaultSelectedIds: string[]
  ) => {
    if (!isRosterVendorSelectable(vendor, isCategoryMismatch) || !vendor.id) return;
    const targetId = vendor.id;
    setSelectedVendorIds((prev) => {
      const base = !hasExplicitVendorSelection && prev.length === 0 ? defaultSelectedIds : prev;
      return base.includes(targetId)
        ? base.filter((id) => id !== targetId)
        : [...base, targetId];
    });
    setHasExplicitVendorSelection(true);
  };

  const renderRosterSelectionSummary = (
    allMyVendors: VendorEntry[],
    matchingVendors: VendorEntry[],
    accentClass: string
  ) => {
    const activeIds = new Set(allMyVendors.map((v) => v.id).filter(Boolean));
    const effectiveSelectedIds = selectedVendorIds.filter((id) => activeIds.has(id));
    if (hasExplicitVendorSelection || effectiveSelectedIds.length > 0) {
      const matchedIds = new Set(matchingVendors.map((v) => v.id).filter(Boolean));
      const hasMismatchSelected = effectiveSelectedIds.some((id) => !matchedIds.has(id));
      const summaryText = hasMismatchSelected || matchingVendors.length === 0
        ? formatString(MODAL.vendorsSelectedSummary, {
            selected: effectiveSelectedIds.length,
            total: allMyVendors.length,
          })
        : formatString(MODAL.matchedVendorsSelectedSummary, {
            selected: effectiveSelectedIds.length,
            total: matchingVendors.length,
          });
      return <span className={`font-semibold ${accentClass}`}>{summaryText}</span>;
    }
    return <span>{formatString(MODAL.allMatchedVendorsDispatchNotice, { count: matchingVendors.length })}</span>;
  };
  // V3 (Autonomous) only — raw fetched Procucev candidate pool (up to 50), ranked
  // reactively via useMemo so evaluation scores loaded asynchronously never go stale.
  const [procucevV3Candidates, setProcucevV3Candidates] = useState<VendorEntry[]>([]);
  const [procucevV3VisibleCount, setProcucevV3VisibleCount] = useState<number>(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
  const [procucevV3Loading, setProcucevV3Loading] = useState(false);
  const [procucevV3Error, setProcucevV3Error] = useState<string | null>(null);
  const [selectedProcucevV3Ids, setSelectedProcucevV3Ids] = useState<string[]>([]);
  const [confirmationRfq, setConfirmationRfq] = useState<any | null>(null);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [isDispatching, setIsDispatching] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  // "All Categories" opts a line item out of category-narrowed matching — the
  // marketplace-suppliers panel then browses the whole real vendor directory
  // instead (search + pagination, same server-backed pattern as the Invite
  // Vendors "All Vendors" tab), rather than the always-0-at-scale client match
  // that would otherwise run against the capped bootstrap vendor list.
  const isAllCategories = form.lineItems.some((item) => item.majorCategory === ALL_CATEGORIES_OPTION);
  // The specific category to browse via the same real, paginated,
  // server-backed search — not just the "All Categories" case. Client-side
  // matching against the capped 500-vendor bootstrap snapshot silently
  // undercounts (or misses entirely) at real scale: a bulk import alone put
  // 4000+ vendors in a single category, none of which are guaranteed to be
  // among the 500 vendors that happened to load into that snapshot.
  const selectedMajorCategory = isAllCategories
    ? ''
    : form.lineItems.find((item) => item.majorCategory && item.majorCategory !== ALL_CATEGORIES_OPTION)?.majorCategory || '';
  const [allVendorsSearch, setAllVendorsSearch] = useState('');
  const [debouncedAllVendorsSearch, setDebouncedAllVendorsSearch] = useState('');
  const [allVendorsList, setAllVendorsList] = useState<RFQVendorCandidate[]>([]);
  const [allVendorsPagination, setAllVendorsPagination] = useState<VendorPageMeta | null>(null);
  const [allVendorsLoading, setAllVendorsLoading] = useState(false);
  const [allVendorsLoadingMore, setAllVendorsLoadingMore] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => setDebouncedAllVendorsSearch(allVendorsSearch), ALL_VENDORS_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(t);
  }, [allVendorsSearch]);

  const lastAllVendorsKeyRef = useRef<string | null>(null);
  // Guards against a slower, earlier request resolving AFTER a newer,
  // re-searched one and overwriting it with stale results.
  const allVendorsFetchSeqRef = useRef(0);
  const allVendorsAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => allVendorsAbortRef.current?.abort(), []);
  useEffect(() => {
    if (!isAllCategories && !selectedMajorCategory) return;
    const key = `${selectedMajorCategory}::${debouncedAllVendorsSearch}`;
    if (lastAllVendorsKeyRef.current === key) return;
    lastAllVendorsKeyRef.current = key;
    allVendorsAbortRef.current?.abort();
    const controller = new AbortController();
    allVendorsAbortRef.current = controller;
    const seq = ++allVendorsFetchSeqRef.current;
    setAllVendorsLoading(true);
    void withVendorFetchSignal(controller.signal, () =>
      fetchAllVendors({
        page: 1,
        pageSize: ALL_VENDORS_PAGE_SIZE,
        search: debouncedAllVendorsSearch,
        category: selectedMajorCategory,
      })
    ).then((result) => {
      if (seq !== allVendorsFetchSeqRef.current) return;
      if (result.success) {
        setAllVendorsList(result.candidates.filter((v) => isVendorActive(v)));
        setAllVendorsPagination(result.pagination);
      }
      setAllVendorsLoading(false);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- allVendorsList is only read as a "has loaded yet" guard, not a re-fetch trigger
  }, [isAllCategories, selectedMajorCategory, debouncedAllVendorsSearch]);

  const loadMoreAllVendors = () => {
    if (!allVendorsPagination || allVendorsLoadingMore) return;
    const nextPage = allVendorsPagination.page + 1;
    if (nextPage > allVendorsPagination.totalPages) return;
    const seq = ++allVendorsFetchSeqRef.current;
    setAllVendorsLoadingMore(true);
    void fetchAllVendors({
      page: nextPage,
      pageSize: ALL_VENDORS_PAGE_SIZE,
      search: debouncedAllVendorsSearch,
      category: selectedMajorCategory,
    }).then((result) => {
      if (seq !== allVendorsFetchSeqRef.current) return;
      if (result.success) {
        setAllVendorsList((prev) => [...prev, ...result.candidates.filter((v) => isVendorActive(v))]);
        setAllVendorsPagination(result.pagination);
      }
      setAllVendorsLoadingMore(false);
    });
  };

  // ── V3 (Autonomous): top-10 Procucev network vendors by category + location ──
  // Fetches the Procucev network pool for the RFQ's primary category (server
  // paginated so it scales past the bootstrap snapshot), then ranks it 360°
  // (category relevance + delivery proximity + rating) and keeps the top 10.
  // Re-runs when the mode, category, or delivery location changes.
  const procucevV3FetchSeqRef = useRef(0);
  const shouldLoadProcucevRanked = ENABLE_MODE_3 && form.sourcingMode === 'mode_3';
  const normalizedDeliveryPincode = String(form.deliveryPincode || '').replace(/\D/g, '').slice(0, 6);
  const effectivePreferredPincode = normalizedDeliveryPincode.length >= 3 ? normalizedDeliveryPincode : '';
  const [debouncedPreferredPincode, setDebouncedPreferredPincode] = useState(effectivePreferredPincode);
  useEffect(() => {
    if (effectivePreferredPincode === debouncedPreferredPincode) return;
    if (effectivePreferredPincode.length === 6) {
      setDebouncedPreferredPincode(effectivePreferredPincode);
      return;
    }
    const timer = setTimeout(() => {
      setDebouncedPreferredPincode(effectivePreferredPincode);
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [effectivePreferredPincode, debouncedPreferredPincode]);
  const queryPreferredPincode =
    effectivePreferredPincode.length === 6 ? effectivePreferredPincode : debouncedPreferredPincode;
  const debouncedDeliveryLocation = useDebouncedValue(form.deliveryLocation);
  const lineItemCategoryKey = JSON.stringify(form.lineItems.map((it) => [it.majorCategory, it.minorCategory]));

  useEffect(() => {
    if (!shouldLoadProcucevRanked) {
      setProcucevV3Candidates([]);
      setSelectedProcucevV3Ids([]);
      setProcucevV3VisibleCount(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
      return;
    }
    if (vendorEvaluations.length === 0 && typeof ensureVendorEvaluations === 'function') {
      void ensureVendorEvaluations();
    }
    const controller = new AbortController();
    const { majors, minors } = extractRfqCategoryFilters(form);
    const mode3Buckets = form.lineItems
      .map((it) => ({
        division: String(it.majorCategory || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim(),
        category: String(it.minorCategory || '').replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim(),
      }))
      .filter((b) => b.category.length > 0 && b.category.toLowerCase() !== 'all');
    const seq = ++procucevV3FetchSeqRef.current;
    setProcucevV3Loading(true);
    setProcucevV3Error(null);
    setProcucevV3VisibleCount(VENDOR_ASSIGNMENT_LIMITS.MODE3_PAGE_SIZE);
    // Fetch the server-ranked Mode 3 Top-50 public candidate pool once;
    // the UI reveals 10 cards at a time via "Load 10 more".
    void withVendorFetchSignal(controller.signal, () =>
      fetchAllVendors({
        page: 1,
        pageSize: VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS,
        search: '',
        category: isAllCategories ? '' : selectedMajorCategory,
        publicOnly: true,
        mode3: true,
        ...(majors.length > 0 ? { majors } : {}),
        ...(minors.length > 0 ? { minors } : {}),
        ...(mode3Buckets.length > 0 ? { buckets: mode3Buckets } : {}),
        ...(queryPreferredPincode.length >= 3 ? { preferredPincode: queryPreferredPincode } : {}),
        ...(debouncedDeliveryLocation ? { preferredLocation: debouncedDeliveryLocation } : {}),
      })
    ).then((result) => {
      if (seq !== procucevV3FetchSeqRef.current) return;
      if (result.success) {
        const candidates = result.candidates.filter((v) => isVendorActive(v)) as unknown as VendorEntry[];
        setProcucevV3Candidates(candidates);
        setProcucevV3Error(null);
        setSelectedProcucevV3Ids((prev) => prev.filter((id) => candidates.some((v) => v.id === id)));
      } else {
        setProcucevV3Candidates([]);
        if (result.reason !== 'ABORTED') {
          setProcucevV3Error(result.error || 'Unable to load Procucev network vendors right now.');
        }
      }
      setProcucevV3Loading(false);
    });
    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- debounced location and pincode prevent per-keystroke 630k-row vendor scans while preserving proximity re-ranking
  }, [shouldLoadProcucevRanked, form.sourcingMode, form.majorCategory, form.minorCategory, selectedMajorCategory, isAllCategories, debouncedDeliveryLocation, queryPreferredPincode, lineItemCategoryKey]);

  const procucevV3Ranked = useMemo<RankedProcucevVendor[]>(() => {
    if (!shouldLoadProcucevRanked || procucevV3Candidates.length === 0) return [];
    const dest = { location: form.deliveryLocation, pincode: form.deliveryPincode };
    const hasServerRoundRobinOrder = procucevV3Candidates.some((v) => {
      const candidate = v as { matchedBucketCategory?: unknown; matchedCategoryBucket?: unknown } | null | undefined;
      return candidate?.matchedBucketCategory !== undefined || candidate?.matchedCategoryBucket !== undefined;
    });
    const baseItems: RankedProcucevVendor[] = hasServerRoundRobinOrder
      ? procucevV3Candidates.map((vendor) => {
          const vRaw = vendor as {
            matchedBucketCategory?: unknown;
            matchedCategoryBucket?: unknown;
            matchedRfqCategories?: unknown;
            matchType?: unknown;
            locationReason?: unknown;
            locationScore?: unknown;
          };
          const bucket =
            (typeof vRaw.matchedBucketCategory === 'string' && vRaw.matchedBucketCategory.trim()) ||
            (typeof vRaw.matchedCategoryBucket === 'string' ? vRaw.matchedCategoryBucket.trim() : '');
          const matchedCats = Array.isArray(vRaw.matchedRfqCategories)
            ? (vRaw.matchedRfqCategories as string[])
            : bucket
              ? [bucket]
              : [];
          const loc = computeMode3LocationTier(vendor, dest);
          return {
            vendor,
            overallScore: 100,
            categoryScore: vRaw.matchType === 'major_fallback' ? 80 : 100,
            locationScore: typeof vRaw.locationScore === 'number' ? vRaw.locationScore : loc.tier * 20,
            matchedCategories: matchedCats,
            locationReason:
              typeof vRaw.locationReason === 'string' && vRaw.locationReason
                ? vRaw.locationReason
                : loc.reason,
            hasMinorMatch: vRaw.matchType !== 'major_fallback',
            matchedMinorCategory: bucket || null,
          };
        })
      : selectTopProcucevVendorsForMode3(
          procucevV3Candidates,
          form,
          VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS
        );
    if (baseItems.length === 0) return [];
    const enriched = baseItems.map((matched): RankedProcucevVendor & { isSubscribed: boolean; evalScore: number | null; isActive: boolean; locationTier: number } => {
      const vendor = matched.vendor;
      const vRaw = vendor as {
        isSubscribed?: unknown;
        isActiveAccount?: unknown;
        isActive?: unknown;
        locationTier?: unknown;
        locationReason?: unknown;
        matchType?: unknown;
        matchedBucketCategory?: unknown;
        matchedCategoryBucket?: unknown;
        matchedRfqCategories?: unknown;
        matchedExactCount?: unknown;
      };
      const loc = computeMode3LocationTier(vendor, dest);
      const isSubscribed = vRaw.isSubscribed === true || isVendorSubscribedForMode3(vendor);
      const evalScore = getVendorEvaluationScore(vendor, vendorEvaluations);
      const isActive =
        typeof vRaw.isActiveAccount === 'boolean'
          ? vRaw.isActiveAccount
          : vRaw.isActive === true || String(vendor.status || '').trim().toUpperCase() === 'ACTIVE';
      const locationTier = typeof vRaw.locationTier === 'number' ? vRaw.locationTier : loc.tier;
      const locationReason = typeof vRaw.locationReason === 'string' && vRaw.locationReason ? vRaw.locationReason : loc.reason;
      const rawMatchType = vRaw.matchType;
      const matchType =
        rawMatchType === 'major_fallback'
          ? 'major'
          : (rawMatchType === 'exact' || rawMatchType === 'minor' || matched.hasMinorMatch ? 'minor' : 'major');
      const matchedCategories = Array.isArray(vRaw.matchedRfqCategories)
        ? (vRaw.matchedRfqCategories as string[])
        : matched.matchedCategories;
      const bucketLabel =
        (typeof vRaw.matchedBucketCategory === 'string' && vRaw.matchedBucketCategory.trim()) ||
        (typeof vRaw.matchedCategoryBucket === 'string' ? vRaw.matchedCategoryBucket.trim() : '');
      return {
        ...matched,
        matchedCategories,
        matchedMinorCategory: bucketLabel || matched.matchedMinorCategory,
        locationReason,
        hasMinorMatch: matchType === 'minor',
        isSubscribed,
        evalScore,
        isActive,
        locationTier,
        matchType,
      };
    });
    const deduped = new Map<string, (typeof enriched)[number]>();
    for (const item of enriched) {
      const key = String(item.vendor.id || item.vendor.email || item.vendor.name || '').trim().toLowerCase();
      if (!key || deduped.has(key)) continue;
      deduped.set(key, item);
    }
    const ordered = Array.from(deduped.values());
    if (!hasServerRoundRobinOrder) {
      ordered.sort((a, b) => compareMode3TierItems(a, b));
    }
    return ordered.slice(0, VENDOR_ASSIGNMENT_LIMITS.MODE3_MAX_VENDORS);
  }, [shouldLoadProcucevRanked, procucevV3Candidates, vendorEvaluations, form]);

  const visibleProcucevV3Candidates = procucevV3Ranked.slice(0, procucevV3VisibleCount);
  const visibleProcucevV3Ids = visibleProcucevV3Candidates.map((r) => r.vendor.id);
  const selectedProcucevV3IdSet = new Set(selectedProcucevV3Ids);
  const toggleProcucevV3 = (id: string) => {
    setSelectedProcucevV3Ids((prev) => (prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id]));
  };
  const procucevV3AllSelected =
    visibleProcucevV3Candidates.length > 0 &&
    visibleProcucevV3Candidates.every((r) => selectedProcucevV3IdSet.has(r.vendor.id));
  const toggleAllProcucevV3 = () => {
    const visibleIdSet = new Set(visibleProcucevV3Ids);
    setSelectedProcucevV3Ids((prev) =>
      procucevV3AllSelected
        ? prev.filter((id) => !visibleIdSet.has(id))
        : Array.from(new Set([...prev, ...visibleProcucevV3Ids]))
    );
  };

  /**
   * Shared private/approved vendor roster panel reused by Mode 2 and Mode 3.
   * Provides All / Matched / Category Mismatch tabs, search, Select All Matched,
   * individual checkboxes, and Send Email to Update Category actions.
   */
  function renderPrivateVendorRosterPanel(opts: {
    allMyVendors: VendorEntry[];
    matchingVendors: VendorEntry[];
    mismatchedVendors: VendorEntry[];
    rfqSignals: string[];
    rfqRawSignals: string[];
    rfqMinorOnly: boolean;
    searchValue: string;
    onSearchChange: (val: string) => void;
    filterTab: 'all' | 'matched' | 'mismatched';
    onFilterTabChange: (tab: 'all' | 'matched' | 'mismatched') => void;
    accent: 'emerald' | 'indigo';
    showEvaluationBadges?: boolean;
    testIdPrefix?: string;
  }) {
    const {
      allMyVendors,
      matchingVendors,
      mismatchedVendors,
      rfqSignals,
      rfqRawSignals,
      rfqMinorOnly,
      searchValue,
      onSearchChange,
      filterTab,
      onFilterTabChange,
      accent,
      showEvaluationBadges = false,
      testIdPrefix,
    } = opts;

    const isIndigo = accent === 'indigo';
    const dividerBorder = isIndigo ? 'border-indigo-100 dark:border-indigo-900/40' : 'border-emerald-100 dark:border-emerald-900/40';
    const activeTabText = isIndigo ? 'text-indigo-700 dark:text-indigo-300' : 'text-emerald-700 dark:text-emerald-300';
    const accentText = isIndigo ? 'text-indigo-600 dark:text-indigo-400' : 'text-emerald-600 dark:text-emerald-400';

    let pool = allMyVendors;
    if (filterTab === 'matched') {
      pool = matchingVendors;
    } else if (filterTab === 'mismatched') {
      pool = mismatchedVendors;
    }

    const normalizedSearch = searchValue.trim().toLowerCase();
    const filteredVendors = normalizedSearch
      ? pool.filter((v) =>
        v.name.toLowerCase().includes(normalizedSearch) ||
        v.email?.toLowerCase().includes(normalizedSearch) ||
        v.majorCategory?.toLowerCase().includes(normalizedSearch) ||
        (v.contactPerson || '').toLowerCase().includes(normalizedSearch)
      )
      : pool;

    const allIds = filteredVendors.map((v) => v.id).filter(Boolean);
    const allSelected = allIds.length > 0 && allIds.every((id) => selectedVendorIds.includes(id));
    const defaultSelectedIds = matchingVendors.map((v) => v.id).filter(Boolean);

    return (
      <div className="space-y-2.5" data-testid={testIdPrefix}>
        <div className={`flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b ${dividerBorder} pb-2`}>
          {rfqSignals.length > 0 && (
            <div className="flex items-center gap-1 bg-slate-100 dark:bg-gray-800 p-0.5 rounded-lg text-[10px] font-semibold">
              <button
                type="button"
                onClick={() => onFilterTabChange('all')}
                className={`px-2.5 py-1 rounded-md transition-all ${filterTab === 'all'
                  ? `bg-white dark:bg-gray-900 ${activeTabText} shadow-2xs font-bold`
                  : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                  }`}
              >
                All ({allMyVendors.length})
              </button>
              <button
                type="button"
                onClick={() => onFilterTabChange('matched')}
                className={`px-2.5 py-1 rounded-md transition-all ${filterTab === 'matched'
                  ? `bg-white dark:bg-gray-900 ${activeTabText} shadow-2xs font-bold`
                  : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                  }`}
              >
                Matched ({matchingVendors.length})
              </button>
              {mismatchedVendors.length > 0 && (
                <button
                  type="button"
                  onClick={() => onFilterTabChange('mismatched')}
                  className={`px-2.5 py-1 rounded-md transition-all flex items-center gap-1 ${filterTab === 'mismatched'
                    ? 'bg-white dark:bg-gray-900 text-amber-700 dark:text-amber-300 shadow-2xs font-bold'
                    : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                    }`}
                >
                  <span>⚠️ Category Mismatch ({mismatchedVendors.length})</span>
                </button>
              )}
            </div>
          )}

          <div className="flex items-center justify-between sm:justify-end gap-2 flex-1 text-[11px]">
            <div className="text-slate-500 dark:text-gray-400">
              {renderRosterSelectionSummary(allMyVendors, matchingVendors, accentText)}
            </div>
            <button
              type="button"
              onClick={() => {
                const selectableIds = filteredVendors.filter((v) => {
                  if (rfqSignals.length === 0 && rfqRawSignals.length === 0) return true;
                  return checkVendorRfqCategoryMatch(v, {
                    signals: rfqSignals,
                    rawSignals: rfqRawSignals,
                    minorOnly: rfqMinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch;
                }).map((v) => v.id).filter(Boolean);

                setHasExplicitVendorSelection(true);
                if (allSelected) {
                  setSelectedVendorIds([]);
                } else {
                  setSelectedVendorIds(Array.from(new Set([...selectedVendorIds, ...selectableIds])));
                }
              }}
              className={`text-[11px] font-bold ${accentText} hover:underline inline-flex items-center gap-1 cursor-pointer`}
            >
              {allSelected ? <CheckSquare size={13} /> : <Square size={13} />}
              <span>{allSelected ? 'Deselect All' : 'Select All Matched'}</span>
            </button>
          </div>
        </div>

        {/* Search Bar */}
        <div className="relative">
          <Search size={14} className="absolute left-3 top-2.5 text-slate-400" />
          <input
            type="search"
            value={searchValue}
            onChange={(e) => onSearchChange(e.target.value)}
            placeholder="Search private suppliers by name, category, or contact info..."
            className="w-full text-xs pl-8 pr-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
          />
        </div>

        {filteredVendors.length === 0 ? (
          <div className="p-4 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[11px] text-slate-500">
            No vendors match the search or filter criteria.
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 max-h-72 overflow-y-auto pr-1">
            {filteredVendors.map((vendor, idx) => {
              const rawMinor = vendor.minorCategories as string | string[] | undefined;
              const minorList: string[] = Array.isArray(rawMinor)
                ? rawMinor
                : typeof rawMinor === 'string'
                  ? (rawMinor as string).split(',').map((s: string) => s.trim()).filter(Boolean)
                  : Array.isArray(vendor.vendorSelectedCategories)
                    ? vendor.vendorSelectedCategories
                    : [];

              const matchResult = (rfqSignals.length > 0 || rfqRawSignals.length > 0)
                ? checkVendorRfqCategoryMatch(vendor, {
                  signals: rfqSignals,
                  rawSignals: rfqRawSignals,
                  minorOnly: rfqMinorOnly,
                  majorCategory: form.majorCategory,
                  minorCategory: form.minorCategory,
                })
                : { isMatch: true };
              const isCategoryMismatch = (rfqSignals.length > 0 || rfqRawSignals.length > 0) && !matchResult.isMatch;

              const isSelectable = isRosterVendorSelectable(vendor, isCategoryMismatch);
              const isSelected = isRosterVendorSelected({
                vendor,
                isCategoryMismatch,
                hasExplicitSelection: hasExplicitVendorSelection,
                selectedVendorIds,
                defaultSelectedIds,
              });
              const { cardClass, checkboxClass } = getRosterVendorCardClasses({
                isSelected,
                isCategoryMismatch,
                isSelectable,
                accent,
              });
              const evalScore = showEvaluationBadges ? getVendorEvaluationScore(vendor, vendorEvaluations) : null;

              return (
                <div
                  key={vendor.id || idx}
                  data-testid={testIdPrefix ? `${testIdPrefix}-card` : undefined}
                  aria-pressed={isSelected}
                  onClick={() => toggleRosterVendorSelection(vendor, isCategoryMismatch, defaultSelectedIds)}
                  className={`rounded-xl border p-3.5 space-y-2 transition-all ${cardClass}`}
                >
                  <div className="flex items-start justify-between gap-1.5">
                    <div className="flex items-center gap-2 min-w-0">
                      <RosterVendorCheckbox
                        isSelectable={isSelectable}
                        isSelected={isSelected}
                        checkboxClass={checkboxClass}
                      />
                      <span className="text-xs font-bold text-slate-900 dark:text-white truncate" title={vendor.name}>
                        {vendor.name}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      {showEvaluationBadges && (
                        <span
                          className={`px-1.5 py-0.5 rounded text-[8px] font-bold border ${
                            evalScore !== null
                              ? 'bg-emerald-50 dark:bg-emerald-950 text-emerald-700 dark:text-emerald-300 border-emerald-200/60'
                              : 'bg-slate-50 dark:bg-slate-900 text-slate-500 dark:text-slate-400 border-slate-200/60'
                          }`}
                        >
                          {evalScore !== null ? `Score: ${evalScore}%` : 'Not Evaluated'}
                        </span>
                      )}
                      {isBuyerUploaded(vendor) ? (
                        showEvaluationBadges ? (
                          <span className="badge badge-indigo text-[8px] font-bold">Private</span>
                        ) : (
                          <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-slate-100 text-slate-700 dark:bg-gray-800 dark:text-gray-300 border border-slate-200 dark:border-gray-700">
                            📁 Internal
                          </span>
                        )
                      ) : (
                        <span className="px-1.5 py-0.5 rounded text-[8px] font-bold bg-sky-100 text-sky-800 dark:bg-sky-900/40 dark:text-sky-300 border border-sky-300 dark:border-sky-700">
                          ✨ Procucev Vetted
                        </span>
                      )}
                      {isCategoryMismatch ? (
                        <span className="px-2 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300 border border-amber-300 dark:border-amber-700 shrink-0">
                          ⚠️ Category Mismatch
                        </span>
                      ) : !showEvaluationBadges ? (
                        <span className="badge badge-emerald text-[9px] font-bold shrink-0">
                          Preferred
                        </span>
                      ) : null}
                    </div>
                  </div>

                  <div className="space-y-1 text-[11px] text-slate-600 dark:text-gray-300">
                    {vendor.contactPerson && (
                      <div className="flex items-center gap-1.5 text-slate-700 dark:text-gray-300">
                        <Users size={11} className="text-slate-400 shrink-0" />
                        <span className="truncate">{vendor.contactPerson}</span>
                      </div>
                    )}
                    {vendor.email && (
                      <div className="flex items-center gap-1.5 text-slate-500 dark:text-gray-400">
                        <Mail size={11} className="text-blue-500 shrink-0" />
                        <span className="font-mono text-[10px] truncate">{vendor.email}</span>
                      </div>
                    )}
                    {vendor.phone && (
                      <div className="flex items-center gap-1.5 text-slate-500 dark:text-gray-400">
                        <Phone size={11} className="text-emerald-500 shrink-0" />
                        <span className="font-mono text-[10px]">{vendor.phone}</span>
                      </div>
                    )}
                  </div>

                  {/* Category Mismatch Warning & Update Button */}
                  {isCategoryMismatch ? (
                    <div className="pt-2 border-t border-amber-200/60 dark:border-amber-900/40 space-y-1.5">
                      <div className="text-[10px] text-amber-800 dark:text-amber-300 bg-amber-100/70 dark:bg-amber-950/40 p-2 rounded-lg border border-amber-200 dark:border-amber-900/50 space-y-0.5">
                        <p className="font-bold flex items-center justify-between">
                          <span>Registered Category:</span>
                          <span className="text-amber-900 dark:text-amber-200">{vendor.majorCategory || 'None'}</span>
                        </p>
                        <p className="text-[9px] text-amber-700 dark:text-amber-400">
                          Excluded from RFQ shortlist until details updated & verified.
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleSendCategoryUpdateEmail(vendor, rfqSignals);
                        }}
                        disabled={sendingCategoryEmailVendors.includes(vendor.id || vendor.email)}
                        className="w-full py-1.5 px-2.5 rounded-lg text-[10px] font-bold bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white flex items-center justify-center gap-1.5 transition-all shadow-xs cursor-pointer disabled:opacity-50"
                        title="Send email requesting vendor to update their category"
                      >
                        {sendingCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                          <>
                            <Loader2 size={11} className="animate-spin" />
                            <span>{UI_STRINGS.vendorCategoryUpdate.sendingButton}</span>
                          </>
                        ) : completedCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                          <>
                            <CheckCircle2 size={11} />
                            <span>{UI_STRINGS.vendorCategoryUpdate.completedButton}</span>
                          </>
                        ) : (
                          <>
                            <Mail size={11} />
                            <span>Send Email to Update Category</span>
                          </>
                        )}
                      </button>
                    </div>
                  ) : (
                    /* Category & Rating */
                    <div className="pt-2 border-t border-slate-100 dark:border-gray-800 space-y-1.5">
                      <div className="flex items-center justify-between text-[10px]">
                        <span className={`font-semibold ${activeTabText} truncate max-w-[150px]`}>
                          {vendor.majorCategory || 'General Industrial'}
                        </span>
                        <span className="text-amber-500 font-bold flex items-center gap-0.5 shrink-0">
                          <Star size={10} className="fill-amber-400 text-amber-400" />
                          <span>{vendor.rating || 4.5}</span>
                        </span>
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
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  }

  /**
   * The "All Categories" branch of the marketplace-suppliers panel: a real
   * server-searched, paginated browse of the whole vendor directory, in
   * place of the client-side category match (which has nothing to match
   * against once "All Categories" is chosen). Shared between Mode 2 and
   * Mode 3 — only the accent color and "no results" copy differ.
   */
  function renderAllVendorsBrowsePanel(accent: 'emerald' | 'indigo') {
    const ring = accent === 'emerald' ? 'focus:ring-emerald-300' : 'focus:ring-indigo-300';
    const border = accent === 'emerald' ? 'border-emerald-200/70 dark:border-emerald-900/50' : 'border-indigo-200/70 dark:border-indigo-900/50';
    const hoverBorder = accent === 'emerald' ? 'hover:border-emerald-400' : 'hover:border-indigo-400';
    const text = accent === 'emerald' ? 'text-emerald-700 dark:text-emerald-300' : 'text-indigo-700 dark:text-indigo-300';
    const btnBorder = accent === 'emerald' ? 'border-emerald-200 dark:border-emerald-800 hover:bg-emerald-50 dark:hover:bg-emerald-950/40' : 'border-indigo-200 dark:border-indigo-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/40';

    return (
      <>
        <input
          type="text"
          value={allVendorsSearch}
          onChange={(e) => setAllVendorsSearch(e.target.value)}
          placeholder="Search suppliers by name, email or category..."
          className={`w-full px-3 py-2 rounded-lg border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs focus:outline-none focus:ring-2 ${ring}`}
        />

        {allVendorsLoading ? (
          <div className="p-3.5 text-center text-[11px] text-slate-400 dark:text-gray-500">Loading suppliers…</div>
        ) : allVendorsList.length === 0 ? (
          <div className="p-3.5 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[11px] text-slate-500">
            No suppliers match this search.
          </div>
        ) : (
          <>
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5 max-h-60 overflow-y-auto pr-1">
              {allVendorsList.map((v) => (
                <div key={v.id} className={`p-3 rounded-xl bg-white dark:bg-gray-900 border ${border} space-y-1 shadow-2xs ${hoverBorder} transition-colors`}>
                  <span className="text-xs font-bold text-slate-900 dark:text-white truncate block" title={v.name}>
                    {v.name}
                  </span>
                  <div className="text-[10px] text-slate-500 dark:text-gray-400 flex items-center justify-between">
                    <span className={`truncate font-semibold ${text}`}>{v.majorCategory || 'General Industrial'}</span>
                    <span className="truncate">{v.city || v.state || v.location || 'India'}</span>
                  </div>
                </div>
              ))}
            </div>
            {allVendorsPagination && allVendorsPagination.page < allVendorsPagination.totalPages && (
              <button
                type="button"
                onClick={loadMoreAllVendors}
                disabled={allVendorsLoadingMore}
                className={`w-full inline-flex items-center justify-center gap-1.5 text-[11px] font-semibold ${text} py-2 rounded-lg border ${btnBorder} disabled:opacity-50`}
              >
                {allVendorsLoadingMore && <Loader2 size={12} className="animate-spin" aria-hidden="true" />}
                <span>{allVendorsLoadingMore ? UI_STRINGS.loadingStates.value : 'Load more suppliers'}</span>
              </button>
            )}
          </>
        )}
      </>
    );
  }

  // Document Upload & AI Extraction State
  const [uploadedFiles, setUploadedFiles] = useState<File[]>([]);
  const [isDraggingDoc, setIsDraggingDoc] = useState(false);
  const [isExtracting, setIsExtracting] = useState(false);
  const [isCategorizing, setIsCategorizing] = useState(false);
  const [categorizingProgress, setCategorizingProgress] = useState<string | null>(null);
  const [extractionError, setExtractionError] = useState<string | null>(null);
  const [extractionSummary, setExtractionSummary] = useState<{
    model: string;
    accepted: number;
    needsReview: number;
    fileName: string;
    durationSeconds: string;
  } | null>(null);
  const [showAiInfo, setShowAiInfo] = useState(false);

  useEffect(() => {
    if (!extractionSummary) return;
    const timer = setTimeout(() => {
      setExtractionSummary(null);
    }, 5000);
    return () => clearTimeout(timer);
  }, [extractionSummary]);

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Supporting Documents State
  const [isUploadingSupportingDocs, setIsUploadingSupportingDocs] = useState(false);
  const [supportingDocsError, setSupportingDocsError] = useState<string | null>(null);
  const supportingDocsInputRef = useRef<HTMLInputElement>(null);
  const [previewAttachment, setPreviewAttachment] = useState<{
    file: RFQAttachment;
    status: 'loading' | 'ready' | 'error';
    objectUrl: string | null;
    errorMessage: string | null;
  } | null>(null);

  const closeAttachmentPreview = useCallback(() => {
    setPreviewAttachment((prev) => {
      if (prev?.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(prev.objectUrl);
      }
      return null;
    });
  }, []);

  const handleOpenSupportingDoc = useCallback(async (file: RFQAttachment) => {
    setPreviewAttachment((prev) => {
      if (prev?.objectUrl && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(prev.objectUrl);
      }
      return { file, status: 'loading', objectUrl: null, errorMessage: null };
    });

    try {
      const token = authClient.getToken();
      const res = await fetch(rfqAttachmentUrl(file.id), {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      if (!res.ok) {
        throw new Error(`Failed to load "${file.fileName}" (${res.status})`);
      }
      const blob = await res.blob();
      const objectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function' ? URL.createObjectURL(blob) : null;
      setPreviewAttachment({ file, status: 'ready', objectUrl, errorMessage: null });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unable to open document preview.';
      setPreviewAttachment({ file, status: 'error', objectUrl: null, errorMessage: msg });
    }
  }, []);

  const [pincodeError, setPincodeError] = useState<string | null>(null);
  const [pincodeValidating, setPincodeValidating] = useState(false);
  const [pincodePostOffices, setPincodePostOffices] = useState<PostOfficeDetail[]>([]);
  // Set when the postal records service could not check the PIN. A notice, not an error: it does not block the RFQ.
  const [pincodeNotice, setPincodeNotice] = useState<string | null>(null);
  const pincodeDebounceRef = useRef<NodeJS.Timeout | null>(null);
  const lineItemsSectionRef = useRef<HTMLElement | null>(null);
  const lineItemsTableContainerRef = useRef<HTMLDivElement | null>(null);

  const handleAddLineItem = useCallback(() => {
    setForm((prev) => addManualRFQLineItem(prev));
  }, []);

  const validation = useMemo(() => validateManualRFQForm(form, pincodeError, pincodePostOffices), [form, pincodeError, pincodePostOffices]);
  const formErrors = submitAttempted ? validation.formErrors : (pincodeError ? { deliveryPincode: pincodeError } : {});
  const lineItemErrors = submitAttempted ? validation.lineItemErrors : {};

  const patchForm = useCallback(<K extends keyof ManualRFQForm>(key: K, value: ManualRFQForm[K]) => {
    // Category is never guessed from the title in the browser: the local keyword
    // table drifted out of sync with the real taxonomy. Categories come from
    // document extraction or the server-backed Auto-Categorize action instead.
    setForm((prev) => ({ ...prev, [key]: value }));
  }, []);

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
            setForm((prev) => ({
              ...prev,
              deliveryLocation: '',
            }));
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
  }, [form.deliveryPincode]);

  const handlePincodeBlur = useCallback(async () => {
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
          setForm((prev) => ({
            ...prev,
            deliveryLocation: '',
          }));
        }
      } catch {
        // silent
      }
    } else if (raw.length < 6) {
      setPincodeError(UI_STRINGS.manualRfq.deliveryPincodeInvalid);
      setPincodePostOffices([]);
      setForm((prev) => ({
        ...prev,
        deliveryLocation: '',
      }));
    }
  }, [form.deliveryPincode]);

  const patchItem = useCallback((id: string, patch: Partial<ManualRFQLineItem>) => {
    setForm((prev) => updateManualRFQLineItem(prev, id, patch));
  }, []);

  /** Handles file selection via picker or drag-and-drop */
  const handleFilesSelected = (files: FileList | null | File[]) => {
    if (!files) return;
    const fileList = Array.from(files);
    if (fileList.length === 0) return;

    if (fileList.length > 1) {
      showToast(
        'Single Document Supported',
        'Only 1 source document can be uploaded for line item extraction at a time. The first document was selected.',
        'info'
      );
    }

    const selectedFile = fileList[0];
    if (selectedFile.size > RFQ_DOCUMENT_LIMITS.MAX_FILE_SIZE_BYTES) {
      showToast(
        'File Too Large',
        `"${selectedFile.name}" exceeds the 15 MB file size limit (${formatFileSize(selectedFile.size)}).`,
        'warning'
      );
      return;
    }

    // Single source document model: replaces the existing document
    setUploadedFiles([selectedFile]);
    setExtractionError(null);
    setExtractionSummary(null);
  };

  const handleRemoveFile = (index: number) => {
    setUploadedFiles((prev) => {
      const next = prev.filter((_, i) => i !== index);
      if (next.length === 0) {
        setExtractionSummary(null);
        setExtractionError(null);
      }
      return next;
    });
  };

  /** AI Extraction: processes uploaded document (.eml, .msg, .xlsx, .pdf, .docx, .csv) into form */
  const handleExtractFromFiles = async () => {
    if (uploadedFiles.length === 0) {
      return;
    }
    setIsExtracting(true);
    setExtractionError(null);
    setExtractionSummary(null);

    const primaryFile = uploadedFiles[0];
    const extractionStartedAt = Date.now();
    try {
      const payload = await buildExtractionRequest(primaryFile);
      const result: RFQExtractionResult = await extractLineItemsFromDocument(payload);

      if (result.success && result.data) {
        const extracted = result.data.extractedEntities.map(fromExtractedEntity);
        const derivedTitle = result.data.title || '';
        const derivedBudget = result.data.estimatedBudget ?? null;
        const derivedCurrency = result.data.currency ? normalizeCurrencyCode(result.data.currency) : null;
        const derivedCurrencyName =
          derivedCurrency && !isPresetCurrencyCode(derivedCurrency)
            ? normalizeCurrencyName(result.data.currencyName)
            : '';
        // Derive the RFQ header major from the dominant category across the
        // extracted line items (not just the first row), and only when the
        // document actually provided one — never a guess.
        const derivedMajor = dominantMajorCategory(extracted, [ALL_CATEGORIES_OPTION]);
        // Document first, buyer profile only as a fallback for whichever of
        // these the document itself doesn't state — the profile is never
        // consulted before an extraction actually runs.
        const profileLocation = activeBuyerAccount
          ? (activeBuyerAccount.city && activeBuyerAccount.state
            ? `${activeBuyerAccount.city}, ${activeBuyerAccount.state}`
            : (activeBuyerAccount.primaryPlantLocation || ''))
          : '';
        const profilePincode = activeBuyerAccount?.pincode || '';
        const derivedLocation = result.data.deliveryLocation || '';
        const derivedPincode = result.data.deliveryPincode || '';
        const derivedDate = result.data.targetDeliveryDate || extracted.find((e) => e.targetDate)?.targetDate || '';
        const extractedCategory = result.data.category || '';
        const extractedMajor =
          result.data.majorCategory ||
          (hasMajorCategory(extractedCategory) ? extractedCategory : '') ||
          (hasMajorCategory(derivedMajor) ? derivedMajor : '') ||
          dominantMajorCategory(extracted) ||
          '';
        const extractedMinor =
          result.data.minorCategory ||
          (hasMinorCategory(extractedMajor, extractedCategory) ? extractedCategory : '') ||
          (extracted.length > 0 && extracted[0].minorCategory ? extracted[0].minorCategory : '') ||
          '';

        setForm((prev) => ({
          ...prev,
          title: prev.title || derivedTitle,
          currency: prev.currency === DEFAULT_CURRENCY && derivedCurrency ? derivedCurrency : prev.currency,
          currencyName: prev.currency === DEFAULT_CURRENCY && derivedCurrency ? derivedCurrencyName : prev.currencyName,
          estimatedBudget: prev.estimatedBudget ?? derivedBudget,
          majorCategory: prev.majorCategory || extractedMajor,
          minorCategory: prev.minorCategory || extractedMinor,
          // Delivery terms prefer what this document actually states over
          // whatever is already sitting in the form (a prior upload's
          // extraction, say) — `prev.X || derivedX` always kept the OLD
          // value and the newly extracted one was silently discarded on
          // re-extraction, fixed only by clicking Clear Form first. Line
          // items already behave this way (always replaced when the
          // document has any). When THIS document states nothing for
          // location/pincode, the buyer profile is the fallback; only after
          // that does whatever was already in the form apply.
          deliveryLocation: derivedLocation || profileLocation || prev.deliveryLocation,
          deliveryPincode: derivedPincode || profilePincode || prev.deliveryPincode,
          targetDeliveryDate: derivedDate || prev.targetDeliveryDate,
          lineItems: extracted.length > 0 ? extracted : prev.lineItems,
        }));

        const durationSeconds = (Math.max(0, Date.now() - extractionStartedAt) / 1000).toFixed(1);
        setExtractionSummary({
          model: result.extraction?.model || EXTRACTION.defaultModelLabel,
          accepted: result.classification?.accepted ?? extracted.length,
          needsReview: result.classification?.needsReview ?? 0,
          fileName: primaryFile.name,
          durationSeconds,
        });

        showToast(
          EXTRACTION.successTitle,
          formatString(EXTRACTION.successToast, {
            accepted: extracted.length,
            fileName: primaryFile.name,
            seconds: durationSeconds,
          }),
          'success'
        );
      } else {
        const msg = extractionReasonMessage(result.reason, result.error);
        setExtractionError(msg);
        showToast(EXTRACTION.fallbackTitle, msg, 'warning');
      }
    } catch {
      const msg = EXTRACTION.unreadableResponse;
      setExtractionError(msg);
      showToast(EXTRACTION.fallbackTitle, msg, 'warning');
    } finally {
      setIsExtracting(false);
    }
  };

  /**
   * Recovery action from the failure banner: ensure there is at least one line
   * item to key into and bring the line-item table into view, so a failed
   * extraction leads straight into manual entry.
   */
  const handleEnterManually = () => {
    setForm((prev) => (prev.lineItems.length === 0 ? addManualRFQLineItem(prev) : prev));
    setExtractionError(null);
    showToast(EXTRACTION.fallbackTitle, EXTRACTION.manualEntryStarted, 'info');
    lineItemsSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  /**
   * Auto-categorize all line items against the shared taxonomy.
   *
   * Classification is asked of the server (/api/rfqs/ingest via classifyLineItems),
   * which owns the full category_division master and the same precedence rules the
   * ingest pipeline uses. The browser does NOT guess with a local keyword table:
   * that table drifted out of sync with the real taxonomy and produced category
   * names ("Lighting", "IT Hardware & Peripherals", "Bricks & Blocks") that are
   * not in the master, so no dropdown could render them and no vendor matched.
   *
   * Items that already carry a category (e.g. filled by document extraction) are
   * left untouched; only the blanks are sent for classification. The server's
   * result is authoritative for those rows — an item it cannot confidently place
   * is returned blank and stays blank rather than being guessed.
   */
  const handleAutoCategorizeAll = async () => {
    setIsCategorizing(true);
    setCategorizingProgress(null);
    try {
      // Only the rows still missing a category (or holding the unclassified
      // placeholder) are classified. Keep the rest.
      const toClassify = form.lineItems.filter(needsAutoCategorize);

      if (toClassify.length === 0) {
        showToast(
          EXTRACTION.classifySuccessTitle,
          'All line items already have a category.',
          'info'
        );
        return;
      }

      const result = await classifyLineItems(
        toClassify.map((item) => ({
          id: item.id,
          itemName: item.itemName,
          technicalSpecs: item.technicalSpecs,
          quantity: Number(item.quantity) || 1,
          unit: item.unit || 'nos',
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
        showToast(EXTRACTION.fallbackTitle, result.error || EXTRACTION.classifyFailed, 'warning');
        return;
      }

      // The server is the source of truth for the rows it was asked about.
      const classified = new Map(result.data.extractedEntities.map((e) => [e.id, e]));
      let detectedMajor = '';
      const updatedLineItems = form.lineItems.map((item) => {
        if (!needsAutoCategorize(item)) {
          if (!detectedMajor && item.majorCategory) detectedMajor = item.majorCategory;
          return item;
        }
        const matched = classified.get(item.id);
        // Not asked about, or the server could not place it -> leave blank.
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

      // A row left on the unclassified placeholder does not count as categorized.
      const categorizedCount = updatedLineItems.filter(
        (item) => (item.majorCategory || '').trim() !== '' && !needsAutoCategorize(item)
      ).length;
      const uncategorizedCount = updatedLineItems.length - categorizedCount;
      showToast(
        EXTRACTION.classifySuccessTitle,
        uncategorizedCount > 0
          ? `Categorized ${categorizedCount} of ${updatedLineItems.length} line items. ${uncategorizedCount} could not be reliably categorized and were left empty.`
          : `Categorized ${categorizedCount} line items with appropriate categories.`,
        'success'
      );
    } catch {
      showToast(EXTRACTION.fallbackTitle, EXTRACTION.classifyFailed, 'warning');
    } finally {
      setIsCategorizing(false);
      setCategorizingProgress(null);
    }
  };

  /** Store uploaded files as RFQ attachments before creating the RFQ */
  const uploadAttachments = async (): Promise<RFQAttachment[]> => {
    if (uploadedFiles.length === 0) return [];
    const attachments: RFQAttachment[] = [];

    for (const file of uploadedFiles) {
      try {
        const res = await uploadRFQAttachment(file);
        if (res.success && res.data) {
          attachments.push(res.data);
        }
      } catch {
        // Continue with other attachments
      }
    }
    return attachments;
  };

  /** Handles user selecting supporting documents via the file input or drag-and-drop */
  const handleSupportingDocsSelected = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;

    setIsUploadingSupportingDocs(true);
    setSupportingDocsError(null);

    const newAttachments: RFQAttachment[] = [];
    const errors: string[] = [];

    for (const file of files) {
      if (file.size > RFQ_DOCUMENT_LIMITS.MAX_FILE_SIZE_BYTES) {
        errors.push(`"${file.name}" exceeds the 15 MB file size limit (${formatFileSize(file.size)}).`);
        continue;
      }
      try {
        const res = await uploadRFQAttachment(file);
        if (res.success && res.data) {
          newAttachments.push(res.data);
        } else {
          errors.push(`${file.name}: ${res.error || 'Upload failed'}`);
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : 'Upload failed';
        errors.push(`${file.name}: ${msg}`);
      }
    }

    if (newAttachments.length > 0) {
      setForm((prev) => {
        const existing = prev.attachments || [];
        const existingIds = new Set(existing.map((a) => a.id));
        const toAdd = newAttachments.filter((a) => !existingIds.has(a.id));
        return {
          ...prev,
          attachments: [...existing, ...toAdd],
        };
      });
      showToast(
        'Documents Attached',
        `${newAttachments.length} supporting document(s) uploaded successfully.`,
        'success'
      );
    }

    if (errors.length > 0) {
      setSupportingDocsError(errors.join(' | '));
      showToast('Attachment Error', errors[0], 'warning');
    }

    setIsUploadingSupportingDocs(false);
  };

  /** Removes a supporting document from the form */
  const handleRemoveSupportingDoc = (attachmentId: string) => {
    setForm((prev) => ({
      ...prev,
      attachments: (prev.attachments || []).filter((a) => a.id !== attachmentId),
    }));
  };

  /** Form Submission / RFQ Dispatch */
  const handleSubmit = async () => {
    setSubmitAttempted(true);
    setSubmitError(null);

    if (isQuotaExhausted) {
      setSubmitError(EXTRACTION.quotaExhaustedMessage);
      showToast('Quota Exhausted', 'Please upgrade your plan to continue creating RFQs.', 'warning');
      return;
    }

    const validation = validateManualRFQForm(form, pincodeError, pincodePostOffices);
    // The mode check narrows the type for the dispatch below. Validation already reports an unchosen mode.
    if (!validation.isValid || form.sourcingMode === null || !!pincodeError) {
      const missing: string[] = [];
      if (validation.formErrors.sourcingMode) missing.push(MODAL.sourcingModeLabel);
      if (validation.formErrors.title) missing.push(MODAL.titleLabel);
      if (validation.formErrors.currencyName) missing.push(MODAL.currencyNameLabel);
      if (validation.formErrors.currency) missing.push(MODAL.currencyCodeLabel);
      if (validation.formErrors.deliveryLocation || !form.deliveryLocation.trim()) missing.push('Delivery Location');
      if (validation.formErrors.deliveryPincode || pincodeError) missing.push('Valid Delivery Pincode');
      if (validation.formErrors.targetDeliveryDate) missing.push(MODAL.targetDateMissingLabel);
      if (validation.formErrors.lineItems) missing.push('At least 1 complete line item');
      const lineItemErrCount = Object.keys(validation.lineItemErrors).length;
      if (lineItemErrCount > 0) {
        missing.push(formatString(MODAL.lineItemsIncompleteLabel, { count: lineItemErrCount }));
      }
      const errorMsg = missing.length > 0
        ? `Validation Error – Please complete: ${missing.join(', ')}.`
        : 'Validation Error – Please complete all required fields and line items before dispatching.';
      showToast('Validation Error', errorMsg, 'warning');
      return;
    }

    if (isDispatching) return;
    setIsDispatching(true);

    try {
      setCurrentMode(form.sourcingMode);

      // Upload any staged files as attachments
      const storedAttachments = await uploadAttachments();
      const allAttachments = [...form.attachments, ...storedAttachments];
      const seenAttachmentIds = new Set<string>();
      const deduplicatedAttachments = allAttachments.filter((att) => {
        if (!att?.id) return true;
        if (seenAttachmentIds.has(att.id)) return false;
        seenAttachmentIds.add(att.id);
        return true;
      });
      const updatedForm: ManualRFQForm = {
        ...form,
        attachments: deduplicatedAttachments,
      };

      type AssignedVendorEntry = {
        id?: string;
        name: string;
        email?: string | null;
        contactPerson?: string | null;
        phone?: string | null;
        source?: string | null;
        buyerId?: string | null;
        buyerAccountId?: string | null;
        addedByBuyerCompany?: string | null;
        /** Classifies the entry for the RFQ details view's confidentiality gate. */
        vendorCategory?: 'Client List' | 'Procucev Network';
        /** Non-identifying fields the details view may show for a Procucev vendor. */
        majorCategory?: string | null;
        minorCategories?: string[] | null;
        location?: string | null;
        matchScore?: number | null;
      };
      const toAssignedVendorEntry = (v: VendorEntry): AssignedVendorEntry => ({
        id: v.id,
        name: v.name || 'Enterprise Vendor',
        email: v.email || null,
        contactPerson: v.contactPerson || v.name || null,
        phone: v.phone || (v as any).mobile || (v as any).mobileNumber || null,
        ...(v.source ? { source: v.source } : {}),
        ...(v.buyerId ? { buyerId: v.buyerId } : {}),
        ...(v.buyerAccountId ? { buyerAccountId: v.buyerAccountId } : {}),
        ...(v.addedByBuyerCompany ? { addedByBuyerCompany: v.addedByBuyerCompany } : {}),
        // Tag the entry so the confirmation modal and RFQ details view classify
        // it without needing the vendor's source: a buyer-uploaded vendor is the
        // buyer's own ('Client List'); anything else here is a Procucev vendor.
        vendorCategory: isBuyerUploaded(v) ? 'Client List' : 'Procucev Network',
      });
      // Procucev network vendors are double-blind: the RFQ details view must
      // never expose their email/phone/contact. The assignment therefore carries
      // the company name, a 'Procucev Network' tag, and only the non-identifying
      // signals the buyer is allowed to see — category, location, and the 360°
      // match score — so the details card can show those while hiding contact.
      const toProcucevAssignedEntry = (r: RankedProcucevVendor): AssignedVendorEntry => ({
        id: r.vendor.id,
        name: r.vendor.name || 'Procucev Verified Supplier',
        email: canViewVendorContacts ? (r.vendor.email || null) : null,
        contactPerson: canViewVendorContacts ? (r.vendor.contactPerson || null) : null,
        phone: canViewVendorContacts ? (r.vendor.phone || (r.vendor as { mobile?: string }).mobile || null) : null,
        vendorCategory: 'Procucev Network',
        majorCategory: r.vendor.majorCategory || r.matchedCategories[0] || 'General Industrial',
        ...(r.matchedMinorCategory ? { minorCategories: [r.matchedMinorCategory] } : (Array.isArray(r.vendor.minorCategories) && r.vendor.minorCategories.length > 0 ? { minorCategories: r.vendor.minorCategories } : {})),
        location: r.vendor.location || r.vendor.city || r.vendor.state || r.locationReason || null,
        matchScore: r.overallScore,
      });

      let mode1AssignedVendors: AssignedVendorEntry[] | undefined = undefined;

      if ((form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_2' || form.sourcingMode === 'mode_3') && Array.isArray(activeReconciledVendors)) {
        const pool = (form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_3')
          ? activeReconciledVendors.filter((v) => isBuyerUploaded(v))
          : activeReconciledVendors;
        const { signals: dispatchSignals, rawSignals: dispatchRawSignals, minorOnly: dispatchMinorOnly } = extractRfqCategorySignals(updatedForm);
        const hasManualSelection = hasExplicitVendorSelection || selectedVendorIds.length > 0;
        const candidatePool = hasManualSelection
          ? pool.filter((v) => Boolean(v.id) && selectedVendorIds.includes(v.id))
          : pool;

        let finalMatching: typeof candidatePool = [];

        if (hasManualSelection) {
          // Explicitly selected internal vendors are always assigned regardless of category mismatch;
          // Procucev Network / Vetted vendors remain excluded when category-mismatched.
          finalMatching = candidatePool.filter((v) => {
            if (dispatchSignals.length === 0 && dispatchRawSignals.length === 0) return true;
            const matchEval = checkVendorRfqCategoryMatch(v, {
              signals: dispatchSignals,
              rawSignals: dispatchRawSignals,
              minorOnly: dispatchMinorOnly,
              majorCategory: form.majorCategory,
              minorCategory: form.minorCategory,
            });
            return isRosterVendorSelectable(v, !matchEval.isMatch);
          });
        } else {
          const matchingVendors: typeof candidatePool = [];

          for (const v of candidatePool) {
            const matchEval = checkVendorRfqCategoryMatch(v, {
              signals: dispatchSignals,
              rawSignals: dispatchRawSignals,
              minorOnly: dispatchMinorOnly,
              majorCategory: form.majorCategory,
              minorCategory: form.minorCategory,
            });
            if (dispatchSignals.length === 0 || matchEval.isMatch) {
              matchingVendors.push(v);
            }
          }

          const effectiveClientLimitPerCategory = resolveClientVendorLimitPerCategory(
            form.sourcingMode,
            form.notificationMode,
            VENDOR_ASSIGNMENT_LIMITS.MAX_CLIENT_PER_CATEGORY
          );

          finalMatching = dispatchSignals.length > 0
            ? selectVendorsForCategories(
              matchingVendors,
              dispatchSignals,
              effectiveClientLimitPerCategory,
              { location: updatedForm.deliveryLocation, pincode: updatedForm.deliveryPincode },
              dispatchMinorOnly
            ).map((r) => r.vendor)
            : matchingVendors.slice(0, effectiveClientLimitPerCategory);

          if (finalMatching.length === 0 && matchingVendors.length > 0) {
            finalMatching = matchingVendors.slice(0, effectiveClientLimitPerCategory);
          }
        }

        if (finalMatching.length > 0) {
          mode1AssignedVendors = finalMatching.map(toAssignedVendorEntry);
        }
      }

      // V3 (Autonomous): fold in the Procucev network vendors from the 360°-ranked
      // panel (explicitly selected or all matched candidates), de-duplicated against
      // the private roster already assembled above.
      if (form.sourcingMode === 'mode_3') {
        const alreadyAssigned = new Set((mode1AssignedVendors || []).map((v) => v.id));
        const autoPool = procucevV3Ranked.filter((r) => !alreadyAssigned.has(r.vendor.id));
        const poolToPick = selectedProcucevV3Ids.length > 0
          ? procucevV3Ranked.filter((r) => selectedProcucevV3Ids.includes(r.vendor.id) && !alreadyAssigned.has(r.vendor.id))
          : autoPool.slice(0, resolveMode3AutoPoolLimit(form.notificationMode, updatedForm.lineItems.length, autoPool.length));
        const picked = poolToPick.map((r) => toProcucevAssignedEntry(r));
        if (picked.length > 0) {
          mode1AssignedVendors = [...(mode1AssignedVendors || []), ...picked];
        }
      }

      if (form.sourcingMode === RFQ_MODES.MODE_1 && (!mode1AssignedVendors || mode1AssignedVendors.length === 0)) {
        setSubmitError(`${RFQ_MODE_LABELS[RFQ_MODES.MODE_1]} (Client Sourcing) requires at least one private vendor to be added/selected before creating the RFQ.`);
        showToast('Private Vendor Required', `${RFQ_MODE_LABELS[RFQ_MODES.MODE_1]} requires at least one private vendor in your roster before dispatching.`, 'warning');
        return;
      }

      // All Categories is a complete choice that opts a line item out of category-narrowed
      // matching. It is sent as chosen, and the server stores it as a blank category, which is
      // how it was always stored. Every row must carry a major category, so a blank one is refused.
      const isAiExtracted = Boolean(
        extractionSummary &&
        extractionSummary.accepted > 0 &&
        uploadedFiles.length > 0
      );
      const rfqSource: RFQSource = isAiExtracted ? 'ai_extraction' : 'manual_entry';
      const payload = toRFQCreatePayload(updatedForm, mode1AssignedVendors, rfqSource);
      if (isAiExtracted && extractionSummary?.fileName) {
        payload.sourceFileName = extractionSummary.fileName;
      }
      const result = await createRFQ(payload);

      if (!result.success) {
        setSubmitError(result.error || 'Failed to create RFQ.');
        showToast('Creation Failed', result.error || 'Failed to create RFQ.', 'warning');
        return;
      }

      if (typeof result.remainingFreeRFQs === 'number') {
        adoptCreatedRFQ(result.rfq, result.remainingFreeRFQs);
      } else {
        adoptCreatedRFQ(result.rfq);
      }
      // For V3, the server's procucevVendorCount reflects only its own
      // auto-match and ignores the vendors the buyer explicitly picked from the
      // Top Procucev panel. Reconcile the confirmation count so it never
      // under-reports the suppliers actually dispatched: take the larger of the
      // server count and the buyer's selection.
      const combinedAssignedVendors =
        Array.isArray(result.rfq?.assignedVendors) && result.rfq.assignedVendors.length >= (mode1AssignedVendors || []).length
          ? result.rfq.assignedVendors
          : (mode1AssignedVendors || result.rfq?.assignedVendors || []);

      const confirmation = result.rfq ? { ...result.rfq, assignedVendors: combinedAssignedVendors } : null;
      if (confirmation) {
        if (form.sourcingMode === 'mode_3' && selectedProcucevV3Ids.length > 0) {
          const serverCount =
            typeof confirmation.procucevVendorCount === 'number' ? confirmation.procucevVendorCount : 0;
          confirmation.procucevVendorCount = Math.max(serverCount, selectedProcucevV3Ids.length);
        }
      }
      setConfirmationRfq(confirmation);
      setSubmitAttempted(false);
      showToast(
        'RFQ Dispatched',
        `RFQ ${result.rfq.rfqNumber} has been created and dispatched in ${form.sourcingMode.toUpperCase()} mode.`,
        'success'
      );
    } catch (err: any) {
      setSubmitError(err?.message || 'Failed to dispatch RFQ.');
    } finally {
      setIsDispatching(false);
    }
  };

  /** Clears all form fields, line items, and uploaded documents */
  const handleClearForm = () => {
    const hasFiles = uploadedFiles.length > 0 || (form.attachments && form.attachments.length > 0);
    setForm(createEmptyManualRFQForm());
    setUploadedFiles([]);
    setExtractionSummary(null);
    setExtractionError(null);
    setSubmitAttempted(false);
    setSubmitError(null);
    setSupportingDocsError(null);
    setSelectedVendorIds([]);
    setHasExplicitVendorSelection(false);
    setPincodeError(null);
    setPincodeNotice(null);
    setPincodePostOffices([]);
    if (fileInputRef.current) fileInputRef.current.value = '';
    if (supportingDocsInputRef.current) supportingDocsInputRef.current.value = '';
    showToast(
      'Form Cleared',
      hasFiles
        ? 'All fields, line items, and uploaded files have been reset.'
        : 'All form fields and line items have been reset.',
      'info'
    );
  };

  return (
    <div className="w-full max-w-full px-4 py-3 box-border overflow-x-clip space-y-4 animate-fade-in">
      {/* Quota Exhausted Banner */}
      {isQuotaExhausted && (
        <div
          data-testid="ingestion-wizard-quota-exhausted-banner"
          className="p-3.5 rounded-xl bg-gradient-to-r from-amber-500/15 via-amber-500/10 to-emerald-500/10 border border-amber-500/30 dark:bg-amber-950/40 dark:border-amber-700/50 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 shadow-sm"
        >
          <div className="flex items-start gap-2.5">
            <div className="p-1.5 rounded-lg bg-amber-500/20 text-amber-600 dark:text-amber-400 shrink-0">
              <AlertCircle size={20} />
            </div>
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h3 className="text-xs sm:text-sm font-bold text-amber-950 dark:text-amber-200">
                  {EXTRACTION.quotaExhaustedTitle}
                </h3>
                <span className="badge badge-emerald text-[10px] font-bold px-2 py-0.5 rounded-full inline-flex items-center gap-1">
                  <Zap size={10} className="fill-current" />
                  {EXTRACTION.v0FreeBadge}
                </span>
              </div>
              <p className="text-[11px] text-amber-800 dark:text-amber-300">
                {EXTRACTION.quotaExhaustedMessage}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => patchForm('sourcingMode', 'mode_0')}
              className="btn btn-sm bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center gap-1.5 px-3 py-1.5 text-xs shadow-xs cursor-pointer"
            >
              <Zap size={13} className="fill-current" />
              <span>{EXTRACTION.useV0Action}</span>
            </button>
            <a
              href="/buyer/subscription-center"
              onClick={(e) => {
                e.preventDefault();
                setUpgradeModalTargetMode(form.sourcingMode === null || form.sourcingMode === 'mode_0' ? 'mode_1' : form.sourcingMode);
                setIsUpgradeModalOpen(true);
              }}
              className="btn btn-primary font-bold shrink-0 inline-flex items-center gap-2 px-3 py-1.5 text-xs shadow-md hover:shadow-lg"
            >
              <Sparkles size={13} />
              <span>{EXTRACTION.upgradePlanAction}</span>
            </a>
          </div>
        </div>
      )}

      {form.sourcingMode !== 'mode_0' && entitledModes.some((m) => m !== 'mode_0') && !(form.sourcingMode === 'mode_3' && !ENABLE_MODE_3) && (
        <div
          className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs"
          data-testid="notification-mode-section"
        >
          <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5">
            <CheckCircle2 size={14} className="text-indigo-600 dark:text-indigo-400" />
            Notification Timing Mode
          </span>
          <div className="flex flex-wrap items-center gap-2" role="radiogroup" aria-label="Notification Timing Mode">
            <label
              data-testid="notification-mode-normal"
              className={`group relative inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 cursor-pointer transition-colors ${form.notificationMode !== 'fast'
                ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                }`}
            >
              <input
                type="radio"
                name="wizard-notification-mode"
                value="normal"
                checked={form.notificationMode !== 'fast'}
                onChange={() => patchForm('notificationMode', 'normal')}
                className="h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
              />
              <span className="text-xs font-semibold">Normal Mode</span>
              <span
                aria-hidden="true"
                className="pointer-events-none invisible opacity-0 group-hover:visible group-hover:opacity-100 transition-opacity absolute left-1/2 -translate-x-1/2 top-full mt-1.5 z-30 w-max max-w-xs rounded-lg bg-slate-900 dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-white shadow-lg"
              >
                Standard AI voice call (6 hrs) &amp; WhatsApp (12 hrs) schedule
              </span>
            </label>
            <label
              data-testid="notification-mode-fast"
              className={`group relative inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 cursor-pointer transition-colors ${form.notificationMode === 'fast'
                ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                }`}
            >
              <input
                type="radio"
                name="wizard-notification-mode"
                value="fast"
                checked={form.notificationMode === 'fast'}
                onChange={() => patchForm('notificationMode', 'fast')}
                className="h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
              />
              <span className="text-xs font-semibold">Express Mode</span>
              <span
                aria-hidden="true"
                className="pointer-events-none invisible opacity-0 group-hover:visible group-hover:opacity-100 transition-opacity absolute right-0 top-full mt-1.5 z-30 w-max max-w-xs rounded-lg bg-slate-900 dark:bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-white shadow-lg"
              >
                AI Voice Call in 1 hr &amp; WhatsApp in 2 hrs after invitation
              </span>
            </label>
          </div>
        </div>
      )}

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* ROW 1 (100% FULL WIDTH): UPLOAD & AI EXTRACTION                 */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* Top Card: Upload Source Documents & Forwarded Emails */}
      <section className="glass-panel p-4 rounded-xl space-y-3 border border-indigo-100 dark:border-indigo-950 bg-gradient-to-br from-indigo-50/50 via-white to-sky-50/30 dark:from-gray-900/90 dark:via-gray-900/80 dark:to-indigo-950/20 shadow-sm">
        <h2 className="text-xs sm:text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
          <UploadCloud size={16} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
          <span>Upload Source Documents & Forwarded Emails</span>
        </h2>

        {/* Hidden File Input */}
        <input
          type="file"
          ref={fileInputRef}
          className="hidden"
          accept=".xlsx,.xls,.csv,.pdf,.docx,.doc,.txt,.eml,.msg"
          onChange={(e) => {
            handleFilesSelected(e.target.files);
            if (fileInputRef.current) fileInputRef.current.value = '';
          }}
        />

        {/* Compact 75% Left / 25% Right Upload & Extract Row */}
        <div className="grid grid-cols-1 lg:grid-cols-[3fr_1fr] gap-3 items-center">
          {/* Left (~75%): Single-line Dropzone before upload, Single-row File Bar after upload */}
          <div
            onClick={() => {
              if (uploadedFiles.length === 0 && !isExtracting) fileInputRef.current?.click();
            }}
            onDragOver={(e) => {
              e.preventDefault();
              setIsDraggingDoc(true);
            }}
            onDragLeave={() => setIsDraggingDoc(false)}
            onDrop={(e) => {
              e.preventDefault();
              setIsDraggingDoc(false);
              if (e.dataTransfer.files) handleFilesSelected(e.dataTransfer.files);
            }}
            className="min-w-0"
          >
            {isExtracting ? (
              <div
                className="flex items-center gap-2.5 px-3.5 py-2.5 rounded-xl border-2 border-dashed border-indigo-300/80 dark:border-indigo-500/30 bg-white/70 dark:bg-gray-900/40"
                role="status"
                aria-live="polite"
              >
                <div className="w-7 h-7 rounded-lg bg-indigo-100 dark:bg-indigo-600/20 border border-indigo-200 dark:border-indigo-500/30 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
                  <Loader2 size={14} className="animate-spin" />
                </div>
                <div className="min-w-0 flex items-center gap-2 flex-wrap">
                  <h3 className="text-xs font-bold text-indigo-700 dark:text-indigo-300">
                    {EXTRACTION.extractingStatus}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-gray-400 truncate">
                    {EXTRACTION.extractingHint}
                  </p>
                </div>
              </div>
            ) : uploadedFiles.length === 0 ? (
              <div
                className={`border-2 border-dashed rounded-xl px-3.5 py-2.5 transition-all cursor-pointer group flex flex-wrap sm:flex-nowrap items-center justify-between gap-3 ${isDraggingDoc
                  ? 'border-indigo-600 bg-indigo-100/70 dark:bg-indigo-900/50 scale-[1.005]'
                  : 'border-indigo-300/80 dark:border-indigo-500/30 hover:border-indigo-500 bg-white/70 dark:bg-gray-900/40 hover:bg-indigo-50/50'
                  }`}
              >
                <div className="flex items-center gap-2.5 min-w-0">
                  <div className="w-7 h-7 rounded-lg bg-indigo-100 dark:bg-indigo-600/20 border border-indigo-200 dark:border-indigo-500/30 flex items-center justify-center text-indigo-600 dark:text-indigo-400 shrink-0">
                    <FileSpreadsheet size={15} />
                  </div>
                  <div className="w-7 h-7 rounded-lg bg-sky-100 dark:bg-sky-600/20 border border-sky-200 dark:border-sky-500/30 flex items-center justify-center text-sky-600 dark:text-sky-400 shrink-0">
                    <Mail size={15} />
                  </div>
                  <h3 className="text-xs font-semibold text-slate-700 dark:text-gray-200 truncate">
                    {EXTRACTION.dropZoneIdlePrompt}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    fileInputRef.current?.click();
                  }}
                  disabled={isExtracting}
                  className="btn btn-secondary btn-sm font-semibold inline-flex items-center gap-1.5 text-xs shrink-0"
                >
                  <Paperclip size={13} /> Select Document
                </button>
              </div>
            ) : (
              <div className="min-w-0">
                <span className="sr-only">
                  <FileCheck size={13} />
                  Uploaded Documents ({uploadedFiles.length})
                </span>
                <span className="sr-only">{EXTRACTION.dropZoneIdlePrompt}</span>
                {uploadedFiles.map((file, idx) => (
                  <div
                    key={`${file.name}-${idx}`}
                    className={`flex items-center justify-between gap-2 px-3.5 py-2 rounded-xl bg-white dark:bg-gray-800 border shadow-xs transition-colors ${isDraggingDoc
                      ? 'border-indigo-600 bg-indigo-50/60 dark:bg-indigo-950/40'
                      : 'border-slate-200 dark:border-gray-700'
                      }`}
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      {file.name.endsWith('.eml') || file.name.endsWith('.msg') ? (
                        <Mail size={15} className="text-sky-600 dark:text-sky-400 shrink-0" />
                      ) : (
                        <FileText size={15} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                      )}
                      <p className="text-xs font-semibold text-slate-800 dark:text-gray-200 truncate" title={`${file.name} (${formatFileSize(file.size)})`}>
                        {file.name}
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          fileInputRef.current?.click();
                        }}
                        className="px-2.5 py-1 rounded-lg text-[11px] font-semibold text-indigo-600 hover:text-indigo-700 bg-indigo-50 hover:bg-indigo-100 dark:bg-indigo-950/60 dark:text-indigo-300 dark:hover:bg-indigo-900/60 border border-indigo-200 dark:border-indigo-800 transition-colors"
                        title="Replace document"
                      >
                        Replace
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveFile(idx);
                        }}
                        className="p-1.5 rounded-lg hover:bg-rose-50 dark:hover:bg-rose-950/40 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 transition-colors"
                        title="Remove file"
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Right (~25%): Extract Line Items with AI CTA */}
          <div>
            <button
              type="button"
              onClick={handleExtractFromFiles}
              disabled={isExtracting || uploadedFiles.length === 0}
              className="btn btn-primary btn-sm w-full justify-center font-bold inline-flex items-center gap-1.5 px-4 py-2.5 disabled:opacity-50 shadow-sm"
            >
              {isExtracting ? <Loader2 size={14} className="animate-spin" /> : <Sparkles size={14} />}
              <span>{isExtracting ? EXTRACTION.extractingButtonLabel : EXTRACTION.extractAction}</span>
            </button>
          </div>
        </div>

        {/* AI Extraction Outcome Banners */}
        {extractionSummary && (
          <div className="p-2.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/30 border border-emerald-200 dark:border-emerald-800/60 text-xs">
            <div className="font-bold text-emerald-800 dark:text-emerald-300 flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5">
                <Sparkles size={13} /> {EXTRACTION.extractionCompleteHeading}
              </span>
              <div className="inline-flex items-center gap-1.5">
                <span
                  data-testid="extraction-duration-badge"
                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-emerald-100 dark:bg-emerald-900/60 text-emerald-800 dark:text-emerald-200 text-[10px] font-semibold tabular-nums"
                >
                  <Clock size={10} />
                  {formatString(EXTRACTION.extractedDurationBadge, { seconds: extractionSummary.durationSeconds })}
                </span>
                <button
                  type="button"
                  onClick={() => setExtractionSummary(null)}
                  aria-label="Dismiss extraction summary"
                  title="Dismiss"
                  className="p-0.5 rounded text-emerald-700 hover:text-emerald-950 hover:bg-emerald-100 dark:text-emerald-300 dark:hover:text-white dark:hover:bg-emerald-900/60 transition-colors"
                >
                  <X size={13} />
                </button>
              </div>
            </div>
            <p className="text-[11px] text-emerald-900/80 dark:text-emerald-200 mt-0.5">
              {EXTRACTION.extractedSummaryLead}{' '}
              <strong>
                {formatString(EXTRACTION.extractedLineItemsCount, { accepted: extractionSummary.accepted })}
              </strong>{' '}
              {formatString(EXTRACTION.extractedSummaryTrail, {
                fileName: extractionSummary.fileName,
                seconds: extractionSummary.durationSeconds,
              })}
            </p>
          </div>
        )}

        {extractionError && (
          <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700/60 text-xs space-y-2">
            <div className="font-bold text-amber-900 dark:text-amber-300 flex items-center gap-1.5">
              <AlertCircle size={13} /> {EXTRACTION.fallbackTitle}
            </div>
            <p className="text-[11px] text-amber-900/90 dark:text-amber-200">{extractionError}</p>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={handleExtractFromFiles}
                disabled={isExtracting}
                className="btn btn-secondary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
              >
                {isExtracting ? <Loader2 size={13} className="animate-spin" /> : <RotateCcw size={13} />}
                <span>{isExtracting ? EXTRACTION.extractingLabel : EXTRACTION.retryAction}</span>
              </button>
              <button
                type="button"
                onClick={handleEnterManually}
                className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5 shadow-xs"
              >
                <Plus size={13} />
                <span>{EXTRACTION.manualEntryAction}</span>
              </button>
            </div>
          </div>
        )}
      </section>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* ROW 2 (~80% / ~20%): RFQ DETAILS & SUPPORTING DOCUMENTS         */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,4fr)_minmax(260px,1fr)] gap-4 items-stretch">
        <div className="min-w-0">
          {/* Card 1: 1. RFQ Details & Delivery Terms */}
          <section className="glass-panel p-4 rounded-xl space-y-3.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 dark:border-gray-800 pb-2.5">
              <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <FileText size={16} className="text-indigo-600 dark:text-indigo-400" />
                1. RFQ Details & Delivery Terms
              </h2>
              <button
                onClick={handleClearForm}
                type="button"
                className="btn btn-secondary btn-sm font-semibold inline-flex items-center gap-1.5 text-slate-600 hover:text-rose-600 dark:text-gray-300 dark:hover:text-rose-400 cursor-pointer self-end sm:self-auto"
              >
                <RotateCcw size={13} />
                <span>Clear Form</span>
              </button>
            </div>

            {/* Row 1: RFQ Title, Currency & Estimated Budget */}
            <div className="grid grid-cols-1 md:grid-cols-[2fr_1fr_1fr] gap-4 text-xs">
              <div>
                <label htmlFor="rfq-title" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {MODAL.titleLabel}
                  <RequiredMarker />
                </label>
                <input
                  id="rfq-title"
                  type="text"
                  required
                  aria-required
                  aria-invalid={!!formErrors.title}
                  value={form.title}
                  onChange={(e) => patchForm('title', e.target.value)}
                  placeholder={MODAL.titlePlaceholder}
                  maxLength={200}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500"
                />
                <FieldError message={formErrors.title} />
              </div>

              <CurrencySelectorFields
                selectId="rfq-currency"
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
                labelClassName="block font-semibold text-slate-700 dark:text-gray-300 mb-1"
                selectClassName="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white font-semibold focus:ring-2 focus:ring-indigo-500"
                onCurrencyChange={(nextCode) => patchForm('currency', nextCode)}
                onCurrencyNameChange={(nextName) => patchForm('currencyName', nextName)}
              />

              <div>
                <label htmlFor="rfq-budget" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {formatString(MODAL.budgetLabel, {
                    symbol:
                      form.currency === CUSTOM_CURRENCY_OPTION
                        ? CURRENCY.SYMBOL
                        : getCurrencySymbol(form.currency) || CURRENCY.SYMBOL,
                  })}{' '}
                  <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">({MODAL.optionalTag})</span>
                </label>
                <input
                  id="rfq-budget"
                  type="number"
                  step="any"
                  min={0}
                  inputMode="numeric"
                  value={form.estimatedBudget ?? ''}
                  onChange={(e) => patchForm('estimatedBudget', e.target.value === '' ? null : Number(e.target.value))}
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
                  placeholder="e.g. 500000"
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white mono font-semibold focus:ring-2 focus:ring-indigo-500"
                />
                <FieldError message={formErrors.estimatedBudget} />
              </div>
            </div>

            {/* Row 2: 3 Equal Columns — Pincode, Delivery Location, Target Delivery Date */}
            <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
              <div>
                <label htmlFor="rfq-pincode" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {MODAL.deliveryPincodeLabel}
                  <RequiredMarker />
                </label>
                <div className="relative">
                  <input
                    id="rfq-pincode"
                    type="text"
                    required
                    aria-required
                    aria-invalid={!!formErrors.deliveryPincode || !!pincodeError}
                    value={form.deliveryPincode}
                    onChange={(e) => patchForm('deliveryPincode', e.target.value)}
                    onBlur={handlePincodeBlur}
                    placeholder={MODAL.deliveryPincodePlaceholder}
                    maxLength={10}
                    className="w-full px-3 py-2 pr-20 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white mono font-semibold focus:ring-2 focus:ring-indigo-500"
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

              <div>
                <label htmlFor="rfq-location" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {MODAL.deliveryLocationLabel}
                  <RequiredMarker />
                </label>
                <input
                  id="rfq-location"
                  type="text"
                  required
                  aria-required
                  aria-invalid={!!formErrors.deliveryLocation}
                  value={form.deliveryLocation}
                  onChange={(e) => patchForm('deliveryLocation', e.target.value)}
                  placeholder={MODAL.deliveryLocationPlaceholder}
                  maxLength={200}
                  className="w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500"
                />
                <FieldError message={formErrors.deliveryLocation} />
              </div>

              <div>
                <label htmlFor="rfq-date" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {MODAL.targetDateLabel}
                  <RequiredMarker />
                </label>
                <input
                  id="rfq-date"
                  type="date"
                  required
                  aria-required
                  aria-invalid={!!formErrors.targetDeliveryDate}
                  min={new Date().toISOString().slice(0, 10)}
                  value={form.targetDeliveryDate}
                  onChange={(e) => patchForm('targetDeliveryDate', e.target.value)}
                  className="date-input-whole-field w-full px-3 py-2 rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-900 dark:text-white font-medium focus:ring-2 focus:ring-indigo-500"
                />
                <FieldError message={formErrors.targetDeliveryDate} />
              </div>
            </div>
          </section>
        </div>
        <div className="min-w-0">
          {/* Middle Card: Supporting Documents (OPTIONAL) */}
          <section className="glass-panel p-4 rounded-xl space-y-2.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs h-full flex flex-col justify-between">
            <label htmlFor="rfq-supporting-docs" className="block text-xs font-bold text-slate-900 dark:text-white">
              Supporting Documents <span className="text-[9px] font-bold uppercase tracking-wide text-slate-400">({MODAL.optionalTag})</span>
            </label>

            <button
              type="button"
              onClick={() => supportingDocsInputRef.current?.click()}
              disabled={isUploadingSupportingDocs}
              className="btn btn-secondary btn-sm w-full justify-center font-semibold inline-flex items-center gap-1.5 text-xs text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800 hover:bg-indigo-50 dark:hover:bg-indigo-950/30"
            >
              {isUploadingSupportingDocs ? (
                <Loader2 size={13} className="animate-spin text-indigo-600 dark:text-indigo-400" />
              ) : (
                <Paperclip size={13} />
              )}
              <span>{isUploadingSupportingDocs ? 'Uploading...' : 'Upload Supporting Documents'}</span>
            </button>
            <input
              ref={supportingDocsInputRef}
              id="rfq-supporting-docs"
              type="file"
              multiple
              accept={RFQ_DOCUMENT_LIMITS.SUPPORTED_EXTENSIONS}
              className="hidden"
              data-testid="rfq-supporting-docs-input"
              onChange={(e) => {
                if (e.target.files) {
                  void handleSupportingDocsSelected(e.target.files);
                }
                e.target.value = '';
              }}
            />

            <p className="text-[11px] text-slate-500 dark:text-gray-400">
              Attach drawings, specifications, technical sheets, or BOQs ({RFQ_DOCUMENT_LIMITS.SUPPORTED_EXTENSIONS.replace(/,/g, ', ')} up to {RFQ_DOCUMENT_LIMITS.MAX_FILE_SIZE_MB} MB each).
            </p>

            {supportingDocsError && (
              <div role="alert" className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-[11px] text-rose-700 dark:text-rose-300 flex items-center gap-2">
                <AlertCircle size={14} className="shrink-0 text-rose-600 dark:text-rose-400" />
                <span>{supportingDocsError}</span>
              </div>
            )}

            {form.attachments.length > 0 && (
              <div className="flex flex-wrap items-center gap-2 pt-1">
                {form.attachments.map((file) => (
                  <div key={file.id} className="relative group">
                    <button
                      type="button"
                      onClick={() => void handleOpenSupportingDoc(file)}
                      data-testid={`supporting-doc-icon-${file.id}`}
                      aria-label={`Open ${file.fileName}`}
                      title={`${file.fileName} (Click to open)`}
                      className="w-9 h-9 rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-50 dark:bg-gray-800/80 hover:border-indigo-400 hover:bg-indigo-50/70 dark:hover:bg-indigo-950/40 text-indigo-600 dark:text-indigo-400 flex items-center justify-center transition-colors cursor-pointer"
                    >
                      <FileText size={16} />
                    </button>
                    <div
                      role="tooltip"
                      className="pointer-events-none opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity absolute left-0 top-full mt-1.5 z-30 w-max max-w-[220px] px-2.5 py-1.5 rounded-lg bg-slate-900 text-white dark:bg-gray-800 shadow-lg border border-slate-700 text-left"
                    >
                      <span className="block text-[11px] font-semibold truncate">{file.fileName}</span>
                      <span className="block text-[10px] text-slate-300">
                        <span>{formatFileSize(file.size)}</span> · (Click to open)
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveSupportingDoc(file.id);
                      }}
                      aria-label={`Remove ${file.fileName}`}
                      title={`Remove ${file.fileName}`}
                      className="absolute -top-1.5 -right-1.5 w-4 h-4 rounded-full bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 flex items-center justify-center shadow-xs"
                    >
                      <X size={10} />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>
        </div>
      </div>

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* ROW 3 (100% FULL WIDTH): LINE ITEMS SPECIFICATION               */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* Card 2: 2. Line Items Specification + Pinned Bottom Action Bar */}
      <section ref={lineItemsSectionRef} className="glass-panel p-4 rounded-xl space-y-3.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs min-w-0 overflow-visible">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-100 dark:border-gray-800 pb-2.5">
          <h2 className="text-sm sm:text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <Sparkles size={16} className="text-indigo-600 dark:text-indigo-400" />
            2. Line Items Specification ({form.lineItems.length})
          </h2>

          <div className="flex items-center gap-2 flex-wrap">
            <button
              onClick={handleAutoCategorizeAll}
              disabled={isCategorizing || form.lineItems.length === 0}
              className="btn btn-secondary btn-sm text-indigo-600 dark:text-indigo-400 border-indigo-200 dark:border-indigo-800 flex items-center gap-1 font-semibold disabled:opacity-50"
            >
              {isCategorizing ? <Loader2 size={13} className="animate-spin" /> : <Sparkles size={13} />}
              {isCategorizing ? (categorizingProgress ? `Classifying (${categorizingProgress})...` : 'Classifying...') : 'Auto-Categorize All (AI)'}
            </button>
            <button
              type="button"
              onClick={handleAddLineItem}
              className="btn btn-primary btn-sm font-bold flex items-center gap-1 shadow-xs"
            >
              <Plus size={14} /> Add Line Item
            </button>
          </div>
        </div>

        <FieldError message={formErrors.lineItems} />

        {form.lineItems.length === 0 ? (
          <div className="p-8 text-center rounded-xl border-2 border-dashed border-slate-300 dark:border-gray-700 bg-slate-50/50 dark:bg-gray-900/40 space-y-3">
            <p className="text-sm font-medium text-slate-600 dark:text-gray-300">No line items added yet.</p>
            <button
              type="button"
              onClick={handleAddLineItem}
              className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5"
            >
              <Plus size={14} /> Add First Line Item
            </button>
          </div>
        ) : (
          <div
            ref={lineItemsTableContainerRef}
            data-testid="line-items-scroll-container"
            className="overflow-visible border border-slate-200 dark:border-gray-800 rounded-lg"
          >
            <table className="w-full table-fixed text-left text-xs">
              <colgroup>
                <col className="w-[24%]" />
                <col className="w-[20%]" />
                <col className="w-[9%]" />
                <col className="w-[9%]" />
                <col className="w-[16%]" />
                <col className="w-[16%]" />
                <col className="w-[6%]" />
              </colgroup>
              <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-gray-950 text-[10px] uppercase tracking-wide text-slate-500 dark:text-gray-400 border-b border-slate-200 dark:border-gray-800">
                <tr>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colItem}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colSpecs}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colQty}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colUnit}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colMajor}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 font-bold">{MODAL.colMinor}<RequiredMarker /></th>
                  <th className="px-2 py-2.5 text-center font-bold">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {form.lineItems.map((item) => {
                  const errors = lineItemErrors[item.id] || {};
                  return (
                    <tr key={item.id} className="hover:bg-slate-50/50 dark:hover:bg-gray-800/40 transition-colors">
                      {/* Item Name */}
                      <td className="px-2 py-2 align-top">
                        <ExpandableCellInput
                          label={MODAL.colItem}
                          value={item.itemName}
                          onChange={(val) => patchItem(item.id, { itemName: val })}
                          placeholder={MODAL.itemPlaceholder}
                          className="w-full min-w-0 box-border px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 font-medium focus:ring-2 focus:ring-indigo-500"
                        />
                        <FieldError message={errors.itemName} />
                      </td>

                      {/* Specs */}
                      <td className="px-2 py-2 align-top">
                        <ExpandableCellInput
                          label={MODAL.colSpecs}
                          required
                          invalid={!!errors.technicalSpecs}
                          value={item.technicalSpecs}
                          onChange={(val) => patchItem(item.id, { technicalSpecs: val })}
                          placeholder={MODAL.specsPlaceholder}
                          className="w-full min-w-0 box-border px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 focus:ring-2 focus:ring-indigo-500"
                        />
                        <FieldError message={errors.technicalSpecs} />
                      </td>

                      {/* Quantity */}
                      <td className="px-2 py-2 align-top">
                        <input
                          type="number"
                          min={1}
                          aria-label={MODAL.colQty}
                          value={item.quantity ?? ''}
                          onChange={(e) => {
                            const qtyVal = e.target.value === '' ? null : Number(e.target.value);
                            patchItem(item.id, {
                              quantity: qtyVal,
                              ...(qtyVal !== null && qtyVal > 0 && !item.unit ? { unit: 'Nos' } : {}),
                            });
                          }}
                          placeholder={MODAL.qtyPlaceholder}
                          style={{ textIndent: '0px' }}
                          className="w-full min-w-0 box-border px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-[#0F172A] dark:text-white caret-[#0F172A] dark:caret-white indent-0 mono font-semibold focus:ring-2 focus:ring-indigo-500"
                        />
                        <FieldError message={errors.quantity} />
                      </td>

                      {/* Unit */}
                      <td className="px-2 py-2 align-top">
                        <input
                          type="text"
                          aria-label={MODAL.colUnit}
                          aria-invalid={!!errors.unit}
                          title={`Allowed units: ${getAllowedUnitsForCategory(item.majorCategory, item.minorCategory).join(', ')}`}
                          value={item.unit}
                          onChange={(e) => patchItem(item.id, { unit: e.target.value })}
                          placeholder={MODAL.unitPlaceholder}
                          style={{ textIndent: '0px' }}
                          className="w-full min-w-0 box-border px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-[#0F172A] dark:text-white caret-[#0F172A] dark:caret-white indent-0 font-medium focus:ring-2 focus:ring-indigo-500"
                        />
                        <FieldError message={errors.unit} />
                      </td>

                      {/* Major Category */}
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
                          className="w-full min-w-0 box-border px-2 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 font-medium focus:ring-2 focus:ring-indigo-500"
                        >
                          <option value="">{MODAL.selectPlaceholder}</option>
                          <option value={ALL_CATEGORIES_OPTION}>All Categories</option>
                          {withStoredValue(taxonomyMajors(), item.majorCategory).map((major) => (
                            <option key={major} value={major}>
                              {major}
                            </option>
                          ))}
                        </select>
                        <FieldError message={errors.majorCategory} />
                      </td>

                      {/* Category */}
                      <td className="px-2 py-2 align-top">
                        <div className="w-full min-w-0 box-border">
                          <CategorySearchInput
                            label={MODAL.colMinor}
                            invalid={!!errors.minorCategory}
                            value={item.minorCategory}
                            options={withStoredValue(minorsFor(item.majorCategory), item.minorCategory)}
                            onChange={(minor) => patchItem(item.id, { minorCategory: minor })}
                            disabled={!item.majorCategory || item.majorCategory === ALL_CATEGORIES_OPTION}
                            placeholder={categoryFieldPlaceholder(item.majorCategory)}
                            className="w-full min-w-0"
                          />
                        </div>
                        <FieldError message={errors.minorCategory} />
                      </td>

                      {/* Delete */}
                      <td className="px-2 py-2 align-top text-center">
                        <button
                          type="button"
                          onClick={() => setForm(removeManualRFQLineItem(form, item.id))}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 dark:hover:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 transition-colors"
                          title="Remove line item"
                        >
                          <Trash2 size={15} />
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

      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* ROW 4 (100% FULL WIDTH): SOURCING MODE & INLINE VENDOR ROSTER   */}
      {/* ═══════════════════════════════════════════════════════════════ */}
      {/* Bottom-Right Card: 3. Select Sourcing Mode (2x2 Equal Rectangular Matrix) */}
      <section className="glass-panel p-4 rounded-xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs">
        <div className="border-b border-slate-100 dark:border-gray-800 pb-2.5">
          <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
            <CheckCircle2 size={16} className="text-indigo-600 dark:text-indigo-400" />
            3. Select Sourcing Mode
          </h2>
        </div>

        <div className="space-y-2.5">
          {/* Accessible Native Select for Screen Readers / Automated Test Querying */}
          <select
            id="sourcing-mode-select"
            data-testid="sourcing-mode-select"
            aria-label="Sourcing Mode"
            value={form.sourcingMode ?? ''}
            onChange={(e) => {
              const target = e.target.value as SourcingMode;
              if (!entitledModes.includes(target)) {
                setUpgradeModalTargetMode(target);
                setIsUpgradeModalOpen(true);
                return;
              }
              patchForm('sourcingMode', target);
            }}
            className="sr-only"
            tabIndex={-1}
          >
            <option value="" disabled>
              {MODAL.sourcingModePlaceholder}
            </option>
            {SOURCING_MODES.map((mode) => (
              <option
                key={mode.id}
                value={mode.id}
                data-testid={`mode-option-${mode.id}`}
              >
                {SOURCING_VERSION_LABELS[mode.id] || mode.shortLabel}
                {mode.id === 'mode_3' && !ENABLE_MODE_3 ? ` (${UI_STRINGS.sourcingModeVersions.comingSoonBadge})` : ''}
              </option>
            ))}
          </select>

          {/* 2x2 Equal Rectangular Matrix (No Descriptive Sub-Text) */}
          <div
            role="radiogroup"
            aria-label="Select Sourcing Version"
            className={`grid gap-2.5 ${(form.sourcingMode === 'mode_1' || form.sourcingMode === 'mode_2' || (form.sourcingMode === 'mode_3' && ENABLE_MODE_3)) ? 'grid-cols-1 lg:grid-cols-4' : 'grid-cols-2'}`}
          >
            {SOURCING_MODES.map((mode) => {
              const isSelected = form.sourcingMode === mode.id;
              const isEntitled = entitledModes.includes(mode.id as SourcingMode);
              const label = SOURCING_VERSION_LABELS[mode.id] || mode.shortLabel;
              const accessStatus = getSourcingModeAccessStatus(mode.id as SourcingMode, {
                subscriptionPlan: effectivePlan,
                remainingFreeRFQs: effectiveRemaining,
                unlimitedRfqAccess: hasUnlimitedAccess,
                account: activeBuyerAccount,
              });
              const accessNote = isEntitled ? formatSourcingModeAccessNote(accessStatus) : null;

              return (
                <button
                  key={mode.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  data-testid={`sourcing-mode-btn-${mode.id}`}
                  onClick={() => {
                    if (!isEntitled) {
                      setUpgradeModalTargetMode(mode.id as SourcingMode);
                      setIsUpgradeModalOpen(true);
                      return;
                    }
                    patchForm('sourcingMode', mode.id as SourcingMode);
                  }}
                  className={`min-h-[68px] p-2.5 rounded-xl text-left text-[11px] leading-snug font-semibold tracking-tight transition-all duration-150 flex items-start gap-2 border cursor-pointer select-none ${isSelected
                    ? 'bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-950 dark:text-white border-indigo-600 ring-1 ring-indigo-600/30 shadow-xs'
                    : !isEntitled
                      ? 'bg-slate-50 dark:bg-gray-800/60 text-slate-500 dark:text-gray-400 border-dashed border-slate-300 dark:border-gray-700 hover:border-amber-400 hover:text-amber-600 dark:hover:text-amber-400'
                      : 'bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-50 dark:hover:bg-gray-700/60 hover:border-slate-300 dark:hover:border-gray-600'
                    }`}
                >
                  <span data-testid={`mode-${mode.id}`} aria-hidden="true" className="contents">
                    <span
                      className={`mt-0.5 w-3.5 h-3.5 rounded-full border shrink-0 flex items-center justify-center ${isSelected
                        ? 'border-indigo-600 bg-white dark:bg-gray-900'
                        : 'border-slate-300 dark:border-gray-600 bg-white dark:bg-gray-900'
                        }`}
                    >
                      {isSelected && <span className="w-1.5 h-1.5 rounded-full bg-indigo-600" />}
                    </span>
                    <span className="flex flex-col items-start gap-1 min-w-0">
                      <span className="break-words">{label}</span>
                      {mode.id === 'mode_3' && !ENABLE_MODE_3 ? (
                        <span
                          data-testid="mode-3-coming-soon-badge"
                          className="badge badge-amber text-[9px] font-bold px-1.5 py-0.5 rounded-full inline-flex items-center gap-0.5 uppercase"
                        >
                          {UI_STRINGS.sourcingModeVersions.comingSoonBadge}
                        </span>
                      ) : !isEntitled ? (
                        <span className="badge badge-amber text-[9px] font-bold px-1.5 py-0.5 rounded-full inline-flex items-center gap-0.5">
                          <Sparkles size={9} />
                          Upgrade
                        </span>
                      ) : accessNote ? (
                        <span
                          data-testid={`mode-access-note-${mode.id}`}
                          className={`text-[10px] font-medium ${
                            accessStatus.reason === 'trial'
                              ? 'text-emerald-700 dark:text-emerald-400'
                              : 'text-slate-500 dark:text-gray-400'
                          }`}
                        >
                          {accessNote}
                        </span>
                      ) : null}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        <FieldError message={formErrors.sourcingMode} />
        {/* ── Mode 1: Private Approved Vendor Roster Preview ── */}
        {form.sourcingMode === 'mode_1' && (
          <div className="mt-5 rounded-2xl border border-blue-200 dark:border-blue-900/60 bg-blue-50/40 dark:bg-blue-950/20 p-5 space-y-4 animate-fade-in shadow-xs">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-blue-100 dark:border-blue-900/40 pb-3">
              <div className="flex items-center gap-2">
                <div className="p-1.5 rounded-lg bg-blue-600 text-white shadow-xs">
                  <Building2 size={16} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    <span>Mode 1: Buyer&apos;s Approved Vendor Roster</span>
                    <span className="badge badge-blue text-[10px] font-bold">
                      {activeReconciledVendors.filter((v) => isBuyerUploaded(v)).length} Suppliers Found
                    </span>
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
                    This RFQ will strictly be dispatched to your private, pre-approved supplier network below.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 flex-wrap sm:flex-nowrap shrink-0">
                <input
                  type="text"
                  placeholder="Filter vendors..."
                  value={mode1VendorSearch}
                  onChange={(e) => setMode1VendorSearch(e.target.value)}
                  className="text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-800 dark:text-gray-200 w-36 sm:w-44 focus:outline-none focus:ring-1 focus:ring-blue-500"
                />
                <button
                  type="button"
                  onClick={() => {
                    resetAddVendorForm();
                    setIsAddVendorModalOpen(true);
                  }}
                  className="btn btn-primary btn-xs py-1.5 px-3 font-bold flex items-center gap-1 shrink-0 cursor-pointer shadow-xs"
                >
                  <Plus size={13} />
                  <span>Add Vendor</span>
                </button>
                <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 bg-blue-100/70 dark:bg-blue-900/50 px-2.5 py-1.5 rounded-full border border-blue-200 dark:border-blue-800 shrink-0">
                  🔒 Private Roster Only
                </span>
              </div>
            </div>

            {(() => {
              const allMyVendors = activeReconciledVendors.filter((v) => isBuyerUploaded(v));
              if (allMyVendors.length === 0) {
                return (
                  <div className="p-6 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 space-y-2">
                    <Users size={28} className="mx-auto text-slate-400 opacity-60" />
                    <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Private Vendors Uploaded Yet</p>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-md mx-auto">
                      Please ingest your 1–3 Year Pre-Purchase Orders or add approved vendors in the Vendor Directory to auto-dispatch in Mode 1.
                    </p>
                  </div>
                );
              }

              const { signals: mode1Signals, rawSignals: mode1RawSignals, minorOnly: mode1MinorOnly } = extractRfqCategorySignals(form);
              const matchingVendors = (mode1Signals.length > 0 || mode1RawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  checkVendorRfqCategoryMatch(v, {
                    signals: mode1Signals,
                    rawSignals: mode1RawSignals,
                    minorOnly: mode1MinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : allMyVendors;
              const mismatchedVendors = (mode1Signals.length > 0 || mode1RawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  !checkVendorRfqCategoryMatch(v, {
                    signals: mode1Signals,
                    rawSignals: mode1RawSignals,
                    minorOnly: mode1MinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : [];

              let pool = allMyVendors;
              if (vendorCategoryFilterTab === 'matched') {
                pool = matchingVendors;
              } else if (vendorCategoryFilterTab === 'mismatched') {
                pool = mismatchedVendors;
              }

              const myVendors = mode1VendorSearch.trim()
                ? pool.filter((v) =>
                  v.name.toLowerCase().includes(mode1VendorSearch.toLowerCase()) ||
                  v.email?.toLowerCase().includes(mode1VendorSearch.toLowerCase()) ||
                  v.majorCategory?.toLowerCase().includes(mode1VendorSearch.toLowerCase())
                )
                : pool;

              const allIds = myVendors.map((v) => v.id).filter(Boolean);
              const allSelected = allIds.length > 0 && allIds.every((id) => selectedVendorIds.includes(id));
              const defaultSelectedIds = matchingVendors.map((v) => v.id).filter(Boolean);

              return (
                <div className="space-y-2.5">
                  {/* Category Filter Tabs & Toolbar */}
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-200/60 dark:border-gray-800 pb-2">
                    {mode1Signals.length > 0 && (
                      <div className="flex items-center gap-1 bg-slate-100 dark:bg-gray-800 p-0.5 rounded-lg text-[10px] font-semibold">
                        <button
                          type="button"
                          onClick={() => setVendorCategoryFilterTab('all')}
                          className={`px-2.5 py-1 rounded-md transition-all ${vendorCategoryFilterTab === 'all'
                            ? 'bg-white dark:bg-gray-900 text-blue-700 dark:text-blue-300 shadow-2xs font-bold'
                            : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                            }`}
                        >
                          All ({allMyVendors.length})
                        </button>
                        <button
                          type="button"
                          onClick={() => setVendorCategoryFilterTab('matched')}
                          className={`px-2.5 py-1 rounded-md transition-all ${vendorCategoryFilterTab === 'matched'
                            ? 'bg-white dark:bg-gray-900 text-emerald-700 dark:text-emerald-300 shadow-2xs font-bold'
                            : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                            }`}
                        >
                          Matched ({matchingVendors.length})
                        </button>
                        {mismatchedVendors.length > 0 && (
                          <button
                            type="button"
                            onClick={() => setVendorCategoryFilterTab('mismatched')}
                            className={`px-2.5 py-1 rounded-md transition-all flex items-center gap-1 ${vendorCategoryFilterTab === 'mismatched'
                              ? 'bg-white dark:bg-gray-900 text-amber-700 dark:text-amber-300 shadow-2xs font-bold'
                              : 'text-slate-600 dark:text-gray-400 hover:text-slate-900'
                              }`}
                          >
                            <span>⚠️ Category Mismatch ({mismatchedVendors.length})</span>
                          </button>
                        )}
                      </div>
                    )}

                    <div className="flex items-center justify-between sm:justify-end gap-2 flex-1 text-[11px]">
                      <div className="text-slate-500 dark:text-gray-400">
                        {renderRosterSelectionSummary(allMyVendors, matchingVendors, 'text-blue-600 dark:text-blue-400')}
                      </div>
                      <button
                        type="button"
                        onClick={() => {
                          const selectableIds = myVendors.filter((v) => {
                            if (mode1Signals.length === 0 && mode1RawSignals.length === 0) return true;
                            return checkVendorRfqCategoryMatch(v, {
                              signals: mode1Signals,
                              rawSignals: mode1RawSignals,
                              minorOnly: mode1MinorOnly,
                              majorCategory: form.majorCategory,
                              minorCategory: form.minorCategory,
                            }).isMatch;
                          }).map((v) => v.id).filter(Boolean);

                          setHasExplicitVendorSelection(true);
                          if (allSelected) {
                            setSelectedVendorIds([]);
                          } else {
                            setSelectedVendorIds(Array.from(new Set([...selectedVendorIds, ...selectableIds])));
                          }
                        }}
                        className="text-[11px] font-bold text-blue-600 dark:text-blue-400 hover:underline inline-flex items-center gap-1"
                      >
                        {allSelected ? <CheckSquare size={13} /> : <Square size={13} />}
                        <span>{allSelected ? 'Deselect All' : 'Select All Matched'}</span>
                      </button>
                    </div>
                  </div>

                  {myVendors.length === 0 ? (
                    <div className="p-6 text-center rounded-xl bg-white dark:bg-gray-900 border border-dashed border-slate-300 dark:border-gray-700 space-y-2">
                      <Users size={24} className="mx-auto text-slate-400 opacity-60" />
                      <p className="text-xs font-bold text-slate-700 dark:text-gray-300">
                        {vendorCategoryFilterTab === 'matched'
                          ? 'No Category-Matched Vendors in Roster'
                          : 'No Vendors Found'}
                      </p>
                      <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-sm mx-auto">
                        {vendorCategoryFilterTab === 'matched'
                          ? `No vendors in your approved roster match the RFQ category (${mode1Signals.join(', ') || 'selected'}). Switch to "All" or add a new vendor.`
                          : 'No vendors match your search or filter criteria.'}
                      </p>
                      {vendorCategoryFilterTab === 'matched' && allMyVendors.length > 0 && (
                        <button
                          type="button"
                          onClick={() => setVendorCategoryFilterTab('all')}
                          className="text-xs font-semibold text-blue-600 dark:text-blue-400 hover:underline inline-block mt-1"
                        >
                          View all {allMyVendors.length} private vendors →
                        </button>
                      )}
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 max-h-72 overflow-y-auto pr-1">
                      {myVendors.map((vendor, idx) => {
                        const rawMinor = vendor.minorCategories as string | string[] | undefined;
                        const minorList: string[] = Array.isArray(rawMinor)
                          ? rawMinor
                          : typeof rawMinor === 'string'
                            ? (rawMinor as string).split(',').map((s: string) => s.trim()).filter(Boolean)
                            : Array.isArray(vendor.vendorSelectedCategories)
                              ? vendor.vendorSelectedCategories
                              : [];

                        const matchResult = (mode1Signals.length > 0 || mode1RawSignals.length > 0)
                          ? checkVendorRfqCategoryMatch(vendor, {
                            signals: mode1Signals,
                            rawSignals: mode1RawSignals,
                            minorOnly: mode1MinorOnly,
                            majorCategory: form.majorCategory,
                            minorCategory: form.minorCategory,
                          })
                          : { isMatch: true };
                        const isCategoryMismatch = (mode1Signals.length > 0 || mode1RawSignals.length > 0) && !matchResult.isMatch;

                        const isSelectable = isRosterVendorSelectable(vendor, isCategoryMismatch);
                        const isSelected = isRosterVendorSelected({
                          vendor,
                          isCategoryMismatch,
                          hasExplicitSelection: hasExplicitVendorSelection,
                          selectedVendorIds,
                          defaultSelectedIds,
                        });
                        const { cardClass, checkboxClass } = getRosterVendorCardClasses({
                          isSelected,
                          isCategoryMismatch,
                          isSelectable,
                          accent: 'blue',
                        });

                        return (
                          <div
                            key={vendor.id || idx}
                            onClick={() => toggleRosterVendorSelection(vendor, isCategoryMismatch, defaultSelectedIds)}
                            className={`rounded-xl border p-3.5 space-y-2 transition-all ${cardClass}`}
                          >
                            <div className="flex items-start justify-between gap-1.5">
                              <div className="flex items-center gap-2 min-w-0">
                                <RosterVendorCheckbox
                                  isSelectable={isSelectable}
                                  isSelected={isSelected}
                                  checkboxClass={checkboxClass}
                                />
                                <span className="text-xs font-bold text-slate-900 dark:text-white truncate" title={vendor.name}>
                                  {vendor.name}
                                </span>
                              </div>
                              {isCategoryMismatch ? (
                                <span className="px-2 py-0.5 rounded text-[9px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-900/60 dark:text-amber-300 border border-amber-300 dark:border-amber-700 shrink-0">
                                  ⚠️ Category Mismatch
                                </span>
                              ) : (
                                <span className="badge badge-emerald text-[9px] font-bold shrink-0">
                                  Preferred
                                </span>
                              )}
                            </div>

                            <div className="space-y-1 text-[11px] text-slate-600 dark:text-gray-300">
                              {vendor.contactPerson && (
                                <div className="flex items-center gap-1.5 text-slate-700 dark:text-gray-300">
                                  <Users size={11} className="text-slate-400 shrink-0" />
                                  <span className="truncate">{vendor.contactPerson}</span>
                                </div>
                              )}
                              {vendor.email && (
                                <div className="flex items-center gap-1.5 text-slate-500 dark:text-gray-400">
                                  <Mail size={11} className="text-blue-500 shrink-0" />
                                  <span className="font-mono text-[10px] truncate">{vendor.email}</span>
                                </div>
                              )}
                              {vendor.phone && (
                                <div className="flex items-center gap-1.5 text-slate-500 dark:text-gray-400">
                                  <Phone size={11} className="text-emerald-500 shrink-0" />
                                  <span className="font-mono text-[10px]">{vendor.phone}</span>
                                </div>
                              )}
                            </div>

                            {/* Category Mismatch Warning & Update Button */}
                            {isCategoryMismatch ? (
                              <div className="pt-2 border-t border-amber-200/60 dark:border-amber-900/40 space-y-1.5">
                                <div className="text-[10px] text-amber-800 dark:text-amber-300 bg-amber-100/70 dark:bg-amber-950/40 p-2 rounded-lg border border-amber-200 dark:border-amber-900/50 space-y-0.5">
                                  <p className="font-bold flex items-center justify-between">
                                    <span>Registered Category:</span>
                                    <span className="text-amber-900 dark:text-amber-200">{vendor.majorCategory || 'None'}</span>
                                  </p>
                                  <p className="text-[9px] text-amber-700 dark:text-amber-400">
                                    Excluded from RFQ shortlist until details updated & verified.
                                  </p>
                                </div>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleSendCategoryUpdateEmail(vendor, mode1Signals);
                                  }}
                                  disabled={sendingCategoryEmailVendors.includes(vendor.id || vendor.email)}
                                  className="w-full py-1.5 px-2.5 rounded-lg text-[10px] font-bold bg-amber-600 hover:bg-amber-700 active:bg-amber-800 text-white flex items-center justify-center gap-1.5 transition-all shadow-xs cursor-pointer disabled:opacity-50"
                                  title="Send email requesting vendor to update their category"
                                >
                                  {sendingCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                    <>
                                      <Loader2 size={11} className="animate-spin" />
                                      <span>{UI_STRINGS.vendorCategoryUpdate.sendingButton}</span>
                                    </>
                                  ) : completedCategoryEmailVendors.includes(vendor.id || vendor.email) ? (
                                    <>
                                      <CheckCircle2 size={11} />
                                      <span>{UI_STRINGS.vendorCategoryUpdate.completedButton}</span>
                                    </>
                                  ) : (
                                    <>
                                      <Mail size={11} />
                                      <span>Send Email to Update Category</span>
                                    </>
                                  )}
                                </button>
                              </div>
                            ) : (
                              /* Category & Rating */
                              <div className="pt-2 border-t border-slate-100 dark:border-gray-800 space-y-1.5">
                                <div className="flex items-center justify-between text-[10px]">
                                  <span className="font-semibold text-blue-700 dark:text-blue-300 truncate max-w-[150px]">
                                    {vendor.majorCategory || 'General Industrial'}
                                  </span>
                                  <span className="text-amber-500 font-bold flex items-center gap-0.5 shrink-0">
                                    <Star size={10} className="fill-amber-400 text-amber-400" />
                                    <span>{vendor.rating || 4.5}</span>
                                  </span>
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
          <div className="mt-5 rounded-2xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50/40 dark:bg-emerald-950/20 p-5 space-y-4 animate-fade-in shadow-xs">
            {(() => {
              const allMyVendors = activeReconciledVendors.filter((v) => isBuyerUploaded(v));
              if (allMyVendors.length === 0) {
                return (
                  <div className="p-6 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 space-y-2">
                    <Users size={28} className="mx-auto text-slate-400 opacity-60" />
                    <p className="text-xs font-bold text-slate-700 dark:text-gray-300">No Approved Vendors Found</p>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-md mx-auto">
                      Please ingest your approved vendor directory or add vendors in the Vendor Directory to dispatch in Mode 2.
                    </p>
                  </div>
                );
              }

              const categorySignalSet = extractRfqCategorySignals(form);
              const { signals: rfqSignals, rawSignals: rfqRawSignals, minorOnly: rfqMinorOnly } = categorySignalSet;
              const matchingVendors = (rfqSignals.length > 0 || rfqRawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  checkVendorRfqCategoryMatch(v, {
                    signals: rfqSignals,
                    rawSignals: rfqRawSignals,
                    minorOnly: rfqMinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : allMyVendors;
              const mismatchedVendors = (rfqSignals.length > 0 || rfqRawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  !checkVendorRfqCategoryMatch(v, {
                    signals: rfqSignals,
                    rawSignals: rfqRawSignals,
                    minorOnly: rfqMinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : [];

              let pool = allMyVendors;
              if (mode2VendorCategoryFilterTab === 'matched') {
                pool = matchingVendors;
              } else if (mode2VendorCategoryFilterTab === 'mismatched') {
                pool = mismatchedVendors;
              }

              const myVendors = mode2VendorSearch.trim()
                ? pool.filter((v) =>
                  v.name.toLowerCase().includes(mode2VendorSearch.toLowerCase()) ||
                  v.email?.toLowerCase().includes(mode2VendorSearch.toLowerCase()) ||
                  v.majorCategory?.toLowerCase().includes(mode2VendorSearch.toLowerCase()) ||
                  (v.contactPerson || '').toLowerCase().includes(mode2VendorSearch.toLowerCase())
                )
                : pool;

              const allIds = myVendors.map((v) => v.id).filter(Boolean);
              const allSelected = allIds.length > 0 && allIds.every((id) => selectedVendorIds.includes(id));
              const defaultSelectedIds = matchingVendors.map((v) => v.id).filter(Boolean);

              return (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-emerald-100 dark:border-emerald-900/40 pb-3">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded-lg bg-emerald-600 text-white shadow-xs">
                        <Sparkles size={16} />
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                          <span>Mode 2: Hybrid Sourcing Pool</span>
                          <span className="badge badge-emerald text-[10px] font-bold">
                            {matchingVendors.length} Hybrid Suppliers Matched
                          </span>
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
                          Dispatches to your approved internal roster below + automatically matched Procucev verified network suppliers in the background.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowAiInfo(!showAiInfo)}
                        className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300 hover:text-emerald-900 dark:hover:text-emerald-100 bg-emerald-100/80 dark:bg-emerald-900/60 px-3 py-1 rounded-full border border-emerald-200 dark:border-emerald-800 transition-colors cursor-pointer"
                        title="Learn how AI categorizes and matches suppliers"
                      >
                        <Info size={13} />
                        <span>AI Matching Criteria</span>
                      </button>
                    </div>
                  </div>

                  {/* AI Matching Info Panel */}
                  {showAiInfo && (
                    <div className="p-4 rounded-xl bg-white dark:bg-gray-900 border border-emerald-200 dark:border-emerald-800/60 text-slate-800 dark:text-gray-200 space-y-3 animate-fade-in shadow-xs">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 font-bold text-xs text-emerald-800 dark:text-emerald-200">
                          <Sparkles size={15} className="text-emerald-600 dark:text-emerald-400" />
                          <span>How QUA AI Categorizes Line Items & Matches Suppliers</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setShowAiInfo(false)}
                          className="text-[10px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                        >
                          ✕ Close
                        </button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11px] leading-relaxed">
                        <div className="p-2.5 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                          <strong className="text-emerald-800 dark:text-emerald-300 block mb-1">1. BOQ & Line-Item Classification</strong>
                          Extracts items and maps keywords against our 280+ standard industrial category taxonomy.
                        </div>
                        <div className="p-2.5 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                          <strong className="text-emerald-800 dark:text-emerald-300 block mb-1">2. Multi-Signal Supplier Scoring</strong>
                          Matches vendor primary capabilities, registered categories, and historical PO delivery records.
                        </div>
                        <div className="p-2.5 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                          <strong className="text-emerald-800 dark:text-emerald-300 block mb-1">3. ≥80% Relevance Threshold</strong>
                          Ensures only verified suppliers with direct capability overlap receive RFQ invitations.
                        </div>
                        <div className="p-2.5 rounded-lg bg-emerald-50/60 dark:bg-emerald-950/40 border border-emerald-100 dark:border-emerald-900/40">
                          <strong className="text-emerald-800 dark:text-emerald-300 block mb-1">4. Category Benchmarking</strong>
                          Evaluates vendor reliability ratings, location proximity, and verified product specifications.
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Category Filter Tabs & Toolbar */}
                  {renderPrivateVendorRosterPanel({
                    allMyVendors,
                    matchingVendors,
                    mismatchedVendors,
                    rfqSignals,
                    rfqRawSignals,
                    rfqMinorOnly,
                    searchValue: mode2VendorSearch,
                    onSearchChange: setMode2VendorSearch,
                    filterTab: mode2VendorCategoryFilterTab,
                    onFilterTabChange: setMode2VendorCategoryFilterTab,
                    accent: 'emerald',
                  })}
                </>
              );
            })()}
          </div>
        )}

        {/* ── Mode 3: Coming Soon State (When Feature Flag Disabled) ── */}
        {form.sourcingMode === 'mode_3' && !ENABLE_MODE_3 && (
          <div
            data-testid="mode-3-coming-soon-panel"
            className="mt-5 rounded-2xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 p-6 text-center space-y-3 animate-fade-in shadow-xs"
          >
            <div className="mx-auto w-12 h-12 rounded-2xl bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 flex items-center justify-center shadow-xs">
              <Clock size={24} />
            </div>
            <div className="space-y-1">
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {UI_STRINGS.sourcingModeVersions.mode3ComingSoonTitle}
              </h3>
              <p className="text-xs text-slate-600 dark:text-gray-300 max-w-lg mx-auto">
                {UI_STRINGS.sourcingModeVersions.mode3ComingSoonDescription}
              </p>
            </div>
            <div className="pt-1 flex items-center justify-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-amber-100 dark:bg-amber-900/50 text-amber-800 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                <Sparkles size={13} />
                {UI_STRINGS.sourcingModeVersions.mode3ComingSoonTag}
              </span>
            </div>
          </div>
        )}

        {/* ── Mode 3: Autonomous Sourcing & Double-Blind Verification Protocol (Version 3) ── */}
        {form.sourcingMode === 'mode_3' && ENABLE_MODE_3 && (
          <div className="mt-5 rounded-2xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/40 dark:bg-indigo-950/20 p-5 space-y-4 animate-fade-in shadow-xs">
            {(() => {
              const allMyVendors = activeReconciledVendors.filter(isBuyerUploaded);
              const categorySignalSet = extractRfqCategorySignals(form);
              const { signals: rfqSignals, rawSignals: rfqRawSignals, minorOnly: rfqMinorOnly } = categorySignalSet;
              const lineItemMinors = Array.from(
                new Set(
                  (form.lineItems || [])
                    .map((it) => it.minorCategory?.trim())

                    .filter(Boolean) as string[]
                )
              );

              const matchingVendors = (rfqSignals.length > 0 || rfqRawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  checkVendorRfqCategoryMatch(v, {
                    signals: rfqSignals,
                    rawSignals: rfqRawSignals,
                    minorOnly: rfqMinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : allMyVendors;
              const mismatchedVendors = (rfqSignals.length > 0 || rfqRawSignals.length > 0)
                ? allMyVendors.filter((v) =>
                  !checkVendorRfqCategoryMatch(v, {
                    signals: rfqSignals,
                    rawSignals: rfqRawSignals,
                    minorOnly: rfqMinorOnly,
                    majorCategory: form.majorCategory,
                    minorCategory: form.minorCategory,
                  }).isMatch
                )
                : [];

              return (
                <>
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-indigo-100 dark:border-indigo-900/40 pb-3">
                    <div className="flex items-center gap-2">
                      <div className="p-1.5 rounded-lg bg-indigo-600 text-white shadow-xs">
                        <ShieldCheck size={16} />
                      </div>
                      <div>
                        <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                          <span>Mode 3: Autonomous Sourcing & Double-Blind Verification Protocol</span>
                          <span className="badge badge-indigo text-[10px] font-bold">
                            {allMyVendors.length} Private Suppliers
                          </span>
                        </h3>
                        <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
                          Autonomous AI sourcing and evaluation protocol. Your corporate identity remains 100% confidential.
                        </p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <button
                        type="button"
                        onClick={() => setShowAiInfo(!showAiInfo)}
                        className="inline-flex items-center gap-1.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 hover:text-indigo-900 dark:hover:text-indigo-100 bg-indigo-100/80 dark:bg-indigo-900/60 px-3 py-1 rounded-full border border-indigo-200 dark:border-indigo-800 transition-colors cursor-pointer"
                        title="Learn how AI categorizes and matches suppliers"
                      >
                        <Info size={13} />
                        <span>AI Matching Criteria</span>
                      </button>
                      <span className="text-[10px] font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-100/70 dark:bg-indigo-900/50 px-2.5 py-1 rounded-full border border-indigo-200 dark:border-indigo-800 shrink-0">
                        🛡️ Double-Blind Active
                      </span>
                    </div>
                  </div>

                  {/* AI Matching Info Panel */}
                  {showAiInfo && (
                    <div className="p-4 rounded-xl bg-white dark:bg-gray-900 border border-indigo-200 dark:border-indigo-800/60 text-slate-800 dark:text-gray-200 space-y-3 animate-fade-in shadow-xs">
                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2 font-bold text-xs text-indigo-800 dark:text-indigo-200">
                          <Sparkles size={15} className="text-indigo-600 dark:text-indigo-400" />
                          <span>How QUA AI Categorizes Line Items & Matches Suppliers for Double-Blind Evaluation</span>
                        </div>
                        <button
                          type="button"
                          onClick={() => setShowAiInfo(false)}
                          className="text-[10px] font-bold text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
                        >
                          ✕ Close
                        </button>
                      </div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-[11px] leading-relaxed">
                        <div className="p-2.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                          <strong className="text-indigo-800 dark:text-indigo-300 block mb-1">1. BOQ & Line-Item Classification</strong>
                          Extracts items and maps keywords against our 280+ standard industrial category taxonomy.
                        </div>
                        <div className="p-2.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                          <strong className="text-indigo-800 dark:text-indigo-300 block mb-1">2. Multi-Signal Supplier Scoring</strong>
                          Matches vendor primary capabilities, registered categories, and historical PO delivery records.
                        </div>
                        <div className="p-2.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                          <strong className="text-indigo-800 dark:text-indigo-300 block mb-1">3. ≥80% Relevance Threshold</strong>
                          Ensures only verified suppliers with direct capability overlap receive RFQ invitations.
                        </div>
                        <div className="p-2.5 rounded-lg bg-indigo-50/60 dark:bg-indigo-950/40 border border-indigo-100 dark:border-indigo-900/40">
                          <strong className="text-indigo-800 dark:text-indigo-300 block mb-1">4. Double-Blind Confidentiality Protocol</strong>
                          Supplier capability invites are anonymized; buyer identity is withheld until qualification.
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Explanatory banner */}
                  <div className="p-3.5 rounded-xl bg-indigo-100/50 dark:bg-indigo-950/40 border border-indigo-200 dark:border-indigo-800/60 text-[11px] text-indigo-950 dark:text-indigo-200 space-y-1">
                    <div className="font-bold flex items-center gap-1.5 text-indigo-900 dark:text-indigo-300">
                      <ShieldCheck size={14} />
                      <span>Evaluation-First Protocol Active</span>
                    </div>
                    <p>
                      The RFQ will be routed to your private approved roster. Suppliers will undergo double-blind qualification evaluation while your corporate identity remains 100% confidential.
                    </p>
                  </div>

                  {/* Buyer Approved Roster */}
                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <h4 className="text-xs font-bold text-slate-800 dark:text-gray-200 flex items-center gap-1.5">
                        <Users size={13} className="text-indigo-600 dark:text-indigo-400" />
                        <span>Buyer Approved Suppliers (Double-Blind Protocol)</span>
                      </h4>
                      <span className="text-[10px] text-indigo-700 dark:text-indigo-300 font-semibold">
                        {allMyVendors.length} Suppliers
                      </span>
                    </div>

                    {allMyVendors.length === 0 ? (
                      <div className="p-3.5 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[11px] text-slate-500">
                        No private vendors found — please add vendors in your directory.
                      </div>
                    ) : (
                      renderPrivateVendorRosterPanel({
                        allMyVendors,
                        matchingVendors,
                        mismatchedVendors,
                        rfqSignals,
                        rfqRawSignals,
                        rfqMinorOnly,
                        searchValue: mode3VendorSearch,
                        onSearchChange: setMode3VendorSearch,
                        filterTab: mode3VendorCategoryFilterTab,
                        onFilterTabChange: setMode3VendorCategoryFilterTab,
                        accent: 'indigo',
                        showEvaluationBadges: true,
                        testIdPrefix: 'mode3-private-roster',
                      })
                    )}
                  </div>

                  {/* ── Top-50 Procucev Network Vendors (4-tier round-robin, 10 at a time) ── */}
                  <div className="space-y-2 pt-1" data-testid="procucev-v3-panel">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <h4 className="text-xs font-bold text-slate-800 dark:text-gray-200 flex items-center gap-1.5">
                        <Sparkles size={13} className="text-indigo-600 dark:text-indigo-400" />
                        <span>Top Procucev Network Vendors</span>
                      </h4>
                      {procucevV3Ranked.length > 0 && (
                        <div className="flex items-center gap-3 text-[11px]">
                          <span data-testid="procucev-v3-counter" className="font-semibold text-slate-600 dark:text-gray-300">
                            Showing {Math.min(procucevV3VisibleCount, procucevV3Ranked.length)} of {procucevV3Ranked.length} vendors
                          </span>
                          <span className="font-semibold text-indigo-600 dark:text-indigo-400">
                            {selectedProcucevV3Ids.length} of {procucevV3Ranked.length} selected
                          </span>
                          <button
                            type="button"
                            data-testid="procucev-v3-select-all"
                            onClick={toggleAllProcucevV3}
                            className="font-bold text-indigo-600 dark:text-indigo-400 hover:underline"
                          >
                            {procucevV3AllSelected ? 'Deselect all' : 'Select all'}
                          </button>
                        </div>
                      )}
                    </div>

                    {/* Mode 3 Procucev Network Dispatch / Evaluation Policy */}
                    <div
                      className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-3.5 py-2.5 rounded-xl border border-indigo-200/80 dark:border-indigo-900/60 bg-white dark:bg-gray-900/80 shadow-2xs"
                      data-testid="mode3-dispatch-policy-section"
                    >
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-100 flex items-center gap-1.5 shrink-0">
                        <ShieldCheck size={14} className="text-indigo-600 dark:text-indigo-400" />
                        Procucev Network Evaluation Policy
                      </span>
                      <div
                        className="flex flex-wrap items-center gap-2"
                        role="radiogroup"
                        aria-label="Procucev Network Evaluation Policy"
                      >
                        <label
                          data-testid="mode3-policy-direct"
                          className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 cursor-pointer transition-colors ${
                            form.mode3ProcucevDispatchPolicy !== MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
                              ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                              : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                          }`}
                        >
                          <input
                            type="radio"
                            name="mode3-procucev-dispatch-policy"
                            value={MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE}
                            checked={form.mode3ProcucevDispatchPolicy !== MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                            onChange={() =>
                              patchForm('mode3ProcucevDispatchPolicy', MODE3_DISPATCH_POLICY.DIRECT_SEND_AND_EVALUATE)
                            }
                            className="h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
                          />
                          <span className="text-xs font-semibold">Direct Send &amp; Evaluate</span>
                        </label>
                        <label
                          data-testid="mode3-policy-evaluate-first"
                          className={`inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 cursor-pointer transition-colors ${
                            form.mode3ProcucevDispatchPolicy === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND
                              ? 'border-indigo-600 bg-indigo-50/80 dark:bg-indigo-950/40 text-indigo-900 dark:text-indigo-200'
                              : 'border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-gray-200 hover:border-slate-300'
                          }`}
                        >
                          <input
                            type="radio"
                            name="mode3-procucev-dispatch-policy"
                            value={MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                            checked={form.mode3ProcucevDispatchPolicy === MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND}
                            onChange={() =>
                              patchForm('mode3ProcucevDispatchPolicy', MODE3_DISPATCH_POLICY.EVALUATE_AND_SEND)
                            }
                            className="h-3.5 w-3.5 text-indigo-600 focus:ring-indigo-500"
                          />
                          <span className="text-xs font-semibold">Evaluate &amp; Send (Score &gt; {MODE3_MIN_EVAL_SCORE}%)</span>
                        </label>
                      </div>
                    </div>

                    {procucevV3Loading ? (
                      <div className="p-3.5 text-center text-[11px] text-slate-400 dark:text-gray-500">
                        Ranking Procucev network vendors…
                      </div>
                    ) : procucevV3Error ? (
                      <div
                        role="alert"
                        data-testid="procucev-v3-error"
                        className="p-3.5 text-center rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-[11px] text-rose-700 dark:text-rose-300"
                      >
                        {procucevV3Error}
                      </div>
                    ) : procucevV3Ranked.length === 0 ? (
                      <div className="p-3.5 text-center rounded-xl bg-white dark:bg-gray-900/60 border border-slate-200 dark:border-gray-800 text-[11px] text-slate-500">
                        No Procucev network vendors matched this RFQ&apos;s minor category yet.
                      </div>
                    ) : (
                      <>
                        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                          {visibleProcucevV3Candidates.map((r, i) => {
                            const isSelected = selectedProcucevV3Ids.includes(r.vendor.id);
                            const vMeta = r.vendor as {
                              matchType?: string;
                              matchedExactCount?: number;
                              matchedBucketCategory?: string;
                              matchedCategoryBucket?: string;
                            };
                            const isMajorFallback = vMeta.matchType === 'major_fallback';
                            const isExactMatchType = vMeta.matchType === 'exact' || !vMeta.matchType;
                            const exactMatchedCount =
                              typeof vMeta.matchedExactCount === 'number' && Number.isFinite(vMeta.matchedExactCount)
                                ? vMeta.matchedExactCount
                                : r.matchedCategories.length;
                            const totalRfqCatCount = Math.max(lineItemMinors.length, exactMatchedCount, 1);
                            const matchLabel = isMajorFallback
                              ? 'Broader Category Match'
                              : isExactMatchType && (totalRfqCatCount === 1 || exactMatchedCount === totalRfqCatCount)
                                ? 'Exact Match'
                                : exactMatchedCount > 0 && totalRfqCatCount > exactMatchedCount
                                  ? `Matches ${exactMatchedCount}/${totalRfqCatCount} categories`
                                  : 'Broader Category Match';
                            return (
                              <button
                                type="button"
                                key={r.vendor.id || i}
                                data-testid="procucev-v3-vendor"
                                aria-pressed={isSelected}
                                onClick={() => toggleProcucevV3(r.vendor.id)}
                                className={`text-left p-3 rounded-xl border space-y-1.5 shadow-2xs transition-colors ${isSelected
                                  ? 'bg-indigo-50 dark:bg-indigo-950/50 border-indigo-400 dark:border-indigo-600'
                                  : 'bg-white dark:bg-gray-900 border-indigo-200/70 dark:border-indigo-900/50 hover:border-indigo-300'
                                  }`}
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="flex items-center gap-1.5 min-w-0">
                                    <span
                                      className={`w-4 h-4 rounded border flex items-center justify-center shrink-0 ${isSelected ? 'bg-indigo-600 border-indigo-600 text-white' : 'border-slate-300 dark:border-gray-600'
                                        }`}
                                    >
                                      {isSelected && <Check size={11} />}
                                    </span>
                                    {/* Double-blind: the vendor's name and sourcing
                                      category are shown, not its contact details. */}
                                    <span className="text-xs font-bold text-slate-900 dark:text-white truncate">{r.vendor.name}</span>
                                  </span>
                                  <span className="badge badge-indigo text-[8px] font-bold shrink-0">#{i + 1}</span>
                                </div>
                                <div className="flex items-center gap-1.5 flex-wrap">
                                  {(() => {
                                    const displayCat =
                                      vMeta.matchedBucketCategory ||
                                      vMeta.matchedCategoryBucket ||
                                      r.matchedMinorCategory ||
                                      (r.hasMinorMatch ? lineItemMinors[0] : null) ||
                                      r.vendor.majorCategory ||
                                      r.matchedCategories[0] ||
                                      'General Industrial';
                                    return (
                                      <span
                                        data-testid="procucev-v3-vendor-category"
                                        className="text-[9px] font-semibold px-1.5 py-0.5 rounded bg-indigo-100/70 dark:bg-indigo-900/50 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-800 truncate max-w-full"
                                        title={displayCat}
                                      >
                                        {displayCat}
                                      </span>
                                    );
                                  })()}
                                </div>
                              {canViewVendorContacts && (
                                <div className="space-y-0.5 text-[10px] text-slate-500 dark:text-gray-400">
                                  {r.vendor.contactPerson && (
                                    <div className="flex items-center gap-1 text-slate-700 dark:text-gray-300 truncate">
                                      <Users size={10} className="text-slate-400 shrink-0" />
                                      <span className="truncate">{r.vendor.contactPerson}</span>
                                    </div>
                                  )}
                                  {r.vendor.email && (
                                    <div className="flex items-center gap-1 truncate">
                                      <Mail size={10} className="text-blue-500 shrink-0" />
                                      <span className="font-mono truncate">{r.vendor.email}</span>
                                    </div>
                                  )}
                                  {r.vendor.phone && (
                                    <div className="flex items-center gap-1 truncate">
                                      <Phone size={10} className="text-emerald-500 shrink-0" />
                                      <span className="font-mono">{r.vendor.phone}</span>
                                    </div>
                                  )}
                                </div>
                              )}
                              <div className="flex items-center gap-2 text-[10px] text-slate-500 dark:text-gray-400">
                                <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                                  {matchLabel}
                                </span>
                                <span aria-hidden="true">·</span>
                                <span className="truncate">{r.locationReason}</span>
                              </div>
                            </button>
                          );
                        })}
                        </div>
                        {procucevV3VisibleCount < procucevV3Ranked.length && (
                          <button
                            type="button"
                            data-testid="procucev-v3-load-more"
                            onClick={() =>
                              setProcucevV3VisibleCount((prev) =>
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
                  </div>
                </>
              );
            })()}
          </div>
        )}
      </section>

      {submitError && (
        <p role="alert" className="flex items-start gap-2 p-3 rounded-xl bg-rose-50 dark:bg-rose-950/30 border border-rose-200 dark:border-rose-900 text-rose-800 dark:text-rose-300 text-xs">
          <AlertCircle size={15} className="mt-0.5 shrink-0" />
          <span>{submitError}</span>
        </p>
      )}

      {/* Pinned Bottom Action Bar (No Cancel Button) */}
      <div className="flex items-center justify-between w-full mt-4 pt-4 border-t border-slate-200 dark:border-slate-800">
        <button
          onClick={handleClearForm}
          disabled={isDispatching}
          type="button"
          className="btn btn-secondary font-semibold inline-flex items-center gap-1.5 text-slate-600 hover:text-rose-600 dark:text-gray-300 dark:hover:text-rose-400 cursor-pointer"
        >
          <RotateCcw size={14} />
          <span>Clear Form</span>
        </button>

        {isQuotaExhausted ? (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => patchForm('sourcingMode', 'mode_0')}
              className="btn btn-secondary text-emerald-700 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 hover:bg-emerald-100 font-bold inline-flex items-center gap-1.5 px-4 py-2 text-xs shadow-xs cursor-pointer"
            >
              <Zap size={14} className="fill-current" />
              <span>{EXTRACTION.useV0Action}</span>
            </button>
            <a
              href="/buyer/subscription-center"
              onClick={(e) => {
                e.preventDefault();
                setUpgradeModalTargetMode(form.sourcingMode === null || form.sourcingMode === 'mode_0' ? 'mode_1' : form.sourcingMode);
                setIsUpgradeModalOpen(true);
              }}
              className="btn btn-primary font-black flex items-center gap-2 px-5 py-2 shadow-md hover:shadow-lg cursor-pointer"
            >
              <Sparkles size={16} />
              <span>Please Upgrade Your Plan</span>
              <ArrowRight size={16} />
            </a>
          </div>
        ) : (
          <button
            type="button"
            onClick={handleSubmit}
            disabled={isDispatching || (form.sourcingMode === 'mode_3' && !ENABLE_MODE_3)}
            className="btn btn-primary font-black flex items-center gap-2 px-6 py-2.5 shadow-md hover:shadow-lg disabled:opacity-50 cursor-pointer disabled:cursor-not-allowed"
            title={
              form.sourcingMode === 'mode_3' && !ENABLE_MODE_3
                ? UI_STRINGS.sourcingModeVersions.mode3DisabledButtonTooltip
                : undefined
            }
          >
            {isDispatching ? (
              <>
                <Loader2 size={16} className="animate-spin" />
                <span>Creating & Dispatching RFQ...</span>
              </>
            ) : (
              <>
                <span>Create RFQ</span>
                <ArrowRight size={16} />
              </>
            )}
          </button>
        )}
      </div>

      {/* ── Supporting Document Preview Modal ── */}
      {previewAttachment && (
        <div
          onClick={createBackdropClickHandler(() => closeAttachmentPreview(), null)}
          className="modal-overlay !z-[1200] fixed inset-0 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4"
        >
          <div className="w-full max-w-3xl bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 overflow-hidden flex flex-col max-h-[85vh]">
            <div className="flex items-center justify-between px-4 py-3 border-b border-slate-200 dark:border-gray-800">
              <div className="flex items-center gap-2 min-w-0">
                <FileText size={16} className="text-indigo-600 dark:text-indigo-400 shrink-0" />
                <span className="text-xs sm:text-sm font-bold truncate">{previewAttachment.file.fileName}</span>
              </div>
              <button
                type="button"
                onClick={closeAttachmentPreview}
                aria-label="Close document preview"
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800"
              >
                <X size={16} />
              </button>
            </div>
            <div className="p-4 flex-1 overflow-auto min-h-[300px] flex items-center justify-center">
              {previewAttachment.status === 'loading' && (
                <div className="flex items-center gap-2 text-xs text-slate-500">
                  <Loader2 size={16} className="animate-spin text-indigo-600" />
                  <span>Loading document preview...</span>
                </div>
              )}
              {previewAttachment.status === 'error' && (
                <div className="text-center space-y-2 text-xs text-rose-600 dark:text-rose-400">
                  <AlertCircle size={24} className="mx-auto" />
                  <p>{previewAttachment.errorMessage}</p>
                </div>
              )}
              {previewAttachment.status === 'ready' && previewAttachment.objectUrl && (
                <iframe
                  title={previewAttachment.file.fileName}
                  src={previewAttachment.objectUrl}
                  className="w-full h-[65vh] rounded-lg border border-slate-200 dark:border-gray-700"
                />
              )}
              {previewAttachment.status === 'ready' && !previewAttachment.objectUrl && (
                <p className="text-xs text-slate-500">Document loaded: {previewAttachment.file.fileName}</p>
              )}
            </div>
          </div>
        </div>
      )}

      {/* ── Inline Add Vendor Modal for Mode 1 Roster ── */}
      {isAddVendorModalOpen && (
        <div className="modal-overlay !z-[1100]">
          <div className="modal-content max-w-lg p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 animate-fade-in flex flex-col max-h-[90vh]">
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-gray-800">
              <div className="flex items-center gap-2">
                <div className="p-2 rounded-xl bg-blue-50 dark:bg-blue-950 text-blue-600 dark:text-blue-400">
                  <Plus size={18} />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">Add Approved Vendor</h3>
                  <p className="text-[11px] text-slate-500 dark:text-gray-400">
                    Add a vendor you deal with directly — added to your private vendor roster.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsAddVendorModalOpen(false)}
                disabled={isSubmittingVendor}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-40 cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <form onSubmit={handleAddVendorSubmit} className="overflow-y-auto my-3 space-y-3 pr-1 text-xs">
              <div>
                <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  Company Name <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  placeholder="e.g. Ashok Industries"
                  value={vendorFormName}
                  onChange={(e) => setVendorFormName(e.target.value)}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    Contact Person Name <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. John Doe"
                    value={vendorFormContactPerson}
                    onChange={(e) => setVendorFormContactPerson(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    Phone <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="tel"
                    required
                    placeholder="e.g. 9000000001"
                    value={vendorFormPhone}
                    onChange={(e) => setVendorFormPhone(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                  />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  Email <span className="text-rose-500">*</span>
                </label>
                <input
                  type="email"
                  required
                  placeholder="e.g. contact@example.com"
                  value={vendorFormEmail}
                  onChange={(e) => setVendorFormEmail(e.target.value)}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                />
              </div>

              <div>
                <label htmlFor="ingestion-vendor-division" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  {UI_STRINGS.vendorCategorySelect.divisionLabel} <span className="text-rose-500">*</span>
                </label>
                <select
                  id="ingestion-vendor-division"
                  aria-label={UI_STRINGS.vendorCategorySelect.divisionLabel}
                  required
                  value={vendorFormMajorCategory}
                  onChange={(e) => {
                    setVendorFormMajorCategory(e.target.value);
                    setVendorFormMinorCategories([]);
                  }}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                >
                  <option value="">{UI_STRINGS.vendorCategorySelect.divisionSelectPlaceholderIngestion}</option>
                  {taxonomyMajors().map((cat) => (
                    <option key={cat} value={cat}>
                      {cat}
                    </option>
                  ))}
                </select>
              </div>

              {vendorFormMajorCategory && minorsFor(vendorFormMajorCategory).length > 0 && (
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    Category
                  </label>
                  <select
                    value={vendorFormMinorCategories[0] || ''}
                    onChange={(e) => {
                      const val = e.target.value;
                      setVendorFormMinorCategories(val ? [val] : []);
                    }}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                  >
                    <option value="">Select Category...</option>
                    {minorsFor(vendorFormMajorCategory).map((minor) => (
                      <option key={minor} value={minor}>
                        {minor}
                      </option>
                    ))}
                  </select>
                </div>
              )}

              <div className="grid grid-cols-3 gap-2">
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    City <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Pune"
                    value={vendorFormCity}
                    onChange={(e) => setVendorFormCity(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    State <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Maharashtra"
                    value={vendorFormState}
                    onChange={(e) => setVendorFormState(e.target.value)}
                    className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white"
                  />
                </div>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="block font-semibold text-slate-700 dark:text-gray-300">
                      Pincode <span className="text-rose-500">*</span>
                    </label>
                    {vendorFormPincodeValidating && (
                      <span className="text-[10px] text-indigo-500 font-bold flex items-center gap-1">
                        <Loader2 size={10} className="animate-spin" /> Checking
                      </span>
                    )}
                    {!vendorFormPincodeValidating && vendorFormPincodePostOffices.length > 0 && !vendorFormPincodeError && (
                      <span className="text-[10px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
                        <CheckCircle2 size={10} /> Valid
                      </span>
                    )}
                    {!vendorFormPincodeValidating && vendorFormPincodeError && vendorFormPincode.trim().length >= 6 && (
                      <span className="text-[10px] font-bold text-rose-500 flex items-center gap-0.5">
                        <AlertCircle size={10} /> Invalid
                      </span>
                    )}
                  </div>
                  <input
                    type="text"
                    required
                    maxLength={6}
                    placeholder="e.g. 411001"
                    value={vendorFormPincode}
                    onChange={(e) => setVendorFormPincode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                    className={`w-full text-xs p-2 rounded-lg border font-mono ${vendorFormPincodeError ? 'border-rose-400 dark:border-rose-700' : 'border-slate-200 dark:border-gray-700'
                      } bg-white dark:bg-gray-900 text-slate-900 dark:text-white`}
                  />
                  {vendorFormPincodeError && vendorFormPincode.trim().length >= 6 && (
                    <p className="text-[10px] text-rose-500 mt-0.5 font-medium">{vendorFormPincodeError}</p>
                  )}
                  <PincodeNotice message={vendorFormPincodeError ? null : vendorFormPincodeNotice} />
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                  GSTIN / GST Number <span className="text-rose-500">*</span>
                </label>
                <input
                  type="text"
                  required
                  maxLength={15}
                  placeholder="e.g. 27AAAAA0000A1Z5"
                  value={vendorFormGstin}
                  onChange={(e) => setVendorFormGstin(e.target.value.toUpperCase())}
                  className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-900 dark:text-white font-mono uppercase"
                />
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => setIsAddVendorModalOpen(false)}
                  disabled={isSubmittingVendor}
                  className="btn btn-ghost btn-sm cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingVendor}
                  className="btn btn-primary btn-sm font-bold flex items-center gap-1.5 shadow-md cursor-pointer"
                >
                  {isSubmittingVendor ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />}
                  <span>Add Vendor</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── RFQ Dispatch Confirmation Modal ── */}
      {confirmationRfq && (
        <div
          onClick={createBackdropClickHandler(setConfirmationRfq, null)}
          className="modal-overlay !z-[1200] fixed inset-0 flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 animate-fade-in"
        >
          <div className="w-full max-w-xl p-6 sm:p-8 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-slate-200 dark:border-gray-800 space-y-6 text-center animate-in zoom-in-95">
            <div className="w-16 h-16 bg-emerald-100 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 rounded-full flex items-center justify-center mx-auto shadow-inner">
              <CheckCircle2 size={36} />
            </div>

            <div className="space-y-1.5">
              <h3 className="text-xl font-bold text-slate-900 dark:text-white">
                {(() => {
                  const mode = confirmationRfq.sourcingMode as any;
                  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
                  const hasCat = rfqHasCategorySignal(confirmationRfq);
                  return (isV0 && !hasCat) ? 'RFQ Created & Forwarded to Category Manager' : 'RFQ Dispatched Successfully!';
                })()}
              </h3>
              <p className="text-sm text-slate-500 dark:text-gray-400 max-w-md mx-auto">
                {(() => {
                  const mode = confirmationRfq.sourcingMode as any;
                  const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
                  const hasCat = rfqHasCategorySignal(confirmationRfq);
                  if (isV0 && !hasCat) {
                    return (
                      <>
                        Your V0 RFQ <strong className="text-indigo-600 dark:text-indigo-400 font-mono">{confirmationRfq.rfqNumber}</strong> has been submitted without a category and forwarded to the <strong>Category Manager</strong> for manual vendor assignment.
                      </>
                    );
                  }
                  return (
                    <>
                      RFQ <strong className="text-indigo-600 dark:text-indigo-400 font-mono">{confirmationRfq.rfqNumber}</strong> has been created and invitations have been dispatched to matched vendors.
                    </>
                  );
                })()}
              </p>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-left">
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">RFQ Number</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200 font-mono">{confirmationRfq.rfqNumber}</span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">Category</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200 truncate block">
                  {confirmationRfq.category || (((confirmationRfq.sourcingMode as any) === 'mode_0' || (confirmationRfq.sourcingMode as any) === 'v0' || (confirmationRfq.sourcingMode as any) === 'version_0') ? (!rfqHasCategorySignal(confirmationRfq) ? 'Uncategorized (Pending CM)' : confirmationRfq.title) : confirmationRfq.title)}
                </span>
              </div>
              <div className="p-3 bg-slate-50 dark:bg-gray-800/60 rounded-xl border border-slate-200/60 dark:border-gray-800">
                <span className="text-[10px] font-semibold text-slate-400 block uppercase tracking-wider">Items / Budget</span>
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200">
                  {confirmationRfq.extractedEntities?.length || 1} items {confirmationRfq.budget ? `· ${formatCurrency(confirmationRfq.budget, confirmationRfq.currency)}` : ''}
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
                    const hasCat = rfqHasCategorySignal(confirmationRfq);
                    if (isV0 && !hasCat && (!confirmationRfq.assignedVendors || confirmationRfq.assignedVendors.length === 0)) {
                      return '0 (Pending CM Assignment)';
                    }
                    return V2_V3_SOURCING_MODES.includes(String(confirmationRfq.sourcingMode || ''))
                      ? resolveOwnVendorCount(confirmationRfq)
                      : resolveConfirmationVendorCount(confirmationRfq);
                  })()}
                </span>
              </div>
              {/* Dedicated Procucev network vendor count — only V2 (Hybrid) and
                  V3 (Autonomous) expand into the Procucev network, so this box
                  is meaningful only for those versions and is hidden otherwise. */}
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
                type="button"
                onClick={() => {
                  setConfirmationRfq(null);
                  handleClearForm();
                }}
                className="btn btn-secondary btn-md font-bold cursor-pointer"
              >
                Create Another RFQ
              </button>
              <button
                type="button"
                onClick={() => {
                  const rfqNum = confirmationRfq.rfqNumber;
                  setConfirmationRfq(null);
                  if (onComplete) onComplete();
                  if (router) {
                    router.push(`/buyer/quote-matrix?rfq=${encodeURIComponent(rfqNum)}`);
                  }
                }}
                className="btn btn-secondary btn-md font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <span>Compare in Matrix</span>
                <ExternalLink size={14} />
              </button>
              <button
                type="button"
                onClick={() => {
                  setConfirmationRfq(null);
                  if (onComplete) onComplete();
                }}
                className="btn btn-primary btn-md font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Check size={16} />
                <span>Done</span>
              </button>
            </div>
          </div>
        </div>
      )}
      {/* ── Upgrade Plan Modal for Exhausted Credits / Unentitled Sourcing Modes ── */}
      <RfqUpgradePlanModal
        isOpen={isUpgradeModalOpen}
        onClose={() => setIsUpgradeModalOpen(false)}
        targetMode={upgradeModalTargetMode}
        remainingCredits={effectiveRemaining}
        onSwitchToMode0={() => {
          patchForm('sourcingMode', 'mode_0');
          setIsUpgradeModalOpen(false);
        }}
      />
    </div>
  );
}
