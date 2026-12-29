'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useApp, clearSessionCache } from '@/lib/store';
import Link from 'next/link';
import { useRouter, usePathname } from 'next/navigation';
import { ROLE_PROFILE_ROUTES, LOGIN_ROUTE, SESSION_TIMEOUT_SECONDS, RFQ_MODES, RFQ_MODE_LABELS, getBuyerTrialDisplayInfo } from '@/lib/constants';
import { resolveBuyerPlanFromSubscriptionMode } from '@/lib/validationSchemas';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import NotificationBell from '@/app/components/NotificationBell';
import AccountSecurityPanel from '@/app/components/AccountSecurityPanel';
import { LoadingValue } from '@/app/components/LoadingIndicators';
import { deriveInitials, resolveSessionOrgName } from '@/lib/accountIdentity';
import type { UserRole } from '@/lib/types';
import {
  ChevronDown,
  Sun,
  Moon,
  LogOut,
  Key,
  Clock,
  Building2,
  LogIn,
  User,
} from 'lucide-react';

/**
 * Presentation metadata per role. Deliberately contains no identity data: the
 * name, email and organisation shown in the profile dropdown come from the
 * signed-in session record, so nothing on screen is invented.
 */
interface RoleChrome {
  designation: string;
  avatarGradient: string;
  badge: string;
  badgeClass: string;
}

const ROLE_CHROME: Record<UserRole, RoleChrome> = {
  buyer: {
    designation: 'Enterprise Buyer',
    avatarGradient: 'from-indigo-600 to-indigo-800 text-white',
    badge: 'Buyer',
    badgeClass:
      'bg-indigo-100 dark:bg-indigo-950 text-indigo-800 dark:text-indigo-300 border-indigo-200 dark:border-indigo-800',
  },
  category_manager: {
    designation: 'Category Manager',
    avatarGradient: 'from-sky-600 to-blue-700 text-white',
    badge: 'Category Desk',
    badgeClass:
      'bg-sky-100 dark:bg-sky-950 text-sky-800 dark:text-sky-300 border-sky-200 dark:border-sky-800',
  },
  vendor: {
    designation: 'Vendor Partner',
    avatarGradient: 'from-emerald-600 to-teal-700 text-white',
    badge: 'Vendor',
    badgeClass:
      'bg-emerald-100 dark:bg-emerald-950 text-emerald-800 dark:text-emerald-300 border-emerald-200 dark:border-emerald-800',
  },
  admin: {
    designation: 'Platform Administrator',
    avatarGradient: 'from-purple-600 to-indigo-800 text-white',
    badge: 'Admin',
    badgeClass:
      'bg-purple-100 dark:bg-purple-950 text-purple-800 dark:text-purple-300 border-purple-200 dark:border-purple-800',
  },
};

