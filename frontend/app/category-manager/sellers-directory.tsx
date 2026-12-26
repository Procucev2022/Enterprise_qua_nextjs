'use client';

import React, { useState, useMemo, useEffect, useRef, useCallback } from 'react';
import {
  Truck,
  Search,
  Filter,
  Layers,
  FileCheck,
  CreditCard,
  MessageSquare,
  Receipt,
  History,
  ChevronRight,
  ChevronLeft,
  X,
  Phone,
  Mail,
  MapPin,
  ExternalLink,
  ShieldCheck,
  CheckCircle2,
  Clock,
  Sparkles,
  AlertCircle,
  TrendingUp,
  Star,
  Award,
  Zap,
  Building2,
  Loader2,
  Settings,
  GripVertical,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  RotateCcw,
} from 'lucide-react';
import { useApp } from '@/lib/store';
import type {
  RFQItem,
  RFQVendorCandidate,
  VendorEntry,
  SellerDirectoryColumnKey,
  SellerDirectoryColumnConfig,
  ActionCenterSummaryPopupColumn,
} from '@/lib/types';
import {
  formatCurrency,
  formatIndianDateTime,
  SELLER_DIRECTORY_COLUMN_PREF_KEY,
  DEFAULT_SELLER_DIRECTORY_COLUMNS,
  getVendorCreditBalance,
  normalizeVendorRating,
  LOADING_INDICATOR_SIZES,
  VENDOR_DIRECTORY_SEARCH_DEBOUNCE_MS,
} from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { usablePan } from '@/lib/validationSchemas';
import { fetchAllVendors } from '@/lib/rfqClient';
import { fetchSellerDirectoryKPIStats, fetchSubscriptionVendorsPage } from '@/lib/accountDocumentsClient';
import { getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import { withVendorFetchSignal } from '@/lib/vendorFetchSignal';
import { LoadingTableRow, LoadingValue } from '@/app/components/LoadingIndicators';
import SupplierDossierDrawer from './components/SupplierDossierDrawer';
import ActionCenterSummaryPopupModal from './components/ActionCenterSummaryPopupModal';

interface SellersDirectoryProps {
  onSelectRFQ?: (rfq: RFQItem) => void;
  initialSellerId?: string;
}

/**
 * Returns authentic last login timestamp for a seller if available.
 * If no genuine authentication timestamp exists, returns '' so the UI renders 'Never'.
 */
function getSellerActualLastLogin(
  seller: {
    id?: string;
    email?: string;
    name?: string;
    lastLogin?: string;
    last_login_at?: string;
    lastLoginDate?: string;
    loginDateTime?: string;
    createdAt?: string;
    created_at?: string;
  },
  _rfqs?: RFQItem[],
  _auditLogs?: unknown[]
): string {
  const rawLogin =
    seller.lastLogin ||
    seller.last_login_at ||
    seller.lastLoginDate ||
    (seller as any).loginDateTime;

  if (rawLogin && typeof rawLogin === 'string' && rawLogin.trim()) {
    try {
      const parsed = new Date(rawLogin);
      if (!isNaN(parsed.getTime())) return parsed.toISOString();
    } catch {
      // Ignore invalid date strings
    }
  }

  return '';
}

// Shown wherever a value is missing from the record. Never a substitute value.
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;

const LOADING = UI_STRINGS.loadingStates;
// Spinner sizes matched to the text each one stands in for: the text-lg KPI figures and the
// 10-11px card subtexts.
const KPI_SPINNER_SIZE = LOADING_INDICATOR_SIZES.compact;
const SUBTEXT_SPINNER_SIZE = LOADING_INDICATOR_SIZES.syncing;

// The Source label for a supplier. A record with no recorded source shows a dash rather than a guessed origin.
function sourceLabelFor(source: unknown): string {
  if (source === 'procucev_network') return UI_STRINGS.sellerDirectory.procucevNetwork;
  return typeof source === 'string' && source.trim() !== '' ? UI_STRINGS.sellerDirectory.buyerUploaded : EMPTY_VALUE;
}

// A 360° score as "n/100", or a dash when the record holds no numeric score.
function formatScore360(value: unknown): string {
  const numeric = toNumberOrNull(value);
  return numeric === null ? EMPTY_VALUE : `${numeric}/100`;
}

// Shows a rating to one decimal place, or a dash when the record has no numeric rating.
function formatRating(value: unknown): string {
  const normalized = normalizeVendorRating(value);
  return normalized === null ? EMPTY_VALUE : String(normalized);
}

// The finite number held by a record field, or null when the record does not hold one. Never a default.
function toNumberOrNull(value: unknown): number | null {
  const numeric = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(numeric) ? numeric : null;
}

export default function SellersDirectory({ onSelectRFQ, initialSellerId }: SellersDirectoryProps) {
  const {
    buyerVendors = [],
    rfqs = [],
    auditLogs = [],
    categoryTaxonomy = [],
    isLoadingVendors,
    isLoadingRFQs,
    isLoadingCategoryTaxonomy,
  } = useApp();
  const strings = UI_STRINGS.sellerDirectory;

  // Remote vendors from backend + local buyer vendors
  const [remoteVendors, setRemoteVendors] = useState<RFQVendorCandidate[]>([]);
  const [loadingVendors, setLoadingVendors] = useState<boolean>(true);
  // Why the latest vendor request failed, or null. The rows on screen are then from an earlier
  // load, so the page says so rather than presenting them as the result of the current search.
  const [vendorLoadError, setVendorLoadError] = useState<string | null>(null);
  // Bumped by the Retry action to send the current vendor request again.
  const [vendorReloadKey, setVendorReloadKey] = useState(0);

  // Search & Filters (Single unified search field for company, contact, email, category, city)
  const [searchTerm, setSearchTerm] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [selectedSource, setSelectedSource] = useState<string>('all');
  const [selectedAccountFilter, setSelectedAccountFilter] = useState<'all' | 'with_login' | 'catalog_only'>('all');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [selectedRating, setSelectedRating] = useState<string>('all');
  const [selectedSubscription, setSelectedSubscription] = useState<boolean>(false);

  // Sorting state
  const [sortColumn, setSortColumn] = useState<SellerDirectoryColumnKey | null>(null);
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('asc');

  // Column Customization state
  const [columns, setColumns] = useState<SellerDirectoryColumnConfig[]>(DEFAULT_SELLER_DIRECTORY_COLUMNS);
  const [showColumnSettings, setShowColumnSettings] = useState<boolean>(false);
  const [draggedColIndex, setDraggedColIndex] = useState<number | null>(null);

  // Pagination state
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [pageSize, setPageSize] = useState<number>(10);

  // Active Dossier Seller
  const [activeSeller, setActiveSeller] = useState<any | null>(null);

  // Load column preferences from backend user preferences API
  useEffect(() => {
    let cancelled = false;
    void getUserPreference<SellerDirectoryColumnConfig[]>(SELLER_DIRECTORY_COLUMN_PREF_KEY).then((saved) => {
      if (cancelled || !Array.isArray(saved) || saved.length === 0) return;
      const validKeys = new Set(DEFAULT_SELLER_DIRECTORY_COLUMNS.map((c) => c.key));
      const validated = saved.filter((c) => validKeys.has(c.key));
      const presentKeys = new Set(validated.map((c) => c.key));
      DEFAULT_SELLER_DIRECTORY_COLUMNS.forEach((defCol) => {
        if (!presentKeys.has(defCol.key)) {
          validated.push(defCol);
        }
      });
      setColumns(validated);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const saveColumns = useCallback((newCols: SellerDirectoryColumnConfig[]) => {
    setColumns(newCols);
    void saveUserPreference(SELLER_DIRECTORY_COLUMN_PREF_KEY, newCols);
  }, []);

  const handleToggleColumn = useCallback(
    (key: SellerDirectoryColumnKey) => {
      const newCols = columns.map((col) => {
        if (col.key === key) {
          if (col.required) return col;
          return { ...col, visible: !col.visible };
        }
        return col;
      });
      saveColumns(newCols);
    },
    [columns, saveColumns]
  );

  const handleDragStart = (e: React.DragEvent, index: number) => {
    setDraggedColIndex(index);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent, index: number) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };

  const handleDrop = (e: React.DragEvent, dropIndex: number) => {
    e.preventDefault();
    if (draggedColIndex === null || draggedColIndex === dropIndex) return;
    const reordered = [...columns];
    const [moved] = reordered.splice(draggedColIndex, 1);
    reordered.splice(dropIndex, 0, moved);
    setDraggedColIndex(null);
    saveColumns(reordered);
  };

  const handleResetColumns = () => {
    saveColumns(DEFAULT_SELLER_DIRECTORY_COLUMNS);
  };

  // Reset to first page when search or filters change
  useEffect(() => {
    setCurrentPage(1);
  }, [searchTerm, selectedSource, selectedAccountFilter, selectedCategory, selectedRating, selectedSubscription]);

  // Escape key support to close column settings modal
  useEffect(() => {
    if (!showColumnSettings) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setShowColumnSettings(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [showColumnSettings]);

  // Debounce search input for backend querying. Each search scans the vendor table in D1, so a
  // superseded keystroke is not cheap (see VENDOR_DIRECTORY_SEARCH_DEBOUNCE_MS).
  useEffect(() => {
    const handler = setTimeout(() => {
      setDebouncedSearch(searchTerm);
    }, VENDOR_DIRECTORY_SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(handler);
  }, [searchTerm]);

  // Load vendors from API dynamically (supports deep DB search across 600k+ vendors)
  const fetchSeqRef = useRef(0);
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const query = debouncedSearch.trim();
    const seq = ++fetchSeqRef.current;
    setLoadingVendors(true);
    setVendorLoadError(null);

    async function load() {
      try {
        const res = await withVendorFetchSignal(controller.signal, () =>
          fetchAllVendors({
            pageSize: 150,
            search: query || undefined,
            category: selectedCategory !== 'all' ? selectedCategory : undefined,
            subscription: selectedSubscription ? true : undefined,
            ...(selectedAccountFilter !== 'all' ? { accountFilter: selectedAccountFilter } : {}),
          })
        );
        const isLatest = active && seq === fetchSeqRef.current;
        if (isLatest && res.success && (res.candidates || (res as any).data)) {
          setRemoteVendors(res.candidates || (res as any).data);
        } else if (isLatest && !res.success && res.reason !== 'ABORTED' && res.reason !== 'UNAUTHORIZED') {
          // A superseded request is aborted, and a 401 has already ended the session.
          setVendorLoadError(res.error || strings.vendorLoadFailedFallback);
        }
      } catch {
        // Keep current vendors on network error, and say they were not refreshed.
        if (active && seq === fetchSeqRef.current) {
          setVendorLoadError(strings.vendorLoadFailedFallback);
        }
      } finally {
        if (active && seq === fetchSeqRef.current) {
          setLoadingVendors(false);
        }
      }
    }
    load();
    return () => {
      active = false;
      controller.abort();
    };
  }, [debouncedSearch, selectedCategory, selectedSubscription, selectedAccountFilter, vendorReloadKey, strings.vendorLoadFailedFallback]);

  // Merge remote vendors and buyer-uploaded vendors into unified seller entities
  const allSellers = useMemo(() => {
    const map = new Map<string, any>();

    // Add remote network vendors
    remoteVendors.forEach((v) => {
      const id = String(v.id || v.email);
      const deliveryLocation =
        (typeof (v as any).deliveryLocation === 'string' && (v as any).deliveryLocation.trim()) ||
        (Array.isArray((v as any).deliveryLocation) && (v as any).deliveryLocation.length > 0 && (v as any).deliveryLocation.join(', ')) ||
        (Array.isArray((v as any).serviceLocations) && (v as any).serviceLocations.length > 0 && (v as any).serviceLocations.join(', ')) ||
        (Array.isArray((v as any).preferredLocations) && (v as any).preferredLocations.length > 0 && (v as any).preferredLocations.join(', ')) ||
        (v as any).location ||
        (v as any).city ||
        '';
      const lastLogin = getSellerActualLastLogin(v, rfqs, auditLogs);
      map.set(id, {
        id,
        name: v.name || '',
        contactPerson: (v as any).contactPerson || '',
        email: v.email || '',
        phone: (v as any).phone || '',
        location: (v as any).location || (v as any).city || '',
        pincode: (v as any).pincode ? String((v as any).pincode).trim() : '',
        deliveryLocation: typeof deliveryLocation === 'string' ? deliveryLocation : '',
        lastLogin,
        source: (v as any).source || '',
        majorCategory: (v as any).majorCategory || (v as any).category || '',
        category: (v as any).majorCategory || (v as any).category || '',
        minorCategories: Array.isArray((v as any).minorCategories) ? (v as any).minorCategories : [],
        score: typeof (v as any).matchScore === 'number' ? (v as any).matchScore : null,
        score360: typeof (v as any).matchScore === 'number' ? (v as any).matchScore : null,
        rating: normalizeVendorRating((v as any).rating, (v as any).score),
        status: (v as any).status || '',
        subscriptionPlan: (v as any).subscriptionPlan || '',
        // Plan balance for Connect/Select subscribers, free-tier balance otherwise.
        freeQuotationCredits: getVendorCreditBalance(v as any),
        rfqDownloadsUsed: toNumberOrNull((v as any).rfqDownloadsUsed),
        gstNumber: (v as any).gstNumber || (v as any).gstin || (v as any).gst || '',
        gstin: (v as any).gstin || (v as any).gst || (v as any).gstNumber || '',
        panNumber: usablePan((v as any).panNumber || (v as any).pan) || '',
        isNetwork: true,
        createdAt: (v as any).createdAt || (v as any).created_at || '',
      });
    });

    // Add local buyer-uploaded vendors
    buyerVendors.forEach((bv, buyerIndex) => {
      const id = String(bv.id || bv.email || `buyer-${buyerIndex}`);
      if (!map.has(id)) {
        const deliveryLocation =
          (typeof (bv as any).deliveryLocation === 'string' && (bv as any).deliveryLocation.trim()) ||
          (Array.isArray((bv as any).deliveryLocation) && (bv as any).deliveryLocation.length > 0 && (bv as any).deliveryLocation.join(', ')) ||
          (Array.isArray((bv as any).serviceLocations) && (bv as any).serviceLocations.length > 0 && (bv as any).serviceLocations.join(', ')) ||
          (Array.isArray((bv as any).preferredLocations) && (bv as any).preferredLocations.length > 0 && (bv as any).preferredLocations.join(', ')) ||
          bv.location ||
          '';
        const lastLogin = getSellerActualLastLogin(bv, rfqs, auditLogs);
        map.set(id, {
          id,
          name: bv.name || '',
          contactPerson: bv.contactPerson || '',
          email: bv.email || '',
          phone: bv.phone || '',
          location: bv.location || '',
          pincode: bv.pincode ? String(bv.pincode).trim() : '',
          deliveryLocation: typeof deliveryLocation === 'string' ? deliveryLocation : '',
          lastLogin,
          source: 'buyer_uploaded',
          majorCategory: bv.majorCategory || '',
          category: bv.majorCategory || '',
          minorCategories: Array.isArray(bv.minorCategories) ? bv.minorCategories : [],
          score: toNumberOrNull((bv as any).qualityScore ?? bv.score),
          score360: toNumberOrNull((bv as any).qualityScore ?? bv.score),
          rating: normalizeVendorRating(bv.rating, (bv as any).qualityScore ?? bv.score),
          status: (bv as any).status || '',
          subscriptionPlan: (bv as any).subscriptionPlan || '',
          freeQuotationCredits: getVendorCreditBalance(bv as any),
          rfqDownloadsUsed: toNumberOrNull((bv as any).rfqDownloadsUsed),
          gstNumber: (bv as any).gstNumber || (bv as any).gstin || (bv as any).gst || '',
          gstin: (bv as any).gstin || (bv as any).gst || (bv as any).gstNumber || '',
          panNumber: usablePan((bv as any).panNumber || (bv as any).pan) || '',
          isNetwork: false,
          createdAt: (bv as any).createdAt || (bv as any).created_at || '',
        });
      }
    });

    return Array.from(map.values());
  }, [remoteVendors, buyerVendors, rfqs, auditLogs]);

  useEffect(() => {
    if (initialSellerId && allSellers.length > 0) {
      const match = allSellers.find((s: any) => s.id === initialSellerId);
      if (match) {
        setActiveSeller(match);
      }
    }
  }, [initialSellerId, allSellers]);

  // Helper to determine whether a vendor is on a paid/active subscription tier
  const isSubscriptionVendor = useCallback((v: any): boolean => {
    if (!v) return false;
    const plan = String(v.subscriptionPlan || v.subscribedPlan || v.plan || '').toLowerCase().trim();
    const isSub = v.isSubscribed === true || v.isSubscribed === 'true' || v.isSubscribed === 1;
    return Boolean((plan && !['none', 'free', 'free_tier', 'free_trial', 'premium'].includes(plan)) || isSub);
  }, []);

  // Live Database KPI counts (Removes 500-cap)
  const [dbKPIStats, setDbKPIStats] = useState<{
    totalSuppliers: number;
    subscriptionVendors?: number;
    subscriptionVendorsCount?: number;
    networkSuppliers: number;
    buyerUploaded: number;
    verifiedActive: number;
    vendorLoginsCount?: number;
    catalogOnlySuppliersCount?: number;
  } | null>(null);
  // Set when the directory stats request ends without usable stats. The stats are requested on
  // mount, so until they arrive or this is set the supplier counts show as loading.
  const [kpiStatsUnavailable, setKpiStatsUnavailable] = useState(false);

  useEffect(() => {
    let active = true;
    fetchSellerDirectoryKPIStats().then((res) => {
      if (
        active &&
        res &&
        res.success &&
        typeof res.totalSuppliers === 'number' &&
        !isNaN(res.totalSuppliers)
      ) {
        setDbKPIStats({
          totalSuppliers: res.totalSuppliers,
          subscriptionVendors: typeof res.subscriptionVendors === 'number' ? res.subscriptionVendors : (typeof res.subscriptionVendorsCount === 'number' ? res.subscriptionVendorsCount : 0),
          subscriptionVendorsCount: typeof res.subscriptionVendorsCount === 'number' ? res.subscriptionVendorsCount : (typeof res.subscriptionVendors === 'number' ? res.subscriptionVendors : 0),
          networkSuppliers: typeof res.networkSuppliers === 'number' ? res.networkSuppliers : 0,
          buyerUploaded: typeof res.buyerUploaded === 'number' ? res.buyerUploaded : 0,
          verifiedActive: typeof res.verifiedActive === 'number' ? res.verifiedActive : 0,
          vendorLoginsCount: typeof res.vendorLoginsCount === 'number' ? res.vendorLoginsCount : undefined,
          catalogOnlySuppliersCount: typeof res.catalogOnlySuppliersCount === 'number' ? res.catalogOnlySuppliersCount : undefined,
        });
        return;
      }
      if (active) setKpiStatsUnavailable(true);
    }).catch(() => {
      if (active) setKpiStatsUnavailable(true);
    });
    return () => {
      active = false;
    };
  }, []);

  const isLoadingKPIStats = !dbKPIStats && !kpiStatsUnavailable;

  // Network vendors come from this screen's own request and buyer-uploaded ones from the store, so
  // the merged list is still loading while either source has nothing loaded yet.
  const sellersLoading = (loadingVendors && remoteVendors.length === 0) || isLoadingVendors;
  // A request for the current search or filters is in flight, so an empty table is not yet a real
  // "no vendors found". Rows already on screen stay visible while it runs.
  const sellersTableLoading = loadingVendors || isLoadingVendors;
  // The supplier counts come from the directory stats, or from the loaded list when the stats are
  // unavailable, so they wait for the stats request and, without stats, for the list as well.
  const sellerCountsLoading = isLoadingKPIStats || (!dbKPIStats && sellersLoading);
  const categoriesLoading = isLoadingCategoryTaxonomy && categoryTaxonomy.length === 0;

  // KPI Metrics Calculation
  const totalSellersCount = dbKPIStats ? dbKPIStats.totalSuppliers : allSellers.length;
  const subscriptionVendorsCount = dbKPIStats && typeof dbKPIStats.subscriptionVendors === 'number'
    ? dbKPIStats.subscriptionVendors
    : allSellers.filter(isSubscriptionVendor).length;
  const networkSellersCount = dbKPIStats
    ? dbKPIStats.networkSuppliers
    : allSellers.filter((s) => s.source === 'procucev_network').length;
  const buyerUploadedCount = dbKPIStats
    ? dbKPIStats.buyerUploaded
    : allSellers.filter((s) => s.source === 'buyer_uploaded').length;
  const verifiedCount = dbKPIStats
    ? dbKPIStats.verifiedActive
    : allSellers.filter((s) => s.status.includes('ACTIVE') || s.status.includes('VERIFIED')).length;
  const vendorLoginsCount = dbKPIStats && typeof dbKPIStats.vendorLoginsCount === 'number'
    ? dbKPIStats.vendorLoginsCount
    : allSellers.filter((s) => Boolean(s.userId || s.hasLoginAccount)).length;
  const catalogOnlyCount = dbKPIStats && typeof dbKPIStats.catalogOnlySuppliersCount === 'number'
    ? dbKPIStats.catalogOnlySuppliersCount
    : Math.max(0, totalSellersCount - vendorLoginsCount);

  // Averages cover only sellers that have a recorded value. Null when none does.
  const avgScore = useMemo<number | null>(() => {
    const scored = allSellers.filter((s) => typeof s.score === 'number' && Number.isFinite(s.score));
    if (scored.length === 0) return null;
    const total = scored.reduce((acc, s) => acc + s.score, 0);
    return Math.round(total / scored.length);
  }, [allSellers]);

  const avgRating = useMemo<number | null>(() => {
    const rated = allSellers.filter((s) => typeof s.rating === 'number' && Number.isFinite(s.rating));
    if (rated.length === 0) return null;
    const total = rated.reduce((acc, s) => acc + s.rating, 0);
    return Math.round((total / rated.length) * 10) / 10;
  }, [allSellers]);

  // Unique categories for filter dropdown derived from taxonomy & catalogs rather than filtered list
  const categoryOptions = useMemo(() => {
    const set = new Set<string>();
    if (Array.isArray(categoryTaxonomy)) {
      categoryTaxonomy.forEach((c) => {
        if (c && c.majorCategory) set.add(c.majorCategory);
      });
    }
    buyerVendors.forEach((bv) => {
      if (bv && bv.majorCategory) set.add(bv.majorCategory);
    });
    remoteVendors.forEach((rv: any) => {
      const cat = rv?.majorCategory || rv?.category;
      if (cat) set.add(cat);
    });
    if (selectedCategory && selectedCategory !== 'all') {
      set.add(selectedCategory);
    }
    return Array.from(set).sort();
  }, [categoryTaxonomy, buyerVendors, remoteVendors, selectedCategory]);

  // Filtered Sellers
  const filteredSellers = useMemo(() => {
    return allSellers.filter((seller) => {
      const q = searchTerm.toLowerCase().trim();

      const matchesSearch =
        !q ||
        seller.name?.toLowerCase().includes(q) ||
        seller.contactPerson?.toLowerCase().includes(q) ||
        seller.email?.toLowerCase().includes(q) ||
        seller.location?.toLowerCase().includes(q) ||
        seller.deliveryLocation?.toLowerCase().includes(q) ||
        (q.length <= 3
          ? String(seller.majorCategory || '').toLowerCase().split(/[\s,–—\-_/\\()]+/).includes(q)
          : seller.majorCategory?.toLowerCase().includes(q));

      const matchesSource =
        selectedSource === 'all' ||
        (selectedSource === 'network' && seller.source === 'procucev_network') ||
        (selectedSource === 'buyer' && seller.source === 'buyer_uploaded');

      const matchesCategory =
        selectedCategory === 'all' ||
        String(seller.majorCategory || '').toLowerCase().trim() === selectedCategory.toLowerCase().trim();

      const matchesRating =
        selectedRating === 'all' ||
        (selectedRating === '4plus' && Number(seller.rating) >= 4) ||
        (selectedRating === '4.5plus' && Number(seller.rating) >= 4.5);

      const matchesSubscription = !selectedSubscription || isSubscriptionVendor(seller);

      return matchesSearch && matchesSource && matchesCategory && matchesRating && matchesSubscription;
    });
  }, [allSellers, searchTerm, selectedSource, selectedCategory, selectedRating, selectedSubscription, isSubscriptionVendor]);

  // Sorting Handler
  const handleSort = (columnKey: SellerDirectoryColumnKey) => {
    if (sortColumn === columnKey) {
      setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
    } else {
      setSortColumn(columnKey);
      setSortOrder('asc');
    }
  };

  // Sorted Sellers
  const sortedSellers = useMemo(() => {
    if (!sortColumn) return filteredSellers;

    return [...filteredSellers].sort((a, b) => {
      let valA: any = a[sortColumn];
      let valB: any = b[sortColumn];

      if (sortColumn === 'supplierName') {
        valA = a.name || '';
        valB = b.name || '';
      } else if (sortColumn === 'category') {
        valA = a.majorCategory || a.category || '';
        valB = b.majorCategory || b.category || '';
      } else if (sortColumn === 'credits') {
        valA = Number(a.freeQuotationCredits || 0);
        valB = Number(b.freeQuotationCredits || 0);
      } else if (sortColumn === 'rating') {
        valA = Number(a.rating || 0);
        valB = Number(b.rating || 0);
      } else if (sortColumn === 'score360') {
        valA = Number(a.score || 0);
        valB = Number(b.score || 0);
      } else if (sortColumn === 'lastLogin') {
        valA = a.lastLogin ? new Date(a.lastLogin).getTime() : 0;
        valB = b.lastLogin ? new Date(b.lastLogin).getTime() : 0;
      } else if (sortColumn === 'registrationDate') {
        valA = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        valB = b.createdAt ? new Date(b.createdAt).getTime() : 0;
      }

      if (typeof valA === 'number' && typeof valB === 'number') {
        return sortOrder === 'asc' ? valA - valB : valB - valA;
      }

      const strA = String(valA || '').toLowerCase();
      const strB = String(valB || '').toLowerCase();
      return sortOrder === 'asc' ? strA.localeCompare(strB) : strB.localeCompare(strA);
    });
  }, [filteredSellers, sortColumn, sortOrder]);

  // Paginated Sellers slice
  const totalItems = sortedSellers.length;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const effectivePage = Math.min(currentPage, totalPages);
  const startIndex = (effectivePage - 1) * pageSize;
  const paginatedSellers = useMemo(() => {
    return sortedSellers.slice(startIndex, startIndex + pageSize);
  }, [sortedSellers, startIndex, pageSize]);

    // Summary Card Modal State
  const [summaryModalState, setSummaryModalState] = useState<{
    isOpen: boolean;
    title: string;
    subtitle?: string;
    totalCount: number;
    columns: ActionCenterSummaryPopupColumn<Record<string, unknown>>[];
    records: Record<string, unknown>[];
  }>({
    isOpen: false,
    title: '',
    subtitle: '',
    totalCount: 0,
    columns: [],
    records: [],
  });

  const supplierPopupColumns = useMemo<ActionCenterSummaryPopupColumn<Record<string, unknown>>[]>(() => [
    {
      key: 'name',
      label: 'Vendor Name',
      render: (item) => (
        <span className="font-semibold text-slate-900 dark:text-white">
          {String(item.name || EMPTY_VALUE)}
        </span>
      ),
    },
    {
      key: 'contactPerson',
      label: 'Contact Person',
      render: (item) => <span>{String(item.contactPerson || EMPTY_VALUE)}</span>,
    },
    {
      key: 'email',
      label: 'Email / Phone',
      render: (item) => (
        <div className="flex flex-col">
          <span className="font-mono text-[11px] text-slate-700 dark:text-slate-300">{String(item.email || EMPTY_VALUE)}</span>
          {Boolean(item.phone) && <span className="text-[10px] text-slate-400">{String(item.phone)}</span>}
        </div>
      ),
    },
    {
      key: 'category',
      label: 'Division',
      render: (item) => (
        <span className="px-2 py-0.5 rounded text-[11px] font-semibold bg-emerald-50 text-emerald-700 dark:bg-emerald-950/60 dark:text-emerald-300">
          {String(item.majorCategory || item.category || EMPTY_VALUE)}
        </span>
      ),
    },
    {
      key: 'source',
      label: 'Source',
      render: (item) => (
        <span className="text-slate-600 dark:text-slate-400">
          {sourceLabelFor(item.source)}
        </span>
      ),
    },
    {
      key: 'score',
      label: 'Rating / Score',
      render: (item) => (
        <div className="flex items-center gap-1.5 font-semibold">
          <span>{toNumberOrNull(item.score) ?? EMPTY_VALUE}</span>
          <span className="text-amber-500 text-[11px]">★ {formatRating(item.rating)}</span>
        </div>
      ),
    },
    {
      key: 'credits',
      label: 'Free Credits',
      render: (item) => (
        <span className="font-bold text-slate-800 dark:text-slate-200">
          {toNumberOrNull(item.freeQuotationCredits) ?? EMPTY_VALUE}
        </span>
      ),
    },
  ], []);

  const opportunityPopupColumns = useMemo<ActionCenterSummaryPopupColumn<Record<string, unknown>>[]>(() => [
    {
      key: 'rfqNumber',
      label: 'RFQ Number',
      render: (item) => (
        <span className="font-mono font-bold text-emerald-600 dark:text-emerald-400">
          {String(item.rfqNumber || item.id || EMPTY_VALUE)}
        </span>
      ),
    },
    {
      key: 'title',
      label: 'Title',
      render: (item) => (
        <span className="font-semibold text-slate-900 dark:text-white max-w-xs truncate block" title={String(item.title || '')}>
          {String(item.title || EMPTY_VALUE)}
        </span>
      ),
    },
    {
      key: 'buyerAccountName',
      label: 'Buyer Organization',
      render: (item) => <span>{String(item.buyerAccountName || item.raisedByName || EMPTY_VALUE)}</span>,
    },
    {
      key: 'quotesCount',
      label: 'Bids Delivered',
      render: (item) => {
        const quotesArr = (item.quotes as unknown[]) || [];
        return (
          <span className="font-bold text-emerald-600 dark:text-emerald-400 px-2 py-0.5 rounded bg-emerald-50 dark:bg-emerald-950/60">
            {quotesArr.length} Delivered
          </span>
        );
      },
    },
    {
      key: 'createdAt',
      label: 'Created Date',
      render: (item) => <span>{item.createdAt ? formatIndianDateTime(String(item.createdAt)) : EMPTY_VALUE}</span>,
    },
  ], []);

  const handleSummaryCardClick = (type: 'total' | 'subscription' | 'network' | 'buyer' | 'score' | 'quotes') => {
    if (type === 'total') {
      setSelectedSource('all');
      setSelectedSubscription(false);
      setSummaryModalState({
        isOpen: true,
        title: strings.totalSuppliers,
        subtitle: formatString(strings.verifiedActiveSubtext, { count: String(verifiedCount) }),
        totalCount: allSellers.length,
        columns: supplierPopupColumns,
        records: allSellers as unknown as Record<string, unknown>[],
      });
    } else if (type === 'subscription') {
      const nextSubscriptionState = !selectedSubscription;
      setSelectedSubscription(nextSubscriptionState);
      const filtered = allSellers.filter(isSubscriptionVendor);
      const modalTitle = strings.subscriptionVendors;
      const modalSubtitle = formatString(strings.freeTierSubtext, {
        count: String(Math.max(0, totalSellersCount - subscriptionVendorsCount)),
      });
      setSummaryModalState({
        isOpen: true,
        title: modalTitle,
        subtitle: modalSubtitle,
        totalCount: subscriptionVendorsCount,
        columns: supplierPopupColumns,
        records: filtered as unknown as Record<string, unknown>[],
      });
      if (typeof fetchSubscriptionVendorsPage === 'function') {
        void Promise.resolve(fetchSubscriptionVendorsPage({ limit: 100, offset: 0 }))
          .then((res) => {
            if (res && res.success && Array.isArray(res.data)) {
              setSummaryModalState((prev) =>
                prev.isOpen && prev.title === modalTitle
                  ? {
                      ...prev,
                      totalCount: typeof res.totalCount === 'number' ? res.totalCount : res.data.length,
                      records: res.data,
                    }
                  : prev
              );
            }
          })
          .catch(() => {});
      }
    } else if (type === 'network') {
      setSelectedSource('network');
      const filtered = allSellers.filter((s) => s.source === 'procucev_network');
      setSummaryModalState({
        isOpen: true,
        title: strings.networkSuppliers,
        subtitle: strings.procucevMarketplace,
        totalCount: filtered.length,
        columns: supplierPopupColumns,
        records: filtered as unknown as Record<string, unknown>[],
      });
    } else if (type === 'buyer') {
      setSelectedSource('buyer');
      const filtered = allSellers.filter((s) => s.source === 'buyer_uploaded');
      setSummaryModalState({
        isOpen: true,
        title: strings.buyerUploadedCard,
        subtitle: strings.privateEnterpriseRoster,
        totalCount: filtered.length,
        columns: supplierPopupColumns,
        records: filtered as unknown as Record<string, unknown>[],
      });
    } else if (type === 'score') {
      const filtered = allSellers.filter((s) => Number(s.score) > 0 || Number(s.rating) > 0);
      setSummaryModalState({
        isOpen: true,
        title: strings.avgScore,
        subtitle: strings.aiEvaluationBenchmark,
        totalCount: filtered.length,
        columns: supplierPopupColumns,
        records: filtered as unknown as Record<string, unknown>[],
      });
    } else if (type === 'quotes') {
      const filtered = rfqs.filter((r) => (r.quotes || []).length > 0);
      const totalBids = rfqs.reduce((acc, r) => acc + (r.quotes || []).length, 0);
      setSummaryModalState({
        isOpen: true,
        title: strings.quotedOpportunities,
        subtitle: formatString(strings.totalBidsDelivered, { count: String(totalBids) }),
        totalCount: totalBids,
        columns: opportunityPopupColumns,
        records: filtered as unknown as Record<string, unknown>[],
      });
    }
  };

  const visibleColumns = useMemo(() => {
    return columns.filter((c) => c.visible);
  }, [columns]);

  return (
    <div className="space-y-4">
      {/* SUMMARY CARDS IN ONE HORIZONTAL ROW (Compact & Clickable) */}
      <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 sm:gap-2.5 w-full">
        {/* Card 1: Total Suppliers (Catalog) */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('total')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('total'); } }}
          className="bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-emerald-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate" title={strings.totalSuppliersCatalog}>
            {strings.totalSuppliersCatalog}
          </p>
          <p className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-none mt-1">
            <LoadingValue loading={sellerCountsLoading} size={KPI_SPINNER_SIZE}>
              {totalSellersCount}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-emerald-600 dark:text-emerald-400 font-medium whitespace-nowrap mt-1 truncate">
            <LoadingValue loading={sellerCountsLoading} size={SUBTEXT_SPINNER_SIZE}>
              {formatString(strings.catalogOnlySubtext, { verified: String(verifiedCount), catalogOnly: String(catalogOnlyCount) })}
            </LoadingValue>
          </span>
        </div>

        {/* Card 2: Registered Vendor Accounts (With Login) */}
        <div
          role="group"
          tabIndex={0}
          data-testid="seller-registered-logins-card"
          onClick={() => setSelectedAccountFilter((prev) => (prev === 'with_login' ? 'all' : 'with_login'))}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              setSelectedAccountFilter((prev) => (prev === 'with_login' ? 'all' : 'with_login'));
            }
          }}
          className={`bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border shadow-xs hover:border-purple-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedAccountFilter === 'with_login'
              ? 'ring-2 ring-purple-500 border-purple-500 bg-purple-50/20 dark:bg-purple-950/20'
              : 'border-slate-200 dark:border-slate-800'
          }`}
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap truncate" title={strings.registeredVendorAccounts}>
            {strings.registeredVendorAccounts}
          </p>
          <p className="text-base sm:text-lg font-bold text-purple-600 dark:text-purple-400 leading-none mt-1">
            <LoadingValue loading={sellerCountsLoading} size={KPI_SPINNER_SIZE}>
              {vendorLoginsCount}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1 truncate">
            {strings.withLoginSubtext}
          </span>
        </div>

        {/* Card 2: Subscription Vendors */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('subscription')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('subscription'); } }}
          className={`bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border shadow-xs hover:border-indigo-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full ${
            selectedSubscription
              ? 'ring-2 ring-indigo-500 border-indigo-500 bg-indigo-50/20 dark:bg-indigo-950/20'
              : 'border-slate-200 dark:border-slate-800'
          }`}
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
            {strings.subscriptionVendors}
          </p>
          <p className="text-base sm:text-lg font-bold text-indigo-600 dark:text-indigo-400 leading-none mt-1">
            <LoadingValue loading={sellerCountsLoading} size={KPI_SPINNER_SIZE}>
              {subscriptionVendorsCount}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            <LoadingValue loading={sellerCountsLoading} size={SUBTEXT_SPINNER_SIZE}>
              {formatString(strings.freeTierSubtext, { count: String(Math.max(0, totalSellersCount - subscriptionVendorsCount)) })}
            </LoadingValue>
          </span>
        </div>

        {/* Card 3: Network Suppliers */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('network')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('network'); } }}
          className="bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-indigo-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
            {strings.networkSuppliers}
          </p>
          <p className="text-base sm:text-lg font-bold text-indigo-600 dark:text-indigo-400 leading-none mt-1">
            <LoadingValue loading={sellerCountsLoading} size={KPI_SPINNER_SIZE}>
              {networkSellersCount}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            {strings.procucevMarketplace}
          </span>
        </div>

        {/* Card 4: Buyer Uploaded */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('buyer')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('buyer'); } }}
          className="bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-amber-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
            {strings.buyerUploadedCard}
          </p>
          <p className="text-base sm:text-lg font-bold text-amber-600 dark:text-amber-400 leading-none mt-1">
            <LoadingValue loading={sellerCountsLoading} size={KPI_SPINNER_SIZE}>
              {buyerUploadedCount}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            {strings.privateEnterpriseRoster}
          </span>
        </div>

        {/* Card 5: Average 360° Score */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('score')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('score'); } }}
          className="bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-amber-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
            {strings.avgScore}
          </p>
          <div className="flex items-center gap-1.5 mt-1">
            <span className="text-base sm:text-lg font-bold text-slate-900 dark:text-white leading-none">
              <LoadingValue loading={sellersLoading} size={KPI_SPINNER_SIZE}>
                {avgScore ?? EMPTY_VALUE}
              </LoadingValue>
            </span>
            <span className="text-[11px] text-amber-500 font-semibold leading-none">
              ★{' '}
              <LoadingValue loading={sellersLoading} size={SUBTEXT_SPINNER_SIZE}>
                {avgRating ?? EMPTY_VALUE}
              </LoadingValue>
            </span>
          </div>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            {strings.aiEvaluationBenchmark}
          </span>
        </div>

        {/* Card 6: Quoted Opportunities */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => handleSummaryCardClick('quotes')}
          onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleSummaryCardClick('quotes'); } }}
          className="bg-white dark:bg-slate-900 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 shadow-xs hover:border-emerald-400 hover:bg-slate-50/60 dark:hover:bg-slate-800/40 transition cursor-pointer flex flex-col justify-between text-left h-full"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold text-slate-600 dark:text-slate-300 uppercase tracking-tight whitespace-nowrap">
            {strings.quotedOpportunities}
          </p>
          <p className="text-base sm:text-lg font-bold text-emerald-600 dark:text-emerald-400 leading-none mt-1">
            <LoadingValue loading={isLoadingRFQs} size={KPI_SPINNER_SIZE}>
              {rfqs.reduce((acc, r) => acc + (r.quotes || []).length, 0)}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            {strings.totalBidsDelivered}
          </span>
        </div>
      </div>

      {/* TOOLBAR: SEARCH, SOURCE FILTER, CATEGORY FILTER, RATING FILTER, EXPORT DIRECTORY & GEAR ICON IN ONE HORIZONTAL ROW */}
      <div
        data-testid="sellers-directory-toolbar"
        className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-2.5 py-2 shadow-sm flex flex-row flex-wrap items-center gap-2 w-full min-w-0 box-border"
      >
        {/* Search input with flexible width */}
        <div data-testid="sellers-directory-search-wrapper" className="relative flex-1 min-w-[260px]">
          <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
          <input
            type="text"
            placeholder={strings.searchPlaceholder}
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            className={`w-full has-leading-icon has-trailing-icon ${loadingVendors ? 'pr-28' : 'pr-7'} py-1.5 h-8 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 focus:outline-none focus:ring-2 focus:ring-emerald-500`}
          />
          {(loadingVendors || searchTerm) && (
            <div className="absolute right-2 top-1/2 -translate-y-1/2 flex items-center gap-1.5">
              {loadingVendors && (
                <span className="flex items-center gap-1 text-xs text-emerald-600 dark:text-emerald-400 pointer-events-none">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  <span className="hidden sm:inline text-[11px] font-medium">Searching...</span>
                </span>
              )}
              {searchTerm && (
                <button
                  type="button"
                  onClick={() => setSearchTerm('')}
                  className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
                  title="Clear search"
                  aria-label="Clear search"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          )}
        </div>

        {/* Source Filter */}
        <select
          aria-label="Filter by source"
          value={selectedSource}
          onChange={(e) => setSelectedSource(e.target.value)}
          className="!w-auto shrink-0 h-8.5 px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-1 focus:ring-emerald-500 whitespace-nowrap cursor-pointer"
        >
          <option value="all">{strings.allSources}</option>
          <option value="network">{strings.procucevNetwork}</option>
          <option value="buyer">{strings.buyerUploaded}</option>
        </select>

        {/* Account Linkage Filter (With Login Account vs Catalog Only) */}
        <select
          aria-label="Filter by account type"
          value={selectedAccountFilter}
          onChange={(e) => setSelectedAccountFilter(e.target.value as 'all' | 'with_login' | 'catalog_only')}
          className="!w-auto shrink-0 h-8.5 px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-1 focus:ring-emerald-500 whitespace-nowrap cursor-pointer"
        >
          <option value="all">{strings.allAccountTypes}</option>
          <option value="with_login">{strings.withLoginAccounts}</option>
          <option value="catalog_only">{strings.catalogOnlyAccounts}</option>
        </select>

        {/* Category Filter */}
        <select
          aria-label="Filter by category"
          value={selectedCategory}
          onChange={(e) => setSelectedCategory(e.target.value)}
          className="!w-auto shrink-0 h-8.5 px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 max-w-[180px] focus:outline-none focus:ring-1 focus:ring-emerald-500 whitespace-nowrap cursor-pointer truncate"
        >
          <option value="all">{strings.allCategories}</option>
          {categoriesLoading && (
            <option value="" disabled>
              {LOADING.messages.categories}
            </option>
          )}
          {categoryOptions.map((cat) => (
            <option key={cat} value={cat}>
              {cat}
            </option>
          ))}
        </select>

        {/* Rating Filter */}
        <select
          aria-label="Filter by rating"
          value={selectedRating}
          onChange={(e) => setSelectedRating(e.target.value)}
          className="!w-auto shrink-0 h-8.5 px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 focus:outline-none focus:ring-1 focus:ring-emerald-500 whitespace-nowrap cursor-pointer"
        >
          <option value="all">{strings.allRatings}</option>
          <option value="4plus">★ 4.0+ Stars</option>
          <option value="4.5plus">★ 4.5+ Stars</option>
        </select>

        {/* Gear icon aligned to right */}
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setShowColumnSettings(true)}
            title="Customize Columns"
            aria-label="Customize Columns"
            className="p-2 h-8.5 w-8.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800 text-slate-600 dark:text-slate-300 transition-colors flex items-center justify-center shrink-0 cursor-pointer"
          >
            <Settings className="w-3.5 h-3.5" />
          </button>
        </div>
      </div>

      {vendorLoadError && !loadingVendors && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
        >
          <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
          <div className="flex-1 min-w-0">
            <p className="font-semibold">{formatString(strings.vendorLoadFailed, { reason: vendorLoadError })}</p>
            {remoteVendors.length > 0 && <p className="mt-0.5">{strings.vendorLoadStaleRows}</p>}
          </div>
          <button
            type="button"
            onClick={() => setVendorReloadKey((key) => key + 1)}
            className="inline-flex items-center gap-1 shrink-0 rounded-lg border border-amber-300 dark:border-amber-700 px-2 py-1 font-semibold hover:bg-amber-100 dark:hover:bg-amber-900/40 cursor-pointer"
          >
            <RotateCcw className="w-3.5 h-3.5" />
            {strings.vendorLoadRetry}
          </button>
        </div>
      )}

      {/* DYNAMIC COLUMN SETTINGS MODAL */}
      {showColumnSettings && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Customize Columns"
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 animate-in fade-in duration-150"
          onClick={(e) => {
            if (e.target === e.currentTarget) setShowColumnSettings(false);
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-2xl w-full max-w-md overflow-hidden flex flex-col max-h-[85vh]"
          >
            <div className="px-5 py-4 border-b border-slate-200 dark:border-slate-800 flex items-center justify-between bg-slate-50/50 dark:bg-slate-800/30">
              <div className="flex items-center gap-2">
                <Settings className="w-4 h-4 text-emerald-600 dark:text-emerald-400" />
                <div>
                  <h3 className="text-sm font-bold text-slate-900 dark:text-white">{strings.columnSettingsTitle}</h3>
                  <p className="text-[11px] text-slate-500">{strings.columnSettingsSubtitle}</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowColumnSettings(false)}
                className="p-1 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors"
                aria-label="Close column settings"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-1 divide-y divide-slate-100 dark:divide-slate-800/60 flex-1">
              {columns.map((col, idx) => (
                <div
                  key={col.key}
                  draggable
                  onDragStart={(e) => handleDragStart(e, idx)}
                  onDragOver={(e) => handleDragOver(e, idx)}
                  onDrop={(e) => handleDrop(e, idx)}
                  className={`pt-2 pb-2 first:pt-0 flex items-center justify-between gap-3 px-2 rounded-lg transition-colors cursor-move ${
                    draggedColIndex === idx
                      ? 'bg-emerald-50 dark:bg-emerald-950/30 opacity-50'
                      : 'hover:bg-slate-50 dark:hover:bg-slate-800/40'
                  }`}
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <GripVertical className="w-4 h-4 text-slate-400 shrink-0 cursor-grab active:cursor-grabbing" />
                    <label className="flex items-center gap-2.5 text-xs font-medium text-slate-700 dark:text-slate-300 cursor-pointer select-none truncate">
                      <input
                        type="checkbox"
                        checked={col.visible}
                        disabled={col.required}
                        onChange={() => handleToggleColumn(col.key)}
                        className="rounded border-slate-300 dark:border-slate-700 text-emerald-600 focus:ring-emerald-500 disabled:opacity-50"
                      />
                      <span className={col.required ? 'font-semibold text-slate-900 dark:text-slate-100' : ''}>
                        {col.label}
                      </span>
                    </label>
                  </div>
                  <span className="text-[11px] text-slate-400 font-mono shrink-0">#{idx + 1}</span>
                </div>
              ))}
            </div>

            <div className="p-4 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 flex items-center justify-between">
              <button
                type="button"
                onClick={handleResetColumns}
                className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200 font-medium transition-colors"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{strings.resetDefault}</span>
              </button>
              <button
                type="button"
                onClick={() => setShowColumnSettings(false)}
                className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-sm transition-colors"
              >
                Done
              </button>
            </div>
          </div>
        </div>
      )}

      {/* SELLERS DATA TABLE */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead className="bg-slate-50 dark:bg-slate-800/60 text-slate-700 dark:text-slate-300 border-b border-slate-200 dark:border-slate-800">
              <tr>
                {visibleColumns.map((col) => {
                  if (col.key === 'actions') {
                    return (
                      <th key={col.key} className="px-3.5 py-2 font-semibold text-right">
                        {col.label}
                      </th>
                    );
                  }

                  const isSorted = sortColumn === col.key;
                  return (
                    <th
                      key={col.key}
                      onClick={() => handleSort(col.key)}
                      className="px-3.5 py-2 font-semibold cursor-pointer hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors select-none"
                    >
                      <div className="flex items-center gap-1">
                        <span>{col.label}</span>
                        {isSorted ? (
                          sortOrder === 'asc' ? (
                            <ArrowUp className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          ) : (
                            <ArrowDown className="w-3 h-3 text-emerald-600 dark:text-emerald-400" />
                          )
                        ) : (
                          <ArrowUpDown className="w-3 h-3 text-slate-400 opacity-60" />
                        )}
                      </div>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800 text-slate-800 dark:text-slate-200">
              {paginatedSellers.length === 0 ? (
                sellersTableLoading ? (
                  <LoadingTableRow colSpan={visibleColumns.length} message={LOADING.messages.vendors} />
                ) : (
                  <tr>
                    <td colSpan={visibleColumns.length} className="px-4 py-12 text-center text-slate-400">
                      <p className="text-sm font-medium">{strings.noSellersFound}</p>
                      <p className="text-xs mt-1">Try adjusting search criteria or filter selections.</p>
                    </td>
                  </tr>
                )
              ) : (
                paginatedSellers.map((seller) => {
                  const isVerified =
                    seller.status?.includes('ACTIVE') ||
                    seller.status?.includes('VERIFIED');

                  return (
                    <tr
                      key={seller.id}
                      onClick={(e) => {
                        const target = e.target as HTMLElement;
                        if (target.closest('button') || target.closest('a') || target.closest('input') || target.closest('select')) {
                          return;
                        }
                        setActiveSeller(seller);
                      }}
                      className="hover:bg-slate-50/80 dark:hover:bg-slate-800/50 transition-colors cursor-pointer"
                    >
                      {visibleColumns.map((col) => {
                        switch (col.key) {
                          case 'supplierName':
                            return (
                              <td key={col.key} className="px-4 py-3 font-semibold text-slate-900 dark:text-white">
                                <div
                                  className="flex items-center gap-2.5 cursor-pointer group"
                                  onClick={() => setActiveSeller(seller)}
                                >
                                  <div className="w-7 h-7 rounded-lg bg-emerald-50 dark:bg-emerald-950/40 text-emerald-700 dark:text-emerald-300 font-bold text-xs flex items-center justify-center shrink-0 group-hover:bg-emerald-100 transition-colors border border-emerald-200/60 dark:border-emerald-800/50">
                                    {seller.name ? seller.name.charAt(0).toUpperCase() : EMPTY_VALUE}
                                  </div>
                                  <span className="font-semibold text-slate-900 dark:text-white group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                                    {seller.name || EMPTY_VALUE}
                                  </span>
                                </div>
                              </td>
                            );
                          case 'location':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-600 dark:text-slate-400">
                                {seller.location || EMPTY_VALUE}
                              </td>
                            );
                          case 'deliveryLocation':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-600 dark:text-slate-400">
                                <span className="flex items-center gap-1 truncate max-w-xs" title={seller.deliveryLocation || EMPTY_VALUE}>
                                  <MapPin className="w-3 h-3 text-slate-400 shrink-0" />
                                  <span className="truncate">{seller.deliveryLocation || EMPTY_VALUE}</span>
                                </span>
                              </td>
                            );
                          case 'category':
                            return (
                              <td key={col.key} className="px-3.5 py-2">
                                <span className="inline-flex px-2 py-0.5 rounded text-xs font-medium bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 truncate max-w-xs">
                                  {seller.majorCategory || EMPTY_VALUE}
                                </span>
                              </td>
                            );
                          case 'lastLogin':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-500 text-xs">
                                {seller.lastLogin ? (
                                  formatIndianDateTime(seller.lastLogin)
                                ) : (
                                  <span className="text-slate-400 text-[11px]">{EMPTY_VALUE}</span>
                                )}
                              </td>
                            );
                          case 'rating':
                            return (
                              <td key={col.key} className="px-3.5 py-2">
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-xs font-semibold bg-amber-50 dark:bg-amber-950/40 text-amber-700 dark:text-amber-300 border border-amber-200/60 dark:border-amber-800/40">
                                  <Star className="w-3 h-3 fill-current text-amber-500" />
                                  {formatRating(seller.rating)}
                                </span>
                              </td>
                            );
                          case 'credits':
                            return (
                              <td key={col.key} className="px-4 py-3 font-medium text-slate-800 dark:text-slate-200">
                                {seller.freeQuotationCredits === null || seller.freeQuotationCredits === undefined
                                  ? EMPTY_VALUE
                                  : `${seller.freeQuotationCredits} Credits`}
                              </td>
                            );
                          case 'status':
                            return (
                              <td key={col.key} className="px-3.5 py-2">
                                <span
                                  className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium border ${
                                    isVerified
                                      ? 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-800/60'
                                      : 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-800 dark:text-slate-300 dark:border-slate-700'
                                  }`}
                                >
                                  <span
                                    className={`w-1.5 h-1.5 rounded-full ${
                                      isVerified ? 'bg-emerald-500' : 'bg-slate-400'
                                    }`}
                                  />
                                  <span>{seller.status || EMPTY_VALUE}</span>
                                </span>
                              </td>
                            );
                          case 'contactPerson':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-700 dark:text-slate-300">
                                {seller.contactPerson || EMPTY_VALUE}
                              </td>
                            );
                          case 'email':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-600 dark:text-slate-400">
                                {seller.email || EMPTY_VALUE}
                              </td>
                            );
                          case 'phone':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-600 dark:text-slate-400">
                                {seller.phone || EMPTY_VALUE}
                              </td>
                            );
                          case 'score360':
                            return (
                              <td key={col.key} className="px-4 py-3 font-semibold text-emerald-600 dark:text-emerald-400">
                                {formatScore360(seller.score)}
                              </td>
                            );
                          case 'registrationDate':
                            return (
                              <td key={col.key} className="px-4 py-3 text-slate-500 text-xs">
                                {seller.createdAt ? formatIndianDateTime(seller.createdAt) : EMPTY_VALUE}
                              </td>
                            );
                          case 'actions':
                            return (
                              <td key={col.key} className="px-4 py-3 text-right">
                                <button
                                  type="button"
                                  onClick={() => setActiveSeller(seller)}
                                  className="px-3 py-1.5 rounded-lg bg-emerald-50 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:hover:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 font-semibold text-xs transition-colors inline-flex items-center border border-emerald-200/60 dark:border-emerald-800/50 shadow-xs cursor-pointer"
                                >
                                  <span>{strings.dossierAction}</span>
                                </button>
                              </td>
                            );
                          default:
                            return null;
                        }
                      })}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Controls */}
        {totalItems > 0 && (
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 border-t border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-800/30 text-xs text-slate-600 dark:text-slate-400">
            <div className="flex items-center gap-2">
              <span>Showing</span>
              <span className="font-semibold text-slate-900 dark:text-white">
                {startIndex + 1}
              </span>
              <span>to</span>
              <span className="font-semibold text-slate-900 dark:text-white">
                {Math.min(startIndex + pageSize, totalItems)}
              </span>
              <span>of</span>
              <span className="font-semibold text-slate-900 dark:text-white">
                {totalItems}
              </span>
              <span>entries</span>

              <div className="flex items-center gap-1.5 ml-3 pl-3 border-l border-slate-200 dark:border-slate-700">
                <span className="text-slate-500">Rows per page:</span>
                <select
                  aria-label="Rows per page"
                  value={pageSize}
                  onChange={(e) => {
                    setPageSize(Number(e.target.value));
                    setCurrentPage(1);
                  }}
                  className="px-2 py-1 text-xs rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-800 dark:text-slate-200 font-medium focus:outline-none focus:ring-1 focus:ring-emerald-500"
                >
                  <option value={10}>10</option>
                  <option value={25}>25</option>
                  <option value={50}>50</option>
                  <option value={100}>100</option>
                </select>
              </div>
            </div>

            <div className="flex items-center gap-1">
              <button
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                disabled={effectivePage <= 1}
                className="px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1 font-medium"
                aria-label="Previous page"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                <span>Prev</span>
              </button>

              <div className="flex items-center gap-1">
                {Array.from({ length: totalPages }, (_, i) => i + 1).map((page) => {
                  if (
                    totalPages > 7 &&
                    page !== 1 &&
                    page !== totalPages &&
                    Math.abs(page - effectivePage) > 1
                  ) {
                    if (page === 2 || page === totalPages - 1) {
                      return (
                        <span key={page} className="px-1 text-slate-400">
                          ...
                        </span>
                      );
                    }
                    return null;
                  }
                  return (
                    <button
                      key={page}
                      onClick={() => setCurrentPage(page)}
                      className={`min-w-[28px] h-7 px-2 rounded-md font-medium text-xs transition-colors ${
                        effectivePage === page
                          ? 'bg-emerald-600 text-white shadow-sm font-semibold'
                          : 'border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-50 dark:hover:bg-slate-700'
                      }`}
                      aria-label={`Page ${page}`}
                      aria-current={effectivePage === page ? 'page' : undefined}
                    >
                      {page}
                    </button>
                  );
                })}
              </div>

              <button
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                disabled={effectivePage >= totalPages}
                className="px-2.5 py-1.5 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1 font-medium"
                aria-label="Next page"
              >
                <span>Next</span>
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        )}
      </div>

      {/* SUMMARY CARD RECORDS POPUP MODAL */}
      <ActionCenterSummaryPopupModal
        isOpen={summaryModalState.isOpen}
        onClose={() => setSummaryModalState((prev) => ({ ...prev, isOpen: false }))}
        title={summaryModalState.title}
        subtitle={summaryModalState.subtitle}
        totalCount={summaryModalState.totalCount}
        columns={summaryModalState.columns}
        records={summaryModalState.records}
      />

      {/* 360° SUPPLIER DOSSIER DRAWER */}
      {activeSeller && (
        <SupplierDossierDrawer
          seller={activeSeller}
          onClose={() => setActiveSeller(null)}
          onSelectRFQ={onSelectRFQ}
          sellerRfqs={rfqs}
        />
      )}
    </div>
  );
}
