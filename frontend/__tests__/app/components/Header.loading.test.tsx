import React from 'react';
import { render, screen, act, within, cleanup } from '@testing-library/react';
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

    it('shows Free RFQ Credits: 0 once the account has loaded without a balance', async () => {
      await renderHeader();

      const badge = screen.getByTestId(FREE_CREDITS_BADGE);
      expect(badge).toHaveTextContent('Free RFQ Credits: 0');
      expect(screen.queryByRole('img', { name: LOADING.messages.subscription })).not.toBeInTheDocument();
    });

    it('shows Free RFQ Credits: 5, Free RFQ Credit: 1 (singular), and Free RFQ Credits: 0 for unsubscribed buyers', async () => {
      await renderHeader({ activeSubscription: 'free_trial', remainingFreeRFQs: 5 });
      expect(screen.getByTestId(FREE_CREDITS_BADGE)).toHaveTextContent('Free RFQ Credits: 5');

      await renderHeader({ activeSubscription: 'free_trial', remainingFreeRFQs: 1 });
      expect(screen.getAllByTestId(FREE_CREDITS_BADGE).at(-1)).toHaveTextContent('Free RFQ Credit: 1');

      await renderHeader({ activeSubscription: 'free_trial', remainingFreeRFQs: 0 });
      expect(screen.getAllByTestId(FREE_CREDITS_BADGE).at(-1)).toHaveTextContent('Free RFQ Credits: 0');
    });

    it('never shows Active Plan or Mode 2 when free_trial buyer has legacy mode_2 fields or stale store plan', async () => {
      await renderHeader({
        activeSubscription: 'version_2',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'HEAT PROCESS INSTRUMENTS',
          subscriptionPlan: 'free_trial',
          sourcingMode: 'mode_2',
          subscriptionMode: 'mode_2',
          mode: 'Mode 2',
          remainingFreeRFQs: 5,
        },
      });
      const badge = screen.getByTestId(FREE_CREDITS_BADGE);
      expect(badge).toHaveTextContent('Free RFQ Credits: 5');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
      expect(screen.queryByText(/Active Plan/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Mode 2/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Mode 0/i)).not.toBeInTheDocument();
    });

    it('shows Active Plan only for unexpired paid subscriptions and falls back to Free RFQ Credits: X when expired', async () => {
      await renderHeader({
        activeBuyerAccount: {
          organizationName: 'Paid Co',
          subscriptionPlan: 'version_1',
          subscriptionExpiry: new Date(Date.now() + 10 * DAY_MS).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      expect(screen.getByTestId('header-active-plan-badge')).toHaveTextContent('Active Plan:');

      cleanup();
      await renderHeader({
        remainingFreeRFQs: 2,
        activeBuyerAccount: {
          organizationName: 'Expired Co',
          subscriptionPlan: 'version_1',
          subscriptionExpiry: new Date(Date.now() - DAY_MS).toISOString(),
          remainingFreeRFQs: 2,
        },
      });
      expect(screen.getByTestId(FREE_CREDITS_BADGE)).toHaveTextContent('Free RFQ Credits: 2');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
    });

    it('shows Free RFQ Credits alongside Trial badge when an unpaid buyer has an active trial override', async () => {
      await renderHeader({
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'Trial Only Co',
          subscriptionPlan: 'free_trial',
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: new Date(Date.now() + 2 * DAY_MS).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      expect(screen.getByTestId(FREE_CREDITS_BADGE)).toHaveTextContent('Free RFQ Credits: 5');
      expect(screen.getByTestId(TRIAL_BADGE)).toHaveTextContent('Trial Period: Mode 2 · 2 days left');
      expect(screen.getByTestId(TRIAL_BADGE)).toHaveAttribute('title', expect.stringContaining('IST'));
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
    });

    it('shows both Active Plan and Trial badge when a paid buyer also has an active trial override', async () => {
      await renderHeader({
        activeBuyerAccount: {
          organizationName: 'Hybrid Trial Co',
          subscriptionPlan: 'version_1',
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: new Date(Date.now() + 2 * DAY_MS).toISOString(),
        },
      });
      expect(screen.getByTestId('header-active-plan-badge')).toBeInTheDocument();
      expect(screen.getByTestId(TRIAL_BADGE)).toHaveTextContent('Trial Period: Mode 2 · 2 days left');
    });

    it('hides redundant Trial Period badge when paid version_2 already covers mode_2 trial', async () => {
      await renderHeader({
        activeBuyerAccount: {
          organizationName: 'Paid Gold Co',
          subscriptionPlan: 'version_2',
          subscriptionStatus: 'active',
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: new Date(Date.now() + 3 * DAY_MS).toISOString(),
        },
      });
      expect(screen.getByTestId('header-active-plan-badge')).toHaveTextContent('Mode 2');
      expect(screen.queryByTestId(TRIAL_BADGE)).not.toBeInTheDocument();
    });

    it('hides Trial Period badge for mode_0-only trial or future trialStartDate or trialActive=0', async () => {
      await renderHeader({
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'Mode0 Trial Co',
          subscriptionPlan: 'free_trial',
          trialActive: true,
          trialMode: 'mode_0',
          trialEndDate: new Date(Date.now() + 3 * DAY_MS).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      expect(screen.getByTestId(FREE_CREDITS_BADGE)).toHaveTextContent('Free RFQ Credits: 5');
      expect(screen.queryByTestId(TRIAL_BADGE)).not.toBeInTheDocument();

      await renderHeader({
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'Future Trial Co',
          subscriptionPlan: 'free_trial',
          trialActive: 1,
          trialMode: 'mode_2',
          trialStartDate: new Date(Date.now() + DAY_MS).toISOString(),
          trialEndDate: new Date(Date.now() + 4 * DAY_MS).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      expect(screen.queryByTestId(TRIAL_BADGE)).not.toBeInTheDocument();

      await renderHeader({
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'Inactive Trial Co',
          subscriptionPlan: 'free_trial',
          trialActive: 0,
          trialMode: 'mode_2',
          trialEndDate: new Date(Date.now() + 4 * DAY_MS).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      expect(screen.queryByTestId(TRIAL_BADGE)).not.toBeInTheDocument();
    });

    it('renders 1 day left and hours-left IST tooltip when trial ends within 24h', async () => {
      await renderHeader({
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          organizationName: 'One Day Trial Co',
          subscriptionPlan: 'free_trial',
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: new Date(Date.now() + 10 * 60 * 60 * 1000).toISOString(),
          remainingFreeRFQs: 5,
        },
      });
      const badge = screen.getByTestId(TRIAL_BADGE);
      expect(badge).toHaveTextContent('Trial Period: Mode 2 · 1 day left');
      expect(badge.getAttribute('title')).toMatch(/10 hours left.*IST/);
      expect(badge.getAttribute('aria-label')).toMatch(/10 hours left.*IST/);
      expect(screen.getByTestId(FREE_CREDITS_BADGE)).toHaveTextContent('Free RFQ Credits: 5');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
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

    it('renders Free RFQ Credits: 0 for remainingFreeRFQs=0, hides paid badge for expired version_2, and keeps upgraded Mode 3 for active paid plan', async () => {
      const { unmount } = await renderHeader({
        currentRole: 'buyer',
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 0,
        activeBuyerAccount: {
          id: 'b-zero',
          organizationName: 'HEAT PROCESS INSTRUMENTS',
          corporateEmail: 'hpigks@outlook.com',
          subscriptionPlan: 'free_trial',
          sourcingMode: 'mode_2',
          subscriptionMode: 'mode_2',
          remainingFreeRFQs: 0,
        },
      });
      expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent('Free RFQ Credits: 0');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
      unmount();

      const { unmount: unmountExpired } = await renderHeader({
        currentRole: 'buyer',
        activeSubscription: 'version_2',
        remainingFreeRFQs: 3,
        activeBuyerAccount: {
          id: 'b-exp',
          organizationName: 'Expired Co',
          corporateEmail: 'exp@co.com',
          subscriptionPlan: 'version_2',
          subscriptionStatus: 'expired',
          subscriptionExpiry: '2020-01-01T00:00:00.000Z',
          sourcingMode: 'mode_2',
          subscriptionMode: 'mode_2',
          remainingFreeRFQs: 3,
        },
      });
      expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent('Free RFQ Credits: 3');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
      unmountExpired();

      await renderHeader({
        currentRole: 'buyer',
        activeSubscription: 'version_1',
        remainingFreeRFQs: 0,
        activeBuyerAccount: {
          id: 'b-upg',
          organizationName: 'Upgraded Co',
          corporateEmail: 'upg@co.com',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          subscriptionExpiry: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
          sourcingMode: 'mode_3',
          subscriptionMode: 'mode_3',
          remainingFreeRFQs: 0,
        },
      });
      expect(screen.getByTestId('header-active-plan-badge')).toHaveTextContent(/Active Plan:\s*Mode 3/);
    });

    it('renders Free RFQ Credits: 5 and 4 (never Active Plan or Mode 0..3) for exact production D1 free_trial row shapes', async () => {
      for (const sample of [
        { id: '7489e900-1ff3-4064-91cf-d08618a89846', sourcingMode: 'mode_2', remainingFreeRFQs: 5 },
        { id: '06a13d14-0950-4609-aca7-607c075d2c55', sourcingMode: 'mode_1', remainingFreeRFQs: 4 },
      ]) {
        const { unmount } = await renderHeader({
          currentRole: 'buyer',
          activeSubscription: 'free_trial',
          remainingFreeRFQs: sample.remainingFreeRFQs,
          activeBuyerAccount: {
            id: sample.id,
            organizationName: 'HEAT PROCESS INSTRUMENTS',
            corporateEmail: 'hpigks@outlook.com',
            subscriptionPlan: 'free_trial',
            sourcingMode: sample.sourcingMode as 'mode_1' | 'mode_2',
            subscriptionMode: undefined,
            mode: undefined,
            subscriptionStatus: undefined,
            subscriptionExpiry: undefined,
            trialActive: undefined,
            remainingFreeRFQs: sample.remainingFreeRFQs,
          },
        });
        expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent(`Free RFQ Credits: ${sample.remainingFreeRFQs}`);
        expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
        expect(screen.queryByText(/Mode\s*[0-3]/i)).not.toBeInTheDocument();
        unmount();
      }
    });
  });
});
