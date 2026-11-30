'use client';

import React, { useState, useEffect } from 'react';
import { useSearchParams, useRouter } from 'next/navigation';
import { useApp } from '@/lib/store';
import { formatCurrency, formatIndianDate, isBuyerQuotesSealed, resolveQuotesUnsealIso } from '@/lib/constants';
import { computeRFQFollowUpMetrics } from '@/lib/followUpSchedule';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { RFQItem, QuoteComparison } from '@/lib/types';
import { PurchaseOrderModal, RFQFollowUpDeepDiveModal } from '@/app/components/Modals';
import { downloadBidComparisonExcel, downloadFullQuotesExcel, downloadSingleVendorQuoteExcel } from '@/lib/bidComparisonExport';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import { fetchRFQById } from '@/lib/rfqClient';
import {
  Sparkles,
  CheckCircle2,
  ShieldCheck,
  TrendingDown,
  Clock,
  Layers,
  FileCheck,
  ChevronDown,
  ArrowLeft,
  IndianRupee,
  AlertCircle,
  Search,
  Lock,
  Mail,
  MessageSquare,
  Smartphone,
  Download,
} from 'lucide-react';

interface QuoteMatrixProps {
  onBackToDashboard?: () => void;
  /**
   * True only for the buyer's own quote-matrix route: restricts the RFQ
   * switcher and the fallback selection to the logged-in buyer's own
   * company. Category managers reuse this same component and need the full
   * cross-buyer list, so this defaults to false there.
   */
  scopeToOwnBuyerAccount?: boolean;
}

