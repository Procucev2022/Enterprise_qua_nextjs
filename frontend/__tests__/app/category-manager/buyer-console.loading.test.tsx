import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import BuyerConsole from '@/app/category-manager/buyer-console';
import { useApp } from '@/lib/store';
import { fetchBuyerDirectoryKPIStats } from '@/lib/buyerProfileClient';
import type { BuyerAccount, RFQItem } from '@/lib/types';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS, formatCurrency } from '@/lib/constants';

// Same client mocks as buyer-console.test.tsx. That file renders the real AppProvider; these
// tests mock useApp with a plain object instead, so each loading flag can be set directly.
jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
  clearUserPreferencesCache: jest.fn(),
  purgeLegacyClientStorage: jest.fn(),
}));

jest.mock('@/lib/reportsClient', () => ({
  exportReportToCsv: jest.fn(),
}));

jest.mock('@/lib/buyerProfileClient', () => {
  const actual = jest.requireActual('@/lib/buyerProfileClient');
  return {
    ...actual,
    fetchBuyerDirectoryKPIStats: jest.fn(),
  };
});

const mockUseApp = useApp as jest.MockedFunction<typeof useApp>;
const mockFetchKPIStats = fetchBuyerDirectoryKPIStats as jest.Mock;

const S = UI_STRINGS.buyerConsole;
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
// Copy the component writes inline rather than reading from UI_STRINGS.
const NO_BUYER_RFQS = /No active RFQ records found for this buyer profile/;
const BUYER_NAME = 'Asha Buyer';
const BUYER_ID = 'buyer-loading-1';

interface StoreState {
  rfqs?: RFQItem[];
  buyerAccounts?: BuyerAccount[];
  isLoadingRFQs?: boolean;
  isLoadingDB?: boolean;
  refreshFromDB?: jest.Mock;
  refreshRFQs?: jest.Mock;
}

function mockStore({ rfqs = [], buyerAccounts = [], ...rest }: StoreState = {}) {
  const store = {
    rfqs,
    buyerAccounts,
    refreshFromDB: jest.fn().mockResolvedValue(undefined),
    refreshRFQs: jest.fn().mockResolvedValue(undefined),
    ...rest,
  };
  mockUseApp.mockReturnValue(store as unknown as ReturnType<typeof useApp>);
  return store;
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void } {
  let resolve: (value: T) => void = () => undefined;
  let reject: (reason: unknown) => void = () => undefined;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAccount(overrides: Partial<BuyerAccount> = {}): BuyerAccount {
  return {
    id: BUYER_ID,
    organizationName: 'Loading Buyer Org',
    corporateEmail: 'asha@loading-buyer.test',
    contactPerson: BUYER_NAME,
    mobileNumber: '+91 90000 00009',
    gstin: '27AAAAA0000A1Z5',
    industrySector: 'Testing',
    sourcingMode: 'mode_1',
    subscriptionPlan: 'version_1',
    remainingFreeRFQs: 5,
    accountSource: 'web_registration',
    status: 'ACTIVE_VERIFIED',
    primaryPlantLocation: 'Pune',
    createdDate: '2026-01-01',
    ...overrides,
  } as BuyerAccount;
}

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-buyer-loading',
    rfqNumber: 'RFQ-BUYER-LOADING',
    title: 'Loading Buyer RFQ',
    category: 'Cables',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 3,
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
  return screen.getByText(title).parentElement as HTMLElement;
}

function buyerRow(): HTMLElement {
  return screen.getByText(BUYER_NAME).closest('tr') as HTMLElement;
}

function renderConsole() {
  return render(<BuyerConsole onNavigateToMatrix={jest.fn()} onNavigateToEvaluation={jest.fn()} />);
}

