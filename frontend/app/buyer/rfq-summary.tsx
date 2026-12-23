'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/lib/store';
import { RFQFollowUpDeepDiveModal } from '@/app/components/Modals';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import ColumnSettingsPopup from '@/app/category-manager/components/ColumnSettingsPopup';
import {
  BUYER_RFQ_SUMMARY_COLUMNS,
  RFQ_MODES,
  SOURCING_MODES,
  createBooleanSetterHandler,
  createColumnResetHandler,
  createColumnSortClickHandler,
  formatCurrency,
  formatIndianDate,
  getSortIndicatorSymbol,
  getTableAriaSort,
  getTableColumnClass,
  normalizeSourcingMode,
  sortTableRows,
  type TableColumnOption,
  type TableSortState,
} from '@/lib/constants';
import { computeRFQFollowUpMetrics } from '@/lib/followUpSchedule';
import { fetchBuyerRfqSummary } from '@/lib/rfqClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { RFQItem, RFQPortfolioSummary, RFQSource, SourcingMode } from '@/lib/types';
import {
  ClipboardList,
  Search,
  Mail,
  UploadCloud,
  Pencil,
  Users,
  Wallet,
  Clock,
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Plus,
  Eye,
  FileText,
  Trash2,
  Sparkles,
  Loader2,
  Settings,
} from 'lucide-react';

const SCREEN = UI_STRINGS.screens.rfqSummary;
const RFQ = UI_STRINGS.rfqSummary;
const EDIT = UI_STRINGS.rfqEdit;

/** Page sizes offered by the portfolio table. */
const PAGE_SIZE_OPTIONS = [10, 20, 50, 100] as const;
const DEFAULT_PAGE_SIZE = 100;

/**
 * Builds compact page number buttons with ellipsis (e.g. [1, 2, 3, 4, 5, 'ellipsis', 100]).
 */
export function getPaginationItems(currentPage: number, totalPages: number): Array<number | 'ellipsis'> {
  if (totalPages <= 7) {
    return Array.from({ length: totalPages }, (_, i) => i + 1);
  }
  if (currentPage <= 4) {
    return [1, 2, 3, 4, 5, 'ellipsis', totalPages];
  }
  if (currentPage >= totalPages - 3) {
    return [1, 'ellipsis', totalPages - 4, totalPages - 3, totalPages - 2, totalPages - 1, totalPages];
  }
  return [1, 'ellipsis', currentPage - 1, currentPage, currentPage + 1, 'ellipsis', totalPages];
}

/** Sentinel meaning "no filter applied" for the dropdown filters. */
const ALL = 'all';

export interface RFQSummaryProps {
  /** Open an RFQ in the comparative quote matrix. */
  onViewQuotes: (rfq: RFQItem) => void;
  /** Start a new RFQ in the ingestion wizard. */
  onCreateRFQ: () => void;
  /** Open the full submitted detail for one RFQ. */
  onViewDetails: (rfq: RFQItem) => void;
}

/**
 * Screen 1.3 — Buyer RFQ Portfolio Summary.
 *
 * The old Angular buyer console split this across a KPI strip and a paginated
 * "Active Procurement Pipeline" list. This screen keeps that shape but derives
 * every figure from the same `rfqs` collection the table renders, so the headline
 * numbers can never drift from the rows beneath them.
 */