export default function QuoteMatrix({ onBackToDashboard, scopeToOwnBuyerAccount = false }: QuoteMatrixProps) {
  const {
    currentRole,
    rfqs: allRfqs,
    selectedRFQForMatrix,
    setSelectedRFQForMatrix,
    showToast,
    openRFQDeepDive,
    deepDiveModalOpen,
    setDeepDiveModalOpen,
    selectedRFQForDeepDive,
    activeBuyerAccount,
    buyerVendors,
    refreshRFQs,
    ensureRFQs,
    syncRFQRecord,
    isLoadingRFQs,
  } = useApp();
  let router: any = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }
  const searchParams = useSearchParams();
  const rfqParam = searchParams?.get('rfq');

  const rfqs = allRfqs;
  const [standaloneRFQ, setStandaloneRFQ] = useState<RFQItem | null>(null);
  const [isLoadingStandalone, setIsLoadingStandalone] = useState<boolean>(false);

  useEffect(() => {
    if (rfqs.length === 0 && typeof ensureRFQs === 'function') {
      void ensureRFQs();
    }
  }, [rfqs.length, ensureRFQs]);

  useEffect(() => {
    if (!rfqParam) return;
    if (rfqs.length > 0) {
      const match = rfqs.find((r) => r.rfqNumber === rfqParam || r.id === rfqParam);
      if (match) {
        if (match.id !== selectedRFQForMatrix?.id) {
          setSelectedRFQForMatrix(match);
        }
        return;
      }
    }
    if (!standaloneRFQ && !isLoadingStandalone) {
      setIsLoadingStandalone(true);
      fetchRFQById(rfqParam)
        .then((res) => {
          if (res.success && res.rfq) {
            setStandaloneRFQ(res.rfq);
            setSelectedRFQForMatrix(res.rfq);
          }
        })
        .finally(() => {
          setIsLoadingStandalone(false);
        });
    }
  }, [rfqParam, rfqs, selectedRFQForMatrix?.id, setSelectedRFQForMatrix, standaloneRFQ, isLoadingStandalone]);

  const paramMatch = rfqParam ? rfqs.find((r) => r.rfqNumber === rfqParam || r.id === rfqParam) : null;
  const selectionInScope = !scopeToOwnBuyerAccount || (!!selectedRFQForMatrix && rfqs.some((r) => r.id === selectedRFQForMatrix.id));

  const currentRFQ =
    (standaloneRFQ && (standaloneRFQ.rfqNumber === rfqParam || standaloneRFQ.id === rfqParam) ? standaloneRFQ : null) ||
    paramMatch ||
    (selectionInScope ? selectedRFQForMatrix : null) ||
    (rfqs.length > 0 ? rfqs[0] : null);

  const availableRfqs =
    standaloneRFQ && !rfqs.some((r) => r.id === standaloneRFQ.id)
      ? [standaloneRFQ, ...rfqs]
      : rfqs;

  const [poModalOpen, setPoModalOpen] = useState(false);
  const [selectedVendorForPO, setSelectedVendorForPO] = useState<QuoteComparison | null>(null);

  if (!currentRFQ) {
    if (isLoadingStandalone || isLoadingRFQs) {
      return (
        <div className="p-12 text-center glass-panel rounded-2xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <div className="w-8 h-8 mx-auto border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          <h3 className="text-base font-bold text-slate-900 dark:text-white">Loading Quote Matrix...</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">
            Retrieving procurement evaluation data for {rfqParam || 'selected RFQ'}.
          </p>
        </div>
      );
    }
    return (
      <div className="p-12 text-center glass-panel rounded-2xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <AlertCircle size={32} className="mx-auto text-amber-500" />
        <h3 className="text-base font-bold text-slate-900 dark:text-white">No RFQs Available</h3>
        <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">
          Please create or ingest an RFQ first to generate the comparative quote evaluation matrix.
        </p>
      </div>
    );
  }

  const isV0 =
    currentRFQ.sourcingMode === 'mode_0' ||
    (currentRFQ.sourcingMode as any) === 'v0' ||
    (currentRFQ.sourcingMode as any) === 'version_0';
  const quotesSealed = isBuyerQuotesSealed(currentRFQ, currentRole);
  const unsealIso = resolveQuotesUnsealIso(currentRFQ);
  const quotes = quotesSealed || (currentRole === 'buyer' && isV0) ? [] : (currentRFQ.quotes || []);

  const lineEntities = currentRFQ?.extractedEntities || (currentRFQ as any)?.lineItems || [];
  const totalQuantity =
    lineEntities.reduce(
      (acc: number, it: any) => acc + (Number(it.quantity) || Number(it.qty) || 0),
      0
    ) ||
    Number((currentRFQ as any)?.quantity) ||
    Number((currentRFQ as any)?.totalQuantity) ||
    Number(currentRFQ?.aiSummary?.totalQuantity) ||
    0;
  const primaryUnit =
    lineEntities.find((it: any) => it.unit)?.unit ||
    (currentRFQ as any)?.unit ||
    'Nos';
  const rfqItems =
    currentRFQ?.extractedEntities && currentRFQ.extractedEntities.length > 0
      ? currentRFQ.extractedEntities
      : (currentRFQ as any)?.lineItems || [];

  // Comparable total quotation amount including applicable taxes and charges
  const getComparableAmount = (q: QuoteComparison): number => {
    const totalQty = totalQuantity || 1;
    const base = Number(q.totalPrice) > 0 ? Number(q.totalPrice) : (Number(q.unitPrice) || 0) * totalQty;
    const taxes = Number(q.taxes) || 0;
    const delivery = Number(q.deliveryCharges) || 0;
    return base + taxes + delivery;
  };

  // Rank in ascending order of comparable total quotation amount (L1 = lowest price, L2 = 2nd lowest)
  const sortedQuotesForRanking = [...quotes].sort((a, b) => {
    const diff = getComparableAmount(a) - getComparableAmount(b);
    if (diff !== 0) return diff;
    return (Number(a.leadTimeDays) || 0) - (Number(b.leadTimeDays) || 0);
  });

  const vendorRankMap = new Map<string, { rank: number; label: string; comparableTotal: number }>();
  sortedQuotesForRanking.forEach((q, idx) => {
    vendorRankMap.set(q.vendorId, {
      rank: idx + 1,
      label: `L${idx + 1}`,
      comparableTotal: getComparableAmount(q),
    });
  });

  const handleSelectVendor = (quote: QuoteComparison) => {
    setSelectedVendorForPO(quote);
    setPoModalOpen(true);
  };

  const handlePOFinalized = async (poNumber: string) => {
    setPoModalOpen(false);
    showToast('PPO Finalised', `Purchase Order ${poNumber} has been finalised and saved successfully.`, 'success');
    await refreshRFQs?.();
    const isCM = currentRole === 'category_manager' || currentRole === 'admin';
    const detailsRoute = isCM
      ? `/category-manager/rfq-details?rfq=${encodeURIComponent(currentRFQ.rfqNumber)}`
      : `/buyer/rfq-details?rfq=${encodeURIComponent(currentRFQ.rfqNumber)}`;
    if (router?.push) {
      router.push(detailsRoute);
    } else if (typeof window !== 'undefined') {
      window.location.href = detailsRoute;
    }
  };

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">
      {/* Top Bar with Back Link and RFQ Selector */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div>
          <button
            onClick={onBackToDashboard}
            className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-gray-400 hover:text-slate-900 dark:hover:text-white transition-colors font-medium"
          >
            <ArrowLeft size={14} /> Back to Command Center
          </button>
        </div>

        {/* RFQ Switcher Dropdown */}
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500 dark:text-gray-400 hidden sm:inline">Active RFQ:</span>
          <select
            value={currentRFQ.id}
            onChange={(e) => {
              const found = availableRfqs.find((r) => r.id === e.target.value);
              if (found) setSelectedRFQForMatrix(found);
            }}
            className="text-xs font-semibold mono bg-white dark:bg-gray-900 border border-slate-300 dark:border-gray-700 rounded-lg px-2.5 py-1.5 shadow-sm"
          >
            {availableRfqs.map((r) => (
              <option key={r.id} value={r.id}>
                {r.rfqNumber} — {String(r.title || 'Untitled RFQ').slice(0, 35)}... ({r.quotesCount || 0} Quotes)
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Finalised PO Banner */}
      {(currentRFQ.status === 'PO Generated' || (currentRFQ as any).poFinalised) && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-350 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 text-xs flex items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <ShieldCheck size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <span className="font-bold">Purchase Order Finalised:</span>{' '}
              <span>
                PO {(currentRFQ as any).poNumber || 'Generated'} was officially finalised and recorded for {currentRFQ.awardedVendor || 'awarded vendor'}.
              </span>
            </div>
          </div>
          <button
            onClick={() => {
              if (router?.push) {
                router.push(`/buyer/rfq-details?rfq=${encodeURIComponent(currentRFQ.rfqNumber)}`);
              } else if (typeof window !== 'undefined') {
                window.location.href = `/buyer/rfq-details?rfq=${encodeURIComponent(currentRFQ.rfqNumber)}`;
              }
            }}
            className="btn btn-emerald btn-xs px-3 py-1 font-bold shrink-0"
          >
            View RFQ Details ↗
          </button>
        </div>
      )}

      {/* RFQ Context Strip with Multi-Channel Follow-Up Badges */}
      <div className="p-3 sm:p-3.5 rounded-xl glass-panel space-y-2.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-600/20 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-500/30">
              <Layers size={18} />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="font-extrabold text-slate-900 dark:text-white text-sm mono">{currentRFQ.rfqNumber}</span>
                <span className="badge badge-blue">{currentRFQ.category}</span>
                {currentRFQ.chasingActive && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30 flex items-center gap-1">
                    <span className="live-dot" /> AI Chasing Active
                  </span>
                )}
              </div>
              <p className="text-slate-600 dark:text-gray-300 font-medium text-xs mt-0.5">{currentRFQ.title || 'Untitled RFQ'}</p>
            </div>
          </div>

          <div className="flex items-center gap-4 text-slate-700 dark:text-gray-300 text-xs">
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">Quantity</span>
              <span className="font-bold text-slate-900 dark:text-white mono">
                {totalQuantity > 0 ? `${totalQuantity.toLocaleString('en-IN')} ${primaryUnit}` : '—'}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">Target Delivery</span>
              <span className="font-bold text-slate-900 dark:text-white mono">
                {formatIndianDate(
                  currentRFQ.targetDeliveryDate ||
                    (currentRFQ as any).target_delivery_date ||
                    (currentRFQ as any).deadline
                ) || currentRFQ.targetDeliveryDate || UI_STRINGS.rfqDetails.unsetValue}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">Estimated Budget</span>
              <span className="font-bold text-emerald-600 dark:text-emerald-400 mono">
                {formatCurrency(currentRFQ.budget)}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">Bids Evaluated</span>
              <span className="font-bold text-indigo-600 dark:text-indigo-300 mono">{quotes.length} Suppliers</span>
            </div>
          </div>
        </div>

        {/* Multi-Channel Follow-Up Status Strip (WhatsApp, SMS, Email) */}
        {currentRFQ.followUpData && (() => {
          const metrics = computeRFQFollowUpMetrics(currentRFQ);
          const vCount = metrics.totalVendors;
          const waTotal = Math.max(metrics.waTotal ?? 0, vCount);
          const waRead = metrics.waDelivered ?? 0;
          const smsTotal = Math.max(metrics.smsTotal ?? 0, vCount);
          const smsDelivered = metrics.smsDelivered ?? 0;
          const emailTotal = Math.max(metrics.emailTotal ?? 0, vCount);
          const emailDelivered = metrics.emailDelivered ?? 0;
          const responded = metrics.responded;
          const totalInvited = Math.max(metrics.totalInvited ?? 0, vCount, waTotal, smsTotal, emailTotal);

          return (
            <div className="pt-2 border-t border-slate-100 dark:border-gray-800/80 flex flex-wrap items-center justify-between gap-2.5 text-xs">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[10px] font-bold text-slate-500 dark:text-gray-400 uppercase tracking-wider">
                  AI FOLLOW-UP STATUS:
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                  <MessageSquare size={11} className="shrink-0" />
                  <span>WA {waRead}/{waTotal}</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-50 dark:bg-cyan-950/60 text-sky-700 dark:text-cyan-300 border border-sky-200 dark:border-cyan-800 flex items-center gap-1">
                  <Smartphone size={11} className="shrink-0" />
                  <span>SMS {smsDelivered}/{smsTotal}</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 flex items-center gap-1">
                  <Mail size={11} className="shrink-0" />
                  <span>Email {emailDelivered}/{emailTotal}</span>
                </span>
              </div>

              <button
                onClick={() => openRFQDeepDive(currentRFQ)}
                className="btn btn-secondary btn-sm text-[11px] px-2.5 flex items-center gap-1.5"
              >
                <Search size={12} />
                <span>Vendor Follow-Up Details ({responded}/{totalInvited} Responded) ↗</span>
              </button>
            </div>
          );
        })()}
      </div>

      {/* Evaluation Matrix Comparison Table */}
      {currentRole === 'buyer' && isV0 ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-indigo-200 dark:border-indigo-800/50 bg-indigo-50/40 dark:bg-indigo-950/20 shadow-sm">
          <div className="w-12 h-12 mx-auto rounded-xl bg-indigo-100 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shadow-inner">
            <Mail size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">Direct Email Quotes (Version 0 Free Starter)</h3>
            <p className="text-xs text-slate-600 dark:text-gray-300 max-w-lg mx-auto">
              Quotations for V0 RFQs are sent directly to your registered corporate email upon submission. Comparative portal matrices and vendor details are not displayed in the portal for V0.
            </p>
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-white dark:bg-gray-800 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700/60 shadow-sm">
            <Mail size={13} />
            <span>Check your inbox for vendor quotations on {currentRFQ.rfqNumber}</span>
          </div>
        </div>
      ) : quotesSealed ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-amber-300 dark:border-amber-700/50 bg-amber-50/50 dark:bg-amber-950/20 shadow-md">
          <div className="w-12 h-12 mx-auto rounded-xl bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 flex items-center justify-center shadow-inner">
            <Lock size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">Quotes Sealed — 48-Hour Bidding Period Active</h3>
            <p className="text-xs text-slate-600 dark:text-gray-300 max-w-lg mx-auto">
              {currentRFQ.quotesHiddenReason || 'Received quotations remain hidden from the buyer for 48 hours after release to preserve bidding integrity.'}
            </p>
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-white dark:bg-gray-800 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700/60 shadow-sm">
            <Clock size={13} />
            <span>Unseals on: {unsealIso ? new Date(unsealIso).toLocaleString() : UI_STRINGS.rfqDetails.unsetValue} (or upon RFQ closure)</span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-md mx-auto">
            📱 An SMS comparison acknowledgment and final evaluation email will automatically be sent to your phone and inbox upon RFQ closure.
          </p>
        </div>
      ) : quotes.length === 0 ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <AlertCircle size={30} className="mx-auto text-amber-500" />
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">{UI_STRINGS.screens.quoteMatrix.quotesPendingTitle}</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">
            {UI_STRINGS.screens.quoteMatrix.quotesPendingBody}
          </p>
        </div>
      ) : (
        <div className="glass-panel rounded-xl overflow-hidden border border-slate-200 dark:border-gray-800 shadow-xl bg-white dark:bg-gray-900/80">
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 dark:bg-gray-900/90 text-slate-700 dark:text-gray-300 border-b border-slate-200 dark:border-gray-800">
                  <th className="px-3.5 py-3 w-60 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400">
                    Evaluation Parameter
                  </th>
                  {quotes.map((quote) => (
                    <th
                      key={quote.vendorId}
                      className={`px-3.5 py-3 min-w-[240px] text-left transition-all ${
                        quote.isPreferred
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-x-2 border-indigo-600 dark:border-indigo-500 text-slate-900 dark:text-white'
                          : 'text-slate-800 dark:text-gray-200'
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-extrabold text-sm text-slate-900 dark:text-white">{quote.vendorName || 'Vendor'}</span>
                        <div className="flex items-center gap-1.5">
                          <span
                            data-testid={`quote-source-${quote.vendorId}`}
                            className={`px-2 py-0.5 rounded-full text-[10px] font-bold border flex items-center gap-1 ${
                              quote.source === 'email'
                                ? 'bg-amber-100 dark:bg-amber-500/20 text-amber-800 dark:text-amber-300 border-amber-300 dark:border-amber-500/40'
                                : 'bg-sky-100 dark:bg-sky-500/20 text-sky-800 dark:text-sky-300 border-sky-300 dark:border-sky-500/40'
                            }`}
                          >
                            {quote.source === 'email' ? UI_STRINGS.badges.emailQuoteSource : UI_STRINGS.badges.portalQuoteSource}
                          </span>
                          {quote.isPreferred && (
                            <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-300 dark:border-emerald-500/40 flex items-center gap-1">
                              <Sparkles size={11} /> AI Rec
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-1 flex items-center gap-1.5 flex-wrap">
                        <span className="px-2 py-0.5 rounded bg-slate-200 dark:bg-gray-800 text-[10px] text-slate-700 dark:text-gray-300 font-semibold">
                          {quote.vendorCategory}
                        </span>
                        {(() => {
                          const r = vendorRankMap.get(quote.vendorId);
                          const isL1 = r ? r.rank === 1 : quote.isBestPrice;
                          const label = r ? r.label : (isL1 ? 'L1' : '');
                          if (!label) return null;
                          return (
                            <span
                              className={`px-2 py-0.5 rounded font-extrabold text-[10px] border flex items-center gap-1 ${
                                isL1
                                  ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                                  : r?.rank === 2
                                  ? 'bg-blue-100 dark:bg-blue-950 text-blue-800 dark:text-blue-300 border-blue-300 dark:border-blue-800'
                                  : 'bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-300 dark:border-gray-700'
                              }`}
                            >
                              {label}{isL1 ? ' • Best Price' : ''}
                            </span>
                          );
                        })()}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>

              <tbody className="divide-y divide-slate-200 dark:divide-gray-800/80 text-slate-700 dark:text-gray-300">
                {/* Quantity */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200 flex items-center gap-2">
                    <Layers size={15} className="text-indigo-600 dark:text-indigo-400" /> Quantity
                  </td>
                  {quotes.map((q) => (
                    <td
                      key={q.vendorId}
                      className={`p-4 ${q.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''}`}
                    >
                      <span className="font-extrabold text-slate-900 dark:text-white text-sm mono">
                        {totalQuantity > 0 ? `${totalQuantity.toLocaleString('en-IN')} ${primaryUnit}` : '—'}
                      </span>
                    </td>
                  ))}
                </tr>

                {/* Unit Price */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200 flex items-center gap-2">
                    <IndianRupee size={15} className="text-emerald-600 dark:text-emerald-400" /> Unit Price (₹)
                  </td>
                  {quotes.map((q) => {
                    const r = vendorRankMap.get(q.vendorId);
                    const isL1 = r ? r.rank === 1 : q.isBestPrice;
                    return (
                      <td
                        key={q.vendorId}
                        className={`p-4 ${q.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''}`}
                      >
                        <div className="flex items-baseline gap-2">
                          <span className="text-lg font-black text-slate-900 dark:text-white mono">
                            {formatCurrency(q.unitPrice || (q.totalPrice ? Math.round(q.totalPrice / ((currentRFQ as any).quantity || totalQuantity || 1)) : 0))}
                          </span>
                          {isL1 && (
                            <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400 flex items-center gap-0.5">
                              <TrendingDown size={12} /> Lowest
                            </span>
                          )}
                        </div>
                        <span className="text-[10px] text-slate-400 dark:text-gray-500">Total: {formatCurrency(q.totalPrice || (q as any)?.totalAmount || q.unitPrice)}</span>
                      </td>
                    );
                  })}
                </tr>

                {/* Lead Time */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200 flex items-center gap-2">
                    <Clock size={15} className="text-sky-600 dark:text-cyan-400" /> Lead Time (Days)
                  </td>
                  {quotes.map((q) => (
                    <td
                      key={q.vendorId}
                      className={`p-4 ${q.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''}`}
                    >
                      <span className="font-extrabold text-slate-900 dark:text-white text-sm mono">{q.leadTimeDays} Days</span>
                    </td>
                  ))}
                </tr>

                {/* Technical Compliance */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200">Compliance & Warranty</td>
                  {quotes.map((q) => (
                    <td
                      key={q.vendorId}
                      className={`p-4 ${q.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''}`}
                    >
                      <div className="flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400 font-semibold text-xs">
                        <CheckCircle2 size={13} /> {q.complianceStatus}
                      </div>
                      <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-1">
                        Warranty:{' '}
                        <span className="text-slate-900 dark:text-white font-medium">
                          {typeof q.warrantyYears === 'number' && q.warrantyYears > 0
                            ? `${q.warrantyYears} ${q.warrantyYears === 1 ? 'Year' : 'Years'}`
                            : q.warrantyYears === 0
                              ? 'None'
                              : 'Not Specified'}
                        </span>
                      </div>
                    </td>
                  ))}
                </tr>

                {/* Commercial Terms */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200">Commercial Terms & Remarks</td>
                  {quotes.map((q) => (
                    <td
                      key={q.vendorId}
                      className={`p-4 text-xs text-slate-600 dark:text-gray-300 leading-relaxed ${
                        q.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''
                      }`}
                    >
                      <p className="font-semibold text-slate-900 dark:text-gray-200">{q.paymentTerms}</p>
                      <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-1">{q.remarks}</p>
                    </td>
                  ))}
                </tr>

                {/* Bid Documents */}
                <tr className="hover:bg-slate-50/80 dark:hover:bg-gray-800/20">
                  <td className="p-4 font-bold text-slate-800 dark:text-gray-200">Bid Documents</td>
                  {quotes.map((quote) => (
                    <td
                      key={quote.vendorId}
                      className={`p-4 ${quote.isPreferred ? 'bg-indigo-50/40 dark:bg-indigo-950/20 border-x-2 border-indigo-600 dark:border-indigo-500' : ''}`}
                    >
                      <div className="space-y-1">
                        {(quote.attachments || []).length === 0 ? (
                          <span className="text-[11px] text-slate-400">No documents attached</span>
                        ) : (
                          (quote.attachments || []).map((attachment) => (
                            <QuoteAttachmentLink key={attachment.id} rfqId={currentRFQ.id} attachment={attachment} />
                          ))
                        )}
                      </div>
                    </td>
                  ))}
                </tr>

                {/* Selection Action Band */}
                <tr className="bg-slate-100/70 dark:bg-gray-900/60">
                  <td className="p-4 font-bold text-slate-500 dark:text-gray-400 text-[11px] uppercase">
                    Selection Action
                  </td>
                  {quotes.map((quote) => (
                    <td
                      key={quote.vendorId}
                      className={`p-4 ${
                        quote.isPreferred
                          ? 'bg-indigo-50/80 dark:bg-indigo-950/40 border-x-2 border-indigo-600 dark:border-indigo-500'
                          : ''
                      }`}
                    >
                      {(() => {
                        const isPOFinalised = currentRFQ.status === 'PO Generated' || Boolean((currentRFQ as any).poFinalised);
                        const vendorNameClean = (quote.vendorName || '').trim();
                        const awardedVendorClean = (currentRFQ.awardedVendor || '').trim();
                        const isAwarded =
                          Boolean((quote as any).awarded) ||
                          quote.status === 'Awarded' ||
                          (awardedVendorClean !== '' && vendorNameClean.toLowerCase() === awardedVendorClean.toLowerCase()) ||
                          Boolean((currentRFQ as any).awardedVendorId && quote.vendorId === (currentRFQ as any).awardedVendorId);

                        if (isPOFinalised) {
                          return isAwarded ? (
                            <button
                              type="button"
                              onClick={() => handleSelectVendor(quote)}
                              className="btn btn-emerald btn-lg w-full font-bold shadow-md flex items-center justify-center gap-1.5"
                              title="View and download the finalised Pre-Purchase Order document"
                            >
                              <ShieldCheck size={16} /> [ VIEW FINALISED PRE-PURCHASE ORDER ]
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled
                              className="btn btn-secondary btn-md w-full opacity-60 cursor-not-allowed text-xs font-semibold"
                            >
                              Bid Concluded
                            </button>
                          );
                        }

                        return quote.isPreferred ? (
                          <button
                            type="button"
                            onClick={() => handleSelectVendor(quote)}
                            className="btn btn-emerald btn-lg w-full font-bold shadow-md"
                          >
                            <ShieldCheck size={16} /> [ APPROVE & GENERATE PRE-PURCHASE ORDER ]
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleSelectVendor(quote)}
                            className="btn btn-secondary btn-md w-full"
                          >
                            Select {(quote.vendorName || 'Vendor').split(' ')[0]}
                          </button>
                        );
                      })()}
                    </td>
                  ))}
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Line-Item-Wise Bid Comparison */}
      {quotes.length > 0 && !quotesSealed && (currentRFQ.extractedEntities || []).length > 0 && (
        <div className="glass-panel rounded-xl overflow-hidden border border-slate-200 dark:border-gray-800 shadow-xl bg-white dark:bg-gray-900/80">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 px-4 py-3.5 border-b border-slate-200 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-900/50">
            <div>
              <h3 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-1.5">
                <Layers size={15} className="text-indigo-600 dark:text-indigo-400" />
                Line-Item-Wise Bid Comparison
              </h3>
            </div>
            <div className="flex items-center gap-2 flex-wrap">
              <button
                onClick={() => downloadFullQuotesExcel(currentRFQ, quotes)}
                className="btn btn-primary btn-sm text-[11px] px-2.5 flex items-center gap-1.5 shadow-sm"
                title="Download quote comparison matrix in standard enterprise format"
              >
                <Download size={12} /> Download Full Quotes (Excel)
              </button>
              <button
                onClick={() => downloadBidComparisonExcel(currentRFQ, quotes)}
                className="btn btn-secondary btn-sm text-[11px] px-2.5 flex items-center gap-1.5 shadow-sm"
                title="Download item-by-vendor comparison matrix"
              >
                <Download size={12} /> Download Excel
              </button>
            </div>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead>
                <tr className="bg-slate-100/80 dark:bg-gray-900/90 text-slate-700 dark:text-gray-300 border-b border-slate-200 dark:border-gray-800">
                  <th className="px-3 py-3 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 w-12 text-center">
                    s.no
                  </th>
                  <th className="px-3.5 py-3 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 min-w-[200px]">
                    Item Description & Specs
                  </th>
                  <th className="px-3 py-3 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 min-w-[70px] text-center">
                    Qty
                  </th>
                  <th className="px-3 py-3 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400 min-w-[60px] text-center">
                    UOM
                  </th>
                  {quotes.map((quote) => (
                    <th
                      key={quote.vendorId}
                      className={`px-3.5 py-3 text-[10px] uppercase font-bold text-slate-700 dark:text-gray-300 min-w-[220px] ${
                        quote.isPreferred ? 'bg-indigo-50/70 dark:bg-indigo-950/40 border-x border-indigo-300 dark:border-indigo-800' : ''
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1">
                        <span className="font-extrabold text-slate-900 dark:text-white truncate">{quote.vendorName || 'Vendor'}</span>
                        {(() => {
                          const r = vendorRankMap.get(quote.vendorId);
                          const isL1 = r ? r.rank === 1 : quote.isBestPrice;
                          const label = r ? (isL1 ? 'OVERALL L1' : r.label) : (isL1 ? 'OVERALL L1' : '');
                          if (!label) return null;
                          return (
                            <span
                              className={`px-1.5 py-0.2 rounded text-[9px] font-bold border ${
                                isL1
                                  ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-800'
                                  : 'bg-slate-100 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border-slate-300 dark:border-gray-700'
                              }`}
                            >
                              {label}
                            </span>
                          );
                        })()}
                      </div>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200 dark:divide-gray-800/80">
                {(currentRFQ.extractedEntities || []).map((item, itemIdx) => {
                  const itemTitle = item.itemName || 'Item';
                  const prices = quotes.map((quote) => {
                    const items = quote.lineItemQuotes || [];
                    const matched =
                      items.find((li) => li.lineItemId === item.id) ||
                      items.find((li) => (li.itemName || '').trim().toLowerCase() === itemTitle.trim().toLowerCase()) ||
                      items[itemIdx];
                    const effectivePrice =
                      matched && typeof matched.unitPrice === 'number' && matched.unitPrice > 0
                        ? matched.unitPrice
                        : typeof quote.unitPrice === 'number' && quote.unitPrice > 0
                        ? quote.unitPrice
                        : typeof quote.totalPrice === 'number' && quote.totalPrice > 0
                        ? Math.round(quote.totalPrice / (item.quantity || 1))
                        : null;
                    return { quote, matched, effectivePrice };
                  });
                  const realPrices = prices
                    .map((p) => p.effectivePrice)
                    .filter((p): p is number => typeof p === 'number' && p > 0);
                  const lowestPrice = realPrices.length > 0 ? Math.min(...realPrices) : null;

                  return (
                    <tr key={item.id || itemIdx} className="hover:bg-slate-50/60 dark:hover:bg-gray-800/30">
                      <td className="px-3 py-3 text-center mono text-xs text-slate-500 dark:text-gray-400 font-medium">
                        {itemIdx + 1}
                      </td>
                      <td className="px-3.5 py-3">
                        <div className="font-semibold text-slate-900 dark:text-white text-xs">{itemTitle}</div>
                        {item.technicalSpecs && item.technicalSpecs !== itemTitle && (
                          <div className="text-[10px] text-slate-500 dark:text-gray-400 mt-0.5 line-clamp-1">{item.technicalSpecs}</div>
                        )}
                      </td>
                      <td className="px-3 py-3 text-center mono font-medium text-slate-700 dark:text-gray-300">
                        {item.quantity ?? '-'}
                      </td>
                      <td className="px-3 py-3 text-center mono font-medium text-slate-500 dark:text-gray-400 text-xs">
                        {item.unit || 'Nos'}
                      </td>
                      {prices.map(({ quote, matched, effectivePrice }) => {
                        const isL1 = effectivePrice !== null && lowestPrice !== null && effectivePrice === lowestPrice;
                        const lineBaseRate = matched ? matched.unitPrice : quote.unitPrice;
                        const lineQty = item.quantity || 1;
                        const lineBaseTotal = lineBaseRate ? lineBaseRate * lineQty : null;

                        const lineDiscPct = typeof (matched as any)?.discountPercent === 'number'
                          ? (matched as any).discountPercent
                          : typeof quote.discountPercent === 'number'
                          ? quote.discountPercent
                          : 0;

                        const lineDiscAmt = typeof (matched as any)?.discountAmount === 'number'
                          ? (matched as any).discountAmount
                          : (lineBaseTotal !== null && lineDiscPct > 0 ? (lineBaseTotal * lineDiscPct) / 100 : 0);

                        const lineTaxableBase = typeof (matched as any)?.taxableAmount === 'number'
                          ? (matched as any).taxableAmount
                          : (lineBaseTotal !== null ? lineBaseTotal - lineDiscAmt : null);

                        const taxRate = typeof (matched as any)?.taxRate === 'number'
                          ? (matched as any).taxRate
                          : typeof (matched as any)?.gstPercent === 'number'
                          ? (matched as any).gstPercent
                          : typeof quote.taxRate === 'number'
                          ? quote.taxRate
                          : typeof quote.gstPercent === 'number'
                          ? quote.gstPercent
                          : null;

                        const estTax = typeof (matched as any)?.taxAmount === 'number'
                          ? (matched as any).taxAmount
                          : typeof (matched as any)?.gstAmount === 'number'
                          ? (matched as any).gstAmount
                          : lineTaxableBase !== null && taxRate !== null
                          ? Math.round((lineTaxableBase * taxRate) / 100)
                          : (lineBaseTotal !== null && taxRate !== null ? Math.round((lineBaseTotal * taxRate) / 100) : null);

                        const lineTotal = matched ? matched.totalPrice || (lineTaxableBase !== null && estTax !== null ? lineTaxableBase + estTax : lineBaseTotal) : null;
                        const leadTime = matched?.leadTimeDays ?? quote.leadTimeDays;

                        return (
                          <td
                            key={quote.vendorId}
                            className={`px-3.5 py-3 ${
                              quote.isPreferred ? 'bg-indigo-50/30 dark:bg-indigo-950/20 border-x border-indigo-200 dark:border-indigo-800/50' : ''
                            }`}
                          >
                            {matched ? (
                              <div className="space-y-1">
                                <div className="flex items-center justify-between gap-1">
                                  <span
                                    className={`mono font-bold text-xs ${
                                      isL1 ? 'text-emerald-600 dark:text-emerald-400' : 'text-slate-900 dark:text-white'
                                    }`}
                                  >
                                    {formatCurrency(matched.unitPrice)}
                                  </span>
                                  {isL1 && (
                                    <span className="px-1.5 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-[9px] font-bold border border-emerald-300 dark:border-emerald-800 flex items-center gap-0.5">
                                      <TrendingDown size={9} /> L1 Lowest
                                    </span>
                                  )}
                                </div>
                                {lineDiscPct > 0 && (
                                  <div className="text-[9px] text-amber-600 dark:text-amber-400 flex items-center justify-between">
                                    <span>Discount ({lineDiscPct}%):</span>
                                    <span className="mono font-semibold">-{formatCurrency(lineDiscAmt)}</span>
                                  </div>
                                )}
                                <div className="text-[10px] text-slate-500 dark:text-gray-400 flex items-center justify-between">
                                  <span>Total:</span>
                                  <span className="mono font-semibold text-slate-700 dark:text-gray-300">
                                    {formatCurrency(lineTotal || 0)}
                                  </span>
                                </div>
                                <div className="text-[9px] text-slate-400 dark:text-gray-500 flex items-center justify-between border-t border-slate-100 dark:border-gray-800/60 pt-0.5">
                                  <span>{taxRate !== null ? `GST (${taxRate}%):` : 'GST:'}</span>
                                  <span className="mono">{estTax !== null ? `+${formatCurrency(estTax)}` : UI_STRINGS.rfqDetails.unsetValue}</span>
                                </div>
                                <div className="text-[9px] text-slate-500 dark:text-gray-400 flex items-center justify-between">
                                  <span>Delivery:</span>
                                  <span className="font-medium text-slate-700 dark:text-gray-300">{leadTime} Days</span>
                                </div>
                              </div>
                            ) : (
                              <div className="space-y-1">
                                <div className="flex items-baseline justify-between gap-1">
                                  <span className={`mono text-xs ${isL1 ? 'font-bold text-emerald-600 dark:text-emerald-400' : 'text-slate-400 dark:text-gray-500'}`}>
                                    {formatCurrency(quote.unitPrice)}
                                  </span>
                                  {isL1 && (
                                    <span className="px-1.5 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-[9px] font-bold border border-emerald-300 dark:border-emerald-800 flex items-center gap-0.5">
                                      <TrendingDown size={9} /> L1 Lowest
                                    </span>
                                  )}
                                </div>
                                <div className="text-[10px] text-slate-400 dark:text-gray-500 flex items-center justify-between">
                                  <span>Blended Total:</span>
                                  <span className="mono">{formatCurrency(quote.totalPrice)}</span>
                                </div>
                                <div className="text-[9px] text-slate-400 dark:text-gray-500 flex items-center justify-between">
                                  <span>Delivery:</span>
                                  <span>{quote.leadTimeDays} Days</span>
                                </div>
                                <div className="text-[9px] text-slate-400 italic">
                                  — (No separate item breakdown)
                                </div>
                              </div>
                            )}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-slate-50/90 dark:bg-gray-900/90 font-semibold border-t-2 border-slate-300 dark:border-gray-700 text-xs divide-y divide-slate-200 dark:divide-gray-800">
                {/* BasicAmount */}
                <tr>
                  <td colSpan={4} className="px-3.5 py-2.5 font-bold text-slate-700 dark:text-gray-300 uppercase text-[10px]">
                    BasicAmount
                  </td>
                  {quotes.map((quote) => {
                    const basic = quote.totalPrice || (quote.unitPrice ? quote.unitPrice * (totalQuantity || 1) : 0);
                    return (
                      <td key={quote.vendorId} className="px-3.5 py-2.5 mono font-bold text-slate-900 dark:text-white">
                        {formatCurrency(basic)}
                      </td>
                    );
                  })}
                </tr>

                {/* GSTAmount */}
                <tr>
                  <td colSpan={4} className="px-3.5 py-2.5 font-bold text-slate-700 dark:text-gray-300 uppercase text-[10px]">
                    GSTAmount
                  </td>
                  {quotes.map((quote) => {
                    const taxes = typeof quote.taxes === 'number' && quote.taxes > 0
                      ? quote.taxes
                      : typeof quote.taxRate === 'number' && quote.taxRate > 0
                      ? Math.round(((quote.totalPrice || (quote.unitPrice * (totalQuantity || 1))) * quote.taxRate) / 100)
                      : null;
                    return (
                      <td key={quote.vendorId} className="px-3.5 py-2.5 mono text-slate-700 dark:text-gray-300">
                        {taxes !== null ? formatCurrency(taxes) : UI_STRINGS.rfqDetails.unsetValue}
                      </td>
                    );
                  })}
                </tr>

                {/* TotalAmount */}
                <tr className="bg-slate-100/70 dark:bg-gray-800/50">
                  <td colSpan={4} className="px-3.5 py-2.5 font-extrabold text-slate-900 dark:text-white uppercase text-[11px]">
                    TotalAmount
                  </td>
                  {quotes.map((quote) => {
                    const r = vendorRankMap.get(quote.vendorId);
                    const isL1 = r ? r.rank === 1 : quote.isBestPrice;
                    const comparable = getComparableAmount(quote);
                    return (
                      <td key={quote.vendorId} className="px-3.5 py-2.5 mono font-black text-sm text-slate-900 dark:text-white">
                        <div className="flex items-center gap-1.5">
                          <span className={isL1 ? 'text-emerald-600 dark:text-emerald-400' : ''}>
                            {formatCurrency(comparable || quote.totalPrice)}
                          </span>
                          {isL1 && (
                            <span className="px-1.5 py-0.2 rounded bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 text-[9px] font-bold border border-emerald-300 dark:border-emerald-800">
                              L1 Lowest
                            </span>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>

                {/* Warranty */}
                <tr>
                  <td colSpan={4} className="px-3.5 py-2 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400">
                    Warranty
                  </td>
                  {quotes.map((quote) => (
                    <td key={quote.vendorId} className="px-3.5 py-2 text-xs text-slate-700 dark:text-gray-300">
                      {typeof quote.warrantyYears === 'number' && quote.warrantyYears > 0 ? `${quote.warrantyYears} Year(s)` : (quote.warrantyYears === 0 ? 'None' : UI_STRINGS.dataLoad.emptyCell)}
                    </td>
                  ))}
                </tr>

                {/* Payment Terms */}
                <tr>
                  <td colSpan={4} className="px-3.5 py-2 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400">
                    Payment Terms
                  </td>
                  {quotes.map((quote) => (
                    <td key={quote.vendorId} className="px-3.5 py-2 text-xs text-slate-700 dark:text-gray-300">
                      {quote.paymentTerms || UI_STRINGS.dataLoad.emptyCell}
                    </td>
                  ))}
                </tr>

                {/* Remarks */}
                <tr>
                  <td colSpan={4} className="px-3.5 py-2 text-[10px] uppercase font-bold text-slate-500 dark:text-gray-400">
                    Remarks
                  </td>
                  {quotes.map((quote) => (
                    <td key={quote.vendorId} className="px-3.5 py-2 text-xs text-slate-500 dark:text-gray-400">
                      {quote.remarks || UI_STRINGS.dataLoad.emptyCell}
                    </td>
                  ))}
                </tr>
              </tfoot>
            </table>
          </div>
        </div>
      )}

      {/* PO Generator Modal */}
      {selectedVendorForPO && (
        <PurchaseOrderModal
          isOpen={poModalOpen}
          onClose={() => setPoModalOpen(false)}
          rfqNumber={currentRFQ.rfqNumber}
          vendorId={selectedVendorForPO.vendorId}
          vendorName={selectedVendorForPO.vendorName}
          totalAmount={selectedVendorForPO.totalPrice}
          unitPrice={selectedVendorForPO.unitPrice}
          leadTime={selectedVendorForPO.leadTimeDays}
          deliveryDate={currentRFQ.targetDeliveryDate}
          rfq={currentRFQ}
          quote={selectedVendorForPO}
          buyerAccount={activeBuyerAccount}
          vendorRecord={buyerVendors?.find((v) => v.id === selectedVendorForPO.vendorId || v.name === selectedVendorForPO.vendorName)}
          onFinalized={handlePOFinalized}
          lineItems={(currentRFQ.extractedEntities || []).map((ent) => {
            const matchedLi = (selectedVendorForPO.lineItemQuotes || []).find(
              (li) => li.lineItemId === ent.id || (li.itemName || '').trim().toLowerCase() === (ent.itemName || '').trim().toLowerCase()
            );
            return {
              id: ent.id,
              description: ent.itemName || 'Item',
              technicalSpecs: ent.technicalSpecs,
              quantity: ent.quantity,
              unit: ent.unit || 'Nos',
              unitPrice: matchedLi?.unitPrice ?? selectedVendorForPO.unitPrice,
              totalPrice: matchedLi?.totalPrice ?? (selectedVendorForPO.unitPrice * (ent.quantity || 1)),
              discountPercent: matchedLi?.discountPercent ?? selectedVendorForPO.discountPercent,
              discountAmount: matchedLi?.discountAmount,
              taxableAmount: matchedLi?.taxableAmount,
              taxRate: matchedLi?.taxRate ?? matchedLi?.gstPercent ?? selectedVendorForPO.taxRate ?? selectedVendorForPO.gstPercent,
              taxAmount: matchedLi?.taxAmount ?? matchedLi?.gstAmount,
            };
          })}
        />
      )}

      {/* RFQ Multi-Channel Follow-Up Deep Dive Modal */}
      <RFQFollowUpDeepDiveModal
        isOpen={deepDiveModalOpen}
        onClose={() => setDeepDiveModalOpen(false)}
        rfq={selectedRFQForDeepDive || currentRFQ}
      />
    </div>
  );
}
