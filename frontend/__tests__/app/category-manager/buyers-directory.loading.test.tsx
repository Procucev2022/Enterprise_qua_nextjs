import React from 'react';
import { act, render, screen, within } from '@testing-library/react';
import BuyersDirectory from '@/app/category-manager/buyers-directory';
import { useApp } from '@/lib/store';
import { fetchBuyerDirectoryKPIStats } from '@/lib/buyerProfileClient';
import { getUserPreference } from '@/lib/userPreferencesClient';
import type { BuyerAccount, RFQItem } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { DEFAULT_BUYER_DIRECTORY_COLUMNS, LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// Same client mocks as buyers-directoryCoverage.test.tsx, except that each test controls the
// directory stats request so its loading state can be observed.
jest.mock('@/lib/store', () => {
  const fn = jest.fn();
  return {
    useApp: fn,
    useOptionalApp: fn,
  };
});

jest.mock('@/lib/buyerProfileClient', () => {
  const actual = jest.requireActual('@/lib/buyerProfileClient');
  return {
    ...actual,
    fetchBuyerDirectoryKPIStats: jest.fn(),
  };
});

jest.mock('@/lib/documentVaultClient', () => ({
  fetchDocuments: jest.fn().mockResolvedValue([]),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

const mockUseApp = useApp as jest.Mock;
const mockFetchKPIStats = fetchBuyerDirectoryKPIStats as jest.Mock;
const mockGetUserPreference = getUserPreference as jest.Mock;

const S = UI_STRINGS.buyerDirectory;
const LOADING = UI_STRINGS.loadingStates;
const KPI_TITLES = [S.totalBuyers, S.subscriptionBuyers, S.totalRfqs, S.freeRfqs, S.paidRfqs];
const RFQ_KPI_TITLES = [S.totalRfqs, S.freeRfqs, S.paidRfqs];
// Copy the component writes inline rather than reading from UI_STRINGS.
const NO_BUYERS_FOUND = 'No buyer accounts found matching your query.';
const ACTIVE_VERIFIED_SUFFIX = 'Active Verified';
const FREE_TRIAL_SUFFIX = 'Free Trial';
const RFQ_SUFFIX = 'RFQ';
const RFQS_SUFFIX = 'RFQs';
const ZERO_SPEND = '₹0';

const BUYER_NAME = 'Loading Buyer Org';
const BUYER_ID = 'buyer-dir-loading-1';
const STATS_UNAVAILABLE = { success: false };
const DIRECTORY_STATS = { success: true, totalBuyers: 250, verifiedBuyers: 200, subscriptionBuyers: 40 };

interface StoreState {
  buyerAccounts?: BuyerAccount[];
  rfqs?: RFQItem[];
  isLoadingDB?: boolean;
  isLoadingRFQs?: boolean;
}

function mockStore({ buyerAccounts = [], rfqs = [], ...flags }: StoreState = {}) {
  mockUseApp.mockReturnValue({
    buyerAccounts,
    rfqs,
    auditLogs: [],
    setSelectedRFQForMatrix: jest.fn(),
    ...flags,
  });
}

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeBuyer(overrides: Partial<BuyerAccount> = {}): BuyerAccount {
  return {
    id: BUYER_ID,
    organizationName: BUYER_NAME,
    contactPerson: 'Asha Buyer',
    corporateEmail: 'asha@loading-buyer.test',
    city: 'Pune',
    sourcingMode: 'mode_1',
    subscriptionPlan: 'version_1',
    status: 'ACTIVE_VERIFIED',
    ...overrides,
  } as BuyerAccount;
}

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-dir-loading',
    rfqNumber: 'RFQ-DIR-LOADING',
    title: 'Directory Loading RFQ',
    category: 'Cables',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-12-01',
    budget: 125000,
    createdAt: '2026-09-01T00:00:00.000Z',
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
    buyerAccountId: BUYER_ID,
    ...overrides,
  };
}

/** The KPI card holding this title. */
function kpiCard(title: string): HTMLElement {
  return screen.getByText(title, { selector: 'p' }).closest('[role="group"]') as HTMLElement;
}

/** The figure printed under a KPI title. */
function kpiValue(title: string): HTMLElement {
  return screen.getByText(title, { selector: 'p' }).nextElementSibling as HTMLElement;
}

function buyerRow(): HTMLElement {
  return screen.getByText(BUYER_NAME).closest('tr') as HTMLElement;
}

/** Lets pending promise chains (the mount-time stats and column preference requests) settle. */
async function flushPromises() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('BuyersDirectory loading states', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchKPIStats.mockResolvedValue(STATS_UNAVAILABLE);
  });

  test('shows spinners for every KPI and a loading row, not zeros or "no buyers", while accounts and RFQs first load', () => {
    mockFetchKPIStats.mockReturnValue(deferred().promise);
    mockStore({ isLoadingDB: true, isLoadingRFQs: true });
    render(<BuyersDirectory />);

    KPI_TITLES.forEach((title) => {
      expect(within(kpiValue(title)).getByRole('img', { name: LOADING.value })).toBeInTheDocument();
      expect(kpiValue(title)).not.toHaveTextContent('0');
    });
    // The verified and free-trial subtexts wait with the counts they are derived from.
    expect(within(kpiCard(S.totalBuyers)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(within(kpiCard(S.subscriptionBuyers)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(screen.queryByText(`0 ${ACTIVE_VERIFIED_SUFFIX}`)).not.toBeInTheDocument();
    expect(screen.queryByText(`0 ${FREE_TRIAL_SUFFIX}`)).not.toBeInTheDocument();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.buyers);
    expect(screen.queryByText(NO_BUYERS_FOUND)).not.toBeInTheDocument();
    // Nothing is on screen yet, so nothing is shown as syncing.
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  test('lists the loaded buyers and shows their RFQ count, spend and the RFQ KPIs as loading while RFQs still load', async () => {
    mockGetUserPreference.mockResolvedValueOnce(
      DEFAULT_BUYER_DIRECTORY_COLUMNS.map((col) => (col.key === 'totalSpend' ? { ...col, visible: true } : col))
    );
    mockStore({ buyerAccounts: [makeBuyer({ totalRFQsCreated: 0, totalSpend: ZERO_SPEND })], isLoadingDB: false, isLoadingRFQs: true });
    render(<BuyersDirectory />);
    await flushPromises();

    const row = within(buyerRow());
    // The RFQ count and the sourced spend are both worked out from the RFQs.
    expect(row.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(row.queryByText(`0 ${RFQS_SUFFIX}`)).not.toBeInTheDocument();
    expect(row.queryByText(ZERO_SPEND)).not.toBeInTheDocument();
    RFQ_KPI_TITLES.forEach((title) => {
      expect(within(kpiValue(title)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });

    // The buyer counts do not depend on the RFQs.
    expect(kpiValue(S.totalBuyers)).toHaveTextContent('1');
    expect(within(kpiCard(S.totalBuyers)).getByText(`1 ${ACTIVE_VERIFIED_SUFFIX}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  test('keeps the buyer counts loading until the directory stats settle, then shows the stats', async () => {
    const stats = deferred<typeof DIRECTORY_STATS>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockStore({ buyerAccounts: [makeBuyer()], rfqs: [makeRfq()], isLoadingDB: false, isLoadingRFQs: false });
    render(<BuyersDirectory />);

    // Showing the loaded list's count first would make the figure jump when the stats arrive.
    expect(within(kpiValue(S.totalBuyers)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(kpiValue(S.subscriptionBuyers)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    // The RFQ figures and the rows do not wait for the stats.
    expect(kpiValue(S.totalRfqs)).toHaveTextContent('1');
    expect(within(buyerRow()).getByText(`1 ${RFQ_SUFFIX}`)).toBeInTheDocument();

    stats.resolve(DIRECTORY_STATS);
    await flushPromises();

    expect(kpiValue(S.totalBuyers)).toHaveTextContent('250');
    expect(within(kpiCard(S.totalBuyers)).getByText(`200 ${ACTIVE_VERIFIED_SUFFIX}`)).toBeInTheDocument();
    expect(kpiValue(S.subscriptionBuyers)).toHaveTextContent('40');
    expect(within(kpiCard(S.subscriptionBuyers)).getByText(`210 ${FREE_TRIAL_SUFFIX}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('falls back to the loaded accounts for the buyer counts when the stats request fails', async () => {
    mockFetchKPIStats.mockRejectedValue(new Error('stats unavailable'));
    mockStore({
      buyerAccounts: [
        makeBuyer(),
        makeBuyer({ id: 'buyer-dir-loading-2', organizationName: 'Pending Org', status: 'PENDING_VERIFICATION', subscriptionPlan: 'free_trial' }),
      ],
      isLoadingDB: false,
      isLoadingRFQs: false,
    });
    render(<BuyersDirectory />);
    await flushPromises();

    expect(kpiValue(S.totalBuyers)).toHaveTextContent('2');
    expect(within(kpiCard(S.totalBuyers)).getByText(`1 ${ACTIVE_VERIFIED_SUFFIX}`)).toBeInTheDocument();
    expect(kpiValue(S.subscriptionBuyers)).toHaveTextContent('1');
    expect(within(kpiCard(S.subscriptionBuyers)).getByText(`1 ${FREE_TRIAL_SUFFIX}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('keeps the buyer counts and the paid/free split loading without stats until the accounts arrive', async () => {
    mockStore({ isLoadingDB: true, isLoadingRFQs: false });
    const { rerender } = render(<BuyersDirectory />);
    await flushPromises();

    expect(within(kpiValue(S.totalBuyers)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    // The RFQs have loaded (there are none), so the total is a real zero. Paid and free RFQs are
    // classified against the accounts, which are still loading.
    expect(kpiValue(S.totalRfqs)).toHaveTextContent('0');
    expect(within(kpiValue(S.freeRfqs)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(kpiValue(S.paidRfqs)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toBeInTheDocument();

    mockStore({ buyerAccounts: [makeBuyer()], isLoadingDB: false, isLoadingRFQs: false });
    rerender(<BuyersDirectory />);

    expect(kpiValue(S.totalBuyers)).toHaveTextContent('1');
    expect(kpiValue(S.freeRfqs)).toHaveTextContent('0');
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  test('shows real zeros and the "no buyers" row once everything has loaded with no data', async () => {
    mockStore({ isLoadingDB: false, isLoadingRFQs: false });
    render(<BuyersDirectory />);
    await flushPromises();

    KPI_TITLES.forEach((title) => expect(kpiValue(title)).toHaveTextContent('0'));
    expect(within(kpiCard(S.totalBuyers)).getByText(`0 ${ACTIVE_VERIFIED_SUFFIX}`)).toBeInTheDocument();
    expect(within(kpiCard(S.subscriptionBuyers)).getByText(`0 ${FREE_TRIAL_SUFFIX}`)).toBeInTheDocument();
    expect(screen.getByText(NO_BUYERS_FOUND)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  test('shows the loaded figures with no spinner once accounts, RFQs and stats have loaded', async () => {
    mockStore({
      buyerAccounts: [makeBuyer()],
      rfqs: [makeRfq(), makeRfq({ id: 'rfq-dir-loading-2', rfqNumber: 'RFQ-DIR-LOADING-2' })],
      isLoadingDB: false,
      isLoadingRFQs: false,
    });
    render(<BuyersDirectory />);
    await flushPromises();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(within(buyerRow()).getByText(`2 ${RFQS_SUFFIX}`)).toBeInTheDocument();
    expect(kpiValue(S.totalRfqs)).toHaveTextContent('2');
    // The buyer is on a subscription plan, so both RFQs are paid.
    expect(kpiValue(S.paidRfqs)).toHaveTextContent('2');
    expect(kpiValue(S.freeRfqs)).toHaveTextContent('0');
  });

  test('keeps the rows with a syncing badge, not a loading row, while the bootstrap re-fetches accounts on screen', async () => {
    mockStore({ buyerAccounts: [makeBuyer()], rfqs: [makeRfq()], isLoadingDB: true, isLoadingRFQs: false });
    const { rerender } = render(<BuyersDirectory />);
    await flushPromises();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
    expect(kpiValue(S.totalBuyers)).toHaveTextContent('1');
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();

    mockStore({ buyerAccounts: [makeBuyer()], rfqs: [makeRfq()], isLoadingDB: false, isLoadingRFQs: false });
    rerender(<BuyersDirectory />);

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
  });

  test.each([
    ['returns stats', (stats: Deferred<unknown>) => stats.resolve(DIRECTORY_STATS)],
    ['returns no stats', (stats: Deferred<unknown>) => stats.resolve(STATS_UNAVAILABLE)],
    ['fails', (stats: Deferred<unknown>) => stats.reject(new Error('stats unavailable'))],
  ])('ignores a directory stats request that %s after the directory has unmounted', async (_case, settle) => {
    const stats = deferred<unknown>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockStore({ buyerAccounts: [makeBuyer()], isLoadingDB: false, isLoadingRFQs: false });
    const { unmount } = render(<BuyersDirectory />);
    unmount();

    settle(stats);
    await flushPromises();

    expect(screen.queryByText(BUYER_NAME)).not.toBeInTheDocument();
  });
});
