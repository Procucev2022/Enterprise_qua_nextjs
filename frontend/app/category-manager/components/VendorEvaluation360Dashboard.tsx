'use client';

import React, { useState, useEffect, useMemo, useCallback } from 'react';
import {
  Search,
  Filter,
  RefreshCw,
  Download,
  Settings,
  X,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  ExternalLink,
  ChevronLeft,
  ChevronRight,
  CheckCircle2,
  Clock,
  FileText,
  Radar,
} from 'lucide-react';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  LOADING_INDICATOR_SIZES,
  USER_PREFERENCE_KEYS,
  VENDOR_EVALUATION_360_DEFAULT_COLUMNS,
  VENDOR_EVALUATION_360_STATUS_FILTER_OPTIONS,
} from '@/lib/constants';
import { deleteUserPreference, getUserPreference, saveUserPreference } from '@/lib/userPreferencesClient';
import { LoadingValue } from '@/app/components/LoadingIndicators';
import {
  exportVendorEvaluation360Csv,
  fetchVendorEvaluation360Requests,
  markEvaluationsAsSeen,
} from '@/lib/vendorEvaluation360Client';
import type { VendorEvaluation360Record, VendorEvaluation360Summary } from '@/lib/types';
import ColumnSettingsPopup, { type ColumnDef } from './ColumnSettingsPopup';
import VendorEvaluation360DetailModal from './VendorEvaluation360DetailModal';

const COL_PREF_KEY = USER_PREFERENCE_KEYS.VENDOR_EVALUATION_360_COLUMNS;
const ITEMS_PER_PAGE = 10;

type SortField =
  | 'vendorName'
  | 'buyerCompanyName'
  | 'vendorEmail'
  | 'majorCategory'
  | 'evaluationStatus'
  | 'overallScore'
  | 'documentsCount'
  | 'requestedAt';

