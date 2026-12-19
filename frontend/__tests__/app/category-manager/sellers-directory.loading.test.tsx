import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import SellersDirectory from '@/app/category-manager/sellers-directory';
import { useApp } from '@/lib/store';
import * as rfqClient from '@/lib/rfqClient';
import { fetchSellerDirectoryKPIStats } from '@/lib/accountDocumentsClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// Same store and vendor-client mocks as sellers-directoryCoverage.test.tsx. The directory stats
// request is mocked as well, so each test controls when it settles.
jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/rfqClient', () => {
  const actual = jest.requireActual('@/lib/rfqClient');
  return {
    ...actual,
    fetchAllVendors: jest.fn(),
  };
});

jest.mock('@/lib/accountDocumentsClient', () => {
  const actual = jest.requireActual('@/lib/accountDocumentsClient');
  return {
    ...actual,
    fetchSellerDirectoryKPIStats: jest.fn(),
  };
});

type Fixture = Record<string, unknown>;

const mockUseApp = useApp as jest.Mock;
const mockFetchAllVendors = rfqClient.fetchAllVendors as jest.Mock;
const mockFetchKPIStats = fetchSellerDirectoryKPIStats as jest.Mock;

const S = UI_STRINGS.sellerDirectory;
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const COUNT_TITLES = [S.totalSuppliersCatalog, S.registeredVendorAccounts, S.subscriptionVendors, S.networkSuppliers, S.buyerUploadedCard];
// Copy the component writes inline rather than reading from UI_STRINGS.
const SEARCHING_HINT = 'Searching...';

const STATS_UNAVAILABLE = { success: false };
const DIRECTORY_STATS = {
  success: true,
  totalSuppliers: 600,
  vendorLoginsCount: 180,
  catalogOnlySuppliersCount: 420,
  subscriptionVendors: 120,
  networkSuppliers: 450,
  buyerUploaded: 150,
  verifiedActive: 500,
};

const NETWORK_VENDOR: Fixture = {
  id: 'v-net-loading',
  name: 'Network Loading Supplier',
  email: 'net@loading.test',
  source: 'procucev_network',
  majorCategory: 'Fasteners',
  status: 'ACTIVE_VERIFIED',
  matchScore: 80,
  rating: 4.5,
};

const UPLOADED_VENDOR: Fixture = {
  id: 'v-upl-loading',
  name: 'Uploaded Loading Supplier',
  email: 'upl@loading.test',
  majorCategory: 'Castings',
  qualityScore: 70,
  rating: 4,
};

const QUOTED_RFQ: Fixture = {
  id: 'rfq-sellers-loading',
  rfqNumber: 'RFQ-SELLERS-LOADING',
  title: 'Quoted enquiry',
  quotes: [
    { vendorId: 'v-net-loading', vendorName: 'Network Loading Supplier', totalPrice: 100 },
    { vendorId: 'v-upl-loading', vendorName: 'Uploaded Loading Supplier', totalPrice: 120 },
  ],
};

