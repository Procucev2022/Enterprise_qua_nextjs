import React from 'react';
import { render, screen, fireEvent, act } from '@testing-library/react';
import Header, { formatSessionCountdown } from '@/app/components/Header';
import * as storeModule from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { authClient } from '@/lib/authClient';

jest.mock('@/lib/store');

const mockReplace = jest.fn();
const mockPush = jest.fn();
let mockCurrentPath = '/login';
jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mockReplace, push: mockPush }),
  usePathname: () => mockCurrentPath,
}));

jest.mock('@/lib/authClient', () => ({
  // getToken is reached through NotificationBell/notificationClient (exercised in
  // NotificationBell.test.tsx; here it only needs a quiet transport so Header
  // renders). changePassword is reached through the Account & Security panel the
  // header renders in its overlay — no test here submits that form, but the
  // module has to expose it so the panel can import it.
  authClient: {
    logout: jest.fn().mockResolvedValue(undefined),
    getToken: jest.fn().mockReturnValue(null),
    changePassword: jest.fn().mockResolvedValue({ success: true }),
  },
}));

jest.mock('@/lib/notificationClient', () => ({
  fetchNotifications: jest.fn().mockResolvedValue({ success: true, notifications: [], unreadCount: 0 }),
  markNotificationRead: jest.fn().mockResolvedValue(true),
  markAllNotificationsRead: jest.fn().mockResolvedValue(true),
}));

const mockToggleThemeSignedOut = jest.fn();

