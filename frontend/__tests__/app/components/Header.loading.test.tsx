import React from 'react';
import { render, screen, act, within } from '@testing-library/react';
import Header from '@/app/components/Header';
import * as storeModule from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { RFQ_MODES, RFQ_MODE_LABELS } from '@/lib/constants';

jest.mock('@/lib/store');

jest.mock('next/navigation', () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
  usePathname: () => '/dashboard',
}));

jest.mock('@/lib/authClient', () => ({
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

const LOADING = UI_STRINGS.loadingStates;
const UNKNOWN = UI_STRINGS.headerNav.creditBalanceUnknown;
const FREE_CREDITS_BADGE = 'header-free-credits-badge';
const TRIAL_BADGE = 'header-trial-period-badge';
const DAY_MS = 24 * 60 * 60 * 1000;

describe('Header loading states', () => {
  const mockStore = (overrides: Record<string, unknown>) => {
    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'buyer',
      setCurrentRole: jest.fn(),
      isLoggedIn: true,
      setIsLoggedIn: jest.fn(),
      theme: 'light',
      toggleTheme: jest.fn(),
      showToast: jest.fn(),
      addAuditLog: jest.fn(),
      aiFeed: [],
      activeBuyerAccount: null,
      currentUserSession: {
        id: 'usr-1',
        email: 'buyer.one@example.com',
        name: 'Test Buyer',
        role: 'buyer',
        orgId: 'org-1',
        orgName: 'Test Buyer Enterprises',
        authMethod: 'PASSWORD',
      },
      setCurrentUserSession: jest.fn(),
      remainingFreeRFQs: null,
      activeSubscription: null,
      vendorFreeCreditsRemaining: null,
      vendorSubscription: 'connect',
      isLoadingActiveBuyerAccount: false,
      isLoadingVendorCredits: false,
      ...overrides,
    });
  };

  /** Renders the header and lets the notification bell's first read settle inside act. */
  const renderHeader = async (overrides: Record<string, unknown> = {}) => {
    mockStore(overrides);
    const utils = render(<Header />);
    await act(async () => {});
    return utils;
  };

  const vendorCreditsBadge = (title: string) => screen.getAllByTitle(title)[0];

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('buyer plan and credits badge', () => {
    it('shows a loading badge, not an unknown balance, a trial or a plan, while the account loads', async () => {
      await renderHeader({ isLoadingActiveBuyerAccount: true, activeSubscription: 'version_1', remainingFreeRFQs: 4 });

      expect(screen.getByRole('img', { name: LOADING.messages.subscription })).toBeInTheDocument();
      // The badge (the first element with the title) also says so in text.
      expect(screen.getAllByTitle(LOADING.messages.subscription)[0]).toHaveTextContent(LOADING.value);
      expect(screen.queryByTestId(FREE_CREDITS_BADGE)).not.toBeInTheDocument();
      expect(screen.queryByTestId(TRIAL_BADGE)).not.toBeInTheDocument();
      expect(screen.queryByText(RFQ_MODE_LABELS[RFQ_MODES.MODE_1])).not.toBeInTheDocument();
    });

    it('shows the "not reported" balance once the account has loaded without one', async () => {
      await renderHeader();

      const badge = screen.getByTestId(FREE_CREDITS_BADGE);
      expect(badge).toHaveTextContent(UNKNOWN);
      expect(screen.queryByRole('img', { name: LOADING.messages.subscription })).not.toBeInTheDocument();
    });

    it('shows the remaining credits once the account has loaded', async () => {
      await renderHeader({ activeSubscription: 'free_trial', remainingFreeRFQs: 3 });

      expect(within(screen.getByTestId(FREE_CREDITS_BADGE)).getByText(/3/)).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: LOADING.messages.subscription })).not.toBeInTheDocument();
    });

    it('shows the trial badge once a trial account has loaded', async () => {
      await renderHeader({
        activeBuyerAccount: {
          organizationName: 'Trial Co',
          trialActive: true,
          trialEndDate: new Date(Date.now() + 5 * DAY_MS).toISOString(),
        },
      });

      expect(screen.getByTestId(TRIAL_BADGE)).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: LOADING.messages.subscription })).not.toBeInTheDocument();
    });
  });

  describe('vendor RFQ credits badge', () => {
    it('shows a spinner in the neutral style while the first balance loads', async () => {
      await renderHeader({ currentRole: 'vendor', isLoadingVendorCredits: true });

      const badge = vendorCreditsBadge(LOADING.messages.credits);
      expect(within(badge).getByRole('img', { name: LOADING.messages.credits })).toBeInTheDocument();
      expect(badge).toHaveClass('bg-emerald-50/80');
      expect(badge).not.toHaveClass('bg-rose-50/80');
      expect(within(badge).queryByText(UNKNOWN)).not.toBeInTheDocument();
    });

    it('shows the "not reported" dash once loading ends without a balance', async () => {
      await renderHeader({ currentRole: 'vendor' });

      expect(screen.getByText(UNKNOWN)).toBeInTheDocument();
      expect(screen.queryByRole('img', { name: LOADING.messages.credits })).not.toBeInTheDocument();
      expect(screen.queryByTitle(LOADING.messages.credits)).not.toBeInTheDocument();
    });

    it('shows a loaded zero balance in the exhausted style', async () => {
      await renderHeader({ currentRole: 'vendor', vendorFreeCreditsRemaining: 0 });

      const value = screen.getByText('0');
      expect(value).toHaveClass('bg-rose-600');
      expect(screen.queryByRole('img', { name: LOADING.messages.credits })).not.toBeInTheDocument();
    });

    it('keeps a loaded balance on screen while it is refreshed', async () => {
      await renderHeader({ currentRole: 'vendor', isLoadingVendorCredits: true, vendorFreeCreditsRemaining: 4 });

      const value = screen.getByText('4');
      expect(value).toHaveClass('bg-emerald-600');
      expect(screen.queryByRole('img', { name: LOADING.messages.credits })).not.toBeInTheDocument();
    });
  });
});
