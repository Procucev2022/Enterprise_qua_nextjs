'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useApp } from '@/lib/store';
import {
  BUYER_DASHBOARD_ACTION_BADGE_CLASSES,
  BUYER_DASHBOARD_AGING_TILE_CLASSES,
  BUYER_DASHBOARD_CATEGORIES,
  BUYER_DASHBOARD_DATE_RANGES,
  BUYER_DASHBOARD_TABS,
} from '@/lib/constants';
import { getSettledApiWrites } from '@/lib/apiMutationTracker';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type {
  BuyerDashboardCategoryPieSlice,
  BuyerDashboardDateRange,
  BuyerDashboardOverviewResponse,
  BuyerDashboardTab,
  BuyerDashboardVendorSummaryResponse,
  RFQItem,
} from '@/lib/types';
import {
  buildBuyerDashboardSnapshot,
  buildBuyerSuppliersDashboardMetrics,
  buildMergedAiOutreachFeed,
  formatInrAmount,
} from '@/app/buyer/buyerDashboardAnalytics';
import { authClient } from '@/lib/authClient';
import {
  fetchBuyerDashboardOverview,
  getCachedBuyerDashboardOverview,
} from '@/lib/buyerDashboardClient';
import {
  fetchBuyerDashboardVendorSummary,
  getCachedBuyerDashboardVendorSummary,
} from '@/lib/rfqClient';
import { RFQFollowUpDeepDiveModal } from '@/app/components/Modals';
import { LoadingState, LoadingValue, SyncingIndicator } from '@/app/components/LoadingIndicators';
import {
  Bot,
  ChevronRight,
  Plus,
  Search,
  X,
} from 'lucide-react';

interface CommandCenterProps {
  onNavigateToWizard: () => void;
  onNavigateToMatrix: (rfq?: RFQItem) => void;
  onNavigateToSubscription?: () => void;
  onNavigateToDirectory?: () => void;
}

