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
  paidPlanDisplayName,
  rfqQuotaFeatureCopy,
  catalogueFeatureCopy,
  type PaidVendorPlanId,
} from './vendorPlanPricing';
import { ShieldCheck, Check, Zap, Layers, Download, Calendar } from 'lucide-react';
import PageHeader from '@/app/components/PageHeader';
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

  const connectPrice = getPaidVendorPlanPrice(pricing, 'connect');
  const selectPrice = getPaidVendorPlanPrice(pricing, 'select');
  const paidPlanPrice = (plan: PaidVendorPlanId) => (plan === 'connect' ? connectPrice : selectPrice);
  const upgradePlanPrice = (plan: PaidVendorPlanId) => getPaidVendorUpgradePrice(pricing, vendorSubscription, plan);
  const connectRfqQuota = getPaidVendorPlanRfqQuota(pricing, 'connect');
  const selectRfqQuota = getPaidVendorPlanRfqQuota(pricing, 'select');
  const catalogueLimit = getVendorCatalogueLimit(pricing);

  const planLabel = (plan: 'premium' | 'connect' | 'select') =>
    plan === 'premium'
      ? 'Free Model (Client Uploaded Vendor)'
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
      billingDurationLabel: '12 Months (Recommended)',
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

  // Auto-open the Secure Payment modal for Select Model when redirected from Item Catalogue (?upgrade=select)
  const handledAutoUpgradeRef = useRef(false);
  useEffect(() => {
    if (handledAutoUpgradeRef.current || typeof window === 'undefined') return;
    const params = new URLSearchParams(window.location.search);
    const upgradePlan = params.get('upgrade');
    if (upgradePlan !== 'select') return;
    if (isPlanLoading || !pricing) return;

    handledAutoUpgradeRef.current = true;
    params.delete('upgrade');
    const next = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`;
    window.history.replaceState(null, '', next);

    if (vendorSubscription !== 'select' && vendorSubscription !== 'unlimited') {
      handlePlanButtonClick('select');
    }
  });

  // Download figures are the vendor's own balance from the backend credits endpoint.
  // For Connect plan, normalize against canonical plan entitlement (`connectRfqQuota`, default 50)
  // so banner and Connect pricing card never diverge.
  const canonicalConnectQuota = connectRfqQuota ?? 50;
  const effectiveCreditsAllocated =
    vendorSubscription === 'connect' && vendorFreeCreditsAllocated !== null
      ? Math.min(vendorFreeCreditsAllocated, canonicalConnectQuota)
      : vendorFreeCreditsAllocated;
  const effectiveCreditsUsed =
    vendorFreeCreditsUsed !== null && effectiveCreditsAllocated !== null
      ? Math.min(Math.max(0, vendorFreeCreditsUsed), effectiveCreditsAllocated)
      : vendorFreeCreditsUsed;
  const effectiveCreditsRemaining =
    vendorSubscription === 'connect' && effectiveCreditsAllocated !== null && effectiveCreditsUsed !== null
      ? Math.max(0, effectiveCreditsAllocated - effectiveCreditsUsed)
      : vendorFreeCreditsRemaining;

  // A figure that has not loaded is shown as "Not available", never as a number.
  const notAvailable = UI_STRINGS.vendorWorkspace.notAvailable;
  const downloadsUsedText =
    effectiveCreditsUsed !== null && effectiveCreditsAllocated !== null
      ? formatString(UI_STRINGS.vendorWorkspace.downloadsUsedOfAllocated, {
          used: effectiveCreditsUsed,
          allocated: effectiveCreditsAllocated,
        })
      : notAvailable;
  const remainingDownloadsText =
    effectiveCreditsRemaining !== null
      ? formatString(UI_STRINGS.vendorWorkspace.downloadsRemaining, { count: effectiveCreditsRemaining })
      : notAvailable;
  const downloadMeterPercent =
    effectiveCreditsUsed !== null && effectiveCreditsAllocated !== null && effectiveCreditsAllocated > 0
      ? Math.min(100, (effectiveCreditsUsed / effectiveCreditsAllocated) * 100)
      : 0;
  const downloadQuotaExhausted =
    effectiveCreditsUsed !== null &&
    effectiveCreditsAllocated !== null &&
    effectiveCreditsAllocated > 0 &&
    effectiveCreditsUsed >= effectiveCreditsAllocated;
  const meterLabel =
    vendorSubscription === 'connect' || vendorSubscription === 'select'
      ? UI_STRINGS.vendorWorkspace.downloadsLabelThreeMonth
      : UI_STRINGS.vendorWorkspace.downloadsLabel;

  const plans = [
    {
      id: 'premium' as const,
      name: 'Freemium',
      buttonLabel: 'Switch to Freemium Model',
      subtext: 'Client Uploaded Vendor',
      price: 'Free',
      billing: 'included with Buyer Roster upload',
      description: 'Automatically granted to vendors uploaded by buyers. Access all direct RFQ invitations issued by your clients.',
      creditsLabel: '5 Trial',
      creditsSubtext: '(Unlimited if Buyer Added)',
      validityLabel: 'Unlimited',
      badge: 'Client Uploaded',
      colorClass: 'border-slate-200 dark:border-gray-800',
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
      name: 'Connect',
      buttonLabel: 'Switch to Connect Model',
      subtext: 'Marketplace Expansion',
      // The price shown is the base price from the pricing API. The payment modal
      // charges the GST-inclusive total from the same response.
      price: connectPrice?.basePrice ?? '—',
      billing: '',
      description: 'Expand your market reach. Access & download open RFQs across the entire Procucev Network Marketplace.',
      creditsLabel: String(connectRfqQuota ?? 50),
      creditsSubtext: '',
      validityLabel: '90 Days',
      badge: 'Popular for Growth',
      colorClass: 'border-indigo-300 dark:border-indigo-800 shadow-indigo-500/10',
      features: [
        'All Free Model Client-Uploaded features included',
        'Download RFQs within the 3-month plan quota (90-day period)',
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
      name: 'Select',
      buttonLabel: 'Switch to Select Model',
      subtext: 'Item Catalogue & High Volume',
      price: selectPrice?.basePrice ?? '—',
      billing: '',
      description: 'Complete tier for high-volume suppliers. Build your Item Catalogue and capture maximum marketplace demand.',
      creditsLabel: String(selectRfqQuota ?? 100),
      creditsSubtext: '',
      validityLabel: '90 Days',
      badge: 'Full Suite',
      colorClass: 'border-purple-300 dark:border-purple-800 shadow-purple-500/10',
      features: [
        'All Free Model & Connect Model features included',
        'Item Cataloging: Host products (SKUs, MOQs & Specs) within the plan limit',
        'Bidirectional Cross-Highlighting (Catalogue Match & RFQs Available)',
        'Priority category positioning in AI matching',
        'Bulk CSV/Excel Catalogue import and export tools',
      ],
      limitations: [],
    },
  ];

  return (
    <div className="space-y-6 animate-fade-in pb-10">
      <PageHeader
        title="Subscription Plans"
        subtitle="Manage your active plan, quarterly RFQ download quota, and catalogue entitlements"
        icon={<ShieldCheck size={20} className="text-indigo-600 dark:text-indigo-400" />}
      />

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
                  {vendorSubscription === 'select' ? 'Select Model' : vendorSubscription === 'connect' ? 'Connect Model' : 'Free Model (Client Uploaded)'}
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
            <div className="flex justify-between items-center gap-2 text-[10px] text-slate-400 font-medium pt-0.5 whitespace-nowrap">
              <Link href="/vendor/billing-history?tab=credits" className="text-indigo-650 dark:text-indigo-400 hover:underline font-bold">
                Credit History &rarr;
              </Link>
              <span>
                {' '}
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

      {/* Plan Grid Cards */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
        {plans.map((p) => {
          const isPaidPlan = vendorSubscription === 'connect' || vendorSubscription === 'select';
          const effectivePlan = isPlanLoading
            ? null
            : vendorFreeCreditsRemaining === 0 || !isPaidPlan
              ? 'premium'
              : vendorSubscription;
          const isActive = effectivePlan === p.id;

          return (
            <div
              key={p.id}
              className={`rounded-3xl border bg-white dark:bg-gray-900 flex flex-col h-full overflow-hidden transition-all shadow-md relative ${
                isActive
                  ? 'border-emerald-500 ring-2 ring-emerald-500/20 scale-[1.01]'
                  : 'border-slate-200 dark:border-gray-800 hover:border-slate-400 dark:hover:border-gray-700'
              }`}
            >
              {/* Highlight Ribbon */}
              {isActive && (
                <div className="absolute top-0 right-0 bg-emerald-600 text-white font-mono text-[9px] font-bold px-3 py-1 rounded-bl-xl uppercase tracking-widest">
                  Active Plan
                </div>
              )}

              {/* Card Body */}
              <div className="p-5 flex-1 flex flex-col gap-4">
                <div className="space-y-0.5 text-center pt-1 min-h-[60px] flex flex-col justify-center">
                  <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-gray-400 block">
                    {p.subtext}
                  </span>
                  <h3 className="text-2xl font-black text-slate-900 dark:text-white tracking-tight">
                    {p.name}
                  </h3>
                </div>

                <div className="flex items-baseline justify-between gap-2 flex-wrap min-h-[44px]">
                  <div className="flex items-baseline gap-1.5 flex-wrap">
                    <span className="text-3xl font-black text-slate-900 dark:text-white">
                      <LoadingValue loading={p.id !== 'premium' && isPricingLoading} size={LOADING_INDICATOR_SIZES.block}>
                        {p.price}
                      </LoadingValue>
                    </span>
                    {p.billing && (
                      <span className="text-[11px] text-slate-500 dark:text-gray-400 font-medium">{p.billing}</span>
                    )}
                  </div>
                  {p.id !== 'premium' && (
                    <span className="text-[11px] font-semibold text-slate-600 dark:text-gray-300 shrink-0">
                      +{' '}
                      <LoadingValue loading={isPricingLoading} size={LOADING_INDICATOR_SIZES.syncing}>
                        {paidPlanPrice(p.id)?.gstLabel ?? 'GST'}
                      </LoadingValue>{' '}
                      GST
                    </span>
                  )}
                </div>

                <p className="text-xs text-slate-600 dark:text-gray-400 leading-relaxed min-h-[60px]">
                  {p.description}
                </p>

                {/* Credits Granted & Validity Summary Box */}
                <div
                  className={`rounded-xl border px-3.5 py-2.5 min-h-[72px] flex items-center justify-between gap-2 ${
                    isActive
                      ? 'bg-emerald-50/70 dark:bg-emerald-950/30 border-emerald-200/80 dark:border-emerald-800/60'
                      : 'bg-slate-50 dark:bg-gray-800/60 border-slate-200/80 dark:border-gray-700/80'
                  }`}
                >
                  <div className="flex items-center gap-2.5 flex-1 min-w-0">
                    <Layers size={16} className="text-slate-600 dark:text-gray-300 shrink-0" />
                    <div className="min-w-0">
                      <span className="text-[10px] font-bold text-slate-700 dark:text-gray-300 block leading-tight">
                        Credits Granted
                      </span>
                      <span className="text-sm font-black text-amber-600 dark:text-amber-400 block leading-tight mt-0.5">
                        {p.creditsLabel}
                      </span>
                      {p.creditsSubtext && (
                        <span className="text-[9px] text-slate-500 dark:text-gray-400 block leading-tight mt-0.5">
                          {p.creditsSubtext}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="w-px self-stretch bg-slate-200 dark:bg-gray-700 shrink-0" />

                  <div className="flex items-center gap-2.5 flex-1 min-w-0 pl-1">
                    <Calendar size={16} className="text-slate-600 dark:text-gray-300 shrink-0" />
                    <div className="min-w-0">
                      <span className="text-[10px] font-bold text-slate-700 dark:text-gray-300 block leading-tight">
                        Validity
                      </span>
                      <span className="text-sm font-black text-amber-600 dark:text-amber-400 block leading-tight mt-0.5">
                        {p.validityLabel}
                      </span>
                    </div>
                  </div>
                </div>

                {/* Features List */}
                <div className="space-y-2 pt-1">
                  <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-700 dark:text-gray-300 block">
                    Included Capabilities:
                  </span>
                  <ul className="space-y-1.5">
                    {p.features.map((feat, idx) => (
                      <li key={idx} className="flex items-start gap-2 text-xs text-slate-650 dark:text-gray-300">
                        <Check size={12} className="text-emerald-500 shrink-0 mt-0.5" />
                        <span>{feat}</span>
                      </li>
                    ))}
                  </ul>

                  {p.limitations.length > 0 && (
                    <div className="pt-2">
                      <span className="text-[10px] font-extrabold uppercase tracking-wider text-amber-600 dark:text-amber-400 block">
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
              <div className="p-4 pt-2 mt-auto">
                <button
                  type="button"
                  onClick={() => handlePlanButtonClick(p.id)}
                  disabled={isActive || isUpdatingPlan || (p.id !== 'premium' && !paidPlanPrice(p.id))}
                  className={`btn w-full text-xs font-bold py-2.5 flex items-center justify-center gap-1.5 rounded-xl ${
                    isActive
                      ? 'btn-secondary border-slate-300 dark:border-gray-700 bg-white dark:bg-gray-900 text-slate-800 dark:text-gray-200 cursor-default'
                      : p.id === 'select' || p.id === 'connect'
                      ? 'btn-primary bg-gradient-to-r from-blue-600 to-cyan-500 hover:from-blue-500 hover:to-cyan-400 border-none text-white shadow-sm'
                      : 'btn-secondary'
                  }`}
                >
                  {isActive ? <ShieldCheck size={14} /> : <Zap size={14} />}
                  {isActive ? 'Active Plan' : p.buttonLabel}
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
        billingDurationLabel={pendingPayment?.billingDurationLabel || '12 Months (Recommended)'}
        breakdown={pendingPayment?.breakdown}
        createPaymentLink={createVendorPaymentLink}
      />
    </div>
  );
}
