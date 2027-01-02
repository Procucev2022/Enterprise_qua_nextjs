import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import WorkspaceShell from '@/app/components/WorkspaceShell';
import * as storeModule from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { LOGIN_ROUTE, PRESENCE_HEARTBEAT_INTERVAL_MS, ROLE_LANDING_ROUTE } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';
import { sendVendorHeartbeat } from '@/lib/vendorPresenceClient';

jest.mock('@/lib/store');
jest.mock('@/lib/vendorPresenceClient', () => ({ sendVendorHeartbeat: jest.fn().mockResolvedValue({ success: true }) }));

const mockReplace = jest.fn();
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: jest.fn() }),
  usePathname: () => '/buyer/dashboard',
}));

jest.mock('@/lib/authClient', () => ({
  authClient: { logout: jest.fn().mockResolvedValue(undefined), getToken: () => 'jwt' },
}));

// The shell composes several heavy screens; they are not under test here.
jest.mock('@/app/components/SupportChatWidget', () => function MockSupportChatWidget() {
  return <div data-testid="support-chat" />;
});
jest.mock('@/app/buyer/initial-setup-modal', () => function MockInitialSetupModal() {
  return <div data-testid="initial-setup" />;
});
jest.mock('@/app/components/RoleNavigation', () => function MockRoleNavigation({ onLogout }: { onLogout?: () => void }) {
  return (
    <button type="button" onClick={onLogout}>
      rail-sign-out
    </button>
  );
});

