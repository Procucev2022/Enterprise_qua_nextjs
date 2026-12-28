import React from 'react';
import { render, screen, fireEvent, within, act } from '@testing-library/react';
import IngestionWizard from '@/app/buyer/ingestion-wizard';
import ManualRFQModal from '@/app/buyer/ManualRFQModal';
import Header from '@/app/components/Header';
import SubscriptionCenter from '@/app/buyer/subscription-center';
import BuyersDirectory from '@/app/category-manager/buyers-directory';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => '/buyer/ingestion-wizard',
}));

jest.mock('@/lib/store', () => {
  const fn = jest.fn();
  return {
    useApp: fn,
    useOptionalApp: fn,
  };
});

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

jest.mock('@/lib/subscriptionPaymentClient', () => ({
  fetchSubscriptionPricing: jest.fn(),
}));

jest.mock('@/lib/buyerProfileClient', () => {
  const actual = jest.requireActual('@/lib/buyerProfileClient');
  return {
    ...actual,
    fetchBuyerDirectoryKPIStats: jest.fn().mockResolvedValue({
      success: true,
      totalBuyers: 1,
      verifiedBuyers: 1,
      subscriptionBuyers: 0,
      modeCounts: { mode_0: 1 },
    }),
    fetchBuyerAccountsPage: jest.fn().mockResolvedValue({
      success: false,
      data: [],
    }),
  };
});

jest.mock('@/lib/rfqClient', () => ({
  ...jest.requireActual('@/lib/rfqClient'),
  createRFQ: jest.fn(),
  fetchAllVendors: jest.fn().mockResolvedValue({ success: true, candidates: [], pagination: { page: 1, pageSize: 100, total: 0, totalPages: 1 } }),
  extractLineItemsFromDocument: jest.fn(),
  classifyLineItems: jest.fn(),
  uploadRFQAttachment: jest.fn(),
  requestVendorCategoryUpdateEmail: jest.fn(),
}));

function buildStoreMock(overrides: Record<string, unknown> = {}) {
  return {
    currentRole: 'buyer',
    setCurrentRole: jest.fn(),
    isLoggedIn: true,
    setIsLoggedIn: jest.fn(),
    theme: 'light',
    toggleTheme: jest.fn(),
    showToast: jest.fn(),
    addAuditLog: jest.fn(),
    aiFeed: [],
    rfqs: [],
    vendors: [],
    buyerVendors: [],
    buyerAccounts: [],
    vendorEvaluations: [],
    categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
    currentMode: 'mode_0',
    setCurrentMode: jest.fn(),
    activeSubscription: 'free_trial',
    remainingFreeRFQs: 5,
    activeBuyerAccount: {
      id: 'buyer-matrix-1',
      organizationName: 'Joypac Technologies',
      corporateEmail: 'johnson@joypac.test',
      subscriptionPlan: 'free_trial',
      remainingFreeRFQs: 5,
    },
    currentUserSession: {
      id: 'usr-1',
      email: 'johnson@joypac.test',
      name: 'Johnson medara',
      role: 'buyer',
      orgId: 'org-1',
      orgName: 'Joypac technologies',
    },
    setCurrentUserSession: jest.fn(),
    refreshActiveBuyerAccount: jest.fn().mockResolvedValue(undefined),
    adoptCreatedRFQ: jest.fn(),
    addNewRFQ: jest.fn(),
    addBuyerVendor: jest.fn().mockResolvedValue(undefined),
    createBuyerPaymentLink: jest.fn(),
    checkBuyerPaymentLinkStatus: jest.fn(),
    ensureVendorEvaluations: jest.fn(),
    ensureVendors: jest.fn(),
    isLoadingActiveBuyerAccount: false,
    isLoadingVendorCredits: false,
    isLoadingRFQs: false,
    isLoadingBuyers: false,
    ...overrides,
  };
}