/** Format remaining session duration as MM:SS (or HH:MM:SS if > 1hr). */
export function formatSessionCountdown(seconds: number): string {
  if (seconds <= 0) return '00:00';
  const hrs = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  const secs = seconds % 60;
  if (hrs > 0) {
    return `${hrs.toString().padStart(2, '0')}:${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
  }
  return `${mins.toString().padStart(2, '0')}:${secs.toString().padStart(2, '0')}`;
}

export default function Header() {
  const {
    currentRole,
    setCurrentRole,
    isLoggedIn,
    setIsLoggedIn,
    theme,
    toggleTheme,
    showToast,
    addAuditLog,
    activeBuyerAccount,
    currentUserSession,
    setCurrentUserSession,
    remainingFreeRFQs,
    activeSubscription,
    vendorFreeCreditsRemaining,
    vendorIsUnlimited,
    vendorSubscription,
    isLoadingActiveBuyerAccount,
    isLoadingVendorCredits,
  } = useApp();

  const router = useRouter();
  const pathname = usePathname();

  // The balance is unknown until the first read returns. A balance already on screen stays
  // visible while it is refreshed, and a failed read leaves it null, shown as "not reported".
  const isUnlimitedVendorPlan = Boolean(
    vendorIsUnlimited ||
    String(vendorSubscription || '').trim().toLowerCase() === 'unlimited'
  );
  const vendorCreditsLoading = Boolean(isLoadingVendorCredits) && vendorFreeCreditsRemaining == null && !isUnlimitedVendorPlan;
  // Red only once a real balance of 0 has loaded. A balance still loading is null, so never red.
  const vendorCreditsExhausted = !isUnlimitedVendorPlan && vendorFreeCreditsRemaining != null && vendorFreeCreditsRemaining <= 0;
  const vendorCreditsTitle = isUnlimitedVendorPlan
    ? 'RFQ Credits: Unlimited plan active. Click to view credit usage history.'
    : vendorCreditsLoading
    ? UI_STRINGS.loadingStates.messages.credits
    : vendorFreeCreditsRemaining == null
    ? `RFQ Credits: ${UI_STRINGS.headerNav.creditBalanceUnknown}`
    : `RFQ Credits: ${vendorFreeCreditsRemaining} remaining. Click to view credit usage history.`;

  const [userProfileDropdownOpen, setUserProfileDropdownOpen] = useState(false);
  const userProfileDropdownRef = useRef<HTMLDivElement>(null);
  const userProfilePopoverRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!userProfileDropdownOpen) return;
    const handleOutsideClick = (event: MouseEvent) => {
      const target = event.target as Node;
      if (
        !userProfileDropdownRef.current?.contains(target) &&
        !userProfilePopoverRef.current?.contains(target)
      ) {
        setUserProfileDropdownOpen(false);
      }
    };
    document.addEventListener('mousedown', handleOutsideClick);
    return () => document.removeEventListener('mousedown', handleOutsideClick);
  }, [userProfileDropdownOpen]);

  // Visibility of the Account & Security overlay. The forms inside it live in
  // AccountSecurityPanel, which owns its own field state.
  const [accountModalOpen, setAccountModalOpen] = useState(false);

  // Everything shown about the user comes from the verified session record.
  const chrome = ROLE_CHROME[currentRole] || ROLE_CHROME.buyer;
  const sessionName = currentUserSession?.name?.trim() || '';
  const sessionEmail = currentUserSession?.email || '';
  const initials = deriveInitials(sessionName, sessionEmail);
  const profileRoute = ROLE_PROFILE_ROUTES[currentRole];

  // The organisation on the verified session record is authoritative; see
  // resolveSessionOrgName for why the active buyer account is only a conditional
  // fallback.
  const currentOrgName = resolveSessionOrgName(currentUserSession, activeBuyerAccount);

  // Session duration: 3 hours for Category Manager & Admin (10800s);
  // 10 minutes of inactivity for Buyer & Vendor (600s).
  // The countdown badge is shown only for Category Manager (hidden for Buyer, Vendor, and Admin).
  const isBuyerOrVendorRole = currentRole === 'buyer' || currentRole === 'vendor';
  const showSessionTimer = currentRole === 'category_manager';
  const INACTIVITY_LIMIT_SECONDS = SESSION_TIMEOUT_SECONDS.BUYER_VENDOR_INACTIVITY;
  const SESSION_DURATION_SECONDS = isBuyerOrVendorRole
    ? INACTIVITY_LIMIT_SECONDS
    : SESSION_TIMEOUT_SECONDS.CATEGORY_MANAGER_ADMIN;
  const [sessionSecondsLeft, setSessionSecondsLeft] = useState<number>(SESSION_DURATION_SECONDS);
  const sessionExpiresAtRef = useRef<number>(0);
  const sessionRoleRef = useRef<UserRole>(currentRole);

  const handleLogout = useCallback(() => {
    setUserProfileDropdownOpen(false);
    clearSessionCache();
    sessionExpiresAtRef.current = 0;
    // The server stamps the actor from the signed-in session, so no email is sent.
    addAuditLog('User logged out of session');
    setIsLoggedIn(false);
    setCurrentUserSession(null);
    setCurrentRole('buyer');
    authClient.logout(sessionEmail || undefined).catch(() => {});
    showToast(UI_STRINGS.auth.loggedOutTitle, UI_STRINGS.auth.loggedOutMessage, 'info');
    router.replace(LOGIN_ROUTE);
  }, [addAuditLog, router, sessionEmail, setCurrentRole, setCurrentUserSession, setIsLoggedIn, showToast]);

  const handleAutoLogout = useCallback(() => {
    setUserProfileDropdownOpen(false);
    clearSessionCache();
    sessionExpiresAtRef.current = 0;
    addAuditLog('Session expired - automatic logout');
    setIsLoggedIn(false);
    setCurrentUserSession(null);
    setCurrentRole('buyer');
    authClient.logout(sessionEmail || undefined).catch(() => {});
    showToast('Session Expired', 'Your session has expired. You have been logged out automatically for security.', 'warning');
    router.replace(LOGIN_ROUTE);
  }, [addAuditLog, router, sessionEmail, setCurrentRole, setCurrentUserSession, setIsLoggedIn, showToast]);

  // Resets the local countdown that drives the automatic sign-out. No server call
  // exists for this, so the handler makes no "extended" claim: the timer itself shows
  // the new remaining time.
  const handleExtendSession = useCallback(() => {
    sessionExpiresAtRef.current = Date.now() + SESSION_DURATION_SECONDS * 1000;
    sessionRoleRef.current = currentRole;
    setSessionSecondsLeft(SESSION_DURATION_SECONDS);
  }, [SESSION_DURATION_SECONDS, currentRole]);

  // Inactivity activity tracker: resets the 10-minute inactivity countdown on any user interaction for Buyer & Vendor
  useEffect(() => {
    if (!isLoggedIn || !isBuyerOrVendorRole) return;

    let lastThrottle = Date.now();
    const handleUserInteraction = () => {
      const now = Date.now();
      if (now - lastThrottle > 1000) {
        lastThrottle = now;
        sessionExpiresAtRef.current = now + INACTIVITY_LIMIT_SECONDS * 1000;
        sessionRoleRef.current = currentRole;
        setSessionSecondsLeft(INACTIVITY_LIMIT_SECONDS);
      }
    };

    const events = ['mousedown', 'keydown', 'scroll', 'touchstart', 'click', 'input'];
    events.forEach((ev) => window.addEventListener(ev, handleUserInteraction, { passive: true }));

    return () => {
      events.forEach((ev) => window.removeEventListener(ev, handleUserInteraction));
    };
  }, [isLoggedIn, isBuyerOrVendorRole, INACTIVITY_LIMIT_SECONDS, currentRole]);

  useEffect(() => {
    if (!isLoggedIn) return;

    const now = Date.now();
    const roleChanged = sessionRoleRef.current !== currentRole;
    if (!sessionExpiresAtRef.current || sessionExpiresAtRef.current <= now || roleChanged) {
      sessionExpiresAtRef.current = now + SESSION_DURATION_SECONDS * 1000;
      sessionRoleRef.current = currentRole;
    }
    setSessionSecondsLeft(Math.max(0, Math.ceil((sessionExpiresAtRef.current - now) / 1000)));

    const interval = setInterval(() => {
      const currentNow = Date.now();
      const remaining = Math.max(0, Math.ceil((sessionExpiresAtRef.current - currentNow) / 1000));
      setSessionSecondsLeft(remaining);

      if (remaining <= 0) {
        clearInterval(interval);
        handleAutoLogout();
      }
    }, 1000);

    return () => clearInterval(interval);
  }, [isLoggedIn, handleAutoLogout, SESSION_DURATION_SECONDS, currentRole]);

  if (!isLoggedIn) {
    return (
      <header className="fixed top-0 left-0 right-0 z-50 h-16 w-full border-b border-slate-100 dark:border-slate-800 bg-white dark:bg-[#0b0f19] transition-colors">
        <div className="h-full w-full max-w-[1280px] mx-auto px-4 sm:px-6 lg:px-10 xl:px-16 flex items-center gap-3">
          {/* Pinned Brand & Logo: Procucev | QUA AI */}
          <div className="flex items-center gap-2.5 sm:gap-3 shrink-0 min-w-max">
            <img
              src="/procucev-logo.png"
              alt="Procucev Logo"
              className="h-7 sm:h-8 lg:h-9 w-auto object-contain shrink-0"
            />
            <div className="h-6 sm:h-7 w-px bg-slate-200 dark:bg-slate-700 shrink-0" />
            <img
              src="/qua-ai-logo.jpeg"
              alt="Qua AI Logo"
              className="h-7 sm:h-8 lg:h-9 w-auto object-contain shrink-0"
            />
          </div>

          {/* Scrollable right-side controls track */}
          <div className="flex-1 min-w-0 h-full overflow-x-auto overflow-y-hidden flex items-center">
            <div className="w-full min-w-max flex items-center justify-between gap-2 sm:gap-3">
              <span className="inline-flex items-center px-2.5 py-0.5 text-xs font-semibold rounded-full bg-[#EEF2FA] dark:bg-slate-800 text-[#0B1B3D] dark:text-slate-200 border border-[#CBD5E8] dark:border-slate-700 shrink-0 whitespace-nowrap">
                QUA AI 2.0
              </span>

              {/* Controls */}
              <div className="flex items-center gap-2 sm:gap-3 shrink-0">
                {pathname !== '/login' && (
                  <Link
                    href="/login"
                    className="px-3 sm:px-4 py-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 text-white transition-all text-xs sm:text-sm font-semibold shadow-xs flex items-center gap-1.5 whitespace-nowrap"
                    title={UI_STRINGS.headerNav.signIn}
                  >
                    <LogIn size={15} />
                    <span>{UI_STRINGS.headerNav.signIn}</span>
                  </Link>
                )}
                <button
                  type="button"
                  onClick={toggleTheme}
                  className="px-2.5 sm:px-3 py-1 rounded-xl bg-white dark:bg-gray-800 border border-slate-300 dark:border-gray-700 text-[#0B1B3D] dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-700 transition-all text-xs font-semibold shadow-xs whitespace-nowrap"
                  title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Mode`}
                >
                  {theme === 'dark' ? 'Dark' : 'Light'}
                </button>
                <a
                  href="mailto:support@procucev.com"
                  className="px-2.5 sm:px-3 py-1 rounded-xl bg-white dark:bg-gray-800 border border-slate-300 dark:border-gray-700 text-[#0B1B3D] dark:text-gray-200 hover:bg-slate-50 dark:hover:bg-gray-700 transition-all text-xs font-semibold shadow-xs whitespace-nowrap"
                >
                  <span className="sm:hidden">{UI_STRINGS.headerNav.support}</span>
                  <span className="hidden sm:inline">{UI_STRINGS.headerNav.needSupport}</span>
                </a>
              </div>
            </div>
          </div>
        </div>
      </header>
    );
  }

  return (
    <>
      <header className="fixed top-0 left-0 right-0 z-50 h-16 w-full border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-[#0b0f19] transition-colors">
      <div className="h-full w-full px-3 sm:px-4 lg:px-5 flex items-center gap-3">
        {/* Pinned Brand & Logo Slot (non-scrolling, matches sidebar edge) */}
        <div className="flex items-center shrink-0 min-w-max lg:w-[242px]">
          <div className="bg-transparent dark:bg-slate-900/60 px-2.5 py-1 rounded-xl border border-slate-200/80 dark:border-slate-700/80 shadow-sm flex items-center gap-2.5 shrink-0 min-w-max">
            <img src="/procucev-logo.png" alt="Procucev Logo" className="h-8 sm:h-9 w-auto object-contain shrink-0 dark:brightness-110" />
            <div className="h-6 w-[1px] bg-slate-200 dark:bg-slate-700 shrink-0" />
            <img src="/qua-ai-logo.jpeg" alt="Qua AI Logo" className="h-8 sm:h-9 w-auto object-contain rounded shrink-0 dark:brightness-110" />
          </div>
        </div>

        {/* Scrollable right-side controls track (QUA AI 2.0, credits/Active Plan, theme, bell, profile) */}
        <div className="flex-1 min-w-0 h-full overflow-x-auto overflow-y-hidden flex items-center">
        <div className="w-full min-w-max flex items-center justify-between gap-2 sm:gap-3">
          <span className="px-2.5 py-1 text-[11px] font-bold rounded-full bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 border border-indigo-200 dark:border-indigo-500/30 shrink-0 self-center whitespace-nowrap inline-block">
            QUA AI 2.0
          </span>

        {/* The buyer/CM "Sourcing Mode" and vendor "Access Tier" quick-switchers
            that used to render here have been removed entirely, not just
            gated: sourcing mode is a per-RFQ decision made in the RFQ
            creation modal, and vendor tier changes go through the real,
            payment-gated vendor-subscription screen. A global, always-visible
            header toggle that could flip either independent of any specific
            RFQ or payment had no legitimate purpose once real per-mode
            entitlement existed — it was pure surface area for confusion/
            misuse, not a feature worth preserving. */}

        {/* Right Section: Buyer Credits / Active Plan, Theme Toggle, Notifications, and Sleek Corner User Profile Box */}
        <div className="flex items-center gap-2 sm:gap-3 shrink-0">
          {(currentRole === 'category_manager' || currentRole === 'admin') &&
            pathname !== '/category-manager/vendor-console' &&
            pathname !== '/admin/vendor-console' && (
            <Link
              href="/vendors"
              className="hidden md:flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-gray-800 border border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-200 hover:bg-slate-200 dark:hover:bg-gray-700 transition-all text-xs font-semibold shadow-xs"
              title={UI_STRINGS.headerNav.vendorDirectory}
            >
              <Building2 size={14} className="text-indigo-600 dark:text-indigo-400" />
              <span>{UI_STRINGS.headerNav.vendorDirectory}</span>
            </Link>
          )}
          {/* Buyer Credits / Active Plan Display */}
          {currentRole === 'buyer' && (
            <>
              {(() => {
                // The trial, plan and credit values all come from the buyer account, so none is
                // shown until its first load has finished.
                if (isLoadingActiveBuyerAccount) {
                  return (
                    <div
                      className="flex items-center gap-1.5 px-2.5 sm:px-3 py-1 rounded-xl bg-slate-50/80 dark:bg-gray-900/80 border border-slate-200 dark:border-gray-800 shadow-xs text-slate-500 dark:text-gray-400"
                      title={UI_STRINGS.loadingStates.messages.subscription}
                    >
                      <LoadingValue loading size={12} label={UI_STRINGS.loadingStates.messages.subscription} />
                      <span className="text-[11px] font-bold" aria-hidden="true">
                        {UI_STRINGS.loadingStates.value}
                      </span>
                    </div>
                  );
                }

                const paidPlans = new Set(['version_1', 'version_2', 'version_3', 'unlimited']);
                const accountPlan = String(activeBuyerAccount?.subscriptionPlan || '').trim().toLowerCase();
                const isExplicitFreePlan = ['free_trial', 'free_tier', 'free', 'none', 'version_0', 'v0', 'mode_0'].includes(accountPlan);
                const storePlan = !accountPlan ? String(activeSubscription || '').trim().toLowerCase() : '';
                const subStatus = String(activeBuyerAccount?.subscriptionStatus || '').trim().toLowerCase();
                const subExpiryRaw = activeBuyerAccount?.subscriptionExpiry || activeBuyerAccount?.expiresAt;
                const subExpiryMs = subExpiryRaw ? new Date(subExpiryRaw).getTime() : NaN;
                const isPaidExpired =
                  subStatus === 'expired' ||
                  subStatus === 'inactive' ||
                  (Number.isFinite(subExpiryMs) && subExpiryMs <= Date.now());
                const isBasePaid =
                  !isExplicitFreePlan &&
                  !isPaidExpired &&
                  (paidPlans.has(accountPlan) || paidPlans.has(storePlan));
                const derivedPlanFromLiveMode = isBasePaid
                  ? resolveBuyerPlanFromSubscriptionMode(
                      activeBuyerAccount?.subscriptionMode ||
                        activeBuyerAccount?.mode ||
                        currentUserSession?.subscriptionMode ||
                        currentUserSession?.mode
                    )
                  : null;
                const effectivePlan = isBasePaid
                  ? (derivedPlanFromLiveMode && paidPlans.has(derivedPlanFromLiveMode)
                      ? derivedPlanFromLiveMode
                      : paidPlans.has(accountPlan)
                      ? accountPlan
                      : storePlan)
                  : 'free_trial';
                const hasActivePaidPlan = isBasePaid && paidPlans.has(effectivePlan);

                const trialInfo = getBuyerTrialDisplayInfo(
                  activeBuyerAccount
                    ? {
                        ...activeBuyerAccount,
                        subscriptionPlan: hasActivePaidPlan ? effectivePlan : 'free_trial',
                        subscriptionStatus: hasActivePaidPlan ? 'active' : activeBuyerAccount.subscriptionStatus,
                      }
                    : null
                );

                const creditCount =
                  typeof remainingFreeRFQs === 'number' && Number.isFinite(remainingFreeRFQs)
                    ? Math.max(0, Math.floor(remainingFreeRFQs))
                    : 0;
                const freeCreditLabel =
                  creditCount === 1
                    ? 'Free RFQ Credit: 1'
                    : `Free RFQ Credits: ${creditCount}`;

                const activePlanBadgeLabel = hasActivePaidPlan
                  ? effectivePlan === 'version_1'
                    ? RFQ_MODE_LABELS[RFQ_MODES.MODE_1]
                    : effectivePlan === 'version_2'
                    ? RFQ_MODE_LABELS[RFQ_MODES.MODE_2]
                    : effectivePlan === 'version_3' || effectivePlan === 'unlimited'
                    ? RFQ_MODE_LABELS[RFQ_MODES.MODE_3]
                    : null
                  : null;

                if (!hasActivePaidPlan || !activePlanBadgeLabel) {
                  return (
                    <div className="flex items-center gap-1.5">
                      <div
                        data-testid="header-free-credits-badge"
                        className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 rounded-xl bg-slate-50/80 dark:bg-gray-900/80 border border-slate-200 dark:border-gray-800 shadow-xs"
                        title={freeCreditLabel}
                      >
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-100 dark:bg-emerald-950/80 text-emerald-900 dark:text-emerald-200 border border-emerald-200 dark:border-emerald-800">
                          {freeCreditLabel}
                        </span>
                      </div>
                      {trialInfo && (
                        <div
                          data-testid="header-trial-period-badge"
                          className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 rounded-xl bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 shadow-xs whitespace-nowrap"
                          title={trialInfo.tooltip}
                          aria-label={trialInfo.tooltip}
                        >
                          <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-600 text-white shadow-xs whitespace-nowrap">
                            {trialInfo.label}
                          </span>
                        </div>
                      )}
                    </div>
                  );
                }

                return (
                  <div className="flex items-center gap-1.5">
                    <div
                      data-testid="header-active-plan-badge"
                      className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 rounded-xl bg-emerald-50/80 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 shadow-xs"
                      title={`Active Plan: ${activePlanBadgeLabel}`}
                    >
                      <span className="text-[11px] font-bold text-emerald-800 dark:text-emerald-300">Active Plan:</span>
                      <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-emerald-600 text-white shadow-xs">
                        {activePlanBadgeLabel}
                      </span>
                    </div>
                    {trialInfo && (
                      <div
                        data-testid="header-trial-period-badge"
                        className="flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 rounded-xl bg-amber-50/90 dark:bg-amber-950/40 border border-amber-200 dark:border-amber-800 shadow-xs whitespace-nowrap"
                        title={trialInfo.tooltip}
                        aria-label={trialInfo.tooltip}
                      >
                        <span className="px-2.5 py-0.5 rounded-full text-[11px] font-bold bg-amber-600 text-white shadow-xs whitespace-nowrap">
                          {trialInfo.label}
                        </span>
                      </div>
                    )}
                  </div>
                );
              })()}
            </>
          )}

          {/* Vendor Free RFQ Download Credits Display */}
          {currentRole === 'vendor' && (
            <div
              className={`flex items-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1 rounded-xl border shadow-xs transition-all cursor-pointer hover:opacity-90 active:scale-95 ${
                !vendorCreditsExhausted
                  ? 'bg-emerald-50/80 dark:bg-emerald-950/40 border-emerald-200 dark:border-emerald-800'
                  : 'bg-rose-50/80 dark:bg-rose-950/40 border-rose-200 dark:border-rose-800'
              }`}
              title={vendorCreditsTitle}
              role="button"
              tabIndex={0}
              onClick={() => router.push('/vendor/billing-history?tab=credits')}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  router.push('/vendor/billing-history?tab=credits');
                }
              }}
            >
              <span
                className={`text-[11px] font-bold ${
                  !vendorCreditsExhausted
                    ? 'text-emerald-800 dark:text-emerald-300'
                    : 'text-rose-800 dark:text-rose-300'
                }`}
              >
                RFQ Credits:
              </span>
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-bold ${
                  !vendorCreditsExhausted
                    ? 'bg-emerald-600 text-white'
                    : 'bg-rose-600 text-white'
                }`}
              >
                <LoadingValue loading={vendorCreditsLoading} size={11} label={UI_STRINGS.loadingStates.messages.credits}>
                  {isUnlimitedVendorPlan ? 'Unlimited' : (vendorFreeCreditsRemaining ?? UI_STRINGS.headerNav.creditBalanceUnknown)}
                </LoadingValue>
              </span>
            </div>
          )}

          {/* Active Session Countdown & Auto Logout Indicator (shown only for Category Manager; hidden for Buyer, Vendor, and Admin) */}
          {showSessionTimer && (
            <div
              data-testid="header-session-timer"
              onClick={handleExtendSession}
              title={formatString(UI_STRINGS.headerNav.sessionTimerTooltip, {
                time: formatSessionCountdown(sessionSecondsLeft),
              })}
              role="button"
              tabIndex={0}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleExtendSession();
                }
              }}
              className={`cursor-pointer select-none flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl border text-xs font-semibold shadow-xs transition-all ${
                sessionSecondsLeft <= 60
                  ? 'bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 border-rose-300 dark:border-rose-700 animate-pulse'
                  : sessionSecondsLeft <= 300
                  ? 'bg-amber-50 dark:bg-amber-950/60 text-amber-700 dark:text-amber-300 border-amber-300 dark:border-amber-700'
                  : 'bg-slate-100 dark:bg-gray-800 border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-200 hover:bg-slate-200 dark:hover:bg-gray-700'
              }`}
            >
              <Clock
                size={14}
                className={`${
                  sessionSecondsLeft <= 60
                    ? 'text-rose-600 dark:text-rose-400 animate-spin'
                    : sessionSecondsLeft <= 300
                    ? 'text-amber-500 fill-amber-500/20'
                    : 'text-indigo-600 dark:text-indigo-400'
                }`}
              />
              <span className="hidden sm:inline text-[11px] font-semibold text-slate-500 dark:text-gray-400">
                Session:
              </span>
              <span className="font-mono text-xs font-bold">
                {formatSessionCountdown(sessionSecondsLeft)}
              </span>
            </div>
          )}

          {/* Theme Toggle (Light / Dark) */}
          <button
            type="button"
            onClick={toggleTheme}
            className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-slate-100 dark:bg-gray-800 border border-slate-300 dark:border-gray-700 text-slate-700 dark:text-gray-200 hover:bg-slate-200 dark:hover:bg-gray-700 transition-all text-xs font-semibold shadow-sm"
            title={`Switch to ${theme === 'light' ? 'Dark' : 'Light'} Mode`}
          >
            {theme === 'light' ? (
              <>
                <Sun size={15} className="text-amber-500 fill-amber-500" />
                <span className="hidden sm:inline">Light</span>
              </>
            ) : (
              <>
                <Moon size={15} className="text-indigo-400 fill-indigo-400" />
                <span className="hidden sm:inline">Dark</span>
              </>
            )}
          </button>

          {/* Notifications — real per-recipient inbox for vendor/buyer, AI chaser feed for CM/admin */}
          <NotificationBell />

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* SLEEK CORNER USER PROFILE BOX & PERSONA SWITCHER */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          <div ref={userProfileDropdownRef} className="relative pl-1 border-l border-slate-200 dark:border-gray-800">
            <button
              type="button"
              onClick={() => setUserProfileDropdownOpen(!userProfileDropdownOpen)}
              className="flex items-center gap-2.5 p-1.5 pr-2.5 rounded-2xl hover:bg-slate-100 dark:hover:bg-gray-800/80 transition-all border border-slate-200/80 dark:border-gray-700/60 bg-slate-50/50 dark:bg-gray-900/50 shadow-xs text-left group"
              title="Signed-in account details"
            >
              {/* Dynamic Avatar with Active Indicator */}
              <div
                className={`w-9 h-9 rounded-xl bg-gradient-to-br ${chrome.avatarGradient} flex items-center justify-center text-xs font-black shadow-sm shrink-0 relative`}
              >
                {initials}
                <span className="absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-emerald-500 border-2 border-white dark:border-gray-900" />
              </div>

              {/* User Identity Details */}
              <div className="hidden lg:block text-left max-w-[150px]">
                <p className="text-xs font-black text-slate-900 dark:text-white leading-tight truncate">
                  {sessionName || sessionEmail}
                </p>
                <p className="text-[10px] text-slate-500 dark:text-gray-400 truncate leading-tight mt-0.5 font-medium">
                  {currentOrgName}
                </p>
              </div>

              <ChevronDown
                size={14}
                className={`text-slate-400 group-hover:text-slate-600 dark:group-hover:text-gray-200 transition-transform ${
                  userProfileDropdownOpen ? 'rotate-180' : ''
                }`}
              />
            </button>
          </div>
        </div>
        </div>
        </div>
      </div>

      {/* Corner Box Popover rendered outside the horizontal scroll container so overflow-y-hidden never clips it */}
      {userProfileDropdownOpen && (
        <div
          ref={userProfilePopoverRef}
          className="fixed top-[4.5rem] right-4 lg:right-6 w-84 sm:w-96 bg-white dark:bg-gray-900 border-2 border-slate-200 dark:border-gray-700 rounded-3xl shadow-2xl p-4 z-[60] backdrop-blur-2xl animate-scale-up space-y-4"
        >
                {/* Active Persona Header Card */}
                <div className="p-3.5 rounded-2xl bg-gradient-to-br from-slate-50 to-indigo-50/50 dark:from-gray-800/80 dark:to-indigo-950/40 border border-indigo-100 dark:border-indigo-900/60 space-y-2.5">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`w-11 h-11 rounded-2xl bg-gradient-to-br ${chrome.avatarGradient} flex items-center justify-center text-sm font-black shadow-md shrink-0`}
                      >
                        {initials}
                      </div>
                      <div className="min-w-0">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <h4 className="text-xs font-black text-slate-900 dark:text-white break-words leading-snug">
                            {sessionName || sessionEmail}
                          </h4>
                          <span
                            className={`text-[9px] font-extrabold px-2 py-0.5 rounded-full border ${chrome.badgeClass}`}
                          >
                            {chrome.badge}
                          </span>
                        </div>
                        <p className="text-[11px] font-semibold text-slate-600 dark:text-gray-300 mt-0.5">
                          {chrome.designation}
                        </p>
                      </div>
                    </div>

                    {profileRoute && (
                      <button
                        type="button"
                        onClick={() => {
                          setUserProfileDropdownOpen(false);
                          router.push(profileRoute);
                        }}
                        className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1.5 rounded-xl bg-white dark:bg-gray-900 border border-indigo-200 dark:border-indigo-700/70 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-50 dark:hover:bg-indigo-950/60 text-[11px] font-bold shadow-xs transition-colors cursor-pointer"
                        title={UI_STRINGS.headerNav.openProfileTitle}
                      >
                        <User size={12} />
                        <span>{UI_STRINGS.headerNav.profile}</span>
                      </button>
                    )}
                  </div>

                  {/* Active Login Details & Organization Box */}
                  <div className="p-2.5 rounded-xl bg-white dark:bg-gray-900/90 border border-slate-200/80 dark:border-gray-800 text-[11px] space-y-1.5">
                    <div className="flex items-center justify-between text-slate-500 dark:text-gray-400 text-[10px]">
                      <span>Organization:</span>
                      <strong className="text-slate-900 dark:text-white">{currentOrgName}</strong>
                    </div>
                    <div className="flex items-center justify-between text-slate-500 dark:text-gray-400 text-[10px]">
                      <span>User Name (Login ID):</span>
                      <strong className="mono font-bold text-indigo-600 dark:text-indigo-400">
                        {sessionEmail}
                      </strong>
                    </div>
                  </div>
                </div>

                {/* Session Actions Footer */}
                <div className="pt-2 border-t border-slate-100 dark:border-gray-800 flex items-center justify-between gap-2 text-xs">
                  {!profileRoute && (
                    <button
                      type="button"
                      onClick={() => {
                        setUserProfileDropdownOpen(false);
                        setAccountModalOpen(true);
                      }}
                      className="btn btn-ghost btn-xs font-bold text-slate-600 dark:text-gray-300 flex items-center gap-1"
                    >
                      <Key size={12} /> {UI_STRINGS.accountSecurity.menuLabel}
                    </button>
                  )}

                  <button
                    type="button"
                    onClick={handleLogout}
                    className="btn btn-ghost btn-xs font-bold text-rose-600 dark:text-rose-400 hover:bg-rose-50 dark:hover:bg-rose-950/40 flex items-center gap-1"
                  >
                    <LogOut size={12} /> Logout
                  </button>
                </div>
              </div>
            )}
    </header>

    {/* Account Settings & Security Modal */}
    {accountModalOpen && (
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="account-security-modal-title"
        onClick={(e) => {
          if (e.target === e.currentTarget) {
            setAccountModalOpen(false);
          }
        }}
        className="fixed inset-0 z-[100] flex items-center justify-center bg-slate-900/60 backdrop-blur-sm p-4 overflow-y-auto animate-fade-in"
      >
        <div className="relative bg-white dark:bg-gray-900 border border-slate-200 dark:border-gray-800 rounded-3xl shadow-2xl w-full max-w-lg overflow-hidden space-y-0 my-auto">
          {/* Modal Header */}
          <div className="p-5 border-b border-slate-100 dark:border-gray-800 flex items-center justify-between bg-slate-50/50 dark:bg-gray-950/40">
            <div className="flex items-center gap-3">
              <div
                className={`w-10 h-10 rounded-2xl bg-gradient-to-br ${chrome.avatarGradient} flex items-center justify-center font-black text-sm`}
              >
                {initials}
              </div>
              <div>
                <h3
                  id="account-security-modal-title"
                  className="text-base font-extrabold text-slate-900 dark:text-white"
                >
                  {UI_STRINGS.accountSecurity.panelTitle}
                </h3>
                <p className="text-xs text-slate-500 dark:text-gray-400">
                  {sessionEmail} • {currentOrgName}
                </p>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setAccountModalOpen(false)}
              className="p-1.5 rounded-xl text-slate-400 hover:text-slate-700 dark:hover:text-gray-200 hover:bg-slate-100 dark:hover:bg-gray-800 cursor-pointer"
              aria-label="Close"
            >
              ✕
            </button>
          </div>

          {/* Modal Body */}
          <div className="p-6 max-h-[75vh] overflow-y-auto">
            <AccountSecurityPanel />
          </div>

          {/* Modal Footer */}
          <div className="p-4 border-t border-slate-100 dark:border-gray-800 bg-slate-50/50 dark:bg-gray-950/40 flex items-center justify-end">
            <button
              type="button"
              onClick={() => setAccountModalOpen(false)}
              className="btn btn-secondary text-xs px-5 font-bold cursor-pointer"
            >
              {UI_STRINGS.accountSecurity.closeAction}
            </button>
          </div>
        </div>
      </div>
    )}
  </>
  );
}