export default function RFQSummary({ onViewQuotes, onCreateRFQ, onViewDetails }: RFQSummaryProps) {
  const {
    rfqs: allRfqs,
    showToast,
    setSelectedRFQForMatrix,
    openRFQDeepDive,
    // The deep-dive modal is driven by store state, so a screen that offers the
    // Follow-ups action has to render it too. Without this the button set the
    // state and nothing appeared.
    deepDiveModalOpen,
    setDeepDiveModalOpen,
    selectedRFQForDeepDive,
    isLoadingRFQs,
    ensureRFQs,
    refreshRFQs,
  } = useApp();

  // Prefer ensureRFQs so navigation does not duplicate WorkspaceShell's route-level /api/rfqs load.
  const ensureRFQsRef = useRef(ensureRFQs);
  ensureRFQsRef.current = ensureRFQs;
  const refreshRFQsRef = useRef(refreshRFQs);
  refreshRFQsRef.current = refreshRFQs;
  useEffect(() => {
    if (typeof ensureRFQsRef.current === 'function') {
      void ensureRFQsRef.current();
    } else if (typeof refreshRFQsRef.current === 'function') {
      void refreshRFQsRef.current();
    }
  }, []);

  // GET /api/rfqs is itself scoped to the signed-in buyer's own account now
  // (server-side — see command-center.tsx's matching note), so allRfqs is
  // already exactly this buyer's own list. No local re-filter needed.
  const rfqs = allRfqs;

  // Until the first RFQ fetch returns, an empty list is not yet "no RFQs", so the KPI strip,
  // mode breakdown and portfolio show loading. RFQs already on screen stay visible during a refresh.
  const isRFQListLoading = Boolean(isLoadingRFQs) && rfqs.length === 0;

  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>(ALL);
  const [modeFilter, setModeFilter] = useState<string>(ALL);
  const [sourceFilter, setSourceFilter] = useState<string>(ALL);
  const [pageSize, setPageSize] = useState<number>(DEFAULT_PAGE_SIZE);
  const [page, setPage] = useState(1);
  const [serverSummary, setServerSummary] = useState<RFQPortfolioSummary | null>(null);

  useEffect(() => {
    if (typeof fetchBuyerRfqSummary !== 'function') return;
    const controller = new AbortController();
    let cancelled = false;
    void Promise.resolve(fetchBuyerRfqSummary({ dateRange: 'all', signal: controller.signal })).then((result) => {
      if (!cancelled && result) {
        setServerSummary(result);
      }
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [rfqs.length]);

  const getEffectiveQuoteCount = (rfq: RFQItem): number => {
    const arrLen = Array.isArray(rfq.quotes) ? rfq.quotes.length : 0;
    const stored = Math.max(0, Number(rfq.quotesCount) || 0);
    return Math.max(arrLen, stored);
  };

  /**
   * Authoritative portfolio roll-up: prefers /api/rfqs/summary (shared DB aggregator matching
   * Dashboard Overview and Suppliers 100%) and falls back to client-side derivation over active
   * RFQs using identical rules when offline or in unit tests.
   */
  const clientSummary: RFQPortfolioSummary = useMemo(() => {
    const activeList = rfqs.filter((r) => {
      const st = String(r.status || '').toUpperCase();
      return st !== 'CANCELLED' && st !== 'DELETED';
    });
    const countBy = (keyFor: (rfq: RFQItem) => string | undefined) =>
      activeList.reduce<Record<string, number>>((acc, rfq) => {
        const key = keyFor(rfq);
        if (!key) return acc;
        acc[key] = (acc[key] || 0) + 1;
        return acc;
      }, {});

    const sumChannel = (pick: (rfq: RFQItem) => number | undefined) =>
      activeList.reduce((total, rfq) => total + (pick(rfq) || 0), 0);

    const totalQuotes = activeList.reduce((total, rfq) => total + getEffectiveQuoteCount(rfq), 0);

    return {
      totalRFQs: activeList.length,
      activeRFQs: activeList.filter((r) => r.chasingActive).length,
      awaitingQuotes: activeList.filter((r) => getEffectiveQuoteCount(r) === 0).length,
      totalQuotesReceived: totalQuotes,
      totalBudget: activeList.reduce((total, rfq) => total + (rfq.budget || 0), 0),
      averageQuotesPerRFQ: activeList.length === 0 ? 0 : Math.round((totalQuotes / activeList.length) * 10) / 10,
      byStatus: countBy((r) => r.status),
      bySourcingMode: countBy((r) => r.sourcingMode),
      bySource: countBy((r) => r.source),
      followUps: {
        vendorsInvited: sumChannel((r) => computeRFQFollowUpMetrics(r).totalInvited),
        vendorsResponded: sumChannel((r) => computeRFQFollowUpMetrics(r).responded),
        calls: sumChannel((r) => computeRFQFollowUpMetrics(r).callTotal),
        callsConnected: sumChannel((r) => computeRFQFollowUpMetrics(r).callConnected),
        whatsapp: sumChannel((r) => computeRFQFollowUpMetrics(r).waTotal),
        whatsappRead: sumChannel((r) => computeRFQFollowUpMetrics(r).waRead),
        sms: sumChannel((r) => computeRFQFollowUpMetrics(r).smsDelivered ?? computeRFQFollowUpMetrics(r).smsTotal),
      },
    };
  }, [rfqs]);

  const summary: RFQPortfolioSummary = useMemo(() => {
    if (!serverSummary) return clientSummary;
    return {
      ...clientSummary,
      ...serverSummary,
      followUps: {
        ...clientSummary.followUps,
        ...(serverSummary.followUps || {}),
      },
    };
  }, [clientSummary, serverSummary]);

  /** Distinct statuses actually present, so the filter never offers a dead option. */
  const availableStatuses = useMemo(() => Object.keys(summary.byStatus).sort(), [summary.byStatus]);

  /**
   * Intake source filter options are defined statically so the buyer always
   * sees every possible source — including AI RFQ Create — even when no RFQs
   * created through that channel exist yet. The order is canonical:
   * AI RFQ Create → Email Gateway → Manual Entry.
   */
  const intakeSourceOptions = RFQ.intakeSourceFilterOptions;

  const filteredRFQs = useMemo(() => {
    const term = search.trim().toLowerCase();
    return rfqs.filter((rfq) => {
      if (statusFilter !== ALL && rfq.status !== statusFilter) return false;
      if (modeFilter !== ALL && rfq.sourcingMode !== modeFilter) return false;
      // An RFQ raised before intake tracking existed is treated as web portal,
      // matching how the command center buckets legacy rows.
      if (sourceFilter !== ALL) {
        if (sourceFilter === 'ai_extraction') {
          if (rfq.source !== 'ai_extraction') return false;
        } else if (sourceFilter === 'email_gateway') {
          if (rfq.source !== 'email_gateway' && rfq.source !== 'email_upload') return false;
        } else if ((rfq.source || 'web_portal') !== sourceFilter) {
          return false;
        }
      }
      if (!term) return true;
      // Persisted RFQs can arrive without every optional collection populated,
      // so each field is coerced before matching.
      return (
        (rfq.rfqNumber || '').toLowerCase().includes(term) ||
        (rfq.title || '').toLowerCase().includes(term) ||
        (rfq.category || '').toLowerCase().includes(term) ||
        (rfq.extractedEntities || []).some((e) => (e.itemName || '').toLowerCase().includes(term))
      );
    });
  }, [rfqs, search, statusFilter, modeFilter, sourceFilter]);

  const [tableSort, setTableSort] = useState<TableSortState>({ key: null, dir: 'asc' });
  const [columns, setColumns] = useState<TableColumnOption[]>(() =>
    BUYER_RFQ_SUMMARY_COLUMNS.map((col) => ({ ...col }))
  );
  const [showColumnSettings, setShowColumnSettings] = useState(false);

  const topScrollRef = useRef<HTMLDivElement | null>(null);
  const verticalScrollRef = useRef<HTMLDivElement | null>(null);
  const tableContainerRef = useRef<HTMLDivElement | null>(null);
  const tableRef = useRef<HTMLTableElement | null>(null);
  const isSyncingScroll = useRef(false);
  const isSyncingVerticalScroll = useRef(false);
  const scrollSyncRafRef = useRef<number | null>(null);
  const verticalScrollSyncRafRef = useRef<number | null>(null);
  const [tableScrollWidth, setTableScrollWidth] = useState(0);
  const [tableScrollHeight, setTableScrollHeight] = useState(0);
  const [hasVerticalOverflow, setHasVerticalOverflow] = useState(false);

  const sortedRFQs = useMemo(() => sortTableRows(filteredRFQs, tableSort), [filteredRFQs, tableSort]);

  // Clamp the page so removing rows via a filter can never leave a blank page.
  const totalPages = Math.max(1, Math.ceil(sortedRFQs.length / pageSize));
  const currentPage = Math.min(page, totalPages);
  const startIndex = (currentPage - 1) * pageSize;
  const visibleRFQs = sortedRFQs.slice(startIndex, startIndex + pageSize);

  const syncScrollPosition = (
    lockRef: React.MutableRefObject<boolean>,
    rafRef: React.MutableRefObject<number | null>,
    source: HTMLDivElement | null,
    target: HTMLDivElement | null,
    axis: 'scrollLeft' | 'scrollTop'
  ) => {
    if (lockRef.current || !source || !target) return;
    const nextPos = source[axis];
    if (Math.abs(target[axis] - nextPos) < 1) return;
    lockRef.current = true;
    target[axis] = nextPos;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = null;
      lockRef.current = false;
    });
  };

  useEffect(() => {
    return () => {
      if (scrollSyncRafRef.current !== null) {
        cancelAnimationFrame(scrollSyncRafRef.current);
      }
      if (verticalScrollSyncRafRef.current !== null) {
        cancelAnimationFrame(verticalScrollSyncRafRef.current);
      }
    };
  }, []);

  const handleTopScroll = () => {
    syncScrollPosition(isSyncingScroll, scrollSyncRafRef, topScrollRef.current, tableContainerRef.current, 'scrollLeft');
  };

  const handleVerticalScroll = () => {
    syncScrollPosition(
      isSyncingVerticalScroll,
      verticalScrollSyncRafRef,
      verticalScrollRef.current,
      tableContainerRef.current,
      'scrollTop'
    );
  };

  const handleTableScroll = () => {
    syncScrollPosition(isSyncingScroll, scrollSyncRafRef, tableContainerRef.current, topScrollRef.current, 'scrollLeft');
    syncScrollPosition(
      isSyncingVerticalScroll,
      verticalScrollSyncRafRef,
      tableContainerRef.current,
      verticalScrollRef.current,
      'scrollTop'
    );
  };

  useEffect(() => {
    const el = tableContainerRef.current;
    const tbl = tableRef.current;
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
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(updateScrollMetrics);
      if (el) observer.observe(el);
      if (tbl) observer.observe(tbl);
    }
    return () => {
      window.removeEventListener('resize', updateScrollMetrics);
      observer?.disconnect();
    };
  }, [columns, visibleRFQs, isRFQListLoading]);

  const hasVisibleRows = visibleRFQs.length > 0;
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
  }, [hasVisibleRows]);

  const paginationItems = useMemo(
    () => getPaginationItems(currentPage, totalPages),
    [currentPage, totalPages]
  );

  const resetToFirstPage = () => setPage(1);

  const handleViewQuotes = (rfq: RFQItem) => {
    if (normalizeSourcingMode(rfq.sourcingMode) === RFQ_MODES.MODE_0) {
      showToast(
        RFQ.mode0QuotesDisabledTitle,
        formatString(RFQ.mode0QuotesDisabledMessage, { rfqNumber: rfq.rfqNumber }),
        'info'
      );
      return;
    }
    const quoteCount = Math.max(rfq.quotesCount || 0, Array.isArray(rfq.quotes) ? rfq.quotes.length : 0);
    if (quoteCount === 0) {
      showToast(RFQ.noQuotesYetTitle, formatString(RFQ.noQuotesYetMessage, { rfqNumber: rfq.rfqNumber }), 'info');
      return;
    }
    setSelectedRFQForMatrix(rfq);
    onViewQuotes(rfq);
  };

  const statusBadge = (status: RFQItem['status']) => {
    const toneByStatus: Record<string, string> = {
      'AI Recommended': 'badge-emerald',
      'In Evaluation': 'badge-blue',
      'PO Generated': 'badge-purple',
      'Quotes Received': 'badge-blue',
      Parsing: 'badge-amber',
      'Quotes Pending': 'badge-amber',
      Closed: 'badge-neutral',
      Expired: 'badge-rose',
    };
    return <span className={`badge ${toneByStatus[status] || 'badge-blue'}`}>{status}</span>;
  };

  const modeBadge = (modeId: SourcingMode) => {
    const mode = SOURCING_MODES.find((m) => m.id === modeId);
    if (!mode) return null;
    // badgeColor is a Tailwind class string, so it is applied as a class. Feeding
    // it to style={{ backgroundColor }} produced invalid CSS that the browser
    // dropped, leaving the mode badge unstyled.
    return (
      <span className={`px-2 py-0.5 rounded border text-[10px] font-bold tracking-wide ${mode.badgeColor}`}>
        {mode.code}
      </span>
    );
  };

  const sourceBadge = (source?: RFQSource) => {
    const meta: Record<string, { icon: React.ReactNode; label: string; tone: string }> = {
      email_gateway: {
        icon: <Mail size={10} />,
        label: RFQ.sourceEmailGateway,
        tone: 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-200 dark:border-amber-800',
      },
      email_upload: {
        icon: <UploadCloud size={10} />,
        label: RFQ.sourceEmailUpload,
        tone: 'bg-purple-50 dark:bg-purple-950/60 text-purple-700 dark:text-purple-300 border-purple-200 dark:border-purple-800',
      },
      manual_entry: {
        icon: <Pencil size={10} />,
        label: RFQ.sourceManualEntry,
        tone: 'bg-teal-50 dark:bg-teal-950/60 text-teal-700 dark:text-teal-300 border-teal-200 dark:border-teal-800',
      },
      ai_extraction: {
        icon: <Sparkles size={10} />,
        label: RFQ.sourceAiExtraction,
        tone: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
      },
    };
    const resolved = meta[source || ''] || {
      icon: <UploadCloud size={10} />,
      label: RFQ.sourceWebPortal,
      tone: 'bg-indigo-50 dark:bg-indigo-950/60 text-indigo-700 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
    };
    return (
      <span
        className={`px-2 py-0.5 rounded-md text-[9px] font-bold border flex items-center gap-1 shrink-0 w-fit ${resolved.tone}`}
      >
        {resolved.icon}
        <span>{resolved.label}</span>
      </span>
    );
  };

  const kpiCards = [
    {
      key: 'total',
      label: RFQ.kpiTotalRFQs,
      value: String(summary.totalRFQs),
      hint: formatString(RFQ.kpiTotalRFQsHint, { activeCount: summary.activeRFQs }),
      icon: <ClipboardList size={16} />,
      tone: 'text-indigo-600 dark:text-indigo-400 bg-indigo-100 dark:bg-indigo-600/20',
    },
    {
      key: 'awaiting',
      label: RFQ.kpiAwaitingQuotes,
      value: String(summary.awaitingQuotes),
      hint: formatString(RFQ.kpiAwaitingQuotesHint, { quoteCount: summary.totalQuotesReceived }),
      icon: <Clock size={16} />,
      tone: 'text-amber-600 dark:text-amber-400 bg-amber-100 dark:bg-amber-600/20',
    },
    {
      key: 'budget',
      label: RFQ.kpiPortfolioValue,
      value: formatCurrency(summary.totalBudget),
      hint: formatString(RFQ.kpiPortfolioValueHint, { average: summary.averageQuotesPerRFQ }),
      icon: <Wallet size={16} />,
      tone: 'text-emerald-600 dark:text-emerald-400 bg-emerald-100 dark:bg-emerald-600/20',
    },
    {
      key: 'vendors',
      label: RFQ.kpiVendorsEngaged,
      value: String(summary.followUps.vendorsInvited),
      hint: formatString(RFQ.kpiVendorsEngagedHint, { responded: summary.followUps.vendorsResponded }),
      icon: <Users size={16} />,
      tone: 'text-purple-600 dark:text-purple-400 bg-purple-100 dark:bg-purple-600/20',
    },
  ];

  return (
    <div className="w-full max-w-full min-w-0 px-3 py-2 box-border overflow-x-hidden flex flex-col min-h-[calc(100vh-88px)] gap-2 animate-fade-in">
      {/* ── Top Action Bar ── */}
      <div className="flex items-center justify-end">
        <button onClick={onCreateRFQ} className="btn btn-primary btn-sm font-bold flex items-center gap-1.5 shrink-0 shadow-sm">
          <Plus size={14} /> {RFQ.createRFQAction}
        </button>
      </div>

      {/* ── KPI strip ── */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2">
        {kpiCards.map((card) => (
          <div
            key={card.key}
            className="min-w-0 glass-panel px-3 py-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80"
          >
            <div className="flex items-center justify-between">
              <span className="text-[10px] uppercase font-bold text-slate-450 dark:text-gray-450">{card.label}</span>
              <div className={`p-1 rounded-lg ${card.tone}`}>{card.icon}</div>
            </div>
            <div className="text-lg sm:text-xl font-black text-slate-900 dark:text-white mt-0.5 mono">
              <LoadingValue loading={isRFQListLoading} size={20}>{card.value}</LoadingValue>
            </div>
          </div>
        ))}
      </div>

      {/* ── Sourcing mode distribution ── */}
      <div className="glass-panel p-2 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2 text-xs">
          {SOURCING_MODES.map((mode) => {
            const count = summary.bySourcingMode[mode.id] || 0;
            const share = summary.totalRFQs === 0 ? 0 : Math.round((count / summary.totalRFQs) * 100);
            return (
              <div
                key={mode.id}
                className="p-2 rounded-lg bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 space-y-1 flex flex-col justify-between"
              >
                <div className="flex items-center justify-between">
                  {modeBadge(mode.id)}
                  <span className="mono font-bold text-slate-800 dark:text-white">
                    <LoadingValue loading={isRFQListLoading} size={12}>{count}</LoadingValue>
                  </span>
                </div>
                {/* While loading, the bar has no value, which marks it as indeterminate rather than 0%. */}
                <div
                  className="w-full bg-slate-200 dark:bg-gray-800 rounded-full h-1.5 overflow-hidden"
                  role="progressbar"
                  aria-label={isRFQListLoading ? mode.code : `${mode.code}: ${share}%`}
                  aria-valuenow={isRFQListLoading ? undefined : share}
                  aria-busy={isRFQListLoading || undefined}
                  aria-valuemin={0}
                  aria-valuemax={100}
                >
                  <div className="h-full bg-indigo-600" style={{ width: `${share}%` }} />
                </div>
                <span className="text-[10px] text-slate-400">
                  <LoadingValue loading={isRFQListLoading} size={10}>{share}%</LoadingValue> of portfolio
                </span>
              </div>
            );
          })}
        </div>
      </div>

      {/* ── Filters ── */}
      <div className="w-full max-w-full min-w-0 glass-panel py-2.5 px-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <div className="flex flex-col lg:flex-row lg:flex-wrap lg:items-end gap-2.5 min-w-0">
          <div className="flex-1 min-w-[200px] space-y-1">
            <label htmlFor="rfq-search" className="text-[10px] uppercase font-bold text-slate-450 dark:text-gray-450">
              {formatString(RFQ.searchLabel, { shown: filteredRFQs.length, total: summary.totalRFQs })}
            </label>
            <div className="relative">
              <Search
                className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400 pointer-events-none"
                size={14}
              />
              <input
                id="rfq-search"
                type="search"
                placeholder={RFQ.searchPlaceholder}
                value={search}
                onChange={(e) => {
                  setSearch(e.target.value);
                  resetToFirstPage();
                }}
                className="has-leading-icon text-xs"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label htmlFor="rfq-status-filter" className="text-[10px] uppercase font-bold text-slate-450 dark:text-gray-450">
              {RFQ.statusFilterLabel}
            </label>
            <select
              id="rfq-status-filter"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                resetToFirstPage();
              }}
              className="text-xs font-semibold"
            >
              <option value={ALL}>{RFQ.allStatuses}</option>
              {availableStatuses.map((status) => (
                <option key={status} value={status}>
                  {status} ({summary.byStatus[status]})
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="rfq-mode-filter" className="text-[10px] uppercase font-bold text-slate-450 dark:text-gray-450">
              {RFQ.modeFilterLabel}
            </label>
            <select
              id="rfq-mode-filter"
              value={modeFilter}
              onChange={(e) => {
                setModeFilter(e.target.value);
                resetToFirstPage();
              }}
              className="text-xs font-semibold"
            >
              <option value={ALL}>{RFQ.allModes}</option>
              {SOURCING_MODES.map((mode) => (
                <option key={mode.id} value={mode.id}>
                  {mode.code}
                </option>
              ))}
            </select>
          </div>

          <div className="space-y-1">
            <label htmlFor="rfq-source-filter" className="text-[10px] uppercase font-bold text-slate-450 dark:text-gray-450">
              {RFQ.sourceFilterLabel}
            </label>
            <select
              id="rfq-source-filter"
              value={sourceFilter}
              onChange={(e) => {
                setSourceFilter(e.target.value);
                resetToFirstPage();
              }}
              className="text-xs font-semibold"
            >
              {/* All Sources is always first and resets the filter. */}
              <option value={ALL}>{RFQ.allSources}</option>
              {/* Static options: Email, Upload RFQ, Manual RFQ.
                  Always rendered so buyers can filter by source even before
                  any RFQs of that type exist in the portfolio. */}
              {intakeSourceOptions.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <button
            type="button"
            onClick={createBooleanSetterHandler(setShowColumnSettings, true)}
            data-testid="rfq-summary-column-settings-btn"
            aria-label={RFQ.columnSettings}
            title={RFQ.columnSettings}
            className="h-9 w-9 p-0 inline-flex items-center justify-center rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-800 text-slate-700 dark:text-slate-200 hover:bg-slate-100 dark:hover:bg-gray-700 shadow-xs shrink-0 cursor-pointer"
          >
            <Settings size={16} strokeWidth={2} className="text-slate-700 dark:text-slate-200 shrink-0" />
          </button>
        </div>
      </div>

      <ColumnSettingsPopup
        isOpen={showColumnSettings}
        onClose={createBooleanSetterHandler(setShowColumnSettings, false)}
        columns={columns}
        onSave={setColumns}
        onReset={createColumnResetHandler(BUYER_RFQ_SUMMARY_COLUMNS, setColumns)}
        title={RFQ.columnSettings}
      />

      {/* ── Portfolio table ── */}
      {isRFQListLoading ? (
        <div className="glass-panel rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <LoadingState message={UI_STRINGS.loadingStates.messages.rfqs} />
        </div>
      ) : rfqs.length === 0 ? (
        <div className="glass-panel p-8 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 text-center space-y-3">
          <ClipboardList size={30} className="mx-auto text-slate-300 dark:text-gray-700" />
          <h2 className="text-sm font-bold text-slate-800 dark:text-white">{RFQ.emptyPortfolioTitle}</h2>
          <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">{RFQ.emptyPortfolioMessage}</p>
          <button onClick={onCreateRFQ} className="btn btn-primary btn-sm font-bold inline-flex items-center gap-1.5">
            <Plus size={14} /> {RFQ.createRFQAction}
          </button>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 min-w-0 glass-panel rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 overflow-hidden w-full max-w-full">
          {/* Top horizontal scroller matching Vendor Directory */}
          <div className="flex items-stretch w-full border-b border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-800/50">
            <div
              ref={topScrollRef}
              data-testid="rfq-summary-top-scroller"
              onScroll={handleTopScroll}
              className="w-full flex-1 min-w-0 overflow-x-auto overflow-y-hidden vendor-directory-table-scroll focus:outline-none"
              style={{ height: '14px' }}
              tabIndex={-1}
              aria-hidden="true"
            >
              <div style={{ width: `${Math.max(tableScrollWidth, 0)}px`, height: '1px' }} />
            </div>
            {hasVerticalOverflow && (
              <div
                className="w-[14px] shrink-0 border-l border-slate-200 dark:border-gray-800 vendor-directory-firefox-corner"
                style={{ height: '14px' }}
                aria-hidden="true"
              />
            )}
          </div>

          <div className="flex-1 flex items-stretch min-h-0 w-full">
            <div
              ref={tableContainerRef}
              onScroll={handleTableScroll}
              data-testid="rfq-summary-table-container"
              className="flex-1 min-h-[360px] max-h-[calc(100vh-300px)] overflow-x-auto overflow-y-auto vendor-directory-table-scroll vendor-directory-main-scroll w-full max-w-full min-w-0 focus:outline-none"
              tabIndex={0}
              role="region"
              aria-label={RFQ.tableCaption}
            >
              <table ref={tableRef} className="w-full text-left text-xs border-collapse">
              <caption className="sr-only">{RFQ.tableCaption}</caption>
              <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-gray-950 text-slate-700 dark:text-gray-300 text-[10px] uppercase tracking-wider font-bold border-b border-slate-200 dark:border-gray-800">
                <tr>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('rfqNumber', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'rfqNumber')}
                    className={getTableColumnClass(columns, 'rfqNumber', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colRfqNumber} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'rfqNumber')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('createdAt', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'createdAt')}
                    className={getTableColumnClass(columns, 'createdAt', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colDateCreated} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'createdAt')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('title', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'title')}
                    className={getTableColumnClass(columns, 'title', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colTitle} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'title')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('category', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'category')}
                    className={getTableColumnClass(columns, 'category', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colCategory} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'category')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('sourcingMode', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'sourcingMode')}
                    className={getTableColumnClass(columns, 'sourcingMode', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colMode} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'sourcingMode')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('source', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'source')}
                    className={getTableColumnClass(columns, 'source', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colSource} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'source')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('status', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'status')}
                    className={getTableColumnClass(columns, 'status', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colStatus} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'status')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('items', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'items')}
                    className={getTableColumnClass(columns, 'items', 'px-2 py-2 text-center cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center justify-center gap-1">{RFQ.colItems} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'items')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('quotes', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'quotes')}
                    className={getTableColumnClass(columns, 'quotes', 'px-2 py-2 text-center cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center justify-center gap-1">{RFQ.colQuotes} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'quotes')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('budget', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'budget')}
                    className={getTableColumnClass(columns, 'budget', 'px-2.5 py-2 text-right cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center justify-end gap-1">{RFQ.colBudget} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'budget')}</span></span>
                  </th>
                  <th
                    scope="col"
                    onClick={createColumnSortClickHandler('delivery', setTableSort)}
                    aria-sort={getTableAriaSort(tableSort, 'delivery')}
                    className={getTableColumnClass(columns, 'delivery', 'px-2.5 py-2 cursor-pointer select-none whitespace-nowrap border-r border-slate-200 dark:border-gray-800 hover:bg-slate-200/60 dark:hover:bg-gray-800')}
                  >
                    <span className="inline-flex items-center gap-1">{RFQ.colDelivery} <span aria-hidden="true">{getSortIndicatorSymbol(tableSort, 'delivery')}</span></span>
                  </th>
                  <th scope="col" className={getTableColumnClass(columns, 'actions', 'px-2.5 py-2 text-right whitespace-nowrap')}>
                    {RFQ.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-gray-800 text-slate-800 dark:text-gray-200">
                {visibleRFQs.map((rfq) => (
                  <tr key={rfq.id} className="hover:bg-indigo-50/40 dark:hover:bg-indigo-950/20 transition-colors">
                    <td className={getTableColumnClass(columns, 'rfqNumber', 'px-2.5 py-1.5 align-middle whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      <span className="mono text-[11px] font-bold text-indigo-700 dark:text-indigo-300" title={rfq.rfqNumber}>{rfq.rfqNumber}</span>
                    </td>
                    <td className={getTableColumnClass(columns, 'createdAt', 'px-2.5 py-1.5 align-middle mono tabular-nums whitespace-nowrap text-[11px] border-r border-slate-100 dark:border-gray-800/60')}>
                      {formatIndianDate(rfq.createdAt) || RFQ.deliveryDateUnset}
                    </td>
                    <td className={getTableColumnClass(columns, 'title', 'px-2.5 py-1.5 align-middle max-w-[220px] border-r border-slate-100 dark:border-gray-800/60')}>
                      <span className="block truncate font-bold text-slate-900 dark:text-white" title={rfq.title}>
                        {rfq.title}
                      </span>
                    </td>
                    <td className={getTableColumnClass(columns, 'category', 'px-2.5 py-1.5 align-middle max-w-[180px] border-r border-slate-100 dark:border-gray-800/60')}>
                      <span className="block truncate text-[11px] text-slate-600 dark:text-gray-300" title={rfq.category}>
                        {rfq.category}
                      </span>
                    </td>
                    <td className={getTableColumnClass(columns, 'sourcingMode', 'px-2.5 py-1.5 align-middle whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      {modeBadge(rfq.sourcingMode)}
                    </td>
                    <td className={getTableColumnClass(columns, 'source', 'px-2.5 py-1.5 align-middle whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      {sourceBadge(rfq.source)}
                    </td>
                    <td className={getTableColumnClass(columns, 'status', 'px-2.5 py-1.5 align-middle whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      {statusBadge(rfq.status)}
                    </td>
                    <td className={getTableColumnClass(columns, 'items', 'px-2 py-1.5 align-middle text-center whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      <span className="mono font-bold text-slate-900 dark:text-white tabular-nums">
                        {(rfq.extractedEntities || []).length}
                      </span>
                    </td>
                    <td className={getTableColumnClass(columns, 'quotes', 'px-2 py-1.5 align-middle text-center whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      <span className="text-[11px] text-slate-600 dark:text-gray-300">
                        {formatString(RFQ.quotesReceivedLabel, { count: getEffectiveQuoteCount(rfq) })}
                      </span>
                    </td>
                    <td className={getTableColumnClass(columns, 'budget', 'px-2.5 py-1.5 align-middle text-right mono font-semibold tabular-nums whitespace-nowrap border-r border-slate-100 dark:border-gray-800/60')}>
                      {rfq.budget > 0 ? (
                        formatCurrency(rfq.budget, rfq.currency)
                      ) : (
                        <span className="text-slate-400 dark:text-gray-500 font-normal">{RFQ.budgetUnset}</span>
                      )}
                    </td>
                    <td className={getTableColumnClass(columns, 'delivery', 'px-2.5 py-1.5 align-middle mono tabular-nums whitespace-nowrap text-[11px] border-r border-slate-100 dark:border-gray-800/60')}>
                      {formatIndianDate(rfq.targetDeliveryDate) || RFQ.deliveryDateUnset}
                    </td>
                    <td className={getTableColumnClass(columns, 'actions', 'px-2.5 py-1.5 align-middle whitespace-nowrap')}>
                      <div className="flex items-center justify-end gap-1">
                        <button
                          type="button"
                          onClick={() => onViewDetails(rfq)}
                          className="btn btn-secondary btn-xs font-bold flex items-center gap-1 px-2 py-1"
                          aria-label={formatString(RFQ.viewDetailsAria, { rfqNumber: rfq.rfqNumber })}
                        >
                          <FileText size={11} /> {RFQ.detailsAction}
                        </button>
                        <button
                          type="button"
                          onClick={() => handleViewQuotes(rfq)}
                          className="btn btn-primary btn-xs font-bold flex items-center gap-1 px-2 py-1"
                          aria-label={formatString(RFQ.viewQuotesAria, { rfqNumber: rfq.rfqNumber })}
                        >
                          {RFQ.quotesAction} <ArrowRight size={11} />
                        </button>
                        <button
                          type="button"
                          onClick={() => openRFQDeepDive(rfq)}
                          className="p-1 rounded-lg text-slate-400 hover:text-indigo-700 dark:hover:text-indigo-300 hover:bg-slate-100 dark:hover:bg-gray-800"
                          aria-label={formatString(RFQ.viewFollowUpsAria, { rfqNumber: rfq.rfqNumber })}
                          title={RFQ.followUpsAction}
                        >
                          <Eye size={13} />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}

                {isLoadingRFQs && filteredRFQs.length === 0 && (
                  <tr>
                    <td colSpan={12} className="p-10 text-center text-slate-400 dark:text-gray-500">
                      <div className="flex items-center justify-center gap-2">
                        <Loader2 size={16} className="animate-spin text-indigo-600 dark:text-indigo-400" />
                        <span className="text-xs font-semibold text-slate-700 dark:text-slate-300">Loading procurement RFQs...</span>
                      </div>
                    </td>
                  </tr>
                )}

                {!isLoadingRFQs && filteredRFQs.length === 0 && (
                  <tr>
                    <td colSpan={12} className="p-8 text-center text-slate-400 dark:text-gray-500">
                      {RFQ.noMatchesMessage}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
            </div>
            {hasVerticalOverflow && (
              <div
                ref={verticalScrollRef}
                data-testid="rfq-summary-vertical-scroller"
                onScroll={handleVerticalScroll}
                className="w-[14px] shrink-0 max-h-[calc(100vh-300px)] border-l border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-800/50 vendor-directory-table-scroll vendor-directory-firefox-vscroll focus:outline-none"
                tabIndex={-1}
                aria-hidden="true"
              >
                <div style={{ width: '1px', height: `${tableScrollHeight}px` }} />
              </div>
            )}
          </div>

          {/* ── Pinned Full-Width Pagination Bar ── */}
          {filteredRFQs.length > 0 && (
            <div className="shrink-0 flex flex-col sm:flex-row sm:items-center justify-between gap-2 px-4 py-2 border-t border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-950/60 text-xs">
              <div className="flex items-center gap-3 flex-wrap">
                <span className="text-slate-500 dark:text-gray-400 mono">
                  {formatString(RFQ.pageRange, {
                    from: startIndex + 1,
                    to: Math.min(startIndex + pageSize, filteredRFQs.length),
                    total: filteredRFQs.length,
                  })}
                </span>
                <div className="flex items-center gap-1.5">
                  <label htmlFor="rfq-page-size" className="text-slate-500 dark:text-gray-400">
                    {RFQ.rowsPerPageLabel}
                  </label>
                  <select
                    id="rfq-page-size"
                    value={pageSize}
                    onChange={(e) => {
                      setPageSize(Number(e.target.value));
                      resetToFirstPage();
                    }}
                    className="text-xs font-semibold !py-1 !px-2 w-auto"
                  >
                    {PAGE_SIZE_OPTIONS.map((size) => (
                      <option key={size} value={size}>
                        {size}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => setPage(currentPage - 1)}
                  disabled={currentPage <= 1}
                  className="btn btn-secondary btn-xs disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label={RFQ.previousPageAria}
                >
                  <ChevronLeft size={13} />
                </button>
                {paginationItems.map((item, idx) =>
                  item === 'ellipsis' ? (
                    <span key={`ellipsis-${idx}`} className="px-1.5 text-slate-400 select-none">
                      …
                    </span>
                  ) : (
                    <button
                      key={item}
                      type="button"
                      onClick={() => setPage(item)}
                      aria-current={item === currentPage ? 'page' : undefined}
                      className={`min-w-[26px] h-[26px] px-1.5 rounded-md text-xs font-bold mono border transition-colors ${
                        item === currentPage
                          ? 'bg-indigo-600 text-white border-indigo-600'
                          : 'bg-white dark:bg-gray-900 text-slate-700 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-100 dark:hover:bg-gray-800'
                      }`}
                    >
                      {item}
                    </button>
                  )
                )}
                <button
                  type="button"
                  onClick={() => setPage(currentPage + 1)}
                  disabled={currentPage >= totalPages}
                  className="btn btn-secondary btn-xs disabled:opacity-40 disabled:cursor-not-allowed"
                  aria-label={RFQ.nextPageAria}
                >
                  <ChevronRight size={13} />
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Multi-channel follow-up telemetry for the row the buyer picked. */}
      <RFQFollowUpDeepDiveModal
        isOpen={deepDiveModalOpen}
        onClose={() => setDeepDiveModalOpen(false)}
        rfq={selectedRFQForDeepDive}
      />
    </div>
  );
}
