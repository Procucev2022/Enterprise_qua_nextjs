'use client';

import React, { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useApp } from '@/lib/store';
import { SubscriptionPaymentModal } from '@/app/components/Modals';
import { fetchSubscriptionPricing, type SubscriptionPricingResponse } from '@/lib/subscriptionPaymentClient';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  getPaidVendorPlanPrice,
  getPaidVendorUpgradePrice,
  getPaidVendorPlanRfqQuota,
  getVendorCatalogueLimit,
  getVendorTwelveMonthSavingPercent,
  paidPlanDisplayName,
  rfqQuotaFeatureCopy,
  catalogueFeatureCopy,
  type PaidVendorPlanId,
} from './vendorPlanPricing';
import { ShieldCheck, Check, Zap, Download, Shield, Crown, Gem, Calendar } from 'lucide-react';
import { LoadingState, LoadingValue } from '@/app/components/LoadingIndicators';
import { LOADING_INDICATOR_SIZES } from '@/lib/constants';

export default function VendorSubscriptionCenter() {
  const {
    vendorSubscription,
    updateVendorSubscription,
    vendorFreeCreditsAllocated,
    vendorFreeCreditsUsed,
    vendorFreeCreditsRemaining,
    showToast,
    addAuditLog,
    vendorCatalogue,
    currentUserSession,
    refreshFromDB,
    createVendorPaymentLink,
    checkVendorPaymentLinkStatus,
    buyerVendors,
    isLoadingDB,
    isLoadingVendorCredits,
  } = useApp();
  // The plan comes from the bootstrap, which also re-fetches, so it is still loading only while it is not known.
  const isPlanLoading = Boolean(isLoadingDB) && vendorSubscription === null;
  // First load of the credit balance. Once it has ended, a balance that is still null could not be loaded.
  const isCreditsLoading = Boolean(isLoadingVendorCredits);

  // Zoho redirects the vendor back here to the same URL whether they actually
  // paid or cancelled on its hosted checkout page, so the outcome can't be
  // read off the URL itself — instead it carries the app's own payment-link
  // id (`linkId`), and the real outcome is looked up server-side via
  // checkVendorPaymentLinkStatus. Activation itself already happened
  // server-side (the webhook, or the reconciliation poller if that's
  // delayed) — this just reflects that real state and re-syncs the vendor's
  // subscriptionPlan. Mirrors subscription-center.tsx's identical handling.
  const handledPaymentReturnRef = useRef(false);
  useEffect(() => {
    if (handledPaymentReturnRef.current) return;
    const params = new URLSearchParams(window.location.search);
    const linkId = params.get('linkId');
    if (!linkId) return;
    // Reads the session directly off authClient (same as checkVendorPaymentLinkStatus
    // itself) rather than the store's currentUserSession React state, which is only
    // populated from a valid stored token — the two can otherwise disagree transiently.
    const sessionEmail = authClient.getSessionUser()?.email?.toLowerCase();
    const myVendorReady = buyerVendors.some((v) => v.email?.toLowerCase() === sessionEmail);
    if (!myVendorReady) return; // wait for the vendor directory to load, retry once it does

    handledPaymentReturnRef.current = true;

    void (async () => {
      const status = await checkVendorPaymentLinkStatus(linkId);
      if (status === 'PAID') {
        showToast('Payment Received', 'Your subscription has been activated.', 'success');
        void refreshFromDB();
      } else if (status === 'CANCELED') {
        showToast('Payment Cancelled', 'No changes were made to your subscription.', 'info');
      } else if (status === 'EXPIRED') {
        showToast('Payment Link Expired', 'That payment link expired before it was completed. Please try again.', 'warning');
      } else {
        showToast(
          'Payment Processing',
          'We are still confirming your payment — this can take a few moments to reflect here.',
          'info'
        );
        void refreshFromDB();
      }

      // Drop the query param so a refresh doesn't re-show the toast.
      params.delete('linkId');
      const next = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
      window.history.replaceState(null, '', next);
    })();
  }, [buyerVendors, currentUserSession?.email, checkVendorPaymentLinkStatus, refreshFromDB, showToast]);

  const [pendingPayment, setPendingPayment] = useState<{
    planId: 'connect' | 'select';
    planName: string;
    price: string;
    billingDurationLabel?: string;
    breakdown?: {
      basePrice: string;
      gstAmount: string;
      gstPercent?: number;
      originalBasePrice?: string;
      originalGstAmount?: string;
      originalTotalWithGst?: string;
      discountAmount?: string;
      discountTotalAmount?: string;
      discountLabel?: string;
      availableCredits?: number | null;
      isUpgradeDiscount?: boolean;
    };
  } | null>(null);
  const [billingDuration, setBillingDuration] = useState<'6_months' | '12_months'>('12_months');
  const [isUpdatingPlan, setIsUpdatingPlan] = useState(false);

  // Plan prices and plan limits come only from the pricing API. Until it answers, prices show
  // a dash and the paid plan buttons stay disabled, so no price is shown or charged blind.
  // A failed request shows an error with a retry action.
  const [pricing, setPricing] = useState<SubscriptionPricingResponse | null>(null);
  const [pricingFailed, setPricingFailed] = useState(false);
  const [pricingAttempt, setPricingAttempt] = useState(0);
  useEffect(() => {
    let isMounted = true;
    setPricingFailed(false);
    void fetchSubscriptionPricing().then((config) => {
      if (!isMounted) return;
      if (config) setPricing(config);
      else setPricingFailed(true);
    });
    return () => {
      isMounted = false;
    };
  }, [pricingAttempt]);
  const retryPricing = () => setPricingAttempt((attempt) => attempt + 1);
  // The pricing request is in flight (including a retry). A failed request keeps the dash.
  const isPricingLoading = pricing === null && !pricingFailed;

  const connectPrice = getPaidVendorPlanPrice(pricing, 'connect', billingDuration);
  const selectPrice = getPaidVendorPlanPrice(pricing, 'select', billingDuration);
  const paidPlanPrice = (plan: PaidVendorPlanId) => (plan === 'connect' ? connectPrice : selectPrice);
  const upgradePlanPrice = (plan: PaidVendorPlanId) =>
    getPaidVendorUpgradePrice(pricing, vendorSubscription, plan, billingDuration);
  const connectRfqQuota = getPaidVendorPlanRfqQuota(pricing, 'connect');
  const selectRfqQuota = getPaidVendorPlanRfqQuota(pricing, 'select');
  const catalogueLimit = getVendorCatalogueLimit(pricing);

  const planLabel = (plan: 'premium' | 'connect' | 'select') =>
    plan === 'premium'
      ? 'Premium Model (Client Uploaded Vendor)'
      : paidPlanDisplayName(plan, plan === 'connect' ? connectRfqQuota : selectRfqQuota);

  const handleSubscribe = async (plan: 'premium' | 'connect' | 'select') => {
    if (isUpdatingPlan) return;
    setIsUpdatingPlan(true);
    const saved = await updateVendorSubscription(plan);
    setIsUpdatingPlan(false);
    if (!saved) return;

    const planName = planLabel(plan);
    showToast(
      'Vendor Subscription Updated!',
      `Successfully switched to ${planName}.`,
      'success'
    );
    addAuditLog(`${currentUserSession?.orgName || 'Vendor'} updated vendor subscription to ${planName}`);
  };

  // Premium is granted on buyer roster upload, so it switches directly. Connect and
  // Select are paid: they open a real Zoho payment link, and the plan changes only
  // after the payment is confirmed.
  const handlePlanButtonClick = (plan: 'premium' | 'connect' | 'select') => {
    if (plan === 'premium') {
      void handleSubscribe(plan);
      return;
    }
    const price = upgradePlanPrice(plan);
    if (!price) {
      showToast(UI_STRINGS.vendorWorkspace.pricingUnavailableTitle, UI_STRINGS.vendorWorkspace.pricingUnavailableMessage, 'warning');
      return;
    }
    setPendingPayment({
      planId: plan,
      planName: planLabel(plan),
      price: price.totalWithGst,
      billingDurationLabel: billingDuration === '12_months' ? '12 Months (Recommended)' : '6 Months',
      breakdown: {
        basePrice: price.basePrice,
        gstAmount: price.gstAmount,
        gstPercent: price.gstPercent,
        availableCredits: vendorFreeCreditsRemaining,
        ...(price.isUpgradeDifference
          ? {
              isUpgradeDiscount: true,
              originalBasePrice: price.originalBasePrice,
              originalGstAmount: price.originalGstAmount,
              originalTotalWithGst: price.originalTotalWithGst,
              discountAmount: price.discountBaseAmount,
              discountTotalAmount: price.discountTotalAmount,
              discountLabel: price.discountLabel,
            }
          : {}),
      },
    });
  };

  // Download figures are the vendor's own balance from the backend credits endpoint.
  // A figure that has not loaded is shown as "Not available", never as a number.
  const notAvailable = UI_STRINGS.vendorWorkspace.notAvailable;
  const downloadsUsedText =
    vendorFreeCreditsUsed !== null && vendorFreeCreditsAllocated !== null
      ? formatString(UI_STRINGS.vendorWorkspace.downloadsUsedOfAllocated, {
          used: vendorFreeCreditsUsed,
          allocated: vendorFreeCreditsAllocated,
        })
      : notAvailable;
  const remainingDownloadsText =
    vendorFreeCreditsRemaining !== null
      ? formatString(UI_STRINGS.vendorWorkspace.downloadsRemaining, { count: vendorFreeCreditsRemaining })
      : notAvailable;
  const downloadMeterPercent =
    vendorFreeCreditsUsed !== null && vendorFreeCreditsAllocated !== null && vendorFreeCreditsAllocated > 0
      ? Math.min(100, (vendorFreeCreditsUsed / vendorFreeCreditsAllocated) * 100)
      : 0;
  const downloadQuotaExhausted =
    vendorFreeCreditsUsed !== null &&
    vendorFreeCreditsAllocated !== null &&
    vendorFreeCreditsAllocated > 0 &&
    vendorFreeCreditsUsed >= vendorFreeCreditsAllocated;
  const meterLabel =
    vendorSubscription === 'connect' || vendorSubscription === 'select'
      ? UI_STRINGS.vendorWorkspace.downloadsLabelThreeMonth
      : UI_STRINGS.vendorWorkspace.downloadsLabel;

  const plans = [
    {
      id: 'premium' as const,
      name: 'Premium Model',
      subtext: 'Client Uploaded Vendor',
      price: 'Free',
      billing: 'included with Buyer Roster upload',
      description: 'Automatically granted to vendors uploaded by buyers. Access all direct RFQ invitations issued by your clients.',
      badge: 'Client Uploaded',
      isRecommended: false,
      savingPercent: null as number | null,
      cardStyle: {
        border: 'border-slate-300 dark:border-slate-700/80 hover:border-slate-400 shadow-md shadow-slate-500/5 hover:shadow-slate-500/15 ring-1 ring-slate-200/60 dark:ring-slate-800',
        gradient: 'bg-gradient-to-b from-slate-100/90 via-white to-slate-50/60 dark:from-slate-900/90 dark:via-gray-900 dark:to-gray-900',
        topStrip: 'bg-gradient-to-r from-slate-400 via-slate-200 to-slate-500 dark:from-slate-600 dark:via-slate-300 dark:to-slate-600',
        badge: 'bg-gradient-to-r from-slate-600 via-slate-500 to-slate-700 text-white',
        priceBox: 'bg-gradient-to-br from-slate-100/90 via-slate-50 to-slate-200/60 dark:from-slate-800/60 dark:via-slate-900/70 dark:to-slate-800/40 border-slate-300/80 dark:border-slate-700',
        priceText: 'text-slate-900 dark:text-slate-100',
        icon: 'Shield' as const,
        iconBg: 'bg-gradient-to-br from-slate-200 via-slate-100 to-slate-300 dark:from-slate-700 dark:to-slate-800 border-slate-300/80 dark:border-slate-600 text-slate-700 dark:text-slate-200',
        checkColor: 'text-slate-600 dark:text-slate-400',
        button: 'bg-gradient-to-r from-slate-800 via-slate-700 to-slate-900 hover:from-slate-900 hover:to-black text-white shadow-md shadow-slate-900/20 dark:from-slate-200 dark:via-slate-100 dark:to-slate-300 dark:text-slate-950 dark:hover:from-white dark:hover:to-slate-200',
      },
      features: [
        'See all RFQs from buyers who uploaded your vendor profile',
        'Unlimited technical BOQ downloads for direct invitation RFQs',
        'Email-based quotation tracking and status updates',
        'Direct communication channel with inviting enterprise buyers',
        'Verified supplier badge & compliance tracking',
      ],
      limitations: [
        'Marketplace RFQs outside client roster require Connect or Select model upgrade',
      ],
    },
    {
      id: 'connect' as const,
      name: 'Connect Model',
      subtext: 'Marketplace Expansion',
      // The price shown is the base price from the pricing API. The payment modal
      // charges the GST-inclusive total from the same response.
      price: connectPrice?.basePrice ?? '—',
      billing: 'per 50 credits',
      description: 'Expand your market reach. Access & download open RFQs across the entire Procucev Network Marketplace.',
      badge: 'Popular for Growth',
      isRecommended: true,
      savingPercent: getVendorTwelveMonthSavingPercent(pricing, 'connect'),
      cardStyle: {
        border: 'border-amber-400 dark:border-amber-500 shadow-xl shadow-amber-500/20 ring-2 ring-amber-400/50 hover:border-amber-300 hover:shadow-amber-500/30',
        gradient: 'bg-gradient-to-b from-amber-500/[0.08] via-yellow-500/[0.03] to-white dark:from-amber-950/40 dark:via-yellow-950/20 dark:to-gray-900',
        topStrip: 'bg-gradient-to-r from-amber-500 via-yellow-300 to-amber-600',
        badge: 'bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-600 text-slate-950 font-black tracking-wide',
        priceBox: 'bg-gradient-to-br from-amber-100/90 via-yellow-50 to-amber-100/60 dark:from-amber-950/60 dark:via-yellow-950/40 dark:to-amber-950/30 border-amber-300 dark:border-amber-700/80',
        priceText: 'text-amber-950 dark:text-yellow-100',
        icon: 'Crown' as const,
        iconBg: 'bg-gradient-to-br from-amber-200 via-yellow-300 to-amber-400 dark:from-amber-600 dark:to-yellow-700 border-amber-300 dark:border-amber-500 text-amber-950 dark:text-yellow-100',
        checkColor: 'text-amber-600 dark:text-amber-400',
        button: 'bg-gradient-to-r from-amber-400 via-yellow-400 to-amber-500 hover:from-amber-300 hover:via-yellow-300 hover:to-amber-400 text-slate-950 font-black shadow-lg shadow-amber-500/30',
      },
      features: [
        'All Premium Client-Uploaded features included',
        rfqQuotaFeatureCopy(connectRfqQuota),
        'Access to full Open Network Marketplace RFQs',
        'Instant email dispatch of technical BOQ spreadsheets & specifications',
        'Automated category & location proximity matching alerts',
        'Quarterly download quota tracking and log',
      ],
      limitations: [
        'Catalogue creation restricted (upgrade to Select Model to publish products)',
      ],
    },
    {
      id: 'select' as const,
      name: 'Select Model',
      subtext: 'Item Catalogue & High Volume',
      price: selectPrice?.basePrice ?? '—',
      billing: 'per 100 credits',
      description: 'Complete tier for high-volume suppliers. Build your Item Catalogue and capture maximum marketplace demand.',
      badge: 'Full Suite',
      isRecommended: false,
      savingPercent: getVendorTwelveMonthSavingPercent(pricing, 'select'),
      cardStyle: {
        border: 'border-cyan-400 dark:border-cyan-500 shadow-xl shadow-cyan-500/15 ring-2 ring-cyan-400/40 hover:border-cyan-300 hover:shadow-cyan-500/25',
        gradient: 'bg-gradient-to-b from-cyan-500/[0.09] via-sky-500/[0.03] to-white dark:from-cyan-950/45 dark:via-sky-950/25 dark:to-gray-900',
        topStrip: 'bg-gradient-to-r from-cyan-400 via-sky-200 to-blue-600',
        badge: 'bg-gradient-to-r from-cyan-500 via-sky-500 to-blue-600 text-white font-black tracking-wide',
        priceBox: 'bg-gradient-to-br from-cyan-100/80 via-sky-50 to-blue-100/50 dark:from-cyan-950/60 dark:via-sky-950/40 dark:to-blue-950/30 border-cyan-300 dark:border-cyan-700/80',
        priceText: 'text-cyan-950 dark:text-cyan-100',
        icon: 'Gem' as const,
        iconBg: 'bg-gradient-to-br from-cyan-200 via-sky-200 to-blue-300 dark:from-cyan-700 dark:to-blue-800 border-cyan-300 dark:border-cyan-500 text-cyan-950 dark:text-white',
        checkColor: 'text-cyan-600 dark:text-cyan-400',
        button: 'bg-gradient-to-r from-cyan-500 via-sky-500 to-blue-600 hover:from-cyan-400 hover:via-sky-400 hover:to-blue-500 text-white font-black shadow-lg shadow-cyan-500/30',
      },
      features: [
        'All Premium & Connect Model features included',
        catalogueFeatureCopy(catalogueLimit),
        rfqQuotaFeatureCopy(selectRfqQuota),
        'Bidirectional Cross-Highlighting (📦 Catalogue Match & 🔔 RFQs Available)',
        'Priority category positioning in Buyer Mode 2 & Mode 3 AI matching',
        'Bulk CSV/Excel Catalogue import and export tools',
      ],
      limitations: [],
    },
  ];

  return (
    <div className="space-y-6 animate-fade-in pb-10">
      <div className="flex flex-col items-start justify-between gap-3 sm:flex-row sm:items-center">
      </div>

      {/* Active Subscription Status Banner */}
      <div className="p-4 rounded-2xl bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 shadow-sm flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div className={`p-2.5 rounded-xl shrink-0 ${
            vendorSubscription === 'select'
              ? 'bg-purple-100 dark:bg-purple-950 text-purple-600 dark:text-purple-300'
              : vendorSubscription === 'connect'
              ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-600 dark:text-indigo-300'
              : 'bg-slate-100 dark:bg-gray-800 text-slate-600 dark:text-gray-300'
          }`}>
            <ShieldCheck size={20} />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs text-slate-400 uppercase font-extrabold tracking-wider">Active Plan</span>
              <span className={`text-[10px] font-black px-2 py-0.5 rounded-full uppercase ${
                vendorSubscription === 'select'
                  ? 'bg-purple-100 dark:bg-purple-950 text-purple-700 dark:text-purple-300 border border-purple-300'
                  : vendorSubscription === 'connect'
                  ? 'bg-indigo-100 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-300'
                  : 'bg-slate-200 dark:bg-gray-800 text-slate-700 dark:text-gray-300 border border-slate-300'
              }`}>
                <LoadingValue
                  loading={isPlanLoading}
                  size={LOADING_INDICATOR_SIZES.syncing}
                  label={UI_STRINGS.loadingStates.messages.subscription}
                >
                  {vendorSubscription === 'select' ? 'Select Model' : vendorSubscription === 'connect' ? 'Connect Model' : 'Premium Model (Client Uploaded)'}
                </LoadingValue>
              </span>
            </div>
            <p className="text-xs text-slate-600 dark:text-gray-300 mt-1 font-medium">
              {vendorSubscription === 'premium' && 'You are an uploaded roster vendor. Access all RFQs directly dispatched by your enterprise buyers.'}
              {vendorSubscription === 'connect' && UI_STRINGS.vendorWorkspace.connectActiveDescription}
              {vendorSubscription === 'select' && UI_STRINGS.vendorWorkspace.selectActiveDescription}
            </p>
          </div>
        </div>

        {/* Quota Progress box */}
        {isPlanLoading ? (
          <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 min-w-[220px]">
            <LoadingState compact message={UI_STRINGS.loadingStates.messages.subscription} />
          </div>
        ) : vendorSubscription !== 'premium' ? (
          <div className="p-3 rounded-xl bg-slate-50 dark:bg-gray-950 border border-slate-200 dark:border-gray-800 min-w-[220px] space-y-1.5">
            <div className="flex justify-between items-center text-[11px] font-extrabold">
              <span className="text-slate-500 dark:text-gray-400 flex items-center gap-1">
                <Download size={12} /> {meterLabel}
              </span>
              <span className="text-indigo-650 dark:text-indigo-400 font-mono">
                <LoadingValue
                  loading={isCreditsLoading}
                  size={LOADING_INDICATOR_SIZES.syncing}
                  label={UI_STRINGS.loadingStates.messages.credits}
                >
                  {downloadsUsedText}
                </LoadingValue>
              </span>
            </div>
            <div className="w-full bg-slate-200 dark:bg-gray-800 h-2 rounded-full overflow-hidden">
              <div
                className={`h-full transition-all ${
                  downloadQuotaExhausted
                    ? 'bg-rose-500'
                    : vendorSubscription === 'select'
                    ? 'bg-purple-600'
                    : 'bg-indigo-600'
                }`}
                style={{
                  width: `${downloadMeterPercent}%`,
                }}
              />
            </div>
            <div className="flex justify-between items-center text-[10px] text-slate-400 font-medium pt-0.5">
              <Link href="/vendor/billing-history?tab=credits" className="text-indigo-650 dark:text-indigo-400 hover:underline font-bold">
                Credit History &rarr;
              </Link>
              <span>
                <LoadingValue
                  loading={isCreditsLoading}
                  size={LOADING_INDICATOR_SIZES.syncing}
                  label={UI_STRINGS.loadingStates.messages.credits}
                >
                  {remainingDownloadsText}
                </LoadingValue>
              </span>
            </div>
          </div>
        ) : (
          <div className="p-3 rounded-xl bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-900/60 min-w-[220px] text-center">
            <span className="text-xs font-bold text-emerald-800 dark:text-emerald-300 block">
              Direct Invites: Unlimited
            </span>
            <span className="text-[10px] text-emerald-600 dark:text-emerald-400 block mt-0.5">
              Buyer Roster Ingestion Active
            </span>
            <Link href="/vendor/billing-history?tab=credits" className="text-[10px] text-emerald-700 dark:text-emerald-300 hover:underline block mt-1 font-bold">
              View RFQ Credit History &rarr;
            </Link>
          </div>
        )}
      </div>

      {pricingFailed && (
        <div role="alert" className="p-3 rounded-xl border border-amber-200 bg-amber-50 text-xs font-semibold text-amber-800 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-300 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <span>{UI_STRINGS.vendorWorkspace.pricesUnavailableNotice}</span>
          <button
            type="button"
            onClick={retryPricing}
            className="btn btn-secondary btn-xs font-bold shrink-0"
          >
            {UI_STRINGS.vendorWorkspace.pricesRetryAction}
          </button>
        </div>
      )}

      {/* Billing Duration Selector (6 Months vs 12 Months) */}
      <div className="glass-panel p-4 rounded-xl border border-slate-200 dark:border-gray-800 bg-white dark:bg-gray-900/80 shadow-sm flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <div className="flex items-center gap-2">
            <Calendar size={16} className="text-indigo-600 dark:text-indigo-400" />
            <h2 className="text-sm sm:text-base font-black text-slate-900 dark:text-white tracking-tight">
              Select Billing Duration
            </h2>
          </div>
          <p className="text-[11px] text-slate-500 dark:text-gray-400 mt-0.5">
            Choose between 6 Months or 12 Months. Plan pricing updates dynamically.
          </p>
        </div>

        <div
          role="group"
          aria-label="Billing duration selector"
          className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-gray-800/90 border border-slate-200/80 dark:border-gray-700/80 shadow-inner self-start sm:self-auto"
        >
          <button
            type="button"
            onClick={() => setBillingDuration('6_months')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all cursor-pointer ${
              billingDuration === '6_months'
                ? 'bg-white dark:bg-gray-900 text-slate-900 dark:text-white shadow-sm'
                : 'text-slate-500 hover:text-slate-900 dark:text-gray-400 dark:hover:text-white'
            }`}
          >
            6 Months
          </button>
          <button
            type="button"
            onClick={() => setBillingDuration('12_months')}
            className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 cursor-pointer ${
              billingDuration === '12_months'
                ? 'bg-white dark:bg-gray-900 text-indigo-600 dark:text-indigo-400 shadow-sm'
                : 'text-slate-500 hover:text-slate-900 dark:text-gray-400 dark:hover:text-white'
            }`}
          >
            <span>12 Months</span>
            <span className="px-1.5 py-0.2 rounded-full text-[9px] font-extrabold bg-indigo-50 dark:bg-indigo-950 text-indigo-700 dark:text-indigo-300 border border-indigo-200/70 dark:border-indigo-800/70">
              Recommended
            </span>
          </button>
        </div>
      </div>

      {/* Plan Grid Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        {plans.map((p) => {
          const isActive = vendorSubscription === p.id;
          const isRec = p.isRecommended;

          return (
            <div
              key={p.id}
              className={`rounded-2xl border flex flex-col justify-between overflow-hidden transition-all relative ${p.cardStyle.gradient} ${
                isActive
                  ? 'border-emerald-500 ring-2 ring-emerald-500/30 scale-[1.01] shadow-lg shadow-emerald-500/10'
                  : p.cardStyle.border
              }`}
            >
              {/* Top Accent Strip */}
              <div className={`h-1.5 w-full ${p.cardStyle.topStrip}`} />

              {/* Highlight Badges */}
              {isActive ? (
                <div className="absolute top-0 right-0 bg-emerald-600 text-white font-mono text-[9px] font-bold px-3 py-1 rounded-bl-xl uppercase tracking-widest shadow-sm">
                  Active
                </div>
              ) : isRec ? (
                <div className={`absolute top-0 right-0 ${p.cardStyle.badge} text-[9px] font-black px-3 py-1 rounded-bl-xl uppercase tracking-wider shadow-sm`}>
                  Recommended Tier
                </div>
              ) : null}

              {/* Card Body */}
              <div className="p-4 sm:p-5 space-y-4">
                <div className="space-y-1">
                  <div className="flex items-center gap-3">
                    <div className={`w-11 h-11 rounded-xl flex items-center justify-center border shadow-sm shrink-0 ${p.cardStyle.iconBg}`}>
                      {p.cardStyle.icon === 'Shield' && <Shield size={22} />}
                      {p.cardStyle.icon === 'Crown' && <Crown size={22} />}
                      {p.cardStyle.icon === 'Gem' && <Gem size={22} />}
                    </div>
                    <div>
                      <h3 className="text-xl font-black text-slate-900 dark:text-white tracking-tight leading-tight">
                        {p.name}
                      </h3>
                      <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400">
                        {p.subtext}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Price Display */}
                <div className={`p-3.5 rounded-xl border space-y-1 shadow-xs ${p.cardStyle.priceBox}`}>
                  <div className="flex items-baseline justify-between gap-2 flex-wrap">
                    <div className="flex items-baseline gap-1.5 flex-wrap">
                      <span className={`text-2xl sm:text-3xl font-black ${p.cardStyle.priceText}`}>
                        <LoadingValue loading={p.id !== 'premium' && isPricingLoading} size={LOADING_INDICATOR_SIZES.block}>
                          {p.price}
                        </LoadingValue>
                      </span>
                      <span className="text-xs font-bold text-slate-500 dark:text-gray-400">{p.billing}</span>
                    </div>
                    {p.id !== 'premium' && (
                      <span className="text-[10px] font-semibold text-slate-500 dark:text-gray-400 shrink-0">
                        +{' '}
                        <LoadingValue loading={isPricingLoading} size={LOADING_INDICATOR_SIZES.syncing}>
                          {paidPlanPrice(p.id)?.gstLabel ?? 'GST'}
                        </LoadingValue>{' '}
                        GST
                      </span>
                    )}
                  </div>
                  {billingDuration === '12_months' && p.savingPercent !== null && (
                    <span className="block text-[10px] font-bold text-emerald-700 dark:text-emerald-400">
                      Save {p.savingPercent}% per month vs 6 months
                    </span>
                  )}
                </div>

                <p className="text-xs text-slate-600 dark:text-gray-400 leading-relaxed min-h-[48px]">
                  {p.description}
                </p>

                <hr className="border-slate-100 dark:border-gray-800/80" />

                {/* Features List */}
                <div className="space-y-2">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-450 dark:text-gray-500 block">
                    Core Benefits & Features:
                  </span>
                  <ul className="space-y-2">
                    {p.features.map((feat, idx) => (
                      <li key={idx} className="flex items-start gap-2 text-xs text-slate-700 dark:text-gray-300">
                        <Check size={13} className={`${p.cardStyle.checkColor} shrink-0 mt-0.5`} />
                        <span className="leading-tight">{feat}</span>
                      </li>
                    ))}
                  </ul>

                  {p.limitations.length > 0 && (
                    <div className="pt-2">
                      <span className="text-[10px] font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400 block">
                        Tier Note:
                      </span>
                      <ul className="mt-1 space-y-1">
                        {p.limitations.map((lim, idx) => (
                          <li key={idx} className="text-[11px] text-slate-500 dark:text-gray-400 flex items-start gap-1.5">
                            <span className="text-amber-500">•</span>
                            <span>{lim}</span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              </div>

              {/* Card Footer Button */}
              <div className="p-4 bg-slate-50/80 dark:bg-gray-950/40 border-t border-slate-150 dark:border-gray-800/60 mt-auto">
                <button
                  type="button"
                  onClick={() => handlePlanButtonClick(p.id)}
                  disabled={isActive || isUpdatingPlan || (p.id !== 'premium' && !paidPlanPrice(p.id))}
                  className={`btn w-full text-xs font-bold py-2.5 flex items-center justify-center gap-1.5 rounded-xl transition-all ${
                    isActive
                      ? 'btn-secondary border-emerald-300 dark:border-emerald-800 bg-emerald-50/50 dark:bg-emerald-950/20 text-emerald-700 dark:text-emerald-300 cursor-default opacity-85'
                      : `${p.cardStyle.button} shadow-md`
                  }`}
                >
                  {isActive ? <ShieldCheck size={14} /> : <Zap size={14} />}
                  {isActive ? 'Active Plan' : `Switch to ${p.name}`}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      <SubscriptionPaymentModal
        isOpen={!!pendingPayment}
        onClose={() => setPendingPayment(null)}
        planId={pendingPayment?.planId || 'connect'}
        planName={pendingPayment?.planName || ''}
        price={pendingPayment?.price || ''}
        billingDurationLabel={
          pendingPayment?.billingDurationLabel ||
          (billingDuration === '12_months' ? '12 Months (Recommended)' : '6 Months')
        }
        breakdown={pendingPayment?.breakdown}
        createPaymentLink={(planId) =>
          createVendorPaymentLink(planId, billingDuration === '6_months' ? '6_months' : undefined)
        }
      />
    </div>
  );
}
