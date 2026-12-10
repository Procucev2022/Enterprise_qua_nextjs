/**
 * Loading states of the vendor opportunity feed (app/vendor/opportunity-feed.tsx).
 *
 * useApp returns a plain object, as in vendorScreenRemainingBranches.test.tsx, so each test sets the
 * loading flags directly: still loading shows spinners, loaded and empty shows real zeros, and loaded
 * with data shows the data. The last test uses the real AppProvider to check that the store keeps the
 * feed in its loading state until GET /api/rfqs answers.
 */
import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import OpportunityFeed from '@/app/vendor/opportunity-feed';
import { AppProvider, useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { VendorOpportunity } from '@/lib/types';

// useApp is replaced so each test can set the loading flags. The real provider stays available for the
// last test, which hands useApp back to the real store.
jest.mock('@/lib/store', () => ({
  ...jest.requireActual('@/lib/store'),
  useApp: jest.fn(),
}));
jest.mock('@/lib/subscriptionPaymentClient', () => ({ fetchSubscriptionPricing: jest.fn() }));
jest.mock('@/app/components/Modals', () => ({ SubscriptionPaymentModal: () => null }));
const mockPush = jest.fn();
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: mockPush }) }));

const STAT_CARD_NAMES = [/Total RFQs/, /Open RFQs/, /Closed RFQs/, /Due Today Deadline RFQ/];
const LOADING = UI_STRINGS.loadingStates;

const makeOpportunity = (overrides: Partial<VendorOpportunity> = {}): VendorOpportunity => ({
  id: 'opp-direct',
  type: 'direct_invitation',
  rfqNumber: 'RFQ-LOAD-1',
  title: 'Centrifugal Pump Set',
  buyer: 'Loading Buyer Co',
  deadline: '2027-01-01',
  daysRemaining: 30,
  deliveryLocation: 'Pune / Maharashtra',
  estimatedValue: '₹1,000',
  status: 'pending_bid',
  lineItems: [],
  majorCategory: '',
  minorCategory: '',
  ...overrides,
});

const NETWORK_OPPORTUNITY = makeOpportunity({
  id: 'opp-network',
  type: 'network_marketplace',
  rfqNumber: 'RFQ-LOAD-2',
  title: 'Marketplace Valve Kit',
});

let store: Partial<ReturnType<typeof useApp>>;
const originalFetch = global.fetch;

function renderFeed() {
  return render(<OpportunityFeed onNavigateToBidForm={jest.fn()} />);
}

function rerenderFeed(rerender: (ui: React.ReactElement) => void) {
  rerender(<OpportunityFeed onNavigateToBidForm={jest.fn()} />);
}

function statCards() {
  return STAT_CARD_NAMES.map((name) => screen.getByRole('button', { name }));
}

