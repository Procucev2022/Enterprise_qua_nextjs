'use client';

import React, { useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { fetchSupplierCreditHistory } from '@/lib/supplierProfileClient';
import type { SupplierCreditSummary, SupplierCreditTransaction } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { formatCurrencyValue, LOADING_INDICATOR_SIZES } from '@/lib/constants';
import { LoadingState, LoadingValue, SyncingIndicator } from '@/app/components/LoadingIndicators';
import { computeInvoiceTaxBreakdown } from './vendorPlanPricing';
import PageHeader from '@/app/components/PageHeader';
import SearchInput from '@/app/components/SearchInput';
import {
  Receipt,
  Download,
  AlertCircle,
  RefreshCw,
  Coins,
  ArrowUpRight,
  ArrowDownLeft,
  Search,
  Sparkles,
  ArrowRight,
  FileSpreadsheet,
} from 'lucide-react';

interface PaymentLinkRecord {
  id: string;
  planId: string;
  amount: number | null;
  baseAmount?: number | null;
  gstAmount?: number | null;
  totalAmount?: number | null;
  status: string;
  activated: boolean;
  createdAt: string;
  updatedAt: string;
}

const PLAN_LABEL: Record<string, string> = {
  connect: 'Connect Model',
  select: 'Select Model',
  growth: 'Growth Model',
  enterprise: 'Enterprise Model',
};

/**
 * Vendor Billing & Credit History:
 * - Tab 1: RFQ Credit Usage History (authoritative ledger tracking unlocks, quotes, additions, and balance)
 * - Tab 2: Subscription Invoices (payment transactions, receipts, and GST invoices)
 */
export default function VendorBillingHistory() {
  const {
    buyerVendors,
    showToast,
    vendorFreeCreditsRemaining,
    refreshVendorCredits,
    isLoadingVendors,
  } = useApp();

  // Tab state: initialize identically on SSR and client hydration, then sync ?tab=credits on mount.
  const [activeTab, setActiveTab] = useState<'credits' | 'invoices'>('invoices');

  useEffect(() => {
    if (typeof window !== 'undefined' && new URLSearchParams(window.location.search).get('tab') === 'credits') {
      setActiveTab('credits');
    }
  }, []);

  // Invoice Payment Links State
  const [links, setLinks] = useState<PaymentLinkRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [downloadingId, setDownloadingId] = useState<string | null>(null);

  // Credit Usage History State
  const [creditSummary, setCreditSummary] = useState<SupplierCreditSummary | null>(null);
  const [creditTransactions, setCreditTransactions] = useState<SupplierCreditTransaction[]>([]);
  const [loadingCredits, setLoadingCredits] = useState(true);
  const [creditError, setCreditError] = useState<string | null>(null);
  const [creditSearch, setCreditSearch] = useState('');
  const [creditTypeFilter, setCreditTypeFilter] = useState('all');

  const sessionUser = authClient.getSessionUser();
  const sessionEmail = sessionUser?.email?.toLowerCase();
  const myVendor = buyerVendors.find((v) => v.email?.toLowerCase() === sessionEmail);
  const hasVendor = Boolean(myVendor);
  const vendorId = myVendor?.id || 'me';
  const lastSilentRefreshAtRef = React.useRef<number>(0);

  // Load Invoices / Payment Links (keyed on hasVendor + vendorId rather than myVendor object
  // identity so unrelated store refreshes do not trigger duplicate payment-link reconciliations).
  useEffect(() => {
    // Without the vendor record the page shows its loading or not-found state instead of the tabs. The
    // list stays in its loading state, so it does not flash "No payments yet" when the record arrives.
    if (!hasVendor) return;
    let cancelled = false;
    (async () => {
      setLoading(true);
      setError(null);
      try {
        const token = authClient.getToken();
        const res = await fetch(`/api/vendors/${encodeURIComponent(vendorId)}/payment-links`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const data = await res.json().catch(() => null);
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || 'Could not load your billing history.');
        }
        if (!cancelled) setLinks(data.data || []);
      } catch (err: unknown) {
        if (!cancelled) setError(err instanceof Error && err.message ? err.message : 'Could not load your billing history.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [hasVendor, vendorId]);

  // Load Credit Usage History
  const loadCreditHistory = React.useCallback(async (opts?: { silent?: boolean }) => {
    // As for the invoices, the ledger keeps its loading state until the vendor record is known.
    if (!hasVendor) return;
    if (!opts?.silent) {
      setLoadingCredits(true);
    }
    setCreditError(null);
    const res = await fetchSupplierCreditHistory(vendorId);
    if (res.success) {
      setCreditSummary(res.summary || null);
      setCreditTransactions(res.transactions || []);
    } else if (!opts?.silent) {
      setCreditError(res.error || 'Could not load RFQ credit usage history.');
    }
    if (!opts?.silent) {
      setLoadingCredits(false);
    }
  }, [hasVendor, vendorId]);

  useEffect(() => {
    void loadCreditHistory();
    if (typeof refreshVendorCredits === 'function') {
      void refreshVendorCredits();
    }
  }, [loadCreditHistory, refreshVendorCredits]);

  // Auto-refresh credit history silently when the tab becomes visible or regains focus
  // (shared 15s cooldown deduplicates focus+visibilitychange double-triggers) or after RFQ download.
  useEffect(() => {
    if (typeof window === 'undefined') return;

    const refreshIfCooledDown = () => {
      if (Date.now() - lastSilentRefreshAtRef.current >= 15_000) {
        lastSilentRefreshAtRef.current = Date.now();
        void loadCreditHistory({ silent: true });
      }
    };

    const handleFocus = () => {
      refreshIfCooledDown();
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        refreshIfCooledDown();
      }
    };

    // Listen for custom event from opportunity-feed when RFQ is downloaded
    const handleRfqDownloaded = () => {
      lastSilentRefreshAtRef.current = Date.now();
      void loadCreditHistory({ silent: true });
      if (typeof refreshVendorCredits === 'function') {
        void refreshVendorCredits();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('rfq-downloaded', handleRfqDownloaded);

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('rfq-downloaded', handleRfqDownloaded);
    };
  }, [loadCreditHistory, refreshVendorCredits]);

  // Switch tab and sync with browser URL
  const handleTabChange = (tab: 'credits' | 'invoices') => {
    setActiveTab(tab);
    if (typeof window !== 'undefined') {
      const url = new URL(window.location.href);
      url.searchParams.set('tab', tab);
      window.history.replaceState(null, '', url.toString());
    }
  };

  const handleDownload = async (link: PaymentLinkRecord) => {
    setDownloadingId(link.id);
    try {
      const token = authClient.getToken();
      const effectiveVendorId = (link as any).vendorId || vendorId || 'me';
      const res = await fetch(
        `/api/vendors/${encodeURIComponent(effectiveVendorId)}/payment-links/${encodeURIComponent(link.id)}/invoice`,
        { headers: token ? { Authorization: `Bearer ${token}` } : {} }
      );
      if (!res.ok) {
        const errorData = await res.json().catch(() => null);
        throw new Error(errorData?.error || 'Could not generate the receipt.');
      }
      const blob = await res.blob();
      const objectUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = objectUrl;
      a.download = `receipt-${link.id}.pdf`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(objectUrl), 30000);
    } catch (err: unknown) {
      showToast(
        'Download Failed',
        err instanceof Error && err.message ? err.message : 'Could not generate the receipt.',
        'warning'
      );
    } finally {
      setDownloadingId(null);
    }
  };

  // Filtered Credit Transactions
  const filteredCreditTransactions = useMemo(() => {
    const q = creditSearch.trim().toLowerCase();
    return creditTransactions.filter((tx) => {
      const searchTarget = `${tx.transactionId || ''} ${tx.relatedRfqId || ''} ${tx.description || ''} ${tx.transactionType || ''}`.toLowerCase();
      const matchSearch = !q || searchTarget.includes(q);

      let matchType = true;
      if (creditTypeFilter === 'deductions') {
        matchType = Number(tx.creditsConsumed || 0) > 0;
      } else if (creditTypeFilter === 'additions') {
        matchType = Number(tx.creditsAdded || 0) > 0;
      }
      return matchSearch && matchType;
    });
  }, [creditTransactions, creditSearch, creditTypeFilter]);

  // Export CSV of Credit Transactions
  const exportCreditsCSV = () => {
    if (filteredCreditTransactions.length === 0) {
      showToast('Export Error', 'No credit transactions to export.', 'warning');
      return;
    }
    const headers = ['Date', 'Transaction ID', 'RFQ Reference', 'Type', 'Credits Added', 'Credits Consumed', 'Balance After', 'Status'];
    const rows = filteredCreditTransactions.map((tx) => [
      tx.transactionDate ? new Date(tx.transactionDate).toLocaleString('en-IN') : '—',
      tx.transactionId || tx.id,
      tx.relatedRfqId || '—',
      tx.transactionType,
      tx.creditsAdded ?? 0,
      tx.creditsConsumed ?? 0,
      tx.updatedBalance ?? '—',
      tx.status || 'COMPLETED',
    ]);
    const csvContent =
      'data:text/csv;charset=utf-8,' +
      [headers.join(','), ...rows.map((row) => row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(','))].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `RFQ_Credit_Usage_History_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  // Show loading state while vendor profile is being fetched, not an error
  if (!myVendor) {
    // The vendor record comes with the vendor list. Until that list has loaded, the record is not missing yet.
    if (isLoadingVendors) {
      return (
        <div className="max-w-3xl mx-auto rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <LoadingState message={UI_STRINGS.loadingStates.messages.billingHistory} />
        </div>
      );
    }
    return (
      <div className="max-w-3xl mx-auto p-8 text-center rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <RefreshCw size={28} className="mx-auto text-emerald-600 mb-2 animate-spin" />
        <p className="text-sm text-slate-600 dark:text-gray-300">Loading your billing and credit history…</p>
      </div>
    );
  }

  // Use the authoritative credit-history API summary for all metrics
  const isUnlimitedPlan = Boolean(
    creditSummary?.isUnlimited ||
    String(creditSummary?.subscriptionPlan || myVendor.subscriptionPlan || '').trim().toLowerCase() === 'unlimited'
  );
  const totalAllocated = creditSummary?.totalCreditsAllocated ?? null;
  const totalConsumed = creditSummary?.totalCreditsConsumed ?? null;
  const liveRemaining = creditSummary?.currentCreditBalance ?? null;
  const isExhausted = !isUnlimitedPlan && liveRemaining !== null && liveRemaining <= 0;
  // The summary has not arrived yet, so its figures show a spinner. A refresh keeps the summary already
  // shown, and a figure the loaded summary lacks shows "—".
  const isCreditSummaryLoading = loadingCredits && creditSummary === null;
  // First load of the ledger. A refresh keeps the transactions already listed.
  const isLedgerFirstLoad = loadingCredits && creditTransactions.length === 0;
  // First load of the payment receipts. A re-fetch keeps the receipts already listed.
  const isInvoicesFirstLoad = loading && links.length === 0;

  return (
    <div className="max-w-5xl mx-auto p-4 sm:p-5 space-y-4">
      {/* Page Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <PageHeader
          title="Billing & RFQ Credit History"
          subtitle="Track your RFQ credit balance, unlock transactions, quotation history, and subscription receipts"
          icon={<Coins size={20} className="text-emerald-600 dark:text-emerald-400" />}
        />

        {/* Plan Upgrade CTA */}
        {isExhausted && (
          <Link
            href="/vendor/vendor-subscription"
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-gradient-to-r from-indigo-600 to-purple-600 text-white text-xs font-bold shadow-xs hover:opacity-95 transition-opacity self-start sm:self-auto"
          >
            <Sparkles size={14} /> Upgrade Plan <ArrowRight size={13} />
          </Link>
        )}
      </div>

      {/* Navigation Tabs */}
      <div className="flex items-center gap-2 border-b border-slate-200 dark:border-gray-800 pb-1">
        <button
          type="button"
          onClick={() => handleTabChange('credits')}
          className={`flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-xl transition-all ${activeTab === 'credits'
              ? 'bg-emerald-600 text-white shadow-xs'
              : 'text-slate-600 dark:text-gray-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800'
            }`}
        >
          <Coins size={14} />
          <span>RFQ Credit Usage History</span>
          <span
            className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${activeTab === 'credits'
                ? 'bg-emerald-800 text-white'
                : liveRemaining === null
                  ? 'bg-slate-200 text-slate-700 dark:bg-gray-700 dark:text-gray-300'
                  : !isExhausted
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300'
                    : 'bg-rose-100 text-rose-800 dark:bg-rose-950 dark:text-rose-300'
              }`}
          >
            <LoadingValue
              loading={isCreditSummaryLoading}
              size={LOADING_INDICATOR_SIZES.syncing}
              label={UI_STRINGS.loadingStates.messages.credits}
            >
              {liveRemaining === null ? '—' : liveRemaining} Left
            </LoadingValue>
          </span>
        </button>

        <button
          type="button"
          onClick={() => handleTabChange('invoices')}
          className={`flex items-center gap-2 px-3.5 py-2 text-xs font-bold rounded-xl transition-all ${activeTab === 'invoices'
              ? 'bg-emerald-600 text-white shadow-xs'
              : 'text-slate-600 dark:text-gray-400 hover:text-slate-900 dark:hover:text-white hover:bg-slate-100 dark:hover:bg-gray-800'
            }`}
        >
          <Receipt size={14} />
          <span>Subscription Invoices</span>
          {links.length > 0 && (
            <span
              className={`px-1.5 py-0.2 rounded-full text-[10px] font-black ${activeTab === 'invoices' ? 'bg-emerald-800 text-white' : 'bg-slate-200 dark:bg-gray-700 text-slate-700 dark:text-gray-300'
                }`}
            >
              {links.length}
            </span>
          )}
        </button>
      </div>

      {/* TAB 1: RFQ CREDIT USAGE HISTORY */}
      {activeTab === 'credits' && (
        <div className="space-y-4">
          {/* Summary Metric Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            <div className="p-3.5 rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs">
              <span className="text-[11px] font-semibold text-slate-500 dark:text-gray-400 block mb-1">Available RFQ Credits</span>
              <div className="flex items-baseline gap-1.5">
                <span className={`text-xl font-extrabold ${liveRemaining === null ? 'text-slate-400' : !isExhausted ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
                  <LoadingValue
                    loading={isCreditSummaryLoading}
                    size={LOADING_INDICATOR_SIZES.compact}
                    label={UI_STRINGS.loadingStates.messages.credits}
                  >
                    {liveRemaining === null ? '—' : liveRemaining}
                  </LoadingValue>
                </span>
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Credits</span>
              </div>
              <span className={`text-[10px] font-bold block mt-1 ${liveRemaining === null ? 'text-slate-400' : !isExhausted ? 'text-emerald-600' : 'text-rose-600'}`}>
                <LoadingValue
                  loading={isCreditSummaryLoading}
                  size={LOADING_INDICATOR_SIZES.syncing}
                  label={UI_STRINGS.loadingStates.messages.credits}
                >
                  {liveRemaining === null ? UI_STRINGS.dataLoad.emptyCell : !isExhausted ? 'Active balance' : 'Credits exhausted'}
                </LoadingValue>
              </span>
            </div>

            <div className="p-3.5 rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs">
              <span className="text-[11px] font-semibold text-slate-500 dark:text-gray-400 block mb-1">Total Credits Allocated</span>
              <div className="flex items-baseline gap-1.5">
                <span className={`text-xl font-extrabold ${totalAllocated === null ? 'text-slate-400' : 'text-slate-900 dark:text-white'}`}>
                  <LoadingValue
                    loading={isCreditSummaryLoading}
                    size={LOADING_INDICATOR_SIZES.compact}
                    label={UI_STRINGS.loadingStates.messages.credits}
                  >
                    {totalAllocated === null ? '—' : totalAllocated}
                  </LoadingValue>
                </span>
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Total</span>
              </div>
              <span className="text-[10px] text-slate-400 block mt-1 font-medium">Initial free / plan quota</span>
            </div>

            <div className="p-3.5 rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs">
              <span className="text-[11px] font-semibold text-slate-500 dark:text-gray-400 block mb-1">Credits Consumed</span>
              <div className="flex items-baseline gap-1.5">
                <span className={`text-xl font-extrabold ${totalConsumed === null ? 'text-slate-400' : 'text-amber-600 dark:text-amber-400'}`}>
                  <LoadingValue
                    loading={isCreditSummaryLoading}
                    size={LOADING_INDICATOR_SIZES.compact}
                    label={UI_STRINGS.loadingStates.messages.credits}
                  >
                    {totalConsumed === null ? '—' : totalConsumed}
                  </LoadingValue>
                </span>
                <span className="text-[10px] font-bold uppercase tracking-wider text-slate-400">Used</span>
              </div>
              <span className="text-[10px] text-slate-400 block mt-1 font-medium">Downloads & quotations</span>
            </div>

            <div className="p-3.5 rounded-2xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-xs">
              <span className="text-[11px] font-semibold text-slate-500 dark:text-gray-400 block mb-1">Active Plan Tier</span>
              <div className="flex items-baseline gap-1.5">
                <span className="text-sm font-black text-indigo-600 dark:text-indigo-400 truncate uppercase">
                  <LoadingValue loading={isCreditSummaryLoading} label={UI_STRINGS.loadingStates.messages.subscription}>
                    {creditSummary?.subscriptionPlan || myVendor.subscriptionPlan || 'Free Tier'}
                  </LoadingValue>
                </span>
              </div>
              <span className="text-[10px] text-slate-400 block mt-1 font-medium truncate">
                {myVendor.buyerId ? 'Client Roster Vendor' : 'Open Marketplace'}
              </span>
            </div>
          </div>

          {/* Credits Exhausted Notice */}
          {isExhausted && (
            <div className="p-4 rounded-2xl border border-rose-200 dark:border-rose-900/50 bg-rose-50/70 dark:bg-rose-950/30 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <AlertCircle size={18} className="text-rose-600 dark:text-rose-400 shrink-0 mt-0.5" />
                <div>
                  <p className="text-xs font-bold text-rose-900 dark:text-rose-200">
                    RFQ Credits Balance: 0 remaining
                  </p>
                  <p className="text-[11px] text-rose-700 dark:text-rose-300 mt-0.5">
                    Your free quotation and download credits have been used. Direct invitations from your buyers remain completely free, while open marketplace RFQs require an active plan.
                  </p>
                </div>
              </div>
              <Link
                href="/vendor/vendor-subscription"
                className="btn btn-sm bg-rose-600 hover:bg-rose-700 text-white text-xs font-bold shrink-0 self-start sm:self-auto"
              >
                View Plans
              </Link>
            </div>
          )}

          {/* Ledger Search & Actions Bar */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2.5">
            <div className="flex items-center gap-2 flex-1">
              <div className="flex-1 max-w-sm">
                <SearchInput
                  placeholder="Search by RFQ, transaction ID, or note…"
                  value={creditSearch}
                  onChange={(e) => setCreditSearch(e.target.value)}
                  onClear={() => setCreditSearch('')}
                  aria-label="Search credit transactions"
                  className="py-1.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs text-slate-900 dark:text-white focus:outline-hidden focus:ring-1 focus:ring-emerald-500"
                />
              </div>

              <select
                value={creditTypeFilter}
                onChange={(e) => setCreditTypeFilter(e.target.value)}
                className="px-2.5 py-1.5 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900 text-xs font-semibold text-slate-700 dark:text-gray-300 focus:outline-hidden"
              >
                <option value="all">All Activities</option>
                <option value="deductions">Deductions (-1 Credit)</option>
                <option value="additions">Allocations / Grants (+)</option>
              </select>
            </div>

            <div className="flex items-center gap-2 self-end sm:self-auto">
              <button
                type="button"
                onClick={exportCreditsCSV}
                className="btn btn-ghost btn-sm text-xs font-semibold text-slate-700 dark:text-gray-300 inline-flex items-center gap-1.5"
                title="Export transaction history to CSV"
              >
                <FileSpreadsheet size={14} /> Export CSV
              </button>
              <button
                type="button"
                onClick={() => {
                  void loadCreditHistory();
                  if (typeof refreshVendorCredits === 'function') {
                    void refreshVendorCredits();
                  }
                }}
                className="btn btn-ghost btn-sm text-xs font-semibold text-slate-700 dark:text-gray-300 inline-flex items-center gap-1.5"
                title="Refresh credit history"
              >
                <RefreshCw size={13} className={loadingCredits ? 'animate-spin' : ''} /> Refresh
              </button>
            </div>
          </div>

          {/* Credits Ledger Loading (first load only; a refresh keeps the ledger on screen) */}
          {isLedgerFirstLoad && <LoadingState message={UI_STRINGS.loadingStates.messages.history} />}

          {/* Credits Ledger Error */}
          {!loadingCredits && creditError && (
            <div className="p-4 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
              {creditError}
            </div>
          )}

          {/* Credits Ledger Empty State */}
          {!isLedgerFirstLoad && !creditError && filteredCreditTransactions.length === 0 && (
            <div className="p-8 text-center rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 space-y-2">
              <Coins size={28} className="mx-auto text-slate-400" />
              <p className="text-sm font-semibold text-slate-700 dark:text-gray-200">No credit transactions found</p>
              <p className="text-xs text-slate-500 dark:text-gray-400">
                {creditSearch || creditTypeFilter !== 'all'
                  ? 'No transactions matched your search filters.'
                  : 'Your initial credit allocation or download transactions will appear here.'}
              </p>
            </div>
          )}

          {/* Credits Ledger Table */}
          {!creditError && filteredCreditTransactions.length > 0 && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 overflow-hidden shadow-xs">
              <div className="w-full overflow-x-auto">
                <table className="min-w-full text-xs" data-testid="vendor-credit-ledger-table">
                  <thead className="bg-slate-50 dark:bg-gray-800/60 text-slate-500 dark:text-gray-400 uppercase tracking-wider text-[10px] font-bold border-b border-slate-200 dark:border-gray-800">
                    <tr>
                      <th className="text-left font-bold px-3 py-2.5 whitespace-nowrap">Date & Time</th>
                      <th className="text-left font-bold px-3 py-2.5 whitespace-nowrap">Transaction ID</th>
                      <th className="text-left font-bold px-3 py-2.5 whitespace-nowrap">RFQ Reference</th>
                      <th className="text-left font-bold px-3 py-2.5 whitespace-nowrap min-w-[150px]">Activity / Action</th>
                      <th className="text-right font-bold px-3 py-2.5 whitespace-nowrap">Credit Impact</th>
                      <th className="text-right font-bold px-3 py-2.5 whitespace-nowrap">Balance After</th>
                      <th className="sticky right-0 z-10 bg-slate-50 dark:bg-gray-900 text-center font-bold px-3 py-2.5 whitespace-nowrap border-l border-slate-200 dark:border-gray-800 shadow-[-4px_0_8px_-4px_rgba(0,0,0,0.08)]">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {filteredCreditTransactions.map((tx) => {
                      const consumed = Number(tx.creditsConsumed ?? 0);
                      const added = Number(tx.creditsAdded ?? 0);
                      const isDeduction = consumed > 0;
                      const isZeroImpact = consumed === 0 && added === 0;
                      const dateFormatted = tx.transactionDate ? new Date(tx.transactionDate).toLocaleString('en-IN') : '—';
                      const absImpact = isDeduction ? consumed : added;
                      const activityLabel = tx.description || tx.transactionType;

                      return (
                        <tr key={tx.id || tx.transactionId} className="group hover:bg-slate-50/60 dark:hover:bg-gray-850/40 transition-colors">
                          <td className="px-3 py-2.5 text-slate-600 dark:text-gray-300 whitespace-nowrap font-medium">
                            {dateFormatted}
                          </td>
                          <td className="px-3 py-2.5 font-mono text-[11px] font-semibold text-slate-700 dark:text-gray-300 whitespace-nowrap">
                            {tx.transactionId || tx.id}
                          </td>
                          <td className="px-3 py-2.5 whitespace-nowrap">
                            {tx.relatedRfqId ? (
                              <span className="inline-flex items-center px-2 py-0.5 rounded-md font-mono text-[11px] font-bold bg-indigo-50 text-indigo-700 dark:bg-indigo-950/60 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-800">
                                {tx.relatedRfqId}
                              </span>
                            ) : (
                              <span className="text-slate-400">—</span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 font-semibold text-slate-800 dark:text-gray-200 min-w-[150px]">
                            {activityLabel}
                          </td>
                          <td className="px-3 py-2.5 text-right whitespace-nowrap font-bold">
                            {isDeduction ? (
                              <span className="inline-flex items-center gap-1 text-rose-600 dark:text-rose-400">
                                <ArrowDownLeft size={12} /> -{absImpact} {absImpact === 1 ? 'Credit' : 'Credits'}
                              </span>
                            ) : isZeroImpact ? (
                              <span className="inline-flex items-center gap-1 text-slate-500 dark:text-gray-400">
                                0 Credits
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 text-emerald-600 dark:text-emerald-400">
                                <ArrowUpRight size={12} /> +{absImpact} {absImpact === 1 ? 'Credit' : 'Credits'}
                              </span>
                            )}
                          </td>
                          <td className="px-3 py-2.5 text-right font-mono font-bold text-slate-900 dark:text-white whitespace-nowrap">
                            {tx.updatedBalance != null ? `${tx.updatedBalance} Credits` : '—'}
                          </td>
                          <td className="sticky right-0 z-10 bg-white dark:bg-gray-900 group-hover:bg-slate-50 dark:group-hover:bg-gray-800/90 px-3 py-2.5 text-center whitespace-nowrap border-l border-slate-100 dark:border-gray-800 shadow-[-4px_0_8px_-4px_rgba(0,0,0,0.08)]">
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400">
                              {tx.status || 'COMPLETED'}
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 2: SUBSCRIPTION INVOICES */}
      {activeTab === 'invoices' && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
              Subscription Payment Receipts (
              <LoadingValue loading={isInvoicesFirstLoad} label={UI_STRINGS.loadingStates.messages.billingHistory}>
                {links.length}
              </LoadingValue>
              )
            </h2>
            <SyncingIndicator active={loading && !isInvoicesFirstLoad} />
          </div>

          {/* First load only; a re-fetch keeps the receipts on screen */}
          {isInvoicesFirstLoad && <LoadingState message={UI_STRINGS.loadingStates.messages.billingHistory} />}

          {!loading && error && (
            <div className="p-4 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-950/40 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {!loading && !error && links.length === 0 && (
            <div className="p-8 text-center rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
              <p className="text-sm text-slate-500 dark:text-gray-400">No payments yet. Upgrade your plan from Subscription Plans to see receipts here.</p>
            </div>
          )}

          {!error && links.length > 0 && (
            <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 overflow-hidden shadow-xs">
              <div className="overflow-x-auto">
                <table className="w-full text-xs">
                  <thead className="bg-slate-50 dark:bg-gray-800/60 text-slate-500 dark:text-gray-400 uppercase tracking-wider text-[10px] font-bold border-b border-slate-200 dark:border-gray-800">
                    <tr>
                      <th className="text-left font-bold px-3.5 py-2.5">Payment Date</th>
                      <th className="text-left font-bold px-3.5 py-2.5">Transaction ID</th>
                      <th className="text-left font-bold px-3.5 py-2.5">Plan Name</th>
                      <th className="text-right font-bold px-3.5 py-2.5">Subtotal</th>
                      <th className="text-right font-bold px-3.5 py-2.5">GST (18%)</th>
                      <th className="text-right font-bold px-3.5 py-2.5">Total Paid</th>
                      <th className="text-center font-bold px-3.5 py-2.5">Payment Status</th>
                      <th className="text-right font-bold px-3.5 py-2.5">Receipt</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 dark:divide-gray-800">
                    {links.map((link) => {
                      const { baseAmount, gstAmount, totalAmount } = computeInvoiceTaxBreakdown(
                        link.amount,
                        link.baseAmount,
                        link.gstAmount
                      );
                      const dateStr = link.createdAt || link.updatedAt;
                      const fmtInr = (val: number | null) =>
                        val !== null ? formatCurrencyValue(val, 'INR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '—';

                      return (
                        <tr key={link.id} className="hover:bg-slate-50/60 dark:hover:bg-gray-850/40 transition-colors">
                          <td className="px-3.5 py-2.5 text-slate-600 dark:text-gray-300 whitespace-nowrap">
                            {dateStr ? new Date(dateStr).toLocaleDateString('en-IN') : '—'}
                          </td>
                          <td className="px-3.5 py-2.5 font-mono text-[11px] font-semibold text-slate-800 dark:text-gray-200 whitespace-nowrap">
                            {link.id}
                          </td>
                          <td className="px-3.5 py-2.5 font-bold text-slate-900 dark:text-white whitespace-nowrap">
                            {PLAN_LABEL[link.planId] || link.planId}
                          </td>
                          <td className="px-3.5 py-2.5 text-right font-medium text-slate-700 dark:text-gray-300 whitespace-nowrap">
                            {fmtInr(baseAmount)}
                          </td>
                          <td className="px-3.5 py-2.5 text-right text-slate-500 dark:text-gray-400 whitespace-nowrap">
                            {fmtInr(gstAmount)}
                          </td>
                          <td className="px-3.5 py-2.5 text-right font-semibold text-slate-900 dark:text-white whitespace-nowrap">
                            {fmtInr(totalAmount)}
                          </td>
                          <td className="px-3.5 py-2.5 text-center whitespace-nowrap">
                            {(() => {
                              const rawStatus = String(link.status || '').toLowerCase();
                              const isCancelled = rawStatus === 'canceled' || rawStatus === 'cancelled';
                              const isExpired = rawStatus === 'expired';
                              const isFailed = rawStatus === 'failed';
                              const isPaid = link.activated || rawStatus === 'paid';
                              const isUnpaidPending = !link.activated && (rawStatus === 'active' || rawStatus === 'created' || rawStatus === 'pending' || !rawStatus);

                              const label = isPaid
                                ? 'Paid'
                                : isCancelled
                                  ? 'Cancelled'
                                  : isExpired
                                    ? 'Failed'
                                    : isFailed
                                      ? 'Failed'
                                      : isUnpaidPending
                                        ? 'Pending / Unpaid'
                                        : link.status || 'Pending / Unpaid';

                              const badgeCls = isPaid
                                ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-950 dark:text-emerald-400 border border-emerald-300 dark:border-emerald-800'
                                : isCancelled
                                  ? 'bg-slate-100 text-slate-700 dark:bg-gray-800 dark:text-gray-300 border border-slate-300 dark:border-gray-700'
                                  : isExpired || isFailed
                                    ? 'bg-rose-100 text-rose-700 dark:bg-rose-950 dark:text-rose-400 border border-rose-300 dark:border-rose-800'
                                    : 'bg-amber-100 text-amber-700 dark:bg-amber-950 dark:text-amber-400 border border-amber-300 dark:border-amber-800';

                              return (
                                <span className={`px-2 py-0.5 rounded-full text-[10px] font-bold ${badgeCls}`}>
                                  {label}
                                </span>
                              );
                            })()}
                          </td>
                          <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => void handleDownload(link)}
                              disabled={downloadingId === link.id}
                              className="btn btn-ghost btn-sm inline-flex items-center gap-1 disabled:opacity-50"
                            >
                              <Download size={13} /> {downloadingId === link.id ? 'Preparing…' : 'Download'}
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