describe('WorkspaceShell route guard', () => {
  const setIsLoggedIn = jest.fn();
  const setCurrentUserSession = jest.fn();
  const setCurrentRole = jest.fn();
  const showToast = jest.fn();

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'buyer',
      currentUserSession: null,
      setCurrentRole,
      setIsLoggedIn,
      setCurrentUserSession,
      showToast,
      ...overrides,
    });
  };

  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('sends a vendor heartbeat on entry and at the configured interval', () => {
    jest.useFakeTimers();
    mockStore({ isLoggedIn: true, currentRole: 'vendor' });

    const { unmount } = render(
      <WorkspaceShell role="vendor">
        <p>vendor screen</p>
      </WorkspaceShell>
    );

    expect(sendVendorHeartbeat).toHaveBeenCalledWith({ status: 'online' });
    expect(sendVendorHeartbeat).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(PRESENCE_HEARTBEAT_INTERVAL_MS);
    expect(sendVendorHeartbeat).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('skips vendor heartbeat when no active auth token is available', () => {
    const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue(null);
    mockStore({ isLoggedIn: true, currentRole: 'vendor' });

    const { unmount } = render(
      <WorkspaceShell role="vendor">
        <p>vendor screen</p>
      </WorkspaceShell>
    );

    expect(sendVendorHeartbeat).not.toHaveBeenCalled();
    unmount();
    tokenSpy.mockRestore();
  });

  it('renders the requested screen for a matching role', () => {
    mockStore({ isLoggedIn: true, currentRole: 'buyer' });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(screen.getByText('buyer screen')).toBeInTheDocument();
    expect(screen.queryAllByRole('main')).toHaveLength(0);
    const content = screen.getByTestId('workspace-content');
    expect(content.className).toContain('lg:pl-[262px]');
    expect(content.className).toContain('overflow-x-clip');
    expect(content.className).not.toContain('overflow-x-hidden');
    expect(content.className).not.toContain('overflow-y-auto');
    expect(mockReplace).not.toHaveBeenCalled();
  });

  it('sends an unauthenticated visitor to the sign-in route without rendering the screen', () => {
    mockStore({ isLoggedIn: false });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith(LOGIN_ROUTE);
    expect(screen.queryByText('buyer screen')).not.toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.auth.redirecting)).toBeInTheDocument();
  });

  it('preserves full path and email query param when redirecting unauthenticated visitor', () => {
    mockStore({ isLoggedIn: false });
    window.history.pushState({}, '', '/vendor/quotation-form?rfq=RFQ123&email=vendor%40example.com');

    render(
      <WorkspaceShell role="vendor">
        <p>screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith(
      `${LOGIN_ROUTE}?redirect=${encodeURIComponent('/vendor/quotation-form?rfq=RFQ123&email=vendor%40example.com')}&email=${encodeURIComponent('vendor@example.com')}`
    );
    window.history.pushState({}, '', '/');
  });

  it('redirects unauthenticated visitor without email query param when not present', () => {
    mockStore({ isLoggedIn: false });
    window.history.pushState({}, '', '/buyer/rfq-summary');

    render(
      <WorkspaceShell role="buyer">
        <p>screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith(
      `${LOGIN_ROUTE}?redirect=${encodeURIComponent('/buyer/rfq-summary')}`
    );
    window.history.pushState({}, '', '/');
  });

  it('sends first-login buyers to onboarding without rendering the workspace', () => {
    mockStore({
      isLoggedIn: true,
      currentRole: 'buyer',
      currentUserSession: { role: 'buyer', onboardingRequired: true },
    });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith('/buyer-first-login');
    expect(screen.queryByText('buyer screen')).not.toBeInTheDocument();
  });

  it('calls ensureRouteData when logged in and role matches', () => {
    const ensureRouteData = jest.fn();
    mockStore({
      isLoggedIn: true,
      currentRole: 'buyer',
      ensureRouteData,
    });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(ensureRouteData).toHaveBeenCalledWith('/buyer/dashboard', 'buyer');
  });

  it('redirects a vendor away from a buyer URL to their own workspace', () => {
    mockStore({ isLoggedIn: true, currentRole: 'vendor' });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.vendor);
    expect(screen.queryByText('buyer screen')).not.toBeInTheDocument();
  });

  it('sends first-login vendors to password setup without rendering the workspace', () => {
    mockStore({
      isLoggedIn: true,
      currentRole: 'vendor',
      currentUserSession: { role: 'vendor', passwordChangeRequired: true },
    });

    render(
      <WorkspaceShell role="vendor">
        <p>vendor screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith('/vendor-first-login');
    expect(screen.queryByText('vendor screen')).not.toBeInTheDocument();
    expect(sendVendorHeartbeat).not.toHaveBeenCalled();
  });

  it('mounts the initial-setup modal only inside the buyer workspace', () => {
    mockStore({ isLoggedIn: true, currentRole: 'buyer' });
    const { unmount } = render(
      <WorkspaceShell role="buyer">
        <p>screen</p>
      </WorkspaceShell>
    );
    expect(screen.getByTestId('initial-setup')).toBeInTheDocument();
    unmount();

    mockStore({ isLoggedIn: true, currentRole: 'admin' });
    render(
      <WorkspaceShell role="admin">
        <p>screen</p>
      </WorkspaceShell>
    );
    expect(screen.queryByTestId('initial-setup')).not.toBeInTheDocument();
  });

  it('clears the session and returns to sign-in when the rail signs out', () => {
    mockStore({ isLoggedIn: true, currentRole: 'buyer' });

    render(
      <WorkspaceShell role="buyer">
        <p>screen</p>
      </WorkspaceShell>
    );

    fireEvent.click(screen.getByText('rail-sign-out'));

    expect(setIsLoggedIn).toHaveBeenCalledWith(false);
    expect(setCurrentUserSession).toHaveBeenCalledWith(null);
    expect(setCurrentRole).toHaveBeenCalledWith('buyer');
    expect(authClient.logout).toHaveBeenCalled();
    expect(mockReplace).toHaveBeenCalledWith(LOGIN_ROUTE);
  });

  it('still clears local state when the server-side logout call fails', async () => {
    mockStore({ isLoggedIn: true, currentRole: 'buyer' });
    (authClient.logout as jest.Mock).mockRejectedValueOnce(new Error('offline'));

    render(
      <WorkspaceShell role="buyer">
        <p>screen</p>
      </WorkspaceShell>
    );

    fireEvent.click(screen.getByText('rail-sign-out'));

    expect(setIsLoggedIn).toHaveBeenCalledWith(false);
    expect(mockReplace).toHaveBeenCalledWith(LOGIN_ROUTE);
    // Let the rejected logout promise settle so the swallow path executes.
    await Promise.resolve();
  });

  it('marks a vendor offline before clearing their session on logout', () => {
    mockStore({ isLoggedIn: true, currentRole: 'vendor' });
    render(
      <WorkspaceShell role="vendor">
        <p>screen</p>
      </WorkspaceShell>
    );

    fireEvent.click(screen.getByText('rail-sign-out'));

    expect(sendVendorHeartbeat).toHaveBeenLastCalledWith({ status: 'offline' });
  });

  it('falls back to the buyer workspace when the session role is unrecognised', () => {
    mockStore({ isLoggedIn: true, currentRole: 'something_else' });

    render(
      <WorkspaceShell role="buyer">
        <p>buyer screen</p>
      </WorkspaceShell>
    );

    expect(mockReplace).toHaveBeenCalledWith(ROLE_LANDING_ROUTE.buyer);
  });
});