function toTimestampMs(iso?: string | null): number {
  if (!iso) return 0;
  const ms = new Date(iso).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function formatDateShort(iso?: string | null): string {
  if (!iso) return UI_STRINGS.dataLoad.emptyCell;
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return UI_STRINGS.dataLoad.emptyCell;
  return date.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function SortIcon({
  field,
  activeField,
  sortOrder,
}: {
  field: SortField;
  activeField: SortField;
  sortOrder: 'asc' | 'desc';
}) {
  if (activeField !== field) {
    return <ArrowUpDown size={12} className="ml-1 text-slate-400 opacity-60 shrink-0" />;
  }
  return sortOrder === 'asc' ? (
    <ArrowUp size={12} className="ml-1 text-indigo-600 dark:text-indigo-400 shrink-0" />
  ) : (
    <ArrowDown size={12} className="ml-1 text-indigo-600 dark:text-indigo-400 shrink-0" />
  );
}

export default function VendorEvaluation360Dashboard() {
  const strings = UI_STRINGS.actionCenter.vendorEvaluation360;
  const emptyCell = UI_STRINGS.dataLoad.emptyCell;

  const [records, setRecords] = useState<VendorEvaluation360Record[]>([]);
  const [summary, setSummary] = useState<VendorEvaluation360Summary | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isRefreshing, setIsRefreshing] = useState<boolean>(false);

  // Filters
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'completed' | 'pending'>('all');
  const [docsFilter, setDocsFilter] = useState<'all' | 'with_docs' | 'no_docs'>('all');
  const [showDateDrawer, setShowDateDrawer] = useState<boolean>(false);
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');

  // Sorting (default: newest date descending)
  const [sortField, setSortField] = useState<SortField>('requestedAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');

  // Column settings
  const [columns, setColumns] = useState<ColumnDef[]>(VENDOR_EVALUATION_360_DEFAULT_COLUMNS);
  const [showColumnSettings, setShowColumnSettings] = useState<boolean>(false);

  // Pagination & Detail modal
  const [currentPage, setCurrentPage] = useState<number>(1);
  const [selectedRecord, setSelectedRecord] = useState<VendorEvaluation360Record | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void getUserPreference<ColumnDef[]>(COL_PREF_KEY).then((saved) => {
      if (!cancelled && Array.isArray(saved) && saved.length > 0) {
        setColumns(saved);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const loadData = useCallback(async (refreshing = false) => {
    if (refreshing) setIsRefreshing(true);
    setLoadError(null);
    try {
      const res = await fetchVendorEvaluation360Requests();
      setRecords(res.records);
      setSummary(res.summary);
      setLoadError(res.error ?? null);
      if (!res.error && typeof markEvaluationsAsSeen === 'function') {
        void markEvaluationsAsSeen(res.records, res.summary);
      }
    } finally {
      setIsLoading(false);
      if (refreshing) setIsRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void loadData(false);
  }, [loadData]);

  const handleSort = useCallback((field: SortField) => {
    setSortField((prev) => {
      if (prev === field) {
        setSortOrder((o) => (o === 'asc' ? 'desc' : 'asc'));
        return prev;
      }
      setSortOrder(field === 'requestedAt' || field === 'overallScore' ? 'desc' : 'asc');
      return field;
    });
  }, []);

  const filteredAndSortedRecords = useMemo(() => {
    let list = [...records];

    if (statusFilter === 'completed') {
      list = list.filter((r) => r.hasEvaluation);
    } else if (statusFilter === 'pending') {
      list = list.filter((r) => !r.hasEvaluation);
    }

    if (docsFilter === 'with_docs') {
      list = list.filter((r) => r.documentsCount > 0);
    } else if (docsFilter === 'no_docs') {
      list = list.filter((r) => r.documentsCount === 0);
    }

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter((r) =>
        [
          r.vendorName,
          r.vendorEmail,
          r.vendorPhone,
          r.vendorCode,
          r.contactPerson,
          r.majorCategory,
          r.buyerName,
          r.buyerCompanyName,
          r.buyerEmail,
          r.buyerId,
          r.evaluationGradeStatus,
        ]
          .filter(Boolean)
          .some((val) => String(val).toLowerCase().includes(q))
      );
    }

    if (startDate) {
      const startMs = new Date(startDate).getTime();
      if (Number.isFinite(startMs)) {
        list = list.filter((r) => toTimestampMs(r.latestActivityAt || r.requestedAt) >= startMs);
      }
    }
    if (endDate) {
      const endMs = new Date(endDate).getTime() + 86400000;
      if (Number.isFinite(endMs)) {
        list = list.filter((r) => toTimestampMs(r.latestActivityAt || r.requestedAt) <= endMs);
      }
    }

    list.sort((a, b) => {
      let cmp = 0;
      if (sortField === 'requestedAt') {
        const aTime = toTimestampMs(a.latestActivityAt || a.requestedAt);
        const bTime = toTimestampMs(b.latestActivityAt || b.requestedAt);
        cmp = aTime - bTime;
      } else if (sortField === 'overallScore') {
        cmp = (a.overallScore ?? -1) - (b.overallScore ?? -1);
      } else if (sortField === 'documentsCount') {
        cmp = a.documentsCount - b.documentsCount;
      } else if (sortField === 'buyerCompanyName') {
        const aBuyer = (a.buyerCompanyName || a.buyerName || a.buyerEmail || '').toLowerCase();
        const bBuyer = (b.buyerCompanyName || b.buyerName || b.buyerEmail || '').toLowerCase();
        cmp = aBuyer.localeCompare(bBuyer);
      } else {
        const aVal = String(a[sortField] || '').toLowerCase();
        const bVal = String(b[sortField] || '').toLowerCase();
        cmp = aVal.localeCompare(bVal);
      }
      return sortOrder === 'asc' ? cmp : -cmp;
    });

    return list;
  }, [records, statusFilter, docsFilter, searchQuery, startDate, endDate, sortField, sortOrder]);

  const totalPages = Math.max(1, Math.ceil(filteredAndSortedRecords.length / ITEMS_PER_PAGE));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedRecords = useMemo(() => {
    const start = (safePage - 1) * ITEMS_PER_PAGE;
    return filteredAndSortedRecords.slice(start, start + ITEMS_PER_PAGE);
  }, [filteredAndSortedRecords, safePage]);

  const visibleColumns = useMemo(() => columns.filter((c) => c.visible), [columns]);

  const colMeta = (key: string): { label: string; sortKey: SortField | null } => {
    switch (key) {
      case 'vendor':
        return { label: strings.table.colVendor, sortKey: 'vendorName' };
      case 'buyer':
        return { label: strings.table.colBuyer, sortKey: 'buyerCompanyName' };
      case 'contact':
        return { label: strings.table.colContact, sortKey: 'vendorEmail' };
      case 'category':
        return { label: strings.table.colCategory, sortKey: 'majorCategory' };
      case 'status':
        return { label: strings.table.colStatus, sortKey: 'evaluationStatus' };
      case 'score':
        return { label: strings.table.colScore, sortKey: 'overallScore' };
      case 'documents':
        return { label: strings.table.colDocuments, sortKey: 'documentsCount' };
      case 'requestedAt':
        return { label: strings.table.colRequestedAt, sortKey: 'requestedAt' };
      default:
        return { label: strings.table.colActions, sortKey: null };
    }
  };

  const handleExportCsv = () => {
    if (filteredAndSortedRecords.length === 0) return;
    exportVendorEvaluation360Csv(filteredAndSortedRecords);
    setToastMessage(strings.actions.exportCsvSuccess);
    setTimeout(() => setToastMessage(null), 3500);
  };

  const handleCardKeyDown = (e: React.KeyboardEvent, action: () => void) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      action();
    }
  };

  const hasActiveFilters = Boolean(
    searchQuery.trim() || statusFilter !== 'all' || docsFilter !== 'all' || startDate || endDate
  );

  // `isLoading` is only true during the first load (the refresh button uses `isRefreshing`), so the KPI
  // figures and the record count show a spinner until then. A refresh keeps the figures on screen.
  const isSummaryFirstLoad = isLoading && !summary;

  return (
    <div className="space-y-3.5 w-full min-w-0 max-w-full" data-testid="vendor-evaluation-360-dashboard">
      <div className="sr-only">
        <h1>{strings.title}</h1>
        <p>{strings.subtitle}</p>
      </div>

      {toastMessage && (
        <div
          role="status"
          className="fixed top-5 right-5 z-50 bg-slate-900 dark:bg-white text-white dark:text-slate-900 px-4 py-2.5 rounded-xl shadow-2xl flex items-center gap-2 border border-slate-700 text-xs font-medium"
        >
          <CheckCircle2 size={15} className="text-emerald-400 dark:text-emerald-600" />
          <span>{toastMessage}</span>
        </div>
      )}

      {loadError && (
        <div
          role="alert"
          className="p-3 rounded-lg bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 text-xs text-rose-800 dark:text-rose-300"
        >
          {loadError}
        </div>
      )}

      {/* Summary KPI Cards — Action Center ultra-compact grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-2 sm:gap-2.5 w-full">
        {/* Total Requests */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => {
            setStatusFilter('all');
            setDocsFilter('all');
            setCurrentPage(1);
          }}
          onKeyDown={(e) =>
            handleCardKeyDown(e, () => {
              setStatusFilter('all');
              setDocsFilter('all');
              setCurrentPage(1);
            })
          }
          data-testid="card-eval360-total"
          className={`px-2.5 py-1.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between min-h-[52px] sm:min-h-[58px] ${
            statusFilter === 'all' && docsFilter === 'all'
              ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-900 border-slate-900 shadow-xs'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-slate-400 shadow-xs'
          }`}
        >
          <p className={`text-[10px] sm:text-[11px] font-semibold uppercase tracking-tight whitespace-nowrap ${
            statusFilter === 'all' && docsFilter === 'all' ? 'opacity-80' : 'text-slate-600 dark:text-slate-300'
          }`}>
            {strings.stats.totalRequests}
          </p>
          <p className="text-base sm:text-lg font-bold leading-none mt-1">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary?.total ?? emptyCell}
            </LoadingValue>
          </p>
          <span className={`text-[10px] whitespace-nowrap mt-1 ${
            statusFilter === 'all' && docsFilter === 'all' ? 'opacity-70' : 'text-slate-400 dark:text-slate-500'
          }`}>
            {strings.stats.totalSubtitle}
          </span>
        </div>

        {/* Evaluated */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => {
            setStatusFilter('completed');
            setDocsFilter('all');
            setCurrentPage(1);
          }}
          onKeyDown={(e) =>
            handleCardKeyDown(e, () => {
              setStatusFilter('completed');
              setDocsFilter('all');
              setCurrentPage(1);
            })
          }
          data-testid="card-eval360-completed"
          className={`px-2.5 py-1.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between min-h-[52px] sm:min-h-[58px] ${
            statusFilter === 'completed'
              ? 'bg-emerald-600 text-white border-emerald-600 shadow-xs'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-emerald-400 shadow-xs'
          }`}
        >
          <p className={`text-[10px] sm:text-[11px] font-semibold uppercase tracking-tight whitespace-nowrap ${
            statusFilter === 'completed' ? 'text-white' : 'text-emerald-700 dark:text-emerald-300'
          }`}>
            {strings.stats.completedEvaluations}
          </p>
          <p className={`text-base sm:text-lg font-bold leading-none mt-1 ${
            statusFilter === 'completed' ? 'text-white' : 'text-emerald-600 dark:text-emerald-400'
          }`}>
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary?.completed ?? emptyCell}
            </LoadingValue>
          </p>
          <span className={`text-[10px] whitespace-nowrap mt-1 ${
            statusFilter === 'completed' ? 'text-emerald-100' : 'text-slate-400 dark:text-slate-500'
          }`}>
            {strings.stats.completedSubtitle}
          </span>
        </div>

        {/* Pending Evaluation */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => {
            setStatusFilter('pending');
            setDocsFilter('all');
            setCurrentPage(1);
          }}
          onKeyDown={(e) =>
            handleCardKeyDown(e, () => {
              setStatusFilter('pending');
              setDocsFilter('all');
              setCurrentPage(1);
            })
          }
          data-testid="card-eval360-pending"
          className={`px-2.5 py-1.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between min-h-[52px] sm:min-h-[58px] ${
            statusFilter === 'pending'
              ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-amber-400 shadow-xs'
          }`}
        >
          <p className={`text-[10px] sm:text-[11px] font-semibold uppercase tracking-tight whitespace-nowrap ${
            statusFilter === 'pending' ? 'text-white' : 'text-amber-700 dark:text-amber-300'
          }`}>
            {strings.stats.pendingEvaluations}
          </p>
          <p className={`text-base sm:text-lg font-bold leading-none mt-1 ${
            statusFilter === 'pending' ? 'text-white' : 'text-amber-600 dark:text-amber-400'
          }`}>
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary?.pending ?? emptyCell}
            </LoadingValue>
          </p>
          <span className={`text-[10px] whitespace-nowrap mt-1 ${
            statusFilter === 'pending' ? 'text-amber-100' : 'text-slate-400 dark:text-slate-500'
          }`}>
            {strings.stats.pendingSubtitle}
          </span>
        </div>

        {/* With Buyer Documents */}
        <div
          role="group"
          tabIndex={0}
          onClick={() => {
            setStatusFilter('all');
            setDocsFilter('with_docs');
            setCurrentPage(1);
          }}
          onKeyDown={(e) =>
            handleCardKeyDown(e, () => {
              setStatusFilter('all');
              setDocsFilter('with_docs');
              setCurrentPage(1);
            })
          }
          data-testid="card-eval360-docs"
          className={`px-2.5 py-1.5 rounded-lg border text-left transition-all cursor-pointer flex flex-col justify-between min-h-[52px] sm:min-h-[58px] ${
            docsFilter === 'with_docs'
              ? 'bg-indigo-600 text-white border-indigo-600 shadow-xs'
              : 'bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 hover:border-indigo-400 shadow-xs'
          }`}
        >
          <p className={`text-[10px] sm:text-[11px] font-semibold uppercase tracking-tight whitespace-nowrap ${
            docsFilter === 'with_docs' ? 'text-white' : 'text-indigo-700 dark:text-indigo-300'
          }`}>
            {strings.stats.withDocuments}
          </p>
          <p className={`text-base sm:text-lg font-bold leading-none mt-1 ${
            docsFilter === 'with_docs' ? 'text-white' : 'text-indigo-600 dark:text-indigo-400'
          }`}>
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary?.withDocuments ?? emptyCell}
            </LoadingValue>
          </p>
          <span className={`text-[10px] whitespace-nowrap mt-1 ${
            docsFilter === 'with_docs' ? 'text-indigo-100' : 'text-slate-400 dark:text-slate-500'
          }`}>
            {strings.stats.withDocumentsSubtitle}
          </span>
        </div>

        {/* Average 360 Score */}
        <div
          data-testid="card-eval360-avg-score"
          className="px-2.5 py-1.5 rounded-lg border text-left flex flex-col justify-between min-h-[52px] sm:min-h-[58px] bg-white dark:bg-slate-900 border-slate-200 dark:border-slate-800 shadow-xs col-span-2 sm:col-span-1"
        >
          <p className="text-[10px] sm:text-[11px] font-semibold uppercase tracking-tight text-sky-700 dark:text-sky-300 whitespace-nowrap">
            {strings.stats.avgScore}
          </p>
          <p className="text-base sm:text-lg font-bold text-sky-600 dark:text-sky-400 leading-none mt-1">
            <LoadingValue loading={isSummaryFirstLoad} size={LOADING_INDICATOR_SIZES.compact}>
              {summary?.avgScore !== null && summary?.avgScore !== undefined ? `${summary.avgScore}%` : emptyCell}
            </LoadingValue>
          </p>
          <span className="text-[10px] text-slate-400 dark:text-slate-500 whitespace-nowrap mt-1">
            {strings.stats.avgScoreSubtitle}
          </span>
        </div>
      </div>

      {/* Single-Row Toolbar */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl px-2.5 py-1.5 shadow-xs w-full min-w-0 max-w-full box-border space-y-2">
        <div className="flex flex-row items-center gap-1.5 w-full min-w-0">
          {/* Search Input */}
          <div className="relative flex-1 min-w-[150px]">
            <Search className="w-3.5 h-3.5 text-slate-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setCurrentPage(1);
              }}
              placeholder={strings.filters.searchPlaceholder}
              aria-label={strings.filters.searchPlaceholder}
              data-testid="eval360-search-input"
              className="w-full pl-8 pr-7 h-8 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-900 dark:text-slate-100 placeholder:text-slate-400 focus:outline-none focus:ring-1 focus:ring-indigo-500"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setCurrentPage(1);
                }}
                aria-label={strings.filters.clearSearch}
                className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 cursor-pointer"
              >
                <X size={13} />
              </button>
            )}
          </div>

          {/* Status Dropdown */}
          <select
            value={statusFilter}
            onChange={(e) => {
              setStatusFilter(e.target.value as 'all' | 'completed' | 'pending');
              setCurrentPage(1);
            }}
            aria-label={strings.filters.allStatuses}
            data-testid="eval360-status-filter"
            className="shrink-0 h-8 w-[145px] px-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer"
          >
            {VENDOR_EVALUATION_360_STATUS_FILTER_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {/* Documents Filter Dropdown */}
          <select
            value={docsFilter}
            onChange={(e) => {
              setDocsFilter(e.target.value as 'all' | 'with_docs' | 'no_docs');
              setCurrentPage(1);
            }}
            aria-label={strings.filters.allDocuments}
            data-testid="eval360-docs-filter"
            className="shrink-0 h-8 w-[135px] px-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 font-medium focus:outline-none focus:ring-1 focus:ring-indigo-500 cursor-pointer"
          >
            <option value="all">{strings.filters.allDocuments}</option>
            <option value="with_docs">{strings.filters.withDocumentsOnly}</option>
            <option value="no_docs">{strings.filters.withoutDocumentsOnly}</option>
          </select>

          {/* Date Filter Drawer Toggle */}
          <button
            type="button"
            onClick={() => setShowDateDrawer((prev) => !prev)}
            data-testid="eval360-filter-btn"
            className={`shrink-0 h-8 inline-flex items-center gap-1 px-2.5 text-xs font-medium rounded-lg border transition-colors cursor-pointer whitespace-nowrap ${
              showDateDrawer || startDate || endDate
                ? 'bg-indigo-50 dark:bg-indigo-950/40 text-indigo-700 dark:text-indigo-300 border-indigo-300 dark:border-indigo-700'
                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-700 hover:bg-slate-50'
            }`}
          >
            <Filter size={13} />
            <span>{strings.filters.filterBtn}</span>
          </button>

          {/* Export CSV */}
          <button
            type="button"
            onClick={handleExportCsv}
            disabled={filteredAndSortedRecords.length === 0}
            data-testid="eval360-export-csv-btn"
            title={strings.actions.exportCsv}
            aria-label={strings.actions.exportCsv}
            className="shrink-0 h-8 inline-flex items-center gap-1.5 px-3 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-semibold shadow-xs transition-all cursor-pointer disabled:opacity-50 whitespace-nowrap"
          >
            <Download size={13} />
            <span>{strings.actions.exportCsv}</span>
          </button>

          {/* Refresh */}
          <button
            type="button"
            onClick={() => void loadData(true)}
            disabled={isRefreshing}
            data-testid="eval360-refresh-btn"
            title={strings.actions.refresh}
            aria-label={strings.actions.refresh}
            className="shrink-0 h-8 w-8 inline-flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-slate-500 hover:text-indigo-600 hover:border-indigo-300 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw size={14} className={isRefreshing ? 'animate-spin text-indigo-600' : ''} />
          </button>

          {/* Gear Icon (Column Settings) */}
          <button
            type="button"
            onClick={() => setShowColumnSettings(true)}
            data-testid="eval360-gear-btn"
            title={strings.actions.columnSettings}
            aria-label={strings.actions.columnSettings}
            className="shrink-0 h-8 w-8 inline-flex items-center justify-center border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 rounded-lg text-slate-500 hover:text-indigo-600 hover:border-indigo-300 transition-colors cursor-pointer"
          >
            <Settings size={14} />
          </button>
        </div>

        {showDateDrawer && (
          <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-100 dark:border-slate-800 text-xs">
            <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
              <span>{strings.filters.fromDate}:</span>
              <input
                type="date"
                value={startDate}
                onChange={(e) => {
                  setStartDate(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label={strings.filters.fromDate}
                className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
              />
            </label>
            <label className="flex items-center gap-1.5 text-slate-600 dark:text-slate-300">
              <span>{strings.filters.toDate}:</span>
              <input
                type="date"
                value={endDate}
                onChange={(e) => {
                  setEndDate(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label={strings.filters.toDate}
                className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-slate-800 dark:text-slate-200"
              />
            </label>
            {hasActiveFilters && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('all');
                  setDocsFilter('all');
                  setStartDate('');
                  setEndDate('');
                  setCurrentPage(1);
                }}
                className="ml-auto px-2.5 py-1 rounded-md text-indigo-600 dark:text-indigo-400 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 font-semibold cursor-pointer"
              >
                {strings.filters.clearDateFilters}
              </button>
            )}
          </div>
        )}
      </div>

      {/* Main Data Table */}
      <div className="bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden shadow-xs w-full min-w-0 max-w-full">
        <div className="overflow-x-auto w-full">
          <table className="w-full text-left border-collapse text-xs min-w-[960px]" data-testid="eval360-table">
            <thead>
              <tr className="border-b border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-800/60 font-semibold text-slate-700 dark:text-slate-300">
                {visibleColumns.map((col) => {
                  const meta = colMeta(col.key);
                  return (
                    <th
                      key={col.key}
                      onClick={meta.sortKey ? () => handleSort(meta.sortKey as SortField) : undefined}
                      className={`py-2.5 px-3 whitespace-nowrap ${
                        meta.sortKey
                          ? 'cursor-pointer select-none hover:text-indigo-600 dark:hover:text-indigo-400 transition-colors'
                          : 'text-right'
                      }`}
                    >
                      <span className="inline-flex items-center">
                        <span>{meta.label}</span>
                        {meta.sortKey && (
                          <SortIcon field={meta.sortKey} activeField={sortField} sortOrder={sortOrder} />
                        )}
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800/60">
              {isLoading ? (
                <tr>
                  <td colSpan={visibleColumns.length} className="py-12 text-center text-slate-400">
                    <RefreshCw className="animate-spin inline-block mr-2" size={16} />
                    {strings.table.loading}
                  </td>
                </tr>
              ) : paginatedRecords.length === 0 ? (
                <tr>
                  <td colSpan={visibleColumns.length} className="py-12 text-center text-slate-400 dark:text-slate-500">
                    <Radar className="mx-auto mb-2 text-slate-300 dark:text-slate-600" size={30} />
                    {hasActiveFilters ? strings.table.emptyFiltered : strings.table.empty}
                  </td>
                </tr>
              ) : (
                paginatedRecords.map((rec) => (
                  <tr
                    key={rec.id}
                    data-testid={`eval360-row-${rec.id}`}
                    onClick={() => setSelectedRecord(rec)}
                    className="hover:bg-slate-50/80 dark:hover:bg-slate-800/40 transition-colors cursor-pointer"
                  >
                    {visibleColumns.map((col) => {
                      switch (col.key) {
                        case 'vendor':
                          return (
                            <td key="vendor" className="py-2.5 px-3">
                              <div className="font-semibold text-slate-900 dark:text-slate-100 truncate max-w-[190px]">
                                {rec.vendorName}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[190px]">
                                {rec.contactPerson || rec.vendorCode || emptyCell}
                              </div>
                            </td>
                          );
                        case 'buyer':
                          return (
                            <td key="buyer" className="py-2.5 px-3">
                              <div className="font-medium text-slate-900 dark:text-slate-100 truncate max-w-[180px]">
                                {rec.buyerCompanyName || emptyCell}
                              </div>
                              <div className="text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                                {[rec.buyerName, rec.buyerEmail].filter(Boolean).join(' · ') || rec.buyerId || emptyCell}
                              </div>
                            </td>
                          );
                        case 'contact':
                          return (
                            <td key="contact" className="py-2.5 px-3">
                              <div className="font-mono text-[11px] text-slate-800 dark:text-slate-200 truncate max-w-[180px]">
                                {rec.vendorEmail || emptyCell}
                              </div>
                              <div className="font-mono text-[10px] text-slate-500 dark:text-slate-400 truncate max-w-[180px]">
                                {rec.vendorPhone || emptyCell}
                              </div>
                            </td>
                          );
                        case 'category':
                          return (
                            <td key="category" className="py-2.5 px-3 text-slate-700 dark:text-slate-300">
                              <span className="truncate block max-w-[140px]">{rec.majorCategory || emptyCell}</span>
                            </td>
                          );
                        case 'status':
                          return (
                            <td key="status" className="py-2.5 px-3 whitespace-nowrap">
                              <span
                                className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold ${
                                  rec.hasEvaluation
                                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950/60 dark:text-emerald-300'
                                    : 'bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300'
                                }`}
                              >
                                {rec.hasEvaluation ? <CheckCircle2 size={11} /> : <Clock size={11} />}
                                <span>
                                  {rec.hasEvaluation ? strings.table.badgeCompleted : strings.table.badgePending}
                                </span>
                              </span>
                            </td>
                          );
                        case 'score':
                          return (
                            <td key="score" className="py-2.5 px-3 whitespace-nowrap font-mono font-bold text-slate-800 dark:text-slate-200">
                              {rec.overallScore !== null ? `${rec.overallScore}%` : emptyCell}
                            </td>
                          );
                        case 'documents':
                          return (
                            <td key="documents" className="py-2.5 px-3 whitespace-nowrap">
                              {rec.documentsCount > 0 ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 dark:bg-indigo-950/50 dark:text-indigo-300 text-[10px] font-semibold">
                                  <FileText size={11} />
                                  <span>{formatString(strings.table.docsCount, { count: rec.documentsCount })}</span>
                                </span>
                              ) : (
                                <span className="text-[11px] text-slate-400">{strings.table.noDocs}</span>
                              )}
                            </td>
                          );
                        case 'requestedAt':
                          return (
                            <td key="requestedAt" className="py-2.5 px-3 whitespace-nowrap text-[11px]">
                              <div className="text-slate-800 dark:text-slate-200 font-medium">
                                {strings.table.requestedLabel} {formatDateShort(rec.requestedAt)}
                              </div>
                              {rec.evaluatedAt && (
                                <div className="text-emerald-600 dark:text-emerald-400 text-[10px]">
                                  {strings.table.evaluatedLabel} {formatDateShort(rec.evaluatedAt)}
                                </div>
                              )}
                            </td>
                          );
                        default:
                          return (
                            <td key="actions" className="py-2.5 px-3 text-right whitespace-nowrap">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setSelectedRecord(rec);
                                }}
                                data-testid={`eval360-view-${rec.id}`}
                                className="inline-flex items-center gap-1 px-2.5 py-1 text-xs rounded-md bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-indigo-50 hover:text-indigo-600 dark:hover:bg-indigo-950/40 dark:hover:text-indigo-400 transition-colors cursor-pointer"
                              >
                                <ExternalLink size={12} />
                                <span>{strings.actions.viewDetails}</span>
                              </button>
                            </td>
                          );
                      }
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {/* Pagination Footer */}
        <div className="flex flex-col sm:flex-row items-center justify-between gap-3 px-4 py-3 bg-slate-50 dark:bg-slate-800/40 border-t border-slate-200 dark:border-slate-800 text-xs text-slate-500 dark:text-slate-400">
          <div>
            <LoadingValue loading={isLoading}>
              {formatString(strings.table.showingRecords, {
                showing: paginatedRecords.length,
                total: filteredAndSortedRecords.length,
              })}
            </LoadingValue>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
              disabled={safePage <= 1}
              className="p-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-40 cursor-pointer"
              aria-label="Previous Page"
            >
              <ChevronLeft size={14} />
            </button>
            <span className="px-2">
              Page {safePage} of {totalPages}
            </span>
            <button
              type="button"
              onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
              disabled={safePage >= totalPages}
              className="p-1 rounded border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-800 disabled:opacity-40 cursor-pointer"
              aria-label="Next Page"
            >
              <ChevronRight size={14} />
            </button>
          </div>
        </div>
      </div>

      {/* Detail Popup / Modal */}
      <VendorEvaluation360DetailModal
        record={selectedRecord}
        onClose={() => setSelectedRecord(null)}
      />

      {/* Column Settings Popup (Gear Icon) */}
      <ColumnSettingsPopup
        isOpen={showColumnSettings}
        onClose={() => setShowColumnSettings(false)}
        columns={columns}
        onSave={(nextCols) => {
          setColumns(nextCols);
          void saveUserPreference(COL_PREF_KEY, nextCols);
        }}
        onReset={() => {
          setColumns(VENDOR_EVALUATION_360_DEFAULT_COLUMNS);
          void deleteUserPreference(COL_PREF_KEY);
        }}
        title={strings.columnSettingsTitle}
      />
    </div>
  );
}