/** Lets pending promise chains (the mount-time directory stats request, a refresh) settle. */
async function flushPromises() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('BuyerConsole loading states', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchKPIStats.mockResolvedValue({ success: true, totalBuyers: 1 });
  });

  test('shows spinners for the KPIs and the total, and a loading row in the table, while buyer accounts first load', () => {
    mockFetchKPIStats.mockReturnValue(deferred().promise);
    mockStore({ isLoadingDB: true, isLoadingRFQs: true });
    renderConsole();

    [S.kpiSpendTitle, S.kpiVolumeTitle, S.kpiAvgQuotesTitle].forEach((title) => {
      expect(within(kpiCard(title)).getByRole('img', { name: LOADING.value })).toBeInTheDocument();
    });
    expect(screen.queryByText(formatCurrency(0))).not.toBeInTheDocument();
    expect(screen.queryByText(new RegExp(`^0 ${S.rfqsLiveSuffix}`))).not.toBeInTheDocument();
    expect(screen.queryAllByText(EMPTY_VALUE)).toHaveLength(0);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.buyers);
    expect(screen.queryByText(S.noBuyersFound)).not.toBeInTheDocument();
    expect(screen.queryByText(S.showingEmptyPagination)).not.toBeInTheDocument();
    // Nothing is on screen yet, so there is nothing to show as syncing.
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  test('lists the loaded buyers and shows their RFQ figures and drill-down as loading while RFQs are still loading', async () => {
    mockStore({ buyerAccounts: [makeAccount()], isLoadingDB: false, isLoadingRFQs: true });
    renderConsole();
    await flushPromises();

    const row = within(buyerRow());
    // Total RFQs, active RFQs, sourced spend and average quotes all wait for the RFQs.
    expect(row.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(4);
    expect(row.queryByText(formatCurrency(0))).not.toBeInTheDocument();
    expect(within(kpiCard(S.kpiSpendTitle)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    // The directory total does not depend on the RFQs.
    expect(screen.getByText(formatString(S.showingPagination, { start: 1, end: 1, total: '1' }))).toBeInTheDocument();

    fireEvent.click(row.getByRole('button', { name: new RegExp(UI_STRINGS.actions.reviewRfqDetails, 'i') }));

    const drillDown = screen.getByText(/Sourcing Details for/).closest('#buyer-drilldown-section') as HTMLElement;
    expect(within(drillDown).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.rfqs);
    const dispatchBadge = within(drillDown).getByText('total dispatches');
    expect(within(dispatchBadge).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(drillDown).queryByText(NO_BUYER_RFQS)).not.toBeInTheDocument();
  });

  test('keeps the total as loading until the directory stats request settles, unless a filter narrows the list', async () => {
    const stats = deferred<{ success: boolean; totalBuyers: number }>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockStore({ buyerAccounts: [makeAccount()], isLoadingDB: false, isLoadingRFQs: false });
    renderConsole();

    const footerTotal = () => screen.queryByText(/^Showing /);
    expect(footerTotal()).not.toBeInTheDocument();
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(1);

    // A search total comes from the loaded list, so it does not wait for the directory stats.
    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: BUYER_NAME } });
    expect(footerTotal()).toHaveTextContent(formatString(S.showingPagination, { start: 1, end: 1, total: '1' }));
    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: '' } });
    expect(footerTotal()).not.toBeInTheDocument();

    stats.resolve({ success: true, totalBuyers: 250 });
    await flushPromises();

    expect(footerTotal()).toHaveTextContent(formatString(S.showingPagination, { start: 1, end: 100, total: '250' }));
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('falls back to the loaded list for the total when the directory stats request fails', async () => {
    mockFetchKPIStats.mockRejectedValue(new Error('stats unavailable'));
    mockStore({ buyerAccounts: [makeAccount()], isLoadingDB: false, isLoadingRFQs: false });
    renderConsole();
    await flushPromises();

    expect(screen.getByText(formatString(S.showingPagination, { start: 1, end: 1, total: '1' }))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('shows the real empty state and zero figures once loading has finished with no buyer accounts', async () => {
    mockFetchKPIStats.mockResolvedValue({ success: true, totalBuyers: 0 });
    mockStore({ isLoadingDB: false, isLoadingRFQs: false });
    renderConsole();
    await flushPromises();

    expect(screen.getByText(S.noBuyersFound)).toBeInTheDocument();
    expect(screen.getByText(S.showingEmptyPagination)).toBeInTheDocument();
    expect(within(kpiCard(S.kpiSpendTitle)).getByText(formatCurrency(0))).toBeInTheDocument();
    expect(within(kpiCard(S.kpiVolumeTitle)).getByText(`0 ${S.rfqsLiveSuffix}`)).toBeInTheDocument();
    expect(within(kpiCard(S.kpiAvgQuotesTitle)).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  test('shows the loaded figures with no spinner, and the real "no RFQs" drill-down for a buyer without any', async () => {
    mockStore({
      buyerAccounts: [makeAccount(), makeAccount({ id: 'buyer-no-rfqs', contactPerson: 'Ravi Idle', organizationName: 'Idle Org', corporateEmail: 'ravi@idle.test' })],
      rfqs: [makeRfq()],
      isLoadingDB: false,
      isLoadingRFQs: false,
    });
    renderConsole();
    await flushPromises();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(within(kpiCard(S.kpiSpendTitle)).getByText(formatCurrency(125000))).toBeInTheDocument();
    expect(within(kpiCard(S.kpiVolumeTitle)).getByText(`1 ${S.rfqsLiveSuffix}`)).toBeInTheDocument();
    expect(within(buyerRow()).getByText(formatCurrency(125000))).toBeInTheDocument();

    const idleRow = screen.getByText('Ravi Idle').closest('tr') as HTMLElement;
    fireEvent.click(within(idleRow).getByRole('button', { name: new RegExp(UI_STRINGS.actions.reviewRfqDetails, 'i') }));
    expect(screen.getByText(NO_BUYER_RFQS)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  test('keeps the rows on screen with a syncing badge while a refresh is in flight', async () => {
    const refresh = deferred<void>();
    mockStore({
      buyerAccounts: [makeAccount()],
      rfqs: [makeRfq()],
      isLoadingDB: false,
      isLoadingRFQs: false,
      refreshFromDB: jest.fn(() => refresh.promise),
    });
    renderConsole();
    await flushPromises();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: S.refreshBtn }));

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();

    refresh.resolve();
    await flushPromises();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
  });

  test('shows a syncing badge, not a loading row, while the bootstrap re-fetches buyer accounts already on screen', async () => {
    mockStore({ buyerAccounts: [makeAccount()], rfqs: [makeRfq()], isLoadingDB: true, isLoadingRFQs: false });
    renderConsole();
    await flushPromises();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
    expect(screen.getByText(BUYER_NAME)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('ignores a directory stats response that arrives after the console has unmounted', async () => {
    const stats = deferred<{ success: boolean; totalBuyers: number }>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockStore({ buyerAccounts: [makeAccount()], isLoadingDB: false, isLoadingRFQs: false });
    const { unmount } = renderConsole();
    unmount();

    stats.resolve({ success: true, totalBuyers: 5 });
    await flushPromises();

    expect(screen.queryByText(BUYER_NAME)).not.toBeInTheDocument();
  });
});