describe('Header', () => {
  const mockSetCurrentRole = jest.fn();
  const mockSetIsLoggedIn = jest.fn();
  const mockSetCurrentMode = jest.fn();
  const mockSetVendorSubscription = jest.fn();
  const mockToggleTheme = jest.fn();
  const mockShowToast = jest.fn();
  const mockAddAuditLog = jest.fn();
  const mockSetCurrentUserSession = jest.fn();

  beforeEach(() => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      setCurrentRole: mockSetCurrentRole,
      isLoggedIn: true,
      setIsLoggedIn: mockSetIsLoggedIn,
      currentMode: 'mode_1',
      setCurrentMode: mockSetCurrentMode,
      vendorSubscription: 'connect',
      setVendorSubscription: mockSetVendorSubscription,
      vendorRfqDownloadsUsed: 5,
      aiFeed: [
        { id: '1', title: 'Auto Chaser Alert', message: 'Sent WhatsApp', timestamp: '10:00', type: 'whatsapp' },
        { id: '2', title: 'Voice SIP Call', message: 'Connected', timestamp: '10:05', type: 'call' },
        { id: '3', title: 'SMS Notice', message: 'Delivered', timestamp: '10:10', type: 'sms' },
        { id: '4', title: 'System Feed', message: 'Ingestion done', timestamp: '10:15', type: 'scoring' },
      ],
      theme: 'light',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      // version_3 here so the default fixture used by mode-switching-mechanics
      // tests below isn't itself restricted by the entitlement gate — that
      // gate has its own dedicated test with an explicit free_trial fixture.
      activeBuyerAccount: { organizationName: 'Tata Motors', subscriptionPlan: 'version_3' },
      activeSubscription: undefined,
      currentUserSession: {
        id: 'usr-1',
        email: 'buyer.one@example.com',
        name: 'Test Buyer',
        role: 'buyer',
        orgId: 'org-1',
        orgName: 'Test Buyer Enterprises',
        authMethod: 'PASSWORD',
      },
      setCurrentUserSession: mockSetCurrentUserSession,
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('renders logged out state when isLoggedIn is false and handles theme toggling in light/dark', () => {
    mockCurrentPath = '/login';
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: false,
      theme: 'light',
      toggleTheme: mockToggleTheme,
    });
    const { unmount } = render(<Header />);
    expect(screen.getByText('QUA AI 2.0')).toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();
    unmount();

    mockCurrentPath = '/vendors';
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: false,
      theme: 'dark',
      toggleTheme: mockToggleTheme,
    });

    const { unmount: unmountVendors } = render(<Header />);
    expect(screen.getByText('QUA AI 2.0')).toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.headerNav.signIn)).toBeInTheDocument();
    expect(screen.getByText('Need Support?')).toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();

    const themeBtn = screen.getByTitle('Switch to Light Mode');
    fireEvent.click(themeBtn);
    expect(mockToggleTheme).toHaveBeenCalled();
    unmountVendors();
    mockCurrentPath = '/login';
  });

  // The buyer/CM "Sourcing Mode" and vendor "Access Tier" header
  // quick-switchers were removed entirely (not gated, removed) — sourcing
  // mode is now only ever chosen per-RFQ in the creation modal, and vendor
  // tier changes only ever happen through the real, payment-gated
  // vendor-subscription screen. This test asserts the pill/dropdown is gone
  // for both roles rather than testing switch behavior that no longer exists.
  it('renders Vendor Directory in header for category_manager but hides it for buyer and vendor', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'category_manager',
      isLoggedIn: true,
      currentUserSession: {
        id: 'cm-1',
        email: 'cm@procucev.com',
        role: 'category_manager',
        orgName: 'Procucev Category Team',
      },
      aiFeed: [],
      theme: 'light',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      setCurrentUserSession: mockSetCurrentUserSession,
    });

    const { rerender } = render(<Header />);
    expect(screen.getByText(UI_STRINGS.headerNav.vendorDirectory)).toBeInTheDocument();

    mockCurrentPath = '/category-manager/vendor-console';
    rerender(<Header />);
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();
    mockCurrentPath = '/login';

    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      isLoggedIn: true,
      currentUserSession: {
        id: 'b-1',
        email: 'buyer@example.com',
        role: 'buyer',
        orgName: 'Buyer Org',
      },
      aiFeed: [],
      theme: 'light',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      setCurrentUserSession: mockSetCurrentUserSession,
      activeBuyerAccount: { organizationName: 'Buyer Org', subscriptionPlan: 'version_3' },
    });

    rerender(<Header />);
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'vendor',
      isLoggedIn: true,
      currentUserSession: {
        id: 'v-1',
        email: 'vendor@example.com',
        role: 'vendor',
        orgName: 'Vendor Org',
      },
      aiFeed: [],
      theme: 'light',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      setCurrentUserSession: mockSetCurrentUserSession,
    });

    rerender(<Header />);
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'admin',
      isLoggedIn: true,
      currentUserSession: {
        id: 'adm-1',
        email: 'admin@procucev.com',
        role: 'admin',
        orgName: 'Procucev Admin',
      },
      aiFeed: [],
      theme: 'light',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      setCurrentUserSession: mockSetCurrentUserSession,
    });

    rerender(<Header />);
    expect(screen.getByText(UI_STRINGS.headerNav.vendorDirectory)).toBeInTheDocument();

    mockCurrentPath = '/admin/vendor-console';
    rerender(<Header />);
    expect(screen.queryByText(UI_STRINGS.headerNav.vendorDirectory)).not.toBeInTheDocument();
    mockCurrentPath = '/login';
  });

  it('renders no sourcing-mode or vendor-tier quick-switcher for either role', () => {
    const { rerender } = render(<Header />);
    expect(screen.queryByTitle('Switch Sourcing Mode')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Vendor Subscription Access Model')).not.toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'vendor',
      setCurrentRole: mockSetCurrentRole,
      isLoggedIn: true,
      setIsLoggedIn: mockSetIsLoggedIn,
      aiFeed: [],
      theme: 'dark',
      toggleTheme: mockToggleTheme,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      activeBuyerAccount: null,
    });
    rerender(<Header />);
    expect(screen.queryByTitle('Switch Sourcing Mode')).not.toBeInTheDocument();
    expect(screen.queryByTitle('Vendor Subscription Access Model')).not.toBeInTheDocument();
  });

  it('shows only the server-reported remaining sourcing credits for a buyer on the free trial', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...(storeModule.useApp as jest.Mock)(),
      currentRole: 'buyer',
      activeBuyerAccount: { organizationName: 'Tata Motors', subscriptionPlan: 'free_trial' },
      activeSubscription: 'free_trial',
      remainingFreeRFQs: 3,
    });
    render(<Header />);
    expect(screen.getByText('Free RFQ Credits: 3')).toBeInTheDocument();
    // The server does not report the allowance, so no total or used figure is shown.
    expect(screen.queryByText(/^Total:/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^Used:/)).not.toBeInTheDocument();
  });

  it('shows 0 credits instead of a sourcing balance the server has not reported', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...(storeModule.useApp as jest.Mock)(),
      currentRole: 'buyer',
      activeBuyerAccount: { organizationName: 'Tata Motors', subscriptionPlan: 'free_trial' },
      activeSubscription: 'free_trial',
      remainingFreeRFQs: null,
    });
    render(<Header />);
    expect(screen.getByText('Free RFQ Credits: 0')).toBeInTheDocument();
    expect(screen.queryByText('Free RFQ Credits: 5')).not.toBeInTheDocument();
  });

  it('renders active plan badge when buyer is subscribed to a paid plan', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...(storeModule.useApp as jest.Mock)(),
      currentRole: 'buyer',
      activeBuyerAccount: { organizationName: 'Tata Motors', subscriptionPlan: 'version_1' },
      activeSubscription: 'version_1',
      remainingFreeRFQs: 0,
    });
    render(<Header />);
    expect(screen.queryByTestId('header-free-credits-badge')).not.toBeInTheDocument();
    expect(screen.getByText('Active Plan:')).toBeInTheDocument();
    expect(screen.getByText('Mode 1')).toBeInTheDocument();
  });

  it('renders the notification bell, opening the buyer notification inbox', async () => {
    render(<Header />);

    const bellBtn = screen.getByRole('button', { name: 'Notifications' });
    fireEvent.click(bellBtn);

    // A buyer sees their real notification inbox (empty in this mock), not the
    // AI chaser feed.
    expect(await screen.findByText('You have no notifications yet.')).toBeInTheDocument();
  });

  it('shows only the signed-in account details, with no demo persona switcher', () => {
    render(<Header />);

    fireEvent.click(screen.getByTitle('Signed-in account details'));

    // Real values from the verified session record
    expect(screen.getAllByText('Test Buyer').length).toBeGreaterThan(0);
    expect(screen.getByText('buyer.one@example.com')).toBeInTheDocument();
    expect(screen.queryByText('Password verified')).not.toBeInTheDocument();
    expect(screen.queryByText('Email OTP verified')).not.toBeInTheDocument();
    expect(screen.queryByText('Active Workspace')).not.toBeInTheDocument();
    expect(screen.queryByText(/modules/i)).not.toBeInTheDocument();
    // Initials are derived from the real name
    expect(screen.getAllByText('TB').length).toBeGreaterThan(0);

    // The hardcoded demo identities and the switcher are gone
    expect(screen.queryByText('Switch Active User / Demo Persona')).not.toBeInTheDocument();
    expect(screen.queryByText('Rajesh Sharma')).not.toBeInTheDocument();
    expect(screen.queryByText('Priya Sen')).not.toBeInTheDocument();
    expect(screen.queryByText('Arun Mehta')).not.toBeInTheDocument();
    expect(screen.queryByText('Rajesh Nair')).not.toBeInTheDocument();
  });

  it('shows the organisation from the session, not an unrelated directory account', () => {
    // activeBuyerAccount here is a different company (Tata Motors) that does not
    // belong to the signed-in user, so it must never be labelled as their org.
    render(<Header />);

    fireEvent.click(screen.getByTitle('Signed-in account details'));

    expect(screen.getAllByText('Test Buyer Enterprises').length).toBeGreaterThan(0);
    expect(screen.queryByText('Tata Motors')).not.toBeInTheDocument();
  });

  it('uses the aligned buyer account only when its email matches the session', () => {
    const base = (storeModule.useApp as jest.Mock)();
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      currentUserSession: { ...base.currentUserSession, orgName: '' },
      activeBuyerAccount: {
        organizationName: 'Test Buyer Enterprises',
        corporateEmail: 'buyer.one@example.com',
      },
    });

    render(<Header />);
    fireEvent.click(screen.getByTitle('Signed-in account details'));

    expect(screen.getAllByText('Test Buyer Enterprises').length).toBeGreaterThan(0);
  });

  it('shows no organisation when neither the session nor a matching account has one', () => {
    const base = (storeModule.useApp as jest.Mock)();
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      currentUserSession: { ...base.currentUserSession, orgName: '' },
      activeBuyerAccount: {
        organizationName: 'Tata Motors',
        corporateEmail: 'someone.else@tatamotors.com',
      },
    });

    render(<Header />);
    fireEvent.click(screen.getByTitle('Signed-in account details'));

    expect(screen.queryByText('Tata Motors')).not.toBeInTheDocument();
  });

  it('clears the session and returns to the sign-in route on logout', () => {
    render(<Header />);

    fireEvent.click(screen.getByTitle('Signed-in account details'));
    fireEvent.click(screen.getByText('Logout'));

    expect(mockSetIsLoggedIn).toHaveBeenCalledWith(false);
    expect(mockSetCurrentUserSession).toHaveBeenCalledWith(null);
    expect(mockReplace).toHaveBeenCalledWith('/login');
  });

  // Buyers reach these forms as Section 4 of /buyer/profile, so offering the
  // overlay as well would give the same settings two homes.
  it('omits the account overlay for buyers, who manage it on their profile page', () => {
    render(<Header />);

    fireEvent.click(screen.getByTitle('Signed-in account details'));

    expect(screen.queryByText(UI_STRINGS.accountSecurity.menuLabel)).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.accountSecurity.panelTitle)).not.toBeInTheDocument();
  });

  // Internal roles (category manager, admin) have no self-service profile page,
  // so the security overlay stays reachable for them.
  it('opens the account overlay for internal roles without a profile page and closes it from both controls', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...(storeModule.useApp as jest.Mock)(),
      currentRole: 'category_manager',
    });

    render(<Header />);

    const profileBtn = screen.getByTitle('Signed-in account details');
    fireEvent.click(profileBtn);
    expect(screen.queryByRole('button', { name: UI_STRINGS.headerNav.profile })).not.toBeInTheDocument();
    fireEvent.click(screen.getByText(UI_STRINGS.accountSecurity.menuLabel));

    // The overlay supplies the chrome; the forms come from AccountSecurityPanel,
    // which is covered by its own suite.
    expect(screen.getByText(UI_STRINGS.accountSecurity.panelTitle)).toBeInTheDocument();
    expect(
      screen.getByPlaceholderText(UI_STRINGS.accountSecurity.newPasswordPlaceholder)
    ).toBeInTheDocument();

    // Close from the header ✕.
    fireEvent.click(screen.getByText('✕'));
    expect(screen.queryByText(UI_STRINGS.accountSecurity.panelTitle)).not.toBeInTheDocument();

    // Reopen and close from the footer button.
    fireEvent.click(profileBtn);
    fireEvent.click(screen.getByText(UI_STRINGS.accountSecurity.menuLabel));
    fireEvent.click(screen.getByText(UI_STRINGS.accountSecurity.closeAction));
    expect(screen.queryByText(UI_STRINGS.accountSecurity.panelTitle)).not.toBeInTheDocument();
  });
});

