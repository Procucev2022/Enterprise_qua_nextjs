/**
 * Loading states of the vendor subscription screen (app/vendor/vendor-subscription.tsx).
 *
 * useApp returns a plain object and the pricing client is mocked, as in
 * vendorScreenRemainingBranches.test.tsx, so each test sets the plan, credit and pricing state directly.
 */
import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import VendorSubscriptionCenter from '@/app/vendor/vendor-subscription';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/subscriptionPaymentClient', () => ({ fetchSubscriptionPricing: jest.fn() }));
jest.mock('@/app/components/Modals', () => ({ SubscriptionPaymentModal: () => null }));

const LOADING = UI_STRINGS.loadingStates;
const COPY = UI_STRINGS.vendorWorkspace;
/** The placeholder vendorPlanPricing shows for a plan price the pricing API did not return. */
const NOT_RETURNED = '—';
const PRICING = {
  gstPercent: 18,
  seller: {
    connect: { '12_months': { totalWithGst: 8849, baseDurationPrice: 7499, gstAmount: 1350 } },
    select: { '12_months': { totalWithGst: 17699, baseDurationPrice: 14999, gstAmount: 2700 } },
  },
} as unknown as Awaited<ReturnType<typeof fetchSubscriptionPricing>>;

let store: Partial<ReturnType<typeof useApp>>;

const planSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.subscription });
const creditSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.credits });
const valueSpinners = () => screen.queryAllByRole('img', { name: LOADING.value });

beforeEach(() => {
  jest.clearAllMocks();
  window.history.replaceState(null, '', '/vendor/vendor-subscription');
  store = {
    vendorSubscription: 'connect',
    updateVendorSubscription: jest.fn(),
    vendorFreeCreditsAllocated: null,
    vendorFreeCreditsUsed: null,
    vendorFreeCreditsRemaining: null,
    showToast: jest.fn(),
    addAuditLog: jest.fn(),
    vendorCatalogue: [],
    currentUserSession: null,
    refreshFromDB: jest.fn(),
    createVendorPaymentLink: jest.fn(),
    checkVendorPaymentLinkStatus: jest.fn(),
    buyerVendors: [],
    isLoadingDB: false,
    isLoadingVendorCredits: false,
  };
  jest.mocked(useApp).mockImplementation(() => store as ReturnType<typeof useApp>);
  // Pricing stays in flight unless a test answers it.
  jest.mocked(fetchSubscriptionPricing).mockReturnValue(new Promise(() => undefined));
});

describe('VendorSubscriptionCenter plan and credits', () => {
  test('shows the active plan and its quota box as loading until the plan is known', () => {
    store.vendorSubscription = null;
    store.isLoadingDB = true;
    const { rerender } = render(<VendorSubscriptionCenter />);

    expect(planSpinners()).toHaveLength(1);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.subscription);
    // The download figures are not shown, so nothing reads "Not available" before the plan loads.
    expect(screen.queryByText(COPY.notAvailable)).not.toBeInTheDocument();

    store.vendorSubscription = 'select';
    store.isLoadingDB = false;
    rerender(<VendorSubscriptionCenter />);
    expect(planSpinners()).toHaveLength(0);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByText(COPY.selectActiveDescription)).toBeInTheDocument();
  });

  test('a bootstrap re-fetch keeps a known plan on screen', () => {
    store.isLoadingDB = true;
    render(<VendorSubscriptionCenter />);
    expect(planSpinners()).toHaveLength(0);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByText(COPY.connectActiveDescription)).toBeInTheDocument();
  });

  test('shows the download figures as loading during the first credit load, then the real figures', () => {
    store.isLoadingVendorCredits = true;
    const { rerender } = render(<VendorSubscriptionCenter />);

    // Downloads used and downloads remaining.
    expect(creditSpinners()).toHaveLength(2);
    expect(screen.queryByText(COPY.notAvailable)).not.toBeInTheDocument();

    store.isLoadingVendorCredits = false;
    store.vendorFreeCreditsAllocated = 50;
    store.vendorFreeCreditsUsed = 10;
    store.vendorFreeCreditsRemaining = 40;
    rerender(<VendorSubscriptionCenter />);
    expect(creditSpinners()).toHaveLength(0);
    expect(screen.getByText(formatString(COPY.downloadsUsedOfAllocated, { used: 10, allocated: 50 }))).toBeInTheDocument();
    expect(screen.getByText(formatString(COPY.downloadsRemaining, { count: 40 }))).toBeInTheDocument();
  });

  test('keeps "Not available" for a balance that could not be loaded', () => {
    render(<VendorSubscriptionCenter />);
    expect(creditSpinners()).toHaveLength(0);
    expect(screen.getAllByText(COPY.notAvailable)).toHaveLength(2);
  });
});

describe('VendorSubscriptionCenter plan prices', () => {
  test('shows spinners for the paid plan prices and GST while pricing loads, then the prices', async () => {
    let answerPricing: (value: Awaited<ReturnType<typeof fetchSubscriptionPricing>>) => void = () => undefined;
    jest.mocked(fetchSubscriptionPricing).mockReturnValue(
      new Promise((resolve) => {
        answerPricing = resolve;
      })
    );
    render(<VendorSubscriptionCenter />);

    // Connect and Select: one price and one GST label each.
    expect(valueSpinners()).toHaveLength(4);
    expect(screen.queryByText(NOT_RETURNED)).not.toBeInTheDocument();

    await act(async () => {
      answerPricing(PRICING);
    });
    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getByText('₹7,499')).toBeInTheDocument();
    // The GST rate from the pricing response, on the Connect and Select cards.
    expect(screen.getAllByText(/\b18%/)).toHaveLength(2);
  });

  test('keeps the dash when pricing fails, and loads again on retry', async () => {
    jest.mocked(fetchSubscriptionPricing).mockResolvedValueOnce(null);
    render(<VendorSubscriptionCenter />);
    expect(await screen.findByRole('alert')).toHaveTextContent(COPY.pricesUnavailableNotice);
    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getAllByText(NOT_RETURNED)).toHaveLength(2);

    // The retry request is in flight again, so the prices load instead of showing the dash.
    fireEvent.click(screen.getByRole('button', { name: COPY.pricesRetryAction }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(4);
    expect(screen.queryByText(NOT_RETURNED)).not.toBeInTheDocument();
  });
});
