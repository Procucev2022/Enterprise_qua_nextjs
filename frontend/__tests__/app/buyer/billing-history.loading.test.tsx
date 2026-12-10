import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import BuyerBillingHistory from '@/app/buyer/billing-history';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const LOADING = UI_STRINGS.loadingStates;
/** The screen hard-codes the copy of its settled states. */
const ACCOUNT_NOT_FOUND = 'Could not find your buyer account.';
const NO_PAYMENTS = /No payments yet/;

const ACCOUNT = { id: 'buyer-billing-load-1', corporateEmail: 'buyer@procucev.com', organizationName: 'Billing Load Co' };
const PAID_LINK = {
  id: 'pl-load-1',
  planId: 'version_2',
  amount: 4.72,
  status: 'paid',
  activated: true,
  createdAt: '2026-04-01T00:00:00Z',
  updatedAt: '2026-04-01T00:00:00Z',
};

describe('BuyerBillingHistory loading states', () => {
  const originalFetch = global.fetch;
  let resolvePaymentLinks: (value: unknown) => void = () => undefined;

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      activeBuyerAccount: ACCOUNT,
      showToast: jest.fn(),
      isLoadingActiveBuyerAccount: false,
      ...overrides,
    });
  };

  /** Answers the payment-link request with the given links. */
  const answerPaymentLinks = async (links: unknown[]) => {
    await act(async () => {
      resolvePaymentLinks({ ok: true, json: async () => ({ success: true, data: links }) });
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    authClient.setSession(
      { id: 'usr-buyer-load', email: 'buyer@procucev.com', name: 'Billing Load Buyer', role: 'buyer', orgId: 'o', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn(
      () =>
        new Promise((resolve) => {
          resolvePaymentLinks = resolve;
        })
    ) as unknown as typeof fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
  });

  it('shows the billing history loading state, not "account not found", while the buyer account loads', () => {
    mockStore({ activeBuyerAccount: null, isLoadingActiveBuyerAccount: true });
    render(<BuyerBillingHistory />);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.billingHistory);
    expect(screen.queryByText(ACCOUNT_NOT_FOUND)).not.toBeInTheDocument();
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('says the account could not be found once its load has finished without one', () => {
    mockStore({ activeBuyerAccount: null });
    render(<BuyerBillingHistory />);

    expect(screen.getByText(ACCOUNT_NOT_FOUND)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('shows the loading state while the payments are fetched, then the real empty state', async () => {
    mockStore();
    render(<BuyerBillingHistory />);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.billingHistory);
    expect(screen.queryByText(NO_PAYMENTS)).not.toBeInTheDocument();

    await answerPaymentLinks([]);

    expect(screen.getByText(NO_PAYMENTS)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('never renders "No payments yet" while the account arrives and its payments are fetched', async () => {
    mockStore({ activeBuyerAccount: null, isLoadingActiveBuyerAccount: true });
    const { container, rerender } = render(<BuyerBillingHistory />);

    // Every node React adds is recorded, including one that a later render in the same update removes.
    const observer = new MutationObserver(() => undefined);
    observer.observe(container, { childList: true, subtree: true, characterData: true });

    mockStore();
    rerender(<BuyerBillingHistory />);
    const addedText = observer
      .takeRecords()
      .flatMap((record) => Array.from(record.addedNodes).map((node) => node.textContent || ''));
    observer.disconnect();

    expect(addedText.some((text) => NO_PAYMENTS.test(text))).toBe(false);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.billingHistory);

    await answerPaymentLinks([PAID_LINK]);

    await waitFor(() => expect(screen.getByText('Version 2 Plan')).toBeInTheDocument());
    expect(screen.getByText('₹4.72')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });
});
