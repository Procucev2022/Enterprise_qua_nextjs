'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { getSettledApiWrites } from '@/lib/apiMutationTracker';
import {
  fetchAllVendors,
  fetchBuyerDashboardVendorSummary,
  getCachedBuyerDashboardVendorSummary,
} from '@/lib/rfqClient';
import { fetchBuyerProfile } from '@/lib/buyerProfileClient';
import { fetchVendorUploadHistory } from '@/lib/vendorUploadHistoryClient';
import {
  BuyerDashboardVendorSummaryResponse,
  VendorEvaluationRecord,
  VendorEntry,
  VendorPageMeta,
} from '@/lib/types';
import { getMinorCategories, findMajorForMinor, resolveMinorCategory } from '@/lib/categoryTaxonomy';
import {
  BUYER_VENDOR_DIRECTORY_COLUMNS,
  createBooleanSetterHandler,
  createColumnResetHandler,
  createColumnSortClickHandler,
  getSortIndicatorSymbol,
  getTableAriaSort,
  getTableColumnClass,
  isBuyerUploadedVendor,
  canBuyerManageVendor,
  isPlaceholderVendorCategory,
  isProcucevNetworkVendor,
  isVendorActive,
  isVendorInactive,
  resolveVendorDisplayName,
  normalizeVendorCategoryList,
  resolveVendorLocationFields,
  sortTableRows,
  normalizeVendorRating,
  VENDOR_ACTIVE_STATUSES,
  findMajorCategoryForMinor,
  getAvailableVendorDivisions,
  parseVendorPhoneInput,
  resolveVendorSubmittedCategories,
  type TableColumnOption,
  type TableSortState,
} from '@/lib/constants';
import { FEATURE_FLAGS } from '@/lib/featureFlags';
import VendorUploadModal from '@/app/category-manager/VendorUploadModal';
import ColumnSettingsPopup from '@/app/category-manager/components/ColumnSettingsPopup';
import AddVendorButton from '@/app/components/AddVendorButton';
import {
  Search,
  Building2,
  FileCheck,
  ChevronRight,
  ShieldCheck,
  Mail,
  MapPin,
  CheckCircle2,
  Lock,
  Star,
  Send,
  X,
  AlertCircle,
  UploadCloud,
  Users,
  Eye,
  Pencil,
  Power,
  PowerOff,
  Phone,
  Globe,
  FileText,
  Layers,
  Award,
  DollarSign,
  Tag,
  Check,
  Loader2,
  History,
  Download,
  FileSpreadsheet,
  Clock,
  Filter,
  ArrowLeft,
  Settings,
} from 'lucide-react';
import {
  usablePan,
  EMAIL_PATTERN,
  EXACT_10_DIGIT_MOBILE_PATTERN,
  sanitize10DigitMobile,
} from '@/lib/validationSchemas';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';
import { usePincodeAutoFill } from '@/lib/usePincodeAutoFill';
import PincodeAutoFillField from '@/app/components/PincodeAutoFillField';
import VendorDivisionCategorySelector from '@/app/components/VendorDivisionCategorySelector';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';

/**
 * Feature flag: Controls visibility of "Revise Rating" button in Vendor Directory
 * @default false - Intentionally disabled to hide vendor rating revision functionality
 * @see Issue #8 - User requested to hide "Revise Rating" button from production UI
 * Test suites control this flag via setEnableVendorRating() for coverage
 */
export let ENABLE_VENDOR_RATING = true; // Re-enabled: Show Revise Rating button

export let ENABLE_VENDOR_EVALUATION_REQUEST = FEATURE_FLAGS.ENABLE_VENDOR_EVALUATION_REQUEST;

/**
 * Feature flag: Controls visibility of "Edit Profile" button in Vendor Directory  
 * @default false - Intentionally disabled to hide vendor profile editing functionality
 * @see Issue #8 - User requested to hide "Edit Profile" button from production UI
 * Test suites control this flag via setEnableEditVendorProfile() for coverage
 */
export let ENABLE_EDIT_VENDOR_PROFILE = false; // New flag to hide Edit Profile button

export let ENABLE_VENDOR_EVALUATION = FEATURE_FLAGS.ENABLE_VENDOR_EVALUATION;
export let ENABLE_VIEW_360_EVALUATION = FEATURE_FLAGS.ENABLE_VIEW_360_EVALUATION ?? true;
export const setEnableVendorRating = (val: boolean) => {
  ENABLE_VENDOR_RATING = val;
};
export const setEnableVendorEvaluationRequest = (val: boolean) => {
  ENABLE_VENDOR_EVALUATION_REQUEST = val;
};
export const setEnableEditVendorProfile = (val: boolean) => {
  ENABLE_EDIT_VENDOR_PROFILE = val;
};
export const setEnableVendorEvaluation = (val: boolean) => {
  ENABLE_VENDOR_EVALUATION = val;
};
export const setEnableView360Evaluation = (val: boolean) => {
  ENABLE_VIEW_360_EVALUATION = val;
};

interface VendorSummaryProps {
  onViewEvaluation: (record: VendorEvaluationRecord) => void;
  onNavigateToWizard?: () => void;
}

// Shown for a statutory value the vendor record does not hold. A placeholder PAN goes through usablePan first, so it
// is shown the same way.
const statutoryText = (value: unknown): string => {
  if (typeof value !== 'string') return UI_STRINGS.recordPlaceholders.notApplicable;
  const clean = value.trim();
  return clean === '' ? UI_STRINGS.recordPlaceholders.notApplicable : clean;
};

/**
 * Matches a vendor row to an evaluation record by vendor ID first, then email,
 * falling back to vendor name only when stored emails do not conflict.
 */
function findMatchingEvaluation(
  evaluations: VendorEvaluationRecord[],
  vendor: VendorEntry
): VendorEvaluationRecord | undefined {
  const vendorId = String(vendor.id || '').trim();
  if (vendorId) {
    const byId = evaluations.find((e) => e.vendorId && e.vendorId === vendorId);
    if (byId) return byId;
  }

  const vendorEmail = String(vendor.email || '').trim().toLowerCase();
  if (vendorEmail) {
    const byEmail = evaluations.find((e) => e.email && e.email.trim().toLowerCase() === vendorEmail);
    if (byEmail) return byEmail;
  }

  const vendorName = String(vendor.name || '').trim().toLowerCase();
  if (!vendorName) return undefined;
  return evaluations.find((e) => {
    const evalName = String(e.vendorName || '').trim().toLowerCase();
    if (!evalName || evalName !== vendorName) return false;
    const evalEmail = String(e.email || '').trim().toLowerCase();
    return !(vendorEmail && evalEmail && evalEmail !== vendorEmail);
  });
}

// Classification helpers shared across Buyer Vendor Directory and Evaluation Summary.
export const isBuyerUploaded = isBuyerUploadedVendor;
export const isProcucevVendor = isProcucevNetworkVendor;