function setStore(state: Fixture = {}): void {
  mockUseApp.mockReturnValue(state);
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

function vendorPage(candidates: Fixture[]) {
  return { success: true, candidates };
}

/** The KPI card holding this title. */
function cardOf(title: string): HTMLElement {
  return screen.getByText(title, { selector: 'p' }).parentElement as HTMLElement;
}

/** The figure printed under a KPI title. */
function valueOf(title: string): HTMLElement {
  return screen.getByText(title, { selector: 'p' }).nextElementSibling as HTMLElement;
}

/** Lets pending promise chains (vendor lookup, directory stats) settle. */
async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

describe('SellersDirectory loading states', () => {
  beforeEach(() => {
    mockUseApp.mockReset();
    mockFetchAllVendors.mockReset();
    mockFetchKPIStats.mockReset();
    mockFetchKPIStats.mockResolvedValue(STATS_UNAVAILABLE);
    mockFetchAllVendors.mockResolvedValue(vendorPage([]));
  });

  test('shows spinners for every KPI, a loading row and a loading category option while nothing has loaded', () => {
    mockFetchAllVendors.mockReturnValue(deferred().promise);
    mockFetchKPIStats.mockReturnValue(deferred().promise);
    setStore({ isLoadingVendors: true, isLoadingRFQs: true, isLoadingCategoryTaxonomy: true });
    render(<SellersDirectory />);

    COUNT_TITLES.forEach((title) => {
      expect(within(valueOf(title)).getByRole('img', { name: LOADING.value })).toBeInTheDocument();
      expect(valueOf(title)).not.toHaveTextContent('0');
    });
    // The verified and free-tier subtexts wait with the counts they are derived from.
    expect(within(cardOf(S.totalSuppliersCatalog)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(within(cardOf(S.subscriptionVendors)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    // The average score and rating are spinners, not dashes.
    expect(within(cardOf(S.avgScore)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    expect(within(cardOf(S.avgScore)).queryByText(EMPTY_VALUE)).not.toBeInTheDocument();
    expect(within(valueOf(S.quotedOpportunities)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.vendors);
    expect(screen.queryByText(S.noSellersFound)).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: LOADING.messages.categories })).toBeDisabled();
    // The existing searching hint still marks the vendor request.
    expect(screen.getByText(SEARCHING_HINT)).toBeInTheDocument();
  });

  test('keeps the supplier counts loading until the directory stats settle, then shows the stats', async () => {
    const stats = deferred<typeof DIRECTORY_STATS>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockFetchAllVendors.mockResolvedValue(vendorPage([NETWORK_VENDOR]));
    setStore({ buyerVendors: [UPLOADED_VENDOR], rfqs: [QUOTED_RFQ], isLoadingVendors: false, isLoadingRFQs: false });
    render(<SellersDirectory />);
    await screen.findByText(String(NETWORK_VENDOR.name));

    // Showing the loaded list's counts first would make them jump when the stats arrive.
    COUNT_TITLES.forEach((title) => {
      expect(within(valueOf(title)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });
    // Values that never come from the stats do not wait for them.
    expect(within(cardOf(S.avgScore)).getByText('75')).toBeInTheDocument();
    expect(valueOf(S.quotedOpportunities)).toHaveTextContent('2');
    expect(screen.getByText(String(UPLOADED_VENDOR.name))).toBeInTheDocument();

    stats.resolve(DIRECTORY_STATS);
    await flushPromises();

    expect(valueOf(S.totalSuppliersCatalog)).toHaveTextContent('600');
    expect(within(cardOf(S.totalSuppliersCatalog)).getByText(formatString(S.catalogOnlySubtext, { verified: '500', catalogOnly: '420' }))).toBeInTheDocument();
    expect(valueOf(S.registeredVendorAccounts)).toHaveTextContent('180');
    expect(valueOf(S.subscriptionVendors)).toHaveTextContent('120');
    expect(within(cardOf(S.subscriptionVendors)).getByText(formatString(S.freeTierSubtext, { count: '480' }))).toBeInTheDocument();
    expect(valueOf(S.networkSuppliers)).toHaveTextContent('450');
    expect(valueOf(S.buyerUploadedCard)).toHaveTextContent('150');
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('lists stored suppliers but keeps the counts and averages loading until the network suppliers arrive', async () => {
    const vendors = deferred<ReturnType<typeof vendorPage>>();
    mockFetchAllVendors.mockReturnValue(vendors.promise);
    setStore({ buyerVendors: [UPLOADED_VENDOR], isLoadingVendors: false, isLoadingRFQs: false });
    render(<SellersDirectory />);
    await flushPromises();

    expect(screen.getByText(String(UPLOADED_VENDOR.name))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    // Without directory stats the counts come from the whole list, which is still loading.
    COUNT_TITLES.forEach((title) => {
      expect(within(valueOf(title)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });
    expect(within(cardOf(S.avgScore)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);

    vendors.resolve(vendorPage([NETWORK_VENDOR]));
    await flushPromises();

    expect(valueOf(S.totalSuppliersCatalog)).toHaveTextContent('2');
    expect(within(cardOf(S.totalSuppliersCatalog)).getByText(formatString(S.catalogOnlySubtext, { verified: '1', catalogOnly: '2' }))).toBeInTheDocument();
    expect(valueOf(S.networkSuppliers)).toHaveTextContent('1');
    expect(valueOf(S.buyerUploadedCard)).toHaveTextContent('1');
    expect(within(cardOf(S.avgScore)).getByText('75')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('shows real zeros, dashes and the empty message once everything has loaded with no suppliers', async () => {
    setStore({ isLoadingVendors: false, isLoadingRFQs: false, isLoadingCategoryTaxonomy: false });
    render(<SellersDirectory />);
    await waitFor(() => expect(screen.queryByText(SEARCHING_HINT)).not.toBeInTheDocument());
    await flushPromises();

    COUNT_TITLES.forEach((title) => expect(valueOf(title)).toHaveTextContent('0'));
    expect(within(cardOf(S.totalSuppliersCatalog)).getByText(formatString(S.catalogOnlySubtext, { verified: '0', catalogOnly: '0' }))).toBeInTheDocument();
    expect(within(cardOf(S.avgScore)).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(within(cardOf(S.avgScore)).getByText(`★ ${EMPTY_VALUE}`)).toBeInTheDocument();
    expect(valueOf(S.quotedOpportunities)).toHaveTextContent('0');
    expect(screen.getByText(S.noSellersFound)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryByRole('option', { name: LOADING.messages.categories })).not.toBeInTheDocument();
  });

  test('keeps matching rows and counts on screen while a search re-queries the server', async () => {
    const requery = deferred<ReturnType<typeof vendorPage>>();
    mockFetchAllVendors.mockResolvedValueOnce(vendorPage([NETWORK_VENDOR])).mockReturnValueOnce(requery.promise);
    setStore({ isLoadingVendors: false, isLoadingRFQs: false });
    render(<SellersDirectory />);
    await screen.findByText(String(NETWORK_VENDOR.name));
    await flushPromises();

    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: 'Network' } });
    await waitFor(() => expect(mockFetchAllVendors).toHaveBeenCalledTimes(2));

    expect(screen.getByText(SEARCHING_HINT)).toBeInTheDocument();
    expect(screen.getByText(String(NETWORK_VENDOR.name))).toBeInTheDocument();
    expect(valueOf(S.totalSuppliersCatalog)).toHaveTextContent('1');
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();

    requery.resolve(vendorPage([NETWORK_VENDOR]));
    await flushPromises();

    expect(screen.queryByText(SEARCHING_HINT)).not.toBeInTheDocument();
    expect(screen.getByText(String(NETWORK_VENDOR.name))).toBeInTheDocument();
  });

  test('shows a loading row, not "no vendors found", while a search with no local match re-queries the server', async () => {
    const requery = deferred<ReturnType<typeof vendorPage>>();
    mockFetchAllVendors.mockResolvedValueOnce(vendorPage([NETWORK_VENDOR])).mockReturnValueOnce(requery.promise);
    setStore({ isLoadingVendors: false, isLoadingRFQs: false });
    render(<SellersDirectory />);
    await screen.findByText(String(NETWORK_VENDOR.name));

    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: 'no-local-match' } });
    await waitFor(() => expect(mockFetchAllVendors).toHaveBeenCalledTimes(2));

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.vendors);
    expect(screen.queryByText(S.noSellersFound)).not.toBeInTheDocument();

    requery.resolve(vendorPage([]));
    await flushPromises();

    expect(screen.getByText(S.noSellersFound)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  test('drops the loading category option once the taxonomy has categories, even while it re-fetches', async () => {
    setStore({ categoryTaxonomy: [], isLoadingCategoryTaxonomy: true, isLoadingVendors: false, isLoadingRFQs: false });
    const { rerender } = render(<SellersDirectory />);
    await flushPromises();
    expect(screen.getByRole('option', { name: LOADING.messages.categories })).toBeInTheDocument();

    setStore({
      categoryTaxonomy: [{ majorCategory: 'Packaging' }],
      isLoadingCategoryTaxonomy: true,
      isLoadingVendors: false,
      isLoadingRFQs: false,
    });
    rerender(<SellersDirectory />);

    expect(screen.queryByRole('option', { name: LOADING.messages.categories })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Packaging' })).toBeInTheDocument();
  });

  test('falls back to the loaded list for the supplier counts when the stats request fails', async () => {
    mockFetchKPIStats.mockRejectedValue(new Error('stats unavailable'));
    mockFetchAllVendors.mockResolvedValue(vendorPage([NETWORK_VENDOR]));
    setStore({ buyerVendors: [UPLOADED_VENDOR], isLoadingVendors: false, isLoadingRFQs: false });
    render(<SellersDirectory />);
    await screen.findByText(String(NETWORK_VENDOR.name));
    await flushPromises();

    expect(valueOf(S.totalSuppliersCatalog)).toHaveTextContent('2');
    expect(valueOf(S.networkSuppliers)).toHaveTextContent('1');
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test.each([
    ['returns stats', (stats: Deferred<unknown>) => stats.resolve(DIRECTORY_STATS)],
    ['returns no stats', (stats: Deferred<unknown>) => stats.resolve(STATS_UNAVAILABLE)],
    ['fails', (stats: Deferred<unknown>) => stats.reject(new Error('stats unavailable'))],
  ])('ignores a directory stats request that %s after the directory has unmounted', async (_case, settle) => {
    const stats = deferred<unknown>();
    mockFetchKPIStats.mockReturnValue(stats.promise);
    mockFetchAllVendors.mockResolvedValue(vendorPage([NETWORK_VENDOR]));
    setStore({ isLoadingVendors: false, isLoadingRFQs: false });
    const { unmount } = render(<SellersDirectory />);
    await screen.findByText(String(NETWORK_VENDOR.name));
    unmount();

    settle(stats);
    await flushPromises();

    expect(screen.queryByText(String(NETWORK_VENDOR.name))).not.toBeInTheDocument();
  });
});