describe('RFQ Sourcing Mode Access & UPGRADE Gating Matrix (Frontend)', () => {
  const futureDate = new Date(Date.now() + 7 * 86_400_000).toISOString();
  const pastDate = new Date(Date.now() - 86_400_000).toISOString();

  beforeEach(() => {
    jest.clearAllMocks();
    (fetchSubscriptionPricing as jest.Mock).mockResolvedValue({
      gstPercent: 18,
      gstRate: 0.18,
      buyer: {
        version_1: {
          '6_months': { price: 5499, baseDurationPrice: 32994, gstAmount: 5938.92, totalWithGst: 38932.92 },
          '12_months': { price: 4999, baseDurationPrice: 59988, gstAmount: 10797.84, totalWithGst: 70785.84 },
        },
        version_2: {
          '6_months': { price: 7999, baseDurationPrice: 47994, gstAmount: 8638.92, totalWithGst: 56632.92 },
          '12_months': { price: 7499, baseDurationPrice: 89988, gstAmount: 16197.84, totalWithGst: 106185.84 },
        },
        version_3: {
          '6_months': { price: 10499, baseDurationPrice: 62994, gstAmount: 11338.92, totalWithGst: 74332.92 },
          '12_months': { price: 9999, baseDurationPrice: 119988, gstAmount: 21597.84, totalWithGst: 141585.84 },
        },
      },
      seller: {},
    });
  });

  describe('IngestionWizard: 3. Select Sourcing Mode gating & notes', () => {
    it('Case 1: free_trial with 5 credits allows Mode 0..3 with NO Upgrade badge and shows free credit note', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-1',
          subscriptionPlan: 'free_trial',
          remainingFreeRFQs: 5,
        },
      }));

      render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      for (const mode of ['mode_0', 'mode_1', 'mode_2', 'mode_3'] as const) {
        const btn = screen.getByTestId(`sourcing-mode-btn-${mode}`);
        expect(within(btn).queryByText('Upgrade')).not.toBeInTheDocument();
      }
      expect(screen.getByTestId('mode-access-note-mode_1')).toHaveTextContent('Uses 1 free credit (5 left)');
      expect(screen.getByTestId('mode-access-note-mode_2')).toHaveTextContent('Uses 1 free credit (5 left)');
      expect(screen.getByTestId('mode-access-note-mode_3')).toHaveTextContent('Uses 1 free credit (5 left)');

      fireEvent.click(screen.getByTestId('sourcing-mode-btn-mode_2'));
      expect(screen.getByTestId('sourcing-mode-btn-mode_2')).toHaveAttribute('aria-checked', 'true');
      expect(screen.queryByTestId('rfq-upgrade-plan-modal')).not.toBeInTheDocument();
    });

    it('Case 2: free_trial with 0 credits allows Mode 0 and shows Upgrade on Mode 1, 2, 3', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 0,
        activeBuyerAccount: {
          id: 'b-2',
          subscriptionPlan: 'free_trial',
          remainingFreeRFQs: 0,
        },
      }));

      render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      expect(within(screen.getByTestId('sourcing-mode-btn-mode_0')).queryByText('Upgrade')).not.toBeInTheDocument();
      for (const mode of ['mode_1', 'mode_2', 'mode_3'] as const) {
        expect(within(screen.getByTestId(`sourcing-mode-btn-${mode}`)).getByText('Upgrade')).toBeInTheDocument();
      }
    });

    it('Case 3: free_trial with 5 credits + active Mode 2 trial shows trial note on Mode 2 and free credit note on Mode 1 & 3', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-3',
          subscriptionPlan: 'free_trial',
          remainingFreeRFQs: 5,
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: futureDate,
        },
      }));

      render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      for (const mode of ['mode_0', 'mode_1', 'mode_2', 'mode_3'] as const) {
        expect(within(screen.getByTestId(`sourcing-mode-btn-${mode}`)).queryByText('Upgrade')).not.toBeInTheDocument();
      }
      expect(screen.getByTestId('mode-access-note-mode_2')).toHaveTextContent(/Free during trial/);
      expect(screen.getByTestId('mode-access-note-mode_1')).toHaveTextContent('Uses 1 free credit (5 left)');
      expect(screen.getByTestId('mode-access-note-mode_3')).toHaveTextContent('Uses 1 free credit (5 left)');
    });

    it('Case 4: free_trial with 0 credits + active Mode 2 trial unlocks Mode 0 & Mode 2 and shows Upgrade on Mode 1 & Mode 3', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 0,
        activeBuyerAccount: {
          id: 'b-4',
          subscriptionPlan: 'free_trial',
          remainingFreeRFQs: 0,
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: futureDate,
        },
      }));

      render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      expect(within(screen.getByTestId('sourcing-mode-btn-mode_0')).queryByText('Upgrade')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_2')).queryByText('Upgrade')).not.toBeInTheDocument();
      expect(screen.getByTestId('mode-access-note-mode_2')).toHaveTextContent(/Free during trial/);
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_1')).getByText('Upgrade')).toBeInTheDocument();
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_3')).getByText('Upgrade')).toBeInTheDocument();
    });

    it('Case 5: paid version_1 with leftover remainingFreeRFQs = 5 unlocks Mode 0 & 1 only and shows Upgrade on Mode 2 & 3', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'version_1',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-5',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          remainingFreeRFQs: 5,
        },
      }));

      render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      expect(within(screen.getByTestId('sourcing-mode-btn-mode_0')).queryByText('Upgrade')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_1')).queryByText('Upgrade')).not.toBeInTheDocument();
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_2')).getByText('Upgrade')).toBeInTheDocument();
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_3')).getByText('Upgrade')).toBeInTheDocument();
    });

    it('Case 6: paid version_1 + active Mode 2 trial unlocks Mode 0, 1, 2 and reverts Mode 2 to Upgrade on expiry or trialActive=0', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'version_1',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-6',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          remainingFreeRFQs: 5,
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: futureDate,
        },
      }));

      const { rerender } = render(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);

      expect(within(screen.getByTestId('sourcing-mode-btn-mode_2')).queryByText('Upgrade')).not.toBeInTheDocument();
      expect(screen.getByTestId('mode-access-note-mode_2')).toHaveTextContent(/Free during trial/);
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_3')).getByText('Upgrade')).toBeInTheDocument();

      // Expired trial reverts Mode 2 to Upgrade
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'version_1',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-6',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          remainingFreeRFQs: 5,
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: pastDate,
        },
      }));
      rerender(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_2')).getByText('Upgrade')).toBeInTheDocument();

      // Revoked trial (trialActive=0) also leaves Mode 2 as Upgrade
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'version_1',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'b-6',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          remainingFreeRFQs: 5,
          trialActive: 0,
          trialMode: 'mode_2',
          trialEndDate: futureDate,
        },
      }));
      rerender(<IngestionWizard onComplete={jest.fn()} onCancel={jest.fn()} />);
      expect(within(screen.getByTestId('sourcing-mode-btn-mode_2')).getByText('Upgrade')).toBeInTheDocument();
    });
  });

  describe('ManualRFQModal: sourcing mode access & notes', () => {
    it('unlocks all modes with free credit notes for free_trial with 5 credits and locks Mode 2/3 for version_1 with leftover credits', () => {
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'm-1',
          subscriptionPlan: 'free_trial',
          remainingFreeRFQs: 5,
        },
      }));

      const { rerender } = render(<ManualRFQModal isOpen={true} onClose={jest.fn()} onCreated={jest.fn()} />);
      expect(screen.queryByText('LOCKED')).not.toBeInTheDocument();
      expect(screen.getByTestId('manual-mode-access-note-mode_2')).toHaveTextContent('Uses 1 free credit (5 left)');

      // Paid version_1 with leftover credits + active Mode 2 trial
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'version_1',
        remainingFreeRFQs: 5,
        activeBuyerAccount: {
          id: 'm-2',
          subscriptionPlan: 'version_1',
          subscriptionStatus: 'active',
          remainingFreeRFQs: 5,
          trialActive: true,
          trialMode: 'mode_2',
          trialEndDate: futureDate,
        },
      }));
      rerender(<ManualRFQModal isOpen={true} onClose={jest.fn()} onCreated={jest.fn()} />);
      expect(screen.getByTestId('manual-mode-access-note-mode_2')).toHaveTextContent(/Free during trial/);
      expect(screen.getAllByText('LOCKED')).toHaveLength(1);
    });
  });

  describe('Display regression checks (PR #737, #738, #742, #743, #749)', () => {
    it('Header, SubscriptionCenter, and BuyersDirectory keep free_trial display unchanged even when remainingFreeRFQs = 5', async () => {
      const freeTrialBuyer = {
        id: 'buyer-disp-1',
        organizationName: 'Joypac Technologies',
        corporateEmail: 'johnson@joypac.test',
        subscriptionPlan: 'free_trial',
        sourcingMode: 'mode_2', // legacy dirty field must still normalize to Mode 0
        remainingFreeRFQs: 5,
      };

      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: freeTrialBuyer,
        buyerAccounts: [freeTrialBuyer],
      }));

      const { unmount } = render(<Header />);
      await act(async () => {});
      expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent('Free RFQ Credits: 5');
      expect(screen.queryByTestId('header-active-plan-badge')).not.toBeInTheDocument();
      unmount();

      // Singular Free RFQ Credit: 1 and zero Free RFQ Credits: 0
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 1,
        activeBuyerAccount: { ...freeTrialBuyer, remainingFreeRFQs: 1 },
      }));
      const h1 = render(<Header />);
      await act(async () => {});
      expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent('Free RFQ Credit: 1');
      h1.unmount();

      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 0,
        activeBuyerAccount: { ...freeTrialBuyer, remainingFreeRFQs: 0 },
      }));
      const h0 = render(<Header />);
      await act(async () => {});
      expect(screen.getByTestId('header-free-credits-badge')).toHaveTextContent('Free RFQ Credits: 0');
      h0.unmount();

      // Subscription Center: Free Starter Account + Subscribe Now (no Gold Plan banner)
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: freeTrialBuyer,
      }));
      const sub = render(<SubscriptionCenter />);
      expect(await screen.findByText(/Free Starter Account/i)).toBeInTheDocument();
      expect(screen.getByText('Remaining: 5 free RFQs')).toBeInTheDocument();
      expect(screen.queryByText(/Active Premium Plan/i)).not.toBeInTheDocument();
      expect(screen.getAllByRole('button', { name: /Subscribe Now/i }).length).toBeGreaterThanOrEqual(1);
      sub.unmount();

      // Buyers Directory: Mode 0 + Free Trial even with remainingFreeRFQs = 5
      (useApp as jest.Mock).mockReturnValue(buildStoreMock({
        currentRole: 'category_manager',
        activeSubscription: 'free_trial',
        remainingFreeRFQs: 5,
        activeBuyerAccount: freeTrialBuyer,
        buyerAccounts: [freeTrialBuyer],
      }));
      render(<BuyersDirectory />);
      const row = await screen.findByText('Joypac Technologies');
      const tr = row.closest('tr')!;
      expect(within(tr).getByText('Mode 0')).toBeInTheDocument();
      expect(within(tr).getByText('Free Trial')).toBeInTheDocument();
      expect(within(tr).queryByText('Mode 2')).not.toBeInTheDocument();
    });
  });
});
