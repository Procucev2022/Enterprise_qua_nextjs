'use client';

import React, { useMemo, useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useApp } from '@/lib/store';
import {
  RFQItem,
  BuyerAccount,
  CategorySummaryResponse,
  CategorySummaryDivision,
  CategorySummaryAllCategory,
  CategorySummaryTopCategory,
  CategorySummaryRfqRecord,
  CategorySummaryQuoteRecord,
  CategoryDemandStatus,
} from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_SIZES, normalizeVendorRating } from '@/lib/constants';
import { fetchCategorySummary } from '@/lib/categoryManagerDashboardClient';
import {
  Layers,
  Search,
  ChevronDown,
  ChevronRight,
  ArrowUpRight,
  ArrowDownRight,
  X,
  FileText,
  Users,
  Building,
  Tag,
  TrendingUp,
  Package,
  RefreshCw,
  Settings,
  Calendar,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ExternalLink,
} from 'lucide-react';
import CompanyHoverTooltip from '@/app/components/CompanyHoverTooltip';
import { LoadingTableRow, LoadingValue } from '@/app/components/LoadingIndicators';
import ColumnSettingsPopup, { type ColumnDef } from '@/app/category-manager/components/ColumnSettingsPopup';

const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const LOADING = UI_STRINGS.loadingStates;
const STRINGS = UI_STRINGS.categorySummary;
const KPI_SPINNER_SIZE = LOADING_INDICATOR_SIZES.compact;
const BADGE_SPINNER_SIZE = LOADING_INDICATOR_SIZES.syncing;
const COLUMN_STORAGE_KEY = 'category_summary_columns_v1';

type SortColumnKey = 'division' | 'categories' | 'rfqs' | 'quotes' | 'trend' | 'buyers' | 'vendors' | 'actions';
type SortDirection = 'asc' | 'desc';
type KpiModalType = 'divisions' | 'categories' | 'topCategories' | 'rfqs' | 'quotes' | null;

const DEFAULT_COLUMNS: ColumnDef[] = [
  { key: 'division', label: STRINGS.columns.division, visible: true, required: true },
  { key: 'categories', label: STRINGS.columns.categories, visible: true },
  { key: 'rfqs', label: STRINGS.columns.rfqs, visible: true },
  { key: 'quotes', label: STRINGS.columns.quotes, visible: true },
  { key: 'trend', label: STRINGS.columns.trend, visible: true },
  { key: 'buyers', label: STRINGS.columns.buyers, visible: true },
  { key: 'vendors', label: STRINGS.columns.vendors, visible: true },
  { key: 'actions', label: STRINGS.columns.actions, visible: true, required: true },
];

export function parseTimestamp(value: string): number {
  const t = new Date(value).getTime();
  return Number.isNaN(t) ? 0 : t;
}

export function doesCategoryMatch(rfqCategory?: string, majorCategory?: string): boolean {
  if (!rfqCategory || !majorCategory) return false;
  const cleanRfq = rfqCategory.trim().toLowerCase().replace(/[–—]/g, '-');
  const cleanTarget = majorCategory.trim().toLowerCase().replace(/[–—]/g, '-');
  return cleanRfq === cleanTarget || cleanRfq.includes(cleanTarget) || cleanTarget.includes(cleanRfq);
}

export function rfqsInWindow(rfqs: RFQItem[], days: number, offsetDays: number, majorCategory?: string): RFQItem[] {
  const now = Date.now();
  const end = now - offsetDays * 86400000;
  const start = end - days * 86400000;
  return rfqs.filter((r) => {
    if (majorCategory && !doesCategoryMatch(r.category, majorCategory)) return false;
    const t = parseTimestamp(r.createdAt);
    return t >= start && t < end;
  });
}

export function growthPercentFor(rfqs: RFQItem[], days: number, majorCategory?: string): number | null {
  const current = rfqsInWindow(rfqs, days, 0, majorCategory).length;
  const prior = rfqsInWindow(rfqs, days, days, majorCategory).length;
  if (prior === 0) return current > 0 ? null : 0;
  return Math.round(((current - prior) / prior) * 1000) / 10;
}

export function demandStatusFor(rfqsIn30d: number): CategoryDemandStatus {
  if (rfqsIn30d === 0) return 'No Activity';
  if (rfqsIn30d >= 10) return 'High Demand';
  if (rfqsIn30d >= 5) return 'Optimal';
  if (rfqsIn30d >= 2) return 'Growing';
  return 'Emerging';
}

