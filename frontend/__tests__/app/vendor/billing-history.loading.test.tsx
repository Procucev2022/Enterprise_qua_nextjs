/**
 * Loading states of the vendor billing and credit history screen (app/vendor/billing-history.tsx).
 *
 * The setup mirrors billing-history.test.tsx: useApp returns a plain object, the session is set on
 * authClient, and fetch is mocked. Requests are held open until a test answers them, so the first
 * paint, the loaded result and a refresh can each be checked.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import VendorBillingHistory from '@/app/vendor/billing-history';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const LOADING = UI_STRINGS.loadingStates;
const MY_VENDOR = { id: 'v-billing-loading', email: 'vendor@billing-loading.test', name: 'Billing Loading Vendor' };
/** The screen reads only a few fields of the signed-in vendor's record, so the fixture is not a full VendorEntry. */
const vendorList = (...vendors: Array<typeof MY_VENDOR>) =>
  vendors as unknown as ReturnType<typeof useApp>['buyerVendors'];
const SUMMARY = {
  totalCreditsAllocated: 7,
  totalCreditsConsumed: 3,
  remainingFreeCredits: 4,
  currentCreditBalance: 4,
  subscriptionPlan: 'connect',
};
const TRANSACTIONS = [
  {
    id: 'vtx-1',
    transactionId: 'vtx-load-1',
    transactionDate: '2026-11-21T14:30:00Z',
    transactionType: 'RFQ_UNLOCK',
    creditsAdded: 0,
    creditsConsumed: 1,
    updatedBalance: 4,
    relatedRfqId: 'RFQ-LOAD-77',
    status: 'COMPLETED',
    description: 'Ledger entry for the loading test',
  },
];
const LINKS = [
  { id: 'pl-load-1', planId: 'connect', amount: 10, status: 'paid', activated: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
];

let store: Partial<ReturnType<typeof useApp>>;
const originalFetch = global.fetch;

/** A request that answers only when the test calls `answer` with the response body. */
function deferred() {
  let answer: (body: unknown) => void = () => undefined;
  const response = new Promise<{ ok: boolean; json: () => Promise<unknown> }>((resolve) => {
    answer = (body) => resolve({ ok: true, json: async () => body });
  });
  return { response, answer: (body: unknown) => answer(body) };
}

/** Each call to a route takes the next queued request for it. */
function serve(routes: { creditHistory: Array<ReturnType<typeof deferred>>; paymentLinks: Array<ReturnType<typeof deferred>> }) {
  global.fetch = jest.fn((url: string) => {
    if (/\/credit-history$/.test(url)) {
      return routes.creditHistory.shift()?.response ?? new Promise(() => undefined);
    }
    if (/\/payment-links$/.test(url)) {
      return routes.paymentLinks.shift()?.response ?? new Promise(() => undefined);
    }
    return new Promise(() => undefined);
  }) as unknown as typeof fetch;
}

const creditSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.credits });
const subscriptionLinks = (container: HTMLElement) =>
  container.querySelectorAll('a[href="/vendor/vendor-subscription"]');

beforeEach(() => {
  jest.clearAllMocks();
  store = {
    buyerVendors: vendorList(MY_VENDOR),
    showToast: jest.fn(),
    vendorFreeCreditsRemaining: null,
    refreshVendorCredits: jest.fn(),
    isLoadingVendors: false,
    isLoadingVendorCredits: false,
  };
  jest.mocked(useApp).mockImplementation(() => store as ReturnType<typeof useApp>);
  authClient.setSession(
    { id: 'usr-billing-loading', email: MY_VENDOR.email, name: MY_VENDOR.name, role: 'vendor', orgId: 'o', orgName: 'O' },
    'jwt-token'
  );
  window.history.replaceState(null, '', '/vendor/billing-history?tab=credits');
});

afterEach(() => {
  global.fetch = originalFetch;
  authClient.setSession(null, null);
  window.history.replaceState(null, '', '/');
});

describe('VendorBillingHistory before the vendor record has loaded', () => {
  test('shows a loading state, not "vendor profile not found", while the vendor list loads', () => {
    serve({ creditHistory: [], paymentLinks: [] });
    store.buyerVendors = [];
    store.isLoadingVendors = true;
    render(<VendorBillingHistory />);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.billingHistory);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  test('keeps the ledger loading when the record arrives, instead of flashing an empty history', async () => {
    const history = deferred();
    serve({ creditHistory: [history], paymentLinks: [] });
    store.buyerVendors = [];
    store.isLoadingVendors = true;
    const { rerender } = render(<VendorBillingHistory />);

    store.buyerVendors = vendorList(MY_VENDOR);
    store.isLoadingVendors = false;
    rerender(<VendorBillingHistory />);
    expect(screen.getByText(LOADING.messages.history)).toBeInTheDocument();

    await act(async () => {
      history.answer({ success: true, summary: SUMMARY, transactions: TRANSACTIONS });
    });
    expect(await screen.findByText(TRANSACTIONS[0].description)).toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.history)).not.toBeInTheDocument();
  });
});