export default function VendorSummary({ onViewEvaluation, onNavigateToWizard }: VendorSummaryProps) {
  const {
    vendorEvaluations,
    currentMode,
    rfqs,
    showToast,
    buyerVendors,
    updateBuyerVendor,
    setBuyerVendorActiveStatus,
    setMultipleBuyerVendorsActiveStatus,
    categoryTaxonomy,
    ensureCategoryTaxonomy,
    reviseVendorRating,
    requestVendorEvaluation,
    openRatingRevisionEmailModal,
    activeBuyerAccount,
    currentUserSession,
    initialSetupCompleted,
    setInitialSetupCompleted,
    isLoadingVendors,
    isLoadingRFQs,
    isLoadingCategoryTaxonomy,
    fetchVendorEvaluation,
    refreshFromDB,
    evaluationQuota,
    refreshEvaluationQuota,
  } = useApp();

  // The RFQ engagement badges are computed from the buyer's RFQs, which this route loads next to the
  // directory. Until the first RFQ load returns, an empty list is not yet "no RFQs" or "no quote yet".
  const isRFQListLoading = Boolean(isLoadingRFQs) && rfqs.length === 0;
  // The division picker in the vendor dialogs lists the category master, which is empty until it loads.
  const isCategoryTaxonomyLoading = Boolean(isLoadingCategoryTaxonomy) && categoryTaxonomy.length === 0;

  const [selectedVendorIds, setSelectedVendorIds] = useState<string[]>([]);
  const [bulkStatusModalOpen, setBulkStatusModalOpen] = useState(false);
  const [bulkTargetIsActive, setBulkTargetIsActive] = useState(false);
  const [isUpdatingBulkStatus, setIsUpdatingBulkStatus] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState('ALL');
  const [selectedStatus, setSelectedStatus] = useState('ALL');
  const settledApiWrites = getSettledApiWrites();
  const hasSessionToken = Boolean(
    typeof authClient?.getToken === 'function' && authClient.getToken()
  );
  const activeAccountScopeId = String(activeBuyerAccount?.id || currentUserSession?.id || '');
  const summaryScopeKey = `${activeAccountScopeId}|${settledApiWrites}|${buyerVendors.length}`;
  const [serverVendorSummary, setServerVendorSummary] = useState<BuyerDashboardVendorSummaryResponse | null>(() =>
    typeof getCachedBuyerDashboardVendorSummary === 'function'
      ? getCachedBuyerDashboardVendorSummary({ dateRange: 'all', category: 'All categories' })
      : null
  );
  const [loadedSummaryScopeKey, setLoadedSummaryScopeKey] = useState<string | null>(() =>
    typeof getCachedBuyerDashboardVendorSummary === 'function' &&
    getCachedBuyerDashboardVendorSummary({ dateRange: 'all', category: 'All categories' })
      ? summaryScopeKey
      : null
  );
  const [isLoadingServerSummary, setIsLoadingServerSummary] = useState<boolean>(() =>
    typeof fetchBuyerDashboardVendorSummary === 'function' &&
    hasSessionToken &&
    !(
      typeof getCachedBuyerDashboardVendorSummary === 'function' &&
      getCachedBuyerDashboardVendorSummary({ dateRange: 'all', category: 'All categories' })
    )
  );
  const summaryRequestIdRef = useRef<number>(0);

  useEffect(() => {
    if (typeof fetchBuyerDashboardVendorSummary !== 'function') return;
    const cached =
      typeof getCachedBuyerDashboardVendorSummary === 'function'
        ? getCachedBuyerDashboardVendorSummary({ dateRange: 'all', category: 'All categories' })
        : null;
    if (cached) {
      setServerVendorSummary(cached);
      setLoadedSummaryScopeKey(summaryScopeKey);
      setIsLoadingServerSummary(false);
      return;
    }
    const controller = new AbortController();
    const requestId = ++summaryRequestIdRef.current;
    let cancelled = false;
    if (hasSessionToken) {
      setServerVendorSummary(null);
      setIsLoadingServerSummary(true);
    }
    void Promise.resolve(
      fetchBuyerDashboardVendorSummary({
        dateRange: 'all',
        category: 'All categories',
        signal: controller.signal,
      })
    ).then((result) => {
      if (cancelled || requestId !== summaryRequestIdRef.current) return;
      if (result) {
        setServerVendorSummary(result);
      }
      setLoadedSummaryScopeKey(summaryScopeKey);
      setIsLoadingServerSummary(false);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [buyerVendors.length, hasSessionToken, summaryScopeKey]);

  // Buyer's own registered pincode, fetched once — used to rank vendors with
  // a matching pincode first, same relevance-then-pincode rule the backend
  // already applies to mode_2 RFQ dispatch (createRFQ) and RFQ invite emails
  const [buyerPincode, setBuyerPincode] = useState<string | null>(() => {
    return activeBuyerAccount?.pincode ? String(activeBuyerAccount.pincode).trim() : null;
  });
  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();
    if (activeBuyerAccount?.pincode) {
      setBuyerPincode(String(activeBuyerAccount.pincode).trim() || null);
      return;
    }
    if (currentUserSession?.role && currentUserSession.role !== 'buyer') {
      return;
    }
    void fetchBuyerProfile({ signal: controller.signal }).then((result) => {
      if (cancelled) return;
      if (result.success && result.data?.pincode) {
        setBuyerPincode(String(result.data.pincode).trim() || null);
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeBuyerAccount?.pincode, currentUserSession?.role]);

  useEffect(() => {
    if (ensureCategoryTaxonomy) {
      void ensureCategoryTaxonomy();
    }
  }, [ensureCategoryTaxonomy]);

  // Pincode-first sort: vendors whose pincode matches the buyer's own are
  // moved to the front, preserving whatever relative order (rating, etc.)
  // each group already had — mirrors the backend's pincode-match-then-rating
  // ranking rather than introducing a separate ordering rule client-side.
  const sortByPincodeMatch = (list: any[]) => {
    if (!buyerPincode) return list;
    const matches: any[] = [];
    const nonMatches: any[] = [];
    for (const v of list) {
      if (v.pincode && String(v.pincode).trim() === buyerPincode) {
        matches.push(v);
      } else {
        nonMatches.push(v);
      }
    }
    return [...matches, ...nonMatches];
  };

  // CRUD Modals State
  const [bulkUploadModalOpen, setBulkUploadModalOpen] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [isSubmittingEdit, setIsSubmittingEdit] = useState(false);
  const [categoryModalOpen, setCategoryModalOpen] = useState(false);
  const [isSavingCategories, setIsSavingCategories] = useState(false);
  const [vendorPoSuggestion, setVendorPoSuggestion] = useState<{
    majorCategory: string;
    minorCategories: string[];
    source: string;
  } | null>(null);
  const [viewModalOpen, setViewModalOpen] = useState(false);
  const [statusModalOpen, setStatusModalOpen] = useState(false);
  const [targetStatusIsActive, setTargetStatusIsActive] = useState(false);
  const [isUpdatingSingleStatus, setIsUpdatingSingleStatus] = useState(false);
  const [selectedVendorForCrud, setSelectedVendorForCrud] = useState<any | null>(null);

  // Rating Revision State
  const [selectedVendorForRevision, setSelectedVendorForRevision] = useState<any | null>(null);
  const [qualityScore, setQualityScore] = useState<number | string>('');
  const [costScore, setCostScore] = useState<number | string>('');
  const [deliveryScore, setDeliveryScore] = useState<number | string>('');
  const [remarks, setRemarks] = useState('');
  const [isSubmittingRevision, setIsSubmittingRevision] = useState(false);
  const isSubmittingRevisionRef = useRef(false);
  const [requestingEvaluationVendorId, setRequestingEvaluationVendorId] = useState<string | null>(null);
  const isVendorRequestingEval = (v: any): boolean =>
    Boolean(requestingEvaluationVendorId && v?.id != null && requestingEvaluationVendorId === String(v.id));

  // CRUD Form State
  const [formName, setFormName] = useState('');
  const [formBrandName, setFormBrandName] = useState('');
  const [formMajorCategory, setFormMajorCategory] = useState('');
  const [formMajorCategories, setFormMajorCategories] = useState<string[]>([]); // Multi-select divisions
  const [formMinorCategories, setFormMinorCategories] = useState<string[]>([]);
  const [formMinorInput, setFormMinorInput] = useState('');
  const [formContactPerson, setFormContactPerson] = useState('');
  const [formContactDesignation, setFormContactDesignation] = useState('');
  const [formEmail, setFormEmail] = useState('');
  const [formPhone, setFormPhone] = useState('');
  const [formValidationError, setFormValidationError] = useState<string | null>(null);
  const [phoneFieldError, setPhoneFieldError] = useState<string | null>(null);
  const [emailFieldError, setEmailFieldError] = useState<string | null>(null);
  const [formLocation, setFormLocation] = useState('');
  const [formCity, setFormCity] = useState('');
  const [formState, setFormState] = useState('');
  const [formCountry, setFormCountry] = useState('India');
  const {
    pincode: formPincode,
    handlePincodeChange: handleFormPincodeChange,
    resetPincode: resetFormPincode,
    pincodeError: formPincodeError,
    pincodeValidating: formPincodeValidating,
    pincodeNotice: formPincodeNotice,
    isPincodeVerified: isFormPincodeVerified,
  } = usePincodeAutoFill({
    initialFillLocationOnMatch: false,
    city: formCity,
    state: formState,
    onLocationResolved: ({ city, state }) => {
      if (city) setFormCity(city);
      if (state) setFormState(state);
    },
  });
  const [formPan, setFormPan] = useState('');
  const [formMsme, setFormMsme] = useState('');
  const [formAnnualTurnover, setFormAnnualTurnover] = useState('');
  const [formRating, setFormRating] = useState<number | null>(null);

  // Vendor Upload History State & Handlers
  const [showUploadHistoryModal, setShowUploadHistoryModal] = useState(false);
  const [uploadHistoryList, setUploadHistoryList] = useState<any[]>([]);
  // Set once the first history read has answered. Until then an empty list is not yet "no uploads". Later
  // reads, when the history opens or an upload finishes, keep the batches already listed on screen.
  const [hasLoadedUploadHistory, setHasLoadedUploadHistory] = useState(false);
  const [selectedHistoryBatch, setSelectedHistoryBatch] = useState<any | null>(null);
  const [batchSearchQuery, setBatchSearchQuery] = useState('');
  const [vendorTableSort, setVendorTableSort] = useState<TableSortState>({ key: null, dir: 'asc' });
  const [vendorColumns, setVendorColumns] = useState<TableColumnOption[]>(() =>
    BUYER_VENDOR_DIRECTORY_COLUMNS.map((col) => ({ ...col }))
  );
  const [showVendorColumnSettings, setShowVendorColumnSettings] = useState(false);
  const [submittedRatingRevisions, setSubmittedRatingRevisions] = useState<Record<string, any>>({});
  const [focusCategoryInView, setFocusCategoryInView] = useState(false);
  const viewProfileCategoryBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (viewModalOpen && focusCategoryInView) {
      viewProfileCategoryBtnRef.current?.focus();
    }
  }, [viewModalOpen, focusCategoryInView]);

  const lastHistoryScopeRef = useRef<string>('');
  const loadUploadHistory = useCallback(async (forceResetOnError = false) => {
    try {
      const batches = await fetchVendorUploadHistory();
      setUploadHistoryList(Array.isArray(batches) ? batches : []);
    } catch {
      if (forceResetOnError) {
        setUploadHistoryList([]);
      }
    } finally {
      setHasLoadedUploadHistory(true);
    }
  }, []);
  const isUploadHistoryLoading = !hasLoadedUploadHistory;

  useEffect(() => {
    const nextScope = `${activeAccountScopeId}|${hasSessionToken ? '1' : '0'}`;
    if (lastHistoryScopeRef.current && lastHistoryScopeRef.current !== nextScope) {
      setUploadHistoryList([]);
      setSelectedHistoryBatch(null);
      setHasLoadedUploadHistory(false);
    }
    lastHistoryScopeRef.current = nextScope;
    void loadUploadHistory(true);
    const handleHistoryUpdate = () => {
      void loadUploadHistory(false);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('vendor_upload_history_updated', handleHistoryUpdate);
      return () => {
        window.removeEventListener('vendor_upload_history_updated', handleHistoryUpdate);
      };
    }
  }, [activeAccountScopeId, hasSessionToken, loadUploadHistory]);

  const handleDownloadBatchCsv = (batch: any) => {
    if (!batch) return;
    const records = batch.records || [];
    let csv = 'Vendor Code,Company Name,Contact Person,Email ID,Phone,Address,GSTIN,Division,Rating\n';
    // Only the batch's real records become rows. A batch without records exports the header alone.
    records.forEach((r: any) => {
      csv += `"${r.vendorCode || ''}","${r.name || ''}","${r.contactPerson || ''}","${r.email || ''}","${r.phone || ''}","${r.city || ''}","${r.gstin || ''}","${r.category || ''}","${r.rating ?? ''}"\n`;
    });
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Procucev_Vendor_Upload_${(batch.fileName || 'template').replace(/\.[^/.]+$/, '')}.csv`;
    link.click();
    showToast('Template Downloaded', `Downloaded vendor template data for ${batch.fileName}.`, 'success');
  };

  // Exports the selected rows of the current list. Every value written is a field
  // the vendor record holds; nothing is added.
  const handleExportSelectedCsv = () => {
    const rows = buyerFilteredVendors.filter((v) => selectedVendorIds.includes(v.id));
    const header = 'Vendor ID,Company Name,Division,Contact Person,Email ID,Phone,Location,Rating\n';
    const body = rows
      .map((v) =>
        [v.id, v.name, v.majorCategory, v.contactPerson, v.email, v.phone, v.location, v.rating]
          .map((cell) => `"${String(cell ?? '').replace(/"/g, '""')}"`)
          .join(',')
      )
      .join('\n');
    const blob = new Blob([header + body + (body ? '\n' : '')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `Procucev_Selected_Suppliers_${new Date().toISOString().substring(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
    showToast('Export Complete', `Exported ${rows.length} selected supplier records.`, 'success');
  };

  // Major categories come only from the category master read from the database.
  // When it is empty or failed to load, the picker is empty; no list is substituted.
  const availableMajorCategories = getAvailableVendorDivisions(categoryTaxonomy);

  const getMajorForCategory = useCallback(
    (minorName: string): string => findMajorCategoryForMinor(minorName, categoryTaxonomy),
    [categoryTaxonomy]
  );

  const clearVendorModalErrors = () => {
    setFormValidationError(null);
    setPhoneFieldError(null);
    setEmailFieldError(null);
  };

  const reportVendorModalError = (title: string, message: string) => {
    setFormValidationError(message);
    showToast(title, message, 'warning');
  };

  const handleVendorPhoneChange = (rawValue: string) => {
    const { sanitized, isInvalid } = parseVendorPhoneInput(rawValue);
    setFormPhone(sanitized);
    setFormValidationError(null);
    setPhoneFieldError(isInvalid ? UI_STRINGS.addVendorModal.invalidPhoneError : null);
  };

  const validateVendorPhoneOnSubmit = (): string | null => {
    const normalized = sanitize10DigitMobile(formPhone);
    if (!EXACT_10_DIGIT_MOBILE_PATTERN.test(normalized)) {
      setPhoneFieldError(UI_STRINGS.addVendorModal.invalidPhoneError);
      reportVendorModalError(
        UI_STRINGS.addVendorModal.invalidPhoneTitle,
        UI_STRINGS.addVendorModal.invalidPhoneError
      );
      return null;
    }
    setPhoneFieldError(null);
    return normalized;
  };

  const handleVendorEmailChange = (rawValue: string) => {
    setFormEmail(rawValue);
    setFormValidationError(null);
    const trimmed = rawValue.trim();
    setEmailFieldError(trimmed && !EMAIL_PATTERN.test(trimmed) ? UI_STRINGS.addVendorModal.invalidEmailError : null);
  };

  const validateVendorEmailOnSubmit = (): string | null => {
    const normalized = formEmail.trim().toLowerCase();
    if (!EMAIL_PATTERN.test(normalized)) {
      setEmailFieldError(UI_STRINGS.addVendorModal.invalidEmailError);
      reportVendorModalError(
        UI_STRINGS.addVendorModal.invalidEmailTitle,
        UI_STRINGS.addVendorModal.invalidEmailError
      );
      return null;
    }
    setEmailFieldError(null);
    return normalized;
  };

  const renderModalErrorBanner = () =>
    formValidationError ? (
      <div
        role="alert"
        data-testid="vendor-modal-error-banner"
        className="mt-3 shrink-0 flex items-start justify-between gap-2.5 rounded-xl border border-rose-300 dark:border-rose-700 bg-rose-50 dark:bg-rose-950/60 px-3.5 py-2.5 text-xs text-rose-800 dark:text-rose-200 shadow-sm"
      >
        <div className="flex items-start gap-2">
          <AlertCircle size={15} className="shrink-0 mt-0.5 text-rose-600 dark:text-rose-400" />
          <p className="font-medium leading-relaxed">{formValidationError}</p>
        </div>
        <button
          type="button"
          aria-label={UI_STRINGS.addVendorModal.dismissErrorAria}
          onClick={() => setFormValidationError(null)}
          className="shrink-0 rounded-md p-0.5 text-rose-600 hover:bg-rose-100 dark:text-rose-300 dark:hover:bg-rose-900/60"
        >
          <X size={14} />
        </button>
      </div>
    ) : null;

  const renderVendorPhoneField = (id: string, label: string) => (
    <div>
      <label htmlFor={id} className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
        {label} <span className="text-rose-500">*</span>
      </label>
      <input
        id={id}
        type="tel"
        inputMode="numeric"
        required
        placeholder={UI_STRINGS.addVendorModal.phonePlaceholder}
        value={formPhone}
        onChange={(e) => handleVendorPhoneChange(e.target.value)}
        aria-invalid={Boolean(phoneFieldError)}
        aria-describedby={phoneFieldError ? `${id}-error` : undefined}
        className={`w-full text-xs p-2 rounded-lg border bg-white dark:bg-gray-900 ${phoneFieldError
          ? 'border-rose-400 dark:border-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-500/30'
          : 'border-slate-200 dark:border-gray-700'
          }`}
      />
      {phoneFieldError && (
        <p id={`${id}-error`} className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
          {phoneFieldError}
        </p>
      )}
    </div>
  );

  const renderVendorDivisionCategorySelector = (idPrefix: string, clearMinorsOnChange: boolean) =>
    isCategoryTaxonomyLoading ? (
      <LoadingState compact message={UI_STRINGS.loadingStates.messages.categories} />
    ) : (
      <VendorDivisionCategorySelector
        idPrefix={idPrefix}
        availableDivisions={availableMajorCategories}
        selectedDivisions={formMajorCategories}
        onAddDivision={(selectedDivision) => {
          if (!formMajorCategories.includes(selectedDivision)) {
            setFormMajorCategories([...formMajorCategories, selectedDivision]);
            if (formMajorCategories.length === 0) {
              setFormMajorCategory(selectedDivision);
            }
          }
          setFormValidationError(null);
        }}
        onRemoveDivision={(division) => {
          const updated = formMajorCategories.filter((d) => d !== division);
          setFormMajorCategories(updated);
          if (updated.length === 0) {
            setFormMajorCategory('');
            if (clearMinorsOnChange) {
              setFormMinorCategories([]);
            }
          } else if (formMajorCategory === division) {
            setFormMajorCategory(updated[0]);
          }
        }}
        categoryGroups={categoryTaxonomy || []}
        selectedCategories={formMinorCategories}
        onAddCategory={handleAddMinorCategoryTag}
        onRemoveCategory={handleRemoveMinorCategoryTag}
        categoryInputValue={formMinorInput}
        onCategoryInputChange={(value) => {
          setFormMinorInput(value);
          setFormValidationError(null);
        }}
        categoryPlaceholder={UI_STRINGS.vendorCategorySelect.searchPlaceholder}
      />
    );

  const resolveSubmittedCategoryValues = (): { majorCategory: string; minorCategories: string[]; majorCategories?: string[] } | null => {
    const resolved = resolveVendorSubmittedCategories({
      minorInput: formMinorInput,
      minorCategories: formMinorCategories,
      majorCategory: formMajorCategory,
      majorCategories: formMajorCategories,
      categoryTaxonomy,
    });
    if (!resolved.ok) {
      reportVendorModalError(resolved.title, resolved.message);
      return null;
    }
    return {
      majorCategory: resolved.majorCategory,
      minorCategories: resolved.minorCategories,
      majorCategories: resolved.majorCategories,
    };
  };

  const handleVendorDirectoryRefresh = useCallback(() => {
    setInitialSetupCompleted?.(true);
  }, [setInitialSetupCompleted]);

  // Open Edit Vendor Modal
  const handleOpenEditModal = (vendor: any) => {
    if (ensureCategoryTaxonomy) {
      void ensureCategoryTaxonomy();
    }
    clearVendorModalErrors();
    const cleanedMinors = normalizeVendorCategoryList(vendor.minorCategories);
    const rawMajor = typeof vendor.majorCategory === 'string' ? vendor.majorCategory.trim() : '';
    let initialMajor = !isPlaceholderVendorCategory(rawMajor) ? rawMajor : '';
    if (!initialMajor && cleanedMinors.length > 0) {
      initialMajor = getMajorForCategory(cleanedMinors[0]) || '';
    }
    const richer =
      mergedVendors.find((v) => (vendor.id && v.id === vendor.id) || (vendor.email && v.email === vendor.email)) ||
      vendor;
    const resolvedGstin = String(
      richer.gstin ||
      richer.gst ||
      (richer as any).gstNumber ||
      (richer as any).raw?.gstin ||
      (richer as any).raw?.gstNumber ||
      (richer as any).storeRecord?.gstin ||
      vendor.gstin ||
      vendor.gst ||
      vendor.gstNumber ||
      ''
    ).trim().toUpperCase();
    setSelectedVendorForCrud({
      ...richer,
      ...(resolvedGstin ? { gstin: resolvedGstin, gst: resolvedGstin } : {}),
    });
    setFormName(vendor.name || '');
    setFormBrandName(vendor.brandName || vendor.name || '');
    setFormMajorCategory(initialMajor);
    setFormMinorCategories(cleanedMinors);
    setFormMinorInput('');
    setFormContactPerson(vendor.contactPerson || '');
    setFormContactDesignation(vendor.contactDesignation || '');
    setFormEmail(vendor.email || '');
    setFormPhone(vendor.phone || '');
    const normalizedLoc = resolveVendorLocationFields({
      location: vendor.location,
      factoryAddress: vendor.factoryAddress,
      city: vendor.city,
      state: vendor.state,
      pincode: vendor.pincode,
    });
    setFormLocation(normalizedLoc.location || `${normalizedLoc.city || ''}, ${normalizedLoc.state || ''}`);
    setFormCity(normalizedLoc.city);
    setFormState(normalizedLoc.state);
    setFormCountry(vendor.country || 'India');
    resetFormPincode(normalizedLoc.pincode, false);
    setFormRating(typeof vendor.rating === 'number' ? vendor.rating : null);
    setEditModalOpen(true);
  };

  // Open Category Assign / Edit Modal for a buyer's own vendor
  const handleOpenCategoryModal = (vendor: any) => {
    if (ensureCategoryTaxonomy) {
      void ensureCategoryTaxonomy();
    }
    clearVendorModalErrors();
    const cleanedMinors = normalizeVendorCategoryList(vendor.minorCategories);
    const rawMajor = typeof vendor.majorCategory === 'string' ? vendor.majorCategory.trim() : '';
    let initialMajor = !isPlaceholderVendorCategory(rawMajor) ? rawMajor : '';
    if (!initialMajor && cleanedMinors.length > 0) {
      initialMajor = getMajorForCategory(cleanedMinors[0]) || '';
    }

    const vId = (vendor.id || '').toLowerCase().trim();
    const vName = (vendor.name || '').toLowerCase().trim();
    let poSug: { majorCategory: string; minorCategories: string[]; source: string } | null = null;
    if (vendor.poMajorCategory && Array.isArray(vendor.poMinorCategories) && vendor.poMinorCategories.length > 0) {
      poSug = {
        majorCategory: vendor.poMajorCategory,
        minorCategories: normalizeVendorCategoryList(vendor.poMinorCategories),
        source: 'PO Ingestion',
      };
    } else {
      const matchedRfqs = rfqs.filter((rfqItem) => {
        const r = rfqItem as any;
        const quotations: any[] = Array.isArray(r?.quotations) ? r.quotations : [];
        const followUps: any[] = Array.isArray(r?.followUps) ? r.followUps : [];
        const inQuotes = quotations.some(
          (q: any) => (q?.vendorName && String(q.vendorName).toLowerCase().trim() === vName) || (q?.vendorId && String(q.vendorId).toLowerCase().trim() === vId)
        );
        const inFollowUps = followUps.some(
          (f: any) => (f?.vendorName && String(f.vendorName).toLowerCase().trim() === vName) || (f?.vendorId && String(f.vendorId).toLowerCase().trim() === vId)
        );
        return inQuotes || inFollowUps;
      });
      const rfqMajors = new Set<string>();
      const rfqMinors = new Set<string>();
      matchedRfqs.forEach((rfqItem) => {
        const r = rfqItem as any;
        const entities: any[] = Array.isArray(r?.extractedEntities) ? r.extractedEntities : [];
        entities.forEach((e: any) => {
          if (e?.majorCategory && !isPlaceholderVendorCategory(e.majorCategory)) rfqMajors.add(String(e.majorCategory).trim());
          if (e?.minorCategory && !isPlaceholderVendorCategory(e.minorCategory)) rfqMinors.add(String(e.minorCategory).trim());
        });
      });
      if (rfqMajors.size > 0 || rfqMinors.size > 0) {
        poSug = {
          majorCategory: Array.from(rfqMajors)[0] || '',
          minorCategories: Array.from(rfqMinors),
          source: 'PO Purchase Dump / RFQ Records',
        };
      } else if (Array.isArray(vendor.clientMappedCategories) && vendor.clientMappedCategories.length > 0) {
        const cleanMinors = normalizeVendorCategoryList(vendor.clientMappedCategories);
        const infMajor = cleanMinors[0] ? getMajorForCategory(cleanMinors[0]) : '';
        if (cleanMinors.length > 0) {
          poSug = {
            majorCategory: infMajor || (!isPlaceholderVendorCategory(vendor.majorCategory) ? vendor.majorCategory : ''),
            minorCategories: cleanMinors,
            source: 'PO Master Data',
          };
        }
      }
    }
    setVendorPoSuggestion(poSug);

    setSelectedVendorForCrud(vendor);
    setFormMajorCategory(initialMajor);
    setFormMinorCategories(cleanedMinors);
    setFormMinorInput('');
    setCategoryModalOpen(true);
  };

  const handleCategoryModalSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVendorForCrud || isSavingCategories) return;
    clearVendorModalErrors();
    const resolvedCategories = resolveSubmittedCategoryValues();
    if (!resolvedCategories) return;

    setIsSavingCategories(true);
    const saved = await updateBuyerVendor(selectedVendorForCrud.id, {
      majorCategory: resolvedCategories.majorCategory,
      minorCategories: resolvedCategories.minorCategories,
      name: selectedVendorForCrud.name,
      email: selectedVendorForCrud.email,
      phone: selectedVendorForCrud.phone,
      contactPerson: selectedVendorForCrud.contactPerson,
      location: selectedVendorForCrud.location,
      city: selectedVendorForCrud.city,
      state: selectedVendorForCrud.state,
      country: selectedVendorForCrud.country,
      pincode: selectedVendorForCrud.pincode,
      gstin: selectedVendorForCrud.gstin || selectedVendorForCrud.gst,
      vendorCode: selectedVendorForCrud.vendorCode,
      source: selectedVendorForCrud.source,
    });
    setIsSavingCategories(false);

    if (saved) {
      setCategoryModalOpen(false);
      setSelectedVendorForCrud(null);
      void refreshFromDB?.();
    }
  };

  // Open View Profile Modal
  const handleOpenViewModal = (vendor: any, options?: { focusCategory?: boolean }) => {
    const richer =
      mergedVendors.find((v) => (vendor.id && v.id === vendor.id) || (vendor.email && v.email === vendor.email)) ||
      vendor;
    const resolvedRevision =
      submittedRatingRevisions[vendor.id] ||
      submittedRatingRevisions[richer.id] ||
      (richer as any).latestRatingRevision ||
      (vendor as any).latestRatingRevision;
    const resolvedRating =
      normalizeVendorRating(resolvedRevision?.newRating) ??
      normalizeVendorRating(vendor.rating, vendor.score) ??
      normalizeVendorRating(richer.rating, richer.score) ??
      normalizeVendorRating((richer as any).storeRecord?.rating, (richer as any).storeRecord?.overallScore);
    const resolvedGstin = String(
      richer.gstin ||
      richer.gst ||
      (richer as any).gstNumber ||
      (richer as any).raw?.gstin ||
      (richer as any).raw?.gstNumber ||
      (richer as any).storeRecord?.gstin ||
      vendor.gstin ||
      vendor.gst ||
      vendor.gstNumber ||
      ''
    ).trim().toUpperCase();
    const hasEvalRequest = Boolean(richer.evaluationRequested || richer.evaluationRequestedAt);
    const resolvedStatus = isVendorInactive(richer)
      ? VENDOR_ACTIVE_STATUSES.INACTIVE
      : hasEvalRequest
      ? 'PENDING EVALUATION'
      : richer.status && richer.status !== 'PENDING EVALUATION' && richer.status !== 'REGISTERED / NOT EVALUATED'
      ? richer.status
      : 'NOT EVALUATED';

    setSelectedVendorForCrud({
      ...richer,
      ...(resolvedRevision ? { latestRatingRevision: resolvedRevision } : {}),
      ...(resolvedRating !== null ? { rating: resolvedRating } : {}),
      status: resolvedStatus,
      ...(resolvedGstin ? { gstin: resolvedGstin, gst: resolvedGstin } : {}),
    });
    setFocusCategoryInView(Boolean(options?.focusCategory));
    setViewModalOpen(true);

    const token = typeof authClient?.getToken === 'function' ? authClient.getToken() : null;
    const lookupKey = String(richer.id || richer.email || vendor.id || vendor.email || '').trim();
    if (token && lookupKey && typeof fetch === 'function') {
      void fetch(`/api/vendors/${encodeURIComponent(lookupKey)}`, {
        method: 'GET',
        cache: 'no-store',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      })
        .then(async (res) => {
          if (!res || !res.ok) return null;
          const body = await res.json().catch(() => null);
          return body?.success && body?.data && typeof body.data === 'object' ? body.data : null;
        })
        .then((detail) => {
          if (!detail) return;
          setSelectedVendorForCrud((prev: any) => {
            if (!prev) return prev;
            const prevId = String(prev.id || '');
            const prevEmail = String(prev.email || '').trim().toLowerCase();
            const targetId = String(richer.id || vendor.id || '');
            const targetEmail = String(richer.email || vendor.email || '').trim().toLowerCase();
            const matchesCurrent =
              (targetId && prevId === targetId) ||
              (targetEmail && prevEmail === targetEmail);
            if (!matchesCurrent) return prev;
            const merged = normalizeBuyerVendorEntry({ ...prev, ...detail });
            const mergedGstin = String(
              detail.gstin || detail.gst || detail.gstNumber || resolvedGstin || ''
            )
              .trim()
              .toUpperCase();
            return {
              ...prev,
              ...merged,
              ...(resolvedRevision ? { latestRatingRevision: resolvedRevision } : {}),
              ...(mergedGstin ? { gstin: mergedGstin, gst: mergedGstin } : {}),
            };
          });
        })
        .catch(() => null);
    }
  };

  // Open Mark Inactive / Activate Vendor Confirmation Modal
  const handleOpenStatusModal = (vendor: VendorEntry, nextIsActive: boolean) => {
    setSelectedVendorForCrud(vendor);
    setTargetStatusIsActive(nextIsActive);
    setStatusModalOpen(true);
  };

  // Add Minor Category Tag
  const handleAddMinorCategoryTag = (tag: string) => {
    const trimmed = tag.trim();
    if (!trimmed) {
      setFormMinorInput('');
      return;
    }
    if (isPlaceholderVendorCategory(trimmed)) {
      reportVendorModalError(
        UI_STRINGS.addVendorModal.categoryRequiredTitle,
        UI_STRINGS.addVendorModal.invalidDivisionError
      );
      return;
    }
    if (!formMinorCategories.some((existing) => existing.toLowerCase() === trimmed.toLowerCase())) {
      setFormMinorCategories([...formMinorCategories, trimmed]);
      if (!formMajorCategory || isPlaceholderVendorCategory(formMajorCategory)) {
        const inferredMajor = getMajorForCategory(trimmed);
        if (inferredMajor) {
          setFormMajorCategory(inferredMajor);
        }
      }
    }
    setFormMinorInput('');
  };

  // Remove Minor Category Tag
  const handleRemoveMinorCategoryTag = (tagToRemove: string) => {
    setFormMinorCategories(formMinorCategories.filter((t) => t !== tagToRemove));
  };

  // Form Submission: Edit Vendor
  const handleEditVendorSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVendorForCrud || isSubmittingEdit) return;
    clearVendorModalErrors();
    if (!formName.trim() || !formEmail.trim() || !formContactPerson.trim() || !formPhone.trim()) {
      if (!formPhone.trim()) {
        setPhoneFieldError(UI_STRINGS.addVendorModal.invalidPhoneError);
      }
      if (!formEmail.trim()) {
        setEmailFieldError(UI_STRINGS.addVendorModal.invalidEmailError);
      }
      reportVendorModalError(
        UI_STRINGS.addVendorModal.validationErrorTitle,
        UI_STRINGS.addVendorModal.editRequiredFieldsError
      );
      return;
    }

    const normalizedPhone = validateVendorPhoneOnSubmit();
    if (!normalizedPhone) return;

    const normalizedEmail = validateVendorEmailOnSubmit();
    if (!normalizedEmail) return;

    if (formRating !== null && (formRating < 1 || formRating > 5)) {
      reportVendorModalError(
        UI_STRINGS.addVendorModal.invalidRatingTitle,
        UI_STRINGS.addVendorModal.invalidRatingError
      );
      return;
    }

    if (formPincode.trim() && formPincodeError) {
      reportVendorModalError(UI_STRINGS.addVendorModal.invalidPincodeTitle, formPincodeError);
      return;
    }

    const resolvedCategories = resolveSubmittedCategoryValues();
    if (!resolvedCategories) return;

    const updates: Partial<VendorEntry> = {
      name: formName.trim(),
      brandName: formBrandName.trim() || formName.trim(),
      majorCategory: resolvedCategories.majorCategory,
      minorCategories: resolvedCategories.minorCategories,
      contactPerson: formContactPerson.trim(),
      contactDesignation: formContactDesignation.trim(),
      email: normalizedEmail,
      phone: normalizedPhone,
      location: formLocation.trim() || `${formCity}, ${formState}`,
      city: formCity.trim(),
      state: formState.trim(),
      country: formCountry.trim() || 'India',
      pincode: formPincode.trim(),
      // Statutory identifiers are locked and are not sent from this form. Rating and score change only when the user
      // enters a rating. Status is not edited here, so it is not sent.
      ...(formRating !== null ? { rating: formRating, score: Math.round(formRating * 20) } : {}),
    };

    setIsSubmittingEdit(true);
    const saved = await updateBuyerVendor(selectedVendorForCrud.id, updates);
    setIsSubmittingEdit(false);
    if (saved) {
      setEditModalOpen(false);
      setSelectedVendorForCrud(null);
      void refreshFromDB?.();
    }
  };

  const updateSingleVendorStatus = async (vendor: Partial<VendorEntry>, nextIsActive: boolean): Promise<boolean> => {
    const vendorId = String(vendor.id || '');
    if (typeof setBuyerVendorActiveStatus === 'function') {
      return setBuyerVendorActiveStatus(vendorId, nextIsActive, vendor);
    }
    const nextStatus = (
      nextIsActive
        ? (vendor.previousStatus || 'REGISTERED / NOT EVALUATED')
        : VENDOR_ACTIVE_STATUSES.INACTIVE
    ) as VendorEntry['status'];
    return updateBuyerVendor(vendorId, {
      isActive: nextIsActive,
      disabled: !nextIsActive,
      status: nextStatus,
    });
  };

  // Confirm Single Vendor Active/Inactive Update
  const handleConfirmSingleStatusChange = async () => {
    if (!selectedVendorForCrud || isUpdatingSingleStatus) return;
    const vendorId = selectedVendorForCrud.id;
    setIsUpdatingSingleStatus(true);
    try {
      const res = await updateSingleVendorStatus(selectedVendorForCrud, targetStatusIsActive);
      if (res !== false) {
        void loadUploadHistory();
        setStatusModalOpen(false);
        setSelectedVendorForCrud(null);
      }
    } catch (err) {
      logger.log('ERROR', 'Failed to update vendor status', { error: err, vendorId, nextIsActive: targetStatusIsActive }, 'VENDOR_DIRECTORY');
      showToast(UI_STRINGS.vendorStatusControl.updateFailedTitle, UI_STRINGS.vendorStatusControl.singleUpdateFailedMessage, 'warning');
    } finally {
      setIsUpdatingSingleStatus(false);
    }
  };

  // Open Bulk Status Modal (Mark Inactive / Reactivate)
  const handleOpenBulkStatusModal = (nextIsActive: boolean) => {
    if (selectedVendorIds.length === 0) return;
    setBulkTargetIsActive(nextIsActive);
    setBulkStatusModalOpen(true);
  };

  const canManageVendor = (vendor: Partial<VendorEntry> | null | undefined): boolean =>
    typeof vendor?.canManage === 'boolean'
      ? vendor.canManage
      : canBuyerManageVendor(vendor, activeBuyerAccount, currentUserSession);

  // Confirm Bulk Status Update (Non-destructive Mark Inactive / Activate)
  const resolveBulkTargetVendors = (targetIsActive: boolean): VendorEntry[] => {
    const selectedVendors = mergedVendors.filter(
      (v) => selectedVendorIds.includes(v.id) && canManageVendor(v)
    );
    const targetedVendors = selectedVendors.filter((v) =>
      targetIsActive ? isVendorInactive(v) : isVendorActive(v)
    );
    return targetedVendors.length > 0 ? targetedVendors : selectedVendors;
  };

  const handleBulkStatusConfirm = async () => {
    if (selectedVendorIds.length === 0 || isUpdatingBulkStatus) return;
    setIsUpdatingBulkStatus(true);
    try {
      const effectiveVendors = resolveBulkTargetVendors(bulkTargetIsActive);
      const idsToUpdate = effectiveVendors.length > 0
        ? effectiveVendors.map((v) => v.id)
        : [...selectedVendorIds];

      let updated = false;
      if (typeof setMultipleBuyerVendorsActiveStatus === 'function') {
        updated = await setMultipleBuyerVendorsActiveStatus(idsToUpdate, bulkTargetIsActive, effectiveVendors);
      } else {
        const results = await Promise.all(
          idsToUpdate.map((id) => {
            const vendorRecord = effectiveVendors.find((v) => v.id === id) || { id };
            return updateSingleVendorStatus(vendorRecord, bulkTargetIsActive);
          })
        );
        updated = results.every((r) => r !== false);
      }

      if (updated !== false) {
        void loadUploadHistory();
        setSelectedVendorIds([]);
        setBulkStatusModalOpen(false);
      }
    } catch (err) {
      logger.log('ERROR', 'Failed to bulk update vendor status', { error: err, bulkTargetIsActive }, 'VENDOR_DIRECTORY');
      showToast(UI_STRINGS.vendorStatusControl.updateFailedTitle, UI_STRINGS.vendorStatusControl.bulkUpdateFailedMessage, 'warning');
    } finally {
      setIsUpdatingBulkStatus(false);
    }
  };

  // Helper for granular source badges / origin notes
  const getVendorOriginDetails = (v: any) => {
    const s = String(v.source || '').toLowerCase().trim();
    if (s === 'historical_purchase_dump' || s.includes('purchase_dump')) {
      return {
        origin: 'PO Spend Data Ingestion',
        badgeClass: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
      };
    }
    if (s === 'vendor_master_ingestion' || s.includes('ingestion') || s === 'buyer_uploaded') {
      return {
        origin: 'Vendor Master Ingestion',
        badgeClass: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
      };
    }
    if (s === 'buyer_excel') {
      return {
        origin: 'Buyer Excel Ingest',
        badgeClass: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
      };
    }
    if (s === 'buyer_manual' || s.includes('buyer')) {
      return {
        origin: 'Buyer Manual Empanelment',
        badgeClass: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
      };
    }
    if (s === 'excel' || s === 'category_manager_upload') {
      return {
        origin: 'Category Manager Catalogue',
        badgeClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
      };
    }
    if (s === 'self_onboarded' || s === 'vendor_registration' || s === 'self_registered') {
      return {
        origin: 'Direct Self-Onboarded',
        badgeClass: 'bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800',
      };
    }
    if (s === 'procucev_network' || !isBuyerUploaded(v)) {
      return {
        origin: (v as any).overlap ? 'Overlap (Buyer + Procucev)' : 'Procucev Network Partner',
        badgeClass: 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
      };
    }
    return {
      origin: 'Registered Supplier',
      badgeClass: 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 border-slate-200 dark:border-gray-700',
    };
  };

  // Check if vendor has been used by the buyer in any RFQ or was uploaded by the buyer
  const getVendorRfqEngagement = (vendor: any) => {
    const vName = (vendor.name || '').toLowerCase().trim();
    const vId = (vendor.id || '').toLowerCase().trim();

    // Check all buyer RFQs where this vendor is invited or has bids
    const matchingRfqs = rfqs.filter((r) => {
      const inQuotes = (r.quotes || []).some(
        (q) =>
          (q.vendorName && q.vendorName.toLowerCase().trim() === vName) ||
          (q.vendorId && q.vendorId.toLowerCase().trim() === vId)
      );
      const inFollowUps = (r.followUpData?.vendors || []).some(
        (f) =>
          (f.vendorName && f.vendorName.toLowerCase().trim() === vName) ||
          (f.vendorId && f.vendorId.toLowerCase().trim() === vId)
      );
      return inQuotes || inFollowUps;
    });

    const isUploaded = isBuyerUploaded(vendor);
    const isUsedInRFQ = matchingRfqs.length > 0;
    const isEngaged = isUploaded || isUsedInRFQ;

    let qualificationReason = '';
    if (isUploaded && isUsedInRFQ) {
      qualificationReason = `Buyer Empanelled & Active in ${matchingRfqs.length} RFQ(s)`;
    } else if (isUploaded) {
      qualificationReason = 'Buyer Empanelled Supplier';
    } else if (isUsedInRFQ) {
      qualificationReason = `Used in ${matchingRfqs[0]?.rfqNumber || 'RFQ'}`;
    }

    return {
      isEngaged,
      isUploaded,
      isUsedInRFQ,
      matchingRfqs,
      recentRfqNumber: matchingRfqs[0]?.rfqNumber || null,
      qualificationReason,
    };
  };

  // Open Rating / Revision Modal for any vendor
  // The scores start from the vendor's latest recorded revision, or stay empty.
  // Nothing is estimated for the buyer.
  const openRevisionModal = (vendor: any) => {
    setSelectedVendorForRevision(vendor);
    setQualityScore(vendor.latestRatingRevision?.qualityScore ?? '');
    setCostScore(vendor.latestRatingRevision?.costScore ?? '');
    setDeliveryScore(vendor.latestRatingRevision?.deliveryScore ?? '');
    setRemarks(vendor.latestRatingRevision?.remarks ?? '');
  };

  // Closes the rating and profile popups that an evaluation request was sent from.
  const closeEvaluationRequestPopups = () => {
    setSelectedVendorForRevision(null);
    setRemarks('');
    setViewModalOpen(false);
    setSelectedVendorForCrud(null);
  };

  const closeEditModal = () => {
    setEditModalOpen(false);
    setSelectedVendorForCrud(null);
  };
  const closeViewModal = () => {
    setViewModalOpen(false);
    setFocusCategoryInView(false);
    setSelectedVendorForCrud(null);
  };
  const closeCategoryModal = () => {
    setCategoryModalOpen(false);
    setSelectedVendorForCrud(null);
  };
  const closeStatusModal = () => {
    setStatusModalOpen(false);
    setSelectedVendorForCrud(null);
  };
  const closeBulkStatusModal = () => setBulkStatusModalOpen(false);
  const closeRevisionModal = () => setSelectedVendorForRevision(null);
  const closeUploadHistoryModal = () => {
    setShowUploadHistoryModal(false);
    setSelectedHistoryBatch(null);
    setBatchSearchQuery('');
  };

  const handleBackdropClick =
    (onClose: () => void, blocked = false) =>
      (e: React.MouseEvent<HTMLDivElement>) => {
        if (!blocked && e.target === e.currentTarget) {
          onClose();
        }
      };

  const handleRequestVendorEvaluation = async (vendorToRequest?: any) => {
    const targetVendor = vendorToRequest || selectedVendorForRevision;
    if (!targetVendor || (targetVendor.id != null && requestingEvaluationVendorId === String(targetVendor.id))) return;
    const isAlreadyRequested = Boolean(targetVendor.evaluationRequested);
    if (!hasActiveEvalSubscription) {
      showToast('Subscription Required', 'Subscription required for vendor evaluation', 'warning');
      return;
    }
    if (remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(targetVendor) && !isAlreadyRequested) {
      showToast(
        'Monthly Limit Reached',
        `Monthly limit reached (${usedEvalCount}/${monthlyEvalLimit}). Resets ${evalQuotaResetLabel}.`,
        'warning'
      );
      return;
    }
    if (isVendorInactive(targetVendor)) {
      showToast(UI_STRINGS.vendorStatusControl.updateFailedTitle, UI_STRINGS.vendorStatusControl.inactiveVendorEvalBlocked, 'warning');
      return;
    }

    setRequestingEvaluationVendorId(String(targetVendor.id || ''));
    try {
      // The store asks the server to look for a saved evaluation before it sends any request.
      const isStoredVendor = Array.isArray(buyerVendors) && buyerVendors.some((v) => v.id === targetVendor.id);
      const res = isStoredVendor
        ? await requestVendorEvaluation(targetVendor.id)
        : await requestVendorEvaluation(targetVendor.id, undefined, targetVendor);
      // A request that did not go out keeps the popup open, unless a category must be assigned first.
      if (!res.success) {
        if ((res as { code?: string }).code === 'VENDOR_CATEGORY_REQUIRED') {
          closeEvaluationRequestPopups();
          handleOpenCategoryModal(targetVendor);
        }
        return;
      }
      if (res.evaluationExists && res.evaluation) {
        // A saved evaluation was returned, so no request was sent. Open it.
        closeEvaluationRequestPopups();
        onViewEvaluation(res.evaluation);
        return;
      }
      // The request was sent. The popup closes, and the supplier row shows the requested state from the server.
      closeEvaluationRequestPopups();
    } catch (err: any) {
      logger.log('ERROR', 'Failed to request vendor evaluation', { error: err }, 'VENDOR_SUMMARY');
      showToast(
        UI_STRINGS.vendorEvaluationRequest.requestFailedTitle,
        err?.message || UI_STRINGS.vendorEvaluationRequest.requestFailedFallback,
        'warning'
      );
    } finally {
      setRequestingEvaluationVendorId(null);
    }
  };

  const handleSaveRatingRevision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedVendorForRevision || isSubmittingRevision || isSubmittingRevisionRef.current) return;

    const isEnteredScore = (value: number | string) =>
      value !== '' && Number.isFinite(Number(value)) && Number(value) >= 0 && Number(value) <= 100;
    if (!isEnteredScore(qualityScore) || !isEnteredScore(costScore) || !isEnteredScore(deliveryScore)) {
      showToast('Scores Required', 'Enter quality, cost and delivery scores between 0 and 100.', 'warning');
      return;
    }

    if (!remarks.trim()) {
      showToast('Remarks Required', 'Please provide performance remarks explaining the rating change.', 'warning');
      return;
    }

    isSubmittingRevisionRef.current = true;
    setIsSubmittingRevision(true);
    try {
      const saved = await reviseVendorRating(
        selectedVendorForRevision.id,
        Number(qualityScore),
        Number(costScore),
        Number(deliveryScore),
        remarks,
        selectedVendorForRevision
      );
      if (saved) {
        const targetId = selectedVendorForRevision.id;
        const revisionRecord =
          typeof saved === 'object' && saved !== null
            ? saved
            : {
                timestamp: new Date().toISOString(),
                qualityScore: Number(qualityScore),
                costScore: Number(costScore),
                deliveryScore: Number(deliveryScore),
                remarks: remarks.trim(),
                newRating: normalizeVendorRating(selectedVendorForRevision.rating, selectedVendorForRevision.score) ?? 0,
              };
        setSubmittedRatingRevisions((prev) => ({
          ...prev,
          [targetId]: revisionRecord,
        }));
        setSelectedVendorForCrud((prev: any) =>
          prev && prev.id === targetId
            ? {
                ...prev,
                latestRatingRevision: revisionRecord,
                ...(typeof (revisionRecord as any).newRating === 'number'
                  ? { rating: (revisionRecord as any).newRating }
                  : {}),
              }
            : prev
        );
        setSelectedVendorForRevision(null);
        setRemarks('');
        void refreshFromDB?.();
      }
    } finally {
      isSubmittingRevisionRef.current = false;
      setIsSubmittingRevision(false);
    }
  };

  // Merge evaluations in store onto a vendor list, shared by both tabs.
  const allEvaluations = [...vendorEvaluations];
  const mergeWithEvaluations = (list: VendorEntry[]) =>
    list.map((bv) => {
      const storeEval = findMatchingEvaluation(allEvaluations, bv);
      if (storeEval && typeof storeEval.overallScore === 'number') {
        return {
          ...bv,
          status: storeEval.status || bv.status,
          score: storeEval.overallScore,
          evaluated: true,
          hasRecord: true,
          storeRecord: storeEval,
        };
      }
      if (bv.storeRecord && typeof bv.storeRecord.overallScore === 'number') {
        return {
          ...bv,
          status: bv.storeRecord.status || bv.status,
          score: bv.storeRecord.overallScore,
          evaluated: true,
          hasRecord: true,
        };
      }
      const hasEvaluationRequest = Boolean(bv.evaluationRequested || bv.evaluationRequestedAt);
      const isInactive = isVendorInactive(bv);
      const resolvedStatus = isInactive
        ? VENDOR_ACTIVE_STATUSES.INACTIVE
        : hasEvaluationRequest
        ? 'PENDING EVALUATION'
        : bv.status && bv.status !== 'PENDING EVALUATION' && bv.status !== 'REGISTERED / NOT EVALUATED'
        ? bv.status
        : 'NOT EVALUATED';

      return {
        ...bv,
        status: resolvedStatus as VendorEntry['status'],
        score: typeof bv.score === 'number' ? bv.score : null,
        evaluated: false,
        hasRecord: false,
        storeRecord: null,
      };
    });

  // All buyer vendors come exclusively from backend API state (never localStorage).
  const reconciledBuyerVendors = useMemo<VendorEntry[]>(() => buyerVendors, [buyerVendors]);

  const normalizeBuyerVendorEntry = (vendor: VendorEntry): VendorEntry => {
    const loc = resolveVendorLocationFields({
      location: vendor.location,
      factoryAddress: vendor.factoryAddress,
      city: vendor.city,
      state: vendor.state,
      pincode: vendor.pincode,
    });

    let currentMinors = normalizeVendorCategoryList(vendor.minorCategories);
    if (currentMinors.length === 0) {
      if (Array.isArray(vendor.clientMappedCategories) && vendor.clientMappedCategories.length > 0) {
        currentMinors = normalizeVendorCategoryList(vendor.clientMappedCategories);
      } else if (Array.isArray(vendor.poMinorCategories) && vendor.poMinorCategories.length > 0) {
        currentMinors = normalizeVendorCategoryList(vendor.poMinorCategories);
      } else if (Array.isArray(vendor.vendorSelectedCategories) && vendor.vendorSelectedCategories.length > 0) {
        currentMinors = normalizeVendorCategoryList(vendor.vendorSelectedCategories);
      } else if (Array.isArray(vendor.itemsSupplied) && vendor.itemsSupplied.length > 0) {
        currentMinors = Array.from(
          new Set(
            vendor.itemsSupplied
              .map((it) => resolveMinorCategory(String(it), '', vendor.majorCategory))
              .filter((m) => Boolean(m) && !isPlaceholderVendorCategory(m))
          )
        );
      }
    }

    let finalMajor = typeof vendor.majorCategory === 'string' && !isPlaceholderVendorCategory(vendor.majorCategory)
      ? vendor.majorCategory.trim()
      : '';
    if (!finalMajor && currentMinors.length > 0) {
      finalMajor = findMajorForMinor(currentMinors[0]) || '';
    }

    const resolvedGstin = String(
      vendor.gstin ||
      vendor.gst ||
      (vendor as any).gstNumber ||
      (vendor as any).raw?.gstin ||
      (vendor as any).raw?.gstNumber ||
      (vendor as any).raw?.gst ||
      (vendor as any).storeRecord?.gstin ||
      ''
    ).trim().toUpperCase();

    const hasLocChanges =
      loc.location !== (vendor.location || '') ||
      loc.city !== (vendor.city || '') ||
      loc.state !== (vendor.state || '') ||
      loc.pincode !== (vendor.pincode || '');
    const hasCategoryChanges =
      currentMinors.length !== (vendor.minorCategories || []).length ||
      (finalMajor && finalMajor !== (vendor.majorCategory || ''));
    const hasGstinChanges =
      Boolean(resolvedGstin) && (vendor.gstin !== resolvedGstin || vendor.gst !== resolvedGstin);

    if (!hasLocChanges && !hasCategoryChanges && !hasGstinChanges) {
      return vendor;
    }

    return {
      ...vendor,
      ...(resolvedGstin ? { gstin: resolvedGstin, gst: resolvedGstin } : {}),
      ...(loc.location ? { location: loc.location } : {}),
      ...(loc.city ? { city: loc.city } : {}),
      ...(loc.state ? { state: loc.state } : {}),
      ...(loc.pincode ? { pincode: loc.pincode } : {}),
      ...(finalMajor ? { majorCategory: finalMajor } : {}),
      ...(currentMinors.length > 0 ? { minorCategories: currentMinors } : {}),
    };
  };
  const mergedVendors = mergeWithEvaluations(reconciledBuyerVendors.map(normalizeBuyerVendorEntry)).map((v) => {
    const localRev = submittedRatingRevisions[v.id];
    if (!localRev) return v;
    return {
      ...v,
      latestRatingRevision: localRev,
      ...(typeof localRev.newRating === 'number' ? { rating: localRev.newRating } : {}),
      ...(typeof localRev.newCompositeScore === 'number' ? { score: localRev.newCompositeScore } : {}),
    };
  });
  const buyerUploadedVendorsList = mergedVendors.filter(isBuyerUploaded);

  // Filter categories dynamically (never list empty or placeholder divisions)
  const categories = [
    'ALL',
    ...Array.from(
      new Set(
        buyerUploadedVendorsList
          .map((v) => v.majorCategory)
          .filter((cat): cat is string => Boolean(cat) && !isPlaceholderVendorCategory(cat))
      )
    ),
  ];

  // Helper filter function
  const filterVendorItem = (v: any) => {
    const q = (searchQuery || '').toLowerCase().trim();
    const vName = (v.name || '').toLowerCase();
    const vContact = (v.contactPerson || '').toLowerCase();
    const vEmail = (v.email || '').toLowerCase();
    const vId = (v.id || '').toLowerCase();
    const rawCategory = v.majorCategory || '';
    const vCategory = rawCategory.toLowerCase();
    const vMinors = (v.minorCategories || []).join(' ').toLowerCase();
    const vLocation = (v.location || v.city || v.state || '').toLowerCase();
    const vGstin = (v.gstin || v.gst || v.gstNumber || '').toLowerCase();

    const matchesSearch =
      !q ||
      vName.includes(q) ||
      vContact.includes(q) ||
      vEmail.includes(q) ||
      vId.includes(q) ||
      vCategory.includes(q) ||
      vMinors.includes(q) ||
      vLocation.includes(q) ||
      vGstin.includes(q);

    const matchesCategory = selectedCategory === 'ALL' || rawCategory.toLowerCase() === selectedCategory.toLowerCase();
    const matchesStatus =
      selectedStatus === 'ALL' ||
      (selectedStatus === 'ACTIVE' && isVendorActive(v)) ||
      (selectedStatus === 'INACTIVE' && isVendorInactive(v)) ||
      (selectedStatus === 'EVALUATED' && v.evaluated) ||
      (selectedStatus === 'NOT_EVALUATED' && !v.evaluated && !v.evaluationRequested && !v.evaluationRequestedAt) ||
      (selectedStatus === 'PENDING_EVALUATION' && (v.evaluationRequested || v.evaluationRequestedAt)) ||
      (selectedStatus === 'PREFERRED' && v.status === 'PREFERRED ENTERPRISE SUPPLIER') ||
      (selectedStatus === 'CONDITIONAL' && v.status === 'CONDITIONAL / UNDER REVIEW');

    return matchesSearch && matchesCategory && matchesStatus;
  };

  const buyerFilteredVendors = sortTableRows(
    sortByPincodeMatch(buyerUploadedVendorsList.filter(filterVendorItem)),
    vendorTableSort
  );
  // First load of the directory or awaiting canonical server count summary: show spinners instead of flickering stale counts.
  const isVendorListLoading = Boolean(isLoadingVendors) && buyerFilteredVendors.length === 0;
  const isVendorCountsLoading =
    isVendorListLoading ||
    isLoadingServerSummary ||
    (typeof fetchBuyerDashboardVendorSummary === 'function' &&
      hasSessionToken &&
      loadedSummaryScopeKey !== summaryScopeKey);
  const hasUploadedVendors = Boolean(
    initialSetupCompleted ||
    currentUserSession?.vendorMasterUploaded === true ||
    activeBuyerAccount?.initialSetupCompleted === true ||
    buyerUploadedVendorsList.length > 0
  );

  // Multi-Selection Controls
  const handleToggleSelectVendor = (id: string) => {
    setSelectedVendorIds((prev) =>
      prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
    );
  };

  const handleToggleSelectAll = () => {
    if (selectedVendorIds.length === buyerFilteredVendors.length && buyerFilteredVendors.length > 0) {
      setSelectedVendorIds([]);
    } else {
      setSelectedVendorIds(buyerFilteredVendors.map((v) => v.id).filter(Boolean));
    }
  };

  const handleClearSelection = () => {
    setSelectedVendorIds([]);
  };

  // Horizontal & Firefox-synced vertical scroller synchronization for in-slot navigation
  const topScrollRef = useRef<HTMLDivElement>(null);
  const verticalScrollRef = useRef<HTMLDivElement>(null);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const tableRef = useRef<HTMLTableElement>(null);
  const isSyncingScroll = useRef(false);
  const isSyncingVerticalScroll = useRef(false);
  const [tableScrollWidth, setTableScrollWidth] = useState(2260);
  const [tableScrollHeight, setTableScrollHeight] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);

  const syncScrollPosition = (
    lockRef: React.MutableRefObject<boolean>,
    source: HTMLDivElement | null,
    target: HTMLDivElement | null,
    axis: 'scrollLeft' | 'scrollTop'
  ) => {
    if (lockRef.current || !source || !target) return;
    lockRef.current = true;
    target[axis] = source[axis];
    requestAnimationFrame(() => {
      lockRef.current = false;
    });
  };

  const handleTopScroll = () => {
    syncScrollPosition(isSyncingScroll, topScrollRef.current, tableContainerRef.current, 'scrollLeft');
  };

  const handleVerticalScroll = () => {
    syncScrollPosition(isSyncingVerticalScroll, verticalScrollRef.current, tableContainerRef.current, 'scrollTop');
  };

  const handleTableScroll = () => {
    syncScrollPosition(isSyncingScroll, tableContainerRef.current, topScrollRef.current, 'scrollLeft');
    syncScrollPosition(isSyncingVerticalScroll, tableContainerRef.current, verticalScrollRef.current, 'scrollTop');
  };

  useEffect(() => {
    const el = tableContainerRef.current;
    const updateScrollMetrics = () => {
      if (!tableContainerRef.current) return;
      const { scrollWidth, scrollHeight, clientHeight } = tableContainerRef.current;
      setTableScrollWidth(scrollWidth);
      setTableScrollHeight(scrollHeight);
      setHasVerticalOverflow(scrollHeight > clientHeight);
    };
    updateScrollMetrics();
    window.addEventListener('resize', updateScrollMetrics);
    let observer: ResizeObserver | null = null;
    if (el && typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollMetrics);
      observer.observe(el);
      if (tableRef.current) observer.observe(tableRef.current);
    }
    return () => {
      window.removeEventListener('resize', updateScrollMetrics);
      observer?.disconnect();
    };
  }, [vendorColumns, buyerFilteredVendors]);

  // Ensure Shift + mouse wheel scrolls horizontally even in browsers (e.g. Firefox)
  // that do not translate vertical wheel deltas into deltaX when Shift is held.
  const hasTableRows = buyerFilteredVendors.length > 0;
  useEffect(() => {
    const el = tableContainerRef.current;
    if (!el) return;
    const handleShiftWheel = (event: WheelEvent) => {
      if (event.shiftKey && event.deltaX === 0 && event.deltaY !== 0 && el.scrollWidth > el.clientWidth) {
        event.preventDefault();
        const step = event.deltaMode === 1 ? 16 : 1;
        el.scrollLeft += event.deltaY * step;
      }
    };
    el.addEventListener('wheel', handleShiftWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleShiftWheel);
  }, [hasTableRows]);

  const isStaleCrossAccountQuota = Boolean(
    evaluationQuota?.buyerScopeId &&
    serverVendorSummary?.evaluationQuota?.buyerScopeId &&
    evaluationQuota.buyerScopeId !== serverVendorSummary.evaluationQuota.buyerScopeId
  );
  const effectiveQuota = isStaleCrossAccountQuota
    ? serverVendorSummary?.evaluationQuota || null
    : evaluationQuota || serverVendorSummary?.evaluationQuota || null;
  const hasActiveEvalSubscription = effectiveQuota
    ? Boolean(effectiveQuota.subscriptionActive && (effectiveQuota.monthlyLimit ?? 0) > 0)
    : currentMode !== 'mode_0';
  const monthlyEvalLimit = effectiveQuota
    ? Number(effectiveQuota.monthlyLimit ?? 0)
    : currentMode === 'mode_1'
      ? 10
      : currentMode === 'mode_2'
        ? 25
        : currentMode === 'mode_3'
          ? 50
          : 0;
  const usedEvalCount = Number(effectiveQuota?.used ?? 0);
  const remainingEvalCount = effectiveQuota
    ? Number(effectiveQuota.remaining ?? Math.max(0, monthlyEvalLimit - usedEvalCount))
    : monthlyEvalLimit;
  const evalQuotaResetLabel = effectiveQuota?.resetsAt
    ? new Date(effectiveQuota.resetsAt).toLocaleDateString('en-IN', {
        timeZone: 'Asia/Kolkata',
        day: '2-digit',
        month: 'short',
        year: 'numeric',
      })
    : 'next billing period';

  useEffect(() => {
    if (!hasSessionToken || evaluationQuota || typeof refreshEvaluationQuota !== 'function') return;
    void refreshEvaluationQuota();
  }, [hasSessionToken, evaluationQuota, refreshEvaluationQuota]);

  const isVendorOwnForEvaluation = (v: any): boolean => {
    if (!v) return false;
    const src = String(v.source || '').trim().toLowerCase();
    const isNetwork =
      src === 'procucev_network' || v.isProcucevNetwork === true || isProcucevNetworkVendor(v);
    return isBuyerUploaded(v) && !isNetwork;
  };

  const vendorHasCompletedEvalRecord = (v: any): boolean => {
    if (!v) return false;
    return Boolean(
      (v.storeRecord && typeof v.storeRecord.overallScore === 'number') ||
        allEvaluations.some(
          (e) =>
            ((e.vendorId && e.vendorId === v.id) ||
              (e.vendorName && e.vendorName.toLowerCase() === String(v.name || '').toLowerCase())) &&
            typeof e.overallScore === 'number'
        )
    );
  };

  // Vendor Table Row Renderer (strict single-line Excel-style row)
  const renderVendorCard = (vendor: any) => {
    const isUploaded = isBuyerUploaded(vendor);
    const srcLower = String(vendor?.source || '').trim().toLowerCase();
    const isNetworkVendor =
      srcLower === 'procucev_network' ||
      vendor?.isProcucevNetwork === true ||
      isProcucevNetworkVendor(vendor);
    const isOwnVendor = isUploaded && !isNetworkVendor;
    const canManage = canManageVendor(vendor);
    const originDetails = getVendorOriginDetails(vendor);
    const sourceBadgeLabel = isUploaded
      ? UI_STRINGS.vendorEvaluationSummary.tagBuyerUploaded
      : UI_STRINGS.vendorEvaluationSummary.tagProcucevVendor;
    const sourceBadgeClass = isUploaded
      ? 'bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800/60'
      : 'bg-emerald-50 dark:bg-emerald-950/70 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800/60';
    const inlineRating =
      normalizeVendorRating(vendor.latestRatingRevision?.newRating) ??
      normalizeVendorRating(vendor.rating, vendor.score);

    const hasCompletedEvaluation = vendorHasCompletedEvalRecord(vendor);
    const showEvaluation = isOwnVendor && hasActiveEvalSubscription;
    const showSubscriptionLockedEval = isOwnVendor && !hasActiveEvalSubscription;

    const engagement = getVendorRfqEngagement(vendor);
    const isSelected = selectedVendorIds.includes(vendor.id);
    const vendorInactive = isVendorInactive(vendor);

    return (
      <tr
        key={vendor.id}
        className={`h-10 hover:bg-slate-50/80 dark:hover:bg-gray-800/40 transition-colors whitespace-nowrap ${isSelected ? 'bg-indigo-50/30 dark:bg-indigo-950/20' : ''} ${vendorInactive ? 'opacity-75 bg-slate-50/60 dark:bg-gray-900/40' : ''}`}
      >
        {/* Selection Checkbox */}
        <td className="py-1.5 px-2 w-9 text-center align-middle border border-slate-200 dark:border-gray-800 whitespace-nowrap">
          <input
            type="checkbox"
            checked={isSelected}
            onChange={() => handleToggleSelectVendor(vendor.id)}
            data-testid={`select-vendor-${vendor.id}`}
            aria-label={`Select ${vendor.name}`}
            className="h-4 w-4 rounded border-slate-300 dark:border-gray-700 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
          />
        </td>

        {/* 1. Supplier Name (strictly single-line; inline star pill only, no multi-line revision card) */}
        <td className={getTableColumnClass(vendorColumns, 'name', 'py-1.5 px-2 align-middle border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <h3 className="text-xs font-semibold text-slate-900 dark:text-white flex items-center gap-1.5 whitespace-nowrap" title={vendor.name}>
            <span
              className="truncate max-w-[165px]"
              title={vendor.name}
            >
              {vendor.name}
            </span>
            {inlineRating !== null && (
              <span
                data-testid={`vendor-rating-pill-${vendor.id}`}
                className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded bg-amber-50 dark:bg-amber-950/50 text-amber-700 dark:text-amber-300 border border-amber-200/80 dark:border-amber-800/60 text-[10px] font-bold tabular-nums shrink-0"
                title={`Rating: ${inlineRating.toFixed(1)} / 5.0`}
              >
                <span>{inlineRating.toFixed(1)}</span>
                <Star size={10} className="fill-amber-500 text-amber-500 shrink-0" />
              </span>
            )}
            {showEvaluation && hasCompletedEvaluation && typeof vendor.score === 'number' && vendor.score >= 80 && (
              <ShieldCheck className="text-emerald-500 shrink-0" size={14} />
            )}
          </h3>
        </td>

        {/* 2. Category (single-line primary category + compact +N pill, or + Add Category opening View Profile) */}
        <td className={getTableColumnClass(vendorColumns, 'minorCategories', 'py-1.5 px-2 align-middle border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          {(() => {
            const normalizedRowMinors = normalizeVendorCategoryList(vendor.minorCategories);
            const allCategoriesTooltip = normalizedRowMinors.join(', ');
            return (
              <div className="flex items-center gap-1 whitespace-nowrap">
                {normalizedRowMinors.length > 0 ? (
                  <>
                    <span
                      title={allCategoriesTooltip}
                      className="px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 dark:bg-indigo-950/70 text-indigo-700 dark:text-indigo-300 border border-indigo-200/60 dark:border-indigo-800/50 truncate max-w-[120px] inline-block align-middle"
                    >
                      {normalizedRowMinors[0]}
                    </span>
                    {normalizedRowMinors.length > 1 && (
                      <span
                        title={allCategoriesTooltip}
                        data-testid={`vendor-category-extra-${vendor.id}`}
                        className="px-1.5 py-0.5 rounded text-[10px] font-bold bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 border border-slate-200 dark:border-gray-700 shrink-0"
                      >
                        +{normalizedRowMinors.length - 1}
                      </span>
                    )}
                  </>
                ) : isUploaded || canManage ? (
                  <button
                    type="button"
                    data-testid={`add-category-vendor-${vendor.id}`}
                    onClick={() => handleOpenViewModal(vendor, { focusCategory: true })}
                    className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 hover:bg-amber-100 dark:hover:bg-amber-900/60 transition-colors whitespace-nowrap cursor-pointer"
                    title="Assign category in View Profile"
                  >
                    <Tag size={10} />
                    <span>+ Add Category</span>
                  </button>
                ) : (
                  <span className="text-[11px] text-slate-400 italic whitespace-nowrap">Unassigned</span>
                )}
              </div>
            );
          })()}
        </td>

        {/* 3. Contact Person */}
        <td className={getTableColumnClass(vendorColumns, 'contactPerson', 'py-1.5 px-2 align-middle text-xs text-slate-700 dark:text-slate-200 border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <div
            className="truncate font-medium max-w-[115px]"
            title={vendor.contactPerson || undefined}
          >
            {vendor.contactPerson || '—'}
          </div>
        </td>

        {/* 4. Phone */}
        <td className={getTableColumnClass(vendorColumns, 'phone', 'py-1.5 px-2 align-middle text-xs border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <div
            className="truncate tabular-nums text-slate-600 dark:text-gray-300 max-w-[115px]"
            title={vendor.phone || undefined}
          >
            {vendor.phone || '—'}
          </div>
        </td>

        {/* 5. Email */}
        <td className={getTableColumnClass(vendorColumns, 'email', 'py-1.5 px-2 align-middle text-xs border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <div
            className="truncate text-slate-600 dark:text-gray-300 max-w-[165px]"
            title={vendor.email || undefined}
          >
            {vendor.email || '—'}
          </div>
        </td>

        {/* 6. Primary Source Badge */}
        <td className={getTableColumnClass(vendorColumns, 'source', 'py-1.5 px-2 align-middle border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <span className={`px-2 py-0.5 rounded-full text-[10px] font-semibold border inline-flex items-center gap-1 whitespace-nowrap ${sourceBadgeClass}`}>
            {sourceBadgeLabel}
          </span>
        </td>

        {/* 7. Vendor Code */}
        <td className={getTableColumnClass(vendorColumns, 'vendorCode', 'py-1.5 px-2.5 min-w-[110px] whitespace-nowrap align-middle font-mono text-[11px] text-slate-600 dark:text-gray-300 border border-slate-200 dark:border-gray-800')}>
          <span className="truncate block max-w-[100px]" title={vendor.vendorCode}>
            {vendor.vendorCode}
          </span>
        </td>

        {/* 8. Division (Major Category) */}
        <td className={getTableColumnClass(vendorColumns, 'majorCategory', 'py-1.5 px-2.5 min-w-[140px] max-w-[180px] align-middle border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          <span
            className={`text-[11px] font-semibold truncate max-w-[160px] inline-block align-middle ${isPlaceholderVendorCategory(vendor.majorCategory)
              ? 'text-amber-600 dark:text-amber-400 italic'
              : 'text-slate-600 dark:text-gray-300'
              }`}
            title={
              isPlaceholderVendorCategory(vendor.majorCategory)
                ? UI_STRINGS.vendorCategoryEditor.unassignedDivision
                : vendor.majorCategory
            }
          >
            {isPlaceholderVendorCategory(vendor.majorCategory)
              ? UI_STRINGS.vendorCategoryEditor.unassignedDivision
              : vendor.majorCategory}
          </span>
        </td>

        {/* 9. Secondary Origin Tag */}
        <td className={getTableColumnClass(vendorColumns, 'origin', 'py-1.5 px-2.5 min-w-[150px] whitespace-nowrap align-middle border border-slate-200 dark:border-gray-800')}>
          <span className={`px-1.5 py-0.5 rounded text-[9px] font-bold border ${originDetails.badgeClass}`}>
            {originDetails.origin}
          </span>
        </td>

        {/* 10. RFQ Engagement */}
        <td className={getTableColumnClass(vendorColumns, 'engagement', 'py-1.5 px-2.5 min-w-[150px] whitespace-nowrap align-middle border border-slate-200 dark:border-gray-800')}>
          <div className="flex items-center gap-1 whitespace-nowrap">
            {/* The badge text counts the buyer's RFQs, so it shows a spinner until they have loaded. */}
            {engagement.isEngaged ? (
              <span className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-900/50 inline-flex items-center gap-0.5">
                <CheckCircle2 size={9} />{' '}
                <LoadingValue loading={isRFQListLoading} size={9} label={UI_STRINGS.loadingStates.messages.rfqs}>
                  {engagement.qualificationReason}
                </LoadingValue>
              </span>
            ) : (
              <span
                className="px-1.5 py-0.5 rounded text-[9px] font-bold bg-slate-100 dark:bg-gray-800 text-slate-400 border border-slate-200 dark:border-gray-700 inline-flex items-center gap-0.5"
                title="Vendor neither uploaded nor used in any RFQs by your organization"
              >
                <LoadingValue loading={isRFQListLoading} size={9} label={UI_STRINGS.loadingStates.messages.rfqs}>
                  <Lock size={9} /> No RFQs / Not Uploaded
                </LoadingValue>
              </span>
            )}
          </div>
        </td>

        {/* 11. Location */}
        <td className={getTableColumnClass(vendorColumns, 'location', 'py-1.5 px-2.5 min-w-[160px] max-w-[200px] align-middle text-[11px] border border-slate-200 dark:border-gray-800 whitespace-nowrap')}>
          {(() => {
            const vendorAddress = vendor.location || `${vendor.city || ''}${vendor.city && vendor.state ? ', ' : ''}${vendor.state || ''}`;
            return (
              <div
                className="flex items-center gap-1 text-slate-500 dark:text-gray-400 truncate max-w-[170px]"
                title={vendorAddress || undefined}
              >
                <MapPin size={11} className="shrink-0" />
                <span className="truncate">{vendorAddress || '—'}</span>
              </div>
            );
          })()}
        </td>

        {/* 12. AI Score */}
        <td className={getTableColumnClass(vendorColumns, 'score', 'py-1.5 px-2.5 min-w-[120px] whitespace-nowrap text-center align-middle border border-slate-200 dark:border-gray-800')}>
          {showEvaluation && hasCompletedEvaluation && typeof vendor.score === 'number' ? (
            <span className="text-xs font-mono font-black text-indigo-600 dark:text-indigo-400">
              {vendor.score}%
            </span>
          ) : (
            <span className="text-[11px] font-semibold text-slate-400 italic">
              {!isOwnVendor
                ? 'Own Vendors Only'
                : !hasActiveEvalSubscription
                  ? 'Subscription Required'
                  : 'Not Evaluated'}
            </span>
          )}
        </td>

        {/* 13. Rating */}
        <td className={getTableColumnClass(vendorColumns, 'rating', 'py-1.5 px-2.5 min-w-[120px] whitespace-nowrap text-center align-middle border border-slate-200 dark:border-gray-800')}>
          {(() => {
            const displayRating = normalizeVendorRating(vendor.rating, vendor.score);
            return displayRating !== null ? (
              <div className="text-[10px] font-bold text-amber-600 dark:text-amber-400 inline-flex items-center justify-center gap-0.5 tabular-nums">
                <Star size={10} className="fill-amber-500 text-amber-500" /> {displayRating.toFixed(1)} / 5.0
              </div>
            ) : null;
          })()}
        </td>

        {/* 14. Status - Only show ACTIVE or INACTIVE */}
        <td className={getTableColumnClass(vendorColumns, 'status', 'py-1.5 px-2.5 min-w-[140px] whitespace-nowrap text-center align-middle border border-slate-200 dark:border-gray-800')}>
          {vendorInactive ? (
            <span
              data-testid={`status-badge-inactive-${vendor.id}`}
              title={UI_STRINGS.vendorStatusControl.inactiveTooltip}
              className="px-2 py-0.5 rounded text-[10px] font-bold border inline-flex items-center gap-1 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-900/60"
            >
              <PowerOff size={10} />
              {UI_STRINGS.vendorStatusControl.inactiveBadge}
            </span>
          ) : (
            <span
              data-testid={`status-badge-active-${vendor.id}`}
              title="Active vendor"
              className="px-2 py-0.5 rounded text-[10px] font-bold border inline-flex items-center gap-1 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-900/60"
            >
              <Power size={10} />
              {UI_STRINGS.vendorStatusControl.activeBadge}
            </span>
          )}
        </td>

        {/* Action Buttons Toolbar (Single-line horizontal buttons) */}
        <td className={getTableColumnClass(vendorColumns, 'actions', 'py-1.5 px-2 text-right align-middle whitespace-nowrap border border-slate-200 dark:border-gray-800')}>
          <div className="flex items-center gap-1 flex-nowrap justify-end whitespace-nowrap">
            {/* View Profile Modal Button */}
            <button
              type="button"
              onClick={() => handleOpenViewModal(vendor)}
              className="btn btn-secondary btn-xs font-semibold flex items-center gap-1 shadow-xs"
              title="View Profile"
            >
              <Eye size={11} className="text-indigo-600 dark:text-indigo-400" /> Profile
            </button>

            {/* Mark Inactive / Reactivate Button - Only for buyer-owned vendors */}
            {canManage && (
              <button
                type="button"
                data-testid={vendorInactive ? `enable-vendor-${vendor.id}` : `disable-vendor-${vendor.id}`}
                onClick={() => handleOpenStatusModal(vendor, vendorInactive)}
                className={
                  vendorInactive
                    ? 'btn btn-secondary btn-xs font-semibold text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-950/40 flex items-center gap-1 shadow-xs'
                    : 'btn btn-secondary btn-xs font-semibold text-amber-700 dark:text-amber-400 hover:bg-amber-50 dark:hover:bg-amber-950/40 flex items-center gap-1 shadow-xs'
                }
                title={
                  vendorInactive
                    ? UI_STRINGS.vendorStatusControl.markActiveTitle
                    : UI_STRINGS.vendorStatusControl.markInactiveTitle
                }
              >
                {vendorInactive ? <Power size={11} /> : <PowerOff size={11} />}
                {vendorInactive
                  ? UI_STRINGS.vendorStatusControl.markActiveButton
                  : UI_STRINGS.vendorStatusControl.markInactiveButton}
              </button>
            )}

            {/* Rate Vendor / AI Rating Button */}
            {ENABLE_VENDOR_RATING && isOwnVendor && (
              <button
                type="button"
                disabled={!canManage || !hasActiveEvalSubscription}
                onClick={() => {
                  if (!canManage || !hasActiveEvalSubscription) return;
                  openRevisionModal(vendor);
                }}
                className={`btn btn-amber btn-xs font-bold flex items-center gap-1 shadow-xs ${!canManage || !hasActiveEvalSubscription ? 'opacity-50 cursor-not-allowed' : ''}`}
                title={
                  !hasActiveEvalSubscription
                    ? 'Subscription required for vendor evaluation'
                    : canManage
                      ? 'Rate supplier manually or request vendor evaluation'
                      : 'Read-only: you can only revise ratings for vendors owned by your organization'
                }
              >
                <Star size={11} className="fill-current" /> Revise Rating
              </button>
            )}

            {ENABLE_VENDOR_EVALUATION && isVendorOwnForEvaluation(vendor) && (() => {
              const rowRequesting = isVendorRequestingEval(vendor);
              const rowAlreadyRequested = Boolean(vendor.evaluationRequested);
              const rowQuotaLocked = remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(vendor) && !rowAlreadyRequested;
              const rowLocked = !hasActiveEvalSubscription || rowQuotaLocked;
              return (
                <button
                  type="button"
                  onClick={() => handleRequestVendorEvaluation(vendor)}
                  disabled={
                    rowRequesting ||
                    isVendorInactive(vendor) ||
                    rowLocked
                  }
                  className={
                    rowAlreadyRequested && !rowLocked
                      ? 'btn btn-xs font-semibold border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 flex items-center gap-1 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed'
                      : 'btn btn-secondary btn-xs font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 flex items-center gap-1 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed'
                  }
                  title={
                    !hasActiveEvalSubscription
                      ? 'Subscription required for vendor evaluation'
                      : rowQuotaLocked
                        ? `Monthly limit reached (${usedEvalCount}/${monthlyEvalLimit}). Resets ${evalQuotaResetLabel}.`
                        : isVendorInactive(vendor)
                          ? UI_STRINGS.vendorStatusControl.inactiveVendorEvalBlocked
                          : rowAlreadyRequested
                            ? 'Evaluation request already sent (re-sending does not deduct another credit)'
                            : UI_STRINGS.vendorEvaluationRequest.buttonTooltip
                  }
                >
                  {rowRequesting ? (
                    <Loader2 size={11} className="animate-spin" />
                  ) : rowLocked ? (
                    <Lock size={11} />
                  ) : rowAlreadyRequested ? (
                    <Check size={11} />
                  ) : (
                    <Send size={11} />
                  )}
                  {UI_STRINGS.vendorEvaluationRequest.buttonLabel}
                </button>
              );
            })()}

          </div>
        </td>
      </tr>
    );
  };

  const isDirectoryUnfiltered =
    !searchQuery.trim() && selectedCategory === 'ALL' && selectedStatus === 'ALL';
  const headlineTotalVendors =
    isDirectoryUnfiltered && serverVendorSummary
      ? serverVendorSummary.yourVendorsCount
      : buyerFilteredVendors.length;
  const headlineActiveVendors =
    isDirectoryUnfiltered && serverVendorSummary?.yourVendorsActiveCount !== undefined
      ? serverVendorSummary.yourVendorsActiveCount
      : buyerFilteredVendors.filter((v) => isVendorActive(v)).length;
  const headlineInactiveVendors =
    isDirectoryUnfiltered && serverVendorSummary?.yourVendorsInactiveCount !== undefined
      ? serverVendorSummary.yourVendorsInactiveCount
      : buyerFilteredVendors.filter((v) => isVendorInactive(v)).length;

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">
      {/* Top Action Bar */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <span
          data-testid="buyer-evaluation-quota-pill"
          className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-semibold border ${
            !hasActiveEvalSubscription
              ? 'bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800'
              : remainingEvalCount <= 0
                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                : 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800'
          }`}
          title={
            !hasActiveEvalSubscription
              ? 'Subscription required for vendor evaluation'
              : remainingEvalCount <= 0
                ? `Monthly limit reached (${usedEvalCount}/${monthlyEvalLimit}). Resets ${evalQuotaResetLabel}.`
                : `${remainingEvalCount} evaluations remaining this month (resets ${evalQuotaResetLabel})`
          }
        >
          {!hasActiveEvalSubscription
            ? 'Evaluations: Subscription Required'
            : `Evaluations: ${usedEvalCount} / ${monthlyEvalLimit} this month`}
        </span>
        <div className="flex items-center justify-end gap-2 flex-wrap">
        <button
          type="button"
          onClick={() => {
            loadUploadHistory();
            setShowUploadHistoryModal(true);
          }}
          className="btn btn-secondary btn-sm flex items-center gap-1.5 shadow-sm border-indigo-200 dark:border-indigo-800 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50"
          title="View previous vendor uploads, historical batches, and template data"
        >
          <History size={14} /> Upload History
        </button>
        <AddVendorButton onVendorAdded={handleVendorDirectoryRefresh} />
        {/* Upload Vendor Wizard Button */}
        {onNavigateToWizard && (
          <button
            type="button"
            data-testid="open-upload-vendor-modal"
            onClick={onNavigateToWizard}
            className="btn btn-secondary btn-sm flex items-center gap-1.5 shadow-sm"
          >
            <UploadCloud size={14} /> Upload Vendor
          </button>
        )}
        </div>
      </div>

      {/* Stats Counter Bar */}
      <div className="grid grid-cols-2 md:grid-cols-3 gap-2.5">
        <div className="p-2.5 sm:p-3 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-sm text-center">
          <div className="text-[10px] uppercase font-bold text-slate-400">
            {UI_STRINGS.vendorSummaryStats.totalVendorLabel}
          </div>
          <div className="text-xl sm:text-2xl font-black text-indigo-600 dark:text-indigo-400 mt-0.5">
            <LoadingValue loading={isVendorCountsLoading} size={20}>{headlineTotalVendors}</LoadingValue>
          </div>
        </div>
        <div className="p-2.5 sm:p-3 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-sm text-center">
          <div className="text-[10px] uppercase font-bold text-slate-400">
            {UI_STRINGS.vendorSummaryStats.activeVendorLabel}
          </div>
          <div className="text-xl sm:text-2xl font-black text-emerald-600 dark:text-emerald-400 mt-0.5">
            <LoadingValue loading={isVendorCountsLoading} size={20}>
              {headlineActiveVendors}
            </LoadingValue>
          </div>
        </div>
        <div className="p-2.5 sm:p-3 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-sm text-center">
          <div className="text-[10px] uppercase font-bold text-slate-400">
            {UI_STRINGS.vendorSummaryStats.inactiveVendorLabel}
          </div>
          <div className="text-xl sm:text-2xl font-black text-rose-600 dark:text-rose-400 mt-0.5">
            <LoadingValue loading={isVendorCountsLoading} size={20}>
              {headlineInactiveVendors}
            </LoadingValue>
          </div>
        </div>
      </div>

      {/* Filter and Search Controls */}
      <div className="glass-panel p-2.5 sm:p-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm flex flex-col md:flex-row gap-2.5">
        <div className="relative flex-1">
          <Search size={15} className="absolute left-3 top-2.5 text-slate-400" />
          <input
            type="text"
            placeholder="Search vendors by name, contact, category..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="has-leading-icon text-xs py-1.5"
          />
        </div>

        {/* Category Selector */}
        <div className="w-full md:w-56">
          <select
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="select-field text-xs py-1.5"
          >
            {categories.map((c) => (
              <option key={c} value={c}>
                {c === 'ALL' ? 'All Categories' : c}
              </option>
            ))}
          </select>
        </div>

        {/* Status Selector */}
        <div className="w-full md:w-52">
          <select
            value={selectedStatus}
            onChange={(e) => setSelectedStatus(e.target.value)}
            className="select-field text-xs py-1.5"
          >
            <option value="ALL">{UI_STRINGS.vendorStatusControl.filterAllStatuses}</option>
            <option value="ACTIVE">{UI_STRINGS.vendorStatusControl.filterActiveOnly}</option>
            <option value="INACTIVE">{UI_STRINGS.vendorStatusControl.filterInactiveOnly}</option>
            <option value="PREFERRED">Preferred Status</option>
            <option value="CONDITIONAL">Conditional / Review</option>
          </select>
        </div>
      </div>

      {/* Multi-Selection Controls Bar */}
      <div className="flex items-center justify-between gap-2.5 bg-slate-50 dark:bg-gray-900/60 p-2 sm:p-2.5 rounded-xl border border-slate-200 dark:border-gray-800">
        <div className="flex items-center gap-2.5 flex-wrap min-w-0">
          <label className="flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-gray-300 cursor-pointer">
            <input
              type="checkbox"
              data-testid="select-all-vendors-checkbox"
              checked={buyerFilteredVendors.length > 0 && selectedVendorIds.length === buyerFilteredVendors.length}
              onChange={handleToggleSelectAll}
              className="h-4 w-4 rounded border-slate-300 dark:border-gray-700 text-indigo-600 focus:ring-indigo-500 cursor-pointer"
            />
            <span>
              Select All (<LoadingValue loading={isVendorCountsLoading} size={11}>{headlineTotalVendors}</LoadingValue>{' '}
              suppliers)
            </span>
          </label>
          {selectedVendorIds.length > 0 && (
            <span className="badge badge-purple text-[10px] font-bold">
              {selectedVendorIds.length} Selected
            </span>
          )}
          {selectedVendorIds.length > 0 && (
            <div className="flex items-center gap-2 flex-wrap">
              <button
                type="button"
                onClick={handleClearSelection}
                className="btn btn-ghost btn-xs text-slate-500 hover:text-slate-700 dark:text-gray-400 dark:hover:text-gray-200"
              >
                Clear Selection
              </button>
              <button
                type="button"
                onClick={handleExportSelectedCsv}
                className="btn btn-secondary btn-xs font-semibold"
              >
                Export Selected ({selectedVendorIds.length})
              </button>
              {(() => {
                const selectedSet = new Set(selectedVendorIds);
                const selectedRecords = buyerUploadedVendorsList.filter((v) => selectedSet.has(v.id));
                const inactiveSelectedCount = selectedRecords.filter((v) => isVendorInactive(v)).length;
                const activeSelectedCount = Math.max(0, selectedVendorIds.length - inactiveSelectedCount);
                return (
                  <>
                    {activeSelectedCount > 0 && (
                      <button
                        type="button"
                        data-testid="bulk-disable-vendors-button"
                        onClick={() => handleOpenBulkStatusModal(false)}
                        className="btn btn-xs font-bold flex items-center gap-1.5 shadow-xs bg-amber-600 hover:bg-amber-700 text-white px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                        title={UI_STRINGS.vendorStatusControl.markInactiveTitle}
                      >
                        <PowerOff size={12} />
                        {formatString(UI_STRINGS.vendorStatusControl.bulkDisableButton, { count: activeSelectedCount })}
                      </button>
                    )}
                    {inactiveSelectedCount > 0 && (
                      <button
                        type="button"
                        data-testid="bulk-enable-vendors-button"
                        onClick={() => handleOpenBulkStatusModal(true)}
                        className="btn btn-xs font-bold flex items-center gap-1.5 shadow-xs bg-emerald-600 hover:bg-emerald-700 text-white px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
                        title={UI_STRINGS.vendorStatusControl.markActiveTitle}
                      >
                        <Power size={12} />
                        {formatString(UI_STRINGS.vendorStatusControl.bulkEnableButton, { count: inactiveSelectedCount })}
                      </button>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </div>
        <button
          type="button"
          onClick={createBooleanSetterHandler(setShowVendorColumnSettings, true)}
          data-testid="vendor-directory-column-settings-btn"
          aria-label="Column Settings"
          title="Column Settings"
          className="inline-flex items-center justify-center w-8 h-8 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-gray-700 shadow-xs transition-colors shrink-0 cursor-pointer"
        >
          <Settings size={16} strokeWidth={2} aria-hidden="true" />
        </button>
      </div>

      <ColumnSettingsPopup
        isOpen={showVendorColumnSettings}
        onClose={createBooleanSetterHandler(setShowVendorColumnSettings, false)}
        columns={vendorColumns}
        onSave={setVendorColumns}
        onReset={createColumnResetHandler(BUYER_VENDOR_DIRECTORY_COLUMNS, setVendorColumns)}
        title="Column Settings"
      />

      {/* Vendors Display List */}
      <div className="space-y-2.5">
        {buyerFilteredVendors.length > 0 && (
          <div className="rounded-2xl bg-white dark:bg-gray-900/80 border border-slate-200 dark:border-slate-800 shadow-sm overflow-hidden flex flex-col">
            {/* Top horizontal scroller (always visible even with default columns) */}
            <div className="flex items-stretch w-full border-b border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-800/50">
              <div
                ref={topScrollRef}
                data-testid="vendor-directory-top-scroller"
                onScroll={handleTopScroll}
                className="w-full flex-1 min-w-0 overflow-x-scroll overflow-y-hidden vendor-directory-table-scroll focus:outline-none"
                style={{ height: '14px', overflowX: 'scroll' }}
                tabIndex={-1}
                aria-hidden="true"
              >
                <div style={{ width: `${Math.max(tableScrollWidth, 0)}px`, minWidth: '100%', height: '1px' }} />
              </div>
              {hasVerticalOverflow && (
                <div
                  className="w-[14px] shrink-0 border-l border-slate-200 dark:border-gray-800 vendor-directory-firefox-corner"
                  style={{ height: '14px' }}
                  aria-hidden="true"
                />
              )}
            </div>

            <div className="flex items-stretch w-full">
              <div
                ref={tableContainerRef}
                onScroll={handleTableScroll}
                data-testid="vendor-directory-table-container"
                className="w-full flex-1 min-w-0 max-w-full max-h-[calc(100vh-280px)] overflow-x-auto overflow-y-auto vendor-directory-table-scroll vendor-directory-main-scroll focus:outline-none"
                tabIndex={0}
                role="region"
                aria-label="Vendor Directory Table"
              >
              <table ref={tableRef} className="w-full text-left text-xs border-collapse">
                <thead className="sticky top-0 z-10 bg-slate-50 dark:bg-gray-800 shadow-xs">
                  <tr className="bg-slate-50 dark:bg-gray-800/90 text-slate-500 dark:text-gray-400 font-bold uppercase tracking-wider text-[10px]">
                    <th className="py-2 px-2 w-9 text-center border border-slate-200 dark:border-gray-800">
                      <span className="sr-only">Select</span>
                    </th>
                    {/* 1. Supplier Name */}
                    <th
                      onClick={createColumnSortClickHandler('name', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'name')}
                      className={getTableColumnClass(vendorColumns, 'name', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Supplier Name <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'name')}</span></span>
                    </th>
                    {/* 2. Category */}
                    <th
                      onClick={createColumnSortClickHandler('minorCategories', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'minorCategories')}
                      className={getTableColumnClass(vendorColumns, 'minorCategories', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">{UI_STRINGS.vendorCategorySelect.categoryHeader} <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'minorCategories')}</span></span>
                    </th>
                    {/* 3. Contact Person */}
                    <th
                      onClick={createColumnSortClickHandler('contactPerson', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'contactPerson')}
                      className={getTableColumnClass(vendorColumns, 'contactPerson', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Contact Person <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'contactPerson')}</span></span>
                    </th>
                    {/* 4. Phone */}
                    <th
                      onClick={createColumnSortClickHandler('phone', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'phone')}
                      className={getTableColumnClass(vendorColumns, 'phone', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Phone <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'phone')}</span></span>
                    </th>
                    {/* 5. Email */}
                    <th
                      onClick={createColumnSortClickHandler('email', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'email')}
                      className={getTableColumnClass(vendorColumns, 'email', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Email <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'email')}</span></span>
                    </th>
                    {/* 6. Source */}
                    <th
                      onClick={createColumnSortClickHandler('source', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'source')}
                      className={getTableColumnClass(vendorColumns, 'source', 'py-2 px-2 cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Source <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'source')}</span></span>
                    </th>
                    {/* 7. Vendor Code */}
                    <th
                      onClick={createColumnSortClickHandler('vendorCode', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'vendorCode')}
                      className={getTableColumnClass(vendorColumns, 'vendorCode', 'py-2 px-2.5 min-w-[110px] cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Vendor Code <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'vendorCode')}</span></span>
                    </th>
                    {/* 8. Division */}
                    <th
                      onClick={createColumnSortClickHandler('majorCategory', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'majorCategory')}
                      className={getTableColumnClass(vendorColumns, 'majorCategory', 'py-2 px-2.5 min-w-[140px] cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Division <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'majorCategory')}</span></span>
                    </th>
                    {/* 9. Origin */}
                    <th
                      onClick={createColumnSortClickHandler('origin', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'origin')}
                      className={getTableColumnClass(vendorColumns, 'origin', 'py-2 px-2.5 min-w-[150px] cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Origin <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'origin')}</span></span>
                    </th>
                    {/* 10. RFQ Engagement */}
                    <th
                      onClick={createColumnSortClickHandler('engagement', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'engagement')}
                      className={getTableColumnClass(vendorColumns, 'engagement', 'py-2 px-2.5 min-w-[150px] cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">RFQ Engagement <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'engagement')}</span></span>
                    </th>
                    {/* 11. Location */}
                    <th
                      onClick={createColumnSortClickHandler('location', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'location')}
                      className={getTableColumnClass(vendorColumns, 'location', 'py-2 px-2.5 min-w-[160px] cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center gap-1">Location <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'location')}</span></span>
                    </th>
                    {/* 12. AI Score */}
                    <th
                      onClick={createColumnSortClickHandler('score', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'score')}
                      className={getTableColumnClass(vendorColumns, 'score', 'py-2 px-2.5 min-w-[120px] text-center cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center justify-center gap-1">AI Score <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'score')}</span></span>
                    </th>
                    {/* 13. Rating */}
                    <th
                      onClick={createColumnSortClickHandler('rating', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'rating')}
                      className={getTableColumnClass(vendorColumns, 'rating', 'py-2 px-2.5 min-w-[120px] text-center cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center justify-center gap-1">Rating <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'rating')}</span></span>
                    </th>
                    {/* 14. Status */}
                    <th
                      onClick={createColumnSortClickHandler('status', setVendorTableSort)}
                      aria-sort={getTableAriaSort(vendorTableSort, 'status')}
                      className={getTableColumnClass(vendorColumns, 'status', 'py-2 px-2.5 min-w-[140px] text-center cursor-pointer select-none whitespace-nowrap border border-slate-200 dark:border-gray-800 hover:bg-slate-100 dark:hover:bg-gray-800')}
                    >
                      <span className="inline-flex items-center justify-center gap-1">Status <span aria-hidden="true">{getSortIndicatorSymbol(vendorTableSort, 'status')}</span></span>
                    </th>
                    {/* 15. Action */}
                    <th className={getTableColumnClass(vendorColumns, 'actions', 'py-2 px-2.5 min-w-[220px] text-center whitespace-nowrap border border-slate-200 dark:border-gray-800')}>Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800/60">
                  {buyerFilteredVendors.map(renderVendorCard)}
                </tbody>
              </table>
              </div>
              {hasVerticalOverflow && (
                <div
                  ref={verticalScrollRef}
                  data-testid="vendor-directory-vertical-scroller"
                  onScroll={handleVerticalScroll}
                  className="w-[14px] shrink-0 max-h-[calc(100vh-280px)] border-l border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-800/50 vendor-directory-table-scroll vendor-directory-firefox-vscroll focus:outline-none"
                  tabIndex={-1}
                  aria-hidden="true"
                >
                  <div style={{ width: '1px', height: `${tableScrollHeight}px` }} />
                </div>
              )}
            </div>
          </div>
        )}
        {isVendorListLoading && (
          <div className="p-12 text-center text-slate-500 border border-slate-200 dark:border-gray-800 rounded-2xl bg-white dark:bg-gray-900/60 shadow-xs space-y-3">
            <Loader2 size={24} className="animate-spin text-indigo-600 dark:text-indigo-400 mx-auto" />
            <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
              Loading vendor directory...
            </p>
          </div>
        )}
        {!isVendorListLoading && buyerFilteredVendors.length === 0 && (
          <div className="p-8 text-center text-slate-500 border border-dashed border-slate-200 dark:border-gray-800 rounded-2xl bg-slate-50/50 dark:bg-gray-950/40 space-y-3">
            <div className="p-3 bg-indigo-50 dark:bg-indigo-950/60 rounded-full w-fit mx-auto text-indigo-600 dark:text-indigo-400">
              <Building2 size={24} />
            </div>
            <div>
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-300">
                No vendors match the selected filters.
              </p>
              <p className="text-[11px] text-slate-400 mt-0.5">
                Empanel suppliers manually or batch ingest your vendor master catalog.
              </p>
            </div>
            <div className="flex items-center justify-center gap-2 pt-1">
              <AddVendorButton
                buttonClassName="btn btn-primary btn-xs font-semibold flex items-center gap-1"
                iconSize={12}
                testId="empty-state-add-vendor-modal"
                onVendorAdded={handleVendorDirectoryRefresh}
              />
              {onNavigateToWizard && (
                <button
                  type="button"
                  onClick={onNavigateToWizard}
                  className="btn btn-secondary btn-xs font-semibold flex items-center gap-1"
                >
                  <UploadCloud size={12} /> Ingest Master / POs
                </button>
              )}
            </div>
          </div>
        )}
      </div>



      {/* ========================================================================= */}
      {/* BULK UPLOAD VENDORS MODAL — same real POST /api/vendors/bulk-import path */}
      {/* the category manager uses, scoped server-side to this buyer's own      */}
      {/* private roster (buyerId/addedByBuyerCompany, source 'buyer_excel')     */}
      {/* rather than the shared Procucev network.                              */}
      {/* ========================================================================= */}
      <VendorUploadModal
        isOpen={bulkUploadModalOpen}
        onClose={() => setBulkUploadModalOpen(false)}
        onImportComplete={() => {
          loadUploadHistory();
          setInitialSetupCompleted?.(true);
          void refreshFromDB();
        }}
      />

      {/* ========================================================================= */}
      {/* EDIT VENDOR MODAL */}
      {/* ========================================================================= */}
      {editModalOpen && selectedVendorForCrud && (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="edit-vendor-modal-backdrop"
          onClick={handleBackdropClick(closeEditModal, isSubmittingEdit)}
        >
          <div className="modal-content max-w-2xl p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-indigo-200 dark:border-indigo-800 animate-fade-in max-h-[92vh] flex flex-col">
            {/* Modal Header */}
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-gray-800 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="p-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60">
                  <Pencil size={22} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                    Edit Vendor Profile
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    Update supplier corporate details, categories, contact information, and compliance records.
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={closeEditModal}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800"
              >
                <X size={20} />
              </button>
            </div>

            {renderModalErrorBanner()}

            {/* Modal Body Form */}
            <form onSubmit={handleEditVendorSubmit} noValidate className="overflow-y-auto my-3 space-y-4 pr-1 text-xs">
              {/* Section 1: Basic Company & Brand Details */}
              <div className="space-y-3 p-4 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 block flex items-center gap-1.5">
                  <Building2 size={13} className="text-indigo-600" /> 1. Company &amp; Taxonomy Information
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Company Legal Name <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={formName}
                      onChange={(e) => setFormName(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Brand / Trade Name
                    </label>
                    <input
                      type="text"
                      value={formBrandName}
                      onChange={(e) => setFormBrandName(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                </div>

                {renderVendorDivisionCategorySelector('edit-vendor', false)}

                <div>
                  <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                    Rating (1.0 - 5.0)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="number"
                      min="1.0"
                      max="5.0"
                      step="0.1"
                      value={formRating ?? ''}
                      onChange={(e) => setFormRating(e.target.value === '' ? null : Number(e.target.value))}
                      className="w-24 text-xs p-2 font-mono font-bold rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                    <span className="text-amber-500 font-bold flex items-center gap-1">
                      <Star size={13} className="fill-amber-500" /> {formRating !== null ? `${formRating} / 5.0` : '—'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Section 2: Contact & Location */}
              <div className="space-y-3 p-4 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 block flex items-center gap-1.5">
                  <Mail size={13} className="text-indigo-600" /> 2. Contact &amp; Facility Location
                </span>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Contact Person Name <span className="text-rose-500">*</span>
                    </label>
                    <input
                      type="text"
                      required
                      value={formContactPerson}
                      onChange={(e) => setFormContactPerson(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Designation
                    </label>
                    <input
                      type="text"
                      value={formContactDesignation}
                      onChange={(e) => setFormContactDesignation(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="edit-vendor-email" className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Official Email Address <span className="text-rose-500">*</span>
                    </label>
                    <input
                      id="edit-vendor-email"
                      type="email"
                      required
                      value={formEmail}
                      onChange={(e) => handleVendorEmailChange(e.target.value)}
                      aria-invalid={Boolean(emailFieldError)}
                      aria-describedby={emailFieldError ? 'edit-vendor-email-error' : undefined}
                      className={`w-full text-xs p-2 rounded-lg border bg-white dark:bg-gray-900 ${
                        emailFieldError
                          ? 'border-rose-400 dark:border-rose-600 focus:outline-none focus:ring-2 focus:ring-rose-500/30'
                          : 'border-slate-200 dark:border-gray-700'
                      }`}
                    />
                    {emailFieldError && (
                      <p id="edit-vendor-email-error" className="mt-1 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                        {emailFieldError}
                      </p>
                    )}
                  </div>
                  {renderVendorPhoneField('edit-vendor-phone', UI_STRINGS.addVendorModal.editPhoneLabel)}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="sm:col-span-2">
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">
                      Factory / Office Address &amp; Location
                    </label>
                    <input
                      type="text"
                      value={formLocation}
                      onChange={(e) => setFormLocation(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">City</label>
                    <input
                      type="text"
                      value={formCity}
                      onChange={(e) => setFormCity(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">State</label>
                    <input
                      type="text"
                      value={formState}
                      onChange={(e) => setFormState(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                  <PincodeAutoFillField
                    inputId="edit-vendor-pincode"
                    value={formPincode}
                    onChange={handleFormPincodeChange}
                    validating={formPincodeValidating}
                    verified={isFormPincodeVerified}
                    error={formPincodeError}
                    notice={formPincodeNotice}
                  />
                  <div>
                    <label className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">Country</label>
                    <input
                      type="text"
                      value={formCountry}
                      onChange={(e) => setFormCountry(e.target.value)}
                      className="w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900"
                    />
                  </div>
                </div>
              </div>

              {/* Section 3: Statutory & Commercial Identifiers. Locked: these come from the supplier registration. */}
              <div className="space-y-3 p-4 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
                <div className="flex items-center justify-between pb-1 border-b border-slate-200 dark:border-gray-800">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 flex items-center gap-1.5">
                    <FileText size={13} className="text-indigo-600 dark:text-indigo-400" /> {UI_STRINGS.vendorStatutory.editHeading}
                  </span>
                  <span
                    data-testid="statutory-locked-badge"
                    className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 flex items-center gap-1"
                  >
                    <Lock size={11} /> {UI_STRINGS.vendorStatutory.lockedBadge}
                  </span>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-gray-400">{UI_STRINGS.vendorStatutory.lockedNote}</p>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <span className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">{UI_STRINGS.vendorStatutory.editGstLabel}</span>
                    <span
                      data-testid="edit-statutory-gstin"
                      className="block w-full text-xs p-2 font-mono rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-100/70 dark:bg-gray-800/50 text-slate-600 dark:text-gray-400"
                    >
                      {statutoryText(
                        selectedVendorForCrud.gstin ||
                        selectedVendorForCrud.gst ||
                        (selectedVendorForCrud as any).gstNumber ||
                        (selectedVendorForCrud as any).raw?.gstin ||
                        (selectedVendorForCrud as any).raw?.gstNumber ||
                        (selectedVendorForCrud as any).storeRecord?.gstin
                      )}
                    </span>
                  </div>
                  <div>
                    <span className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">{UI_STRINGS.vendorStatutory.editPanLabel}</span>
                    <span
                      data-testid="edit-statutory-pan"
                      className="block w-full text-xs p-2 font-mono rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-100/70 dark:bg-gray-800/50 text-slate-600 dark:text-gray-400"
                    >
                      {statutoryText(usablePan(selectedVendorForCrud.pan))}
                    </span>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <span className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">{UI_STRINGS.vendorStatutory.editMsmeLabel}</span>
                    <span
                      data-testid="edit-statutory-msme"
                      className="block w-full text-xs p-2 font-mono rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-100/70 dark:bg-gray-800/50 text-slate-600 dark:text-gray-400"
                    >
                      {statutoryText(selectedVendorForCrud.msme)}
                    </span>
                  </div>
                  <div>
                    <span className="block font-semibold text-slate-700 dark:text-gray-300 mb-1">{UI_STRINGS.vendorStatutory.editTurnoverLabel}</span>
                    <span
                      data-testid="edit-statutory-turnover"
                      className="block w-full text-xs p-2 rounded-lg border border-slate-200 dark:border-gray-700 bg-slate-100/70 dark:bg-gray-800/50 text-slate-600 dark:text-gray-400"
                    >
                      {statutoryText(selectedVendorForCrud.annualTurnover)}
                    </span>
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => {
                    setEditModalOpen(false);
                    setSelectedVendorForCrud(null);
                  }}
                  disabled={isSubmittingEdit}
                  className="btn btn-ghost btn-sm disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isSubmittingEdit}
                  className="btn btn-primary btn-sm font-bold flex items-center gap-1.5 shadow-md disabled:opacity-60"
                >
                  {isSubmittingEdit ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                  {isSubmittingEdit ? UI_STRINGS.vendorCategoryEditor.savingButton : 'Save Changes'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* VIEW VENDOR DETAILS / PROFILE MODAL */}
      {/* ========================================================================= */}
      {viewModalOpen && selectedVendorForCrud && (() => {
        const viewDisplayRating =
          normalizeVendorRating(selectedVendorForCrud.latestRatingRevision?.newRating) ??
          normalizeVendorRating(selectedVendorForCrud.rating, selectedVendorForCrud.score) ??
          normalizeVendorRating(selectedVendorForCrud.storeRecord?.rating, selectedVendorForCrud.storeRecord?.overallScore) ??
          (typeof (selectedVendorForCrud as any).actualRating === 'number' ? (selectedVendorForCrud as any).actualRating : null);
        const viewInactive = isVendorInactive(selectedVendorForCrud);
        const viewCanManage = canManageVendor(selectedVendorForCrud);
        const viewAddress =
          selectedVendorForCrud.location ||
          `${selectedVendorForCrud.city || ''}${selectedVendorForCrud.city && selectedVendorForCrud.state ? ', ' : ''}${selectedVendorForCrud.state || ''} ${selectedVendorForCrud.country || 'India'}`.trim();

        return (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="view-vendor-modal-backdrop"
          onClick={handleBackdropClick(closeViewModal)}
        >
          <div className="modal-content max-w-5xl w-[92vw] p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-indigo-200 dark:border-indigo-800 animate-fade-in max-h-[92vh] flex flex-col">
            {/* Compact Single-Row Top Header */}
            <div className="flex items-center justify-between gap-3 pb-3.5 border-b border-slate-200 dark:border-gray-800 shrink-0">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="p-2 rounded-xl bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60 shrink-0">
                  <Building2 size={20} />
                </div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white truncate" title={selectedVendorForCrud.name}>
                  {selectedVendorForCrud.name}
                </h3>
                <span
                  data-testid="view-profile-header-rating"
                  className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800/60 shrink-0 tabular-nums whitespace-nowrap"
                >
                  <Star size={12} className="fill-amber-500 text-amber-500 shrink-0" />
                  {viewDisplayRating !== null ? `${viewDisplayRating.toFixed(1)} / 5.0` : '—'}
                </span>
                <span
                  data-testid="view-profile-header-status"
                  className={`px-2.5 py-0.5 rounded-full text-[11px] font-bold border shrink-0 whitespace-nowrap ${
                    viewInactive
                      ? 'bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border-rose-200 dark:border-rose-800'
                      : 'bg-emerald-50 dark:bg-emerald-950/50 text-emerald-700 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800'
                  }`}
                >
                  {viewInactive ? UI_STRINGS.vendorStatusControl.inactiveBadge : UI_STRINGS.vendorStatusControl.activeBadge}
                </span>
              </div>
              <button
                type="button"
                onClick={closeViewModal}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 shrink-0"
              >
                <X size={20} />
              </button>
            </div>

            {/* Modal Body: 4 Full-Width Stacked Rows */}
            <div className="overflow-y-auto my-3.5 space-y-3 pr-1 text-xs">
              {/* Row 1: CONTACT & FACILITY INFORMATION (Single 4-Column Row, Single-Line Labels & Values) */}
              <div className="p-4 rounded-xl bg-slate-50/70 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-2.5">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 flex items-center gap-1.5">
                  <MapPin size={13} className="text-indigo-600" /> Contact &amp; Facility Information
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-[1fr_1.6fr_0.95fr_1.25fr] gap-5 text-slate-700 dark:text-gray-300">
                  <div className="min-w-0">
                    <span className="text-slate-400 block text-[10px] font-semibold whitespace-nowrap">Primary Contact Person:</span>
                    <span
                      className="font-semibold text-slate-900 dark:text-white block whitespace-nowrap truncate"
                      title={
                        selectedVendorForCrud.contactDesignation
                          ? `${selectedVendorForCrud.contactPerson || '—'} (${selectedVendorForCrud.contactDesignation})`
                          : selectedVendorForCrud.contactPerson || '—'
                      }
                    >
                      {selectedVendorForCrud.contactPerson || '—'}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 block text-[10px] font-semibold whitespace-nowrap">Official Email:</span>
                    <span
                      className="font-mono text-indigo-600 dark:text-indigo-400 block whitespace-nowrap truncate"
                      title={selectedVendorForCrud.email || undefined}
                    >
                      {selectedVendorForCrud.email || '—'}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 block text-[10px] font-semibold whitespace-nowrap">Phone / Mobile:</span>
                    <span
                      className="tabular-nums block whitespace-nowrap truncate"
                      title={selectedVendorForCrud.phone || undefined}
                    >
                      {selectedVendorForCrud.phone || '—'}
                    </span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 block text-[10px] font-semibold whitespace-nowrap">Location / Address:</span>
                    <span
                      className="block whitespace-nowrap truncate"
                      title={viewAddress || undefined}
                    >
                      {viewAddress || '—'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Row 2: STATUTORY & FINANCIAL REGISTRATION (Single 4-Column Row) */}
              <div className="p-4 rounded-xl bg-slate-50/70 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-2.5">
                <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 flex items-center gap-1.5">
                  <FileCheck size={13} className="text-indigo-600 dark:text-indigo-400" /> {UI_STRINGS.vendorStatutory.viewHeading}
                </span>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-5 text-slate-700 dark:text-gray-300 font-mono text-[11px]">
                  <div className="min-w-0">
                    <span className="text-slate-400 font-sans block text-[10px] font-semibold whitespace-nowrap">{UI_STRINGS.vendorStatutory.gstLabel}</span>
                    <strong data-testid="view-statutory-gstin" className="block whitespace-nowrap truncate">
                      {statutoryText(
                        selectedVendorForCrud.gstin ||
                        selectedVendorForCrud.gst ||
                        (selectedVendorForCrud as any).gstNumber ||
                        (selectedVendorForCrud as any).raw?.gstin ||
                        (selectedVendorForCrud as any).raw?.gstNumber ||
                        (selectedVendorForCrud as any).storeRecord?.gstin
                      )}
                    </strong>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 font-sans block text-[10px] font-semibold whitespace-nowrap">{UI_STRINGS.vendorStatutory.panLabel}</span>
                    <strong data-testid="view-statutory-pan" className="block whitespace-nowrap truncate">{statutoryText(usablePan(selectedVendorForCrud.pan))}</strong>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 font-sans block text-[10px] font-semibold whitespace-nowrap">{UI_STRINGS.vendorStatutory.msmeLabel}</span>
                    <span data-testid="view-statutory-msme" className="block whitespace-nowrap truncate">{statutoryText(selectedVendorForCrud.msme)}</span>
                  </div>
                  <div className="min-w-0">
                    <span className="text-slate-400 font-sans block text-[10px] font-semibold whitespace-nowrap">{UI_STRINGS.vendorStatutory.turnoverLabel}</span>
                    <span className="font-sans font-semibold block whitespace-nowrap truncate" data-testid="view-statutory-turnover">{statutoryText(selectedVendorForCrud.annualTurnover)}</span>
                  </div>
                </div>
              </div>

              {/* Row 3: PROCUREMENT TAXONOMY & PRODUCTS */}
              <div
                data-testid="view-profile-taxonomy-row"
                className={`p-4 rounded-xl bg-slate-50/70 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-2.5 ${
                  focusCategoryInView ? 'ring-2 ring-amber-400/80' : ''
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300 flex items-center gap-1.5">
                    <Layers size={13} className="text-indigo-600" /> Procurement Taxonomy &amp; Products
                  </span>
                  {viewCanManage && (
                    <button
                      ref={viewProfileCategoryBtnRef}
                      type="button"
                      data-testid="view-profile-edit-category-button"
                      onClick={() => {
                        const vendor = selectedVendorForCrud;
                        setViewModalOpen(false);
                        setFocusCategoryInView(false);
                        handleOpenCategoryModal(vendor);
                      }}
                      className="btn btn-secondary btn-xs font-semibold flex items-center gap-1 shrink-0"
                    >
                      <Tag size={11} />
                      {normalizeVendorCategoryList(selectedVendorForCrud.minorCategories).length > 0
                        ? UI_STRINGS.vendorCategoryEditor.editCategoryButton
                        : UI_STRINGS.vendorCategoryEditor.addCategoryButton}
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-slate-700 dark:text-gray-300">
                  <div>
                    <span className="text-slate-400 block text-[10px] font-semibold">{UI_STRINGS.vendorCategorySelect.divisionViewPrefix}</span>
                    <strong className={isPlaceholderVendorCategory(selectedVendorForCrud.majorCategory) ? 'text-amber-600 dark:text-amber-400 italic' : 'text-slate-900 dark:text-white'}>
                      {isPlaceholderVendorCategory(selectedVendorForCrud.majorCategory)
                        ? UI_STRINGS.vendorCategoryEditor.unassignedDivision
                        : selectedVendorForCrud.majorCategory}
                    </strong>
                  </div>
                  <div>
                    <span className="text-slate-400 block text-[10px] font-semibold">Categories:</span>
                    <div className="flex flex-wrap gap-1.5 mt-1">
                      {(() => {
                        const viewMinors = normalizeVendorCategoryList(selectedVendorForCrud.minorCategories);
                        return viewMinors.length > 0 ? (
                          viewMinors.map((m: string) => (
                            <span
                              key={m}
                              className="px-2 py-0.5 rounded text-[10px] font-semibold bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200/50"
                            >
                              {m}
                            </span>
                          ))
                        ) : (
                          <span className="text-slate-400 italic">No specific categories tagged</span>
                        );
                      })()}
                    </div>
                  </div>
                </div>
              </div>

              {/* Row 4: Rating & Review (Latest Rating Revision) */}
              {selectedVendorForCrud.latestRatingRevision ? (
                <div
                  data-testid="view-profile-rating-revision-card"
                  className="p-4 rounded-xl bg-amber-50/70 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-900/50 space-y-1.5"
                >
                  <div className="flex items-center justify-between gap-2 text-amber-900 dark:text-amber-300 font-bold">
                    <span className="flex items-center gap-1.5">
                      <Star size={13} className="fill-amber-500 text-amber-500" /> Latest Rating Revision
                    </span>
                    <span className="text-[10px] font-normal text-slate-500 dark:text-gray-400 tabular-nums">
                      {selectedVendorForCrud.latestRatingRevision.timestamp}
                    </span>
                  </div>
                  {selectedVendorForCrud.latestRatingRevision.remarks && (
                    <p className="italic text-slate-700 dark:text-gray-300">
                      &ldquo;{selectedVendorForCrud.latestRatingRevision.remarks}&rdquo;
                    </p>
                  )}
                  <div className="flex items-center justify-between gap-3 flex-wrap pt-1 text-[11px] text-slate-600 dark:text-gray-400">
                    <div className="flex items-center gap-3 flex-wrap">
                      <span>Quality: {selectedVendorForCrud.latestRatingRevision.qualityScore}</span>
                      <span>Cost: {selectedVendorForCrud.latestRatingRevision.costScore}</span>
                      <span>Delivery: {selectedVendorForCrud.latestRatingRevision.deliveryScore}</span>
                      <span className="font-bold text-amber-700 dark:text-amber-400">
                        → Rating: {selectedVendorForCrud.latestRatingRevision.newRating} ★
                      </span>
                    </div>
                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={() =>
                          selectedVendorForCrud.latestRatingRevision &&
                          openRatingRevisionEmailModal(selectedVendorForCrud.latestRatingRevision)
                        }
                        className="font-bold text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                      >
                        <Mail size={11} /> View Dispatched Email Notice
                      </button>
                      {ENABLE_VENDOR_RATING && viewCanManage && (
                        <button
                          type="button"
                          disabled={!hasActiveEvalSubscription}
                          onClick={() => {
                            if (!hasActiveEvalSubscription) return;
                            const target = selectedVendorForCrud;
                            setViewModalOpen(false);
                            openRevisionModal(target);
                          }}
                          className={`btn btn-amber btn-xs font-bold flex items-center gap-1${!hasActiveEvalSubscription ? ' opacity-50 cursor-not-allowed' : ''}`}
                          title={
                            !hasActiveEvalSubscription
                              ? 'Subscription required for vendor evaluation'
                              : 'Rate supplier manually or request vendor evaluation'
                          }
                        >
                          <Star size={11} className="fill-current" /> Revise Rating
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div
                  data-testid="view-profile-rating-revision-card"
                  className="p-4 rounded-xl bg-amber-50/40 dark:bg-amber-950/20 border border-amber-200/70 dark:border-amber-900/40 flex items-center justify-between gap-3"
                >
                  <div className="flex items-center gap-2 text-amber-900 dark:text-amber-300 font-bold">
                    <Star size={13} className="fill-amber-500 text-amber-500" />
                    <span>Latest Rating Revision</span>
                    <span className="text-[11px] font-normal text-slate-500 dark:text-gray-400">
                      — No rating revisions recorded yet.
                    </span>
                  </div>
                  {ENABLE_VENDOR_RATING && viewCanManage && (
                    <button
                      type="button"
                      disabled={!hasActiveEvalSubscription}
                      onClick={() => {
                        if (!hasActiveEvalSubscription) return;
                        const target = selectedVendorForCrud;
                        setViewModalOpen(false);
                        openRevisionModal(target);
                      }}
                      className={`btn btn-amber btn-xs font-bold flex items-center gap-1 shrink-0${!hasActiveEvalSubscription ? ' opacity-50 cursor-not-allowed' : ''}`}
                      title={
                        !hasActiveEvalSubscription
                          ? 'Subscription required for vendor evaluation'
                          : 'Rate supplier manually or request vendor evaluation'
                      }
                    >
                      <Star size={11} className="fill-current" /> Revise Rating
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Actions */}
            <div className="flex items-center justify-between pt-3 border-t border-slate-200 dark:border-gray-800">
              <div className="flex items-center gap-2 flex-wrap">
                {ENABLE_EDIT_VENDOR_PROFILE && viewCanManage && (
                  <button
                    type="button"
                    onClick={() => {
                      setViewModalOpen(false);
                      handleOpenEditModal(selectedVendorForCrud);
                    }}
                    className="btn btn-secondary btn-sm font-semibold flex items-center gap-1.5"
                  >
                    <Pencil size={13} /> Edit Profile
                  </button>
                )}
                {viewCanManage && (
                  <button
                    type="button"
                    data-testid="view-profile-status-toggle-button"
                    onClick={() => {
                      const target = selectedVendorForCrud;
                      setViewModalOpen(false);
                      handleOpenStatusModal(target, isVendorInactive(target));
                    }}
                    className={
                      isVendorInactive(selectedVendorForCrud)
                        ? 'btn btn-secondary btn-sm font-semibold text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5'
                        : 'btn btn-secondary btn-sm font-semibold text-amber-700 dark:text-amber-300 flex items-center gap-1.5'
                    }
                  >
                    {isVendorInactive(selectedVendorForCrud) ? <Power size={13} /> : <PowerOff size={13} />}
                    {isVendorInactive(selectedVendorForCrud)
                      ? UI_STRINGS.vendorStatusControl.markActiveButton
                      : UI_STRINGS.vendorStatusControl.markInactiveButton}
                  </button>
                )}
                {ENABLE_VENDOR_EVALUATION && isVendorOwnForEvaluation(selectedVendorForCrud) && (
                  <button
                    type="button"
                    onClick={() => handleRequestVendorEvaluation(selectedVendorForCrud)}
                    disabled={
                      isVendorRequestingEval(selectedVendorForCrud) ||
                      isVendorInactive(selectedVendorForCrud) ||
                      !hasActiveEvalSubscription ||
                      (remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(selectedVendorForCrud) && !selectedVendorForCrud.evaluationRequested)
                    }
                    className={
                      selectedVendorForCrud.evaluationRequested && hasActiveEvalSubscription
                        ? 'btn btn-sm font-semibold border border-emerald-300 dark:border-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 hover:bg-emerald-100 dark:hover:bg-emerald-900/50 flex items-center gap-1.5 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed'
                        : 'btn btn-secondary btn-sm font-semibold text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50 flex items-center gap-1.5 shadow-xs disabled:opacity-50 disabled:cursor-not-allowed'
                    }
                    title={
                      !hasActiveEvalSubscription
                        ? 'Subscription required for vendor evaluation'
                        : remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(selectedVendorForCrud) && !selectedVendorForCrud.evaluationRequested
                          ? `Monthly limit reached (${usedEvalCount}/${monthlyEvalLimit}). Resets ${evalQuotaResetLabel}.`
                          : isVendorInactive(selectedVendorForCrud)
                            ? UI_STRINGS.vendorStatusControl.inactiveVendorEvalBlocked
                            : selectedVendorForCrud.evaluationRequested
                              ? 'Evaluation request already sent (re-sending does not deduct another credit)'
                              : UI_STRINGS.vendorEvaluationRequest.buttonTooltip
                    }
                  >
                    {isVendorRequestingEval(selectedVendorForCrud) ? (
                      <Loader2 size={13} className="animate-spin" />
                    ) : !hasActiveEvalSubscription || (remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(selectedVendorForCrud) && !selectedVendorForCrud.evaluationRequested) ? (
                      <Lock size={13} />
                    ) : selectedVendorForCrud.evaluationRequested ? (
                      <Check size={13} />
                    ) : (
                      <Send size={13} />
                    )}
                    {UI_STRINGS.vendorEvaluationRequest.buttonLabel}
                  </button>
                )}
                {ENABLE_VIEW_360_EVALUATION && isVendorOwnForEvaluation(selectedVendorForCrud) && (
                  hasActiveEvalSubscription ? (
                    <button
                      type="button"
                      onClick={async () => {
                        const target = selectedVendorForCrud;
                        let evalRec =
                          (target as any).storeRecord ||
                          findMatchingEvaluation(vendorEvaluations, target);
                        if (!evalRec && fetchVendorEvaluation) {
                          try {
                            evalRec = await fetchVendorEvaluation(target.id || target.name);
                          } catch {
                            // ignore fetch error
                          }
                        }
                        if (!evalRec || typeof evalRec.overallScore !== 'number') {
                          showToast('Not evaluated', 'No evaluation record exists for this vendor yet.', 'info');
                          return;
                        }
                        setViewModalOpen(false);
                        setSelectedVendorForCrud(null);
                        onViewEvaluation(evalRec);
                      }}
                      className="btn btn-secondary btn-sm font-semibold flex items-center gap-1.5"
                    >
                      <FileCheck size={13} /> View 360° Evaluation <ChevronRight size={13} />
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled
                      className="btn btn-secondary btn-sm font-semibold flex items-center gap-1.5 opacity-50 cursor-not-allowed"
                      title="Subscription required for vendor evaluation"
                    >
                      <Lock size={12} /> View 360° Evaluation
                    </button>
                  )
                )}
              </div>

              <button
                type="button"
                onClick={() => {
                  setViewModalOpen(false);
                  setSelectedVendorForCrud(null);
                }}
                className="btn btn-primary btn-sm font-bold"
              >
                Close
              </button>
            </div>
          </div>
        </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* ASSIGN / UPDATE VENDOR CATEGORY MODAL */}
      {/* ========================================================================= */}
      {categoryModalOpen && selectedVendorForCrud && (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="vendor-category-modal-backdrop"
          onClick={handleBackdropClick(closeCategoryModal, isSavingCategories)}
        >
          <div
            data-testid="vendor-category-modal"
            className="modal-content max-w-lg p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-indigo-200 dark:border-indigo-800 animate-fade-in max-h-[92vh] flex flex-col"
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-gray-800 shrink-0">
              <div className="flex items-center gap-2.5">
                <div className="p-2.5 rounded-xl bg-indigo-50 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60">
                  <Tag size={22} />
                </div>
                <div>
                  <h3 className="text-base font-bold text-slate-900 dark:text-white">
                    {UI_STRINGS.vendorCategoryEditor.modalTitle}
                  </h3>
                  <p className="text-xs text-slate-500 dark:text-gray-400">
                    {formatString(UI_STRINGS.vendorCategoryEditor.modalSubtitle, {
                      vendorName: selectedVendorForCrud.name,
                    })}
                  </p>
                </div>
              </div>
              <button
                type="button"
                data-testid="close-vendor-category-modal"
                disabled={isSavingCategories}
                onClick={closeCategoryModal}
                className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-40"
              >
                <X size={20} />
              </button>
            </div>

            {renderModalErrorBanner()}

            <form onSubmit={handleCategoryModalSubmit} noValidate className="my-4 space-y-4 text-xs">
              {/* Category Guidance & PO Evidence Comparison Box */}
              <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700/60 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                    Current Stored Category:
                  </span>
                  <span className="text-[11px] font-semibold text-slate-700 dark:text-gray-200">
                    {isPlaceholderVendorCategory(selectedVendorForCrud.majorCategory)
                      ? 'Category Not Assigned'
                      : selectedVendorForCrud.majorCategory}
                    {Array.isArray(selectedVendorForCrud.minorCategories) && selectedVendorForCrud.minorCategories.length > 0
                      ? ` (${selectedVendorForCrud.minorCategories.join(', ')})`
                      : ''}
                  </span>
                </div>
                {vendorPoSuggestion && (
                  <div className="pt-2 border-t border-slate-200 dark:border-gray-700 flex items-center justify-between gap-2">
                    <div>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400 block">
                        Suggested from {vendorPoSuggestion.source}:
                      </span>
                      <span className="text-[11px] font-semibold text-slate-800 dark:text-white">
                        {vendorPoSuggestion.majorCategory || 'Multi-Category'}
                        {vendorPoSuggestion.minorCategories.length > 0
                          ? ` (${vendorPoSuggestion.minorCategories.join(', ')})`
                          : ''}
                      </span>
                    </div>
                    <button
                      type="button"
                      data-testid="apply-po-suggestion-button"
                      onClick={() => {
                        if (vendorPoSuggestion.majorCategory) {
                          setFormMajorCategory(vendorPoSuggestion.majorCategory);
                        }
                        if (vendorPoSuggestion.minorCategories.length > 0) {
                          setFormMinorCategories(vendorPoSuggestion.minorCategories);
                        }
                      }}
                      className="btn btn-xs btn-outline btn-primary text-[10px] font-bold shrink-0"
                    >
                      Reset Categories
                    </button>
                  </div>
                )}
              </div>

              {renderVendorDivisionCategorySelector('category-modal', false)}

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-gray-800">
                <button
                  type="button"
                  disabled={isSavingCategories}
                  onClick={() => {
                    setCategoryModalOpen(false);
                    setSelectedVendorForCrud(null);
                  }}
                  className="btn btn-ghost btn-sm disabled:opacity-50"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  data-testid="submit-vendor-category-modal"
                  disabled={isSavingCategories}
                  className="btn btn-primary btn-sm font-bold flex items-center gap-1.5 shadow-md disabled:opacity-60"
                >
                  {isSavingCategories ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
                  {isSavingCategories
                    ? UI_STRINGS.vendorCategoryEditor.savingButton
                    : UI_STRINGS.vendorCategoryEditor.saveCategoriesButton}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* SINGLE VENDOR MARK INACTIVE / REACTIVATE CONFIRMATION MODAL */}
      {/* ========================================================================= */}
      {statusModalOpen && selectedVendorForCrud && (
        <div
          className="modal-overlay !z-[1100]"
          data-testid="single-vendor-status-modal"
          onClick={handleBackdropClick(closeStatusModal, isUpdatingSingleStatus)}
        >
          <div className="modal-content max-w-md p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-amber-200 dark:border-amber-900/60 animate-fade-in flex flex-col">
            <div className="flex items-start gap-3 pb-3 border-b border-slate-200 dark:border-gray-800">
              <div
                className={`p-3 rounded-full shrink-0 ${targetStatusIsActive
                  ? 'bg-emerald-50 dark:bg-emerald-950 text-emerald-600 dark:text-emerald-400'
                  : 'bg-amber-50 dark:bg-amber-950 text-amber-600 dark:text-amber-400'
                  }`}
              >
                {targetStatusIsActive ? <Power size={22} /> : <PowerOff size={22} />}
              </div>
              <div>
                <h3 className="text-base font-bold text-slate-900 dark:text-white">
                  {targetStatusIsActive
                    ? UI_STRINGS.vendorStatusControl.singleEnableTitle
                    : UI_STRINGS.vendorStatusControl.singleDisableTitle}
                </h3>
                <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                  {formatString(
                    targetStatusIsActive
                      ? UI_STRINGS.vendorStatusControl.singleEnableDescription
                      : UI_STRINGS.vendorStatusControl.singleDisableDescription,
                    {
                      vendorName: resolveVendorDisplayName(
                        selectedVendorForCrud,
                        UI_STRINGS.vendorStatusControl.genericVendorLabel
                      ),
                    }
                  )}
                </p>
              </div>
            </div>

            <div
              className={`my-4 p-3 rounded-xl border text-[11px] space-y-1 ${targetStatusIsActive
                ? 'bg-emerald-50/60 dark:bg-emerald-950/30 border-emerald-200 dark:border-emerald-900/40 text-emerald-900 dark:text-emerald-300'
                : 'bg-amber-50/60 dark:bg-amber-950/30 border-amber-200 dark:border-amber-900/40 text-amber-900 dark:text-amber-300'
                }`}
            >
              <p className="font-bold">
                {targetStatusIsActive
                  ? UI_STRINGS.vendorStatusControl.singleEnableBanner
                  : UI_STRINGS.vendorStatusControl.singleDisableBanner}
              </p>
              <p>
                {targetStatusIsActive
                  ? UI_STRINGS.vendorStatusControl.bulkEnableBannerText
                  : UI_STRINGS.vendorStatusControl.singleDisableImpactNote}
              </p>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-gray-800">
              <button
                type="button"
                onClick={() => {
                  setStatusModalOpen(false);
                  setSelectedVendorForCrud(null);
                }}
                disabled={isUpdatingSingleStatus}
                className="btn btn-ghost btn-sm font-semibold disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                data-testid="confirm-vendor-status-button"
                onClick={handleConfirmSingleStatusChange}
                disabled={isUpdatingSingleStatus}
                className={`btn btn-sm font-bold flex items-center gap-1.5 shadow-md text-white px-4 py-2 rounded-xl disabled:opacity-50 ${targetStatusIsActive
                  ? 'bg-emerald-600 hover:bg-emerald-700'
                  : 'bg-amber-600 hover:bg-amber-700'
                  }`}
              >
                {isUpdatingSingleStatus ? (
                  <>
                    <Loader2 size={13} className="animate-spin" /> {UI_STRINGS.vendorStatusControl.bulkUpdatingButton}
                  </>
                ) : targetStatusIsActive ? (
                  <>
                    <Power size={13} /> {UI_STRINGS.vendorStatusControl.confirmEnableButton}
                  </>
                ) : (
                  <>
                    <PowerOff size={13} /> {UI_STRINGS.vendorStatusControl.confirmDisableButton}
                  </>
                )}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================================= */}
      {/* BULK VENDOR MARK INACTIVE / REACTIVATE CONFIRMATION MODAL */}
      {/* ========================================================================= */}
      {bulkStatusModalOpen && (() => {
        const modalTargetVendors = resolveBulkTargetVendors(bulkTargetIsActive);
        const modalTargetIds = modalTargetVendors.length > 0
          ? modalTargetVendors.map((v) => v.id)
          : selectedVendorIds;
        const targetCount = modalTargetIds.length;
        return (
          <div
            className="modal-overlay !z-[1100]"
            data-testid="bulk-vendor-status-modal"
            onClick={handleBackdropClick(closeBulkStatusModal, isUpdatingBulkStatus)}
          >
            <div className="modal-content max-w-lg p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-amber-200 dark:border-amber-900/60 animate-fade-in flex flex-col gap-4">
              <div className="flex items-start justify-between pb-3 border-b border-slate-200 dark:border-gray-800">
                <div className="flex items-center gap-3">
                  <div
                    className={`p-3 rounded-2xl border shrink-0 ${bulkTargetIsActive
                      ? 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-400 border-emerald-200 dark:border-emerald-800/60'
                      : 'bg-amber-50 dark:bg-amber-950/60 text-amber-600 dark:text-amber-400 border-amber-200 dark:border-amber-800/60'
                      }`}
                  >
                    {bulkTargetIsActive ? <Power size={22} /> : <PowerOff size={22} />}
                  </div>
                  <div>
                    <h3 className="text-base font-bold text-slate-900 dark:text-white">
                      {formatString(
                        bulkTargetIsActive
                          ? UI_STRINGS.vendorStatusControl.bulkEnableModalTitle
                          : UI_STRINGS.vendorStatusControl.bulkDisableModalTitle,
                        {
                          count: targetCount,
                          plural: targetCount === 1 ? '' : 's',
                        }
                      )}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                      {UI_STRINGS.vendorStatusControl.bulkModalSubtitle}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  data-testid="close-bulk-status-modal"
                  onClick={() => setBulkStatusModalOpen(false)}
                  disabled={isUpdatingBulkStatus}
                  className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800 disabled:opacity-40"
                >
                  <X size={18} />
                </button>
              </div>

              <div
                className={`p-3 rounded-xl border text-xs flex items-start gap-2.5 ${bulkTargetIsActive
                  ? 'bg-emerald-50/70 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-900/50 text-emerald-900 dark:text-emerald-300'
                  : 'bg-amber-50/70 dark:bg-amber-950/40 border-amber-200 dark:border-amber-900/50 text-amber-900 dark:text-amber-300'
                  }`}
              >
                <AlertCircle
                  size={16}
                  className={`shrink-0 mt-0.5 ${bulkTargetIsActive
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                    }`}
                />
                <div>
                  <p className="font-semibold">
                    {bulkTargetIsActive
                      ? UI_STRINGS.vendorStatusControl.bulkEnableBannerTitle
                      : UI_STRINGS.vendorStatusControl.bulkDisableBannerTitle}
                  </p>
                  <p className="text-[11px] mt-0.5 opacity-90">
                    {bulkTargetIsActive
                      ? UI_STRINGS.vendorStatusControl.bulkEnableBannerText
                      : UI_STRINGS.vendorStatusControl.bulkDisableBannerText}
                  </p>
                </div>
              </div>

              {/* List Preview of Selected Vendors */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-bold text-slate-500 dark:text-slate-400 uppercase tracking-wider px-1">
                  <span>
                    {formatString(UI_STRINGS.vendorStatusControl.bulkSelectedListHeading, { count: targetCount })}
                  </span>
                  <span className="text-[10px] lowercase text-slate-400 font-normal">scroll to view all</span>
                </div>
                <div className="max-h-48 overflow-y-auto space-y-1.5 p-2 rounded-xl bg-slate-50 dark:bg-gray-950/60 border border-slate-200 dark:border-gray-800 divide-y divide-slate-100 dark:divide-gray-800/60">
                  {modalTargetIds.map((id) => {
                    const vendor =
                      mergedVendors.find((v) => v.id === id) ||
                      buyerFilteredVendors.find((v) => v.id === id) ||
                      buyerVendors.find((v) => v.id === id);
                    return (
                      <div key={id} className="pt-1.5 first:pt-0 flex items-center justify-between gap-2 text-xs">
                        <div className="min-w-0 flex-1">
                          <div className="font-semibold text-slate-900 dark:text-slate-100 truncate">
                            {vendor ? vendor.name : id}
                          </div>
                          <div className="text-[10px] text-slate-400 truncate flex items-center gap-1.5">
                            {vendor?.majorCategory && (
                              <span>{vendor.majorCategory}</span>
                            )}
                            {vendor?.majorCategory && vendor?.email && (
                              <span>•</span>
                            )}
                            {vendor?.email && (
                              <span>{vendor.email}</span>
                            )}
                          </div>
                        </div>
                        <span
                          className={`badge text-[9px] font-bold shrink-0 ${bulkTargetIsActive ? 'badge-emerald' : 'badge-amber'
                            }`}
                        >
                          {bulkTargetIsActive
                            ? UI_STRINGS.vendorStatusControl.confirmEnableButton
                            : UI_STRINGS.vendorStatusControl.confirmDisableButton}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-200 dark:border-gray-800">
                <button
                  type="button"
                  onClick={() => setBulkStatusModalOpen(false)}
                  disabled={isUpdatingBulkStatus}
                  className="btn btn-ghost btn-sm font-semibold text-slate-600 dark:text-slate-300"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  data-testid="confirm-bulk-status-button"
                  onClick={handleBulkStatusConfirm}
                  disabled={isUpdatingBulkStatus}
                  className={`btn btn-sm font-bold flex items-center gap-1.5 shadow-md text-white px-4 py-2 rounded-xl disabled:opacity-50 ${bulkTargetIsActive
                    ? 'bg-emerald-600 hover:bg-emerald-700'
                    : 'bg-amber-600 hover:bg-amber-700'
                    }`}
                >
                  {isUpdatingBulkStatus ? (
                    <>
                      <Loader2 size={13} className="animate-spin" /> {UI_STRINGS.vendorStatusControl.bulkUpdatingButton}
                    </>
                  ) : bulkTargetIsActive ? (
                    <>
                      <Power size={13} />{' '}
                      {formatString(UI_STRINGS.vendorStatusControl.bulkConfirmEnableButton, {
                        count: targetCount,
                        plural: targetCount === 1 ? '' : 's',
                      })}
                    </>
                  ) : (
                    <>
                      <PowerOff size={13} />{' '}
                      {formatString(UI_STRINGS.vendorStatusControl.bulkConfirmDisableButton, {
                        count: targetCount,
                        plural: targetCount === 1 ? '' : 's',
                      })}
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ========================================================================= */}
      {/* BUYER VENDOR RATING REVISION MODAL */}
      {/* ========================================================================= */}
      {selectedVendorForRevision &&
        (() => {
          const vendor = selectedVendorForRevision;
          // Previous figures are the vendor's recorded values. A missing value shows a dash.
          const previousRating: number | null = normalizeVendorRating(vendor.rating, vendor.score);
          const previousScore: number | null =
            typeof vendor.score === 'number' && vendor.score > 5
              ? Math.round(vendor.score)
              : previousRating !== null
              ? Math.round(previousRating * 20)
              : null;
          const scoresEntered = [qualityScore, costScore, deliveryScore].every((s) => s !== '');
          const buyerAverage = scoresEntered
            ? parseFloat(((Number(qualityScore) + Number(costScore) + Number(deliveryScore)) / 3).toFixed(2))
            : null;
          const baselineScore = previousScore ?? buyerAverage;
          const newCompositeScore =
            baselineScore !== null && buyerAverage !== null
              ? parseFloat((baselineScore * 0.6 + buyerAverage * 0.4).toFixed(2))
              : null;
          const newRating =
            newCompositeScore !== null
              ? parseFloat((Math.min(5.0, (newCompositeScore / 100) * 5)).toFixed(1))
              : null;
          const previousScoreText = previousScore !== null ? `${previousScore}%` : '—';
          const previousRatingText = previousRating !== null ? `${previousRating} ★` : '—';
          const buyerAverageText = buyerAverage !== null ? `${buyerAverage}%` : '—';
          const newRatingText = newRating !== null ? `${newRating} ★` : '—';
          const newCompositeText = newCompositeScore !== null ? `${Math.round(newCompositeScore)}% Score` : '—';
          const buyerCompany = activeBuyerAccount?.organizationName || '—';

          return (
            <div
              className="modal-overlay !z-[1100]"
              data-testid="revision-modal-backdrop"
              onClick={handleBackdropClick(closeRevisionModal, isSubmittingRevision)}
            >
              <div className="modal-content max-w-xl p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-2xl shadow-2xl border border-amber-300 dark:border-amber-500/40 animate-fade-in max-h-[92vh] flex flex-col">
                {/* Modal Header */}
                <div className="flex items-center justify-between pb-3 border-b border-slate-200 dark:border-gray-800 shrink-0">
                  <div className="flex items-center gap-2.5">
                    <div className="p-2.5 rounded-xl bg-amber-50 dark:bg-amber-600/20 text-amber-600 dark:text-amber-400 border border-amber-200 dark:border-amber-500/30">
                      <Star size={22} className="fill-amber-500 text-amber-500" />
                    </div>
                    <div>
                      <h3 className="text-base font-bold text-slate-900 dark:text-white">
                        Revise Supplier Performance Rating
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-gray-400">
                        Submit operational ratings &amp; feedback for <strong>{vendor.name}</strong>.
                      </p>
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={closeRevisionModal}
                    className="text-slate-400 hover:text-slate-900 dark:hover:text-white p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-gray-800"
                  >
                    <X size={20} />
                  </button>
                </div>

                {/* Modal Body Form */}
                <form onSubmit={handleSaveRatingRevision} noValidate className="overflow-y-auto my-3 space-y-4 pr-1 text-xs">
                  {/* Vendor & Buyer Context Bar */}
                  <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 grid grid-cols-2 gap-2 text-[11px]">
                    <div>
                      <span className="text-[10px] text-slate-400 uppercase font-bold block">Supplier</span>
                      <strong className="text-slate-800 dark:text-gray-200">{vendor.name}</strong>
                      <div className="text-[10px] text-indigo-600 dark:text-indigo-400 font-mono">{vendor.email}</div>
                    </div>
                    <div>
                      <span className="text-[10px] text-slate-400 uppercase font-bold block">Reviewing Buyer</span>
                      <strong className="text-slate-800 dark:text-gray-200">{buyerCompany}</strong>
                      <div className="text-[10px] text-slate-500 font-mono">
                        Current: {previousRatingText} ({previousScoreText})
                      </div>
                    </div>
                  </div>

                  {/* Performance Criteria Inputs (Quality, Cost, Delivery against 100) */}
                  <div className="space-y-3.5 p-4 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800">
                    <div className="flex items-center justify-between gap-2 flex-wrap">
                      <span className="text-[11px] font-bold uppercase tracking-wider text-slate-700 dark:text-gray-300">
                        1. Rate Performance (Manual)
                      </span>
                      {ENABLE_VENDOR_EVALUATION_REQUEST && isVendorOwnForEvaluation(vendor) && (
                        <button
                          type="button"
                          onClick={() => handleRequestVendorEvaluation(vendor)}
                          disabled={
                            isVendorRequestingEval(vendor) ||
                            isVendorInactive(vendor) ||
                            !hasActiveEvalSubscription ||
                            (remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(vendor) && !vendor.evaluationRequested)
                          }
                          className={
                            vendor.evaluationRequested && hasActiveEvalSubscription
                              ? 'btn btn-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed'
                              : 'btn btn-xs font-bold bg-indigo-600 hover:bg-indigo-700 text-white flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50 disabled:cursor-not-allowed'
                          }
                          title={
                            !hasActiveEvalSubscription
                              ? 'Subscription required for vendor evaluation'
                              : remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(vendor) && !vendor.evaluationRequested
                                ? `Monthly limit reached (${usedEvalCount}/${monthlyEvalLimit}). Resets ${evalQuotaResetLabel}.`
                                : isVendorInactive(vendor)
                                  ? UI_STRINGS.vendorStatusControl.inactiveVendorEvalBlocked
                                  : vendor.evaluationRequested
                                    ? 'Evaluation request already sent (re-sending does not deduct another credit)'
                                    : UI_STRINGS.vendorEvaluationRequest.buttonTooltip
                          }
                        >
                          {isVendorRequestingEval(vendor) ? (
                            <Loader2 size={11} className="animate-spin" />
                          ) : !hasActiveEvalSubscription || (remainingEvalCount <= 0 && !vendorHasCompletedEvalRecord(vendor) && !vendor.evaluationRequested) ? (
                            <Lock size={11} />
                          ) : vendor.evaluationRequested ? (
                            <Check size={11} />
                          ) : (
                            <Send size={11} />
                          )}
                          {UI_STRINGS.vendorEvaluationRequest.buttonLabel}
                        </button>
                      )}
                    </div>

                    {vendor.evaluationRequested && (
                      <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-[11px] text-emerald-700 dark:text-emerald-300 font-medium">
                        <Check size={12} className="text-emerald-600 dark:text-emerald-400" />
                        <span>{UI_STRINGS.vendorEvaluationRequest.requestDispatchedBadge}</span>
                        {vendor.evaluationRequestedAt && (
                          <span className="text-slate-400 text-[10px]">
                            ({new Date(vendor.evaluationRequestedAt).toLocaleDateString()})
                          </span>
                        )}
                      </div>
                    )}

                    {/* Quality Score */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-800 dark:text-gray-200">
                          Quality Compliance &amp; Specs adherence:
                        </span>
                        <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400 bg-indigo-50 dark:bg-indigo-950 px-2 py-0.5 rounded border border-indigo-200">
                          {qualityScore} / 100
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        <input
                          type="range"
                          min="0"
                          max="100"
                          value={qualityScore}
                          onChange={(e) => setQualityScore(Number(e.target.value))}
                          className="w-full accent-indigo-600"
                        />
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={qualityScore}
                          onChange={(e) => setQualityScore(Math.min(100, Math.max(0, Number(e.target.value))))}
                          className="w-16 text-center font-mono font-bold text-xs py-1 px-2 rounded-lg border border-slate-200 dark:border-gray-800"
                        />
                      </div>
                    </div>

                    {/* Cost Score */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-800 dark:text-gray-200">
                          Cost Competitiveness &amp; Pricing Fairness:
                        </span>
                        <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950 px-2 py-0.5 rounded border border-emerald-200">
                          {costScore} / 100
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        <input
                          type="range"
                          min="0"
                          max="100"
                          value={costScore}
                          onChange={(e) => setCostScore(Number(e.target.value))}
                          className="w-full accent-emerald-600"
                        />
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={costScore}
                          onChange={(e) => setCostScore(Math.min(100, Math.max(0, Number(e.target.value))))}
                          className="w-16 text-center font-mono font-bold text-xs py-1 px-2 rounded-lg border border-slate-200 dark:border-gray-800"
                        />
                      </div>
                    </div>

                    {/* Delivery Score */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between text-xs">
                        <span className="font-bold text-slate-800 dark:text-gray-200">
                          Delivery Timeliness &amp; OTIF Lead Time:
                        </span>
                        <span className="font-mono font-bold text-amber-600 dark:text-amber-400 bg-amber-50 dark:bg-amber-950 px-2 py-0.5 rounded border border-amber-200">
                          {deliveryScore} / 100
                        </span>
                      </div>
                      <div className="flex items-center gap-3">
                        <input
                          type="range"
                          min="0"
                          max="100"
                          value={deliveryScore}
                          onChange={(e) => setDeliveryScore(Number(e.target.value))}
                          className="w-full accent-amber-600"
                        />
                        <input
                          type="number"
                          min="0"
                          max="100"
                          value={deliveryScore}
                          onChange={(e) => setDeliveryScore(Math.min(100, Math.max(0, Number(e.target.value))))}
                          className="w-16 text-center font-mono font-bold text-xs py-1 px-2 rounded-lg border border-slate-200 dark:border-gray-800"
                        />
                      </div>
                    </div>
                  </div>

                  {/* Two-Tier Average Formula Preview Box */}
                  <div className="p-3.5 rounded-xl bg-gradient-to-r from-slate-50 to-indigo-50/50 dark:from-gray-950 dark:to-indigo-950/30 border border-indigo-200 dark:border-indigo-900/50 space-y-2 text-[11px]">
                    <div className="font-bold text-indigo-900 dark:text-indigo-300 flex items-center justify-between">
                      <span>2. Rating Calculation Preview:</span>
                      <span className="font-mono text-[10px]">
                        {previousScore !== null ? '60% Historical + 40% Buyer Avg' : 'Buyer Average Baseline'}
                      </span>
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-center">
                      <div className="p-2 rounded bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800">
                        <span className="text-[9.5px] text-slate-400 block uppercase">Buyer Input Avg</span>
                        <div className="font-bold font-mono text-indigo-600 text-xs mt-0.5">{buyerAverageText}</div>
                        <span className="text-[9px] text-slate-400">
                          ({qualityScore}+{costScore}+{deliveryScore})/3
                        </span>
                      </div>
                      <div className="p-2 rounded bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800">
                        <span className="text-[9.5px] text-slate-400 block uppercase">Actual Previous</span>
                        <div className="font-bold font-mono text-slate-700 dark:text-gray-300 text-xs mt-0.5">
                          {previousScoreText}
                        </div>
                        <span className="text-[9px] text-slate-400">{previousRatingText}</span>
                      </div>
                      <div className="p-2 rounded bg-emerald-50 dark:bg-emerald-950/50 border border-emerald-300 dark:border-emerald-800">
                        <span className="text-[9.5px] text-emerald-700 dark:text-emerald-300 font-bold block uppercase">
                          New Composite
                        </span>
                        <div className="font-extrabold font-mono text-emerald-700 dark:text-emerald-300 text-sm mt-0.5">
                          {newRatingText}
                        </div>
                        <span className="text-[9px] text-emerald-600 font-bold">{newCompositeText}</span>
                      </div>
                    </div>
                  </div>

                  {/* Remarks & Accolades Textarea */}
                  <div className="space-y-1">
                    <label className="text-[11px] font-bold text-slate-800 dark:text-gray-200 flex items-center justify-between">
                      <span>
                        3. Remarks / Accolades / Performance Notes <span className="text-rose-500">*</span>
                      </span>
                      <span className="text-[10px] text-slate-400 font-normal">Shared directly with vendor</span>
                    </label>
                    <textarea
                      rows={3}
                      required
                      value={remarks}
                      onChange={(e) => setRemarks(e.target.value)}
                      placeholder="Describe specific delivery delays, quality rejection rates, pricing negotiations, or exceptional accolades for this vendor..."
                      className="w-full text-xs p-2.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950"
                    />
                  </div>

                  {/* Mandatory Transparency Notice to Buyer */}
                  <div className="p-3 rounded-xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300/80 dark:border-amber-800/80 text-[10.5px] text-amber-900 dark:text-amber-200 space-y-1">
                    <div className="font-bold flex items-center gap-1.5 text-amber-800 dark:text-amber-300">
                      <AlertCircle size={13} className="shrink-0 text-amber-600" />
                      <span>MANDATORY BUYER TRANSPARENCY NOTICE:</span>
                    </div>
                    <p className="leading-relaxed text-slate-700 dark:text-gray-300">
                      These revised ratings (Quality: {qualityScore}, Cost: {costScore}, Delivery: {deliveryScore}) and
                      your remarks will be <strong>officially emailed to {vendor.email}</strong>. Once submitted, the new
                      aggregate rating ({newRatingText}) will update the platform master directory and will be{' '}
                      <strong>visible to all other enterprise buyers</strong>.
                    </p>
                  </div>

                  {/* Actions */}
                  <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-200 dark:border-gray-800">
                    <button
                      type="button"
                      onClick={() => setSelectedVendorForRevision(null)}
                      className="btn btn-ghost btn-sm"
                      disabled={isSubmittingRevision}
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      className="btn btn-amber btn-sm font-bold flex items-center gap-1.5 shadow-md disabled:opacity-50 disabled:cursor-not-allowed"
                      disabled={isSubmittingRevision}
                    >
                      <Send size={13} /> {isSubmittingRevision ? 'Submitting & Dispatching...' : 'Submit Revision & Dispatch Email'}
                    </button>
                  </div>
                </form>
              </div>
            </div>
          );
        })()}

      {/* ========================================================================= */}
      {/* VENDOR TEMPLATE UPLOAD HISTORY MODAL */}
      {/* ========================================================================= */}
      {showUploadHistoryModal && (
        <div
          className="modal-overlay !z-[1100] animate-fade-in"
          data-testid="upload-history-modal-backdrop"
          onClick={handleBackdropClick(closeUploadHistoryModal)}
        >
          <div
            data-testid="upload-history-modal"
            className="modal-content max-w-5xl p-6 bg-white dark:bg-gray-900 text-slate-900 dark:text-white rounded-3xl shadow-2xl border-2 border-indigo-500/30 dark:border-indigo-500/40 animate-scale-up max-h-[92vh] flex flex-col space-y-4"
          >
            {/* Header */}
            <div className="flex items-center justify-between pb-4 border-b border-slate-100 dark:border-gray-800 shrink-0">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/70 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800/60 flex items-center justify-center shrink-0">
                  <History size={20} />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h3 className="text-base font-black text-slate-900 dark:text-white">
                      {selectedHistoryBatch ? 'Vendor Template Upload Batch Details' : 'Vendor Template Upload History'}
                    </h3>
                    <span className="badge badge-indigo font-bold text-[10px]">
                      {selectedHistoryBatch ? (
                        'Batch Records'
                      ) : (
                        <LoadingValue loading={isUploadHistoryLoading} size={10} label={UI_STRINGS.loadingStates.messages.history}>
                          {`${uploadHistoryList.length} Upload${uploadHistoryList.length === 1 ? '' : 's'} Recorded`}
                        </LoadingValue>
                      )}
                    </span>
                  </div>
                  {selectedHistoryBatch && (
                    <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                      Overview of uploaded supplier document records and batch ingestion metrics.
                    </p>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2">
                {selectedHistoryBatch && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedHistoryBatch(null);
                      setBatchSearchQuery('');
                    }}
                    className="btn btn-secondary btn-xs font-bold text-[11px] flex items-center gap-1"
                  >
                    <ArrowLeft size={12} /> Back to History List
                  </button>
                )}
                <button
                  type="button"
                  onClick={closeUploadHistoryModal}
                  className="p-1.5 rounded-xl text-slate-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors"
                  title="Close upload history"
                >
                  <X size={20} />
                </button>
              </div>
            </div>

            {/* Content Area */}
            <div className="overflow-y-auto flex-1 pr-1 space-y-4">
              {selectedHistoryBatch ? (
                /* ========================================================================= */
                /* DIRECT UPLOADED DOCUMENT RECORDS & ANALYTICS VIEW FOR SELECTED BATCH     */
                /* ========================================================================= */
                (() => {
                  const records = selectedHistoryBatch.records || [];
                  // Counts are the batch's recorded values. Missing values show a dash.
                  const totalCount: number | string = selectedHistoryBatch.total ?? selectedHistoryBatch.imported ?? (records.length > 0 ? records.length : '—');
                  const importedCount: number | string = selectedHistoryBatch.imported ?? totalCount;
                  const duplicateCount: number | string = selectedHistoryBatch.duplicates ?? '—';
                  const uniqueCategories = Array.from(new Set(records.map((r: any) => r.category).filter(Boolean)));
                  const categoriesCount: number | string = records.length > 0
                    ? (uniqueCategories.length > 0 ? uniqueCategories.length : 1)
                    : (selectedHistoryBatch.category ? 1 : '—');

                  const filteredRecords = records.filter((r: any) => {
                    if (!batchSearchQuery.trim()) return true;
                    const q = batchSearchQuery.toLowerCase();
                    return (
                      String(r.name || '').toLowerCase().includes(q) ||
                      String(r.brandName || '').toLowerCase().includes(q) ||
                      String(r.vendorCode || '').toLowerCase().includes(q) ||
                      String(r.contactPerson || '').toLowerCase().includes(q) ||
                      String(r.email || '').toLowerCase().includes(q) ||
                      String(r.phone || '').toLowerCase().includes(q) ||
                      String(r.city || '').toLowerCase().includes(q) ||
                      String(r.state || '').toLowerCase().includes(q) ||
                      String(r.gstin || '').toLowerCase().includes(q) ||
                      String(r.category || '').toLowerCase().includes(q)
                    );
                  });

                  return (
                    <div className="space-y-4 animate-fade-in">
                      {/* Top Action Banner */}
                      <div className="flex items-center justify-between flex-wrap gap-3 p-4 rounded-2xl bg-gradient-to-r from-indigo-50/80 via-purple-50/40 to-blue-50/80 dark:from-indigo-950/40 dark:via-purple-950/20 dark:to-blue-950/40 border border-indigo-200/80 dark:border-indigo-800/60 shadow-xs">
                        <div className="flex items-center gap-3">
                          <div className="w-11 h-11 rounded-2xl bg-white dark:bg-gray-800 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-700 flex items-center justify-center shadow-xs shrink-0">
                            <FileSpreadsheet size={22} />
                          </div>
                          <div>
                            <div className="flex items-center gap-2 flex-wrap">
                              <h4 className="text-sm font-black text-slate-900 dark:text-white font-mono">
                                {selectedHistoryBatch.fileName || '—'}
                              </h4>
                              <span className="badge badge-emerald font-bold text-[10px] flex items-center gap-1">
                                <CheckCircle2 size={10} /> Imported
                              </span>
                            </div>
                            <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                              Batch ID: <span className="font-mono font-semibold">{selectedHistoryBatch.id || '—'}</span> · Uploaded: {selectedHistoryBatch.timestamp || '—'}
                            </p>
                          </div>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleDownloadBatchCsv(selectedHistoryBatch)}
                            className="btn btn-primary btn-xs font-bold text-xs flex items-center gap-1.5 shadow-sm"
                          >
                            <Download size={13} /> Download
                          </button>
                        </div>
                      </div>

                      {/* Immediate Analytics Cards */}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                        <div className="p-3.5 rounded-xl bg-white dark:bg-gray-900 border border-slate-200/80 dark:border-gray-800 text-center space-y-0.5">
                          <span className="text-[10px] uppercase font-bold text-slate-400">Total Suppliers</span>
                          <div className="text-xl font-black text-slate-900 dark:text-white">
                            {totalCount}
                          </div>
                          <span className="text-[10px] text-slate-500 font-medium">Rows Ingested</span>
                        </div>

                        <div className="p-3.5 rounded-xl bg-white dark:bg-gray-900 border border-emerald-200 dark:border-emerald-800/60 text-center space-y-0.5 bg-emerald-50/20">
                          <span className="text-[10px] uppercase font-bold text-emerald-700 dark:text-emerald-400">Imported &amp; Validated</span>
                          <div className="text-xl font-black text-emerald-600 dark:text-emerald-400">
                            {importedCount}
                          </div>
                          <span className="text-[10px] text-emerald-600/80 dark:text-emerald-400/80 font-medium">Rows recorded in this batch</span>
                        </div>

                        <div className="p-3.5 rounded-xl bg-white dark:bg-gray-900 border border-amber-200 dark:border-amber-800/60 text-center space-y-0.5 bg-amber-50/20">
                          <span className="text-[10px] uppercase font-bold text-amber-700 dark:text-amber-400">Duplicates Deduplicated</span>
                          <div className="text-xl font-black text-amber-600 dark:text-amber-400">
                            {duplicateCount}
                          </div>
                          <span className="text-[10px] text-amber-600/80 dark:text-amber-400/80 font-medium">Auto-Merged</span>
                        </div>

                        <div className="p-3.5 rounded-xl bg-white dark:bg-gray-900 border border-indigo-200 dark:border-indigo-800/60 text-center space-y-0.5 bg-indigo-50/20">
                          <span className="text-[10px] uppercase font-bold text-indigo-700 dark:text-indigo-400">Categories</span>
                          <div className="text-xl font-black text-indigo-600 dark:text-indigo-400">
                            {categoriesCount}
                          </div>
                          <span className="text-[10px] text-indigo-600/80 dark:text-indigo-400/80 font-medium">Identified Categories</span>
                        </div>
                      </div>

                      {/* Uploaded Document Records Table */}
                      <div className="p-4 rounded-2xl bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700 space-y-3">
                        <div className="flex items-center justify-between flex-wrap gap-2">
                          <div className="flex items-center gap-2">
                            <h4 className="text-xs font-black uppercase tracking-wider text-slate-800 dark:text-slate-200">
                              Uploaded Document Records
                            </h4>
                            <span className="badge badge-indigo font-bold text-[10px]">
                              Showing {filteredRecords.length} of {records.length || totalCount}
                            </span>
                          </div>

                          {/* In-Batch Search Input */}
                          <div className="relative w-full sm:w-64">
                            <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400" size={13} />
                            <input
                              type="text"
                              value={batchSearchQuery}
                              onChange={(e) => setBatchSearchQuery(e.target.value)}
                              placeholder="Search this batch..."
                              className="input pl-8 pr-7 py-1 text-xs w-full bg-white dark:bg-gray-900"
                            />
                            {batchSearchQuery && (
                              <button
                                type="button"
                                onClick={() => setBatchSearchQuery('')}
                                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                              >
                                <X size={12} />
                              </button>
                            )}
                          </div>
                        </div>

                        {/* Records Table */}
                        {filteredRecords.length > 0 ? (
                          <div className="border border-slate-200 dark:border-gray-800 rounded-xl overflow-hidden max-h-72 overflow-y-auto overflow-x-auto text-xs bg-white dark:bg-gray-900 shadow-xs">
                            <table className="w-full text-left border-collapse min-w-[920px]">
                              <thead className="bg-slate-100 dark:bg-gray-800 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 sticky top-0 z-10 shadow-xs">
                                <tr>
                                  <th className="p-2.5">Code</th>
                                  <th className="p-2.5">Company &amp; Brand</th>
                                  <th className="p-2.5">Contact Person</th>
                                  <th className="p-2.5">Email</th>
                                  <th className="p-2.5">Phone &amp; Location</th>
                                  <th className="p-2.5">Category</th>
                                  <th className="p-2.5">GSTIN</th>
                                  <th className="p-2.5">Rating</th>
                                  <th className="p-2.5">Status</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                                {filteredRecords.map((r: any, idx: number) => (
                                  <tr key={idx} className="hover:bg-slate-50 dark:hover:bg-gray-800/40 transition-colors">
                                    <td className="p-2.5 font-mono text-[10px] text-slate-600 dark:text-slate-400 font-bold whitespace-nowrap">
                                      {r.vendorCode || '—'}
                                    </td>
                                    <td className="p-2.5 max-w-[180px]">
                                      <div className="font-bold text-slate-800 dark:text-white truncate" title={r.name || undefined}>
                                        {r.name || '—'}
                                      </div>
                                      {r.brandName && (
                                        <div className="text-[10px] text-slate-400 font-medium truncate" title={`Brand: ${r.brandName}`}>
                                          Brand: {r.brandName}
                                        </div>
                                      )}
                                    </td>
                                    <td className="p-2.5 max-w-[140px]">
                                      <div className="font-medium text-slate-700 dark:text-gray-300 truncate" title={r.contactPerson || undefined}>
                                        {r.contactPerson || '—'}
                                      </div>
                                      {r.contactDesignation && (
                                        <div className="text-[10px] text-slate-400 truncate" title={r.contactDesignation}>
                                          {r.contactDesignation}
                                        </div>
                                      )}
                                    </td>
                                    <td className="p-2.5 font-mono text-indigo-600 dark:text-indigo-400 font-semibold max-w-[180px] truncate" title={r.email || undefined}>
                                      {r.email || '—'}
                                    </td>
                                    <td className="p-2.5 max-w-[160px]">
                                      <div className="font-mono text-[11px] text-slate-600 dark:text-gray-400 truncate" title={r.phone || undefined}>
                                        {r.phone || '—'}
                                      </div>
                                      {(() => {
                                        const loc = [r.city, r.state, r.pincode].filter(Boolean).join(', ');
                                        return (
                                          <div className="text-[10px] text-slate-500 truncate" title={loc || undefined}>
                                            {loc || '—'}
                                          </div>
                                        );
                                      })()}
                                    </td>
                                    <td className="p-2.5 max-w-[140px]">
                                      <span className="badge badge-slate font-bold text-[10px] truncate max-w-[130px] inline-block" title={r.category || undefined}>
                                        {r.category || '—'}
                                      </span>
                                    </td>
                                    <td className="p-2.5 font-mono text-[10px] text-slate-700 dark:text-gray-300 font-bold whitespace-nowrap">
                                      {r.gstin || '—'}
                                    </td>
                                    <td className="p-2.5 whitespace-nowrap">
                                      <span className="inline-flex items-center gap-1 font-bold text-[11px] text-amber-600 dark:text-amber-400">
                                        <Star size={11} className="fill-amber-400 text-amber-400" />
                                        {r.rating ?? '—'}
                                      </span>
                                    </td>
                                    <td className="p-2.5 whitespace-nowrap">
                                      <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                                        {r.status || '—'}
                                      </span>
                                    </td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        ) : records.length > 0 ? (
                          <div className="p-6 text-center border border-dashed border-slate-200 dark:border-gray-800 rounded-xl bg-white dark:bg-gray-900 space-y-1">
                            <p className="text-xs font-semibold text-slate-700 dark:text-gray-300">
                              No suppliers match &quot;{batchSearchQuery}&quot;
                            </p>
                            <p className="text-[11px] text-slate-400">
                              Try clearing your search query to view all {records.length} records in this batch.
                            </p>
                          </div>
                        ) : (
                          <div className="p-6 text-center border border-dashed border-slate-200 dark:border-gray-800 rounded-xl bg-white dark:bg-gray-900 space-y-1">
                            <p className="text-xs font-semibold text-slate-700 dark:text-gray-300">
                              Summary record maintained for {selectedHistoryBatch.fileName}
                            </p>
                            <p className="text-[11px] text-slate-400">
                              {importedCount} suppliers successfully imported into database.
                            </p>
                            <button
                              type="button"
                              onClick={() => handleDownloadBatchCsv(selectedHistoryBatch)}
                              className="btn btn-primary btn-xs font-bold text-[11px] inline-flex items-center gap-1 mt-2 shadow-sm"
                            >
                              <Download size={12} /> Download
                            </button>
                          </div>
                        )}
                      </div>

                    </div>
                  );
                })()
              ) : isUploadHistoryLoading ? (
                <LoadingState message={UI_STRINGS.loadingStates.messages.history} />
              ) : uploadHistoryList.length > 0 ? (
                /* LIST OF ALL UPLOAD BATCHES */
                <div className="space-y-2.5">
                  {uploadHistoryList.map((batch: any, index: number) => (
                    <div
                      key={batch.id || index}
                      className="p-4 rounded-2xl bg-white dark:bg-gray-800/80 border border-slate-200 dark:border-gray-700/80 hover:border-indigo-400 dark:hover:border-indigo-500 shadow-sm transition-all flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3"
                    >
                      <div className="flex items-center gap-3">
                        <div className="w-10 h-10 rounded-xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-100 dark:border-indigo-900/40 flex items-center justify-center shrink-0">
                          <FileSpreadsheet size={18} />
                        </div>
                        <div className="space-y-0.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-xs font-black text-slate-900 dark:text-white font-mono">
                              {batch.fileName || '—'}
                            </span>
                            <span className="inline-flex items-center gap-1 text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800">
                              <CheckCircle2 size={10} /> Imported
                            </span>
                          </div>
                          <div className="flex items-center gap-3 text-[11px] text-slate-500 dark:text-gray-400 flex-wrap">
                            <span className="flex items-center gap-1">
                              <Clock size={11} className="text-slate-400" /> {batch.timestamp || '—'}
                            </span>
                            <span>•</span>
                            <span className="font-bold text-slate-700 dark:text-slate-300">
                              {batch.imported ?? batch.total ?? '—'} suppliers
                            </span>
                            {batch.duplicates > 0 && (
                              <>
                                <span>•</span>
                                <span className="text-amber-600 dark:text-amber-400">
                                  {batch.duplicates} duplicate(s) updated
                                </span>
                              </>
                            )}
                          </div>
                        </div>
                      </div>

                      <div className="flex items-center gap-2 shrink-0 self-end sm:self-center">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedHistoryBatch(batch);
                            setBatchSearchQuery('');
                          }}
                          className="btn btn-secondary btn-xs font-bold text-[11px] flex items-center gap-1 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/50"
                          title="View all step details and uploaded vendor list"
                        >
                          <Eye size={12} /> View Records
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDownloadBatchCsv(batch)}
                          className="btn btn-secondary btn-xs font-bold text-[11px] flex items-center gap-1"
                          title="Download vendor batch data"
                        >
                          <Download size={12} /> Download
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                /* EMPTY STATE */
                <div className="p-8 text-center border-2 border-dashed border-slate-200 dark:border-gray-800 rounded-2xl bg-slate-50/50 dark:bg-gray-950/40 space-y-3">
                  <div className="w-12 h-12 rounded-2xl bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-800 flex items-center justify-center mx-auto">
                    <History size={22} />
                  </div>
                  <div className="space-y-1">
                    <h4 className="text-sm font-black text-slate-800 dark:text-white">
                      No Upload History Found
                    </h4>
                    <p className="text-xs text-slate-500 dark:text-gray-400 max-w-sm mx-auto leading-relaxed">
                      You haven&apos;t uploaded any vendor master or PO data batches yet. Upload your vendor spreadsheet to see historical records here.
                    </p>
                  </div>
                  {onNavigateToWizard && (
                    <button
                      type="button"
                      onClick={() => {
                        setShowUploadHistoryModal(false);
                        onNavigateToWizard();
                      }}
                      className="btn btn-primary btn-sm font-bold text-xs inline-flex items-center gap-1.5 shadow-sm mt-1"
                    >
                      <UploadCloud size={13} /> Upload Vendor Master Now
                    </button>
                  )}
                </div>
              )}
            </div>

            {/* Footer */}
            <div className="flex items-center justify-between pt-3 border-t border-slate-100 dark:border-gray-800 shrink-0 text-xs">
              <span className="text-[11px] text-slate-400">
                {/* Message removed - history now shows database vendors */}
              </span>
              <button
                type="button"
                onClick={() => {
                  setShowUploadHistoryModal(false);
                  setSelectedHistoryBatch(null);
                  setBatchSearchQuery('');
                }}
                className="btn btn-secondary btn-sm font-bold text-xs"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