// ==============================================================================
// SESSION IDENTITY IN THE HEADER
// ==============================================================================
// Everything the header shows about the signed-in account comes from the session
// claims, so the cases with a partial session matter: an account with no display
// name has to fall back to the login email rather than showing a blank chip, and
// signing out has to work whether or not an email was recorded.
// ==============================================================================

describe('Header session identity', () => {
  const baseStore = () => ({
    currentRole: 'buyer',
    setCurrentRole: jest.fn(),
    isLoggedIn: true,
    setIsLoggedIn: jest.fn(),
    currentMode: 'mode_1',
    setCurrentMode: jest.fn(),
    vendorSubscription: 'connect',
    setVendorSubscription: jest.fn(),
    vendorRfqDownloadsUsed: 5,
    aiFeed: [],
    theme: 'light',
    toggleTheme: jest.fn(),
    showToast: jest.fn(),
    addAuditLog: jest.fn(),
    activeBuyerAccount: null,
    currentUserSession: null,
    setCurrentUserSession: jest.fn(),
  });

  const mountWith = (overrides: Record<string, unknown>) => {
    (storeModule.useApp as jest.Mock).mockReturnValue({ ...baseStore(), ...overrides });
    return render(<Header />);
  };

  const openProfile = () => fireEvent.click(screen.getByTitle('Signed-in account details'));

  afterEach(() => {
    jest.clearAllMocks();
  });

  // A one-word account name has no surname to take a second initial from.
  it('derives two initials from a single-word account name', () => {
    mountWith({
      currentUserSession: {
        id: 'u1',
        email: 'asha@example.com',
        name: 'Asha',
        role: 'buyer',
        orgId: 'o1',
        orgName: 'Procucev',
      },
    });

    expect(screen.getAllByText('AS').length).toBeGreaterThan(0);
  });

  it('falls back to the login email when the account has no display name', () => {
    mountWith({
      currentUserSession: {
        id: 'u1',
        email: 'buyer@procucev.com',
        name: '',
        role: 'buyer',
        orgId: 'o1',
        orgName: 'Procucev',
      },
    });
    openProfile();
    // Shown on the trigger and again on the persona card inside the popover.
    // The same fallback is asserted for the Account & Security form in that
    // component's own suite.
    expect(screen.getAllByText('buyer@procucev.com').length).toBeGreaterThan(1);
  });

  it('routes to the self-service profile page for buyer and vendor and omits security overlay', () => {
    const { unmount } = mountWith({
      currentRole: 'buyer',
      currentUserSession: {
        id: 'u1',
        email: 'buyer@procucev.com',
        name: 'Procucev Buyer',
        role: 'buyer',
        orgId: 'o1',
        orgName: 'Procucev',
        authMethod: 'EMAIL_OTP',
      },
    });
    openProfile();

    expect(screen.queryByText('Email OTP verified')).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.accountSecurity.menuLabel)).not.toBeInTheDocument();
    const buyerProfileBtn = screen.getByRole('button', { name: UI_STRINGS.headerNav.profile });
    expect(buyerProfileBtn).toHaveAttribute('title', UI_STRINGS.headerNav.openProfileTitle);
    fireEvent.click(buyerProfileBtn);
    expect(mockPush).toHaveBeenCalledWith('/buyer/profile');
    expect(screen.queryByText('User Name (Login ID):')).not.toBeInTheDocument();
    unmount();

    mountWith({
      currentRole: 'vendor',
      currentUserSession: {
        id: 'v1',
        email: 'vendor@procucev.com',
        name: 'Vendor Partner',
        role: 'vendor',
        orgId: 'o2',
        orgName: 'Vendor Corp',
      },
    });
    openProfile();
    expect(screen.queryByText(UI_STRINGS.accountSecurity.menuLabel)).not.toBeInTheDocument();
    const vendorProfileBtn = screen.getByRole('button', { name: UI_STRINGS.headerNav.profile });
    fireEvent.click(vendorProfileBtn);
    expect(mockPush).toHaveBeenCalledWith('/vendor/vendor-profile');
  });

  // The session can be gone by the time the buyer presses Logout, and the
  // audit entry and the API call both have to cope with that.
  it('signs out even when no session email was recorded', () => {
    const setIsLoggedIn = jest.fn();
    const addAuditLog = jest.fn();
    mountWith({ currentUserSession: null, setIsLoggedIn, addAuditLog });
    openProfile();

    fireEvent.click(screen.getByText(/Logout/i));

    expect(addAuditLog).toHaveBeenCalledWith('User logged out of session');
    expect(setIsLoggedIn).toHaveBeenCalledWith(false);
    expect(mockReplace).toHaveBeenCalled();
  });

  // The local session is already cleared by then, so a failed server-side logout
  // must not surface as an unhandled rejection.
  it('completes the sign-out when the logout call is rejected', async () => {
    const { authClient } = jest.requireMock('@/lib/authClient');
    authClient.logout.mockRejectedValueOnce(new Error('offline'));
    const setIsLoggedIn = jest.fn();
    mountWith({ setIsLoggedIn });
    openProfile();

    fireEvent.click(screen.getByText(/Logout/i));

    expect(setIsLoggedIn).toHaveBeenCalledWith(false);
    await Promise.resolve();
  });
});

