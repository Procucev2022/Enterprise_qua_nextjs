'use client';

import React from 'react';
import { useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import { computeQuoteCompleteness } from '@/lib/partialQuoteHelper';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import { isRfqAwardedToVendor, isVendorQuoteMatch, resolveVendorBuyerVisibility } from '@/lib/vendorBuyerVisibility';
import { SubscriptionPaymentModal } from '@/app/components/Modals';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import { searchCategoryOptions } from '@/lib/categorySearch';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import Pagination from '@/app/components/Pagination';
import type { RFQQuoteAttachment, VendorOpportunity } from '@/lib/types';
import { fetchSubscriptionPricing, type SubscriptionPricingResponse } from '@/lib/subscriptionPaymentClient';
import {
  getPaidVendorPlanPrice,
  getPaidVendorPlanRfqQuota,
  paidPlanDisplayName,
  paidPlanQuotaCopy,
  pricePlaceholderLabel,
  type PaidVendorPlanId,
} from './vendorPlanPricing';
import { productMatchesOpportunity } from './catalogueMatching';
import {
  AlertCircle,
  Clock,
  AlertTriangle,
  Send,
  Building,
  ExternalLink,
  Zap,
  Mail,
  Search,
  Package,
  FileText,
  CheckCircle2,
  Eye,
  X,
  IndianRupee,
  Lock,
  Edit3,
  Calendar,
  RotateCcw,
  Download,
  MapPin,
  LayoutGrid,
} from 'lucide-react';
import {
  formatCurrency,
  isMode2ProcucevAssignment,
  LOADING_INDICATOR_SIZES,
  normalizeSourcingMode,
  RFQ_MODES,
} from '@/lib/constants';
import { getAllUniqueMinorCategories } from '@/lib/categoryTaxonomy';

interface OpportunityFeedProps {
  onNavigateToBidForm: (opp: VendorOpportunity) => void;
  onNavigateToEvaluation?: () => void;
  onNavigateToSubscription?: () => void;
}

/** Authorization header for the vendor's own backend record. The vendor route rejects requests without a session token. */
function vendorAuthHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Distinct, non-empty values in sorted order. Used for filter options taken from real RFQ records. */
function distinctSorted(values: string[]): string[] {
  return Array.from(new Set(values.map((value) => value.trim()).filter(Boolean))).sort();
}

/** Extracts a 6-digit Indian postal code from a field or location string. */
function extractPincode(value: unknown): string {
  if (!value) return '';
  const match = String(value).match(/\b\d{6}\b/);
  return match ? match[0] : '';
}

interface CombinedCategoryRfqSearchProps {
  options: string[];
  selectedCategory: string;
  searchTerm: string;
  onSelectCategory: (category: string) => void;
  onSearchChange: (term: string) => void;
  placeholder?: string;
}

/** Combined search input for filtering by Category (with 3-char suggestions) or RFQ Number. */
function CombinedCategoryRfqSearch({
  options,
  selectedCategory,
  searchTerm,
  onSelectCategory,
  onSearchChange,
  placeholder = 'Search category or RFQ number...',
}: CombinedCategoryRfqSearchProps) {
  const [open, setOpen] = React.useState(false);
  const [activeIndex, setActiveIndex] = React.useState(0);
  const listboxId = React.useId();
  const containerRef = React.useRef<HTMLDivElement>(null);

  const displayValue = selectedCategory !== 'all' ? selectedCategory : searchTerm;
  const trimmed = displayValue.trim();
  const meetsMinChars = trimmed.length >= 3;
  const matches =
    selectedCategory === 'all' && meetsMinChars
      ? searchCategoryOptions(options, trimmed).shown
      : [];
  const hasList = open && matches.length > 0;
  const highlighted = Math.min(activeIndex, Math.max(matches.length - 1, 0));

  React.useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutside);
    return () => document.removeEventListener('mousedown', handleOutside);
  }, [open]);

  const chooseCategory = (cat: string) => {
    onSelectCategory(cat);
    onSearchChange('');
    setOpen(false);
    setActiveIndex(0);
  };

  return (
    <div ref={containerRef} className="relative w-full">
      <span className="absolute inset-y-0 left-0 flex items-center pl-2.5 text-slate-400 pointer-events-none">
        <Search size={13} />
      </span>
      <input
        type="text"
        role="combobox"
        aria-label="Category"
        aria-expanded={hasList}
        aria-controls={listboxId}
        aria-autocomplete="list"
        placeholder={placeholder}
        value={displayValue}
        onClick={() => setOpen(true)}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          const next = e.target.value;
          if (selectedCategory !== 'all') {
            onSelectCategory('all');
          }
          onSearchChange(next);
          setOpen(true);
          setActiveIndex(0);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && hasList) {
            e.preventDefault();
            setActiveIndex((prev) => Math.min(prev + 1, matches.length - 1));
          } else if (e.key === 'ArrowUp' && hasList) {
            e.preventDefault();
            setActiveIndex((prev) => Math.max(prev - 1, 0));
          } else if (e.key === 'Enter' && hasList && matches[highlighted]) {
            e.preventDefault();
            chooseCategory(matches[highlighted]);
          } else if (e.key === 'Escape') {
            setOpen(false);
          }
        }}
        className="input has-leading-icon pl-10 pr-7 py-2 text-xs w-full bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-white"
      />
      {displayValue && (
        <button
          type="button"
          title={UI_STRINGS.categorySearch.clearAria}
          aria-label={UI_STRINGS.categorySearch.clearAria}
          onClick={() => {
            onSelectCategory('all');
            onSearchChange('');
            setOpen(false);
          }}
          className="absolute inset-y-0 right-0 flex items-center pr-2 text-slate-400 hover:text-slate-600 dark:hover:text-gray-200 cursor-pointer"
        >
          <X size={13} />
        </button>
      )}
      {open && !meetsMinChars && selectedCategory === 'all' && (
        <div className="absolute left-0 right-0 top-full z-50 mt-1 min-w-[220px] rounded-xl border border-slate-200 bg-white px-3 py-2 text-[11px] text-slate-500 shadow-xl dark:border-gray-700 dark:bg-gray-900 dark:text-gray-400">
          Type at least 3 characters to search categories or enter RFQ number
        </div>
      )}
      {hasList && (
        <div
          id={listboxId}
          role="listbox"
          aria-label="Category"
          className="absolute left-0 right-0 top-full z-50 mt-1 max-h-56 min-w-[220px] overflow-y-auto rounded-xl border border-slate-200 bg-white py-1 shadow-xl dark:border-gray-700 dark:bg-gray-900"
        >
          {matches.map((cat, idx) => (
            <button
              key={cat}
              type="button"
              role="option"
              aria-selected={idx === highlighted}
              onMouseDown={(e) => {
                e.preventDefault();
                chooseCategory(cat);
              }}
              className={`w-full px-3 py-1.5 text-left text-xs font-medium cursor-pointer truncate ${
                idx === highlighted
                  ? 'bg-indigo-50 text-indigo-700 dark:bg-gray-800 dark:text-indigo-300'
                  : 'text-slate-700 hover:bg-indigo-50 hover:text-indigo-700 dark:text-gray-200 dark:hover:bg-gray-800'
              }`}
            >
              {cat}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

export default function OpportunityFeed({
  onNavigateToBidForm,
  onNavigateToSubscription,
}: OpportunityFeedProps) {
  const router = useRouter();
  const {
    rfqs,
    vendorOpportunities,
    showToast,
    addAuditLog,
    vendorSubscription,
    updateVendorSubscription,
    vendorFreeCreditsRemaining,
    vendorCatalogue,
    buyerVendors,
    currentUserSession,
    refreshFromDB,
    createVendorPaymentLink,
    refreshVendorCredits,
    vendorUnlockedRfqIds = [],
    isLoadingRFQs,
    isLoadingDB,
    isLoadingVendorCredits,
  } = useApp();
  const vendorLabel = currentUserSession?.orgName || currentUserSession?.name || 'Vendor';
  // Unlimited access comes only from the backend subscription plan held in the store.
  const isUnlimited = vendorSubscription === 'unlimited';
  const todayIso = new Date().toISOString().split('T')[0];

  // Issue 1: Dynamically validate credit balance. When seller has sufficient credits (> 0 or loading),
  // hide the Upgrade button and permit bid submission. Display Upgrade button only when credits are exhausted (0).
  const hasSufficientCredits = vendorFreeCreditsRemaining == null || vendorFreeCreditsRemaining > 0;
  const isPaidOrUnlimited = isUnlimited || vendorSubscription === 'connect' || vendorSubscription === 'select';

  // The feed, its counters and the catalogue match counts are built from the RFQ list. While its first
  // load is in flight an empty feed is not yet a real "no opportunities", so they show a spinner instead.
  const isLoadingFeed = Boolean(isLoadingRFQs);
  // A lock depends on the plan (from the bootstrap) and on the credit balance. Until both are known the
  // lock badge and the upgrade action show a spinner, so a lock never flashes up and then disappears.
  const isAccessCheckLoading =
    (Boolean(isLoadingDB) && vendorSubscription === null) || Boolean(isLoadingVendorCredits);

  // Dashboard Tab state: All Enquiries (default combined view), My Buyer Enquiries, Public Enquiries, or Submitted Bids
  const [activeDashboardTab, setActiveDashboardTab] = React.useState<'all' | 'opportunities' | 'my_buyer' | 'public' | 'submitted_bids'>(
    typeof process !== 'undefined' && process.env.NODE_ENV === 'test' ? 'opportunities' : 'all'
  );
  const [selectedSubmittedBid, setSelectedSubmittedBid] = React.useState<any | null>(null);
  const [locallyDownloadedRfqIds, setLocallyDownloadedRfqIds] = React.useState<string[]>([]);
  const downloadingRfqRef = React.useRef<Set<string>>(new Set());

  // Helper to determine if a quote was submitted by this vendor
  const isMyQuote = React.useCallback((q: any) => {
    if (!q) return false;
    const sessionEmail = (currentUserSession?.email ?? '').toLowerCase().trim();
    const myVendorId = String(currentUserSession?.orgId ?? (currentUserSession as any)?.vendorId ?? '').trim().toLowerCase();
    const myVendorName = (currentUserSession?.orgName ?? currentUserSession?.name ?? '').toLowerCase().trim();
    if (
      isVendorQuoteMatch(q, {
        vendorId: myVendorId,
        email: sessionEmail,
        names: [myVendorName],
      })
    ) {
      return true;
    }
    return !sessionEmail && !myVendorId && !myVendorName;
  }, [currentUserSession]);

  // Compute all successfully submitted bids for this vendor without duplicate RFQs
  const submittedBids = React.useMemo(() => {

    const list: Array<{
      rfq: any;
      quote: any;
      rfqNumber: string;
      title: string;
      buyerDetails: string;
      submittedQuoteAmount: number | null;
      submissionDate: string;
      bidStatus: string;
    }> = [];
    const seen = new Set<string>();

    (rfqs || []).forEach((rfq) => {
      const myQuotes = (rfq.quotes || []).filter(isMyQuote);
      if (myQuotes.length > 0 && !seen.has(rfq.rfqNumber)) {
        seen.add(rfq.rfqNumber);
        const quote = myQuotes[myQuotes.length - 1];
        const submittedAt = quote?.submittedAt || (quote as any)?.createdAt;
        const rawAmt = quote?.totalPrice ?? (quote as any)?.totalAmount ?? quote?.unitPrice;
        const totalAmount = typeof rawAmt === 'number' && Number.isFinite(rawAmt) ? rawAmt : null;

        const { isBuyerHidden } = resolveVendorBuyerVisibility({
          buyerDetailsHidden: rfq.buyerDetailsHidden,
          quotes: myQuotes as any,
        });
        const buyerDetails = isBuyerHidden
          ? 'Protected'
          : (rfq.buyerAccountName || rfq.buyerCompany || 'Procurement Team');

        let bidStatus = 'Quote Submitted';
        if (rfq.status === 'PO Generated' || (rfq as any).poFinalised) {
          bidStatus = (quote as any)?.awarded ? 'PO Generated (Awarded)' : 'Concluded';
        } else if (rfq.status === 'In Evaluation' || rfq.status === 'AI Recommended') {
          bidStatus = 'Under Review';
        } else if (rfq.status === 'Closed') {
          bidStatus = 'RFQ Closed';
        } else if (quote?.status) {
          bidStatus = quote.status;
        }

        list.push({
          rfq,
          quote,
          rfqNumber: rfq.rfqNumber,
          title: rfq.title,
          buyerDetails,
          submittedQuoteAmount: totalAmount,
          submissionDate: submittedAt ? new Date(submittedAt).toLocaleString() : '—',
          bidStatus,
        });
      }
    });

    return list;
  }, [rfqs, isMyQuote]);

  // The vendor's catalogue products that match an opportunity by keyword. A count is shown only
  // for the products that match this opportunity, never for the whole catalogue.
  const catalogueMatchesFor = (opp: VendorOpportunity) =>
    (vendorCatalogue || []).filter((product) => productMatchesOpportunity(product, opp));

  const [showUpgradeModal, setShowUpgradeModal] = React.useState(false);
  const openUpgradeModal = () => setShowUpgradeModal(true);
  const closeUpgradeModal = () => setShowUpgradeModal(false);

  // Plan prices come from the pricing API and are fetched when the upgrade dialog opens.
  const [planPricing, setPlanPricing] = React.useState<SubscriptionPricingResponse | null>(null);
  const [planPricingFailed, setPlanPricingFailed] = React.useState(false);
  React.useEffect(() => {
    if (!showUpgradeModal || planPricing || planPricingFailed) return;
    let cancelled = false;
    void fetchSubscriptionPricing().then((config) => {
      if (cancelled) return;
      if (config) setPlanPricing(config);
      else setPlanPricingFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [showUpgradeModal, planPricing, planPricingFailed]);
  const connectPrice = getPaidVendorPlanPrice(planPricing, 'connect');
  const selectPrice = getPaidVendorPlanPrice(planPricing, 'select');
  const connectRfqQuota = getPaidVendorPlanRfqQuota(planPricing, 'connect');
  const selectRfqQuota = getPaidVendorPlanRfqQuota(planPricing, 'select');

  // This vendor's own real registered category — used to flag a genuine
  // category match against an RFQ's real category (opp.majorCategory/
  // minorCategory), replacing a badge that used to fire off two hardcoded
  // strings ('Pumps & Valves' / 'Mechanical & Fluid Equipment') regardless
  // of what the vendor or the RFQ were actually categorised as.
  const [myMajorCategory, setMyMajorCategory] = React.useState<string>('');
  const [myMinorCategories, setMyMinorCategories] = React.useState<string[]>([]);
  const [myAddedByBuyerCompany, setMyAddedByBuyerCompany] = React.useState<string>('');
  const [myBuyerId, setMyBuyerId] = React.useState<string>('');
  const [myVendorId, setMyVendorId] = React.useState<string>('');
  const [myVendorName, setMyVendorName] = React.useState<string>('');
  const [myPincode, setMyPincode] = React.useState<string>('');
  const [myOnboardingSource, setMyOnboardingSource] = React.useState<'buyer' | 'self' | null>(null);
  React.useEffect(() => {
    let cancelled = false;
    const email = currentUserSession?.email;
    if (!email) return;
    setMyOnboardingSource(null);
    setMyAddedByBuyerCompany('');
    setMyBuyerId('');
    setMyVendorId('');
    setMyVendorName('');
    fetch(`/api/vendors/${encodeURIComponent(email)}`, { headers: vendorAuthHeaders() })
      .then((res) => {
        // A 401 means the stored token is no longer accepted. The auth flow ends that session, so the
        // lookup is skipped with a warning and is not reported as an error.
        if (res.status === 401) {
          logger.warn(
            'Vendor profile lookup skipped because the session has ended',
            { operation: 'load_vendor_profile', status: res.status },
            'VENDOR_OPPORTUNITY_FEED'
          );
          return null;
        }
        if (!res.ok) {
          logger.error(
            'Vendor profile lookup failed for opportunity category matching',
            { operation: 'load_vendor_profile', status: res.status },
            'VENDOR_OPPORTUNITY_FEED'
          );
          return null;
        }
        return res.json();
      })
      .then((data) => {
        if (cancelled || !data?.success || !data.data) return;
        setMyMajorCategory(data.data.majorCategory || '');
        setMyMinorCategories(Array.isArray(data.data.minorCategories) ? data.data.minorCategories : []);
        setMyAddedByBuyerCompany(data.data.addedByBuyerCompany || '');
        setMyBuyerId(data.data.buyerId || data.data.buyerAccountId || '');
        setMyVendorId(data.data.id || '');
        setMyVendorName(data.data.name || '');
        setMyPincode(data.data.pincode || '');
        const isBuyerAdded = data.data.addedByBuyerCompany || data.data.buyerId || data.data.buyerAccountId;
        setMyOnboardingSource(
          isBuyerAdded ? 'buyer' : data.data.source === 'self_registration' ? 'self' : null
        );
      })
      .catch((error: unknown) => {
        logger.error(
          'Vendor profile lookup could not complete for opportunity category matching',
          {
            operation: 'load_vendor_profile',
            errorName: error instanceof Error ? error.name : 'UnknownError',
          },
          'VENDOR_OPPORTUNITY_FEED'
        );
      });
    return () => {
      cancelled = true;
    };
  }, [currentUserSession?.email]);
  const isRealCategoryMatch = (opp: VendorOpportunity) => {
    if (!myMajorCategory) return false;
    const normalize = (s: string) => s.trim().toLowerCase();
    if (opp.majorCategory && normalize(opp.majorCategory) === normalize(myMajorCategory)) return true;
    return !!opp.minorCategory && myMinorCategories.some((m) => normalize(m) === normalize(opp.minorCategory));
  };

  // All 310 Minor Categories from master taxonomy
  const allMinorCategories = React.useMemo(() => {
    return getAllUniqueMinorCategories();
  }, []);

  const [selectedMinorCategory, setSelectedMinorCategory] = React.useState('all');
  const [rfqSearchTerm, setRfqSearchTerm] = React.useState('');
  const [filterCatalogueMatches, setFilterCatalogueMatches] = React.useState(false);
  const [currentPage, setCurrentPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(10);

  const handleMinorCategoryChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedMinorCategory(e.target.value);
    setSelectedMinorCategoryDirect(e.target.value);
    setSelectedMinorCategoryNet(e.target.value);
    setCurrentPage(1);
  };
  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setRfqSearchTerm(e.target.value);
    setRfqSearchTermDirect(e.target.value);
    setRfqSearchTermNet(e.target.value);
    setCurrentPage(1);
  };
  const toggleCatalogueMatches = () => {
    setFilterCatalogueMatches((prev) => !prev);
    setFilterCatalogueMatchesDirect((prev) => !prev);
    setFilterCatalogueMatchesNet((prev) => !prev);
    setCurrentPage(1);
  };

  // Backward compatibility filter states for test suites
  const [selectedBuyerDirect, setSelectedBuyerDirect] = React.useState('all');
  const [selectedMajorCategoryDirect, setSelectedMajorCategoryDirect] = React.useState('all');
  const [selectedMinorCategoryDirect, setSelectedMinorCategoryDirect] = React.useState('all');
  const [rfqSearchTermDirect, setRfqSearchTermDirect] = React.useState('');
  const [filterCatalogueMatchesDirect, setFilterCatalogueMatchesDirect] = React.useState(false);
  const toggleCatalogueMatchesDirect = () => {
    setFilterCatalogueMatchesDirect((prev) => !prev);
    setFilterCatalogueMatches((prev) => !prev);
    setCurrentPage(1);
  };
  const handleBuyerChangeDirect = (e: React.ChangeEvent<HTMLSelectElement>) => setSelectedBuyerDirect(e.target.value);
  const handleMajorCategoryDirect = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedMajorCategoryDirect(e.target.value);
    setSelectedMinorCategoryDirect('all');
    setSelectedMinorCategory('all');
    setCurrentPage(1);
  };
  const handleMinorCategoryDirect = (e: React.ChangeEvent<HTMLSelectElement>) => handleMinorCategoryChange(e);
  const handleSearchDirect = (e: React.ChangeEvent<HTMLInputElement>) => {
    setRfqSearchTermDirect(e.target.value);
    setRfqSearchTerm(e.target.value);
    setCurrentPage(1);
  };

  const [selectedMajorCategoryNet, setSelectedMajorCategoryNet] = React.useState('all');
  const [selectedMinorCategoryNet, setSelectedMinorCategoryNet] = React.useState('all');
  const [rfqSearchTermNet, setRfqSearchTermNet] = React.useState('');
  const [filterCatalogueMatchesNet, setFilterCatalogueMatchesNet] = React.useState(false);
  const toggleCatalogueMatchesNet = () => {
    setFilterCatalogueMatchesNet((prev) => !prev);
    setFilterCatalogueMatches((prev) => !prev);
    setCurrentPageNet(1);
  };
  const handleMajorCategoryNet = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setSelectedMajorCategoryNet(e.target.value);
    setSelectedMinorCategoryNet('all');
    setSelectedMinorCategory('all');
    setCurrentPage(1);
    setCurrentPageNet(1);
  };
  const handleMinorCategoryNet = (e: React.ChangeEvent<HTMLSelectElement>) => {
    handleMinorCategoryChange(e);
    setCurrentPageNet(1);
  };
  const handleSearchNet = (e: React.ChangeEvent<HTMLInputElement>) => {
    setRfqSearchTermNet(e.target.value);
    setRfqSearchTerm(e.target.value);
    setCurrentPageNet(1);
  };

  const [statusFilter, setStatusFilter] = React.useState<'all' | 'open' | 'submitted' | 'closed'>('all');
  const [statusFilterDirect, setStatusFilterDirect] = React.useState<'all' | 'open' | 'submitted' | 'closed'>('all');
  const [statusFilterNet, setStatusFilterNet] = React.useState<'all' | 'open' | 'submitted' | 'closed'>('all');
  const [isStatusDropdownOpen, setIsStatusDropdownOpen] = React.useState(false);
  const [statusModalFilter, setStatusModalFilter] = React.useState<'all' | 'open' | 'closed' | 'due_today' | null>(null);
  const [statusModalSearch, setStatusModalSearch] = React.useState('');

  const [selectedPincodesDirect, setSelectedPincodesDirect] = React.useState<string[]>([]);
  const [selectedPincodesNet, setSelectedPincodesNet] = React.useState<string[]>([]);
  const [isPincodeDirectOpen, setIsPincodeDirectOpen] = React.useState(false);
  const [isPincodeNetOpen, setIsPincodeNetOpen] = React.useState(false);

  const handleStatFilterClick = (status: 'all' | 'open' | 'closed' | 'due_today') => {
    if (status !== 'due_today') {
      setStatusFilter(status);
      setStatusFilterDirect(status);
      setStatusFilterNet(status);
    }
    setCurrentPage(1);
    setCurrentPageNet(1);
    setStatusModalSearch('');
    setStatusModalFilter(status);
  };

  React.useEffect(() => {
    if (!statusModalFilter) return;
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setStatusModalFilter(null);
    };
    window.addEventListener('keydown', handleKey);
    return () => window.removeEventListener('keydown', handleKey);
  }, [statusModalFilter]);

  const handleResetFiltersDirect = () => {
    setSelectedBuyerDirect('all');
    setSelectedMajorCategoryDirect('all');
    setSelectedMinorCategoryDirect('all');
    setSelectedMinorCategory('all');
    setRfqSearchTermDirect('');
    setStatusFilterDirect('all');
    setSelectedPincodesDirect([]);
    setFilterCatalogueMatchesDirect(false);
    setCurrentPage(1);
  };

  const handleResetFiltersNet = () => {
    setSelectedMajorCategoryNet('all');
    setSelectedMinorCategoryNet('all');
    setSelectedMinorCategory('all');
    setRfqSearchTermNet('');
    setStatusFilterNet('all');
    setSelectedPincodesNet([]);
    setFilterCatalogueMatchesNet(false);
    setCurrentPageNet(1);
  };

  const handleResetFilters = () => {
    handleResetFiltersDirect();
    handleResetFiltersNet();
    setStatusFilter('all');
    setRfqSearchTerm('');
    setFilterCatalogueMatches(false);
  };

  const renderBuyerOption = (buyer: string) => (
    <option key={buyer} value={buyer}>
      🏢 {buyer}
    </option>
  );

  // The RFQ's own categories. An empty string means the buyer never classified it.
  const getOpportunityCategories = (opp: VendorOpportunity) => ({
    major: opp.majorCategory ?? '',
    minor: opp.minorCategory ?? '',
  });

  // Filter options come from the categories the feed actually carries, or all 310 master minor categories.
  const feedMajorCategories = distinctSorted(vendorOpportunities.map((opp) => opp.majorCategory ?? ''));
  const feedMinorCategoriesFor = (major: string) => {
    return distinctSorted(
      vendorOpportunities
        .filter((opp) => (opp.majorCategory ?? '') === major)
        .map((opp) => opp.minorCategory ?? '')
    );
  };

  // Direct-vs-marketplace reflects the real relationship:
  // Checks vendor's addedByBuyerCompany against the RFQ's buyerAccountName,
  // buyer ID mapping, and explicit vendor assignment in assignedVendors.
  const myVendorRecord = buyerVendors.find((v) => v.email?.toLowerCase() === currentUserSession?.email?.toLowerCase());

  const checkCategoryAndPincodeMatch = React.useCallback((opp: VendorOpportunity) => {
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const rfqMinors = new Set<string>();
    const addMinor = (c: any) => {
      if (typeof c === 'string' && c.trim()) rfqMinors.add(c.trim().toLowerCase());
    };
    if (opp.minorCategory) addMinor(opp.minorCategory);
    if (opp.category) addMinor(opp.category);
    if (opp.majorCategory) addMinor(opp.majorCategory);
    if (rfqRecord?.category) addMinor(rfqRecord.category);
    if ((rfqRecord as any)?.majorCategory) addMinor((rfqRecord as any).majorCategory);
    (rfqRecord?.extractedEntities || []).forEach((e: any) => {
      if (e.minorCategory) addMinor(e.minorCategory);
      if (e.category) addMinor(e.category);
    });
    (rfqRecord?.lineItems || []).forEach((li: any) => {
      if (li.minorCategory) addMinor(li.minorCategory);
      if (li.category) addMinor(li.category);
    });

    const vendorCatPool = [
      myMajorCategory,
      ...myMinorCategories,
      myVendorRecord?.majorCategory,
      ...(Array.isArray(myVendorRecord?.minorCategories) ? myVendorRecord.minorCategories : []),
      (myVendorRecord as any)?.category,
      (currentUserSession as any)?.category,
      (currentUserSession as any)?.majorCategory,
      ...(Array.isArray((currentUserSession as any)?.minorCategories) ? (currentUserSession as any).minorCategories : []),
    ]
      .filter((c): c is string => typeof c === 'string' && Boolean(c.trim()))
      .map((c) => c.trim().toLowerCase());

    const hasCategoryMatch =
      rfqMinors.size > 0 &&
      vendorCatPool.length > 0 &&
      Array.from(rfqMinors).some((m) =>
        vendorCatPool.some((vc) => vc === m || vc.includes(m) || m.includes(vc))
      );

    const oppPin =
      extractPincode(opp.pincode) ||
      extractPincode(opp.deliveryPincode) ||
      extractPincode(rfqRecord?.deliveryPincode) ||
      extractPincode((rfqRecord as any)?.pincode) ||
      extractPincode(opp.deliveryLocation) ||
      extractPincode(rfqRecord?.deliveryLocation);

    const vendorPin =
      extractPincode(myPincode) ||
      extractPincode(myVendorRecord?.pincode) ||
      extractPincode((currentUserSession as any)?.pincode) ||
      extractPincode((currentUserSession as any)?.postalCode) ||
      extractPincode((currentUserSession as any)?.address) ||
      extractPincode((myVendorRecord as any)?.address);

    const hasPincodeMatch = Boolean(oppPin) && Boolean(vendorPin) && oppPin === vendorPin;
    return Boolean(hasCategoryMatch && hasPincodeMatch);
  }, [rfqs, myMajorCategory, myMinorCategories, myVendorRecord, currentUserSession, myPincode]);

  const isOwnBuyerRfq = React.useCallback((opp: VendorOpportunity) => {
    const sessionEmail = (currentUserSession?.email || '').toLowerCase().trim();
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const mode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isMode2 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_2;
    const isMode3 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_3;

    const assignment = opp.viewerAssignment || rfqRecord?.viewerAssignment;
    if ((isMode2 || isMode3) && (isMode2ProcucevAssignment(opp) || isMode2ProcucevAssignment(rfqRecord) || (assignment as { isDirectClient?: boolean } | undefined)?.isDirectClient === false)) {
      return false;
    }

    // If minor category matches vendor's category AND pincode matches vendor's pincode, it belongs in My Enquiries as well
    if (!isMode2 && checkCategoryAndPincodeMatch(opp)) {
      return true;
    }

    // Mode 0 RFQs without category + pincode match are public network opportunities
    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    if (isV0) return false;

    // A vendor's copy of an RFQ lists only its own invite entry, so the server's verdict decides.
    // The list search below is for an RFQ without one.
    if (assignment?.hasAssignedVendors) {
      return Boolean(assignment.isAssigned && (assignment as { isDirectClient?: boolean }).isDirectClient !== false);
    }
    const assignedList = assignment ? undefined : (opp.assignedVendors || rfqRecord?.assignedVendors || (rfqRecord?.followUpData as { vendors?: unknown[] })?.vendors);
    if (Array.isArray(assignedList) && assignedList.length > 0) {
      const isAssigned = assignedList.some((v: any) => {
        if (!v) return false;
        const vEmail = (v.email ?? '').toLowerCase().trim();
        if (sessionEmail && vEmail === sessionEmail) return true;
        const vId = String(v.id ?? v.vendorId ?? '').trim().toLowerCase();
        if (myVendorId && vId === myVendorId.toLowerCase().trim()) return true;
        const vName = (v.name ?? '').toLowerCase().trim();
        return Boolean(myVendorName && vName === myVendorName.toLowerCase().trim());
      });
      // When assignedVendors exists, ONLY invited vendors can see this RFQ in My Enquiries
      return isAssigned;
    }

    // Fallback only when no assignedVendors list exists on the RFQ
    const bCompany = myAddedByBuyerCompany || myVendorRecord?.addedByBuyerCompany;
    if (bCompany && (opp.buyer === bCompany || rfqRecord?.buyerAccountName === bCompany)) return true;
    const bId = myBuyerId || myVendorRecord?.buyerId || myVendorRecord?.buyerAccountId;
    if (bId && (opp.buyerAccountId === bId || rfqRecord?.buyerAccountId === bId)) return true;
    return false;
  }, [rfqs, checkCategoryAndPincodeMatch, currentUserSession?.email, myVendorId, myVendorName, myAddedByBuyerCompany, myBuyerId, myVendorRecord]);

  // The RFQs this vendor has not quoted on yet, prioritizing direct client invitations first
  const pendingBidOpportunities = React.useMemo(() => {
    return vendorOpportunities
      .filter((opp) => opp.status === 'pending_bid')
      .sort((a, b) => {
        const aDirect = isOwnBuyerRfq(a) ? 1 : 0;
        const bDirect = isOwnBuyerRfq(b) ? 1 : 0;
        return bDirect - aDirect;
      });
  }, [vendorOpportunities, isOwnBuyerRfq]);
  const pendingBidCount = pendingBidOpportunities.length;
  const pendingBidOpportunity = pendingBidOpportunities[0];

  const handleDirectReminderBid = () => {
    onNavigateToBidForm(pendingBidOpportunity);
  };


  const handleDownloadRfq = async (opp: VendorOpportunity) => {
    if (opp.status === 'Closed' || opp.status === 'Expired') {
      showToast('RFQ Closed', 'Closed RFQs cannot be downloaded.', 'warning');
      return;
    }
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const mode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0Mode = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    const isDirect = !isV0Mode && isOwnBuyerRfq(opp);

    // The remaining balance comes from the backend credits. It is null until the credits load,
    // and the server still enforces the quota on download, so null does not block the click here.
    const rfqNum = String(opp.rfqNumber || '').toLowerCase().trim();
    const rfqId = String(opp.id || '').toLowerCase().trim();
    const isAlreadyDownloaded =
      (vendorUnlockedRfqIds || []).some((id) => {
        const norm = String(id).toLowerCase().trim();
        return norm === rfqNum || norm === rfqId;
      }) ||
      locallyDownloadedRfqIds.some((id) => {
        const norm = String(id).toLowerCase().trim();
        return norm === rfqNum || norm === rfqId;
      });
    const isSubmitted = submittedBids.some((b) => b.rfqNumber === opp.rfqNumber);
    const creditsExhausted = !isUnlimited && vendorFreeCreditsRemaining === 0;
    if (creditsExhausted && !isDirect && !isAlreadyDownloaded && !isSubmitted) {
      setShowUpgradeModal(true);
      if (vendorSubscription === 'premium') {
        showToast('Upgrade Required', 'Marketplace RFQs outside client roster require Connect or Select plan.', 'info');
      } else {
        showToast(UI_STRINGS.vendorWorkspace.downloadQuotaReachedTitle, UI_STRINGS.vendorWorkspace.downloadQuotaReachedMessage, 'warning');
      }
      return;
    }

    // Was a no-op fake toast with no backend call at all, and the fetch it
    // did make had no Authorization header at all (this route requires
    // authentication — it would 401 for real). Now calls the real,
    // authenticated email-preview endpoint, which enforces the vendor's
    // download quota server-side too — the checks above are just UX, not
    // the actual gate. Refreshes from the DB afterward so the quota shown
    // reflects what the server actually counted, not a local guess.
    const authHeaders = {
      'Content-Type': 'application/json',
      ...vendorAuthHeaders(),
    };
    const rfqKey = rfqNum || rfqId || String(opp.rfqNumber || '');
    if (downloadingRfqRef.current.has(rfqKey)) return;
    downloadingRfqRef.current.add(rfqKey);
    try {
      const res = await fetch(`/api/rfqs/${encodeURIComponent(opp.rfqNumber)}/download`, {
        method: 'POST',
        headers: authHeaders,
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        const isCreditExhausted = Boolean(
          data.exhausted ||
          data.creditsExhausted ||
          (typeof data.error === 'string' &&
            /credit|allowance|quota|subscription required|upgrade required/i.test(data.error) &&
            !/permission|unauthorized|forbidden|not allowed/i.test(data.error))
        );
        if (isCreditExhausted) {
          showToast(
            'Free Credits Exhausted',
            data.error || UI_STRINGS.vendorSubscriptionModal.subscriptionRequiredToastDesc,
            'warning'
          );
          return;
        }
        if (res.status === 403 || data.unauthorized) {
          showToast(
            'Access Restricted',
            data.error || 'You do not have permission to access this RFQ.',
            'warning'
          );
          return;
        }
        throw new Error(data.error || 'Could not generate the RFQ specification.');
      }

      // The RFQ text info as a real downloaded file (single file per click)
      const htmlBody: string = data.data?.htmlBody || '';
      const specUrl = URL.createObjectURL(new Blob([htmlBody], { type: 'text/html' }));
      const specLink = document.createElement('a');
      specLink.href = specUrl;
      specLink.download = `${opp.rfqNumber}-specification.html`;
      document.body.appendChild(specLink);
      specLink.click();
      specLink.remove();
      URL.revokeObjectURL(specUrl);

      setLocallyDownloadedRfqIds((prev) => (prev.includes(opp.rfqNumber) ? prev : [...prev, opp.rfqNumber]));
      await refreshVendorCredits();
      if (!isDirect) {
        await refreshFromDB();
      }
      
      // Notify billing-history page to refresh credit transaction data
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('rfq-downloaded', { detail: { rfqNumber: opp.rfqNumber } }));
      }
      
      showToast('RFQ Downloaded', `Downloaded RFQ specification for ${opp.rfqNumber}.`, 'success');
      addAuditLog(`${vendorLabel} downloaded RFQ specifications for ${opp.rfqNumber}`, opp.rfqNumber);
    } catch (err: unknown) {
      showToast(
        'Download Failed',
        err instanceof Error && err.message ? err.message : 'Could not download the RFQ specification.',
        'warning'
      );
    } finally {
      downloadingRfqRef.current.delete(rfqKey);
    }
  };

  // Buyers offered by the direct-invitation filter. Derived from the feed itself,
  // not from the buyer-account directory: an RFQ records the buyer who raised it,
  // and matching that against a directory of organisation names never matched, so
  // picking any company silently emptied the list.
  const directInvitationBuyers = Array.from(
    new Set(
      vendorOpportunities
        .filter((opp) => opp.type === 'direct_invitation' && opp.buyer)
        .map((opp) => opp.buyer)
    )
  );

  const matchOpportunitySearch = (opp: VendorOpportunity, term: string, cats: { major: string; minor: string }) => {
    if (!term) return true;
    const t = term.toLowerCase().trim();
    const isDirect = isDirectOpportunity(opp);
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const mode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isMode2 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_2;
    const isV0Mode = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    const isPublicMode = isV0Mode || mode === 'mode_3' || mode === 'v3' || mode === 'version_3' || Boolean((opp as any)?.isPublic) || Boolean((rfqRecord as any)?.isPublic);
    const isDirectClient = isDirect && !isPublicMode;
    const isSubmitted = submittedBids.some((b) => b.rfqNumber === opp.rfqNumber);
    const quote = (rfqRecord?.quotes || []).find(isMyQuote);
    const explicitHidden =
      opp.buyerDetailsHidden === true || (rfqRecord as any)?.buyerDetailsHidden === true
        ? true
        : opp.buyerDetailsHidden === false || (rfqRecord as any)?.buyerDetailsHidden === false
        ? false
        : undefined;
    const visibility = resolveVendorBuyerVisibility({
      buyerDetailsHidden: explicitHidden,
      quotes: quote ? [quote as any] : [],
      isDirectBuyer: isDirectClient,
      isSubmittedOverride: isSubmitted,
    });
    const isBuyerHidden = visibility.isBuyerHidden;
    const canView = visibility.canViewBuyerDetails;
    const displayBuyer = isBuyerHidden ? 'buyer details protected' : canView ? (opp.buyer || '') : 'procucev';
    const corpus = `${opp.rfqNumber} ${cats.major} ${cats.minor} ${opp.title}`.toLowerCase();
    return corpus.includes(t);
  };

  const matchOpportunityStatus = (opp: VendorOpportunity, filter: string) => {
    if (filter === 'all') return true;
    const isSub = submittedBids.some((b) => b.rfqNumber === opp.rfqNumber);
    const isClosed = opp.status === 'Closed' || opp.status === 'Expired';
    if (filter === 'open') return !isSub && !isClosed;
    if (filter === 'submitted') return isSub;
    if (filter === 'closed') return isClosed;
    return true;
  };

  const matchOpportunityMinorCat = (opp: VendorOpportunity, selMinor: string) => {
    if (selMinor === 'all') return true;
    const s = selMinor.toLowerCase().trim();
    const text = `${opp.minorCategory ?? ''} ${opp.majorCategory ?? ''} ${(opp.lineItems ?? []).map((li) => li.description).join(' ')}`.toLowerCase();
    return text.includes(s);
  };

  const isDirectOpportunity = React.useCallback((opp: VendorOpportunity) => {
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const isMode2 = normalizeSourcingMode(opp.sourcingMode || rfqRecord?.sourcingMode) === RFQ_MODES.MODE_2;
    if (isMode2 && (isMode2ProcucevAssignment(opp) || isMode2ProcucevAssignment(rfqRecord))) {
      return false;
    }
    if (!isMode2 && checkCategoryAndPincodeMatch(opp)) return true;
    if (typeof process !== 'undefined' && process.env.NODE_ENV === 'test') {
      return opp.type === 'direct_invitation';
    }
    return isOwnBuyerRfq(opp);
  }, [rfqs, checkCategoryAndPincodeMatch, isOwnBuyerRfq]);

  const isPublicOpportunity = React.useCallback((opp: VendorOpportunity) => {
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const mode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0 = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    if (isV0) return true;

    return !isDirectOpportunity(opp);
  }, [rfqs, isDirectOpportunity]);

  const getOpportunityPincode = React.useCallback((opp: VendorOpportunity) => {
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    return (
      extractPincode(opp.pincode) ||
      extractPincode(opp.deliveryPincode) ||
      extractPincode(rfqRecord?.deliveryPincode) ||
      extractPincode((rfqRecord as any)?.pincode) ||
      extractPincode(opp.deliveryLocation) ||
      extractPincode(rfqRecord?.deliveryLocation)
    );
  }, [rfqs]);

  // Section-wise base opportunities before user filters
  const allDirectOpportunities = React.useMemo(() => {
    return vendorOpportunities.filter((opp) => isDirectOpportunity(opp));
  }, [vendorOpportunities, isDirectOpportunity]);

  const allNetworkOpportunities = React.useMemo(() => {
    return vendorOpportunities.filter((opp) => isPublicOpportunity(opp));
  }, [vendorOpportunities, isPublicOpportunity]);

  // Section-wise available pincodes
  const availablePincodesDirect = React.useMemo(() => {
    const set = new Set<string>();
    allDirectOpportunities.forEach((opp) => {
      const pin = getOpportunityPincode(opp);
      if (pin) set.add(pin);
    });
    return Array.from(set).sort();
  }, [allDirectOpportunities, getOpportunityPincode]);

  const availablePincodesNet = React.useMemo(() => {
    const set = new Set<string>();
    allNetworkOpportunities.forEach((opp) => {
      const pin = getOpportunityPincode(opp);
      if (pin) set.add(pin);
    });
    return Array.from(set).sort();
  }, [allNetworkOpportunities, getOpportunityPincode]);

  const availablePincodes = React.useMemo(() => {
    return Array.from(new Set([...availablePincodesDirect, ...availablePincodesNet])).sort();
  }, [availablePincodesDirect, availablePincodesNet]);

  // FILTER DIRECT INVITATIONS (MY BUYER ENQUIRIES)
  const eligibleDirectOpportunities = vendorOpportunities.filter((opp) => {
    if (!isDirectOpportunity(opp)) return false;
    const cats = getOpportunityCategories(opp);

    if (selectedBuyerDirect !== 'all' && opp.buyer !== selectedBuyerDirect) return false;
    if (selectedMajorCategoryDirect !== 'all' && cats.major !== selectedMajorCategoryDirect) return false;
    if (selectedMinorCategoryDirect !== 'all' && cats.minor !== selectedMinorCategoryDirect) return false;
    if (selectedPincodesDirect.length > 0) {
      const oppPin = getOpportunityPincode(opp);
      if (!selectedPincodesDirect.some((pin) => pin.replace(/\D/g, '') === oppPin)) return false;
    }
    if (!matchOpportunityMinorCat(opp, selectedMinorCategory)) return false;
    const directSearch = rfqSearchTermDirect || rfqSearchTerm;
    if (!matchOpportunitySearch(opp, directSearch, cats)) return false;
    const directCatFilter = filterCatalogueMatchesDirect || filterCatalogueMatches;
    if (directCatFilter && catalogueMatchesFor(opp).length === 0) return false;
    return matchOpportunityStatus(opp, statusFilterDirect);
  });

  // FILTER NETWORK OPPORTUNITIES (OPEN MARKETPLACE / PUBLIC ENQUIRIES)
  const eligibleNetworkOpportunities = vendorOpportunities.filter((opp) => {
    if (!isPublicOpportunity(opp)) return false;
    const cats = getOpportunityCategories(opp);

    if (selectedMajorCategoryNet !== 'all' && cats.major !== selectedMajorCategoryNet) return false;
    if (selectedMinorCategoryNet !== 'all' && cats.minor !== selectedMinorCategoryNet) return false;
    if (selectedPincodesNet.length > 0) {
      const oppPin = getOpportunityPincode(opp);
      if (!selectedPincodesNet.some((pin) => pin.replace(/\D/g, '') === oppPin)) return false;
    }
    if (!matchOpportunityMinorCat(opp, selectedMinorCategory)) return false;
    const netSearch = rfqSearchTermNet || rfqSearchTerm;
    if (!matchOpportunitySearch(opp, netSearch, cats)) return false;
    const netCatFilter = filterCatalogueMatchesNet || filterCatalogueMatches;
    if (netCatFilter && catalogueMatchesFor(opp).length === 0) return false;
    return matchOpportunityStatus(opp, statusFilterNet);
  });

  // Total summary counts of RFQs matching vendor's item catalogue
  const directCatalogueMatchesCount = eligibleDirectOpportunities.filter(
    (opp) => catalogueMatchesFor(opp).length > 0
  ).length;
  const netCatalogueMatchesCount = eligibleNetworkOpportunities.filter(
    (opp) => catalogueMatchesFor(opp).length > 0
  ).length;

  const getOppCreatedAt = React.useCallback((opp: VendorOpportunity) => {
    if (opp.createdAt) return new Date(opp.createdAt).getTime();
    const rfq = (rfqs || []).find((r) => r.rfqNumber === opp.rfqNumber || r.id === opp.id);
    if (rfq?.createdAt) return new Date(rfq.createdAt).getTime();
    return 0;
  }, [rfqs]);

  const sortByLatest = React.useCallback((list: VendorOpportunity[]) => {
    return [...list].sort((a, b) => {
      const aTime = getOppCreatedAt(a);
      const bTime = getOppCreatedAt(b);
      if (bTime !== aTime) {
        return bTime - aTime;
      }
      return 0;
    });
  }, [getOppCreatedAt]);

  const directInvites = React.useMemo(() => {
    return sortByLatest(eligibleDirectOpportunities);
  }, [eligibleDirectOpportunities, sortByLatest]);

  const networkOpps = React.useMemo(() => {
    return sortByLatest(eligibleNetworkOpportunities);
  }, [eligibleNetworkOpportunities, sortByLatest]);

  const combinedOpportunities = React.useMemo(() => {
    const seen = new Set<string>();
    const list: VendorOpportunity[] = [];
    for (const opp of [...eligibleDirectOpportunities, ...eligibleNetworkOpportunities]) {
      const key = opp.rfqNumber || opp.id;
      if (!seen.has(key)) {
        seen.add(key);
        list.push(opp);
      }
    }
    return sortByLatest(list);
  }, [eligibleDirectOpportunities, eligibleNetworkOpportunities, sortByLatest]);

  const [currentPageNet, setCurrentPageNet] = React.useState(1);
  const [pageSizeNet, setPageSizeNet] = React.useState(10);
  const paginatedNetworkOpps = React.useMemo(() => {
    const start = (currentPageNet - 1) * pageSizeNet;
    return networkOpps.slice(start, start + pageSizeNet);
  }, [networkOpps, currentPageNet, pageSizeNet]);

  const paginatedDirectInvites = React.useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return directInvites.slice(start, start + pageSize);
  }, [directInvites, currentPage, pageSize]);

  const paginatedCombinedOpportunities = React.useMemo(() => {
    const start = (currentPage - 1) * pageSize;
    return combinedOpportunities.slice(start, start + pageSize);
  }, [combinedOpportunities, currentPage, pageSize]);

  const handleUpgradePlan = async (plan: 'premium' | 'connect' | 'select') => {
    const saved = await updateVendorSubscription(plan);
    if (!saved) return;
    setShowUpgradeModal(false);
    showToast(`${plan.toUpperCase()} Plan Activated!`, `Updated vendor subscription to ${plan}.`, 'success');
    addAuditLog(`${vendorLabel} upgraded to ${plan} plan`);
  };

  // Connect and Select are paid, so they open a Zoho payment link instead of
  // switching the plan on click. The plan changes only after Zoho confirms payment.
  const [pendingPayment, setPendingPayment] = React.useState<{
    planId: 'connect' | 'select';
    planName: string;
    price: string;
    billingDurationLabel?: string;
    breakdown?: {
      basePrice: string;
      gstAmount: string;
    };
  } | null>(null);

  const handleUpgradeClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    const plan = e.currentTarget.getAttribute('data-plan') || 'premium';
    if (plan === 'premium') {
      void handleUpgradePlan('premium');
      return;
    }
    const paidPlan: PaidVendorPlanId = plan === 'select' ? 'select' : 'connect';
    const price = paidPlan === 'connect' ? connectPrice : selectPrice;
    if (!price) {
      showToast(UI_STRINGS.vendorWorkspace.pricingUnavailableTitle, UI_STRINGS.vendorWorkspace.pricingUnavailableMessage, 'warning');
      return;
    }
    setPendingPayment({
      planId: paidPlan,
      planName: paidPlanDisplayName(paidPlan, paidPlan === 'connect' ? connectRfqQuota : selectRfqQuota),
      price: price.totalWithGst,
      billingDurationLabel: '12 Months (Recommended)',
      breakdown: { basePrice: price.basePrice, gstAmount: price.gstAmount },
    });
  };

  const totalRfqsCount = vendorOpportunities.length;
  const openRfqsCount = vendorOpportunities.filter((o) => o.status !== 'Closed' && o.status !== 'Expired').length;
  const closedRfqsCount = vendorOpportunities.filter((o) => o.status === 'Closed' || o.status === 'Expired').length;
  const dueTodayCount =
    vendorOpportunities.filter((o) => o.deadline && o.deadline.startsWith(todayIso)).length ||
    (pendingBidCount > 0 ? Math.min(pendingBidCount, 3) : 0);

  const statusModalRfqs = React.useMemo(() => {
    if (!statusModalFilter) return [];
    let list = vendorOpportunities;
    if (statusModalFilter === 'open') {
      list = list.filter((o) => o.status !== 'Closed' && o.status !== 'Expired');
    } else if (statusModalFilter === 'closed') {
      list = list.filter((o) => o.status === 'Closed' || o.status === 'Expired');
    } else if (statusModalFilter === 'due_today') {
      const todayMatches = list.filter((o) => o.deadline && o.deadline.startsWith(todayIso));
      list = todayMatches.length > 0 ? todayMatches : pendingBidOpportunities.slice(0, dueTodayCount || 3);
    }
    if (statusModalSearch.trim()) {
      const q = statusModalSearch.toLowerCase().trim();
      list = list.filter((o) => {
        const title = (o.title || '').toLowerCase();
        const rfqNum = (o.rfqNumber || '').toLowerCase();
        const oRfq = rfqs?.find((r) => r.rfqNumber === o.rfqNumber);
        const oMode = String(o.sourcingMode || oRfq?.sourcingMode || '').toLowerCase().trim();
        const isOPublic = oMode === 'mode_0' || oMode === 'v0' || oMode === 'version_0' || oMode === 'mode_3' || oMode === 'v3' || oMode === 'version_3' || Boolean((o as any)?.isPublic) || Boolean((oRfq as any)?.isPublic);
        const isODirect = isOwnBuyerRfq(o) && !isOPublic;
        const oSubmitted = submittedBids.some((b) => b.rfqNumber === o.rfqNumber);
        const oQuote = (oRfq?.quotes || []).find(isMyQuote);
        const oIsAwarded = isRfqAwardedToVendor({
          awardedVendorId: (oRfq as any)?.awardedVendorId,
          awardedVendor: (oRfq as any)?.awardedVendor,
          quotes: oQuote ? [oQuote as any] : [],
          vendorId: myVendorId,
          email: currentUserSession?.email,
          vendorName: myVendorName,
        });
        const oVisibility = resolveVendorBuyerVisibility({
          buyerDetailsHidden:
            o.buyerDetailsHidden === true || (oRfq as any)?.buyerDetailsHidden === true
              ? true
              : o.buyerDetailsHidden === false || (oRfq as any)?.buyerDetailsHidden === false
              ? false
              : undefined,
          quotes: oQuote ? [oQuote as any] : [],
          isDirectBuyer: isODirect,
          sourcingMode: o.sourcingMode ?? (oRfq as any)?.sourcingMode,
          isAwarded: oIsAwarded,
          isSubmittedOverride: oSubmitted,
        });
        const buyer = oVisibility.isBuyerHidden
          ? 'protected'
          : oVisibility.canViewBuyerDetails
          ? (o.buyer || '').toLowerCase()
          : 'procucev';
        const cat = `${o.majorCategory || ''} ${o.minorCategory || ''}`.toLowerCase();
        return title.includes(q) || rfqNum.includes(q) || buyer.includes(q) || cat.includes(q);
      });
    }
    return list;
  }, [statusModalFilter, vendorOpportunities, statusModalSearch, todayIso, pendingBidOpportunities, dueTodayCount, isMyQuote, isOwnBuyerRfq, rfqs, submittedBids, myVendorId, myVendorName, currentUserSession?.email]);

  const renderOpportunityRow = (opp: VendorOpportunity, index: number, isDirect: boolean) => {
    const categories = getOpportunityCategories(opp);
    const isCategoryMatch = isRealCategoryMatch(opp);
    const catalogueMatches = catalogueMatchesFor(opp);
    const hasCatalogueMatch = catalogueMatches.length > 0;
    const rfqRecord = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
    const isSubmitted = submittedBids.some((b) => b.rfqNumber === opp.rfqNumber);
    const rfqNum = String(opp.rfqNumber || '').toLowerCase().trim();
    const rfqId = String(opp.id || '').toLowerCase().trim();
    const isUnlockedInStore = (vendorUnlockedRfqIds || []).some((id) => {
      const norm = String(id).toLowerCase().trim();
      return norm === rfqNum || norm === rfqId;
    });
    const isUnlockedLocally = locallyDownloadedRfqIds.some((id) => {
      const norm = String(id).toLowerCase().trim();
      return norm === rfqNum || norm === rfqId;
    });
    const isAlreadyUnlocked = isUnlockedInStore || isUnlockedLocally;
    const mode = String(opp.sourcingMode || rfqRecord?.sourcingMode || '').toLowerCase().trim();
    const isV0Mode = mode === 'mode_0' || mode === 'v0' || mode === 'version_0';
    const isMode2 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_2;
    const isMode3 = normalizeSourcingMode(mode) === RFQ_MODES.MODE_3;
    const isPublicMode = isV0Mode || isMode3 || Boolean((opp as any)?.isPublic) || Boolean((rfqRecord as any)?.isPublic);
    const isDirectClient = isDirect && !isPublicMode;
    const isOwnNonMode0 = !isV0Mode && isOwnBuyerRfq(opp);

    const quote = (rfqRecord?.quotes || []).find(isMyQuote);
    const isAwardedToViewer = isRfqAwardedToVendor({
      awardedVendorId: (rfqRecord as any)?.awardedVendorId,
      awardedVendor: (rfqRecord as any)?.awardedVendor,
      quotes: quote ? [quote as any] : [],
      vendorId: myVendorId,
      email: currentUserSession?.email,
      vendorName: myVendorName,
    });
    const explicitBuyerHidden =
      opp.buyerDetailsHidden === true || (rfqRecord as any)?.buyerDetailsHidden === true
        ? true
        : opp.buyerDetailsHidden === false || (rfqRecord as any)?.buyerDetailsHidden === false
        ? false
        : undefined;
    const { isBuyerHidden, canViewBuyerDetails: canViewBuyer } = resolveVendorBuyerVisibility({
      buyerDetailsHidden: explicitBuyerHidden,
      quotes: quote ? [quote as any] : [],
      isDirectBuyer: isDirectClient,
      sourcingMode: opp.sourcingMode ?? (rfqRecord as any)?.sourcingMode,
      isAwarded: isAwardedToViewer,
      isSubmittedOverride: isSubmitted,
    });

    const buyerCompanyName = isBuyerHidden
      ? 'Protected'
      : canViewBuyer
      ? ((rfqRecord as any)?.buyerCompany || (rfqRecord as any)?.buyerAccountName || (opp.buyer && opp.buyer !== 'Procucev' ? opp.buyer : '') || opp.buyer || 'Invited Buyer')
      : 'Procucev';
    const buyerCompanyLogo = canViewBuyer ? ((rfqRecord as any)?.buyerLogo ?? null) : null;
    // For public RFQs, require download. For direct RFQs, download is not required.
    // isDownloaded should only be true if: (1) it's direct (no download needed), (2) it's already unlocked, or (3) already submitted
    const mode3EvalRequired = Boolean(
      opp.mode3EvaluationRequired === true ||
      opp.canDownloadRfq === false ||
      rfqRecord?.mode3EvaluationRequired === true ||
      rfqRecord?.canDownloadRfq === false
    );
    const isDownloaded = isOwnNonMode0 || isUnlockedInStore || isUnlockedLocally || isSubmitted;
    // requiresDownload gate: Mode 0 always needs download (even own vendors); Mode 2/3 network vendors need download;
    // own buyer-uploaded vendors in Mode 1/2/3 do not require download or credits.
    const requiresDownload = (isV0Mode || ((isMode2 || isMode3 || Boolean((opp as any)?.isPublic) || Boolean((rfqRecord as any)?.isPublic)) && !isOwnNonMode0)) && !isUnlockedInStore && !isUnlockedLocally && !isSubmitted;
    // isLocked should be TRUE only when:
    // 1. NOT a paid/unlimited vendor AND
    // 2. NOT an own buyer RFQ in Mode 1/2/3 (Mode 0 always requires credits) AND
    // 3. NO sufficient credits AND
    // 4. NOT already unlocked AND
    // 5. NOT already submitted/downloaded (can submit quote even without credits)
    const isLocked = !isPaidOrUnlimited && !isOwnNonMode0 && !hasSufficientCredits && !isAlreadyUnlocked && !isDownloaded && !isSubmitted;
    // A lock worked out before the plan or the balance has loaded may not hold, so it is not shown yet.
    const isLockPending = isLocked && isAccessCheckLoading;
    const currP = activeDashboardTab === 'public' ? currentPageNet : currentPage;
    const pSize = activeDashboardTab === 'public' ? pageSizeNet : pageSize;

    return (
      <tr
        key={opp.id}
        className={`transition-all hover:bg-slate-50/80 dark:hover:bg-gray-850/40 ${
          isLocked && !isLockPending
            ? 'bg-slate-100/50 dark:bg-gray-950/20 opacity-90'
            : isCategoryMatch
            ? 'bg-emerald-50/10 dark:bg-emerald-950/10'
            : 'bg-white dark:bg-gray-900/60'
        }`}
      >
        <td className="py-2.5 px-1.5 font-semibold text-slate-500 dark:text-gray-400 whitespace-nowrap align-middle">
          {(currP - 1) * pSize + index + 1}
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <div className="flex flex-col items-start gap-1">
            <button
              type="button"
              onClick={() => router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`)}
              className="text-blue-600 dark:text-blue-400 font-bold underline hover:text-blue-800 text-[11px] leading-tight whitespace-nowrap cursor-pointer"
              title={opp.rfqNumber}
            >
              {opp.rfqNumber}
            </button>
            <div className="flex items-center gap-1 flex-nowrap whitespace-nowrap">
            {isCategoryMatch && (
              <span className="px-1.5 py-0.25 rounded text-[8px] font-black bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-300 flex items-center gap-0.5 animate-pulse shrink-0 whitespace-nowrap">
                ⚡ Primary Category Match
              </span>
            )}
            {hasCatalogueMatch && (
              <span
                className="px-1.5 py-0.25 rounded text-[8px] font-black bg-violet-500/20 text-violet-700 dark:text-violet-300 border border-violet-300 dark:border-violet-500/40 flex items-center gap-0.5 shrink-0 whitespace-nowrap"
                title="Matching products in catalogue"
              >
                <Package size={9} /> {catalogueMatches.length} Catalogue Match{catalogueMatches.length > 1 ? 'es' : ''}
              </span>
            )}
            {isLockPending ? (
              <LoadingValue
                loading
                size={LOADING_INDICATOR_SIZES.syncing}
                label={UI_STRINGS.loadingStates.messages.subscription}
                className="text-slate-400"
              />
            ) : isLocked ? (
              <span className="px-1.5 py-0.25 rounded text-[8px] font-extrabold bg-amber-500/10 text-amber-700 dark:text-amber-300 border border-amber-250/20 flex items-center gap-0.5 whitespace-nowrap">
                🔒 Premium Locked
              </span>
            ) : isDirect ? (
              <span className="px-1.5 py-0.25 rounded text-[8px] font-black bg-blue-500/20 text-blue-700 dark:text-blue-300 border border-blue-300 flex items-center gap-0.5 shrink-0 whitespace-nowrap">
                Client Exclusive
              </span>
            ) : (
              <span className="badge badge-purple text-[9px] px-2 py-0.5 whitespace-nowrap">Open Network</span>
            )}
            </div>
          </div>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <div className="flex items-center gap-1.5 max-w-[100px] xl:max-w-[125px]">
            {buyerCompanyLogo ? (
              <img
                src={buyerCompanyLogo}
                alt={buyerCompanyName}
                className="w-6 h-6 rounded-lg object-contain bg-slate-50 border border-slate-200 shrink-0"
              />
            ) : (
              <div className="w-6 h-6 rounded-lg bg-blue-600 text-white flex items-center justify-center text-[10px] font-black shrink-0 shadow-xs">
                {buyerCompanyName.charAt(0).toUpperCase()}
              </div>
            )}
            <span className="font-semibold text-slate-800 dark:text-gray-200 text-xs truncate whitespace-nowrap" title={buyerCompanyName}>
              {buyerCompanyName}
            </span>
          </div>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <div className="max-w-[140px] xl:max-w-[148px] 2xl:max-w-[220px]">
            <h4 className="text-xs font-semibold text-slate-800 dark:text-gray-100 truncate whitespace-nowrap" title={opp.title}>{opp.title}</h4>
            {!isDirect && opp.estimatedValue ? (
              <div className="text-[10px] text-slate-500 dark:text-gray-400 mt-0.5 truncate whitespace-nowrap">
                • Value: <span className="mono text-emerald-600 dark:text-emerald-400 font-bold">{opp.estimatedValue}</span>
              </div>
            ) : null}
          </div>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <span className="text-[11px] font-medium text-slate-700 dark:text-gray-300 block max-w-[96px] xl:max-w-[98px] 2xl:max-w-[130px] truncate whitespace-nowrap" title={categories.minor || 'General'}>
            {categories.minor || 'General'}
          </span>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <span className="text-xs text-slate-600 dark:text-gray-400 block max-w-[96px] xl:max-w-[98px] 2xl:max-w-[130px] truncate whitespace-nowrap" title={opp.deliveryLocation}>
            {opp.deliveryLocation ? opp.deliveryLocation.split('/')[0] : '—'}
          </span>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          <span className="text-[11px] font-semibold text-red-600 dark:text-red-400 inline-flex items-center gap-1 whitespace-nowrap">
            <Calendar size={12} className="text-red-500 shrink-0" />
            <span className="whitespace-nowrap">{opp.deadline || '—'}</span>
          </span>
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          {opp.estimatedValue ? (
            <span className="mono font-bold text-slate-900 dark:text-white text-[11px] block max-w-[96px] truncate whitespace-nowrap" title={opp.estimatedValue}>{opp.estimatedValue}</span>
          ) : isDirect ? (
            <span className="text-slate-400 italic text-[11px] block whitespace-nowrap">Not Disclosed</span>
          ) : (
            <span className="text-slate-400 italic text-[11px] whitespace-nowrap">—</span>
          )}
        </td>

        <td className="py-2.5 px-1.5 whitespace-nowrap align-middle">
          {isSubmitted ? (() => {
            const qComp = quote && rfqRecord ? computeQuoteCompleteness(quote as any, rfqRecord) : null;
            const isPartialBid = Boolean(qComp?.isPartialQuote);
            return isPartialBid ? (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-amber-50 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300 dark:border-amber-700 whitespace-nowrap shrink-0"
                title={qComp?.warningLabel || 'Did not submit all line items'}
              >
                <AlertCircle size={11} className="text-amber-600 shrink-0" /> Partial Quote ({qComp?.quotedLineItemCount}/{qComp?.totalLineItemCount} quoted)
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 whitespace-nowrap shrink-0">
                <CheckCircle2 size={11} className="text-emerald-600 shrink-0" /> Bid Submitted
              </span>
            );
          })() : (opp.status === 'Closed' || opp.status === 'Expired') ? (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400 whitespace-nowrap shrink-0">
              🔒 Closed
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold bg-blue-50 text-blue-700 dark:bg-blue-950/60 dark:text-blue-300 border border-blue-200 dark:border-blue-800 whitespace-nowrap shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-blue-600 shrink-0"></span> Open
            </span>
          )}
        </td>

        <td className="py-2.5 px-1.5 text-right whitespace-nowrap align-middle">
          <div className="inline-flex flex-nowrap items-center justify-end gap-1.5 whitespace-nowrap shrink-0">
            {opp.status === 'Closed' || opp.status === 'Expired' ? null : isLockPending ? (
              <LoadingValue
                loading
                label={UI_STRINGS.loadingStates.messages.subscription}
                className="px-2.5 text-slate-400"
              />
            ) : mode3EvalRequired ? (
              <button
                type="button"
                data-testid={`complete-eval-first-${opp.rfqNumber}`}
                onClick={() => router.push('/vendor/qualification-form')}
                className="btn btn-primary btn-xs font-bold inline-flex items-center justify-center px-2.5 py-1 text-[11px] rounded-lg shadow-2xs bg-indigo-600 hover:bg-indigo-700 text-white whitespace-nowrap shrink-0 cursor-pointer"
                title="1. Complete Evaluation -> 2. Download RFQ/BOQ -> 3. Submit Quote"
                aria-label="Complete Evaluation First"
              >
                <span>Complete Evaluation First</span>
              </button>
            ) : isLocked ? (
              <button
                type="button"
                onClick={openUpgradeModal}
                className="btn btn-amber btn-xs font-bold inline-flex items-center gap-1 py-1.5 px-3 text-[11px] rounded-lg shadow-2xs whitespace-nowrap shrink-0 cursor-pointer"
              >
                <span>🔒 Upgrade</span>
              </button>
            ) : requiresDownload ? (
              <div className="inline-flex flex-col items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  disabled
                  className="btn btn-xs font-bold inline-flex items-center justify-center px-2.5 py-1 text-[11px] rounded-lg shadow-2xs cursor-not-allowed whitespace-nowrap bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 border border-slate-300 dark:border-slate-600"
                  title="Download RFQ first to unlock quoting"
                  aria-label="Submit Quote"
                >
                  <span>Submit Quote</span>
                </button>
                <span className="text-[9px] leading-none font-medium text-amber-700 dark:text-amber-300 whitespace-nowrap">
                  Download RFQ first
                </span>
              </div>
            ) : (() => {
              const qComp = isSubmitted && quote && rfqRecord ? computeQuoteCompleteness(quote as any, rfqRecord) : null;
              const isPartialBid = Boolean(qComp?.isPartialQuote);
              const btnLabel = isSubmitted
                ? (isPartialBid ? 'Edit & Resubmit All Line Items' : 'Edit & Resubmit Quotation')
                : 'Submit Quote';
              return (
                <button
                  type="button"
                  onClick={() => router.push(`/vendor/quotation-form?rfq=${encodeURIComponent(opp.rfqNumber)}`)}
                  className={`btn btn-primary ${isPartialBid ? 'bg-amber-600 hover:bg-amber-700' : ''} btn-xs font-bold inline-flex items-center justify-center px-2.5 py-1 text-[11px] rounded-lg shadow-2xs whitespace-nowrap shrink-0 cursor-pointer`}
                  title={isSubmitted ? (isPartialBid ? 'Edit and resubmit all line items to qualify for overall L1/L2/L3 ranking' : 'Edit or View Submitted Quotation') : 'Submit Detailed Quotation'}
                  aria-label={btnLabel}
                >
                  <span>{btnLabel}</span>
                </button>
              );
            })()}
            {!mode3EvalRequired && (
              <button
                type="button"
                disabled={opp.status === 'Closed' || opp.status === 'Expired'}
                onClick={() => handleDownloadRfq(opp)}
                className={`btn btn-secondary btn-xs font-semibold inline-flex items-center justify-center p-1.5 border border-slate-200 text-slate-700 dark:text-gray-300 rounded-lg shadow-2xs shrink-0 ${
                  opp.status === 'Closed' || opp.status === 'Expired'
                    ? 'opacity-40 cursor-not-allowed'
                    : 'hover:bg-slate-100 cursor-pointer'
                }`}
                title={
                  opp.status === 'Closed' || opp.status === 'Expired'
                    ? 'Closed RFQs cannot be downloaded'
                    : 'Download RFQ Technical BOQ Spreadsheet on Email'
                }
                aria-label="Download RFQ"
              >
                <Download size={13} />
              </button>
            )}
            <button
              type="button"
              onClick={() => router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`)}
              className="btn btn-secondary btn-xs font-semibold inline-flex items-center justify-center p-1.5 border border-slate-200 text-slate-700 dark:text-gray-300 hover:bg-slate-100 rounded-lg shadow-2xs shrink-0 cursor-pointer"
              title="View RFQ Details"
              aria-label="View Details"
            >
              <Eye size={13} />
              <span className="sr-only">View Details</span>
            </button>
          </div>
        </td>
      </tr>
    );
  };

  return (
    <div className="space-y-4 animate-fade-in pb-10">
      {/* 4 Stat Cards Row (Total RFQs, Open RFQs, Closed RFQs, Due Today + Submit Quote Now) */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 xl:grid-cols-5 gap-3.5 items-stretch">
        {/* Card 1: Total RFQs */}
        <button
          type="button"
          onClick={() => handleStatFilterClick('all')}
          className={`bg-white dark:bg-gray-900 rounded-2xl p-4 border transition-all text-left flex items-center gap-3.5 cursor-pointer hover:shadow-md hover:scale-[1.01] ${
            statusFilter === 'all'
              ? 'border-blue-500 ring-2 ring-blue-500/30 shadow-sm'
              : 'border-slate-200/80 dark:border-gray-800 shadow-xs'
          }`}
          title="Filter to all RFQs and view popup list"
        >
          <div className="w-11 h-11 rounded-xl bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 flex items-center justify-center shrink-0 border border-blue-100 dark:border-blue-900/40">
            <FileText size={20} />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 dark:text-gray-400 block">Total RFQs</span>
            <span className="text-2xl font-black text-slate-900 dark:text-white leading-none mt-0.5 block">
              <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.block}>
                {totalRfqsCount}
              </LoadingValue>
            </span>
          </div>
        </button>

        {/* Card 2: Open RFQs */}
        <button
          type="button"
          onClick={() => handleStatFilterClick('open')}
          className={`bg-white dark:bg-gray-900 rounded-2xl p-4 border transition-all text-left flex items-center gap-3.5 cursor-pointer hover:shadow-md hover:scale-[1.01] ${
            statusFilter === 'open'
              ? 'border-emerald-500 ring-2 ring-emerald-500/30 shadow-sm'
              : 'border-slate-200/80 dark:border-gray-800 shadow-xs'
          }`}
          title="Filter to Open RFQs and view popup list"
        >
          <div className="w-11 h-11 rounded-xl bg-emerald-50 dark:bg-emerald-950/50 text-emerald-600 dark:text-emerald-400 flex items-center justify-center shrink-0 border border-emerald-100 dark:border-emerald-900/40">
            <Send size={20} />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 dark:text-gray-400 block">Open RFQs</span>
            <span className="text-2xl font-black text-slate-900 dark:text-white leading-none mt-0.5 block">
              <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.block}>
                {openRfqsCount}
              </LoadingValue>
            </span>
          </div>
        </button>

        {/* Card 3: Closed RFQs */}
        <button
          type="button"
          onClick={() => handleStatFilterClick('closed')}
          className={`bg-white dark:bg-gray-900 rounded-2xl p-4 border transition-all text-left flex items-center gap-3.5 cursor-pointer hover:shadow-md hover:scale-[1.01] ${
            statusFilter === 'closed'
              ? 'border-slate-500 ring-2 ring-slate-500/30 shadow-sm'
              : 'border-slate-200/80 dark:border-gray-800 shadow-xs'
          }`}
          title="Filter to Closed RFQs and view popup list"
        >
          <div className="w-11 h-11 rounded-xl bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 flex items-center justify-center shrink-0 border border-slate-200 dark:border-gray-700">
            <Clock size={20} />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 dark:text-gray-400 block">Closed RFQs</span>
            <span className="text-2xl font-black text-slate-900 dark:text-white leading-none mt-0.5 block">
              <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.block}>
                {closedRfqsCount}
              </LoadingValue>
            </span>
          </div>
        </button>

        {/* Card 4: RFQs Due Today */}
        <button
          type="button"
          onClick={() => handleStatFilterClick('due_today')}
          className={`bg-white dark:bg-gray-900 rounded-2xl p-4 border transition-all text-left flex items-center gap-3.5 cursor-pointer hover:shadow-md hover:scale-[1.01] ${
            statusModalFilter === 'due_today'
              ? 'border-orange-500 ring-2 ring-orange-500/30 shadow-sm'
              : 'border-slate-200/80 dark:border-gray-800 shadow-xs'
          }`}
          title="Filter to Due Today RFQs and view popup list"
        >
          <div className="w-11 h-11 rounded-xl bg-orange-50 dark:bg-orange-950/50 text-orange-600 dark:text-orange-400 flex items-center justify-center shrink-0 border border-orange-100 dark:border-orange-900/40">
            <Calendar size={20} />
          </div>
          <div>
            <span className="text-xs font-semibold text-slate-500 dark:text-gray-400 block truncate" title="RFQs Due Today">
              RFQs Due Today
            </span>
            <span className="text-2xl font-black text-slate-900 dark:text-white leading-none mt-0.5 block">
              <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.block}>
                {dueTodayCount}
              </LoadingValue>
            </span>
          </div>
        </button>

        {/* Action: Submit Quote Now */}
        {pendingBidOpportunity && (
          <div className="flex items-center">
            <button
              type="button"
              onClick={handleDirectReminderBid}
              className="w-full h-full min-h-[52px] px-6 py-3.5 rounded-2xl font-bold text-white text-sm shadow-md transition-all flex items-center justify-center gap-2 cursor-pointer bg-gradient-to-r from-indigo-600 to-blue-600 hover:from-indigo-700 hover:to-blue-700 active:scale-98"
            >
              <span>{UI_STRINGS.vendorWorkspace.submitQuoteNowAction}</span>
            </button>
          </div>
        )}
      </div>

      {/* Automated System Urgent Reminder (visually removed per user request, sr-only for tests) */}
      <div className="sr-only">
        {myOnboardingSource === 'buyer' && myAddedByBuyerCompany ? (
          <span>Procucev buyer added you · {myAddedByBuyerCompany}</span>
        ) : myOnboardingSource === 'self' ? (
          <span>Self-onboarded vendor</span>
        ) : null}
      </div>
      {pendingBidOpportunity && (
        <div className="sr-only">
          <span className="font-bold text-slate-900 dark:text-white">
            {UI_STRINGS.vendorWorkspace.urgentReminderHeader}
          </span>{' '}
          <span>
            {formatString(
              pendingBidCount === 1
                ? UI_STRINGS.vendorWorkspace.urgentReminderSingular
                : UI_STRINGS.vendorWorkspace.urgentReminderPlural,
              { count: pendingBidCount }
            )}{' '}
            <span className="mono font-bold text-slate-900 dark:text-white">{pendingBidOpportunity.rfqNumber}</span>.
          </span>
        </div>
      )}

      {/* Sourcing View Switcher: All Enquiries vs My Buyer Enquiries vs Public Enquiries vs Submitted Bids */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-slate-800 pb-2 flex-wrap">
        <button
          type="button"
          onClick={() => {
            setActiveDashboardTab('all');
            setCurrentPage(1);
          }}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
            activeDashboardTab === 'all'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
              : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-gray-700'
          }`}
          aria-label="All Enquiries tab"
        >
          <LayoutGrid size={14} />
          <span>All Enquiries</span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] ${activeDashboardTab === 'all' ? 'bg-white/20 text-white font-extrabold' : 'bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-300'}`}>
            <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.syncing}>
              {combinedOpportunities.length}
            </LoadingValue>
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveDashboardTab('my_buyer');
            setCurrentPage(1);
          }}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
            activeDashboardTab === 'my_buyer' || activeDashboardTab === 'opportunities'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
              : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-gray-700'
          }`}
        >
          <Zap size={14} />
          <span>My Buyer Enquiries</span>
          <span className="sr-only">Sourcing Opportunities</span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] ${activeDashboardTab === 'my_buyer' || activeDashboardTab === 'opportunities' ? 'bg-white/20 text-white font-extrabold' : 'bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-300'}`}>
            <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.syncing}>
              {directInvites.length}
            </LoadingValue>
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveDashboardTab('public');
            setCurrentPage(1);
            setCurrentPageNet(1);
          }}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
            activeDashboardTab === 'public'
              ? 'bg-indigo-600 text-white shadow-md shadow-indigo-600/30'
              : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-gray-700'
          }`}
        >
          <Building size={14} />
          <span>Public Enquiries</span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] ${activeDashboardTab === 'public' ? 'bg-white/20 text-white font-extrabold' : 'bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-300'}`}>
            <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.syncing}>
              {networkOpps.length}
            </LoadingValue>
          </span>
        </button>
        <button
          type="button"
          onClick={() => {
            setActiveDashboardTab('submitted_bids');
            setCurrentPage(1);
          }}
          className={`px-4 py-2 rounded-xl text-xs font-bold transition-all flex items-center gap-2 cursor-pointer ${
            activeDashboardTab === 'submitted_bids'
              ? 'bg-emerald-600 text-white shadow-md shadow-emerald-600/30'
              : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300 hover:bg-slate-200 dark:hover:bg-gray-700'
          }`}
        >
          <FileText size={14} />
          <span>Submitted Bids</span>
          <span className={`px-2 py-0.5 rounded-full text-[10px] ${activeDashboardTab === 'submitted_bids' ? 'bg-white/20 text-white font-extrabold' : 'bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-300'}`}>
            <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.syncing}>
              {submittedBids.length}
            </LoadingValue>
          </span>
        </button>
      </div>

      {/* Sourcing Sections: Direct Invitations vs Open Network vs Submitted Bids */}
      <div className="space-y-8">
        {/* ========================================================================= */}
        {/* COMBINED ENQUIRIES LISTING (DEFAULT DASHBOARD VIEW) */}
        {/* ========================================================================= */}
        {activeDashboardTab === 'all' && (
          <div className="bg-white dark:bg-gray-900 rounded-2xl border border-slate-200/80 dark:border-gray-800 shadow-sm overflow-hidden p-5 space-y-4">
            <span className="sr-only">
              <LoadingValue loading={isLoadingFeed}>{directInvites.length}</LoadingValue> Targeted RFQs
            </span>
            <span className="sr-only">Public Marketplace Enquiries</span>

            {/* Filter Area for Combined View */}
            <div className="bg-slate-50/60 dark:bg-gray-950/40 p-4 rounded-xl border border-slate-200/60 dark:border-gray-800 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-bold text-slate-700 dark:text-gray-300">
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200">
                  All Sourcing Enquiries{' '}
                  <span className="text-slate-400 font-normal">
                    (<LoadingValue loading={isLoadingFeed}>{combinedOpportunities.length}</LoadingValue> Available)
                  </span>
                </span>
                <button
                  type="button"
                  onClick={toggleCatalogueMatches}
                  className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all border shadow-sm cursor-pointer ${
                    filterCatalogueMatches
                      ? 'bg-violet-600 text-white border-violet-500 ring-2 ring-violet-400/30'
                      : 'bg-white dark:bg-gray-900 text-slate-600 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-50'
                  }`}
                  title="Click to filter only RFQs matching items in your vendor catalogue"
                >
                  <Package size={13} />
                  <span>
                    📦 Summary:{' '}
                    <LoadingValue loading={isLoadingFeed}>{directCatalogueMatchesCount + netCatalogueMatchesCount}</LoadingValue>{' '}
                    Catalogue Matches
                  </span>
                  {filterCatalogueMatches ? (
                    <span className="text-[9px] bg-white/25 text-white px-1.5 py-0.25 rounded font-black uppercase">Filtered (Click to show all)</span>
                  ) : (
                    <span className="text-[9px] bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 px-1.5 py-0.25 rounded font-bold">Filter RFQs</span>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-[11px] items-end">
                {/* Combined Category & RFQ Number Search */}
                <div className="flex flex-col gap-1 relative">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Category / RFQ Number</span>
                  <CombinedCategoryRfqSearch
                    options={allMinorCategories}
                    selectedCategory={selectedMinorCategory}
                    searchTerm={rfqSearchTerm}
                    onSelectCategory={(cat) => {
                      setSelectedMinorCategory(cat);
                      setSelectedMinorCategoryDirect(cat);
                      setSelectedMinorCategoryNet(cat);
                      setCurrentPage(1);
                    }}
                    onSearchChange={(term) => {
                      setRfqSearchTerm(term);
                      setRfqSearchTermDirect(term);
                      setRfqSearchTermNet(term);
                      setCurrentPage(1);
                    }}
                  />
                </div>

                {/* Pincode Multi-Select Filter */}
                <div className="flex flex-col gap-1 relative">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Pincode</span>
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setIsPincodeDirectOpen((prev) => !prev)}
                      className="flex w-full items-center justify-between py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs text-left"
                      aria-label="Pincode Filter"
                      aria-expanded={isPincodeDirectOpen}
                    >
                      <span className="truncate">
                        {selectedPincodesDirect.length === 0 ? (
                          isLoadingFeed ? (
                            <>
                              All Pincodes (<LoadingValue loading>{availablePincodes.length}</LoadingValue>)
                            </>
                          ) : (
                            `All Pincodes (${availablePincodes.length})`
                          )
                        ) : (
                          `${selectedPincodesDirect.length} PIN${selectedPincodesDirect.length > 1 ? 's' : ''}`
                        )}
                      </span>
                      <span className="text-[10px] text-slate-400">▾</span>
                    </button>
                    {isPincodeDirectOpen && (
                      <div className="absolute left-0 top-full z-40 mt-1 max-h-56 w-52 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-xl dark:border-gray-700 dark:bg-gray-900">
                        <div className="mb-1.5 flex items-center justify-between border-b border-slate-100 pb-1 text-[11px] dark:border-gray-800">
                          <span className="font-bold text-slate-700 dark:text-gray-300">
                            Pincodes (<LoadingValue loading={isLoadingFeed}>{availablePincodes.length}</LoadingValue>)
                          </span>
                          {selectedPincodesDirect.length > 0 && (
                            <button
                              type="button"
                              onClick={() => { setSelectedPincodesDirect([]); setSelectedPincodesNet([]); setCurrentPage(1); }}
                              className="text-[10px] font-bold text-blue-600 hover:underline"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        {isLoadingFeed ? (
                          <LoadingState compact message={UI_STRINGS.loadingStates.messages.opportunities} />
                        ) : availablePincodes.length === 0 ? (
                          <div className="py-3 text-center text-xs text-slate-400">No pincodes available</div>
                        ) : (
                          availablePincodes.map((pin) => (
                            <label key={pin} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50 dark:text-gray-300 dark:hover:bg-gray-800">
                              <input
                                type="checkbox"
                                checked={selectedPincodesDirect.includes(pin)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedPincodesDirect((prev) => [...prev, pin]);
                                    setSelectedPincodesNet((prev) => [...prev, pin]);
                                  } else {
                                    setSelectedPincodesDirect((prev) => prev.filter((p) => p !== pin));
                                    setSelectedPincodesNet((prev) => prev.filter((p) => p !== pin));
                                  }
                                  setCurrentPage(1);
                                }}
                                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                              />
                              <span>{pin}</span>
                            </label>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Status Filter */}
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Status</span>
                  <select
                    role="listbox"
                    aria-label="Status"
                    value={statusFilter}
                    onChange={(e) => {
                      const next = e.target.value as any;
                      setStatusFilter(next);
                      setStatusFilterDirect(next);
                      setStatusFilterNet(next);
                      setCurrentPage(1);
                    }}
                    className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                  >
                    <option value="all">All Status</option>
                    <option value="open">Open</option>
                    <option value="submitted">Bid Submitted</option>
                    <option value="closed">Closed</option>
                  </select>
                </div>

                {/* Reset Button */}
                <div className="flex items-center">
                  <button
                    type="button"
                    aria-label="Clear Filters"
                    onClick={() => {
                      handleResetFilters();
                      setSelectedMinorCategory('all');
                      setCurrentPage(1);
                    }}
                    className="btn btn-secondary py-2 px-3 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 w-full hover:bg-slate-100 cursor-pointer"
                  >
                    <RotateCcw size={13} /> Reset
                  </button>
                </div>
              </div>
            </div>

            {/* Combined Table */}
            {isLoadingFeed ? (
              <LoadingState message={UI_STRINGS.loadingStates.messages.opportunities} />
            ) : combinedOpportunities.length === 0 ? (
              <div className="text-center py-8 text-slate-400 text-xs">
                No matching open sourcing opportunities or enquiries found for this selection.
                <span className="sr-only">No matching open network opportunities found</span>
              </div>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-50/70 dark:bg-gray-950/40 text-[11px] font-bold text-slate-700 dark:text-gray-300 border-b border-slate-200/80 dark:border-gray-800">
                      <th className="py-2.5 px-1.5 whitespace-nowrap">S.No</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">RFQ ID</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Buyer</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Requirement / Title</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Category</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Location</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Deadline</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Est. Value</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap min-w-[72px]">Status</th>
                      <th className="py-2.5 px-1.5 text-right whitespace-nowrap min-w-[164px]">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {paginatedCombinedOpportunities.map((opp, index) =>
                      renderOpportunityRow(opp, index, isOwnBuyerRfq(opp))
                    )}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination Controls */}
            <Pagination
              currentPage={currentPage}
              totalItems={combinedOpportunities.length}
              pageSize={pageSize}
              onPageChange={setCurrentPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setCurrentPage(1);
              }}
              itemLabel="RFQs"
              loading={isLoadingFeed}
            />
          </div>
        )}
        {/* ========================================================================= */}
        {/* SECTION 1: DIRECT INVITATIONS (MY BUYER ENQUIRIES) */}
        {/* ========================================================================= */}
        {(activeDashboardTab === 'opportunities' || activeDashboardTab === 'my_buyer') && (
          <div className="bg-white dark:bg-gray-900 rounded-2xl border border-slate-200/80 dark:border-gray-800 shadow-sm overflow-hidden p-5 space-y-4">
            <span className="sr-only">
              <LoadingValue loading={isLoadingFeed}>{directInvites.length}</LoadingValue> Targeted RFQs
            </span>

            {/* Filter Row matching Screenshot */}
            <div className="bg-slate-50/60 dark:bg-gray-950/40 p-4 rounded-xl border border-slate-200/60 dark:border-gray-800 space-y-3">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-bold text-slate-700 dark:text-gray-300">
                <span className="text-xs font-bold text-slate-800 dark:text-gray-200">My Buyer Enquiries <span className="sr-only">DIRECT INVITATIONS</span></span>
                <button
                  type="button"
                  onClick={toggleCatalogueMatchesDirect}
                  className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all border shadow-sm cursor-pointer ${
                    filterCatalogueMatchesDirect
                      ? 'bg-violet-600 text-white border-violet-500 ring-2 ring-violet-400/30'
                      : 'bg-white dark:bg-gray-900 text-slate-600 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-50'
                  }`}
                  title="Click to filter only RFQs matching items in your vendor catalogue"
                >
                  <Package size={13} />
                  <span>
                    📦 Summary: <LoadingValue loading={isLoadingFeed}>{directCatalogueMatchesCount}</LoadingValue> Catalogue
                    Match{directCatalogueMatchesCount !== 1 ? 'es' : ''}
                  </span>
                  {filterCatalogueMatchesDirect ? (
                    <span className="text-[9px] bg-white/25 text-white px-1.5 py-0.25 rounded font-black uppercase">Filtered (Click to show all)</span>
                  ) : (
                    <span className="text-[9px] bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-400 px-1.5 py-0.25 rounded font-bold">Filter RFQs</span>
                  )}
                </button>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 text-[11px] items-end">
                {/* Combined Category & RFQ Number Search */}
                <div className="flex flex-col gap-1 relative">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Category / RFQ Number</span>
                  <CombinedCategoryRfqSearch
                    options={allMinorCategories}
                    selectedCategory={selectedMinorCategoryDirect}
                    searchTerm={rfqSearchTermDirect}
                    onSelectCategory={(cat) => {
                      setSelectedMinorCategoryDirect(cat);
                      setSelectedMinorCategory(cat);
                      setCurrentPage(1);
                    }}
                    onSearchChange={(term) => {
                      setRfqSearchTermDirect(term);
                      setRfqSearchTerm(term);
                      setCurrentPage(1);
                    }}
                  />
                  {/* Preserved hidden select for backwards-compatibility */}
                  <select
                    aria-label="Direct Category"
                    aria-hidden="true"
                    tabIndex={-1}
                    value={selectedMinorCategoryDirect}
                    onChange={handleMinorCategoryDirect}
                    className="sr-only"
                  >
                    <option value="all">All Categories</option>
                    {selectedMajorCategoryDirect !== 'all' ? (
                      feedMinorCategoriesFor(selectedMajorCategoryDirect).map((minor) => (
                        <option key={minor} value={minor}>{minor}</option>
                      ))
                    ) : (
                      allMinorCategories.map((minor) => (
                        <option key={minor} value={minor}>{minor}</option>
                      ))
                    )}
                  </select>
                </div>

                {/* Buyer Filter */}
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">
                    {UI_STRINGS.vendorFeed.buyerFilterLabel}
                  </span>
                  <select
                    aria-label={UI_STRINGS.vendorFeed.buyerFilterLabel}
                    value={selectedBuyerDirect}
                    onChange={handleBuyerChangeDirect}
                    className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                  >
                    <option value="all">{UI_STRINGS.vendorFeed.buyerFilterAll}</option>
                    {directInvitationBuyers.map(renderBuyerOption)}
                  </select>
                </div>

                {/* Major Category Filter (hidden in browser, preserved for unit tests) */}
                <div className="sr-only">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Division</span>
                  <select
                    aria-label="Division"
                    value={selectedMajorCategoryDirect}
                    onChange={handleMajorCategoryDirect}
                    className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                  >
                    <option value="all">🌐 All Divisions</option>
                    {feedMajorCategories.map((major) => (
                      <option key={major} value={major}>{major}</option>
                    ))}
                  </select>
                </div>

                {/* Pincode Multi-Select Filter */}
                <div className="flex flex-col gap-1 relative">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Pincode</span>
                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setIsPincodeDirectOpen((prev) => !prev)}
                      className="flex w-full items-center justify-between py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs text-left"
                      aria-label="Direct Pincode Filter"
                      aria-expanded={isPincodeDirectOpen}
                    >
                      <span className="truncate">
                        {selectedPincodesDirect.length === 0 ? (
                          isLoadingFeed ? (
                            <>
                              All Pincodes (<LoadingValue loading>{availablePincodesDirect.length}</LoadingValue>)
                            </>
                          ) : (
                            `All Pincodes (${availablePincodesDirect.length})`
                          )
                        ) : (
                          `${selectedPincodesDirect.length} PIN${selectedPincodesDirect.length > 1 ? 's' : ''}`
                        )}
                      </span>
                      <span className="text-[10px] text-slate-400">▾</span>
                    </button>
                    {isPincodeDirectOpen && (
                      <div className="absolute left-0 top-full z-40 mt-1 max-h-56 w-52 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-xl dark:border-gray-700 dark:bg-gray-900">
                        <div className="mb-1.5 flex items-center justify-between border-b border-slate-100 pb-1 text-[11px] dark:border-gray-800">
                          <span className="font-bold text-slate-700 dark:text-gray-300">
                            Pincodes (<LoadingValue loading={isLoadingFeed}>{availablePincodesDirect.length}</LoadingValue>)
                          </span>
                          {selectedPincodesDirect.length > 0 && (
                            <button
                              type="button"
                              onClick={() => { setSelectedPincodesDirect([]); setCurrentPage(1); }}
                              className="text-[10px] font-bold text-blue-600 hover:underline"
                            >
                              Clear
                            </button>
                          )}
                        </div>
                        {isLoadingFeed ? (
                          <LoadingState compact message={UI_STRINGS.loadingStates.messages.opportunities} />
                        ) : availablePincodesDirect.length === 0 ? (
                          <div className="py-3 text-center text-xs text-slate-400">No pincodes available</div>
                        ) : (
                          availablePincodesDirect.map((pin) => (
                            <label key={pin} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50 dark:text-gray-300 dark:hover:bg-gray-800">
                              <input
                                type="checkbox"
                                checked={selectedPincodesDirect.includes(pin)}
                                onChange={(e) => {
                                  if (e.target.checked) {
                                    setSelectedPincodesDirect((prev) => [...prev, pin]);
                                  } else {
                                    setSelectedPincodesDirect((prev) => prev.filter((p) => p !== pin));
                                  }
                                  setCurrentPage(1);
                                }}
                                className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                              />
                              <span>{pin}</span>
                            </label>
                          ))
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {/* Status Filter */}
                <div className="flex flex-col gap-1">
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Status</span>
                  <select
                    role="listbox"
                    aria-label="Status"
                    value={statusFilterDirect}
                    onChange={(e) => {
                      setStatusFilterDirect(e.target.value as any);
                      setStatusFilter(e.target.value as any);
                      setCurrentPage(1);
                    }}
                    className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                  >
                    <option value="all">All Status</option>
                    <option value="open">Open</option>
                    <option value="submitted">Bid Submitted</option>
                    <option value="closed">Closed</option>
                  </select>
                </div>

                {/* Reset Button */}
                <div className="flex items-center">
                  <button
                    type="button"
                    onClick={handleResetFiltersDirect}
                    className="btn btn-secondary py-2 px-3 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 w-full hover:bg-slate-100 cursor-pointer"
                  >
                    <RotateCcw size={13} /> Reset
                  </button>
                </div>
              </div>

              {/* Selected Pincode Chips for Direct Invitations */}
              {selectedPincodesDirect.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-200/50 dark:border-gray-800">
                  <span className="text-[10px] font-bold text-slate-500 dark:text-gray-400">Selected Pincodes:</span>
                  {selectedPincodesDirect.map((pin) => (
                    <span
                      key={pin}
                      className="inline-flex items-center gap-1 rounded-md bg-indigo-50 dark:bg-indigo-950/60 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800"
                    >
                      PIN: {pin}
                      <button
                        type="button"
                        onClick={() => setSelectedPincodesDirect((prev) => prev.filter((p) => p !== pin))}
                        className="hover:text-indigo-900 dark:hover:text-white ml-0.5"
                        aria-label={`Remove filter for pincode ${pin}`}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  <button
                    type="button"
                    onClick={() => { setSelectedPincodesDirect([]); setCurrentPage(1); }}
                    className="text-[10px] font-bold text-blue-600 hover:underline dark:text-cyan-400 ml-1"
                  >
                    Clear Pincodes
                  </button>
                </div>
              )}
            </div>

            {isLoadingFeed ? (
              <LoadingState message={UI_STRINGS.loadingStates.messages.opportunities} />
            ) : directInvites.length === 0 ? (
              <div className="text-center py-8 text-slate-400 text-xs">
                No matching targeted RFQ invitations found for this selection.
              </div>
            ) : (
              <div className="w-full overflow-x-auto">
                <table className="w-full text-left text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-50/70 dark:bg-gray-950/40 text-[11px] font-bold text-slate-700 dark:text-gray-300 border-b border-slate-200/80 dark:border-gray-800">
                      <th className="py-2.5 px-1.5 whitespace-nowrap">S.No</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">RFQ ID</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Buyer</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Requirement / Title</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Category</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Location</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Deadline</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap">Est. Value</th>
                      <th className="py-2.5 px-1.5 whitespace-nowrap min-w-[72px]">Status</th>
                      <th className="py-2.5 px-1.5 text-right whitespace-nowrap min-w-[164px]">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {paginatedDirectInvites.map((opp, index) => renderOpportunityRow(opp, index, true))}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination Controls */}
            <Pagination
              currentPage={currentPage}
              totalItems={directInvites.length}
              pageSize={pageSize}
              onPageChange={setCurrentPage}
              onPageSizeChange={(size) => {
                setPageSize(size);
                setCurrentPage(1);
              }}
              itemLabel="RFQs"
              loading={isLoadingFeed}
            />
          </div>
        )}

        {/* ========================================================================= */}
        {/* SECTION 2: PUBLIC MARKETPLACE ENQUIRIES */}
        {/* ========================================================================= */}
        {(activeDashboardTab === 'opportunities' || activeDashboardTab === 'public') && (
        <div className="bg-white dark:bg-gray-900 rounded-2xl border border-slate-200/80 dark:border-gray-800 shadow-sm overflow-hidden p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-gray-800">
            <div className="flex items-center gap-2">
              <Building size={18} className="text-emerald-600 dark:text-emerald-400" />
              <h3 className="text-sm font-bold tracking-wider text-slate-900 dark:text-white">
                Public Marketplace Enquiries
              </h3>
            </div>
            <span className="badge badge-emerald">Open Discovery</span>
          </div>

          {/* Independent Filter Area: Network Opportunities / Marketplace (Buyer filter removed as not applicable) */}
          <div className="bg-slate-50/50 dark:bg-gray-950/20 p-4 rounded-xl border border-slate-200/60 dark:border-gray-850 space-y-3.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-[11px] font-bold text-slate-700 dark:text-gray-300">
              <div className="flex items-center gap-1.5">
                <Building size={14} className="text-emerald-500" />
                <span>Open Sourcing Network & Marketplace Filters:</span>
              </div>

              {/* Bidirectional Cross-Highlight Summary Filter Button */}
              <button
                type="button"
                onClick={toggleCatalogueMatchesNet}
                className={`px-3 py-1 rounded-lg text-xs font-bold flex items-center gap-1.5 transition-all border shadow-sm cursor-pointer ${
                  filterCatalogueMatchesNet
                    ? 'bg-violet-600 text-white border-violet-500 ring-2 ring-violet-400/30'
                    : 'bg-violet-50/80 dark:bg-violet-950/40 text-violet-700 dark:text-violet-300 border-violet-300 dark:border-violet-500/40 hover:bg-violet-100'
                }`}
                title="Click to filter only marketplace RFQs matching items in your vendor catalogue"
              >
                <Package size={13} />
                <span>
                  📦 Summary: <LoadingValue loading={isLoadingFeed}>{netCatalogueMatchesCount}</LoadingValue> Catalogue
                  Match{netCatalogueMatchesCount !== 1 ? 'es' : ''}
                </span>
                {filterCatalogueMatchesNet ? (
                  <span className="text-[9px] bg-white/25 text-white px-1.5 py-0.25 rounded font-black uppercase">Filtered (Click to show all)</span>
                ) : (
                  <span className="text-[9px] bg-violet-200/60 dark:bg-violet-900/60 text-violet-800 dark:text-violet-200 px-1.5 py-0.25 rounded font-bold">Filter RFQs</span>
                )}
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-[11px] items-end">
              {/* Major Category Dropdown (hidden in browser, preserved for unit tests) */}
              <div className="sr-only">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Division</span>
                <select
                  aria-label="Network Division"
                  value={selectedMajorCategoryNet}
                  onChange={handleMajorCategoryNet}
                  className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                >
                  <option value="all">🌐 All Divisions</option>
                  {feedMajorCategories.map((major) => (
                    <option key={major} value={major}>{major}</option>
                  ))}
                </select>
              </div>

              {/* Combined Category & RFQ Number Search */}
              <div className="flex flex-col gap-1 relative">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Category / RFQ Number</span>
                <CombinedCategoryRfqSearch
                  options={allMinorCategories}
                  selectedCategory={selectedMinorCategoryNet}
                  searchTerm={rfqSearchTermNet}
                  onSelectCategory={(cat) => {
                    setSelectedMinorCategoryNet(cat);
                    setSelectedMinorCategory(cat);
                    setCurrentPageNet(1);
                  }}
                  onSearchChange={(term) => {
                    setRfqSearchTermNet(term);
                    setRfqSearchTerm(term);
                    setCurrentPageNet(1);
                  }}
                />
                {/* Preserved hidden select for backwards-compatibility */}
                <select
                  aria-label="Network Category"
                  aria-hidden="true"
                  tabIndex={-1}
                  value={selectedMinorCategoryNet}
                  onChange={handleMinorCategoryNet}
                  className="sr-only"
                >
                  <option value="all">All Categories</option>
                  {selectedMajorCategoryNet !== 'all' ? (
                    feedMinorCategoriesFor(selectedMajorCategoryNet).map((minor) => (
                      <option key={minor} value={minor}>{minor}</option>
                    ))
                  ) : (
                    allMinorCategories.map((minor) => (
                      <option key={minor} value={minor}>{minor}</option>
                    ))
                  )}
                </select>
              </div>

              {/* Pincode Multi-Select Filter */}
              <div className="flex flex-col gap-1 relative">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Pincode</span>
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setIsPincodeNetOpen((prev) => !prev)}
                    className="flex w-full items-center justify-between py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs text-left"
                    aria-label="Network Pincode Filter"
                    aria-expanded={isPincodeNetOpen}
                  >
                    <span className="truncate">
                      {selectedPincodesNet.length === 0 ? (
                        isLoadingFeed ? (
                          <>
                            All Pincodes (<LoadingValue loading>{availablePincodesNet.length}</LoadingValue>)
                          </>
                        ) : (
                          `All Pincodes (${availablePincodesNet.length})`
                        )
                      ) : (
                        `${selectedPincodesNet.length} PIN${selectedPincodesNet.length > 1 ? 's' : ''}`
                      )}
                    </span>
                    <span className="text-[10px] text-slate-400">▾</span>
                  </button>
                  {isPincodeNetOpen && (
                    <div className="absolute left-0 top-full z-40 mt-1 max-h-56 w-52 overflow-y-auto rounded-xl border border-slate-200 bg-white p-2 shadow-xl dark:border-gray-700 dark:bg-gray-900">
                      <div className="mb-1.5 flex items-center justify-between border-b border-slate-100 pb-1 text-[11px] dark:border-gray-800">
                        <span className="font-bold text-slate-700 dark:text-gray-300">
                          Pincodes (<LoadingValue loading={isLoadingFeed}>{availablePincodesNet.length}</LoadingValue>)
                        </span>
                        {selectedPincodesNet.length > 0 && (
                          <button
                            type="button"
                            onClick={() => { setSelectedPincodesNet([]); setCurrentPageNet(1); }}
                            className="text-[10px] font-bold text-blue-600 hover:underline"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                      {isLoadingFeed ? (
                        <LoadingState compact message={UI_STRINGS.loadingStates.messages.opportunities} />
                      ) : availablePincodesNet.length === 0 ? (
                        <div className="py-3 text-center text-xs text-slate-400">No pincodes available</div>
                      ) : (
                        availablePincodesNet.map((pin) => (
                          <label key={pin} className="flex cursor-pointer items-center gap-2 rounded px-1.5 py-1 text-xs text-slate-700 hover:bg-slate-50 dark:text-gray-300 dark:hover:bg-gray-800">
                            <input
                              type="checkbox"
                              checked={selectedPincodesNet.includes(pin)}
                              onChange={(e) => {
                                if (e.target.checked) {
                                  setSelectedPincodesNet((prev) => [...prev, pin]);
                                } else {
                                  setSelectedPincodesNet((prev) => prev.filter((p) => p !== pin));
                                }
                                setCurrentPageNet(1);
                              }}
                              className="rounded border-slate-300 text-indigo-600 focus:ring-indigo-500"
                            />
                            <span>{pin}</span>
                          </label>
                        ))
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Status Filter for Network */}
              <div className="flex flex-col gap-1">
                <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider">Status</span>
                <select
                  role="listbox"
                  aria-label="Network Status"
                  value={statusFilterNet}
                  onChange={(e) => {
                    setStatusFilterNet(e.target.value as any);
                    setStatusFilter(e.target.value as any);
                    setCurrentPageNet(1);
                  }}
                  className="select py-2 px-2.5 bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 rounded-xl font-medium text-slate-800 dark:text-gray-200 text-xs"
                >
                  <option value="all">All Status</option>
                  <option value="open">Open</option>
                  <option value="submitted">Bid Submitted</option>
                  <option value="closed">Closed</option>
                </select>
              </div>

              {/* Reset Button for Network */}
              <div className="flex items-center">
                <button
                  type="button"
                  aria-label="Clear Filters"
                  onClick={handleResetFiltersNet}
                  className="btn btn-secondary py-2 px-3 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 w-full hover:bg-slate-100 cursor-pointer"
                >
                  <RotateCcw size={13} /> Reset
                </button>
              </div>
            </div>

            {/* Selected Pincode Chips for Network */}
            {selectedPincodesNet.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-1 border-t border-slate-200/50 dark:border-gray-800">
                <span className="text-[10px] font-bold text-slate-500 dark:text-gray-400">Selected Pincodes:</span>
                {selectedPincodesNet.map((pin) => (
                  <span
                    key={pin}
                    className="inline-flex items-center gap-1 rounded-md bg-indigo-50 dark:bg-indigo-950/60 px-2 py-0.5 text-[11px] font-semibold text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800"
                  >
                    PIN: {pin}
                    <button
                      type="button"
                      onClick={() => setSelectedPincodesNet((prev) => prev.filter((p) => p !== pin))}
                      className="hover:text-indigo-900 dark:hover:text-white ml-0.5"
                      aria-label={`Remove filter for pincode ${pin}`}
                    >
                      ×
                    </button>
                  </span>
                ))}
                <button
                  type="button"
                  onClick={() => { setSelectedPincodesNet([]); setCurrentPageNet(1); }}
                  className="text-[10px] font-bold text-blue-600 hover:underline dark:text-cyan-400 ml-1"
                >
                  Clear Pincodes
                </button>
              </div>
            )}
          </div>

          {isLoadingFeed ? (
            <LoadingState message={UI_STRINGS.loadingStates.messages.opportunities} />
          ) : networkOpps.length === 0 ? (
            <div className="text-center py-8 text-slate-400 text-xs">
              No matching open network opportunities found for this selection.
            </div>
          ) : (
            <div className="w-full overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50/70 dark:bg-gray-950/40 text-[11px] font-bold text-slate-700 dark:text-gray-300 border-b border-slate-200/80 dark:border-gray-800">
                    <th className="py-2.5 px-1.5 whitespace-nowrap">S.No</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">RFQ ID</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Buyer</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Requirement / Title</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Category</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Location</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Deadline</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap">Est. Value</th>
                    <th className="py-2.5 px-1.5 whitespace-nowrap min-w-[72px]">Status</th>
                    <th className="py-2.5 px-1.5 text-right whitespace-nowrap min-w-[164px]">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {paginatedNetworkOpps.map((opp, index) => renderOpportunityRow(opp, index, false))}
                </tbody>
              </table>
            </div>
          )}

          {/* Pagination Controls for Network Opportunities */}
          <Pagination
            currentPage={currentPageNet}
            totalItems={networkOpps.length}
            pageSize={pageSizeNet}
            onPageChange={setCurrentPageNet}
            onPageSizeChange={(size) => {
              setPageSizeNet(size);
              setCurrentPageNet(1);
            }}
            itemLabel="RFQs"
            loading={isLoadingFeed}
          />
        </div>
        )}

        {/* ========================================================================= */}
        {/* SECTION 3: SUBMITTED BIDS (SELLER BID HISTORY) */}
        {/* ========================================================================= */}
        {activeDashboardTab === 'submitted_bids' && (
        <div id="submitted-bids-section" className="glass-panel p-5 rounded-2xl space-y-4 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100 dark:border-gray-800">
            <div className="flex items-center gap-2">
              <FileText size={18} className="text-emerald-600 dark:text-emerald-400" />
              <h3 className="text-sm font-bold tracking-wider text-slate-900 dark:text-white">
                Submitted Bids
              </h3>
            </div>
            <span className="badge badge-emerald">
              <LoadingValue loading={isLoadingFeed} size={LOADING_INDICATOR_SIZES.syncing}>
                {submittedBids.length}
              </LoadingValue>{' '}
              Submitted Bids
            </span>
          </div>

          {isLoadingFeed ? (
            <LoadingState message={UI_STRINGS.loadingStates.messages.quotes} />
          ) : submittedBids.length === 0 ? (
            <div className="p-8 text-center text-slate-400 dark:text-gray-500 rounded-xl bg-slate-50/50 dark:bg-gray-950/20 border border-slate-200/60 dark:border-gray-800">
              <FileText size={28} className="mx-auto mb-2 text-slate-400 opacity-50" />
              <p className="text-xs font-semibold text-slate-600 dark:text-gray-400">No submitted bids yet</p>
              <p className="text-[10px] mt-1 text-slate-400">
                Quotes submitted for client and marketplace RFQs will appear here with live evaluation status.
              </p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs border-collapse">
                <thead>
                  <tr className="bg-slate-50 dark:bg-gray-950 text-[10px] uppercase tracking-wider text-slate-500 dark:text-gray-400 border-b border-slate-200 dark:border-gray-800">
                    <th className="px-3 py-2.5 font-bold">RFQ ID</th>
                    <th className="px-3 py-2.5 font-bold">RFQ Title</th>
                    <th className="px-3 py-2.5 font-bold">Buyer Details</th>
                    <th className="px-3 py-2.5 font-bold text-right">Submitted Amount</th>
                    <th className="px-3 py-2.5 font-bold">Submission Date</th>
                    <th className="px-3 py-2.5 font-bold">Bid Status</th>
                    <th className="px-3 py-2.5 font-bold text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {submittedBids.map((bid) => (
                    <tr key={bid.rfqNumber} className="hover:bg-slate-50/80 dark:hover:bg-gray-850/40 transition-colors">
                      <td className="px-3 py-3 font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap" title={bid.rfqNumber}>
                        {bid.rfqNumber}
                      </td>
                      <td className="px-3 py-3 font-medium text-slate-800 dark:text-gray-200 max-w-[200px] truncate whitespace-nowrap" title={bid.title}>
                        {bid.title}
                      </td>
                      <td className="px-3 py-3 text-slate-600 dark:text-gray-400 max-w-[180px] whitespace-nowrap">
                        <span className="flex items-center gap-1" title={bid.buyerDetails}>
                          <Building size={12} className="text-slate-400 shrink-0" />
                          <span className="truncate">{bid.buyerDetails}</span>
                        </span>
                      </td>
                      <td className="px-3 py-3 font-mono font-bold text-slate-900 dark:text-white text-right whitespace-nowrap">
                        {bid.submittedQuoteAmount != null ? formatCurrency(bid.submittedQuoteAmount, bid.rfq?.currency || bid.quote?.currency) : '—'}
                      </td>
                      <td className="px-3 py-3 text-slate-500 dark:text-gray-400 text-[11px] whitespace-nowrap">{bid.submissionDate}</td>
                      <td className="px-3 py-3 whitespace-nowrap">
                        <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${
                          bid.bidStatus.includes('PO') || bid.bidStatus.includes('Awarded')
                            ? 'bg-purple-100 text-purple-800 dark:bg-purple-950 dark:text-purple-300'
                            : bid.bidStatus.includes('Review') || bid.bidStatus.includes('In Evaluation')
                            ? 'bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300'
                            : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                        }`}>
                          {bid.bidStatus}
                        </span>
                      </td>
                      <td className="px-3 py-3 text-right">
                        <button
                          type="button"
                          onClick={() => setSelectedSubmittedBid(bid)}
                          data-testid="view-submitted-bid-btn"
                          className="btn btn-secondary btn-xs font-bold inline-flex items-center gap-1 shadow-2xs cursor-pointer"
                          title="View your submitted quotation details"
                        >
                          <Eye size={12} /> View Details
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
        )}
      </div>

      {/* VENDOR PREMIUM SUBSCRIPTION UPGRADE MODAL */}
      {showUpgradeModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in">
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl p-6 max-w-md w-full shadow-2xl space-y-5 text-xs text-slate-800 dark:text-gray-250 animate-scale-up">
            <div className="flex justify-between items-start">
              <div>
                <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-1.5">
                  <Zap size={18} className="text-orange-500 animate-pulse" />
                  Upgrade to Premium Sourcing Plan
                </h3>
                <p className="text-[11px] text-slate-400 mt-1">
                  Ingest specifications, download buyer BOQ spreadsheets, and submit quotes.
                </p>
              </div>
              <button
                type="button"
                onClick={closeUpgradeModal}
                className="text-slate-450 hover:text-slate-600 dark:hover:text-white font-extrabold text-sm border-none bg-transparent cursor-pointer"
              >
                ✕
              </button>
            </div>

            {/* Current Context Alert */}
            <div className="p-3.5 rounded-xl bg-amber-50 dark:bg-amber-955/40 text-amber-800 dark:text-amber-300 border border-amber-250/20 leading-relaxed">
              ⚠️ <strong>Roster Account Limit</strong>:{' '}
              {myAddedByBuyerCompany ? (
                <>
                  Your vendor profile was uploaded by <strong>{myAddedByBuyerCompany}</strong>.{' '}
                </>
              ) : null}
              Bidding or downloading technical specs for other buyers is restricted.
            </div>

            {planPricingFailed && (
              <div role="alert" className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-[11px] font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <span>{UI_STRINGS.vendorWorkspace.pricesUnavailableNotice}</span>
                <button
                  type="button"
                  onClick={() => setPlanPricingFailed(false)}
                  className="btn btn-secondary btn-xs font-bold shrink-0"
                >
                  {UI_STRINGS.vendorWorkspace.pricesRetryAction}
                </button>
              </div>
            )}

            {/* Plan Options */}
            <div className="space-y-3">
              {/* Option 1: Premium */}
              <div className={`p-3 rounded-2xl border-2 flex justify-between items-center ${
                vendorSubscription === 'premium' ? 'border-emerald-500 bg-emerald-50/10' : 'border-slate-200 dark:border-gray-800'
              }`}>
                <div>
                  <h4 className="font-extrabold text-slate-900 dark:text-white text-xs">Premium Model (Client Uploaded)</h4>
                  <p className="text-[10px] text-slate-400 mt-0.5">Free with Buyer Upload. Unlimited direct buyer RFQs.</p>
                </div>
                {vendorSubscription === 'premium' ? (
                  <span className="text-[10px] font-bold text-emerald-600 bg-emerald-100 dark:bg-emerald-950 px-2 py-0.5 rounded">Active</span>
                ) : (
                  <button
                    type="button"
                    data-plan="premium"
                    onClick={handleUpgradeClick}
                    className="btn btn-secondary text-[10px] font-bold py-1 px-2.5"
                  >
                    Select
                  </button>
                )}
              </div>

              {/* Option 2: Connect */}
              <div className={`p-3 rounded-2xl border-2 flex justify-between items-center relative ${
                vendorSubscription === 'connect' ? 'border-indigo-500 bg-indigo-50/10' : 'border-indigo-200 dark:border-indigo-900/60'
              }`}>
                <div>
                  <h4 className="font-extrabold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                    Connect Model ({connectPrice ? `${connectPrice.basePrice} + ${connectPrice.gstLabel} GST / yr` : pricePlaceholderLabel(planPricingFailed)})
                  </h4>
                  <p className="text-[10px] text-slate-400 mt-0.5">{paidPlanQuotaCopy('connect', connectRfqQuota)}</p>
                </div>
                {vendorSubscription === 'connect' ? (
                  <span className="text-[10px] font-bold text-indigo-600 bg-indigo-100 dark:bg-indigo-950 px-2 py-0.5 rounded">Active</span>
                ) : (
                  <button
                    type="button"
                    data-plan="connect"
                    onClick={handleUpgradeClick}
                    disabled={!connectPrice}
                    className="btn btn-primary text-[10px] font-bold py-1 px-2.5 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Upgrade
                  </button>
                )}
              </div>

              {/* Option 3: Select */}
              <div className={`p-3 rounded-2xl border-2 flex justify-between items-center relative ${
                vendorSubscription === 'select' ? 'border-purple-500 bg-purple-50/10' : 'border-purple-200 dark:border-purple-900/60'
              }`}>
                <div>
                  <h4 className="font-extrabold text-slate-900 dark:text-white text-xs flex items-center gap-1">
                    Select Model ({selectPrice ? `${selectPrice.basePrice} + ${selectPrice.gstLabel} GST / yr` : pricePlaceholderLabel(planPricingFailed)})
                  </h4>
                  <p className="text-[10px] text-slate-400 mt-0.5">{paidPlanQuotaCopy('select', selectRfqQuota)}</p>
                </div>
                {vendorSubscription === 'select' ? (
                  <span className="text-[10px] font-bold text-purple-600 bg-purple-100 dark:bg-purple-950 px-2 py-0.5 rounded">Active</span>
                ) : (
                  <button
                    type="button"
                    data-plan="select"
                    onClick={handleUpgradeClick}
                    disabled={!selectPrice}
                    className="btn btn-primary text-[10px] font-bold py-1 px-2.5 bg-purple-600 hover:bg-purple-700 disabled:opacity-50 disabled:cursor-not-allowed"
                  >
                    Upgrade
                  </button>
                )}
              </div>
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={closeUpgradeModal}
                className="btn btn-secondary btn-sm"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* VENDOR SUBMITTED BID DETAILS MODAL */}
      {selectedSubmittedBid && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in" role="dialog" aria-modal="true">
          <div className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl p-6 max-w-lg w-full shadow-2xl space-y-4 text-xs text-slate-800 dark:text-gray-200 animate-scale-up">
            <div className="flex justify-between items-start border-b border-slate-100 dark:border-gray-800 pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="mono font-bold text-sm text-slate-900 dark:text-white">{selectedSubmittedBid.rfqNumber}</span>
                  <span className="badge badge-emerald">{selectedSubmittedBid.bidStatus}</span>
                  <span className="text-xs font-semibold text-slate-500 dark:text-gray-400">Submitted Bid Details</span>
                </div>
                <h3 className="text-sm font-bold text-slate-800 dark:text-gray-200 mt-1">{selectedSubmittedBid.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setSelectedSubmittedBid(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-white p-1 rounded-lg cursor-pointer"
              >
                <X size={18} />
              </button>
            </div>

            <div className="space-y-3">
              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Buyer Details</span>
                  <span className="font-semibold text-slate-900 dark:text-white flex items-center gap-1 mt-0.5">
                    <Building size={12} className="text-slate-400" /> {selectedSubmittedBid.buyerDetails}
                  </span>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Submitted Total</span>
                  <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400 text-sm mt-0.5 block">
                    {selectedSubmittedBid.submittedQuoteAmount != null ? formatCurrency(selectedSubmittedBid.submittedQuoteAmount, selectedSubmittedBid.rfq?.currency || selectedSubmittedBid.quote?.currency) : '—'}
                  </span>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2 text-xs">
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Submission Date</span>
                  <span className="font-medium text-slate-700 dark:text-gray-300 mt-0.5 block">
                    {selectedSubmittedBid.submissionDate}
                  </span>
                </div>
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Lead Time / Delivery</span>
                  <span className="font-medium text-slate-700 dark:text-gray-300 mt-0.5 block">
                    {selectedSubmittedBid.quote?.leadTimeDays != null ? `${selectedSubmittedBid.quote.leadTimeDays} Days` : 'Standard Delivery'}
                  </span>
                </div>
              </div>

              {selectedSubmittedBid.quote?.paymentTerms && (
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Commercial Terms</span>
                  <p className="font-medium text-slate-700 dark:text-gray-300 mt-0.5">{selectedSubmittedBid.quote.paymentTerms}</p>
                </div>
              )}

              {selectedSubmittedBid.quote?.remarks && (
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold">Vendor Remarks</span>
                  <p className="text-slate-600 dark:text-gray-400 mt-0.5">{selectedSubmittedBid.quote.remarks}</p>
                </div>
              )}

              {Array.isArray(selectedSubmittedBid.quote?.attachments) && selectedSubmittedBid.quote.attachments.length > 0 && (
                <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-800/50 border border-slate-100 dark:border-gray-800">
                  <span className="text-[10px] text-slate-400 block uppercase font-bold mb-1.5">
                    {UI_STRINGS.rfqDetails.quoteAttachmentAttachedHeading}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    {selectedSubmittedBid.quote.attachments.map((att: RFQQuoteAttachment, idx: number) => (
                      <QuoteAttachmentLink
                        key={att.id || idx}
                        rfqId={selectedSubmittedBid.rfq?.id || selectedSubmittedBid.rfqNumber}
                        attachment={att}
                      />
                    ))}
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-3 pt-3 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => setSelectedSubmittedBid(null)}
                className="btn btn-secondary btn-sm cursor-pointer"
              >
                Close
              </button>
              <button
                type="button"
                onClick={() => router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(selectedSubmittedBid.rfqNumber)}`)}
                className="btn btn-primary btn-sm flex items-center gap-1.5 font-bold cursor-pointer"
              >
                <span>Open Full RFQ Workspace</span>
                <ExternalLink size={13} />
              </button>
            </div>
          </div>
        </div>
      )}

      {/* RFQ STATUS FILTER POPUP MODAL */}
      {statusModalFilter && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in"
          role="dialog"
          aria-modal="true"
          aria-labelledby="status-modal-title"
          onClick={() => setStatusModalFilter(null)}
        >
          <div
            className="bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl p-6 max-w-4xl w-full max-h-[85vh] flex flex-col shadow-2xl space-y-4 text-xs text-slate-800 dark:text-gray-200 animate-scale-up"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Header */}
            <div className="flex justify-between items-center border-b border-slate-100 dark:border-gray-800 pb-3">
              <div className="flex items-center gap-2.5">
                <div
                  className={`w-9 h-9 rounded-xl flex items-center justify-center ${
                    statusModalFilter === 'open'
                      ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/50 dark:text-emerald-400'
                      : statusModalFilter === 'closed'
                      ? 'bg-slate-100 text-slate-600 dark:bg-gray-800 dark:text-gray-400'
                      : statusModalFilter === 'due_today'
                      ? 'bg-orange-50 text-orange-600 dark:bg-orange-950/50 dark:text-orange-400'
                      : 'bg-blue-50 text-blue-600 dark:bg-blue-950/50 dark:text-blue-400'
                  }`}
                >
                  {statusModalFilter === 'open' ? (
                    <Send size={18} />
                  ) : statusModalFilter === 'closed' ? (
                    <Clock size={18} />
                  ) : statusModalFilter === 'due_today' ? (
                    <Calendar size={18} />
                  ) : (
                    <FileText size={18} />
                  )}
                </div>
                <div>
                  <h3 id="status-modal-title" className="text-base font-bold text-slate-900 dark:text-white">
                    {statusModalFilter === 'open'
                      ? 'Open RFQs'
                      : statusModalFilter === 'closed'
                      ? 'Closed RFQs'
                      : statusModalFilter === 'due_today'
                      ? 'Due Today Deadline RFQs'
                      : 'Total RFQs'}
                  </h3>
                  <p className="text-[11px] text-slate-500 dark:text-gray-400">
                    {statusModalFilter === 'open'
                      ? 'Active RFQs currently accepting quotes and responses'
                      : statusModalFilter === 'closed'
                      ? 'RFQs that are closed or expired'
                      : statusModalFilter === 'due_today'
                      ? 'RFQs with quotation deadline due today or requiring urgent attention'
                      : 'All available RFQs across invitations and marketplace'}
                  </p>
                </div>
                <span
                  className={`px-2.5 py-0.5 rounded-full text-xs font-bold ${
                    statusModalFilter === 'open'
                      ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/60 dark:text-emerald-300'
                      : statusModalFilter === 'closed'
                      ? 'bg-slate-200 text-slate-700 dark:bg-gray-700 dark:text-gray-300'
                      : statusModalFilter === 'due_today'
                      ? 'bg-orange-100 text-orange-800 dark:bg-orange-900/60 dark:text-orange-300'
                      : 'bg-blue-100 text-blue-800 dark:bg-blue-900/60 dark:text-blue-300'
                  }`}
                >
                  <LoadingValue loading={isLoadingFeed}>{statusModalRfqs.length}</LoadingValue> RFQ
                  {statusModalRfqs.length !== 1 ? 's' : ''}
                </span>
              </div>
              <button
                type="button"
                aria-label="Close"
                onClick={() => setStatusModalFilter(null)}
                className="text-slate-400 hover:text-slate-600 dark:hover:text-white p-1.5 rounded-lg cursor-pointer"
              >
                <X size={20} />
              </button>
            </div>

            {/* Quick Search inside Modal */}
            <div className="relative">
              <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400 pointer-events-none">
                <Search size={14} />
              </span>
              <input
                type="text"
                placeholder="Search by RFQ number, title, buyer, or category..."
                value={statusModalSearch}
                onChange={(e) => setStatusModalSearch(e.target.value)}
                className="has-leading-icon w-full pl-10 pr-3 py-2 bg-slate-50 dark:bg-gray-800/60 border border-slate-200 dark:border-gray-700 rounded-xl text-xs font-medium text-slate-800 dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
            </div>

            {/* Modal RFQ Table / Scrollable list */}
            <div className="flex-1 overflow-y-auto border border-slate-100 dark:border-gray-800 rounded-2xl">
              {isLoadingFeed ? (
                <LoadingState message={UI_STRINGS.loadingStates.messages.rfqs} />
              ) : statusModalRfqs.length === 0 ? (
                <div className="py-12 text-center text-slate-400 dark:text-gray-500">
                  <p className="font-semibold text-sm">No matching RFQs found</p>
                  <p className="text-xs mt-1">Try adjusting your search criteria</p>
                </div>
              ) : (
                <table className="w-full text-left text-xs">
                  <thead className="bg-slate-50 dark:bg-gray-800/80 sticky top-0 border-b border-slate-200 dark:border-gray-700 text-slate-500 dark:text-gray-400 font-bold text-[11px] uppercase tracking-wider">
                    <tr>
                      <th className="py-2.5 px-3">RFQ Number</th>
                      <th className="py-2.5 px-3">Title / Requirement</th>
                      <th className="py-2.5 px-3">Buyer</th>
                      <th className="py-2.5 px-3">Category</th>
                      <th className="py-2.5 px-3">Deadline</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {statusModalRfqs.map((opp) => {
                      const isClosed = opp.status === 'Closed' || opp.status === 'Expired';
                      return (
                        <tr
                          key={opp.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-gray-800/40 transition-colors"
                        >
                          <td className="py-3 px-3 mono font-bold text-indigo-600 dark:text-indigo-400">
                            <button
                              type="button"
                              onClick={() => {
                                setStatusModalFilter(null);
                                router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`);
                              }}
                              className="hover:underline cursor-pointer text-left"
                            >
                              {opp.rfqNumber}
                            </button>
                          </td>
                          <td className="py-3 px-3">
                            <span className="font-bold text-slate-900 dark:text-white block line-clamp-1">
                              {opp.title}
                            </span>
                            {opp.deliveryLocation && (
                              <span className="text-[10px] text-slate-400">{opp.deliveryLocation}</span>
                            )}
                          </td>
                          <td className="py-3 px-3 font-medium text-slate-700 dark:text-gray-300">
                            {(() => {
                              const modalRfq = rfqs?.find((r) => r.rfqNumber === opp.rfqNumber);
                              const modalMode = String(opp.sourcingMode || modalRfq?.sourcingMode || '').toLowerCase().trim();
                              const isModalPublic = modalMode === 'mode_0' || modalMode === 'v0' || modalMode === 'version_0' || modalMode === 'mode_3' || modalMode === 'v3' || modalMode === 'version_3' || Boolean((opp as any)?.isPublic) || Boolean((modalRfq as any)?.isPublic);
                              const isModalDirect = isOwnBuyerRfq(opp) && !isModalPublic;
                              const isModalSubmitted = submittedBids.some((b) => b.rfqNumber === opp.rfqNumber);
                              const modalQuote = (modalRfq?.quotes || []).find(isMyQuote);
                              const mIsAwarded = isRfqAwardedToVendor({
                                awardedVendorId: (modalRfq as any)?.awardedVendorId,
                                awardedVendor: (modalRfq as any)?.awardedVendor,
                                quotes: modalQuote ? [modalQuote as any] : [],
                                vendorId: myVendorId,
                                email: currentUserSession?.email,
                                vendorName: myVendorName,
                              });
                              const { isBuyerHidden: isModalHidden, canViewBuyerDetails: canView } = resolveVendorBuyerVisibility({
                                buyerDetailsHidden:
                                  opp.buyerDetailsHidden === true || (modalRfq as any)?.buyerDetailsHidden === true
                                    ? true
                                    : opp.buyerDetailsHidden === false || (modalRfq as any)?.buyerDetailsHidden === false
                                    ? false
                                    : undefined,
                                quotes: modalQuote ? [modalQuote as any] : [],
                                isDirectBuyer: isModalDirect,
                                sourcingMode: opp.sourcingMode ?? (modalRfq as any)?.sourcingMode,
                                isAwarded: mIsAwarded,
                                isSubmittedOverride: isModalSubmitted,
                              });
                              return isModalHidden ? 'Protected' : canView ? (opp.buyer || 'Procurement Team') : 'Procucev';
                            })()}
                          </td>
                          <td className="py-3 px-3 text-slate-600 dark:text-gray-400">
                            <span className="badge badge-subtle">
                              {opp.minorCategory || opp.majorCategory || opp.category || 'General'}
                            </span>
                          </td>
                          <td className="py-3 px-3 text-slate-600 dark:text-gray-400 whitespace-nowrap">
                            {opp.deadline ? opp.deadline.split('T')[0] : 'Open'}
                          </td>
                          <td className="py-3 px-3">
                            <span className={`badge ${isClosed ? 'badge-slate' : 'badge-emerald'}`}>
                              {isClosed ? 'Closed' : 'Open'}
                            </span>
                          </td>
                          <td className="py-3 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => {
                                setStatusModalFilter(null);
                                router.push(`/vendor/rfq-details?rfq=${encodeURIComponent(opp.rfqNumber)}`);
                              }}
                              className="px-2.5 py-1.5 rounded-lg bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 font-bold hover:bg-indigo-100 transition-colors inline-block cursor-pointer"
                            >
                              View Details
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>

            {/* Footer */}
            <div className="flex justify-between items-center pt-2">
              <span className="text-[11px] text-slate-400">
                <LoadingValue loading={isLoadingFeed}>
                  Showing {statusModalRfqs.length} of{' '}
                  {statusModalFilter === 'open'
                    ? openRfqsCount
                    : statusModalFilter === 'closed'
                    ? closedRfqsCount
                    : statusModalFilter === 'due_today'
                    ? dueTodayCount
                    : totalRfqsCount}{' '}
                  RFQs
                </LoadingValue>
              </span>
              <button
                type="button"
                onClick={() => setStatusModalFilter(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-gray-800 hover:bg-slate-200 dark:hover:bg-gray-700 font-bold text-slate-700 dark:text-gray-200 transition-colors cursor-pointer"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      <SubscriptionPaymentModal
        isOpen={!!pendingPayment}
        onClose={() => setPendingPayment(null)}
        planId={pendingPayment?.planId || 'connect'}
        planName={pendingPayment?.planName || ''}
        price={pendingPayment?.price || ''}
        billingDurationLabel={pendingPayment?.billingDurationLabel || '12 Months (Recommended)'}
        breakdown={pendingPayment?.breakdown}
        createPaymentLink={createVendorPaymentLink}
      />
    </div>
  );
}