describe('VendorBillingHistory credit balance and ledger', () => {
  test('shows spinners instead of a zero balance or "credits exhausted" while the balance loads', async () => {
    const history = deferred();
    serve({ creditHistory: [history], paymentLinks: [] });
    store.isLoadingVendorCredits = true;
    const { container } = render(<VendorBillingHistory />);

    // Tab badge, available credits, balance status, credits allocated and credits consumed.
    expect(creditSpinners()).toHaveLength(5);
    expect(screen.getByRole('img', { name: LOADING.messages.subscription })).toBeInTheDocument();
    expect(screen.getByText(LOADING.messages.history)).toBeInTheDocument();
    // Neither the upgrade prompt nor the exhausted notice links to the plans yet.
    expect(subscriptionLinks(container)).toHaveLength(0);

    await act(async () => {
      history.answer({ success: true, summary: SUMMARY, transactions: TRANSACTIONS });
    });
    expect(await screen.findByText(TRANSACTIONS[0].description)).toBeInTheDocument();
    expect(creditSpinners()).toHaveLength(0);
    expect(screen.getByText(String(SUMMARY.totalCreditsAllocated))).toBeInTheDocument();
    expect(screen.getByText(String(SUMMARY.totalCreditsConsumed))).toBeInTheDocument();
    expect(subscriptionLinks(container)).toHaveLength(0);
  });

  test('waits for the ledger summary instead of showing the store balance, which can disagree with it', async () => {
    const history = deferred();
    serve({ creditHistory: [history], paymentLinks: [] });
    store.vendorFreeCreditsRemaining = 3;
    render(<VendorBillingHistory />);

    // Every credit figure comes from the credit-history summary, so all five wait for it.
    expect(screen.queryByText('3')).not.toBeInTheDocument();
    expect(creditSpinners()).toHaveLength(5);

    await act(async () => {
      history.answer({ success: true, summary: SUMMARY, transactions: TRANSACTIONS });
    });
    expect(await screen.findByText(`${SUMMARY.currentCreditBalance} Left`)).toBeInTheDocument();
    expect(creditSpinners()).toHaveLength(0);
  });

  test('a balance of zero, once loaded, shows the exhausted state', async () => {
    const history = deferred();
    serve({ creditHistory: [history], paymentLinks: [] });
    store.vendorFreeCreditsRemaining = 0;
    const { container } = render(<VendorBillingHistory />);
    await act(async () => {
      history.answer({ success: true, summary: { ...SUMMARY, currentCreditBalance: 0, remainingFreeCredits: 0 }, transactions: [] });
    });

    await waitFor(() => expect(creditSpinners()).toHaveLength(0));
    // The upgrade prompt in the header and the exhausted notice both link to the plans.
    expect(subscriptionLinks(container)).toHaveLength(2);
  });

  test('refreshing the ledger keeps the transactions on screen', async () => {
    const first = deferred();
    const refresh = deferred();
    serve({ creditHistory: [first, refresh], paymentLinks: [] });
    store.vendorFreeCreditsRemaining = 4;
    render(<VendorBillingHistory />);
    await act(async () => {
      first.answer({ success: true, summary: SUMMARY, transactions: TRANSACTIONS });
    });
    expect(await screen.findByText(TRANSACTIONS[0].description)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Refresh/ }));
    expect(screen.getByText(TRANSACTIONS[0].description)).toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.history)).not.toBeInTheDocument();
    expect(creditSpinners()).toHaveLength(0);

    await act(async () => {
      refresh.answer({ success: true, summary: SUMMARY, transactions: TRANSACTIONS });
    });
    expect(screen.getByText(TRANSACTIONS[0].description)).toBeInTheDocument();
  });
});

describe('VendorBillingHistory payment receipts', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/vendor/billing-history');
  });

  test('shows the loading state and a spinner for the receipt count on the first load', async () => {
    const links = deferred();
    serve({ creditHistory: [], paymentLinks: [links] });
    render(<VendorBillingHistory />);

    expect(screen.getByText(LOADING.messages.billingHistory)).toBeInTheDocument();
    expect(screen.getByRole('img', { name: LOADING.messages.billingHistory })).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await act(async () => {
      links.answer({ success: true, data: LINKS });
    });
    expect(await screen.findByText(LINKS[0].id)).toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.billingHistory)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  test('a re-fetch keeps the receipts on screen and shows the syncing badge', async () => {
    const first = deferred();
    const again = deferred();
    serve({ creditHistory: [], paymentLinks: [first, again] });
    const { rerender } = render(<VendorBillingHistory />);
    await act(async () => {
      first.answer({ success: true, data: LINKS });
    });
    expect(await screen.findByText(LINKS[0].id)).toBeInTheDocument();

    // Re-rendering with a cloned object for the same vendor id must NOT re-fetch payment links.
    store.buyerVendors = vendorList({ ...MY_VENDOR });
    rerender(<VendorBillingHistory />);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    // Switching to a different vendor id triggers a genuine re-fetch while keeping receipts on screen.
    store.buyerVendors = vendorList({ ...MY_VENDOR, id: 'vendor-2' });
    rerender(<VendorBillingHistory />);
    const table = screen.getByRole('table');
    expect(within(table).getByText(LINKS[0].id)).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.queryByText(LOADING.messages.billingHistory)).not.toBeInTheDocument();

    await act(async () => {
      again.answer({ success: true, data: LINKS });
    });
    await waitFor(() => expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument());
    expect(screen.getByText(LINKS[0].id)).toBeInTheDocument();
  });
});