describe('Header theme control while signed out', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  it('offers dark mode and labels the current one as light', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: false,
      theme: 'light',
      toggleTheme: mockToggleThemeSignedOut,
    });

    render(<Header />);

    expect(screen.getByTitle('Switch to Dark Mode')).toBeInTheDocument();
    expect(screen.getByText('Light')).toBeInTheDocument();

    fireEvent.click(screen.getByTitle('Switch to Dark Mode'));
    expect(mockToggleThemeSignedOut).toHaveBeenCalled();
  });
});

describe('Header Session Timer and Auto Logout', () => {
  const mockSetIsLoggedIn = jest.fn();
  const mockSetCurrentUserSession = jest.fn();
  const mockSetCurrentRole = jest.fn();
  const mockShowToast = jest.fn();
  const mockAddAuditLog = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    localStorage.clear();
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'buyer',
      setIsLoggedIn: mockSetIsLoggedIn,
      setCurrentRole: mockSetCurrentRole,
      setCurrentUserSession: mockSetCurrentUserSession,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      currentUserSession: { email: 'buyer@procucev.com', name: 'Buyer User' },
    });
  });

  afterEach(() => {
    jest.clearAllTimers();
  });

  it('hides session timer badge for buyer dashboard', () => {
    render(<Header />);
    expect(screen.queryByTestId('header-session-timer')).not.toBeInTheDocument();
  });

  it('hides session timer badge for vendor dashboard', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'vendor',
      setIsLoggedIn: mockSetIsLoggedIn,
      setCurrentRole: mockSetCurrentRole,
      setCurrentUserSession: mockSetCurrentUserSession,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
      vendorFreeCreditsRemaining: 3,
    });
    render(<Header />);
    expect(screen.queryByTestId('header-session-timer')).not.toBeInTheDocument();
  });

  it('renders session timer badge and extends session by 3 hours for category manager dashboard', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'category_manager',
      setIsLoggedIn: mockSetIsLoggedIn,
      setCurrentRole: mockSetCurrentRole,
      setCurrentUserSession: mockSetCurrentUserSession,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
    });
    render(<Header />);
    const timer = screen.getByTestId('header-session-timer');
    expect(timer).toBeInTheDocument();
    fireEvent.click(timer);
    expect(screen.getByTestId('header-session-timer')).toHaveTextContent('03:00:00');
    expect(mockShowToast).not.toHaveBeenCalled();
  });

  it('hides session timer badge for admin and auto-logs out after 3 hours (not 30 minutes)', () => {
    jest.useFakeTimers();
    try {
      const start = Date.now();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        isLoggedIn: true,
        currentRole: 'admin',
        setIsLoggedIn: mockSetIsLoggedIn,
        setCurrentRole: mockSetCurrentRole,
        setCurrentUserSession: mockSetCurrentUserSession,
        showToast: mockShowToast,
        addAuditLog: mockAddAuditLog,
      });
      render(<Header />);
      expect(screen.queryByTestId('header-session-timer')).not.toBeInTheDocument();

      // Still logged in after the old 30-minute timeout
      jest.setSystemTime(start + 30 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSetIsLoggedIn).not.toHaveBeenCalled();

      // Auto-logs out at 3 hours
      jest.setSystemTime(start + 3 * 60 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSetIsLoggedIn).toHaveBeenCalledWith(false);
      expect(mockSetCurrentUserSession).toHaveBeenCalledWith(null);
      expect(mockShowToast).toHaveBeenCalledWith(
        'Session Expired',
        expect.stringContaining('logged out automatically'),
        'warning'
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('triggers auto logout for buyer after 10 minutes of inactivity and resets on activity', () => {
    jest.useFakeTimers();
    try {
      const start = Date.now();
      render(<Header />);

      // Still logged in after the old 5-minute timeout
      jest.setSystemTime(start + 5 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSetIsLoggedIn).not.toHaveBeenCalled();

      // User activity resets the 10-minute inactivity countdown (with 1s throttle)
      fireEvent.mouseDown(window);
      fireEvent.mouseDown(window);

      // Still logged in at the original 10-minute mark because activity extended the idle window
      jest.setSystemTime(start + 10 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSetIsLoggedIn).not.toHaveBeenCalled();

      // Auto-logs out 10 minutes after the last activity
      jest.setSystemTime(start + 15 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      expect(mockSetIsLoggedIn).toHaveBeenCalledWith(false);
      expect(mockSetCurrentUserSession).toHaveBeenCalledWith(null);
      expect(mockShowToast).toHaveBeenCalledWith(
        'Session Expired',
        expect.stringContaining('logged out automatically'),
        'warning'
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('triggers auto logout for vendor after 10 minutes of inactivity (not 5 minutes)', () => {
    jest.useFakeTimers();
    try {
      const start = Date.now();
      (storeModule.useApp as jest.Mock).mockReturnValue({
        isLoggedIn: true,
        currentRole: 'vendor',
        setIsLoggedIn: mockSetIsLoggedIn,
        setCurrentRole: mockSetCurrentRole,
        setCurrentUserSession: mockSetCurrentUserSession,
        showToast: mockShowToast,
        addAuditLog: mockAddAuditLog,
        vendorFreeCreditsRemaining: 3,
      });
      render(<Header />);

      // Still logged in after the old 5-minute timeout
      jest.setSystemTime(start + 5 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(mockSetIsLoggedIn).not.toHaveBeenCalled();

      // Fast-forward past the 10-minute vendor inactivity window
      jest.setSystemTime(start + 10 * 60 * 1000);
      act(() => {
        jest.advanceTimersByTime(1000);
      });

      expect(mockSetIsLoggedIn).toHaveBeenCalledWith(false);
      expect(mockSetCurrentUserSession).toHaveBeenCalledWith(null);
      expect(mockShowToast).toHaveBeenCalledWith(
        'Session Expired',
        expect.stringContaining('logged out automatically'),
        'warning'
      );
    } finally {
      jest.useRealTimers();
    }
  });

  it('covers active plan versions, vendor zero credits, and modal backdrop click', () => {
    // 1. formatSessionCountdown helper directly
    expect(formatSessionCountdown(3665)).toBe('01:01:05');
    expect(formatSessionCountdown(0)).toBe('00:00');

    // 2. version_1, version_2, version_3, and unlimited active plan
    const base = (storeModule.useApp as jest.Mock)();
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'buyer',
      activeSubscription: 'version_1',
    });
    const { rerender } = render(<Header />);
    expect(screen.getByText('Mode 1')).toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'buyer',
      activeSubscription: 'version_2',
    });
    rerender(<Header />);
    expect(screen.getByText('Mode 2')).toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'buyer',
      activeSubscription: 'version_3',
    });
    rerender(<Header />);
    expect(screen.getByText('Mode 3')).toBeInTheDocument();

    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'buyer',
      activeSubscription: 'unlimited',
    });
    rerender(<Header />);
    expect(screen.getByText('Mode 3')).toBeInTheDocument();

    // 3. Vendor with 0 credits, then credits not loaded yet
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'vendor',
      vendorFreeCreditsRemaining: 0,
    });
    rerender(<Header />);
    expect(screen.getByText('0')).toBeInTheDocument();
    fireEvent.click(screen.getByText('0'));
    expect(mockPush).toHaveBeenCalledWith('/vendor/billing-history?tab=credits');

    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'vendor',
      vendorFreeCreditsRemaining: undefined,
    });
    rerender(<Header />);
    // Not reported once loading has finished: the "unknown" dash, not a made-up balance.
    expect(screen.getByText(UI_STRINGS.headerNav.creditBalanceUnknown)).toBeInTheDocument();

    // 4. Admin role opening account modal and closing via backdrop click
    (storeModule.useApp as jest.Mock).mockReturnValue({
      ...base,
      isLoggedIn: true,
      currentRole: 'admin',
    });
    rerender(<Header />);
    fireEvent.click(screen.getByTitle('Signed-in account details'));
    fireEvent.click(screen.getByText(UI_STRINGS.accountSecurity.menuLabel));

    const dialog = screen.getByRole('dialog');
    expect(dialog).toBeInTheDocument();

    // Click inside modal content should not close it
    fireEvent.click(screen.getByText(UI_STRINGS.accountSecurity.panelTitle));
    expect(screen.getByRole('dialog')).toBeInTheDocument();

    // Click backdrop closes it
    fireEvent.click(dialog);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Top-right user/buyer profile dropdown closes when clicking outside
    fireEvent.click(screen.getByTitle('Signed-in account details'));
    expect(screen.getByText('Logout')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Logout')).not.toBeInTheDocument();
  });

  it('covers session timer keydown events and warning color intervals', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'category_manager',
      setIsLoggedIn: mockSetIsLoggedIn,
      setCurrentRole: mockSetCurrentRole,
      setCurrentUserSession: mockSetCurrentUserSession,
      showToast: mockShowToast,
      addAuditLog: mockAddAuditLog,
    });
    jest.useFakeTimers();
    const start = Date.now();
    render(<Header />);

    // Advance to 2 minutes left (amber warning interval <= 300s)
    jest.setSystemTime(start + (3 * 60 * 60 - 121) * 1000);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    let timer = screen.getByTestId('header-session-timer');
    expect(timer.className).toContain('text-amber');

    // Advance to 30 seconds left (rose critical interval <= 60s)
    jest.setSystemTime(start + (3 * 60 * 60 - 31) * 1000);
    act(() => {
      jest.advanceTimersByTime(1000);
    });
    timer = screen.getByTestId('header-session-timer');
    expect(timer.className).toContain('text-rose');

    // Enter resets the category manager countdown to 3 hours; no toast claims a server extension.
    fireEvent.keyDown(timer, { key: 'Enter' });
    expect(screen.getByTestId('header-session-timer')).toHaveTextContent('03:00:00');
    expect(mockShowToast).not.toHaveBeenCalled();

    fireEvent.keyDown(timer, { key: ' ' });
    expect(mockShowToast).not.toHaveBeenCalled();

    fireEvent.keyDown(timer, { key: 'Tab' });
    expect(mockShowToast).not.toHaveBeenCalled();

    // Auto logout where logout rejects to cover catch callback (func 13)
    (authClient.logout as jest.Mock).mockRejectedValueOnce(new Error('Logout network error'));
    jest.setSystemTime(Date.now() + 3 * 60 * 60 * 1000);
    act(() => {
      jest.advanceTimersByTime(1000);
    });

    jest.useRealTimers();
  });

  it('pins the header to the viewport top with opaque bg, pinned logo slot, and scrollable right controls track', () => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      isLoggedIn: true,
      currentRole: 'vendor',
      theme: 'light',
      toggleTheme: jest.fn(),
      showToast: jest.fn(),
      addAuditLog: jest.fn(),
      setIsLoggedIn: jest.fn(),
      setCurrentUserSession: jest.fn(),
      setCurrentRole: jest.fn(),
      currentUserSession: { id: 'v1', email: 'v@test.com', name: 'Vendor', role: 'vendor', orgName: 'Acme' },
      vendorFreeCreditsRemaining: 10,
      vendorIsUnlimited: false,
      vendorSubscription: 'free',
    });

    const { container } = render(<Header />);
    const header = container.querySelector('header') as HTMLElement;
    expect(header.className).toContain('fixed');
    expect(header.className).toContain('top-0');
    expect(header.className).toContain('left-0');
    expect(header.className).toContain('right-0');
    expect(header.className).toContain('z-50');
    expect(header.className).toContain('h-16');
    expect(header.className).toContain('bg-white');
    expect(header.className).not.toContain('bg-white/95');
    expect(header.className).not.toContain('backdrop-blur-xl');

    const innerRow = header.firstElementChild as HTMLElement;
    const logoSlot = innerRow.children[0] as HTMLElement;
    const scrollTrack = innerRow.children[1] as HTMLElement;

    // Logo sits in a non-scrolling shrink-0 slot completely outside the horizontal scroll track
    expect(logoSlot.className).toContain('shrink-0');
    expect(logoSlot.className).toContain('min-w-max');
    const procucevLogo = screen.getByAltText('Procucev Logo');
    expect(logoSlot.contains(procucevLogo)).toBe(true);
    expect(scrollTrack.contains(procucevLogo)).toBe(false);
    expect(procucevLogo.className).toContain('h-8');
    expect(procucevLogo.className).toContain('sm:h-9');

    // Right controls (starting with QUA AI 2.0) scroll horizontally without clipping the logo
    expect(scrollTrack.className).toContain('overflow-x-auto');
    expect(scrollTrack.className).toContain('overflow-y-hidden');
    expect(scrollTrack.contains(screen.getByText('QUA AI 2.0'))).toBe(true);

    fireEvent.click(screen.getByTitle('Signed-in account details'));
    const popoverText = screen.getByText('Organization:');
    expect(scrollTrack.contains(popoverText)).toBe(false);
    const popover = popoverText.closest('.fixed') as HTMLElement;
    expect(popover).not.toBeNull();
    expect(popover.className).toContain('z-[60]');
    fireEvent.mouseDown(popoverText);
    expect(screen.getByText('Organization:')).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByText('Organization:')).not.toBeInTheDocument();
  });
});
