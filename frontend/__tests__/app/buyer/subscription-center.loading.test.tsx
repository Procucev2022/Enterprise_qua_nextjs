import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import SubscriptionCenter from '@/app/buyer/subscription-center';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/subscriptionPaymentClient', () => ({
  fetchSubscriptionPricing: jest.fn(),
}));

jest.mock('@/lib/logger', () => ({
  logger: { error: jest.fn() },
}));

const LOADING = UI_STRINGS.loadingStates;
/** The screen hard-codes the copy of its plan states and price placeholders. */
const LOADING_PRICE = 'Loading price…';
const PRICE_UNAVAILABLE = 'Price unavailable';
const SUBSCRIBE = 'Subscribe Now';
const PLAN_IDS = ['version_1', 'version_2', 'version_3'];

const PRICING = {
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
};

describe('SubscriptionCenter loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      activeSubscription: 'free_trial',
      remainingFreeRFQs: 4,
      showToast: jest.fn(),
      activeBuyerAccount: { id: 'buyer-load-1', subscriptionPlan: 'free_trial', remainingFreeRFQs: 4 },
      currentUserSession: null,
      refreshActiveBuyerAccount: jest.fn(),
      createBuyerPaymentLink: jest.fn(),
      checkBuyerPaymentLinkStatus: jest.fn(),
      isLoadingActiveBuyerAccount: false,
      ...overrides,
    });
  };

  /** The store before the first account load has answered: no account, plan or balance yet. */
  const accountLoading = {
    isLoadingActiveBuyerAccount: true,
    activeBuyerAccount: null,
    activeSubscription: null,
    remainingFreeRFQs: null,
  };

  const subscribeButtons = () => PLAN_IDS.map((id) => screen.getByTestId(`subscribe-btn-${id}`));

  beforeEach(() => {
    jest.clearAllMocks();
    (fetchSubscriptionPricing as jest.Mock).mockResolvedValue(PRICING);
  });

  describe('while the buyer account is still loading', () => {
    it('shows a loading state in place of the plan banner, with no plan or free balance', async () => {
      mockStore(accountLoading);
      render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.subscription);
      expect(screen.queryByText(/Active Premium Plan/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Free Starter Account/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Remaining:/)).not.toBeInTheDocument();
    });

    it('keeps every plan out of checkout until the current plan is known', async () => {
      mockStore(accountLoading);
      render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');

      subscribeButtons().forEach((button) => {
        expect(button).toBeDisabled();
        expect(button).not.toHaveTextContent(SUBSCRIBE);
        expect(within(button).getByRole('img', { name: LOADING.messages.subscription })).toBeInTheDocument();
      });

      fireEvent.click(subscribeButtons()[1]);
      expect(screen.queryByText('Secure Payment')).not.toBeInTheDocument();
    });
  });

  describe('once the buyer account has loaded', () => {
    it('shows the free starter balance and opens checkout for a plan', async () => {
      mockStore();
      render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');

      expect(screen.getByText('Remaining: 4 free RFQs')).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
      subscribeButtons().forEach((button) => {
        expect(button).toBeEnabled();
        expect(button).toHaveTextContent(SUBSCRIBE);
      });

      fireEvent.click(subscribeButtons()[1]);
      expect(await screen.findByText('Secure Payment')).toBeInTheDocument();
    });

    it('shows the active paid plan with its card marked active', async () => {
      mockStore({
        activeSubscription: 'version_2',
        remainingFreeRFQs: 0,
        activeBuyerAccount: { id: 'buyer-load-1', subscriptionPlan: 'version_2', remainingFreeRFQs: 0 },
      });
      render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');

      expect(screen.getByText(/Active Premium Plan: Gold Plan/)).toBeInTheDocument();
      expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Active Subscription');
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });
  });

  describe('plan prices', () => {
    it('shows a spinner in each price slot while the prices load, with no "unavailable" message', () => {
      (fetchSubscriptionPricing as jest.Mock).mockReturnValue(new Promise(() => undefined));
      mockStore();
      render(<SubscriptionCenter />);

      expect(screen.getAllByRole('img', { name: LOADING_PRICE })).toHaveLength(PLAN_IDS.length);
      expect(screen.queryByText(PRICE_UNAVAILABLE)).not.toBeInTheDocument();
      subscribeButtons().forEach((button) => {
        expect(button).toBeDisabled();
        expect(button).toHaveTextContent(LOADING_PRICE);
      });
    });

    it('replaces the spinners with the unavailable message when the prices cannot be loaded', async () => {
      (fetchSubscriptionPricing as jest.Mock).mockResolvedValue(null);
      mockStore();
      render(<SubscriptionCenter />);

      expect(await screen.findByRole('alert')).toBeInTheDocument();
      expect(screen.getAllByText(PRICE_UNAVAILABLE).length).toBeGreaterThanOrEqual(PLAN_IDS.length);
      expect(screen.queryAllByRole('img', { name: LOADING_PRICE })).toHaveLength(0);
    });
  });
});