beforeEach(() => {
  jest.clearAllMocks();
  store = {
    rfqs: [],
    vendorOpportunities: [],
    showToast: jest.fn(),
    addAuditLog: jest.fn(),
    vendorSubscription: 'premium',
    updateVendorSubscription: jest.fn(),
    vendorFreeCreditsRemaining: 5,
    vendorCatalogue: [],
    buyerVendors: [],
    // No session, so the screen makes no profile request of its own and every test stays synchronous.
    currentUserSession: null,
    refreshFromDB: jest.fn(),
    createVendorPaymentLink: jest.fn(),
    refreshVendorCredits: jest.fn(),
    vendorUnlockedRfqIds: [],
    isLoadingRFQs: false,
    isLoadingDB: false,
    isLoadingVendorCredits: false,
  };
  jest.mocked(useApp).mockImplementation(() => store as ReturnType<typeof useApp>);
  jest.mocked(fetchSubscriptionPricing).mockResolvedValue(null);
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('OpportunityFeed while the RFQ list is still loading', () => {
  beforeEach(() => {
    store.isLoadingRFQs = true;
  });

  test('shows spinners in the stat cards and tab counts instead of zeros', () => {
    renderFeed();

    for (const card of statCards()) {
      expect(within(card).getByRole('img', { name: LOADING.value })).toHaveAttribute(
        'data-testid',
        LOADING_INDICATOR_TEST_IDS.value
      );
      expect(within(card).queryByText('0')).not.toBeInTheDocument();
    }
    for (const tab of [
      screen.getByRole('button', { name: 'All Enquiries tab' }),
      screen.getByRole('button', { name: /My Buyer Enquiries/ }),
      screen.getByRole('button', { name: /Public Enquiries/ }),
      screen.getByRole('button', { name: /Submitted Bids/ }),
    ]) {
      expect(within(tab).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(within(tab).queryByText('0')).not.toBeInTheDocument();
    }
  });

  test('shows the loading state in place of the empty lists, and spinners for the match and pincode counts', () => {
    renderFeed();

    // Both sections of the default view load, and neither lists a row or reaches its empty state.
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(2);
    expect(screen.getAllByText(LOADING.messages.opportunities)).toHaveLength(2);
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    const catalogueSummaries = screen.getAllByRole('button', { name: /Catalogue Match/ });
    expect(catalogueSummaries).toHaveLength(2);
    for (const summary of catalogueSummaries) {
      expect(within(summary).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(summary).not.toHaveTextContent(/\b0\b/);
    }

    for (const filterName of ['Direct Pincode Filter', 'Network Pincode Filter']) {
      const filter = screen.getByRole('button', { name: filterName });
      expect(within(filter).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      fireEvent.click(filter);
      // The open dropdown loads too, instead of saying that no pincodes are available.
      expect(screen.getAllByText(LOADING.messages.opportunities)).toHaveLength(3);
      fireEvent.click(filter);
    }
  });

  test('loads the All Enquiries table, its pincode filter and the Submitted Bids list', () => {
    renderFeed();

    fireEvent.click(screen.getByRole('button', { name: 'All Enquiries tab' }));
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(1);
    expect(screen.getByText(LOADING.messages.opportunities)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pincode Filter' }));
    expect(screen.getAllByText(LOADING.messages.opportunities)).toHaveLength(2);

    fireEvent.click(screen.getByRole('button', { name: /Submitted Bids/ }));
    expect(screen.getByText(LOADING.messages.quotes)).toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
  });

  test('opens the status popup with a loading list and spinners for its counts', () => {
    renderFeed();

    fireEvent.click(screen.getByRole('button', { name: /Total RFQs/ }));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(LOADING.messages.rfqs)).toBeInTheDocument();
    // The RFQ count in the header and the "showing" footer.
    expect(within(dialog).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(within(dialog).queryByRole('table')).not.toBeInTheDocument();
  });
});

describe('OpportunityFeed once the RFQ list has loaded', () => {
  test('loaded and empty: shows real zero counts and no loading indicators', () => {
    renderFeed();

    for (const card of statCards()) {
      expect(within(card).getByText('0')).toBeInTheDocument();
    }
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.opportunities)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /Total RFQs/ }));
    expect(within(screen.getByRole('dialog')).queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  test('loaded with data: shows the counts and the RFQ rows, with no spinner', () => {
    store.vendorOpportunities = [makeOpportunity(), NETWORK_OPPORTUNITY];
    renderFeed();

    const [total, open, closed] = statCards();
    expect(within(total).getByText('2')).toBeInTheDocument();
    expect(within(open).getByText('2')).toBeInTheDocument();
    expect(within(closed).getByText('0')).toBeInTheDocument();
    expect(screen.getByText('Centrifugal Pump Set')).toBeInTheDocument();
    expect(screen.getByText('Marketplace Valve Kit')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  test('a background refresh of the reference data keeps the RFQs and counts on screen', () => {
    store.vendorOpportunities = [makeOpportunity()];
    const { rerender } = renderFeed();
    expect(within(statCards()[0]).getByText('1')).toBeInTheDocument();

    // The bootstrap re-fetch raises isLoadingDB. The plan is already known, so nothing blanks or spins.
    store.isLoadingDB = true;
    rerenderFeed(rerender);
    expect(within(statCards()[0]).getByText('1')).toBeInTheDocument();
    expect(screen.getByText('Centrifugal Pump Set')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });
});

describe('OpportunityFeed lock badge while the plan or the credit balance loads', () => {
  const lockSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.subscription });
  const upgradeButton = (container: HTMLElement) => container.querySelector('button.btn-amber');

  test('holds the lock behind a spinner until the plan is known, then shows the real access', async () => {
    store.vendorOpportunities = [NETWORK_OPPORTUNITY];
    store.vendorFreeCreditsRemaining = 0;
    store.vendorSubscription = null;
    store.isLoadingDB = true;
    const { container, rerender } = renderFeed();

    // The badge and the action both wait for the plan, and no upgrade prompt is shown yet.
    expect(lockSpinners()).toHaveLength(2);
    expect(upgradeButton(container)).not.toBeInTheDocument();

    // A paid plan arrives: the RFQ was never locked.
    store.vendorSubscription = 'connect';
    store.isLoadingDB = false;
    rerenderFeed(rerender);
    expect(lockSpinners()).toHaveLength(0);
    expect(upgradeButton(container)).not.toBeInTheDocument();

    // A free plan with no credits left: the lock is shown once both values are known.
    store.vendorSubscription = 'premium';
    rerenderFeed(rerender);
    expect(lockSpinners()).toHaveLength(0);
    const upgrade = upgradeButton(container);
    expect(upgrade).toBeInTheDocument();
    fireEvent.click(upgrade as HTMLElement);
    await waitFor(() => expect(fetchSubscriptionPricing).toHaveBeenCalledTimes(1));
  });

  test('waits for the first credit balance load before showing a lock', () => {
    store.vendorOpportunities = [NETWORK_OPPORTUNITY];
    store.vendorFreeCreditsRemaining = 0;
    store.isLoadingVendorCredits = true;
    const { container, rerender } = renderFeed();
    expect(lockSpinners()).toHaveLength(2);
    expect(upgradeButton(container)).not.toBeInTheDocument();

    store.isLoadingVendorCredits = false;
    rerenderFeed(rerender);
    expect(lockSpinners()).toHaveLength(0);
    expect(upgradeButton(container)).toBeInTheDocument();
  });
});

describe('OpportunityFeed with the real store', () => {
  test('stays in the loading state until GET /api/rfqs answers, then lists the RFQ', async () => {
    jest.mocked(useApp).mockImplementation(jest.requireActual<{ useApp: typeof useApp }>('@/lib/store').useApp);
    let releaseRfqs: () => void = () => undefined;
    const rfqsAnswered = new Promise<void>((resolve) => {
      releaseRfqs = resolve;
    });
    const liveRfq = {
      id: 'rfq-live-1',
      rfqNumber: 'RFQ-LIVE-1',
      title: 'Live Feed Gearbox Overhaul',
      sourcingMode: 'mode_1',
      status: 'Quotes Pending',
      category: 'Engineering Spares - Mechanical',
      createdAt: '2026-09-04T10:00:00.000Z',
      targetDeliveryDate: '2026-12-01',
      budget: 25000,
      buyerAccountName: 'Live Buyer Ltd',
      extractedEntities: [],
      quotes: [],
    };
    global.fetch = jest.fn((url: string) => {
      if (/\/api\/rfqs(\?|$)/.test(String(url))) {
        return rfqsAnswered.then(() => ({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [liveRfq] }),
        }));
      }
      return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
    }) as unknown as typeof fetch;

    render(
      <AppProvider>
        <OpportunityFeed onNavigateToBidForm={jest.fn()} />
      </AppProvider>
    );

    expect(within(statCards()[0]).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(screen.getAllByText(LOADING.messages.opportunities)).toHaveLength(2);

    await act(async () => {
      releaseRfqs();
    });
    expect(await screen.findByText(liveRfq.title)).toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.opportunities)).not.toBeInTheDocument();
    expect(within(statCards()[0]).getByText('1')).toBeInTheDocument();
  });
});
