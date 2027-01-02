'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import {
  AlertCircle,
  ArrowLeft,
  Clock,
  Globe,
  Layers,
  Lock,
  Mail,
  MessageSquare,
  Search,
  ShieldCheck,
  Smartphone,
} from 'lucide-react';
import { useApp } from '@/lib/store';
import { useWorkspaceBasePath } from '@/lib/useWorkspaceBasePath';
import {
  BID_COMPARISON_DEFAULT_UOM,
  formatCurrency,
  formatCurrencyNumber,
  formatIndianDate,
  formatIndianNumber,
  formatIndianSlashDate,
  getCurrencyHeaderTag,
  isBuyerQuotesSealed,
  normalizeCurrencyCode,
  resolveQuotesUnsealIso,
} from '@/lib/constants';
import { computeRFQFollowUpMetrics } from '@/lib/followUpSchedule';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';
import type {
  BidComparisonPortal,
  QuoteComparison,
  RFQItem,
  SharedBidComparisonMatrixProps,
} from '@/lib/types';
import { PurchaseOrderModal, RFQFollowUpDeepDiveModal } from '@/app/components/Modals';
import QuoteAttachmentLink from '@/app/components/QuoteAttachmentLink';
import DualExcelDownloadMenu from '@/app/components/DualExcelDownloadMenu';
import { fetchRFQById } from '@/lib/rfqClient';
import {
  computeQuoteSummary,
  downloadFullQuotesExcel,
  formatDiscountPercentLabel,
  formatGstPercentLabel,
  getDistinctItemSubtitle,
  getRfqLineItems,
  hasQuoteResubmitted,
  rankComparisonQuotes,
  resolveLineItemDiscountPercent,
  resolveLineItemFinalNegotiatedPrice,
  resolveLineItemFinalUnitPrice,
  resolveLineItemGstPercent,
  resolveLineItemInitialQuotedPrice,
  resolveLineItemInitialUnitPrice,
  resolveLineItemLeadTimeLabel,
  resolveLineItemPricing,
  resolveLineItemWarrantyLabel,
  resolveQuoteLeadTimeLabel,
  resolveQuoteWarrantyLabel,
  NOT_RANKED_LABEL,
  UNQUOTED_DISPLAY_TOKEN,
  partitionAndRankQuotes,
} from '@/lib/bidComparisonExport';
import {
  LOWEST_ITEM_RATE_LABEL,
  NOT_MENTIONED_LABEL,
  NOT_MENTIONED_TOKEN,
} from '@/lib/partialQuoteHelper';
import FloatingCellPopover from '@/app/components/FloatingCellPopover';

const QM = UI_STRINGS.screens.quoteMatrix;
const EMPTY_CELL = UI_STRINGS.dataLoad.emptyCell;

/** Formats a multi-line or long specification into a single-line preview with trailing ellipsis when multi-line. */
function formatSingleLineSpecPreview(spec: string): string {
  const lines = spec
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length <= 1) {
    return lines[0] || spec.trim();
  }
  const first = lines[0].replace(/\.{3}$/, '');
  return `${first}...`;
}

/** Matches an RFQ by either its human-readable number or internal ID. */
function matchesRfqKey(rfq: RFQItem | null | undefined, key: string | null): boolean {
  return Boolean(rfq && key && (rfq.rfqNumber === key || rfq.id === key));
}

/** Sums matched line-item pre-tax amounts for one vendor quote. */
function computeLineItemsBasicTotal(quote: QuoteComparison, lineItems: ReturnType<typeof getRfqLineItems>): number {
  return lineItems.reduce((sum, item) => {
    const { amount } = resolveLineItemPricing(quote, item, lineItems.length);
    return typeof amount === 'number' ? sum + amount : sum;
  }, 0);
}

/** Extracts legacy delivery date fallbacks safely from an RFQ object. */
function resolveDeliveryDateDisplay(rfq: RFQItem): string {
  const rawRecord = rfq as RFQItem & { target_delivery_date?: string | number | Date; deadline?: string | number | Date };
  const candidate = rfq.targetDeliveryDate || rawRecord.target_delivery_date || rawRecord.deadline;
  return formatIndianDate(candidate) || (typeof candidate === 'string' ? candidate : '') || UI_STRINGS.rfqDetails.unsetValue;
}

/** Resolves total requested quantity across line items and legacy RFQ summary fields. */
function resolveTotalRfqQuantity(rfq: RFQItem): { totalQuantity: number; primaryUnit: string } {
  const lineEntities = getRfqLineItems(rfq);
  const rawRecord = rfq as RFQItem & { quantity?: number; totalQuantity?: number; unit?: string };
  const summed = lineEntities.reduce(
    (acc, item) => acc + (Number(item.quantity) || Number((item as { qty?: number }).qty) || 0),
    0
  );
  const totalQuantity =
    summed ||
    Number(rawRecord.quantity) ||
    Number(rawRecord.totalQuantity) ||
    Number(rfq.aiSummary?.totalQuantity) ||
    0;
  const primaryUnit =
    lineEntities.find((item) => item.unit)?.unit ||
    rawRecord.unit ||
    BID_COMPARISON_DEFAULT_UOM;
  return { totalQuantity, primaryUnit };
}

/** Checks whether a vendor quote is already marked awarded on the finalised PO. */
function isQuoteAwarded(quote: QuoteComparison, rfq: RFQItem): boolean {
  const rawRfq = rfq as RFQItem & { awardedVendorId?: string };
  const vendorNameClean = (quote.vendorName || '').trim().toLowerCase();
  const awardedVendorClean = (rfq.awardedVendor || '').trim().toLowerCase();
  return (
    Boolean(quote.awarded) ||
    quote.status === 'Awarded' ||
    (awardedVendorClean !== '' && vendorNameClean === awardedVendorClean) ||
    Boolean(rawRfq.awardedVendorId && quote.vendorId === rawRfq.awardedVendorId)
  );
}

/**
 * Unified Bid Comparison / Quote Matrix component shared across both
 * Category Manager (`/category-manager/quote-matrix`) and Buyer (`/buyer/quote-matrix`) portals.
 */