export function GrowthBadge({ value }: { value: number | null }) {
  if (value === null) {
    return <span className="inline-flex items-center gap-0.5 text-xs font-black text-indigo-600 dark:text-indigo-400 mono">New</span>;
  }
  if (value === 0) {
    return <span className="inline-flex items-center gap-0.5 text-xs font-black text-slate-400 dark:text-gray-500 mono">Flat</span>;
  }
  const isUp = value > 0;
  const Icon = isUp ? ArrowUpRight : ArrowDownRight;
  return (
    <span className={`inline-flex items-center gap-0.5 text-xs font-black mono ${isUp ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
      <Icon size={13} /> {isUp ? '+' : ''}{value}%
    </span>
  );
}

export interface ExtractedQuoteItem {
  rfq: RFQItem;
  quote: {
    vendorName: string;
    unitPrice: number | null;
    totalPrice: number | null;
    leadTimeDays: number | null;
    complianceStatus: string;
    vendorId?: string;
  };
}

export function extractQuotesFromRfqs(rfqList: RFQItem[]): ExtractedQuoteItem[] {
  const list: ExtractedQuoteItem[] = [];
  rfqList.forEach((r) => {
    const qList = (r.quotes || (r as unknown as { quoteComparison?: unknown[] }).quoteComparison || []) as unknown as Array<Record<string, unknown>>;
    if (Array.isArray(qList) && qList.length > 0) {
      qList.forEach((q) => {
        list.push({
          rfq: r,
          quote: {
            vendorName: String(q.vendorName || (r as unknown as { bestQuoteVendor?: string }).bestQuoteVendor || ''),
            unitPrice: (q.unitPrice as number | null | undefined) ?? (r as unknown as { lowestQuote?: number | null }).lowestQuote ?? null,
            totalPrice: (q.totalPrice as number | null | undefined) ?? (q.unitPrice as number | null | undefined) ?? (r as unknown as { lowestQuote?: number | null }).lowestQuote ?? null,
            leadTimeDays: (q.leadTimeDays as number | null | undefined) ?? null,
            complianceStatus: String(q.complianceStatus ?? ''),
            vendorId: q.vendorId ? String(q.vendorId) : undefined,
          },
        });
      });
    }
  });
  return list;
}

export function formatAmountOrDash(amount: number | null | undefined): string {
  return typeof amount === 'number' && Number.isFinite(amount) ? `₹${amount.toLocaleString('en-IN')}` : EMPTY_VALUE;
}

export function doesBuyerMatchRfq(account: BuyerAccount, rfq: RFQItem): boolean {
  if (rfq.buyerAccountId && rfq.buyerAccountId === account.id) return true;
  if (rfq.buyerAccountName && account.organizationName && rfq.buyerAccountName.toLowerCase() === account.organizationName.toLowerCase()) return true;
  if (rfq.buyerAccountName && account.contactPerson && rfq.buyerAccountName.toLowerCase() === account.contactPerson.toLowerCase()) return true;
  if (rfq.raisedByEmail && account.corporateEmail && rfq.raisedByEmail.toLowerCase() === account.corporateEmail.toLowerCase()) return true;
  return false;
}

export function formatLocation(city?: string, state?: string): string {
  if (!city) return EMPTY_VALUE;
  return state ? `${city}, ${state}` : city;
}

export function formatContactInfo(phone?: string, email?: string): string {
  return phone || email || '—';
}

export function formatRating(rating?: number): string {
  const normalized = normalizeVendorRating(rating);
  return normalized !== null ? String(normalized) : EMPTY_VALUE;
}

export function formatContactPerson(contactPerson?: string): string {
  return contactPerson && contactPerson.trim() ? contactPerson.trim() : EMPTY_VALUE;
}

function formatBuyerPillLabel(count: number): string {
  return count === 1 ? '1 Buyer' : `${count} Buyers`;
}

function demandBadgeClass(status: CategoryDemandStatus): string {
  if (status === 'High Demand') {
    return 'bg-rose-50 dark:bg-rose-950/60 text-rose-600 dark:text-rose-300 border border-rose-200 dark:border-rose-800';
  }
  if (status === 'Optimal') {
    return 'bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800';
  }
  if (status === 'No Activity') {
    return 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 border border-slate-200 dark:border-gray-700';
  }
  return 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800';
}

function loadSavedColumns(): ColumnDef[] {
  if (typeof window === 'undefined') return DEFAULT_COLUMNS;
  try {
    const raw = window.localStorage.getItem(COLUMN_STORAGE_KEY);
    if (!raw) return DEFAULT_COLUMNS;
    const parsed = JSON.parse(raw) as Array<{ key: string; visible: boolean }>;
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_COLUMNS;
    const byKey = new Map(DEFAULT_COLUMNS.map((c) => [c.key, c]));
    const ordered: ColumnDef[] = [];
    for (const item of parsed) {
      const def = byKey.get(item.key);
      if (def) {
        ordered.push({ ...def, visible: def.required ? true : Boolean(item.visible) });
        byKey.delete(item.key);
      }
    }
    for (const remaining of Array.from(byKey.values())) {
      ordered.push(remaining);
    }
    return ordered;
  } catch {
    return DEFAULT_COLUMNS;
  }
}

interface ModalOverlayProps {
  onClose: () => void;
  title: React.ReactNode;
  subtitle?: string;
  icon?: React.ReactNode;
  closeLabel?: string;
  maxWidthClass?: string;
  children: React.ReactNode;
}

function ModalOverlay({
  onClose,
  title,
  subtitle,
  icon,
  closeLabel = STRINGS.modals.close,
  maxWidthClass = 'max-w-4xl',
  children,
}: ModalOverlayProps) {
  return (
    <div
      role="dialog"
      aria-modal="true"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm animate-fade-in"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className={`glass-panel bg-white dark:bg-gray-900 rounded-2xl border border-slate-200 dark:border-gray-800 w-full ${maxWidthClass} max-h-[88vh] flex flex-col shadow-2xl overflow-hidden`}
      >
        <div className="p-5 border-b border-slate-200 dark:border-gray-800 flex items-center justify-between bg-slate-50/50 dark:bg-gray-950/50">
          <div className="flex items-center gap-2.5">
            {icon}
            <div>
              <h3 className="text-base font-extrabold text-slate-900 dark:text-white">{title}</h3>
              {subtitle && <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={closeLabel}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800 transition-colors cursor-pointer"
          >
            <X size={18} />
          </button>
        </div>
        <div className="p-5 overflow-y-auto space-y-4">{children}</div>
        <div className="p-4 border-t border-slate-200 dark:border-gray-800 flex justify-end bg-slate-50/50 dark:bg-gray-950/50">
          <button
            type="button"
            onClick={onClose}
            className="btn btn-secondary btn-sm text-xs font-semibold cursor-pointer"
          >
            {closeLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function CategorySummaryDashboard() {
  const pathname = usePathname();
  const basePath = pathname?.startsWith('/admin') ? '/admin' : '/category-manager';

  const {
    rfqs,
    buyerVendors,
    categoryTaxonomy,
    categoryTaxonomyError,
    addAuditLog,
    showToast,
    isLoadingRFQs,
    isLoadingVendors,
    isLoadingCategoryTaxonomy,
  } = useApp();

  const taxonomy = useMemo(() => categoryTaxonomy || [], [categoryTaxonomy]);

  const [searchTerm, setSearchTerm] = useState('');
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [expandedMajor, setExpandedMajor] = useState<Record<string, boolean>>({});
  const [hoveredBuyerDivision, setHoveredBuyerDivision] = useState<string | null>(null);

  const [sortColumn, setSortColumn] = useState<SortColumnKey | null>(null);
  const [sortDirection, setSortDirection] = useState<SortDirection>('desc');

  const [columns, setColumns] = useState<ColumnDef[]>(() => loadSavedColumns());
  const [showColumnSettings, setShowColumnSettings] = useState(false);

  const [selectedKpiModal, setSelectedKpiModal] = useState<KpiModalType>(null);
  const [selectedDivisionDetails, setSelectedDivisionDetails] = useState<CategorySummaryDivision | null>(null);
  const [categoryDetailTab, setCategoryDetailTab] = useState<'rfqs' | 'quotes' | 'buyers' | 'vendors' | 'minors'>('rfqs');

  const [apiData, setApiData] = useState<CategorySummaryResponse | null>(null);
  const [isLoadingApi, setIsLoadingApi] = useState(false);
  const [refreshNonce, setRefreshNonce] = useState(0);
  const abortRef = useRef<AbortController | null>(null);

  const loadSummary = useCallback(async (start: string, end: string) => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    setIsLoadingApi(true);
    try {
      const result = await fetchCategorySummary({
        startDate: start || undefined,
        endDate: end || undefined,
        signal: controller.signal,
      });
      if (result.success && result.data && Array.isArray(result.data.divisions)) {
        setApiData(result.data);
      }
    } finally {
      if (abortRef.current === controller) {
        setIsLoadingApi(false);
      }
    }
  }, []);

  useEffect(() => {
    void loadSummary(startDate, endDate);
    return () => abortRef.current?.abort();
  }, [loadSummary, startDate, endDate, refreshNonce]);

  useEffect(() => {
    if (!selectedKpiModal && !selectedDivisionDetails) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        if (selectedDivisionDetails) {
          setSelectedDivisionDetails(null);
        } else if (selectedKpiModal) {
          setSelectedKpiModal(null);
        }
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [selectedKpiModal, selectedDivisionDetails]);

  const fallbackData: CategorySummaryResponse = useMemo(() => {
    const startMs = startDate ? new Date(`${startDate}T00:00:00`).getTime() : null;
    const endMs = endDate ? new Date(`${endDate}T23:59:59.999`).getTime() : null;
    const filteredRfqs = rfqs.filter((r) => {
      if (!startMs && !endMs) return true;
      const t = parseTimestamp(r.createdAt);
      if (startMs && t < startMs) return false;
      if (endMs && t > endMs) return false;
      return true;
    });

    const divisions: CategorySummaryDivision[] = taxonomy.map((cat) => {
      const divRfqs = filteredRfqs.filter((r) => doesCategoryMatch(r.category, cat.majorCategory));
      const quotesCount = divRfqs.reduce((sum, r) => sum + ((r.quotes && r.quotes.length > 0) ? r.quotes.length : (r.quotesCount || 0)), 0);
      const activeBuyers = Array.from(new Set(divRfqs.map((r) => r.buyerAccountName).filter(Boolean) as string[]));
      const divVendors = buyerVendors.filter((v) => doesCategoryMatch(v.majorCategory, cat.majorCategory));
      const minorCategories = cat.minorCategories.map((minor) => {
        const mRfqs = divRfqs.filter((r) => r.extractedEntities?.some((e) => e.minorCategory?.toLowerCase() === minor.toLowerCase()));
        const mQuotes = mRfqs.reduce((s, r) => s + ((r.quotes && r.quotes.length > 0) ? r.quotes.length : (r.quotesCount || 0)), 0);
        const mVendors = buyerVendors.filter((v) =>
          v.minorCategories?.some((vm) => vm.toLowerCase() === minor.toLowerCase()) ||
          v.vendorSelectedCategories?.some((vm) => vm.toLowerCase() === minor.toLowerCase())
        ).length;
        return { name: minor, rfqsCount: mRfqs.length, quotesCount: mQuotes, availableVendorsCount: mVendors };
      });
      const growth30 = growthPercentFor(rfqs, 30, cat.majorCategory);
      const rfqs30 = rfqsInWindow(rfqs, 30, 0, cat.majorCategory).length;
      return {
        division: cat.majorCategory,
        categoriesCount: cat.minorCategories.length,
        rfqsCount: divRfqs.length,
        quotesCount,
        growthPercentage: growth30,
        demandStatus: demandStatusFor(rfqs30),
        activeBuyers,
        availableVendorsCount: divVendors.length,
        minorCategories,
      };
    });

    const allCategories: CategorySummaryAllCategory[] = divisions.flatMap((d) =>
      d.minorCategories.map((m) => ({
        categoryName: m.name,
        division: d.division,
        rfqsCount: m.rfqsCount,
        quotesCount: m.quotesCount,
        activeBuyersCount: d.activeBuyers.length,
        availableVendorsCount: m.availableVendorsCount,
      }))
    );

    const topCategories: CategorySummaryTopCategory[] = [...allCategories]
      .sort((a, b) => b.rfqsCount - a.rfqsCount || b.quotesCount - a.quotesCount || a.categoryName.localeCompare(b.categoryName))
      .slice(0, 10)
      .map((item, idx) => ({ rank: idx + 1, ...item }));

    const rfqRecords: CategorySummaryRfqRecord[] = filteredRfqs.map((r) => ({
      id: r.id,
      rfqNumber: r.rfqNumber,
      title: r.title,
      category: r.category,
      division: r.category,
      buyerAccountName: r.buyerAccountName || '',
      status: r.status,
      quotesCount: (r.quotes && r.quotes.length > 0) ? r.quotes.length : (r.quotesCount || 0),
      createdAt: r.createdAt,
    }));

    const quoteRecords: CategorySummaryQuoteRecord[] = extractQuotesFromRfqs(filteredRfqs).map((item) => ({
      rfqId: item.rfq.id,
      rfqNumber: item.rfq.rfqNumber,
      category: item.rfq.category,
      division: item.rfq.category,
      vendorName: item.quote.vendorName,
      vendorId: item.quote.vendorId,
      unitPrice: item.quote.unitPrice,
      totalPrice: item.quote.totalPrice,
      leadTimeDays: item.quote.leadTimeDays,
      complianceStatus: item.quote.complianceStatus,
      createdAt: item.rfq.createdAt,
    }));

    const totalQuotes = rfqRecords.reduce((s, r) => s + r.quotesCount, 0);
    const totalRfqs = filteredRfqs.length;
    const top = topCategories[0] || null;
    return {
      success: true,
      kpi: {
        totalDivisions: divisions.length,
        totalCategories: allCategories.length,
        topRfqCategory: top ? { name: top.categoryName, division: top.division, rfqsCount: top.rfqsCount, quotesCount: top.quotesCount } : null,
        totalRfqs,
        rfqsGrowth: growthPercentFor(rfqs, 30),
        totalQuotes,
        responseRate: totalRfqs > 0 ? Math.round((totalQuotes / totalRfqs) * 1000) / 10 : 0,
      },
      divisions,
      allCategories,
      topCategories,
      rfqRecords,
      quoteRecords,
    };
  }, [rfqs, buyerVendors, taxonomy, startDate, endDate]);

  const summary = apiData || fallbackData;
  const isInitialLoading = isLoadingApi && !apiData && taxonomy.length === 0;
  const rfqsLoading = (isLoadingApi && !apiData) || (isLoadingRFQs && rfqs.length === 0);
  const vendorsLoading = (isLoadingApi && !apiData) || (isLoadingVendors && buyerVendors.length === 0);
  const taxonomyLoading = (isLoadingApi && !apiData) || (isLoadingCategoryTaxonomy && taxonomy.length === 0);

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);

  const handleSort = useCallback((col: SortColumnKey) => {
    setSortColumn((prev) => {
      if (prev === col) {
        setSortDirection((d) => (d === 'asc' ? 'desc' : 'asc'));
        return col;
      }
      setSortDirection(col === 'division' || col === 'actions' ? 'asc' : 'desc');
      return col;
    });
  }, []);

  const handleSaveColumns = useCallback((nextCols: ColumnDef[]) => {
    setColumns(nextCols);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.setItem(COLUMN_STORAGE_KEY, JSON.stringify(nextCols.map((c) => ({ key: c.key, visible: c.visible }))));
      } catch {
        // ignore storage quota errors
      }
    }
    showToast('Column Settings', 'Table column layout updated.', 'info');
  }, [showToast]);

  const handleResetColumns = useCallback(() => {
    setColumns(DEFAULT_COLUMNS);
    if (typeof window !== 'undefined') {
      try {
        window.localStorage.removeItem(COLUMN_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
    showToast('Column Settings', 'Table columns reset to default.', 'info');
  }, [showToast]);

  const handleRefresh = useCallback(() => {
    setRefreshNonce((n) => n + 1);
    addAuditLog('Refreshed Categories & Trends analytics');
  }, [addAuditLog]);

  const filteredDivisions = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    const list = summary.divisions.filter((d) => {
      if (!term) return true;
      if (d.division.toLowerCase().includes(term)) return true;
      if (d.minorCategories.some((m) => m.name.toLowerCase().includes(term))) return true;
      if (d.activeBuyers.some((b) => b.toLowerCase().includes(term))) return true;
      if (buyerVendors.some((v) => doesCategoryMatch(v.majorCategory, d.division) && v.name.toLowerCase().includes(term))) return true;
      return false;
    });

    if (!sortColumn) return list;
    const dir = sortDirection === 'asc' ? 1 : -1;
    return [...list].sort((a, b) => {
      switch (sortColumn) {
        case 'division':
          return dir * a.division.localeCompare(b.division);
        case 'categories':
          return dir * (a.categoriesCount - b.categoriesCount);
        case 'rfqs':
          return dir * (a.rfqsCount - b.rfqsCount);
        case 'quotes':
          return dir * (a.quotesCount - b.quotesCount);
        case 'trend':
          return dir * ((a.growthPercentage ?? -9999) - (b.growthPercentage ?? -9999));
        case 'buyers':
          return dir * (a.activeBuyers.length - b.activeBuyers.length);
        case 'vendors':
          return dir * (a.availableVendorsCount - b.availableVendorsCount);
        case 'actions':
          return dir * a.demandStatus.localeCompare(b.demandStatus);
        default:
          return 0;
      }
    });
  }, [summary.divisions, searchTerm, sortColumn, sortDirection, buyerVendors]);

  const filteredRfqRecords = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return summary.rfqRecords;
    return summary.rfqRecords.filter((r) =>
      r.rfqNumber.toLowerCase().includes(term) ||
      r.title.toLowerCase().includes(term) ||
      r.category.toLowerCase().includes(term) ||
      r.division.toLowerCase().includes(term) ||
      r.buyerAccountName.toLowerCase().includes(term)
    );
  }, [summary.rfqRecords, searchTerm]);

  const filteredQuoteRecords = useMemo(() => {
    const term = searchTerm.trim().toLowerCase();
    if (!term) return summary.quoteRecords;
    return summary.quoteRecords.filter((q) =>
      q.rfqNumber.toLowerCase().includes(term) ||
      q.vendorName.toLowerCase().includes(term) ||
      q.category.toLowerCase().includes(term) ||
      q.division.toLowerCase().includes(term)
    );
  }, [summary.quoteRecords, searchTerm]);

  const selectedDivisionLive = useMemo(() => {
    if (!selectedDivisionDetails) return null;
    return summary.divisions.find((d) => d.division === selectedDivisionDetails.division) || selectedDivisionDetails;
  }, [summary.divisions, selectedDivisionDetails]);

  const divisionDetailRfqs = useMemo(() => {
    if (!selectedDivisionLive) return [];
    return summary.rfqRecords.filter((r) => doesCategoryMatch(r.division || r.category, selectedDivisionLive.division));
  }, [summary.rfqRecords, selectedDivisionLive]);

  const divisionDetailQuotes = useMemo(() => {
    if (!selectedDivisionLive) return [];
    return summary.quoteRecords.filter((q) => doesCategoryMatch(q.division || q.category, selectedDivisionLive.division));
  }, [summary.quoteRecords, selectedDivisionLive]);

  const divisionDetailVendors = useMemo(() => {
    if (!selectedDivisionLive) return [];
    return buyerVendors.filter((v) => doesCategoryMatch(v.majorCategory, selectedDivisionLive.division));
  }, [buyerVendors, selectedDivisionLive]);

  const renderSortIcon = (colKey: SortColumnKey) => {
    if (sortColumn !== colKey) return <ArrowUpDown size={11} className="text-slate-400 opacity-70" />;
    return sortDirection === 'asc'
      ? <ArrowUp size={11} className="text-indigo-600 dark:text-indigo-400" />
      : <ArrowDown size={11} className="text-indigo-600 dark:text-indigo-400" />;
  };

  const renderCell = (colKey: string, item: CategorySummaryDivision, isExpanded: boolean) => {
    switch (colKey) {
      case 'division':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 font-semibold text-slate-900 dark:text-white">
            <div className="flex items-center gap-2">
              <span className="p-0.5 rounded text-slate-400">
                {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              </span>
              <div className="min-w-0">
                <div className="font-bold text-slate-900 dark:text-white text-xs truncate">{item.division}</div>
                <div className="flex items-center gap-1.5 mt-0.5">
                  <span className="text-[10px] text-slate-400 dark:text-gray-500 font-mono">
                    {item.categoriesCount} Categories
                  </span>
                  <span className={`px-1.5 py-0.2 rounded text-[9px] font-extrabold ${demandBadgeClass(item.demandStatus)}`}>
                    {item.demandStatus}
                  </span>
                </div>
              </div>
            </div>
          </td>
        );
      case 'categories':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center font-mono font-bold text-slate-700 dark:text-gray-300">
            {item.categoriesCount}
          </td>
        );
      case 'rfqs':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center font-extrabold text-slate-900 dark:text-white mono text-xs">
            <LoadingValue loading={rfqsLoading}>{item.rfqsCount}</LoadingValue> RFQs
          </td>
        );
      case 'quotes':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center">
            <span className="font-extrabold text-sky-600 dark:text-cyan-400 mono text-xs">
              <LoadingValue loading={rfqsLoading}>{item.quotesCount}</LoadingValue> Quotes
            </span>
            <span className="block text-[10px] text-slate-400 dark:text-gray-500 font-mono">
              {(item.quotesCount / (item.rfqsCount || 1)).toFixed(1)} / RFQ
            </span>
          </td>
        );
      case 'trend':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center">
            <LoadingValue loading={rfqsLoading} size={BADGE_SPINNER_SIZE}>
              <GrowthBadge value={item.growthPercentage} />
            </LoadingValue>
          </td>
        );
      case 'buyers':
        return (
          <td
            key={colKey}
            className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center relative"
            onClick={(e) => e.stopPropagation()}
          >
            <div
              className="inline-block relative"
              onMouseEnter={() => {
                if (item.activeBuyers.length > 0) setHoveredBuyerDivision(item.division);
              }}
              onMouseLeave={() => {
                setHoveredBuyerDivision((prev) => (prev === item.division ? null : prev));
              }}
            >
              <span
                className={`inline-flex items-center px-2.5 py-1 rounded-full text-[11px] font-bold cursor-default ${
                  item.activeBuyers.length > 0
                    ? 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800'
                    : 'bg-slate-100 dark:bg-gray-800 text-slate-500 dark:text-gray-400 border border-slate-200 dark:border-gray-700'
                }`}
              >
                {formatBuyerPillLabel(item.activeBuyers.length)}
              </span>
              {hoveredBuyerDivision === item.division && item.activeBuyers.length > 0 && (
                <div
                  role="tooltip"
                  className="absolute left-1/2 -translate-x-1/2 top-full mt-1.5 z-40 w-64 rounded-xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-700 shadow-xl p-3 text-left"
                >
                  <div className="text-[11px] font-extrabold text-slate-900 dark:text-white mb-1.5">
                    {STRINGS.table.activeEnterpriseBuyers} ({item.activeBuyers.length})
                  </div>
                  <ul className="space-y-1 max-h-48 overflow-y-auto text-[11px] text-slate-700 dark:text-gray-300">
                    {item.activeBuyers.map((buyer) => (
                      <li key={buyer} className="truncate">• {buyer}</li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          </td>
        );
      case 'vendors':
        return (
          <td key={colKey} className="px-3 py-2.5 border-r border-slate-100 dark:border-gray-800/80 text-center font-extrabold text-emerald-600 dark:text-emerald-400 mono text-xs">
            <LoadingValue loading={vendorsLoading}>{item.availableVendorsCount}</LoadingValue> Vendors
          </td>
        );
      case 'actions':
        return (
          <td key={colKey} className="px-3 py-2.5 text-right" onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              onClick={() => {
                setSelectedDivisionDetails(item);
                setCategoryDetailTab('rfqs');
                addAuditLog(`Inspected category summary details for ${item.division}`);
              }}
              className="btn btn-secondary btn-sm text-[10px] font-semibold cursor-pointer hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950 dark:hover:text-indigo-300"
            >
              {STRINGS.table.details}
            </button>
          </td>
        );
      default:
        return null;
    }
  };

  return (
    <div className="space-y-5 animate-fade-in pb-10">
      {/* Top 5 Clickable KPI Buttons */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
        <button
          type="button"
          onClick={() => {
            setSelectedKpiModal('divisions');
            addAuditLog('Opened Total Division KPI breakdown');
          }}
          className="text-left glass-panel p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs flex flex-col justify-between hover:border-indigo-500/50 hover:shadow-md transition-all cursor-pointer group"
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
            {STRINGS.kpi.totalDivision}
          </span>
          <div className="mt-2">
            <div className="text-2xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={taxonomyLoading} size={KPI_SPINNER_SIZE}>{summary.kpi.totalDivisions}</LoadingValue>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">{STRINGS.kpi.activeDivisions}</div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setSelectedKpiModal('categories');
            addAuditLog('Opened Total Categories KPI breakdown');
          }}
          className="text-left glass-panel p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs flex flex-col justify-between hover:border-indigo-500/50 hover:shadow-md transition-all cursor-pointer group"
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
            {STRINGS.kpi.totalCategories}
          </span>
          <div className="mt-2">
            <div className="text-2xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={taxonomyLoading} size={KPI_SPINNER_SIZE}>{summary.kpi.totalCategories}</LoadingValue>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">{STRINGS.kpi.acrossAllSegments}</div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setSelectedKpiModal('topCategories');
            addAuditLog('Opened Top 10 RFQ Categories KPI breakdown');
          }}
          className="text-left glass-panel p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs flex flex-col justify-between hover:border-sky-500/50 hover:shadow-md transition-all cursor-pointer group"
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-sky-600 dark:group-hover:text-cyan-400">
            {STRINGS.kpi.topRfqCategory}
          </span>
          <div className="mt-2">
            <div className="text-base font-black text-slate-900 dark:text-white uppercase truncate" title={summary.kpi.topRfqCategory?.name || EMPTY_VALUE}>
              <LoadingValue loading={rfqsLoading} size={KPI_SPINNER_SIZE}>
                {summary.kpi.topRfqCategory?.name || EMPTY_VALUE}
              </LoadingValue>
            </div>
            <div className="mt-1">
              <span className="inline-block px-2 py-0.5 rounded-md bg-sky-50 dark:bg-sky-950/60 text-sky-700 dark:text-cyan-300 border border-sky-200 dark:border-sky-800 text-[10px] font-bold mono">
                {summary.kpi.topRfqCategory?.rfqsCount ?? 0} RFQs
              </span>
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setSelectedKpiModal('rfqs');
            addAuditLog('Opened RFQ Raised KPI breakdown');
          }}
          className="text-left glass-panel p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs flex flex-col justify-between hover:border-indigo-500/50 hover:shadow-md transition-all cursor-pointer group"
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-indigo-600 dark:group-hover:text-indigo-400">
            {STRINGS.kpi.rfqRaised}
          </span>
          <div className="mt-2">
            <div className="text-2xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={rfqsLoading} size={KPI_SPINNER_SIZE}>{summary.kpi.totalRfqs}</LoadingValue>
            </div>
            <div className="mt-0.5">
              <LoadingValue loading={rfqsLoading} size={BADGE_SPINNER_SIZE}>
                <GrowthBadge value={summary.kpi.rfqsGrowth} />
              </LoadingValue>
            </div>
          </div>
        </button>

        <button
          type="button"
          onClick={() => {
            setSelectedKpiModal('quotes');
            addAuditLog('Opened Quote Submitted KPI breakdown');
          }}
          className="text-left glass-panel p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs flex flex-col justify-between col-span-2 sm:col-span-1 hover:border-emerald-500/50 hover:shadow-md transition-all cursor-pointer group"
        >
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400 dark:text-gray-500 group-hover:text-emerald-600 dark:group-hover:text-emerald-400">
            {STRINGS.kpi.quoteSubmitted}
          </span>
          <div className="mt-2">
            <div className="text-2xl font-black text-slate-900 dark:text-white mono">
              <LoadingValue loading={rfqsLoading} size={KPI_SPINNER_SIZE}>{summary.kpi.totalQuotes}</LoadingValue>
            </div>
            <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
              {STRINGS.kpi.responseRate} {summary.kpi.responseRate}%
            </div>
          </div>
        </button>
      </div>

      {/* Unified Single-Row Toolbar + Excel-Style Table */}
      <div className="glass-panel p-4 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-xs space-y-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[240px]">
            <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder={STRINGS.toolbar.searchPlaceholder}
              aria-label={STRINGS.toolbar.searchPlaceholder}
              className="w-full h-10 pl-9 pr-3 rounded-xl border border-slate-200 dark:border-gray-800 text-xs font-medium bg-slate-50 dark:bg-gray-950 text-slate-900 dark:text-white focus:outline-none focus:border-indigo-500"
            />
          </div>

          <label className="flex items-center gap-2 h-10 px-3 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 text-xs">
            <Calendar size={14} className="text-slate-400 shrink-0" />
            <span className="text-[10px] font-bold text-slate-500 whitespace-nowrap">{STRINGS.toolbar.startDateLabel}</span>
            <input
              type="date"
              aria-label={STRINGS.toolbar.startDateLabel}
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="bg-transparent text-xs font-medium text-slate-900 dark:text-white focus:outline-none"
            />
          </label>

          <label className="flex items-center gap-2 h-10 px-3 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 text-xs">
            <Calendar size={14} className="text-slate-400 shrink-0" />
            <span className="text-[10px] font-bold text-slate-500 whitespace-nowrap">{STRINGS.toolbar.endDateLabel}</span>
            <input
              type="date"
              aria-label={STRINGS.toolbar.endDateLabel}
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="bg-transparent text-xs font-medium text-slate-900 dark:text-white focus:outline-none"
            />
          </label>

          <button
            type="button"
            onClick={handleRefresh}
            aria-label={STRINGS.toolbar.refreshLabel}
            title={STRINGS.toolbar.refreshLabel}
            className="h-10 w-10 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 text-slate-600 dark:text-gray-300 hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/60 flex items-center justify-center transition-colors cursor-pointer"
          >
            <RefreshCw size={15} className={isLoadingApi ? 'animate-spin' : ''} />
          </button>

          <button
            type="button"
            onClick={() => setShowColumnSettings(true)}
            aria-label={STRINGS.toolbar.columnSettingsLabel}
            title={STRINGS.toolbar.columnSettingsLabel}
            className="h-10 w-10 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 text-slate-600 dark:text-gray-300 hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/60 flex items-center justify-center transition-colors cursor-pointer"
          >
            <Settings size={15} />
          </button>
        </div>

        {/* Excel-Style Sortable Table */}
        <div className="overflow-x-auto rounded-xl border border-slate-200 dark:border-gray-800">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="border-b border-slate-200 dark:border-gray-800 bg-slate-50 dark:bg-gray-950 text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                {visibleColumns.map((col, idx) => {
                  const colKey = col.key as SortColumnKey;
                  const alignClass =
                    colKey === 'division'
                      ? 'text-left'
                      : colKey === 'actions'
                      ? 'text-right'
                      : 'text-center';
                  return (
                    <th
                      key={col.key}
                      className={`px-3 py-2.5 ${idx < visibleColumns.length - 1 ? 'border-r border-slate-200 dark:border-gray-800' : ''} ${alignClass}`}
                    >
                      <button
                        type="button"
                        onClick={() => handleSort(colKey)}
                        className={`inline-flex items-center gap-1 font-bold uppercase tracking-wider hover:text-indigo-600 dark:hover:text-indigo-400 cursor-pointer ${
                          colKey === 'actions' ? 'ml-auto' : ''
                        }`}
                      >
                        <span>{col.label}</span>
                        {renderSortIcon(colKey)}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-200 dark:divide-gray-800">
              {filteredDivisions.length === 0 &&
                (isInitialLoading || (taxonomyLoading && summary.divisions.length === 0) ? (
                  <LoadingTableRow colSpan={visibleColumns.length} message={LOADING.messages.categories} />
                ) : (
                  <tr>
                    <td colSpan={visibleColumns.length} className="p-6 text-center text-slate-400 dark:text-gray-500">
                      {summary.divisions.length === 0
                        ? categoryTaxonomyError || UI_STRINGS.buyerProfile.taxonomyEmpty
                        : STRINGS.table.noMatches}
                    </td>
                  </tr>
                ))}

              {filteredDivisions.map((item) => {
                const isExpanded = expandedMajor[item.division] || false;
                return (
                  <React.Fragment key={item.division}>
                    <tr
                      onClick={() =>
                        setExpandedMajor((prev) => ({ ...prev, [item.division]: !prev[item.division] }))
                      }
                      className="hover:bg-slate-50/90 dark:hover:bg-gray-900/60 transition-colors cursor-pointer"
                    >
                      {visibleColumns.map((col) => renderCell(col.key, item, isExpanded))}
                    </tr>

                    {isExpanded && (
                      <tr className="bg-indigo-50/20 dark:bg-indigo-950/20 border-b border-indigo-100 dark:border-indigo-900/30">
                        <td colSpan={visibleColumns.length} className="p-4 space-y-2.5">
                          <div className="flex items-center justify-between">
                            <span className="text-[10px] font-extrabold uppercase tracking-wider text-indigo-700 dark:text-indigo-300">
                              Categories in {item.division} ({item.minorCategories.length})
                            </span>
                          </div>
                          <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
                            {item.minorCategories.map((minor) => (
                              <div
                                key={minor.name}
                                className="p-2 rounded-lg bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 text-[11px] flex items-center justify-between gap-2"
                              >
                                <span className="font-semibold text-slate-800 dark:text-gray-200 truncate" title={minor.name}>
                                  {minor.name}
                                </span>
                                <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10px]">
                                  <span className="font-bold text-indigo-600 dark:text-indigo-400">{minor.rfqsCount} RFQs</span>
                                  <span className="text-slate-300">·</span>
                                  <span className="font-bold text-sky-600 dark:text-cyan-400">{minor.quotesCount} Quotes</span>
                                  <span className="text-slate-300">·</span>
                                  <span className="font-bold text-emerald-600 dark:text-emerald-400">{minor.availableVendorsCount} Vendors</span>
                                </div>
                              </div>
                            ))}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* Column Settings Modal (Reused Drag-and-Drop Popup) */}
      <ColumnSettingsPopup
        isOpen={showColumnSettings}
        onClose={() => setShowColumnSettings(false)}
        columns={columns}
        onSave={handleSaveColumns}
        onReset={handleResetColumns}
        title={STRINGS.modals.columnSettingsTitle}
      />

      {/* Top 5 KPI Popups (Outside-click + Escape auto-close) */}
      {selectedKpiModal === 'divisions' && (
        <ModalOverlay
          onClose={() => setSelectedKpiModal(null)}
          icon={<Layers className="text-indigo-600 dark:text-indigo-400" size={20} />}
          title={`${STRINGS.modals.divisionsTitle} (${summary.kpi.totalDivisions})`}
          subtitle={STRINGS.modals.divisionsSubtitle}
          closeLabel={STRINGS.modals.close}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                  <th className="p-2.5">Division Name</th>
                  <th className="p-2.5 text-center">Categories Count</th>
                  <th className="p-2.5 text-center">RFQs Raised</th>
                  <th className="p-2.5 text-center">Quotes Submitted</th>
                  <th className="p-2.5 text-center">Active Buyers</th>
                  <th className="p-2.5 text-center">Available Vendors</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {summary.divisions.map((div) => (
                  <tr key={div.division} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                    <td className="p-2.5 font-bold text-slate-900 dark:text-white">{div.division}</td>
                    <td className="p-2.5 text-center font-mono">{div.categoriesCount}</td>
                    <td className="p-2.5 text-center font-mono font-bold text-indigo-600 dark:text-indigo-400">{div.rfqsCount} RFQs</td>
                    <td className="p-2.5 text-center font-mono font-bold text-sky-600 dark:text-cyan-400">{div.quotesCount} Quotes</td>
                    <td className="p-2.5 text-center font-mono">{formatBuyerPillLabel(div.activeBuyers.length)}</td>
                    <td className="p-2.5 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">{div.availableVendorsCount} Vendors</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ModalOverlay>
      )}

      {selectedKpiModal === 'categories' && (
        <ModalOverlay
          onClose={() => setSelectedKpiModal(null)}
          icon={<Layers className="text-indigo-600 dark:text-indigo-400" size={20} />}
          title={`${STRINGS.modals.categoriesTitle} (${summary.kpi.totalCategories})`}
          subtitle={STRINGS.modals.categoriesSubtitle}
          closeLabel={STRINGS.modals.close}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                  <th className="p-2.5">Category Name</th>
                  <th className="p-2.5">Parent Division</th>
                  <th className="p-2.5 text-center">RFQs Raised</th>
                  <th className="p-2.5 text-center">Quotes Submitted</th>
                  <th className="p-2.5 text-center">Available Vendors</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {summary.allCategories.map((cat) => (
                  <tr key={`${cat.division}-${cat.categoryName}`} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                    <td className="p-2.5 font-bold text-slate-900 dark:text-white">{cat.categoryName}</td>
                    <td className="p-2.5 text-slate-600 dark:text-gray-300">{cat.division}</td>
                    <td className="p-2.5 text-center font-mono font-bold text-indigo-600 dark:text-indigo-400">{cat.rfqsCount} RFQs</td>
                    <td className="p-2.5 text-center font-mono font-bold text-sky-600 dark:text-cyan-400">{cat.quotesCount} Quotes</td>
                    <td className="p-2.5 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">{cat.availableVendorsCount} Vendors</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ModalOverlay>
      )}

      {selectedKpiModal === 'topCategories' && (
        <ModalOverlay
          onClose={() => setSelectedKpiModal(null)}
          icon={<TrendingUp className="text-sky-600 dark:text-cyan-400" size={20} />}
          title={STRINGS.modals.topCategoriesTitle}
          subtitle={STRINGS.modals.topCategoriesSubtitle}
          closeLabel={STRINGS.modals.close}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                  <th className="p-2.5 text-center">Rank</th>
                  <th className="p-2.5">Category Name</th>
                  <th className="p-2.5">Division</th>
                  <th className="p-2.5 text-center">RFQs Raised</th>
                  <th className="p-2.5 text-center">Quotes Submitted</th>
                  <th className="p-2.5 text-center">Active Buyers</th>
                  <th className="p-2.5 text-center">Available Vendors</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {summary.topCategories.map((cat) => (
                  <tr key={`${cat.rank}-${cat.categoryName}`} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                    <td className="p-2.5 text-center font-mono font-black text-slate-700 dark:text-gray-200">{cat.rank}</td>
                    <td className="p-2.5 font-bold text-slate-900 dark:text-white">{cat.categoryName}</td>
                    <td className="p-2.5 text-slate-600 dark:text-gray-300">{cat.division}</td>
                    <td className="p-2.5 text-center font-mono font-bold text-indigo-600 dark:text-indigo-400">{cat.rfqsCount} RFQs</td>
                    <td className="p-2.5 text-center font-mono font-bold text-sky-600 dark:text-cyan-400">{cat.quotesCount} Quotes</td>
                    <td className="p-2.5 text-center font-mono">{formatBuyerPillLabel(cat.activeBuyersCount)}</td>
                    <td className="p-2.5 text-center font-mono font-bold text-emerald-600 dark:text-emerald-400">{cat.availableVendorsCount} Vendors</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </ModalOverlay>
      )}

      {selectedKpiModal === 'rfqs' && (
        <ModalOverlay
          onClose={() => setSelectedKpiModal(null)}
          icon={<FileText className="text-indigo-600 dark:text-indigo-400" size={20} />}
          title={`${STRINGS.modals.rfqsTitle} (${filteredRfqRecords.length})`}
          subtitle={STRINGS.modals.rfqsSubtitle}
          closeLabel={STRINGS.modals.closeBreakdown}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                  <th className="p-2.5">RFQ Number</th>
                  <th className="p-2.5">Title &amp; Category</th>
                  <th className="p-2.5">Buyer</th>
                  <th className="p-2.5 text-center">Status</th>
                  <th className="p-2.5 text-center">Quotes</th>
                  <th className="p-2.5 text-right">Created</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {filteredRfqRecords.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-slate-400">No RFQs match the active filters.</td>
                  </tr>
                ) : (
                  filteredRfqRecords.map((rfq) => (
                    <tr key={rfq.id || rfq.rfqNumber} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                      <td className="p-2.5 font-mono font-bold">
                        <Link
                          href={`${basePath}/rfq-details?rfq=${encodeURIComponent(rfq.rfqNumber)}`}
                          className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                        >
                          {rfq.rfqNumber} <ExternalLink size={11} />
                        </Link>
                      </td>
                      <td className="p-2.5">
                        <span className="font-semibold text-slate-900 dark:text-white block truncate max-w-[220px]">{rfq.title}</span>
                        <span className="text-[10px] text-slate-400">{rfq.category}</span>
                      </td>
                      <td className="p-2.5 font-medium">{rfq.buyerAccountName || EMPTY_VALUE}</td>
                      <td className="p-2.5 text-center">
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600 dark:text-indigo-300">
                          {rfq.status}
                        </span>
                      </td>
                      <td className="p-2.5 text-center font-mono font-bold text-sky-600">{rfq.quotesCount}</td>
                      <td className="p-2.5 text-right text-slate-400 font-mono text-[11px]">
                        {rfq.createdAt ? new Date(rfq.createdAt).toLocaleDateString() : EMPTY_VALUE}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </ModalOverlay>
      )}

      {selectedKpiModal === 'quotes' && (
        <ModalOverlay
          onClose={() => setSelectedKpiModal(null)}
          icon={<Tag className="text-sky-600 dark:text-cyan-400" size={20} />}
          title={`${STRINGS.modals.quotesTitle} (${filteredQuoteRecords.length})`}
          subtitle={STRINGS.modals.quotesSubtitle}
          closeLabel={STRINGS.modals.closeBreakdown}
        >
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead>
                <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                  <th className="p-2.5">RFQ Number</th>
                  <th className="p-2.5">Supplier Name</th>
                  <th className="p-2.5 text-right">Unit Price</th>
                  <th className="p-2.5 text-right">Total Price</th>
                  <th className="p-2.5 text-center">Lead Time</th>
                  <th className="p-2.5 text-center">Compliance</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                {filteredQuoteRecords.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-slate-400">No submitted quotes match the active filters.</td>
                  </tr>
                ) : (
                  filteredQuoteRecords.map((item, qIdx) => (
                    <tr key={`${item.rfqNumber}-${qIdx}`} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                      <td className="p-2.5 font-mono font-bold">
                        <Link
                          href={`${basePath}/rfq-details?rfq=${encodeURIComponent(item.rfqNumber)}`}
                          className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                        >
                          {item.rfqNumber} <ExternalLink size={11} />
                        </Link>
                      </td>
                      <td className="p-2.5 font-semibold text-slate-900 dark:text-white">{item.vendorName || EMPTY_VALUE}</td>
                      <td className="p-2.5 text-right font-mono text-slate-700 dark:text-gray-300">{formatAmountOrDash(item.unitPrice)}</td>
                      <td className="p-2.5 text-right font-mono font-bold text-emerald-600 dark:text-emerald-400">{formatAmountOrDash(item.totalPrice)}</td>
                      <td className="p-2.5 text-center font-mono">{item.leadTimeDays != null ? `${item.leadTimeDays} Days` : EMPTY_VALUE}</td>
                      <td className="p-2.5 text-center">
                        <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600">
                          {item.complianceStatus || EMPTY_VALUE}
                        </span>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </ModalOverlay>
      )}

      {/* Division Details Modal (Outside-click + Escape auto-close) */}
      {selectedDivisionLive && (
        <ModalOverlay
          onClose={() => setSelectedDivisionDetails(null)}
          maxWidthClass="max-w-5xl"
          icon={
            <div className="w-10 h-10 rounded-xl bg-indigo-500/10 text-indigo-600 dark:text-indigo-400 flex items-center justify-center font-black">
              <Package size={22} />
            </div>
          }
          title={selectedDivisionLive.division}
          subtitle={`${selectedDivisionLive.categoriesCount} Categories · ${selectedDivisionLive.demandStatus}`}
          closeLabel={STRINGS.modals.closeDetails}
        >
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
            <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] font-bold text-slate-400 uppercase">RFQs in Scope</span>
              <p className="text-base font-black text-slate-900 dark:text-white mono mt-0.5">{selectedDivisionLive.rfqsCount}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] font-bold text-slate-400 uppercase">Quotes Received</span>
              <p className="text-base font-black text-sky-600 dark:text-cyan-400 mono mt-0.5">{selectedDivisionLive.quotesCount}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] font-bold text-slate-400 uppercase">Active Buyers</span>
              <p className="text-base font-black text-purple-600 dark:text-purple-400 mono mt-0.5">{selectedDivisionLive.activeBuyers.length}</p>
            </div>
            <div className="p-2.5 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800">
              <span className="text-[10px] font-bold text-slate-400 uppercase">Available Vendors</span>
              <p className="text-base font-black text-emerald-600 dark:text-emerald-400 mono mt-0.5">{selectedDivisionLive.availableVendorsCount}</p>
            </div>
          </div>

          <div className="flex flex-wrap border-b border-slate-200 dark:border-gray-800 gap-4 text-xs font-extrabold">
            <button
              type="button"
              onClick={() => setCategoryDetailTab('rfqs')}
              className={`py-2.5 border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
                categoryDetailTab === 'rfqs' ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <FileText size={14} /> Relevant RFQs ({divisionDetailRfqs.length})
            </button>
            <button
              type="button"
              onClick={() => setCategoryDetailTab('quotes')}
              className={`py-2.5 border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
                categoryDetailTab === 'quotes' ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Tag size={14} /> Quotes &amp; Pricing ({divisionDetailQuotes.length})
            </button>
            <button
              type="button"
              onClick={() => setCategoryDetailTab('buyers')}
              className={`py-2.5 border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
                categoryDetailTab === 'buyers' ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Users size={14} /> Enterprise Buyers ({selectedDivisionLive.activeBuyers.length})
            </button>
            <button
              type="button"
              onClick={() => setCategoryDetailTab('vendors')}
              className={`py-2.5 border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
                categoryDetailTab === 'vendors' ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Building size={14} /> Available Suppliers ({selectedDivisionLive.availableVendorsCount})
            </button>
            <button
              type="button"
              onClick={() => setCategoryDetailTab('minors')}
              className={`py-2.5 border-b-2 transition-all cursor-pointer flex items-center gap-1.5 ${
                categoryDetailTab === 'minors' ? 'border-indigo-600 text-indigo-600 dark:text-indigo-400' : 'border-transparent text-slate-500 hover:text-slate-900 dark:hover:text-white'
              }`}
            >
              <Layers size={14} /> Categories ({selectedDivisionLive.minorCategories.length})
            </button>
          </div>

          {categoryDetailTab === 'rfqs' && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                    <th className="p-2.5">RFQ Number</th>
                    <th className="p-2.5">Title &amp; Specification</th>
                    <th className="p-2.5">Buyer Account</th>
                    <th className="p-2.5 text-center">Status</th>
                    <th className="p-2.5 text-center">Quotes</th>
                    <th className="p-2.5 text-right">Created Date</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {divisionDetailRfqs.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-slate-400">
                        No RFQs raised under {selectedDivisionLive.division} yet.
                      </td>
                    </tr>
                  ) : (
                    divisionDetailRfqs.map((rfq) => (
                      <tr key={rfq.id || rfq.rfqNumber} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                        <td className="p-2.5 font-mono font-bold">
                          <Link
                            href={`${basePath}/rfq-details?rfq=${encodeURIComponent(rfq.rfqNumber)}`}
                            className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                          >
                            {rfq.rfqNumber} <ExternalLink size={11} />
                          </Link>
                        </td>
                        <td className="p-2.5 font-semibold text-slate-900 dark:text-white">{rfq.title}</td>
                        <td className="p-2.5 font-medium">{rfq.buyerAccountName || EMPTY_VALUE}</td>
                        <td className="p-2.5 text-center">
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-indigo-50 dark:bg-indigo-950/60 text-indigo-600">
                            {rfq.status}
                          </span>
                        </td>
                        <td className="p-2.5 text-center font-mono font-bold text-sky-600">{rfq.quotesCount}</td>
                        <td className="p-2.5 text-right font-mono text-slate-400 text-[11px]">
                          {rfq.createdAt ? new Date(rfq.createdAt).toLocaleDateString() : EMPTY_VALUE}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {categoryDetailTab === 'quotes' && (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                    <th className="p-2.5">RFQ Number</th>
                    <th className="p-2.5">Vendor Name</th>
                    <th className="p-2.5 text-right">Unit Price</th>
                    <th className="p-2.5 text-right">Total Price</th>
                    <th className="p-2.5 text-center">Lead Time</th>
                    <th className="p-2.5 text-center">Compliance</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                  {divisionDetailQuotes.length === 0 ? (
                    <tr>
                      <td colSpan={6} className="p-6 text-center text-slate-400">
                        No supplier quotations received for this division yet.
                      </td>
                    </tr>
                  ) : (
                    divisionDetailQuotes.map((item, idx) => (
                      <tr key={`${item.rfqNumber}-${idx}`} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                        <td className="p-2.5 font-mono font-bold">
                          <Link
                            href={`${basePath}/rfq-details?rfq=${encodeURIComponent(item.rfqNumber)}`}
                            className="text-indigo-600 dark:text-indigo-400 hover:underline inline-flex items-center gap-1"
                          >
                            {item.rfqNumber} <ExternalLink size={11} />
                          </Link>
                        </td>
                        <td className="p-2.5 font-semibold text-slate-900 dark:text-white">{item.vendorName || EMPTY_VALUE}</td>
                        <td className="p-2.5 text-right font-mono text-slate-700 dark:text-gray-300">{formatAmountOrDash(item.unitPrice)}</td>
                        <td className="p-2.5 text-right font-mono font-bold text-emerald-600 dark:text-emerald-400">{formatAmountOrDash(item.totalPrice)}</td>
                        <td className="p-2.5 text-center font-mono">{item.leadTimeDays != null ? `${item.leadTimeDays} Days` : EMPTY_VALUE}</td>
                        <td className="p-2.5 text-center">
                          <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-600">
                            {item.complianceStatus || EMPTY_VALUE}
                          </span>
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}

          {categoryDetailTab === 'buyers' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3">
              {selectedDivisionLive.activeBuyers.length === 0 ? (
                <div className="col-span-3 p-6 text-center text-slate-400">
                  No active buyers have issued RFQs for this division yet.
                </div>
              ) : (
                selectedDivisionLive.activeBuyers.map((buyerName) => (
                  <div key={buyerName} className="p-3.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-950/50 flex items-center justify-between">
                    <CompanyHoverTooltip name={buyerName} type="buyer" className="font-extrabold text-xs text-slate-900 dark:text-white" />
                    <span className="px-2 py-0.5 rounded text-[9px] font-bold bg-purple-50 dark:bg-purple-950/60 text-purple-600">
                      Active Buyer
                    </span>
                  </div>
                ))
              )}
            </div>
          )}

          {categoryDetailTab === 'vendors' && (
            <div className="space-y-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-600 dark:text-gray-300">
                  Total available vendors in <strong className="text-slate-900 dark:text-white">{selectedDivisionLive.division}</strong>:{' '}
                  <strong className="text-emerald-600 dark:text-emerald-400 mono">{selectedDivisionLive.availableVendorsCount}</strong>
                </span>
                <Link
                  href={`${basePath}/sellers-directory`}
                  className="text-indigo-600 dark:text-indigo-400 font-bold hover:underline inline-flex items-center gap-1"
                >
                  Open Vendor Directory <ExternalLink size={12} />
                </Link>
              </div>
              {divisionDetailVendors.length > 0 && (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-bold uppercase text-slate-500">
                        <th className="p-2.5">Supplier Name</th>
                        <th className="p-2.5 text-center">Score</th>
                        <th className="p-2.5">Contact Person</th>
                        <th className="p-2.5">Phone / Email</th>
                        <th className="p-2.5">Location</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                      {divisionDetailVendors.map((vendor) => (
                        <tr key={vendor.id} className="hover:bg-slate-50/50 dark:hover:bg-gray-950/50">
                          <td className="p-2.5 font-bold text-slate-900 dark:text-white">{vendor.name}</td>
                          <td className="p-2.5 text-center font-mono font-bold text-emerald-600">★ {formatRating(vendor.rating)}</td>
                          <td className="p-2.5 text-slate-700 dark:text-gray-300">{formatContactPerson(vendor.contactPerson)}</td>
                          <td className="p-2.5 font-mono text-[11px] text-slate-500">{formatContactInfo(vendor.phone, vendor.email)}</td>
                          <td className="p-2.5 text-slate-600 dark:text-gray-400">{formatLocation(vendor.city, vendor.state)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}

          {categoryDetailTab === 'minors' && (
            <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-2">
              {selectedDivisionLive.minorCategories.map((minor) => (
                <div
                  key={minor.name}
                  className="p-2.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 flex items-center justify-between gap-2"
                >
                  <span className="text-xs font-semibold text-slate-900 dark:text-white truncate" title={minor.name}>
                    {minor.name}
                  </span>
                  <div className="flex items-center gap-1.5 text-[10px] font-bold mono shrink-0">
                    <span className="text-indigo-600 dark:text-indigo-400">{minor.rfqsCount} RFQs</span>
                    <span className="text-emerald-600 dark:text-emerald-400">{minor.availableVendorsCount} Vendors</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </ModalOverlay>
      )}
    </div>
  );
}
