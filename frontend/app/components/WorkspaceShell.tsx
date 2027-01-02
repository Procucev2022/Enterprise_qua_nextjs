'use client';

import React, { useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { useApp, clearSessionCache } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { LOGIN_ROUTE, PRESENCE_HEARTBEAT_INTERVAL_MS, ROLE_LANDING_ROUTE } from '@/lib/constants';
import { sendVendorHeartbeat } from '@/lib/vendorPresenceClient';
import { startVisibleInterval } from '@/lib/visibleInterval';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { UserRole } from '@/lib/types';
import RoleNavigation from '@/app/components/RoleNavigation';
import SupportChatWidget from '@/app/components/SupportChatWidget';
import { LoadingState } from '@/app/components/LoadingIndicators';
import InitialSetupModal from '@/app/buyer/initial-setup-modal';
import BuyerProfileCompletionModal from '@/app/buyer/buyer-profile-completion-modal';

interface WorkspaceShellProps {
  /** Role whose routes this shell wraps; used to keep the sidebar in sync. */
  role: UserRole;
  children: React.ReactNode;
}

/**
 * Authenticated workspace shell.
 *
 * Wraps every role-scoped route with the module sidebar and enforces two rules:
 *  - an unauthenticated visitor is sent to the sign-in screen
 *  - a visitor whose account role does not own this URL is sent to their own
 *    landing route, so URLs cannot be used to reach another role's workspace
 */
export default function WorkspaceShell({ role, children }: WorkspaceShellProps) {
  const router = useRouter();
  const pathname = usePathname();
  const [mounted, setMounted] = useState<boolean>(false);

  useEffect(() => {
    setMounted(true);
  }, []);
  const {
    isLoggedIn,
    hasHydrated,
    currentRole,
    currentUserSession,
    setCurrentRole,
    setIsLoggedIn,
    setCurrentUserSession,
    showToast,
    ensureRouteData,
    initialSetupModalOpen,
  } = useApp();

  const sessionReady = mounted && hasHydrated !== false;

  const mustChangeVendorPassword =
    role === 'vendor' && currentUserSession?.passwordChangeRequired === true;
  const mustCompleteBuyerOnboarding =
    role === 'buyer' &&
    (currentUserSession?.onboardingRequired === true || currentUserSession?.passwordChangeRequired === true);
  const sessionRole = currentRole;

  // Lazy-load data needed specifically by the active route.
  useEffect(() => {
    if (sessionReady && isLoggedIn && sessionRole === role && !mustChangeVendorPassword && typeof ensureRouteData === 'function') {
      void ensureRouteData(pathname, role);
    }
  }, [sessionReady, isLoggedIn, sessionRole, role, pathname, mustChangeVendorPassword, ensureRouteData]);

  useEffect(() => {
    if (!sessionReady) return;
    if (!isLoggedIn) {
      let redirectUrl = LOGIN_ROUTE;
      if (typeof window !== 'undefined') {
        const fullPath = `${window.location.pathname || ''}${window.location.search || ''}`;
        if (fullPath && fullPath !== '/' && fullPath !== LOGIN_ROUTE && !fullPath.startsWith(`${LOGIN_ROUTE}?`)) {
          const params = new URLSearchParams(window.location.search);
          const email = params.get('email');
          const emailQuery = email ? `&email=${encodeURIComponent(email)}` : '';
          redirectUrl = `${LOGIN_ROUTE}?redirect=${encodeURIComponent(fullPath)}${emailQuery}`;
        }
      }
      router.replace(redirectUrl);
      return;
    }
    if (mustChangeVendorPassword) {
      router.replace('/vendor-first-login');
      return;
    }
    if (mustCompleteBuyerOnboarding) {
      router.replace('/buyer-first-login');
      return;
    }
    // Keep the sidebar aligned with the section actually being viewed.
    if (sessionRole !== role) {
      router.replace(ROLE_LANDING_ROUTE[sessionRole] || ROLE_LANDING_ROUTE.buyer);
    }
  }, [sessionReady, isLoggedIn, sessionRole, role, router, mustChangeVendorPassword, mustCompleteBuyerOnboarding]);

  useEffect(() => {
    if (!isLoggedIn || role !== 'vendor' || sessionRole !== 'vendor' || mustChangeVendorPassword) return;

    const heartbeat = () => {
      if (document.visibilityState !== 'hidden' && authClient.getToken()) {
        void sendVendorHeartbeat({ status: 'online' });
      }
    };
    heartbeat();
    return startVisibleInterval(heartbeat, PRESENCE_HEARTBEAT_INTERVAL_MS);
  }, [isLoggedIn, role, sessionRole, mustChangeVendorPassword]);

  const handleLogout = () => {
    if (role === 'vendor') void sendVendorHeartbeat({ status: 'offline' });
    clearSessionCache();
    const email = undefined;
    setIsLoggedIn(false);
    setCurrentUserSession(null);
    setCurrentRole('buyer');
    authClient.logout(email).catch(() => {});
    showToast(UI_STRINGS.auth.loggedOutTitle, UI_STRINGS.auth.loggedOutMessage, 'info');
    router.replace(LOGIN_ROUTE);
  };

  // Render a neutral loading shell until hydration and session restoration finish so
  // server and client HTML match without flashing a false redirect message.
  if (!sessionReady) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <LoadingState message={UI_STRINGS.loadingStates.fetching} />
      </div>
    );
  }

  // Avoid rendering another role's screens for the frame before the redirect.
  if (!isLoggedIn || sessionRole !== role || mustChangeVendorPassword || mustCompleteBuyerOnboarding) {
    return (
      <div className="min-h-[60vh] flex items-center justify-center">
        <p className="text-xs text-slate-500 dark:text-gray-400">{UI_STRINGS.auth.redirecting}</p>
      </div>
    );
  }

  return (
    <div className="flex flex-col lg:flex-row items-stretch min-h-[calc(100vh-4rem)]">
      <RoleNavigation onLogout={handleLogout} />

      <div data-testid="workspace-content" className="flex-1 min-w-0 lg:pl-[262px] overflow-x-clip">
        <div className="w-full min-w-0 px-3 sm:px-4 py-2.5 sm:py-3 pb-24">{children}</div>
      </div>

      {role === 'buyer' && <InitialSetupModal />}
      {role === 'buyer' && !initialSetupModalOpen && <BuyerProfileCompletionModal />}
      <SupportChatWidget />
    </div>
  );
}