export default function CommandCenter({
  onNavigateToWizard,
  onNavigateToMatrix,
}: CommandCenterProps) {
  const {
    rfqs,
    aiFeed,
    activeBuyerAccount,
    currentUserSession,
    setSelectedRFQForMatrix,
    selectedRFQForDeepDive,
    setSelectedRFQForDeepDive,
    deepDiveModalOpen,
    setDeepDiveModalOpen,
    openRFQDeepDive,
    isLoadingRFQs,
    isLoadingAIFeed,
    ensureRFQs,
    ensureAIFeed,
  } = useApp();

  const [activeTab, setActiveTab] = useState<BuyerDashboardTab>('overview');
  const [dateRange, setDateRange] = useState<BuyerDashboardDateRange>('7d');
  const [selectedCategory, setSelectedCategory] = useState<string>('All categories');
  const [rfqSearchTerm, setRfqSearchTerm] = useState<string>('');
  const [rfqSourceFilter, setRfqSourceFilter] = useState<
    'all' | 'email_gateway' | 'web_portal' | 'manual_entry'
  >('all');
  const [feedChannelFilter, setFeedChannelFilter] = useState<
    'all' | 'call' | 'whatsapp' | 'sms' | 'email'
  >('all');
  const hasSessionToken = Boolean(
    typeof authClient?.getToken === 'function' && authClient.getToken()
  );
  const settledWrites = getSettledApiWrites();
  const accountScopeKey = activeBuyerAccount?.id || currentUserSession?.id || '';
  const activeOverviewKey = `${accountScopeKey}|${settledWrites}|${dateRange}|${selectedCategory.trim().toLowerCase()}`;
  const activeSuppliersKey = activeOverviewKey;

  const [overviewData, setOverviewData] = useState<BuyerDashboardOverviewResponse | null>(() =>
    typeof getCachedBuyerDashboardOverview === 'function'
      ? getCachedBuyerDashboardOverview({ dateRange, category: selectedCategory })
      : null
  );
  const [loadedOverviewKey, setLoadedOverviewKey] = useState<string | null>(() =>
    typeof getCachedBuyerDashboardOverview === 'function' &&
    getCachedBuyerDashboardOverview({ dateRange, category: selectedCategory })
      ? activeOverviewKey
      : null
  );
  const [isLoadingOverview, setIsLoadingOverview] = useState<boolean>(() =>
    hasSessionToken &&
    !(
      typeof getCachedBuyerDashboardOverview === 'function' &&
      getCachedBuyerDashboardOverview({ dateRange, category: selectedCategory })
    )
  );
  const overviewRequestIdRef = useRef<number>(0);

  const [vendorSummary, setVendorSummary] = useState<BuyerDashboardVendorSummaryResponse | null>(() =>
    typeof getCachedBuyerDashboardVendorSummary === 'function'
      ? getCachedBuyerDashboardVendorSummary({ dateRange, category: selectedCategory })
      : null
  );
  const [loadedSuppliersKey, setLoadedSuppliersKey] = useState<string | null>(() =>
    typeof getCachedBuyerDashboardVendorSummary === 'function' &&
    getCachedBuyerDashboardVendorSummary({ dateRange, category: selectedCategory })
      ? activeSuppliersKey
      : null
  );
  const [isLoadingVendorSummary, setIsLoadingVendorSummary] = useState<boolean>(false);
  const suppliersRequestIdRef = useRef<number>(0);
  const vendorSummaryCacheRef = useRef<Map<string, { data: BuyerDashboardVendorSummaryResponse; fetchedAt: number }>>(new Map());
  const [invitedPopupOpen, setInvitedPopupOpen] = useState<boolean>(false);
  const [supplierCategoryMode, setSupplierCategoryMode] = useState<'available' | 'invited'>('available');
  const [selectedPiePopup, setSelectedPiePopup] = useState<{
    slice: BuyerDashboardCategoryPieSlice;
    valueLabel: string;
  } | null>(null);

  const strings = UI_STRINGS.buyerDashboard;
  const activeRangeLabel =
    BUYER_DASHBOARD_DATE_RANGES.find((r) => r.id === dateRange)?.label ||
    BUYER_DASHBOARD_DATE_RANGES[0].label;

  const fallbackSnapshot = useMemo(
    () =>
      buildBuyerDashboardSnapshot({
        rfqs,
        aiFeed,
        dateRange,
        selectedCategory,
        useLiveData: true,
      }),
    [rfqs, aiFeed, dateRange, selectedCategory]
  );

  const snapshot = overviewData?.snapshot ?? fallbackSnapshot;

  const categoryOptions = useMemo(() => {
    const serverCategories = Array.isArray(overviewData?.categoryOptions) ? overviewData.categoryOptions : [];
    const dynamicCategories = rfqs
      .map((r) => r.category)
      .filter((c): c is string => Boolean(c && c.trim()));
    return Array.from(new Set([...BUYER_DASHBOARD_CATEGORIES, ...serverCategories, ...dynamicCategories]));
  }, [overviewData, rfqs]);

  useEffect(() => {
    if (typeof fetchBuyerDashboardOverview !== 'function') return;
    const cached =
      typeof getCachedBuyerDashboardOverview === 'function'
        ? getCachedBuyerDashboardOverview({ dateRange, category: selectedCategory })
        : null;
    if (cached) {
      setOverviewData(cached);
      setLoadedOverviewKey(activeOverviewKey);
      setIsLoadingOverview(false);
      return;
    }
    const controller = new AbortController();
    const requestId = ++overviewRequestIdRef.current;
    let cancelled = false;
    if (hasSessionToken) {
      setIsLoadingOverview(true);
    }
    void fetchBuyerDashboardOverview({
      dateRange,
      category: selectedCategory,
      signal: controller.signal,
    }).then((res) => {
      if (cancelled || requestId !== overviewRequestIdRef.current) return;
      if (res) {
        setOverviewData(res);
      }
      setLoadedOverviewKey(activeOverviewKey);
      setIsLoadingOverview(false);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeOverviewKey, dateRange, hasSessionToken, selectedCategory]);

  const filteredRfqs = useMemo(() => {
    if (activeTab !== 'rfqs') return [];
    const query = rfqSearchTerm.trim().toLowerCase();
    return rfqs.filter((r) => {
      if (
        selectedCategory !== 'All categories' &&
        (r.category || '').toLowerCase() !== selectedCategory.toLowerCase()
      ) {
        return false;
      }
      if (rfqSourceFilter === 'email_gateway') {
        if (r.source !== 'email_gateway' && r.source !== 'email_upload') return false;
      } else if (rfqSourceFilter === 'web_portal') {
        if (
          r.source === 'email_gateway' ||
          r.source === 'email_upload' ||
          r.source === 'manual_entry'
        ) {
          return false;
        }
      } else if (rfqSourceFilter === 'manual_entry' && r.source !== 'manual_entry') {
        return false;
      }

      if (!query) return true;
      return (
        r.rfqNumber.toLowerCase().includes(query) ||
        r.title.toLowerCase().includes(query) ||
        (r.category || '').toLowerCase().includes(query)
      );
    });
  }, [activeTab, rfqs, selectedCategory, rfqSourceFilter, rfqSearchTerm]);

  useEffect(() => {
    if (activeTab === 'rfqs' && typeof ensureRFQs === 'function') {
      void ensureRFQs();
    } else if (activeTab === 'ai_activity') {
      if (typeof ensureAIFeed === 'function') {
        void ensureAIFeed();
      }
      if (typeof ensureRFQs === 'function') {
        void ensureRFQs();
      }
    }
  }, [activeTab, ensureAIFeed, ensureRFQs]);

  useEffect(() => {
    if (activeTab !== 'suppliers') return;
    const cached = vendorSummaryCacheRef.current.get(activeSuppliersKey);
    if (cached && Date.now() - cached.fetchedAt < 30_000) {
      setVendorSummary(cached.data);
      setLoadedSuppliersKey(activeSuppliersKey);
      setIsLoadingVendorSummary(false);
      return;
    }
    const clientCached =
      typeof getCachedBuyerDashboardVendorSummary === 'function'
        ? getCachedBuyerDashboardVendorSummary({ dateRange, category: selectedCategory })
        : null;
    if (clientCached) {
      vendorSummaryCacheRef.current.set(activeSuppliersKey, {
        data: clientCached,
        fetchedAt: Date.now(),
      });
      setVendorSummary(clientCached);
      setLoadedSuppliersKey(activeSuppliersKey);
      setIsLoadingVendorSummary(false);
      return;
    }
    if (typeof fetchBuyerDashboardVendorSummary !== 'function') return;
    const controller = new AbortController();
    const requestId = ++suppliersRequestIdRef.current;
    let cancelled = false;
    setIsLoadingVendorSummary(true);
    void fetchBuyerDashboardVendorSummary({
      dateRange,
      category: selectedCategory,
      signal: controller.signal,
    }).then((summary) => {
      if (cancelled || requestId !== suppliersRequestIdRef.current) return;
      if (summary) {
        vendorSummaryCacheRef.current.set(activeSuppliersKey, {
          data: summary,
          fetchedAt: Date.now(),
        });
        setVendorSummary(summary);
      }
      setLoadedSuppliersKey(activeSuppliersKey);
      setIsLoadingVendorSummary(false);
    });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [activeSuppliersKey, activeTab, dateRange, selectedCategory]);

  const isOverviewPending =
    isLoadingOverview || (hasSessionToken && loadedOverviewKey !== activeOverviewKey);
  const isSuppliersPending =
    isLoadingVendorSummary ||
    (hasSessionToken &&
      activeTab === 'suppliers' &&
      loadedSuppliersKey !== activeSuppliersKey &&
      !vendorSummaryCacheRef.current.has(activeSuppliersKey));

  const suppliersMetrics = useMemo(() => {
    if (activeTab !== 'suppliers') {
      return buildBuyerSuppliersDashboardMetrics({
        rfqs: [],
        vendorSummary: null,
        categoryFilter: 'all',
      });
    }
    return buildBuyerSuppliersDashboardMetrics({
      rfqs,
      vendorSummary,
      categoryFilter: selectedCategory === 'All categories' ? 'all' : selectedCategory,
    });
  }, [activeTab, rfqs, vendorSummary, selectedCategory]);

  const mergedAiFeed = useMemo(() => {
    if (activeTab !== 'ai_activity') return aiFeed;
    return buildMergedAiOutreachFeed(aiFeed, rfqs);
  }, [activeTab, aiFeed, rfqs]);

  const filteredFeed = useMemo(() => {
    if (feedChannelFilter === 'all') return mergedAiFeed;
    return mergedAiFeed.filter(
      (item) => String(item.channel || item.type || '').trim().toLowerCase() === feedChannelFilter
    );
  }, [mergedAiFeed, feedChannelFilter]);

  const maxFunnelCount = Math.max(1, snapshot.funnelStages[0]?.count || 1);
  const maxCategoryCount = Math.max(
    1,
    ...snapshot.categories.map((c) => c.count)
  );

  return (
    <div className="w-full min-w-0 space-y-4">
      {/* Single-Row Header Toolbar: Tabs on Left, Compact Filters & + Create RFQ on Right */}
      <div className="flex flex-wrap md:flex-nowrap items-center justify-between gap-2 border-b border-slate-200 dark:border-gray-800 pb-2 min-w-0">
        <div className="flex items-center gap-3 min-w-0 shrink">
          <nav
            aria-label={strings.pageTitle}
            className="flex items-center gap-3 lg:gap-4 xl:gap-5 overflow-x-auto min-w-0"
          >
            {BUYER_DASHBOARD_TABS.map((tab) => {
              const isActive = activeTab === tab.id;
              const label = strings.tabs[tab.labelKey];
              return (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  onClick={() => setActiveTab(tab.id)}
                  className={`pb-1.5 -mb-[9px] text-xs sm:text-[13px] whitespace-nowrap border-b-2 transition-colors ${
                    isActive
                      ? 'border-[#0B63F6] text-[#0B63F6] dark:text-blue-400 font-semibold'
                      : 'border-transparent text-slate-500 hover:text-[#0F172A] dark:text-gray-400 dark:hover:text-gray-200 font-medium'
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </nav>
          {(isLoadingRFQs || (activeTab === 'suppliers' && isSuppliersPending)) && (
            <SyncingIndicator active={true} />
          )}
        </div>

        <div className="flex flex-wrap sm:flex-nowrap items-center gap-1.5 shrink-0">
          <select
            aria-label={strings.dateRangeAriaLabel}
            value={dateRange}
            onChange={(e) => setDateRange(e.target.value as BuyerDashboardDateRange)}
            className="h-8 px-2 py-1 rounded-md border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-xs leading-tight font-medium text-[#0F172A] dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#0B63F6] whitespace-nowrap"
          >
            {BUYER_DASHBOARD_DATE_RANGES.map((range) => (
              <option key={range.id} value={range.id}>
                {range.label}
              </option>
            ))}
          </select>

          <select
            aria-label={strings.categoryFilterAriaLabel}
            value={selectedCategory}
            onChange={(e) => setSelectedCategory(e.target.value)}
            className="h-8 px-2 py-1 rounded-md border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-xs leading-tight font-medium text-[#0F172A] dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-[#0B63F6] whitespace-nowrap max-w-[140px] lg:max-w-[175px]"
          >
            {categoryOptions.map((cat) => (
              <option key={cat} value={cat}>
                {cat}
              </option>
            ))}
          </select>

          <button
            type="button"
            onClick={onNavigateToWizard}
            className="h-8 inline-flex items-center gap-1 px-3 rounded-md bg-[#0B63F6] hover:bg-blue-700 text-white text-xs font-semibold shadow-sm transition-colors whitespace-nowrap shrink-0"
          >
            <Plus className="w-3.5 h-3.5" />
            <span>{strings.aiRfqGeneratorBtn.replace(/^\+\s*/, '')}</span>
          </button>
        </div>
      </div>

      {/* Top KPI Metric Strip */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6 gap-3">
        <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 flex flex-col justify-between">
          <span className="text-[11px] font-medium text-slate-500 dark:text-gray-400">
            {strings.kpis.activeRfqs}
          </span>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {snapshot.activeRfqs}
            </LoadingValue>
          </div>
          <span className="text-[11px] text-slate-500 dark:text-gray-400 mt-1.5">
            <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
              {formatString(strings.kpis.activeRfqsSubTemplate, {
                awaiting: snapshot.awaitingCount,
                quoted: snapshot.quotedCount,
                ready: snapshot.readyCount,
              })}
            </LoadingValue>
          </span>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 flex flex-col justify-between">
          <span className="text-[11px] font-medium text-slate-500 dark:text-gray-400">
            {strings.kpis.supplierResponseRate}
          </span>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {formatString(strings.kpis.totalSpendValueTemplate, {
                lakhs: snapshot.totalSpendLakhs,
              })}
            </LoadingValue>
          </div>
          <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 mt-1.5">
            <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
              {formatString(strings.kpis.responseRateDeltaTemplate, {
                pts: snapshot.responseRateDeltaPts,
              })}
            </LoadingValue>
          </span>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 flex flex-col justify-between">
          <span className="text-[11px] font-medium text-slate-500 dark:text-gray-400">
            {strings.kpis.avgQuotesPerRfq}
          </span>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {snapshot.totalQuotations}
            </LoadingValue>
          </div>
          <span className="text-[11px] text-slate-500 dark:text-gray-400 mt-1.5">
            {strings.kpis.avgQuotesTarget}
          </span>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 flex flex-col justify-between">
          <span className="text-[11px] font-medium text-slate-500 dark:text-gray-400">
            {strings.kpis.timeToFirstQuote}
          </span>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {formatString(strings.kpis.timeToFirstQuoteSuffix, {
                hours: snapshot.timeToFirstQuoteHours,
              })}
            </LoadingValue>
          </div>
          <span className="text-[11px] font-medium text-emerald-600 dark:text-emerald-400 mt-1.5">
            <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
              {formatString(strings.kpis.timeToFirstQuoteSubTemplate, {
                hours: snapshot.timeToFirstQuoteFasterHours,
              })}
            </LoadingValue>
          </span>
        </div>

        <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 flex flex-col justify-between">
          <span className="text-[11px] font-medium text-slate-500 dark:text-gray-400">
            {strings.kpis.avgCycleTime}
          </span>
          <div className="text-2xl font-bold text-slate-900 dark:text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {formatString(strings.kpis.avgCycleTimeValueTemplate, {
                days: snapshot.avgCycleTimeDays,
              })}
            </LoadingValue>
          </div>
          <span className="text-[11px] text-slate-500 dark:text-gray-400 mt-1.5">
            {strings.kpis.avgCycleTimeSub}
          </span>
        </div>

        <button
          type="button"
          onClick={() => setActiveTab('rfqs')}
          className="text-left rounded-xl bg-[#155EEF] hover:bg-blue-700 text-white p-4 flex flex-col justify-between shadow-sm transition-colors"
        >
          <span className="text-[11px] font-medium text-blue-100">
            {strings.kpis.needsMyAction}
          </span>
          <div className="text-2xl font-bold text-white mt-1 tabular-nums">
            <LoadingValue loading={isOverviewPending} label={strings.loadingMetricAriaLabel} size={20}>
              {snapshot.needsActionCount}
            </LoadingValue>
          </div>
          <span className="text-[11px] font-semibold text-blue-50 underline underline-offset-2 mt-1.5">
            {strings.kpis.viewActionQueue}
          </span>
        </button>
      </div>

      {/* Tab Content */}
      {activeTab === 'overview' && (
        <div className="space-y-4">
          {/* Row 1: RFQ Funnel + Action Queue */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* RFQ Funnel */}
            <section className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 flex flex-col justify-between">
              <div>
                <div className="flex items-center justify-between gap-2 mb-4">
                  <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                    {strings.funnel.title}
                  </h2>
                  <span className="text-[11px] text-slate-500 dark:text-gray-400">
                    <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                      {formatString(strings.funnel.metaTemplate, {
                        range: activeRangeLabel,
                        count: snapshot.funnelCreatedTotal,
                      })}
                    </LoadingValue>
                  </span>
                </div>

                {isOverviewPending ? (
                  <LoadingState compact message={strings.loadingMetricAriaLabel} />
                ) : (
                  <div className="space-y-3">
                    {snapshot.funnelStages.map((stage) => {
                      const widthPct = Math.max(
                        4,
                        Math.min(100, Math.round((stage.count / maxFunnelCount) * 100))
                      );
                      return (
                        <div
                          key={stage.id}
                          className="grid grid-cols-[140px_1fr_36px] sm:grid-cols-[160px_1fr_42px] items-center gap-3"
                        >
                          <span className="text-xs text-slate-600 dark:text-gray-300 truncate">
                            {stage.label}
                          </span>
                          <div className="h-4 w-full rounded bg-slate-100 dark:bg-gray-800 overflow-hidden">
                            <div
                              className={`h-full rounded ${stage.barClassName} transition-all`}
                              style={{ width: `${widthPct}%` }}
                            />
                          </div>
                          <span className="text-xs font-semibold text-slate-800 dark:text-gray-200 text-right tabular-nums">
                            {stage.count}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="mt-4 rounded-lg bg-slate-50 dark:bg-gray-800/70 px-3 py-2 text-[11px] text-slate-600 dark:text-gray-300">
                <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                  {formatString(strings.funnel.biggestDropTemplate, {
                    stage: snapshot.biggestDropLabel,
                    percent: snapshot.biggestDropPercent,
                    noResponse: snapshot.noResponseYetCount,
                  })}
                </LoadingValue>
              </div>
            </section>

            {/* Action Queue */}
            <section className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5">
              <div className="flex items-center justify-between gap-2 mb-3.5">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  {strings.actionQueue.title}
                </h2>
                <button
                  type="button"
                  onClick={() => setActiveTab('rfqs')}
                  className="text-xs font-semibold text-[#155EEF] dark:text-blue-400 hover:underline"
                >
                  <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                    {formatString(strings.actionQueue.seeAllTemplate, {
                      count: snapshot.needsActionCount,
                    })}
                  </LoadingValue>
                </button>
              </div>

              {isOverviewPending ? (
                <LoadingState compact message={strings.loadingMetricAriaLabel} />
              ) : (
                <div className="space-y-2.5">
                  {snapshot.actionQueue.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setActiveTab(item.targetTab)}
                      className="w-full text-left rounded-lg border border-slate-200 dark:border-gray-800 hover:border-slate-300 dark:hover:border-gray-700 bg-slate-50/40 dark:bg-gray-800/30 px-3 py-2.5 flex items-center gap-3 transition-colors"
                    >
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-bold tracking-wide border shrink-0 ${
                          BUYER_DASHBOARD_ACTION_BADGE_CLASSES[item.badge]
                        }`}
                      >
                        {item.badge}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-semibold text-slate-900 dark:text-white truncate">
                          {item.title}
                        </div>
                        <div className="text-[11px] text-slate-500 dark:text-gray-400 truncate">
                          {item.subtitle}
                        </div>
                      </div>
                      <ChevronRight className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>

          {/* Row 2: Quote Intelligence Price Spread + Your Vendors vs Procucev Network */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
            {/* Quote intelligence: price spread */}
            <section className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-3.5">
                <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                  {strings.priceSpread.title}
                </h2>
                <span className="text-[11px] text-slate-500 dark:text-gray-400">
                  <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                    {strings.priceSpread.metaPrefix}{' '}
                    <strong className="text-emerald-700 dark:text-emerald-400 font-semibold">
                      {formatString(strings.priceSpread.metaValueTemplate, {
                        lakhs: snapshot.totalSpreadLakhs,
                      })}
                    </strong>{' '}
                    {formatString(strings.priceSpread.metaSuffixTemplate, {
                      count: snapshot.spreadAcrossRfqsCount,
                    })}
                  </LoadingValue>
                </span>
              </div>

              {isOverviewPending ? (
                <LoadingState compact message={strings.loadingMetricAriaLabel} />
              ) : snapshot.priceSpreadRows.length === 0 ? (
                <p className="text-xs text-slate-500 dark:text-gray-400 py-6 text-center">
                  {strings.priceSpread.emptyFiltered}
                </p>
              ) : (
                <div
                  className="w-full overflow-x-auto overflow-y-auto max-h-[268px] pr-1"
                  data-testid="price-spread-scroll-container"
                >
                  <table className="w-full text-left border-collapse">
                    <thead className="sticky top-0 z-10 bg-white dark:bg-gray-900">
                      <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                        <th className="pb-2 pr-3">{strings.priceSpread.columns.rfq}</th>
                        <th className="pb-2 px-2 whitespace-nowrap">{strings.priceSpread.columns.createdDate}</th>
                        <th className="pb-2 px-2 text-center">{strings.priceSpread.columns.quotes}</th>
                        <th className="pb-2 pl-2 text-right">{strings.priceSpread.columns.l1Quote}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 dark:divide-gray-800/80 text-xs">
                      {snapshot.priceSpreadRows.map((row) => (
                        <tr
                          key={row.id}
                          className="hover:bg-slate-50/70 dark:hover:bg-gray-800/40 transition-colors"
                        >
                          <td className="py-2.5 pr-3">
                            <div className="font-medium text-slate-900 dark:text-white">
                              {row.rfqTitle}
                            </div>
                            <div className="text-[10px] text-slate-400 dark:text-gray-500 font-mono">
                              {row.rfqNumber}
                            </div>
                          </td>
                          <td className="py-2.5 px-2 text-slate-600 dark:text-gray-300 whitespace-nowrap tabular-nums">
                            {row.createdDate}
                          </td>
                          <td className="py-2.5 px-2 text-center text-slate-700 dark:text-gray-300 tabular-nums">
                            {row.quotesCount}
                          </td>
                          <td className="py-2.5 pl-2 text-right font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums whitespace-nowrap">
                            {formatInrAmount(row.l1Quote)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>

            {/* Your vendors vs Procucev network */}
            <section className="lg:col-span-5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 flex flex-col justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white mb-3.5">
                  {strings.vendorComparison.title}
                </h2>

                <div className="grid grid-cols-2 gap-3 mb-4">
                  <div className="rounded-lg border border-slate-200 dark:border-gray-800 bg-slate-50/70 dark:bg-gray-800/40 p-3">
                    <div className="text-[11px] text-slate-500 dark:text-gray-400">
                      {strings.vendorComparison.yourVendorsLabel}
                    </div>
                    <div className="text-xl font-bold text-slate-900 dark:text-white mt-0.5 tabular-nums">
                      <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={16}>
                        {snapshot.vendorComparison.yourVendorsResponseRate}%
                      </LoadingValue>
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-gray-400">
                      {strings.vendorComparison.responseRateSub}
                    </div>
                  </div>

                  <div className="rounded-lg border border-emerald-200/80 dark:border-emerald-900/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-3">
                    <div className="text-[11px] text-emerald-800 dark:text-emerald-300">
                      {strings.vendorComparison.procucevNetworkLabel}
                    </div>
                    <div className="text-xl font-bold text-emerald-800 dark:text-emerald-300 mt-0.5 tabular-nums">
                      <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={16}>
                        {snapshot.vendorComparison.procucevNetworkResponseRate}%
                      </LoadingValue>
                    </div>
                    <div className="text-[11px] text-emerald-700 dark:text-emerald-400">
                      {strings.vendorComparison.responseRateSub}
                    </div>
                  </div>
                </div>

                <div className="space-y-2 text-xs">
                  <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-gray-800">
                    <span className="text-slate-500 dark:text-gray-400">
                      {strings.vendorComparison.quotesReceivedLabel}
                    </span>
                    <span className="font-semibold text-slate-800 dark:text-gray-200 tabular-nums">
                      <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                        {formatString(strings.vendorComparison.quotesReceivedValueTemplate, {
                          own: snapshot.vendorComparison.quotesReceivedOwn,
                          network: snapshot.vendorComparison.quotesReceivedNetwork,
                        })}
                      </LoadingValue>
                    </span>
                  </div>
                  <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-gray-800">
                    <span className="text-slate-500 dark:text-gray-400">
                      {strings.vendorComparison.timesL1Label}
                    </span>
                    <span className="font-semibold text-slate-800 dark:text-gray-200 tabular-nums">
                      <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                        {formatString(strings.vendorComparison.timesL1ValueTemplate, {
                          own: snapshot.vendorComparison.timesL1Own,
                          network: snapshot.vendorComparison.timesL1Network,
                        })}
                      </LoadingValue>
                    </span>
                  </div>
                  <div className="flex items-center justify-between py-1">
                    <span className="text-slate-500 dark:text-gray-400">
                      {strings.vendorComparison.newVendorsLabel}
                    </span>
                    <span className="font-bold text-emerald-700 dark:text-emerald-400 tabular-nums">
                      <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                        {snapshot.vendorComparison.newVendorsDiscovered}
                      </LoadingValue>
                    </span>
                  </div>
                </div>
              </div>

              <div className="mt-4 rounded-lg bg-slate-50 dark:bg-gray-800/70 px-3 py-2 text-[11px] text-slate-600 dark:text-gray-300">
                <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                  {formatString(strings.vendorComparison.calloutTemplate, {
                    percent: snapshot.vendorComparison.networkLowestSharePercent,
                  })}
                </LoadingValue>
              </div>
            </section>
          </div>

          {/* Row 3: RFQs by category + Aging & deadlines */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            {/* RFQs by category */}
            <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 flex flex-col justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white mb-4">
                  {strings.categories.title}
                </h2>
                {isOverviewPending ? (
                  <LoadingState compact message={strings.loadingMetricAriaLabel} />
                ) : (
                  <div className="space-y-3">
                    {snapshot.categories.map((cat) => {
                      const widthPct = Math.max(
                        8,
                        Math.min(100, Math.round((cat.count / maxCategoryCount) * 100))
                      );
                      return (
                        <div
                          key={cat.id}
                          className="grid grid-cols-[150px_1fr_76px] sm:grid-cols-[180px_1fr_84px] items-center gap-3"
                        >
                          <span className="text-xs text-slate-700 dark:text-gray-300 truncate">
                            {cat.name}
                          </span>
                          <div className="h-2.5 w-full rounded-full bg-slate-100 dark:bg-gray-800 overflow-hidden">
                            <div
                              className="h-full rounded-full bg-[#1E40AF] dark:bg-blue-500"
                              style={{ width: `${widthPct}%` }}
                            />
                          </div>
                          <span className="text-xs font-medium text-slate-700 dark:text-gray-300 text-right tabular-nums whitespace-nowrap">
                            {formatString(strings.categories.rowValueTemplate, {
                              count: cat.count,
                              lakhs: cat.quotedValueLakhs,
                            })}
                          </span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              <p className="text-[11px] text-slate-400 dark:text-gray-500 mt-4">
                {strings.categories.footerNote}
              </p>
            </section>

            {/* Aging & deadlines */}
            <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 flex flex-col justify-between">
              <div>
                <h2 className="text-sm font-bold text-slate-900 dark:text-white mb-3.5">
                  {strings.aging.title}
                </h2>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 mb-4">
                  {snapshot.agingBuckets.map((bucket) => (
                    <div
                      key={bucket.id}
                      className={`rounded-lg border px-3 py-2.5 text-center ${
                        BUYER_DASHBOARD_AGING_TILE_CLASSES[bucket.tone]
                      }`}
                    >
                      <div className="text-lg font-bold tabular-nums">
                        <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={14}>
                          {bucket.count}
                        </LoadingValue>
                      </div>
                      <div className="text-[11px] opacity-85">{bucket.label}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-2 text-xs">
                <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-gray-800">
                  <span className="text-slate-600 dark:text-gray-300">
                    {strings.aging.deadlinesNext48h}
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white tabular-nums">
                    <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                      {snapshot.deadlinesNext48h}
                    </LoadingValue>
                  </span>
                </div>
                <div className="flex items-center justify-between py-1 border-b border-slate-100 dark:border-gray-800">
                  <span className="text-slate-600 dark:text-gray-300">
                    {strings.aging.singleSourceRfqs}
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white tabular-nums">
                    <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                      {snapshot.singleSourceRfqs}
                    </LoadingValue>
                  </span>
                </div>
                <div className="flex items-center justify-between py-1">
                  <span className="text-slate-600 dark:text-gray-300">
                    {strings.aging.sameVendorL1}
                  </span>
                  <span className="font-semibold text-slate-900 dark:text-white tabular-nums">
                    <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                      {formatString(strings.aging.vendorsCountTemplate, {
                        count: snapshot.sameVendorL1Count,
                      })}
                    </LoadingValue>
                  </span>
                </div>
              </div>
            </section>
          </div>
        </div>
      )}

      {/* Sub-tab: Quote intelligence */}
      {activeTab === 'quote_intelligence' && (
        <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-bold text-slate-900 dark:text-white">
                {strings.priceSpread.title}
              </h2>
              <p className="text-xs text-slate-500 dark:text-gray-400">
                <LoadingValue loading={isOverviewPending} label={UI_STRINGS.loadingStates.value} size={11}>
                  {strings.priceSpread.metaPrefix}{' '}
                  <strong className="text-emerald-700 dark:text-emerald-400">
                    {formatString(strings.priceSpread.metaValueTemplate, {
                      lakhs: snapshot.totalSpreadLakhs,
                    })}
                  </strong>{' '}
                  {formatString(strings.priceSpread.metaSuffixTemplate, {
                    count: snapshot.spreadAcrossRfqsCount,
                  })}
                </LoadingValue>
              </p>
            </div>
            <button
              type="button"
              onClick={() => onNavigateToMatrix()}
              className="px-3 py-1.5 rounded-lg bg-[#155EEF] hover:bg-blue-700 text-white text-xs font-semibold transition-colors"
            >
              {strings.rfqsTab.openMatrix}
            </button>
          </div>

          {isOverviewPending ? (
            <LoadingState compact message={strings.loadingMetricAriaLabel} />
          ) : (
            <div className="w-full overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-slate-200 dark:border-gray-800 text-[10px] font-semibold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                    <th className="pb-2 pr-3">{strings.priceSpread.columns.rfq}</th>
                    <th className="pb-2 px-2 whitespace-nowrap">{strings.priceSpread.columns.createdDate}</th>
                    <th className="pb-2 px-2 text-center">{strings.priceSpread.columns.quotes}</th>
                    <th className="pb-2 pl-2 text-right">{strings.priceSpread.columns.l1Quote}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 dark:divide-gray-800 text-xs">
                  {snapshot.priceSpreadRows.map((row) => (
                    <tr key={row.id} className="hover:bg-slate-50 dark:hover:bg-gray-800/40">
                      <td className="py-3 pr-3">
                        <div className="font-semibold text-slate-900 dark:text-white">
                          {row.rfqTitle}
                        </div>
                        <div className="text-[11px] text-slate-400 font-mono">
                          {row.rfqNumber}
                        </div>
                      </td>
                      <td className="py-3 px-2 text-slate-600 dark:text-gray-300 whitespace-nowrap tabular-nums">
                        {row.createdDate}
                      </td>
                      <td className="py-3 px-2 text-center tabular-nums">{row.quotesCount}</td>
                      <td className="py-3 pl-2 text-right font-semibold text-emerald-700 dark:text-emerald-400 tabular-nums">
                        {formatInrAmount(row.l1Quote)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}

      {/* Sub-tab: Suppliers */}
      {activeTab === 'suppliers' && (
        <div className="space-y-4">
          {/* Row 1: Equal 50/50 Vendor Count Cards (Counts Only, No Response Rate) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
              <div className="text-sm font-bold text-[#0F172A] dark:text-white">
                {strings.suppliersTab.yourVendorsHeading}
              </div>
              <div className="text-3xl font-bold text-[#0F172A] dark:text-white mt-2 tabular-nums">
                <LoadingValue loading={isSuppliersPending} label={strings.loadingCountsAriaLabel} size={24}>
                  {suppliersMetrics.yourVendorsCount.toLocaleString('en-IN')}
                </LoadingValue>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
              <div className="text-sm font-bold text-[#0F172A] dark:text-white">
                {strings.suppliersTab.procucevNetworkHeading}
              </div>
              <div className="text-3xl font-bold text-[#0F172A] dark:text-white mt-2 tabular-nums">
                <LoadingValue loading={isSuppliersPending} label={strings.loadingCountsAriaLabel} size={24}>
                  {suppliersMetrics.procucevNetworkVendorsCount.toLocaleString('en-IN')}
                </LoadingValue>
              </div>
            </div>
          </div>

          {/* Row 2: Equal 50/50 Clickable Invited Vendor Cards (No Inline Pills or View Breakdown Button) */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <button
              type="button"
              onClick={() => setInvitedPopupOpen(true)}
              className="text-left rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 hover:border-[#0B63F6] dark:hover:border-blue-500 transition-colors focus:outline-none focus:ring-2 focus:ring-[#0B63F6]"
            >
              <div className="text-sm font-bold text-[#0F172A] dark:text-white">
                {strings.suppliersTab.yourVendorsInvitedHeading}
              </div>
              <div className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                <LoadingValue loading={isSuppliersPending} label={UI_STRINGS.loadingStates.value} size={11}>
                  {formatString(strings.suppliersTab.invitedAcrossTemplate, {
                    rfqs: suppliersMetrics.activeRfqsCount,
                  })}
                </LoadingValue>
              </div>
              <div className="text-3xl font-bold text-[#0F172A] dark:text-white mt-2 tabular-nums">
                <LoadingValue loading={isSuppliersPending} label={strings.loadingCountsAriaLabel} size={24}>
                  {suppliersMetrics.yourVendorsInvited.toLocaleString('en-IN')}
                </LoadingValue>
              </div>
              <div className="text-xs text-slate-500 dark:text-gray-400 mt-1">
                {strings.suppliersTab.invitedTotalSub}
              </div>
            </button>

            <button
              type="button"
              onClick={() => setInvitedPopupOpen(true)}
              className="text-left rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 hover:border-[#0B63F6] dark:hover:border-blue-500 transition-colors focus:outline-none focus:ring-2 focus:ring-[#0B63F6]"
            >
              <div className="text-sm font-bold text-[#0F172A] dark:text-white">
                {strings.suppliersTab.procucevVendorsInvitedHeading}
              </div>
              <div className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                <LoadingValue loading={isSuppliersPending} label={UI_STRINGS.loadingStates.value} size={11}>
                  {formatString(strings.suppliersTab.invitedAcrossTemplate, {
                    rfqs: suppliersMetrics.activeRfqsCount,
                  })}
                </LoadingValue>
              </div>
              <div className="text-3xl font-bold text-[#0F172A] dark:text-white mt-2 tabular-nums">
                <LoadingValue loading={isSuppliersPending} label={strings.loadingCountsAriaLabel} size={24}>
                  {suppliersMetrics.procucevVendorsInvited.toLocaleString('en-IN')}
                </LoadingValue>
              </div>
              <div className="text-xs text-slate-500 dark:text-gray-400 mt-1">
                {strings.suppliersTab.invitedTotalSub}
              </div>
            </button>
          </div>

          {/* Row 3: Two Toggle Buttons & Two Side-by-Side Category Pie Charts */}
          <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setSupplierCategoryMode('available')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  supplierCategoryMode === 'available'
                    ? 'bg-[#0B63F6] text-white'
                    : 'border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-700 dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-800'
                }`}
              >
                {strings.suppliersTab.toggleAvailable}
              </button>
              <button
                type="button"
                onClick={() => setSupplierCategoryMode('invited')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                  supplierCategoryMode === 'invited'
                    ? 'bg-[#0B63F6] text-white'
                    : 'border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-700 dark:text-gray-300 hover:bg-slate-50 dark:hover:bg-gray-800'
                }`}
              >
                {strings.suppliersTab.toggleInvited}
              </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
              <SupplierCategoryPieChart
                title={strings.suppliersTab.rfqPieTitle}
                subtitle={strings.suppliersTab.rfqPieSubtitle}
                slices={suppliersMetrics.rfqCategoryBreakdown}
                emptyText={strings.suppliersTab.pieEmpty}
                loading={isSuppliersPending}
                loadingText={strings.loadingCountsAriaLabel}
                onSelectSlice={(slice) =>
                  setSelectedPiePopup({
                    slice,
                    valueLabel: strings.suppliersTab.piePopupRfqLabel,
                  })
                }
              />

              <SupplierCategoryPieChart
                title={
                  supplierCategoryMode === 'available'
                    ? strings.suppliersTab.availableVendorPieTitle
                    : strings.suppliersTab.invitedVendorPieTitle
                }
                subtitle={
                  supplierCategoryMode === 'available'
                    ? strings.suppliersTab.availableVendorPieSubtitle
                    : strings.suppliersTab.invitedVendorPieSubtitle
                }
                slices={
                  supplierCategoryMode === 'available'
                    ? suppliersMetrics.availableVendorCategories
                    : suppliersMetrics.invitedVendorCategories
                }
                emptyText={strings.suppliersTab.pieEmpty}
                loading={isSuppliersPending}
                loadingText={strings.loadingCountsAriaLabel}
                onSelectSlice={(slice) =>
                  setSelectedPiePopup({
                    slice,
                    valueLabel:
                      supplierCategoryMode === 'available'
                        ? strings.suppliersTab.piePopupVendorLabel
                        : strings.suppliersTab.piePopupInvitedLabel,
                  })
                }
              />
            </div>
          </section>

          {/* Shared Floating Popup: Invited Vendors by RFQ */}
          {invitedPopupOpen && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={strings.suppliersTab.invitedPopupTitle}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
            >
              <div className="w-full max-w-lg rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-xl p-5 space-y-3">
                <div className="flex items-start justify-between gap-3 border-b border-slate-100 dark:border-gray-800 pb-3">
                  <div>
                    <h3 className="text-sm font-bold text-[#0F172A] dark:text-white">
                      {strings.suppliersTab.invitedPopupTitle}
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-gray-400 mt-0.5">
                      <LoadingValue loading={isSuppliersPending} label={UI_STRINGS.loadingStates.value} size={11}>
                        {formatString(strings.suppliersTab.invitedPopupSubtitleTemplate, {
                          rfqs: suppliersMetrics.activeRfqsCount,
                        })}
                      </LoadingValue>
                    </p>
                  </div>
                  <button
                    type="button"
                    aria-label={strings.suppliersTab.closePopup}
                    onClick={() => setInvitedPopupOpen(false)}
                    className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-gray-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>

                {isSuppliersPending ? (
                  <LoadingState compact message={strings.loadingCountsAriaLabel} />
                ) : suppliersMetrics.rfqInvitedBreakdown.length === 0 ? (
                  <p className="text-xs text-slate-500 dark:text-gray-400 py-4 text-center">
                    {strings.suppliersTab.invitedPopupEmpty}
                  </p>
                ) : (
                  <div className="max-h-64 overflow-y-auto divide-y divide-slate-100 dark:divide-gray-800">
                    {suppliersMetrics.rfqInvitedBreakdown.map((row) => (
                      <div
                        key={row.rfqId}
                        className="py-2 flex items-center justify-between gap-3 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="font-semibold text-[#0F172A] dark:text-white truncate">
                            {row.rfqNumber}
                          </div>
                          <div className="text-slate-500 dark:text-gray-400 truncate">
                            {row.title}
                          </div>
                        </div>
                        <div className="shrink-0 font-medium text-slate-700 dark:text-gray-300 tabular-nums">
                          {formatString(strings.suppliersTab.invitedPopupRowTemplate, {
                            own: row.yourVendorsInvited.toLocaleString('en-IN'),
                            network: row.procucevVendorsInvited.toLocaleString('en-IN'),
                          })}
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 border-t border-slate-100 dark:border-gray-800 pt-3">
                  <span className="text-xs font-medium text-slate-600 dark:text-gray-300">
                    {formatString(strings.suppliersTab.invitedPopupSummaryTemplate, {
                      own: suppliersMetrics.yourVendorsInvited.toLocaleString('en-IN'),
                      network: suppliersMetrics.procucevVendorsInvited.toLocaleString('en-IN'),
                    })}
                  </span>
                  <button
                    type="button"
                    onClick={() => setInvitedPopupOpen(false)}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 text-xs font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-800"
                  >
                    {strings.suppliersTab.closePopup}
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Floating Popup: Category Pie Slice Details */}
          {selectedPiePopup && (
            <div
              role="dialog"
              aria-modal="true"
              aria-label={selectedPiePopup.slice.name}
              className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 p-4"
            >
              <div className="w-full max-w-sm rounded-xl border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-900 shadow-xl p-5 space-y-3">
                <div className="flex items-start justify-between gap-3">
                  <div className="flex items-center gap-2 min-w-0">
                    <span
                      className="w-3 h-3 rounded-full shrink-0"
                      style={{ backgroundColor: selectedPiePopup.slice.color }}
                    />
                    <h3 className="text-sm font-bold text-[#0F172A] dark:text-white truncate">
                      {selectedPiePopup.slice.name}
                    </h3>
                  </div>
                  <button
                    type="button"
                    aria-label={strings.suppliersTab.closePopup}
                    onClick={() => setSelectedPiePopup(null)}
                    className="p-1 rounded-md text-slate-400 hover:text-slate-700 dark:hover:text-gray-200"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="text-xs text-slate-600 dark:text-gray-300 space-y-1">
                  <div>
                    {selectedPiePopup.valueLabel}:{' '}
                    <span className="font-bold text-[#0F172A] dark:text-white tabular-nums">
                      {selectedPiePopup.slice.count.toLocaleString('en-IN')}
                    </span>
                  </div>
                  <div>
                    {formatString(strings.suppliersTab.piePopupShareTemplate, {
                      percent: selectedPiePopup.slice.percent,
                    })}
                  </div>
                </div>
                <div className="flex justify-end pt-1">
                  <button
                    type="button"
                    onClick={() => setSelectedPiePopup(null)}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 dark:border-gray-700 text-xs font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-800"
                  >
                    {strings.suppliersTab.closePopup}
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>
      )}

      {/* Sub-tab: RFQs */}
      {activeTab === 'rfqs' && (
        <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-md">
              <Search className="w-3.5 h-3.5 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={rfqSearchTerm}
                onChange={(e) => setRfqSearchTerm(e.target.value)}
                placeholder={strings.rfqsTab.searchPlaceholder}
                className="w-full h-9 pl-8 pr-3 rounded-lg border border-slate-200 dark:border-gray-700 bg-white dark:bg-gray-950 text-xs text-slate-800 dark:text-gray-200 focus:outline-none focus:ring-2 focus:ring-blue-500"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: 'all', label: strings.rfqsTab.allSources },
                  { id: 'email_gateway', label: strings.rfqsTab.emailUpload },
                  { id: 'web_portal', label: strings.rfqsTab.aiRfqCreate },
                  { id: 'manual_entry', label: strings.rfqsTab.manualRfq },
                ] as const
              ).map((src) => (
                <button
                  key={src.id}
                  type="button"
                  onClick={() => setRfqSourceFilter(src.id)}
                  className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border transition-colors ${
                    rfqSourceFilter === src.id
                      ? 'bg-[#155EEF] text-white border-[#155EEF]'
                      : 'bg-white dark:bg-gray-900 text-slate-600 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-50'
                  }`}
                >
                  {src.label}
                </button>
              ))}
            </div>
          </div>

          {isLoadingRFQs && filteredRfqs.length === 0 ? (
            <LoadingState compact message={UI_STRINGS.loadingStates.messages.rfqs} />
          ) : filteredRfqs.length === 0 ? (
            <div className="py-10 text-center space-y-1">
              <p className="text-sm font-semibold text-slate-700 dark:text-gray-200">
                {strings.rfqsTab.emptyTitle}
              </p>
              <p className="text-xs text-slate-500 dark:text-gray-400">
                {strings.rfqsTab.emptySubtitle}
              </p>
            </div>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-gray-800">
              {filteredRfqs.map((rfq) => {
                const quoteCount = Math.max(
                  Array.isArray(rfq.quotes) ? rfq.quotes.length : 0,
                  rfq.quotesCount || 0
                );
                return (
                  <div
                    key={rfq.id}
                    className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                  >
                    <div className="min-w-0">
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-xs font-mono font-bold text-slate-900 dark:text-white">
                          {rfq.rfqNumber}
                        </span>
                        <span className="text-[11px] px-2 py-0.5 rounded bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 font-medium">
                          {rfq.status}
                        </span>
                        <span className="text-[11px] text-slate-500 dark:text-gray-400">
                          {rfq.category}
                        </span>
                      </div>
                      <div className="text-xs font-medium text-slate-800 dark:text-gray-200 truncate mt-0.5">
                        {rfq.title}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-xs text-slate-600 dark:text-gray-300 tabular-nums">
                        {formatString(strings.rfqsTab.quotesLabelTemplate, {
                          count: quoteCount,
                        })}
                      </span>
                      <button
                        type="button"
                        onClick={() => openRFQDeepDive(rfq)}
                        className="px-2.5 py-1 rounded-md border border-slate-200 dark:border-gray-700 text-[11px] font-semibold text-slate-700 dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-800"
                      >
                        {strings.rfqsTab.openDeepDive}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setSelectedRFQForMatrix(rfq);
                          onNavigateToMatrix(rfq);
                        }}
                        className="px-2.5 py-1 rounded-md bg-[#155EEF] text-white text-[11px] font-semibold hover:bg-blue-700"
                      >
                        {strings.rfqsTab.openMatrix}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </section>
      )}

      {/* Sub-tab: AI activity */}
      {activeTab === 'ai_activity' && (
        <section className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bot className="w-4 h-4 text-[#155EEF]" />
              <h2 className="text-sm font-bold text-slate-900 dark:text-white">
                {strings.aiTab.title}
              </h2>
              {isLoadingAIFeed && <SyncingIndicator active={Boolean(isLoadingAIFeed)} />}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {(['all', 'call', 'whatsapp', 'sms', 'email'] as const).map(
                (channel) => (
                  <button
                    key={channel}
                    type="button"
                    onClick={() => setFeedChannelFilter(channel)}
                    className={`px-2.5 py-1 rounded-md text-[11px] font-semibold border capitalize transition-colors ${
                      feedChannelFilter === channel
                        ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-900'
                        : 'bg-white dark:bg-gray-900 text-slate-600 dark:text-gray-300 border-slate-200 dark:border-gray-700 hover:bg-slate-50'
                    }`}
                  >
                    {channel === 'all' ? strings.aiTab.allChannels : channel}
                  </button>
                )
              )}
            </div>
          </div>

          {isLoadingAIFeed && filteredFeed.length === 0 ? (
            <LoadingState compact message={UI_STRINGS.loadingStates.messages.outreachFeed} />
          ) : filteredFeed.length === 0 ? (
            <p className="text-xs text-slate-500 dark:text-gray-400 py-8 text-center">
              {strings.aiTab.emptyFeed}
            </p>
          ) : (
            <div className="divide-y divide-slate-100 dark:divide-gray-800">
              {filteredFeed.map((item) => (
                <div key={item.id} className="py-2.5 flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900 dark:text-white">
                      {item.title}
                    </div>
                    <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
                      {item.message}
                    </p>
                    <div className="text-[10px] text-slate-400 mt-0.5">
                      {item.recipient} • {item.rfqNumber}
                    </div>
                  </div>
                  <span className="text-[10px] text-slate-400 shrink-0">
                    {item.timeAgo || item.timestamp}
                  </span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {/* Bottom Qua AI Activity Summary Strip */}
      <div className="rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 px-4 py-3 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2">
        <p className="text-xs text-slate-600 dark:text-gray-300">
          {formatString(strings.aiStrip.summaryTemplate, {
            vendors: snapshot.aiContactedVendors,
            rfqs: snapshot.activeRfqs,
            hours: snapshot.aiSavedHours,
          })}
        </p>
        <button
          type="button"
          onClick={() => setActiveTab('ai_activity')}
          className="text-xs font-semibold text-[#155EEF] dark:text-blue-400 hover:underline self-start sm:self-auto whitespace-nowrap"
        >
          {strings.aiStrip.viewAiActivity}
        </button>
      </div>

      {/* Follow-Up Deep Dive Modal */}
      {deepDiveModalOpen && selectedRFQForDeepDive && (
        <RFQFollowUpDeepDiveModal
          isOpen={deepDiveModalOpen}
          onClose={() => {
            setDeepDiveModalOpen(false);
            setSelectedRFQForDeepDive(null);
          }}
          rfq={selectedRFQForDeepDive}
        />
      )}
    </div>
  );
}

interface SupplierCategoryPieChartProps {
  title: string;
  subtitle: string;
  slices: BuyerDashboardCategoryPieSlice[];
  emptyText: string;
  loading?: boolean;
  loadingText?: string;
  onSelectSlice: (slice: BuyerDashboardCategoryPieSlice) => void;
}

function SupplierCategoryPieChart({
  title,
  subtitle,
  slices,
  emptyText,
  loading,
  loadingText,
  onSelectSlice,
}: SupplierCategoryPieChartProps) {
  const total = slices.reduce((sum, s) => sum + s.count, 0);
  if (loading && (slices.length === 0 || total === 0)) {
    return (
      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#0F172A] dark:text-white">{title}</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400">{subtitle}</p>
        </div>
        <div className="rounded-lg border border-dashed border-slate-200 dark:border-gray-800">
          <LoadingState compact message={loadingText} />
        </div>
      </div>
    );
  }
  if (slices.length === 0 || total === 0) {
    return (
      <div className="space-y-3">
        <div>
          <h3 className="text-sm font-bold text-[#0F172A] dark:text-white">{title}</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400">{subtitle}</p>
        </div>
        <div className="rounded-lg border border-dashed border-slate-200 dark:border-gray-800 py-8 text-center text-xs text-slate-500 dark:text-gray-400">
          {emptyText}
        </div>
      </div>
    );
  }

  const cx = 72;
  const cy = 72;
  const r = 64;

  const handleSliceKeyDown = (e: React.KeyboardEvent, slice: BuyerDashboardCategoryPieSlice) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      onSelectSlice(slice);
    }
  };

  let cumulativeAngle = -Math.PI / 2;
  const segments = slices.map((slice) => {
    const ratio = slice.count / total;
    const sweep = ratio * Math.PI * 2;
    const startAngle = cumulativeAngle;
    const endAngle = cumulativeAngle + sweep;
    cumulativeAngle = endAngle;

    const midAngle = startAngle + sweep / 2;
    const labelX = cx + r * 0.62 * Math.cos(midAngle);
    const labelY = cy + r * 0.62 * Math.sin(midAngle);

    const x1 = cx + r * Math.cos(startAngle);
    const y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle);
    const y2 = cy + r * Math.sin(endAngle);
    const largeArc = sweep > Math.PI ? 1 : 0;

    const pathD =
      slices.length === 1 || sweep >= Math.PI * 1.999
        ? ''
        : `M ${cx} ${cy} L ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)} Z`;

    return { slice, pathD, labelX, labelY };
  });

  return (
    <div className="space-y-3">
      <div>
        <h3 className="text-sm font-bold text-[#0F172A] dark:text-white">{title}</h3>
        <p className="text-xs text-slate-500 dark:text-gray-400">{subtitle}</p>
      </div>

      <div className="flex flex-col sm:flex-row items-center gap-4">
        <svg
          viewBox="0 0 144 144"
          className="w-36 h-36 shrink-0"
          role="img"
          aria-label={title}
        >
          {segments.map(({ slice, pathD, labelX, labelY }) => (
            <g key={slice.id}>
              {pathD ? (
                <path
                  d={pathD}
                  fill={slice.color}
                  stroke="#ffffff"
                  strokeWidth="2"
                  className="cursor-pointer hover:opacity-90 transition-opacity"
                  role="button"
                  tabIndex={0}
                  aria-label={`${slice.name}: ${slice.count} (${slice.percent}%)`}
                  onClick={() => onSelectSlice(slice)}
                  onKeyDown={(e) => handleSliceKeyDown(e, slice)}
                />
              ) : (
                <circle
                  cx={cx}
                  cy={cy}
                  r={r}
                  fill={slice.color}
                  stroke="#ffffff"
                  strokeWidth="2"
                  className="cursor-pointer hover:opacity-90 transition-opacity"
                  role="button"
                  tabIndex={0}
                  aria-label={`${slice.name}: ${slice.count} (${slice.percent}%)`}
                  onClick={() => onSelectSlice(slice)}
                  onKeyDown={(e) => handleSliceKeyDown(e, slice)}
                />
              )}
                {slice.percent >= 8 && (
                  <text
                    x={slices.length === 1 ? cx : labelX}
                    y={slices.length === 1 ? cy : labelY}
                    textAnchor="middle"
                    dominantBaseline="central"
                    className="fill-white text-[9px] font-bold pointer-events-none select-none"
                  >
                    {Math.round(slice.percent)}%
                  </text>
                )}
              </g>
            ))}
          </svg>

          <div className="flex-1 w-full min-w-0 space-y-1.5">
            {slices.map((slice) => (
              <button
                key={slice.id}
                type="button"
                onClick={() => onSelectSlice(slice)}
                className="w-full flex items-center justify-between gap-2 px-2 py-1 rounded-md text-left text-xs hover:bg-slate-50 dark:hover:bg-gray-800/60 transition-colors"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <span
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                    style={{ backgroundColor: slice.color }}
                  />
                  <span className="text-slate-700 dark:text-gray-200 truncate">
                    {slice.name}
                  </span>
                </span>
                <span className="font-semibold text-[#0F172A] dark:text-white tabular-nums shrink-0">
                  {slice.percent}%
                </span>
              </button>
            ))}
          </div>
        </div>
    </div>
  );
}