export default function SharedBidComparisonMatrix({
  portal,
  backHref,
  backLabel,
  onBackToDashboard,
  onSelectVendor,
  scopeToOwnBuyerAccount,
  rfq: directRfqProp,
}: SharedBidComparisonMatrixProps) {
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
    isLoadingRFQs,
  } = useApp();

  let router: ReturnType<typeof useRouter> | null = null;
  try {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    router = useRouter();
  } catch {
    router = null;
  }

  const searchParams = useSearchParams();
  const rfqParam = searchParams?.get('rfq') || null;
  const oversightBasePath = useWorkspaceBasePath();
  const rfqs = useMemo(() => allRfqs || [], [allRfqs]);

  const resolvedPortal: BidComparisonPortal =
    portal || (scopeToOwnBuyerAccount || currentRole === 'buyer' ? 'buyer' : 'category_manager');
  const isExplicitCM =
    portal === 'category_manager' ||
    (!portal && (currentRole === 'category_manager' || currentRole === 'admin'));
  const isBuyerPortal = portal === 'buyer' || (!portal && (Boolean(scopeToOwnBuyerAccount) || currentRole === 'buyer'));
  const effectiveScopeToOwnBuyer = scopeToOwnBuyerAccount ?? isBuyerPortal;

  const [standaloneRFQ, setStandaloneRFQ] = useState<RFQItem | null>(null);
  const [isLoadingStandalone, setIsLoadingStandalone] = useState<boolean>(false);
  const [overrideRfqId, setOverrideRfqId] = useState<string | null>(null);
  const [poModalOpen, setPoModalOpen] = useState<boolean>(false);
  const [selectedVendorForPO, setSelectedVendorForPO] = useState<QuoteComparison | null>(null);
  const [pendingPartialAward, setPendingPartialAward] = useState<{
    quote: QuoteComparison;
    quotedCount: number;
    totalCount: number;
  } | null>(null);
  const [specTooltip, setSpecTooltip] = useState<{ title: string; spec: string; x: number; y: number } | null>(null);
  const [showItemWiseWarrantyLeadTime, setShowItemWiseWarrantyLeadTime] = useState<boolean>(false);
  const attemptedStandaloneRef = useRef<string | null>(null);
  const latestRfqParamRef = useRef<string | null>(rfqParam);
  latestRfqParamRef.current = rfqParam;

  useEffect(() => {
    setOverrideRfqId(null);
    if (!rfqParam) {
      attemptedStandaloneRef.current = null;
    }
  }, [rfqParam]);

  useEffect(() => {
    if (rfqs.length === 0 && typeof ensureRFQs === 'function') {
      void ensureRFQs();
    }
  }, [rfqs.length, ensureRFQs]);

  useEffect(() => {
    if (!rfqParam || directRfqProp) return;
    if (rfqs.length > 0) {
      const match = rfqs.find((r) => matchesRfqKey(r, rfqParam));
      if (match) {
        if (match.id !== selectedRFQForMatrix?.id) {
          setSelectedRFQForMatrix(match);
        }
        return;
      }
    }
    if (matchesRfqKey(standaloneRFQ, rfqParam) || attemptedStandaloneRef.current === rfqParam) {
      return;
    }

    const requestedParam = rfqParam;
    attemptedStandaloneRef.current = requestedParam;
    setIsLoadingStandalone(true);
    fetchRFQById(requestedParam)
      .then((res) => {
        if (latestRfqParamRef.current !== requestedParam) return;
        if (res.success && res.rfq) {
          setStandaloneRFQ(res.rfq);
          setSelectedRFQForMatrix(res.rfq);
        }
      })
      .catch(() => {
        // Standalone fetch errors resolve cleanly without triggering a retry loop
      })
      .finally(() => {
        if (latestRfqParamRef.current === requestedParam) {
          setIsLoadingStandalone(false);
        }
      });
  }, [rfqParam, rfqs, directRfqProp, selectedRFQForMatrix?.id, setSelectedRFQForMatrix, standaloneRFQ]);

  const availableRfqs =
    standaloneRFQ && !rfqs.some((r) => r.id === standaloneRFQ.id) ? [standaloneRFQ, ...rfqs] : rfqs;

  const overrideMatch = overrideRfqId ? availableRfqs.find((r) => r.id === overrideRfqId) || null : null;
  const paramMatch = rfqParam ? rfqs.find((r) => matchesRfqKey(r, rfqParam)) || null : null;
  const standaloneMatch = matchesRfqKey(standaloneRFQ, rfqParam) ? standaloneRFQ : null;
  const selectionInScope =
    !effectiveScopeToOwnBuyer || (Boolean(selectedRFQForMatrix) && rfqs.some((r) => r.id === selectedRFQForMatrix?.id));

  // Precedence: explicit prop > switcher override > standalone fetch > URL match > in-scope store selection
  const currentRFQ =
    directRfqProp ||
    overrideMatch ||
    standaloneMatch ||
    paramMatch ||
    (selectionInScope ? selectedRFQForMatrix : null) ||
    (rfqs.length > 0 ? rfqs[0] : null);

  const navigateTo = (target: string) => {
    if (router?.push) {
      router.push(target);
    } else if (typeof window !== 'undefined') {
      window.location.href = target;
    }
  };

  const handleBackClick = () => {
    if (onBackToDashboard) {
      onBackToDashboard();
      return;
    }
    const fallbackHref = backHref || (isBuyerPortal ? '/buyer/rfq-summary' : `${oversightBasePath}/all-rfqs`);
    navigateTo(fallbackHref);
  };

  if (!currentRFQ) {
    if (isLoadingStandalone || isLoadingRFQs) {
      return (
        <div className="p-12 text-center glass-panel rounded-2xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <div className="w-8 h-8 mx-auto border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          <h3 className="text-base font-bold text-slate-900 dark:text-white">{QM.loadingTitle}</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">
            {formatString(QM.loadingSubtitle, { rfq: rfqParam || QM.selectedRfqFallback })}
          </p>
        </div>
      );
    }
    return (
      <div className="p-12 text-center glass-panel rounded-2xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
        <AlertCircle size={32} className="mx-auto text-amber-500" />
        <h3 className="text-base font-bold text-slate-900 dark:text-white">{QM.noRfqsTitle}</h3>
        <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">{QM.noRfqsBody}</p>
      </div>
    );
  }

  const rawSourcingMode = String(currentRFQ.sourcingMode || '').trim().toLowerCase();
  const isV0 = rawSourcingMode === 'mode_0' || rawSourcingMode === 'v0' || rawSourcingMode === 'version_0';
  const quotesSealed = isBuyerQuotesSealed(currentRFQ, isBuyerPortal ? 'buyer' : currentRole);
  const unsealIso = resolveQuotesUnsealIso(currentRFQ);
  const rawQuotes: QuoteComparison[] = quotesSealed || (isBuyerPortal && isV0) ? [] : currentRFQ.quotes || [];
  const partitionedQuotes = partitionAndRankQuotes(currentRFQ, rawQuotes);
  const fullQuotesList = partitionedQuotes.fullQuotes;
  const partialQuotesList = partitionedQuotes.partialQuotes;
  const quotes: QuoteComparison[] = partitionedQuotes.orderedQuotes.map((entry) => entry.quote);

  const lineItems = getRfqLineItems(currentRFQ);
  const { totalQuantity, primaryUnit } = resolveTotalRfqQuantity(currentRFQ);
  const vendorRankMap = rankComparisonQuotes(currentRFQ, quotes);
  const isPOFinalised =
    currentRFQ.status === 'PO Generated' || Boolean((currentRFQ as RFQItem & { poFinalised?: boolean }).poFinalised);

  const detailsRoutePrefix = isExplicitCM ? `${oversightBasePath}/rfq-details` : '/buyer/rfq-details';
  const detailsRoute = `${detailsRoutePrefix}?rfq=${encodeURIComponent(currentRFQ.rfqNumber)}`;

  const quoteSummaries = quotes.map((quote) =>
    computeQuoteSummary(currentRFQ, quote, computeLineItemsBasicTotal(quote, lineItems))
  );
  const rfqSummaryText =
    currentRFQ.title ||
    lineItems
      .map((item) => item.itemName)
      .filter(Boolean)
      .join(', ') ||
    QM.untitledRfq;

  const vendorColSpan = showItemWiseWarrantyLeadTime ? 8 : 6;
  const rfqCurrencyCode = normalizeCurrencyCode(currentRFQ?.currency);
  const rfqCurrencyTag = getCurrencyHeaderTag(rfqCurrencyCode, currentRFQ?.currencyName);
  const colInitialUnitHeader = formatString(QM.colInitialUnitPrice, { tag: rfqCurrencyTag });
  const colFinalUnitHeader = formatString(QM.colFinalUnitPrice, { tag: rfqCurrencyTag });
  const colInitialTotalHeader = formatString(QM.colInitialTotalAmount, { tag: rfqCurrencyTag });
  const colFinalTotalHeader = formatString(QM.colFinalTotalAmount, { tag: rfqCurrencyTag });

  const poMetaRfq = currentRFQ as RFQItem & { poNumber?: string; poFinalised?: boolean };

  const proceedToSelectVendor = (quote: QuoteComparison) => {
    if (onSelectVendor) {
      onSelectVendor(quote, currentRFQ);
      return;
    }
    setSelectedVendorForPO(quote);
    setPoModalOpen(true);
  };

  const handleSelectVendorClick = (quote: QuoteComparison) => {
    const rankInfo = vendorRankMap.get(quote.vendorId || `idx-${quotes.indexOf(quote)}`);
    logger.info(
      'Vendor selected in Bid Comparison Matrix',
      { rfqNumber: currentRFQ.rfqNumber, vendorId: quote.vendorId, portal: resolvedPortal, isPartialQuote: Boolean(rankInfo?.isPartialQuote) },
      'BID_COMPARISON'
    );
    if (rankInfo?.isPartialQuote && !isPOFinalised) {
      setPendingPartialAward({
        quote,
        quotedCount: rankInfo.quotedLineItemCount ?? 0,
        totalCount: rankInfo.totalLineItemCount ?? lineItems.length,
      });
      return;
    }
    proceedToSelectVendor(quote);
  };

  const handlePOFinalized = async (poNumber: string) => {
    setPoModalOpen(false);
    showToast(
      QM.poFinalisedToastTitle,
      formatString(QM.poFinalisedToastBody, { poNumber }),
      'success'
    );
    await refreshRFQs?.();
    navigateTo(detailsRoute);
  };

  return (
    <div className="space-y-2.5 animate-fade-in pb-4">
      {/* Top Navigation Bar & RFQ Switcher */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
        <div>
          <button
            type="button"
            onClick={handleBackClick}
            className="flex items-center gap-1.5 text-xs text-slate-500 dark:text-gray-400 hover:text-slate-900 dark:hover:text-white transition-colors font-medium cursor-pointer"
          >
            <ArrowLeft size={14} /> {backLabel || QM.backToCommandCenter}
          </button>
        </div>

        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-500 dark:text-gray-400 hidden sm:inline">{QM.activeRfqLabel}</span>
          <select
            aria-label={QM.activeRfqLabel}
            value={currentRFQ.id}
            onChange={(e) => {
              const found = availableRfqs.find((r) => r.id === e.target.value);
              if (found) {
                setOverrideRfqId(found.id);
                setSelectedRFQForMatrix(found);
              }
            }}
            className="text-xs font-semibold mono bg-white dark:bg-gray-900 border border-slate-300 dark:border-gray-700 rounded-lg px-2.5 py-1.5 shadow-sm"
          >
            {availableRfqs.map((r) => (
              <option key={r.id} value={r.id}>
                {formatString(QM.quotesCountOption, {
                  rfqNumber: r.rfqNumber,
                  title: String(r.title || QM.untitledRfq).slice(0, 35),
                  count: r.quotesCount || 0,
                })}
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Finalised PO Banner */}
      {isPOFinalised && (
        <div className="p-3.5 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-350 dark:border-emerald-800 text-emerald-900 dark:text-emerald-200 text-xs flex items-center justify-between gap-3 shadow-xs">
          <div className="flex items-center gap-2.5">
            <ShieldCheck size={18} className="text-emerald-600 dark:text-emerald-400 shrink-0" />
            <div>
              <span className="font-bold">{QM.poFinalisedTitle}</span>{' '}
              <span>
                {formatString(QM.poFinalisedBody, {
                  poNumber: poMetaRfq.poNumber || QM.poGeneratedFallback,
                  vendor: currentRFQ.awardedVendor || QM.awardedVendorFallback,
                })}
              </span>
            </div>
          </div>
          <button
            type="button"
            onClick={() => navigateTo(detailsRoute)}
            className="btn btn-emerald btn-xs px-3 py-1 font-bold shrink-0"
          >
            {QM.viewRfqDetails}
          </button>
        </div>
      )}

      {/* RFQ Context Header & Follow-Up Strip */}
      <div className="p-3 sm:p-3.5 rounded-xl glass-panel space-y-2.5 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0 flex-1">
            <div className="p-2 rounded-lg bg-indigo-50 dark:bg-indigo-600/20 text-indigo-600 dark:text-indigo-400 border border-indigo-200 dark:border-indigo-500/30 shrink-0">
              <Layers size={18} />
            </div>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-2 flex-wrap">
                <span className="font-extrabold text-slate-900 dark:text-white text-sm mono">{currentRFQ.rfqNumber}</span>
                {currentRFQ.category && (
                  <span
                    className="badge badge-blue max-w-[220px] truncate whitespace-nowrap"
                    title={currentRFQ.category}
                  >
                    {currentRFQ.category}
                  </span>
                )}
                {currentRFQ.chasingActive && (
                  <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-50 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-500/30 flex items-center gap-1">
                    <span className="live-dot" /> {QM.aiChasingActive}
                  </span>
                )}
              </div>
              <p
                className="text-slate-600 dark:text-gray-300 font-medium text-xs mt-0.5 truncate whitespace-nowrap"
                title={currentRFQ.title || QM.untitledRfq}
              >
                {currentRFQ.title || QM.untitledRfq}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-4 text-slate-700 dark:text-gray-300 text-xs flex-wrap">
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">{QM.labelQuantity}</span>
              <span className="font-bold text-slate-900 dark:text-white mono">
                {totalQuantity > 0 ? `${formatIndianNumber(totalQuantity)} ${primaryUnit}` : EMPTY_CELL}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">{QM.labelTargetDelivery}</span>
              <span className="font-bold text-slate-900 dark:text-white mono">
                {resolveDeliveryDateDisplay(currentRFQ)}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">{QM.labelEstimatedBudget}</span>
              <span className="font-bold text-emerald-600 dark:text-emerald-400 mono">
                {formatCurrency(currentRFQ.budget, rfqCurrencyCode)}
              </span>
            </div>
            <div>
              <span className="text-[10px] text-slate-400 dark:text-gray-400 block uppercase">{QM.labelBidsEvaluated}</span>
              <span className="font-bold text-indigo-600 dark:text-indigo-300 mono">
                {formatString(QM.suppliersCount, { count: quotes.length })}
              </span>
            </div>
          </div>
        </div>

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
                  {QM.aiFollowUpStatus}
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-emerald-50 dark:bg-emerald-950/60 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 flex items-center gap-1">
                  <MessageSquare size={11} className="shrink-0" />
                  <span>{formatString(QM.waMetric, { read: waRead, total: waTotal })}</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-sky-50 dark:bg-cyan-950/60 text-sky-700 dark:text-cyan-300 border border-sky-200 dark:border-cyan-800 flex items-center gap-1">
                  <Smartphone size={11} className="shrink-0" />
                  <span>{formatString(QM.smsMetric, { delivered: smsDelivered, total: smsTotal })}</span>
                </span>
                <span className="px-1.5 py-0.5 rounded text-[10px] font-semibold bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border border-amber-200 dark:border-amber-800 flex items-center gap-1">
                  <Mail size={11} className="shrink-0" />
                  <span>{formatString(QM.emailMetric, { delivered: emailDelivered, total: emailTotal })}</span>
                </span>
              </div>

              <button
                type="button"
                onClick={() => openRFQDeepDive(currentRFQ)}
                className="btn btn-secondary btn-sm text-[11px] px-2.5 flex items-center gap-1.5"
              >
                <Search size={12} />
                <span>{formatString(QM.vendorFollowUpDetails, { responded, totalInvited })}</span>
              </button>
            </div>
          );
        })()}
      </div>

      {/* Sealed / V0 / Pending / Unified Bid Comparison Matrix */}
      {isBuyerPortal && isV0 ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-indigo-200 dark:border-indigo-800/50 bg-indigo-50/40 dark:bg-indigo-950/20 shadow-sm">
          <div className="w-12 h-12 mx-auto rounded-xl bg-indigo-100 dark:bg-indigo-900/40 text-indigo-600 dark:text-indigo-400 flex items-center justify-center shadow-inner">
            <Mail size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">{QM.v0Title}</h3>
            <p className="text-xs text-slate-600 dark:text-gray-300 max-w-lg mx-auto">{QM.v0Body}</p>
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-white dark:bg-gray-800 text-indigo-800 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-700/60 shadow-sm">
            <Mail size={13} />
            <span>{formatString(QM.v0Hint, { rfqNumber: currentRFQ.rfqNumber })}</span>
          </div>
        </div>
      ) : quotesSealed ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-amber-300 dark:border-amber-700/50 bg-amber-50/50 dark:bg-amber-950/20 shadow-md">
          <div className="w-12 h-12 mx-auto rounded-xl bg-amber-100 dark:bg-amber-900/40 text-amber-600 dark:text-amber-400 flex items-center justify-center shadow-inner">
            <Lock size={24} />
          </div>
          <div className="space-y-1">
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">{QM.sealedTitle}</h3>
            <p className="text-xs text-slate-600 dark:text-gray-300 max-w-lg mx-auto">
              {currentRFQ.quotesHiddenReason || QM.sealedDefaultReason}
            </p>
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full text-xs font-semibold bg-white dark:bg-gray-800 text-amber-800 dark:text-amber-300 border border-amber-200 dark:border-amber-700/60 shadow-sm">
            <Clock size={13} />
            <span>
              {formatString(QM.sealedUnsealsOn, {
                date: unsealIso ? new Date(unsealIso).toLocaleString() : UI_STRINGS.rfqDetails.unsetValue,
              })}
            </span>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-gray-400 max-w-md mx-auto">{QM.sealedSmsHint}</p>
        </div>
      ) : quotes.length === 0 ? (
        <div className="p-8 text-center glass-panel rounded-xl space-y-3 border border-slate-200 dark:border-slate-800 bg-white dark:bg-gray-900/80">
          <AlertCircle size={30} className="mx-auto text-amber-500" />
          <h3 className="text-sm font-bold text-slate-900 dark:text-white">{QM.quotesPendingTitle}</h3>
          <p className="text-xs text-slate-500 dark:text-gray-400 max-w-md mx-auto">{QM.quotesPendingBody}</p>
        </div>
      ) : (
        <div
          data-testid="bid-comparison-matrix-card"
          className="h-auto rounded-xl border border-slate-200 dark:border-gray-800 shadow-sm bg-white dark:bg-gray-900/90 overflow-hidden"
        >
          {/* Matrix Header */}
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 px-4 py-3 border-b border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900">
            <div className="min-w-0">
              <h2 className="text-sm font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Globe size={16} className="text-slate-600 dark:text-slate-300 shrink-0" />
                <span>{QM.matrixHeading}</span>
              </h2>
              <p
                className="text-[11px] text-slate-500 dark:text-gray-400 truncate whitespace-nowrap mt-0.5"
                title={formatString(QM.rfqSubtitleFormat, {
                  rfqNumber: currentRFQ.rfqNumber,
                  summary: rfqSummaryText,
                })}
              >
                {formatString(QM.rfqSubtitleFormat, {
                  rfqNumber: currentRFQ.rfqNumber,
                  summary: rfqSummaryText,
                })}
              </p>
            </div>
            <div className="flex items-center gap-3 flex-wrap shrink-0">
              <label className="inline-flex items-center gap-2 cursor-pointer select-none text-xs font-medium text-slate-700 dark:text-gray-300">
                <button
                  type="button"
                  role="switch"
                  aria-checked={showItemWiseWarrantyLeadTime}
                  aria-label={QM.showItemWiseToggle}
                  onClick={() => setShowItemWiseWarrantyLeadTime((prev) => !prev)}
                  className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors focus:outline-none focus:ring-2 focus:ring-emerald-500/40 ${
                    showItemWiseWarrantyLeadTime
                      ? 'bg-emerald-600 dark:bg-emerald-500'
                      : 'bg-slate-300 dark:bg-gray-600'
                  }`}
                >
                  <span
                    className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                      showItemWiseWarrantyLeadTime ? 'translate-x-5' : 'translate-x-0.5'
                    }`}
                  />
                </button>
                <span>{QM.showItemWiseToggle}</span>
              </label>
              <DualExcelDownloadMenu
                buttonLabel={QM.downloadFullQuotesExcel}
                buttonTitle={QM.downloadFullQuotesTitle}
                itemWiseLabel={QM.downloadExcelItemWise}
                rfqLevelLabel={QM.downloadExcelRfqLevel}
                onSelectItemWise={() => downloadFullQuotesExcel(currentRFQ, quotes, true)}
                onSelectRfqLevel={() => downloadFullQuotesExcel(currentRFQ, quotes, false)}
              />
            </div>
          </div>

          {fullQuotesList.length === 0 && partialQuotesList.length > 0 && (
            <div
              role="status"
              className="mx-3 mt-3 flex items-center gap-2 rounded-xl border border-amber-300 bg-amber-50 px-3.5 py-2.5 text-xs font-medium text-amber-900 dark:border-amber-700 dark:bg-amber-950/40 dark:text-amber-200"
            >
              <AlertCircle size={15} className="shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                No full-item quotes received yet — overall L1/L2/L3 ranking will appear once at least one vendor quotes all {lineItems.length} items.
              </span>
            </div>
          )}
          {partialQuotesList.length > 0 && (
            <div className="mx-3 mt-2 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/70 px-3.5 py-2 text-[11px] font-semibold text-amber-900 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300">
              <AlertCircle size={14} className="shrink-0 text-amber-600 dark:text-amber-400" />
              <span>
                Partial Quotes — Did not submit all line items (Not Ranked — No L-grade) · {partialQuotesList.length} vendor{partialQuotesList.length === 1 ? '' : 's'} ordered by quoted items descending.
              </span>
            </div>
          )}

          {/* Unified Spreadsheet Table — Natural Height, Zero Fixed Height or Blank Rows */}
          <div className="p-3 overflow-x-auto">
            <table className="w-full h-auto text-xs border-collapse border border-slate-300 dark:border-gray-700">
              <thead>
                <tr className="bg-slate-100/90 dark:bg-gray-800/90 text-slate-800 dark:text-gray-200 font-bold">
                  <th
                    rowSpan={2}
                    scope="col"
                    className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center w-12 align-middle"
                  >
                    {QM.colSno}
                  </th>
                  <th
                    rowSpan={2}
                    scope="col"
                    className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-left w-[260px] min-w-[240px] max-w-[300px] align-middle"
                  >
                    {QM.colItemDescription}
                  </th>
                  <th
                    rowSpan={2}
                    scope="col"
                    className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center w-16 align-middle"
                  >
                    {QM.colQty}
                  </th>
                  <th
                    rowSpan={2}
                    scope="col"
                    className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center w-16 align-middle"
                  >
                    {QM.colUom}
                  </th>
                  {quotes.map((quote, qIdx) => {
                    const rankInfo = vendorRankMap.get(quote.vendorId || `idx-${qIdx}`);
                    const isPartial = Boolean(rankInfo?.isPartialQuote);
                    const isGstPending = !isPartial && Boolean(rankInfo?.hasMissingGst);
                    const isL1 = !isPartial && !isGstPending && (rankInfo ? rankInfo.rank === 1 : Boolean(quote.isBestPrice));
                    const badgeText = isPartial
                      ? NOT_RANKED_LABEL
                      : rankInfo
                      ? rankInfo.badgeText
                      : isL1
                      ? QM.rankL1Badge
                      : '';

                    return (
                      <th
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        scope="colgroup"
                        className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-center ${
                          showItemWiseWarrantyLeadTime ? 'min-w-[680px]' : 'min-w-[540px]'
                        } align-middle ${
                          isPartial
                            ? 'bg-amber-50/90 dark:bg-amber-950/35 border-amber-300 dark:border-amber-700'
                            : isL1
                            ? 'bg-emerald-50/80 dark:bg-emerald-950/35'
                            : ''
                        }`}
                      >
                        <div className="flex flex-col items-center justify-center gap-1">
                          <div className="inline-flex items-center justify-center gap-1.5 flex-wrap">
                            <span
                              className="font-bold text-slate-900 dark:text-white truncate whitespace-nowrap max-w-[220px]"
                              title={quote.vendorName || QM.defaultVendorName}
                            >
                              {quote.vendorName || QM.defaultVendorName}
                            </span>
                            {badgeText && (
                              <span
                                className={`px-2 py-0.5 rounded-full text-[10px] font-bold border ${
                                  isPartial
                                    ? 'bg-amber-100 dark:bg-amber-950 text-amber-900 dark:text-amber-300 border-amber-400 dark:border-amber-600'
                                    : isL1
                                    ? 'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border-emerald-300 dark:border-emerald-700'
                                    : 'bg-slate-200/80 dark:bg-gray-700 text-slate-700 dark:text-gray-200 border-slate-300 dark:border-gray-600'
                                }`}
                              >
                                {badgeText}
                              </span>
                            )}
                          </div>
                          {isPartial && rankInfo?.warningLabel && (
                            <span className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[10px] font-semibold bg-amber-100/80 dark:bg-amber-950/60 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700">
                              <AlertCircle size={11} className="shrink-0" />
                              {rankInfo.warningLabel}
                            </span>
                          )}
                        </div>
                      </th>
                    );
                  })}
                </tr>
                <tr className="bg-slate-50 dark:bg-gray-800/60 text-slate-700 dark:text-gray-300 font-bold">
                  {quotes.map((quote, qIdx) => {
                    const rankInfo = vendorRankMap.get(quote.vendorId || `idx-${qIdx}`);
                    const isPartial = Boolean(rankInfo?.isPartialQuote);
                    const isL1 = !isPartial && (rankInfo ? rankInfo.rank === 1 : Boolean(quote.isBestPrice));
                    const subHeaderBg = isPartial
                      ? 'bg-amber-50/50 dark:bg-amber-950/20'
                      : isL1
                      ? 'bg-emerald-50/50 dark:bg-emerald-950/20'
                      : '';
                    return (
                      <React.Fragment key={quote.vendorId || qIdx}>
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2.5 py-1.5 text-center min-w-[110px] ${subHeaderBg}`}
                        >
                          {colInitialUnitHeader}
                        </th>
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2.5 py-1.5 text-center min-w-[110px] ${subHeaderBg}`}
                        >
                          {colFinalUnitHeader}
                        </th>
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2 py-1.5 text-center ${
                            showItemWiseWarrantyLeadTime ? 'min-w-[65px]' : 'min-w-[85px]'
                          } ${subHeaderBg}`}
                        >
                          {showItemWiseWarrantyLeadTime ? QM.colDiscShort : QM.colDiscountPercent}
                        </th>
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2 py-1.5 text-center ${
                            showItemWiseWarrantyLeadTime ? 'min-w-[65px]' : 'min-w-[75px]'
                          } ${subHeaderBg}`}
                        >
                          {QM.colGstPercent}
                        </th>
                        {showItemWiseWarrantyLeadTime && (
                          <>
                            <th
                              scope="col"
                              className={`border border-slate-300 dark:border-gray-700 px-2 py-1.5 text-center min-w-[75px] ${subHeaderBg}`}
                            >
                              {QM.rowWarranty}
                            </th>
                            <th
                              scope="col"
                              className={`border border-slate-300 dark:border-gray-700 px-2 py-1.5 text-center min-w-[75px] ${subHeaderBg}`}
                            >
                              {QM.colLeadTime}
                            </th>
                          </>
                        )}
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2.5 py-1.5 text-center min-w-[115px] ${subHeaderBg}`}
                        >
                          {colInitialTotalHeader}
                        </th>
                        <th
                          scope="col"
                          className={`border border-slate-300 dark:border-gray-700 px-2.5 py-1.5 text-center min-w-[115px] ${subHeaderBg}`}
                        >
                          {colFinalTotalHeader}
                        </th>
                      </React.Fragment>
                    );
                  })}
                </tr>
              </thead>

              <tbody className="h-auto">
                {/* Line Item Rows (1 to N) */}
                {lineItems.map((item, itemIdx) => {
                  const itemTitle = item.itemName || QM.defaultItemName;
                  const subtitle = getDistinctItemSubtitle(item);
                  const singleLineSpec = subtitle ? formatSingleLineSpecPreview(subtitle) : null;
                  const qtyNum = typeof item.quantity === 'number' ? item.quantity : Number(item.quantity);
                  const hasQty = Number.isFinite(qtyNum) && item.quantity !== undefined && item.quantity !== null;
                  const rowPricings = quotes.map((quote) => resolveLineItemPricing(quote, item, lineItems.length));
                  const positiveRates = rowPricings
                    .map((p) => p.rate)
                    .filter((rate): rate is number => typeof rate === 'number' && rate > 0);
                  const lowestRate = positiveRates.length > 0 ? Math.min(...positiveRates) : null;

                  return (
                    <tr key={item.id || itemIdx} className="bg-white dark:bg-gray-900/80">
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center mono text-slate-700 dark:text-gray-300 font-medium">
                        {itemIdx + 1}
                      </td>
                      <td
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-left w-[260px] min-w-[240px] max-w-[300px] whitespace-nowrap cursor-help"
                        tabIndex={0}
                        title={subtitle ? `${itemTitle}\n${QM.specPrefix} ${subtitle}` : itemTitle}
                        onMouseEnter={(e) =>
                          setSpecTooltip({ title: itemTitle, spec: subtitle || '', x: e.clientX, y: e.clientY })
                        }
                        onMouseMove={(e) =>
                          setSpecTooltip({ title: itemTitle, spec: subtitle || '', x: e.clientX, y: e.clientY })
                        }
                        onMouseLeave={() => setSpecTooltip(null)}
                        onFocus={(e) => {
                          const rect = e.currentTarget.getBoundingClientRect();
                          setSpecTooltip({ title: itemTitle, spec: subtitle || '', x: rect.left, y: rect.bottom });
                        }}
                        onBlur={() => setSpecTooltip(null)}
                      >
                        <div className="font-bold text-slate-900 dark:text-white truncate whitespace-nowrap max-w-[276px]">
                          {itemTitle}
                        </div>
                        {singleLineSpec && (
                          <div className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5 truncate whitespace-nowrap max-w-[276px]">
                            {`${QM.specPrefix} ${singleLineSpec}`}
                          </div>
                        )}
                      </td>
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center mono whitespace-nowrap text-slate-800 dark:text-gray-200 font-medium">
                        {hasQty ? qtyNum : EMPTY_CELL}
                      </td>
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center whitespace-nowrap text-slate-700 dark:text-gray-300 font-medium">
                        {item.unit || BID_COMPARISON_DEFAULT_UOM}
                      </td>
                      {rowPricings.map((pricing, qIdx) => {
                        const quoteItem = quotes[qIdx];
                        const rankInfo = vendorRankMap.get(quoteItem.vendorId || `idx-${qIdx}`);
                        const isPartialCol = Boolean(rankInfo?.isPartialQuote);
                        const isGstPendingCol = !isPartialCol && Boolean(rankInfo?.hasMissingGst);
                        const isL1Col = !isPartialCol && !isGstPendingCol && (rankInfo ? rankInfo.rank === 1 : Boolean(quoteItem.isBestPrice));
                        const isLowestCell =
                          lowestRate !== null && typeof pricing.rate === 'number' && pricing.rate === lowestRate;
                        const resubmitted = hasQuoteResubmitted(quoteItem);
                        const initialUnitPrice = resolveLineItemInitialUnitPrice(quoteItem, pricing);
                        const finalUnitPrice = resolveLineItemFinalUnitPrice(quoteItem, pricing);
                        const initialTotalAmount = resolveLineItemInitialQuotedPrice(quoteItem, pricing);
                        const finalTotalAmount = resolveLineItemFinalNegotiatedPrice(quoteItem, pricing);
                        const hasInitialRate = typeof initialUnitPrice === 'number' && initialUnitPrice > 0;
                        const hasFinalRate = typeof finalUnitPrice === 'number' && finalUnitPrice > 0;
                        const hasInitialAmount = typeof initialTotalAmount === 'number' && initialTotalAmount > 0;
                        const hasFinalAmount = typeof finalTotalAmount === 'number' && finalTotalAmount > 0;
                        const discountPercent = resolveLineItemDiscountPercent(
                          quoteItem,
                          pricing,
                          quoteSummaries[qIdx]
                        );
                        const gstPercent = resolveLineItemGstPercent(quoteItem, pricing, quoteSummaries[qIdx]);
                        const colTint = isPartialCol
                          ? 'bg-amber-50/20 dark:bg-amber-950/10'
                          : isL1Col
                          ? 'bg-emerald-50/25 dark:bg-emerald-950/10'
                          : '';
                        const missingToken = isPartialCol ? UNQUOTED_DISPLAY_TOKEN : EMPTY_CELL;

                        return (
                          <React.Fragment key={quoteItem.vendorId || qIdx}>
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums ${
                                isLowestCell && !resubmitted
                                  ? 'bg-emerald-100/75 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 font-bold'
                                  : `${colTint} ${hasInitialRate ? 'text-slate-800 dark:text-gray-200' : 'text-amber-700 dark:text-amber-400 text-center font-semibold'}`
                              }`}
                            >
                              {hasInitialRate ? (
                                <div className="flex flex-col items-end">
                                  <span>{formatCurrencyNumber(initialUnitPrice as number, rfqCurrencyCode)}</span>
                                  {isLowestCell && !resubmitted && (
                                    <span className="text-[9px] font-bold text-emerald-700 dark:text-emerald-300 leading-tight">
                                      {LOWEST_ITEM_RATE_LABEL}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                missingToken
                              )}
                            </td>
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums ${
                                isLowestCell && resubmitted
                                  ? 'bg-emerald-100/75 dark:bg-emerald-950/50 text-emerald-900 dark:text-emerald-200 font-bold'
                                  : `${colTint} ${hasFinalRate ? 'text-slate-800 dark:text-gray-200' : 'text-slate-400 dark:text-gray-500 text-center font-medium'}`
                              }`}
                            >
                              {hasFinalRate ? (
                                <div className="flex flex-col items-end">
                                  <span>{formatCurrencyNumber(finalUnitPrice as number, rfqCurrencyCode)}</span>
                                  {isLowestCell && resubmitted && (
                                    <span className="text-[9px] font-bold text-emerald-700 dark:text-emerald-300 leading-tight">
                                      {LOWEST_ITEM_RATE_LABEL}
                                    </span>
                                  )}
                                </div>
                              ) : (
                                hasInitialRate ? QM.naValue : missingToken
                              )}
                            </td>
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center mono tabular-nums text-slate-700 dark:text-gray-300 ${colTint}`}
                            >
                              {hasInitialRate ? formatDiscountPercentLabel(discountPercent, UNQUOTED_DISPLAY_TOKEN) : missingToken}
                            </td>
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center mono tabular-nums text-slate-700 dark:text-gray-300 ${colTint}`}
                            >
                              {!hasInitialRate ? (
                                missingToken
                              ) : gstPercent === null || gstPercent === undefined ? (
                                <FloatingCellPopover fullText={NOT_MENTIONED_LABEL} ariaLabel="GST Not Mentioned">
                                  <span
                                    data-testid="gst-not-mentioned-badge"
                                    className="inline-block rounded px-1.5 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-800 dark:bg-amber-950/60 dark:text-amber-300 border border-amber-300/70 dark:border-amber-800"
                                  >
                                    {NOT_MENTIONED_TOKEN}
                                  </span>
                                </FloatingCellPopover>
                              ) : (
                                formatGstPercentLabel(gstPercent, UNQUOTED_DISPLAY_TOKEN)
                              )}
                            </td>
                            {showItemWiseWarrantyLeadTime && (
                              <>
                                <td
                                  className={`border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center text-slate-700 dark:text-gray-300 ${colTint}`}
                                >
                                  {hasInitialRate ? resolveLineItemWarrantyLabel(quoteItem, pricing, UNQUOTED_DISPLAY_TOKEN) : missingToken}
                                </td>
                                <td
                                  className={`border border-slate-300 dark:border-gray-700 px-2.5 py-2 text-center mono tabular-nums text-slate-700 dark:text-gray-300 ${colTint}`}
                                >
                                  {hasInitialRate ? resolveLineItemLeadTimeLabel(quoteItem, pricing, UNQUOTED_DISPLAY_TOKEN) : missingToken}
                                </td>
                              </>
                            )}
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums text-slate-800 dark:text-gray-200 ${
                                isL1Col
                                  ? 'bg-emerald-50/40 dark:bg-emerald-950/20'
                                  : isPartialCol
                                  ? 'bg-amber-50/30 dark:bg-amber-950/15'
                                  : 'bg-slate-100/80 dark:bg-gray-800/40'
                              }`}
                            >
                              {hasInitialAmount ? formatCurrencyNumber(initialTotalAmount as number, rfqCurrencyCode) : missingToken}
                            </td>
                            <td
                              className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums ${
                                hasFinalAmount
                                  ? 'text-slate-900 dark:text-white font-semibold'
                                  : 'text-slate-400 dark:text-gray-500 text-center font-medium'
                              } ${
                                isL1Col
                                  ? 'bg-emerald-50/40 dark:bg-emerald-950/20'
                                  : isPartialCol
                                  ? 'bg-amber-50/30 dark:bg-amber-950/15'
                                  : 'bg-slate-100/80 dark:bg-gray-800/40'
                              }`}
                            >
                              {hasFinalAmount
                                ? formatCurrencyNumber(finalTotalAmount as number, rfqCurrencyCode)
                                : (hasInitialAmount ? QM.naValue : missingToken)}
                            </td>
                          </React.Fragment>
                        );
                      })}
                    </tr>
                  );
                })}

                {/* 1. Basic Amount */}
                <tr className="bg-slate-100/80 dark:bg-gray-800/40">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowBasicAmount}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => {
                    const summary = quoteSummaries[qIdx];
                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums font-semibold text-slate-800 dark:text-gray-200"
                      >
                        {summary.basicAmount !== null ? formatCurrency(summary.basicAmount, rfqCurrencyCode) : EMPTY_CELL}
                      </td>
                    );
                  })}
                </tr>

                {/* 2. Discount Amount */}
                <tr className="bg-slate-50/70 dark:bg-gray-900/50">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowDiscountAmount}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => {
                    const summary = quoteSummaries[qIdx];
                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums text-slate-800 dark:text-gray-200"
                      >
                        {summary.discountAmount !== null && summary.discountAmount > 0
                          ? formatCurrency(summary.discountAmount, rfqCurrencyCode)
                          : EMPTY_CELL}
                      </td>
                    );
                  })}
                </tr>

                {/* 3. GST Amount */}
                <tr className="bg-slate-50/70 dark:bg-gray-900/50">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowGstAmount}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => {
                    const summary = quoteSummaries[qIdx];
                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums text-slate-800 dark:text-gray-200"
                      >
                        {summary.gstAmount !== null ? formatCurrency(summary.gstAmount, rfqCurrencyCode) : EMPTY_CELL}
                      </td>
                    );
                  })}
                </tr>

                {/* 4. Total Amount */}
                <tr className="bg-slate-200/70 dark:bg-gray-800/75">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-bold text-slate-900 dark:text-white">
                    {QM.rowTotalAmount}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => {
                    const summary = quoteSummaries[qIdx];
                    const rankInfo = vendorRankMap.get(quote.vendorId || `idx-${qIdx}`);
                    const isPartialCol = Boolean(rankInfo?.isPartialQuote);
                    const isGstPendingCol = !isPartialCol && Boolean(rankInfo?.hasMissingGst);
                    const isL1Col = !isPartialCol && !isGstPendingCol && (rankInfo ? rankInfo.rank === 1 : Boolean(quote.isBestPrice));
                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className={`border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums font-extrabold ${
                          isPartialCol
                            ? 'bg-amber-50/60 dark:bg-amber-950/25 text-amber-900 dark:text-amber-200'
                            : isL1Col
                            ? 'bg-emerald-50/70 dark:bg-emerald-950/30 text-emerald-900 dark:text-emerald-200'
                            : 'text-slate-900 dark:text-white'
                        }`}
                      >
                        <div className="flex flex-col items-end gap-0.5">
                          <span>{summary.totalAmount !== null ? formatCurrency(summary.totalAmount, rfqCurrencyCode) : EMPTY_CELL}</span>
                          {isPartialCol && rankInfo && (
                            <span className="text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                              Partial Total ({rankInfo.quotedLineItemCount}/{rankInfo.totalLineItemCount} items)
                            </span>
                          )}
                          {rankInfo?.hasMissingGst && (
                            <span className="text-[10px] font-semibold text-amber-700 dark:text-amber-300">
                              Excl. GST (NM)
                            </span>
                          )}
                        </div>
                      </td>
                    );
                  })}
                </tr>

                {/* 5 & 6. Summary Warranty and Lead Time (compact view only; item-wise columns move to table body when toggled ON) */}
                {!showItemWiseWarrantyLeadTime && (
                  <>
                    <tr className="bg-white dark:bg-gray-900/80">
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                        {QM.rowWarranty}
                      </td>
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      {quotes.map((quote, qIdx) => (
                        <td
                          key={quote.vendorId || qIdx}
                          colSpan={vendorColSpan}
                          className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right text-slate-800 dark:text-gray-200"
                        >
                          {resolveQuoteWarrantyLabel(quote)}
                        </td>
                      ))}
                    </tr>
                    <tr className="bg-slate-50/70 dark:bg-gray-900/50">
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                        {QM.rowLeadTime}
                      </td>
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                      {quotes.map((quote, qIdx) => (
                        <td
                          key={quote.vendorId || qIdx}
                          colSpan={vendorColSpan}
                          className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums text-slate-800 dark:text-gray-200"
                        >
                          {resolveQuoteLeadTimeLabel(quote)}
                        </td>
                      ))}
                    </tr>
                  </>
                )}

                {/* Payment Terms */}
                <tr className="bg-white dark:bg-gray-900/80">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowPaymentTerms}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => (
                    <td
                      key={quote.vendorId || qIdx}
                      colSpan={vendorColSpan}
                      className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right whitespace-nowrap text-slate-800 dark:text-gray-200"
                    >
                      <div
                        className="max-w-[220px] ml-auto truncate whitespace-nowrap"
                        title={quote.paymentTerms || undefined}
                      >
                        {quote.paymentTerms || EMPTY_CELL}
                      </div>
                    </td>
                  ))}
                </tr>

                {/* Submitted */}
                <tr className="bg-slate-100/80 dark:bg-gray-800/40">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowSubmitted}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => (
                    <td
                      key={quote.vendorId || qIdx}
                      colSpan={vendorColSpan}
                      className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-right mono tabular-nums text-slate-800 dark:text-gray-200"
                    >
                      {formatIndianSlashDate(quote.submittedAt) || EMPTY_CELL}
                    </td>
                  ))}
                </tr>

                {/* Remarks */}
                <tr className="bg-white dark:bg-gray-900/80">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2 font-semibold text-slate-800 dark:text-gray-200 align-top">
                    {QM.rowRemarks}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2" />
                  {quotes.map((quote, qIdx) => {
                    const attachments = quote.attachments || [];
                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2 text-left text-slate-700 dark:text-gray-300 align-top leading-relaxed max-w-[260px]"
                      >
                        <div
                          className="truncate whitespace-nowrap"
                          title={quote.remarks || undefined}
                        >
                          {quote.remarks || EMPTY_CELL}
                        </div>
                        {attachments.length > 0 && (
                          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                            <span className="text-[10px] font-semibold text-slate-500 dark:text-gray-400">
                              {QM.attachedDocsLabel}
                            </span>
                            {attachments.map((attachment) => (
                              <QuoteAttachmentLink key={attachment.id} rfqId={currentRFQ.id} attachment={attachment} />
                            ))}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>

                {/* 9. Selection Action */}
                <tr className="bg-slate-100/80 dark:bg-gray-800/40">
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2.5" />
                  <td className="border border-slate-300 dark:border-gray-700 px-3 py-2.5 font-semibold text-slate-800 dark:text-gray-200">
                    {QM.rowSelectionAction}
                  </td>
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2.5" />
                  <td className="border border-slate-300 dark:border-gray-700 px-2.5 py-2.5" />
                  {quotes.map((quote, qIdx) => {
                    const awarded = isQuoteAwarded(quote, currentRFQ);
                    const rankInfo = vendorRankMap.get(quote.vendorId || `idx-${qIdx}`);
                    const isL1Col = rankInfo ? rankInfo.rank === 1 : Boolean(quote.isBestPrice);
                    const vendorFirstName = (quote.vendorName || QM.defaultVendorName).trim().split(/\s+/)[0];

                    return (
                      <td
                        key={quote.vendorId || qIdx}
                        colSpan={vendorColSpan}
                        className="border border-slate-300 dark:border-gray-700 px-3 py-2.5 text-center"
                      >
                        {isPOFinalised ? (
                          awarded ? (
                            <button
                              type="button"
                              onClick={() => handleSelectVendorClick(quote)}
                              className="btn btn-emerald btn-sm w-full font-bold shadow-xs inline-flex items-center justify-center gap-1.5"
                              title={QM.viewFinalisedPoTitle}
                            >
                              <ShieldCheck size={14} /> {QM.viewFinalisedPoButton}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled
                              className="btn btn-secondary btn-sm w-full opacity-60 cursor-not-allowed text-xs font-semibold"
                            >
                              {QM.bidConcludedButton}
                            </button>
                          )
                        ) : (
                          <button
                            type="button"
                            onClick={() => handleSelectVendorClick(quote)}
                            className={
                              isL1Col
                                ? 'btn btn-emerald btn-sm w-full text-xs font-semibold shadow-xs inline-flex items-center justify-center'
                                : 'w-full px-3.5 py-1.5 rounded-md border border-slate-300 dark:border-gray-600 bg-white dark:bg-gray-800 hover:bg-slate-50 dark:hover:bg-gray-700 text-slate-800 dark:text-gray-100 text-xs font-semibold shadow-2xs transition-colors cursor-pointer'
                            }
                          >
                            {formatString(QM.selectVendorButton, { vendor: vendorFirstName })}
                          </button>
                        )}
                      </td>
                    );
                  })}
                </tr>
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Full Specification & Line Item Hover Tooltip Popover */}
      {specTooltip && (
        <div
          role="tooltip"
          data-testid="spec-hover-tooltip"
          style={{ top: specTooltip.y + 14, left: specTooltip.x + 14 }}
          className="fixed z-50 max-w-md rounded-lg border border-slate-700 bg-slate-900 px-3.5 py-2.5 text-xs text-slate-100 shadow-xl pointer-events-none"
        >
          <div className="font-bold text-white break-words">{specTooltip.title}</div>
          {specTooltip.spec && (
            <>
              <div className="text-[11px] font-semibold text-slate-300 mt-1 mb-0.5">{QM.fullSpecificationLabel}</div>
              <div className="whitespace-pre-wrap break-words leading-relaxed text-slate-100">
                {specTooltip.spec}
              </div>
            </>
          )}
        </div>
      )}

      {/* Partial Award Confirmation Warning Modal (5A) */}
      {pendingPartialAward && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-sm">
          <div
            role="alertdialog"
            aria-modal="true"
            className="bg-white dark:bg-gray-900 border-2 border-amber-400 dark:border-amber-700 rounded-2xl p-6 max-w-md w-full shadow-2xl space-y-4"
          >
            <div className="flex items-start gap-3">
              <div className="p-2 rounded-xl bg-amber-100 dark:bg-amber-950 text-amber-700 dark:text-amber-300 shrink-0">
                <AlertCircle size={20} />
              </div>
              <div className="space-y-1">
                <h3 className="text-sm font-extrabold text-slate-900 dark:text-white">
                  Partial Quote Award Warning
                </h3>
                <p className="text-xs text-slate-700 dark:text-gray-300 leading-relaxed">
                  This vendor did not submit all line items ({pendingPartialAward.quotedCount}/{pendingPartialAward.totalCount} quoted). Are you sure you want to proceed with a partial award?
                </p>
              </div>
            </div>
            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100 dark:border-gray-800">
              <button
                type="button"
                onClick={() => setPendingPartialAward(null)}
                className="btn btn-secondary btn-sm text-xs font-semibold"
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const chosen = pendingPartialAward.quote;
                  setPendingPartialAward(null);
                  proceedToSelectVendor(chosen);
                }}
                className="btn btn-primary bg-amber-600 hover:bg-amber-700 text-white btn-sm text-xs font-bold"
              >
                Proceed with Partial Award
              </button>
            </div>
          </div>
        </div>
      )}

      {/* PO Generator Modal */}
      {selectedVendorForPO && (
        <PurchaseOrderModal
          isOpen={poModalOpen}
          onClose={() => setPoModalOpen(false)}
          rfqNumber={currentRFQ.rfqNumber}
          vendorId={selectedVendorForPO.vendorId || (selectedVendorForPO as { id?: string }).id || ''}
          vendorName={selectedVendorForPO.vendorName}
          totalAmount={selectedVendorForPO.totalPrice}
          unitPrice={selectedVendorForPO.unitPrice}
          leadTime={selectedVendorForPO.leadTimeDays}
          deliveryDate={currentRFQ.targetDeliveryDate}
          rfq={currentRFQ}
          quote={selectedVendorForPO}
          buyerAccount={activeBuyerAccount}
          vendorRecord={buyerVendors?.find(
            (v) => v.id === selectedVendorForPO.vendorId || v.name === selectedVendorForPO.vendorName
          )}
          onFinalized={handlePOFinalized}
          lineItems={lineItems.map((ent) => {
            const matchedLi = (selectedVendorForPO.lineItemQuotes || []).find(
              (li) =>
                (li.lineItemId && ent.id && li.lineItemId === ent.id) ||
                ((li.itemName || '').trim() !== '' && (li.itemName || '').trim().toLowerCase() === (ent.itemName || '').trim().toLowerCase())
            );
            const hasLineQuotes = Array.isArray(selectedVendorForPO.lineItemQuotes) && selectedVendorForPO.lineItemQuotes.length > 0;
            const isUnquotedRow = matchedLi ? matchedLi.isQuoted === false : hasLineQuotes;
            return {
              id: ent.id,
              description: ent.itemName || QM.defaultItemName,
              technicalSpecs: ent.technicalSpecs,
              quantity: ent.quantity,
              unit: ent.unit || BID_COMPARISON_DEFAULT_UOM,
              unitPrice: isUnquotedRow ? undefined : (matchedLi?.unitPrice ?? selectedVendorForPO.unitPrice),
              totalPrice: isUnquotedRow ? undefined : (matchedLi?.totalPrice ?? (selectedVendorForPO.unitPrice * (ent.quantity || 1))),
              discountPercent: isUnquotedRow ? undefined : (matchedLi?.discountPercent ?? selectedVendorForPO.discountPercent),
              discountAmount: matchedLi?.discountAmount ?? undefined,
              taxableAmount: matchedLi?.taxableAmount ?? undefined,
              taxRate: isUnquotedRow
                ? undefined
                : (matchedLi?.taxRate ??
                  matchedLi?.gstPercent ??
                  selectedVendorForPO.taxRate ??
                  selectedVendorForPO.gstPercent),
              taxAmount: matchedLi?.taxAmount ?? matchedLi?.gstAmount ?? undefined,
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
