import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import VendorConsole from '@/app/category-manager/vendor-console';
import { useApp } from '@/lib/store';
import { fetchAllVendors } from '@/lib/rfqClient';
import { fetchCategoryTaxonomy } from '@/lib/buyerProfileClient';
import { getMajorCategories, getMinorCategories } from '@/lib/categoryTaxonomy';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS, formatCurrency } from '@/lib/constants';
import type { RFQItem, RFQVendorCandidate } from '@/lib/types';

// Same client mocks as vendor-console-behavior.test.tsx and vendor-console-table.test.tsx.
jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/rfqClient', () => ({ fetchAllVendors: jest.fn() }));
jest.mock('@/lib/buyerProfileClient', () => ({ fetchCategoryTaxonomy: jest.fn() }));
jest.mock('@/lib/categoryTaxonomy', () => ({ getMajorCategories: jest.fn(), getMinorCategories: jest.fn(() => []) }));
jest.mock('@/lib/reportsClient', () => ({ exportReportToCsv: jest.fn() }));

const mockUseApp = useApp as jest.Mock;
const mockFetchAllVendors = fetchAllVendors as jest.Mock;
const mockFetchCategoryTaxonomy = fetchCategoryTaxonomy as jest.Mock;

const LOADING = UI_STRINGS.loadingStates;
// Copy the component writes inline rather than reading from UI_STRINGS.
const ALL_SUPPLIERS_TAB = /All Suppliers/;
const NO_VENDORS_FOUND = 'No Vendors Found';
const NO_BIDS_FOUND = 'No active bids or quotes found in category database for this vendor.';
const NO_CATEGORIES = 'No categories';
const TOTAL_SUPPLIERS_SUMMARY = /total suppliers/;
const DIVISION = 'Cables';

const networkVendor: RFQVendorCandidate = {
  id: 'vc-network',
  name: 'Network Loading Co',
  contactPerson: 'Nina Network',
  email: 'nina@network.test',
  phone: '9876543210',
  majorCategory: DIVISION,
  minorCategories: [],
  location: 'Pune',
  pincode: '411001',
  rating: 4.5,
  source: 'procucev_network',
  alreadyInvited: false,
};

const selfVendor: RFQVendorCandidate = {
  ...networkVendor,
  id: 'vc-self',
  name: 'Self Loading Co',
  contactPerson: 'Sam Self',
  email: 'sam@self.test',
  source: 'self_onboarded',
};

const awardedRfq: RFQItem = {
  id: 'vc-rfq',
  rfqNumber: 'RFQ-VC-LOADING',
  title: 'Vendor console loading RFQ',
  category: DIVISION,
  sourcingMode: 'mode_1',
  status: 'PO Generated',
  quotesCount: 1,
  targetDeliveryDate: '2026-12-01',
  budget: 8000,
  createdAt: '2026-10-01',
  chasingActive: false,
  extractedEntities: [],
  awardedVendor: networkVendor.name,
  awardedAmount: 5000,
  quotes: [
    {
      vendorId: networkVendor.id,
      vendorName: networkVendor.name,
      vendorCategory: 'Client List',
      unitPrice: 100,
      totalPrice: 5000,
      leadTimeDays: 6,
      aiMatchScore: 90,
      warrantyYears: 1,
      complianceStatus: 'Fully Compliant',
      paymentTerms: 'Net 30',
      remarks: 'Loading remarks',
    },
  ],
};

function page(candidates: RFQVendorCandidate[], pageNumber = 1, totalPages = 1) {
  return {
    success: true,
    candidates,
    pagination: { page: pageNumber, pageSize: 20, total: candidates.length, totalPages },
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function renderConsole() {
  return render(<VendorConsole onNavigateToMatrix={jest.fn()} />);
}

/** The stream bar: the three supplier tabs with their counters and the summary line. */
function streamBar(): HTMLElement {
  return screen.getByRole('button', { name: ALL_SUPPLIERS_TAB }).parentElement?.parentElement as HTMLElement;
}

function openVendor(id: string): HTMLElement {
  fireEvent.click(
    within(screen.getByTestId(`vendor-card-${id}`)).getByRole('button', { name: UI_STRINGS.actions.reviewVendorPerformance })
  );
  return screen.getByRole('dialog');
}

function minorPlaceholder(): string | null {
  return within(screen.getByRole('combobox', { name: 'Category' })).getAllByRole('option')[0].textContent;
}

/** Lets pending promise chains (vendor page, taxonomy) settle. */
async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  jest.resetAllMocks();
  mockUseApp.mockReturnValue({ rfqs: [], isLoadingRFQs: false });
  (getMajorCategories as jest.Mock).mockReturnValue([DIVISION]);
  (getMinorCategories as jest.Mock).mockReturnValue([]);
  mockFetchCategoryTaxonomy.mockResolvedValue({ success: true, data: [] });
  mockFetchAllVendors.mockResolvedValue(page([networkVendor, selfVendor]));
});

describe('VendorConsole loading states', () => {
  test('shows 20 fixed-height skeleton rows inside the table and shimmer placeholders, not zeros or "No Vendors Found", during the first vendor load', async () => {
    mockFetchAllVendors.mockReturnValue(deferred().promise);
    renderConsole();
    await flushPromises();

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.vendors);
    expect(screen.queryByText(NO_VENDORS_FOUND)).not.toBeInTheDocument();
    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('columnheader').length).toBeGreaterThan(0);
    const skeletonRows = within(table).getAllByTestId('vendor-console-skeleton-row');
    expect(skeletonRows).toHaveLength(20);
    skeletonRows.forEach((row) => expect(row.className).toContain('h-10'));
    // Three stream tab shimmer placeholders and one summary shimmer placeholder (no circular spinner rings).
    expect(within(streamBar()).getAllByTestId('vendor-tab-count-skeleton')).toHaveLength(3);
    expect(within(streamBar()).getByTestId('vendor-summary-skeleton')).toBeInTheDocument();
    expect(within(streamBar()).getAllByRole('img', { name: LOADING.value })).toHaveLength(4);
    expect(within(streamBar()).queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(TOTAL_SUPPLIERS_SUMMARY)).not.toBeInTheDocument();
    expect(mockFetchCategoryTaxonomy).not.toHaveBeenCalled();
    // Nothing is on screen yet, so nothing is shown as syncing.
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  test('shows the real empty state and zero counters once the first load returns no vendors', async () => {
    mockFetchAllVendors.mockResolvedValue(page([]));
    renderConsole();

    expect(await screen.findByText(NO_VENDORS_FOUND)).toBeInTheDocument();
    expect(within(screen.getByRole('button', { name: ALL_SUPPLIERS_TAB })).getByText('0')).toBeInTheDocument();
    expect(screen.getByText(TOTAL_SUPPLIERS_SUMMARY)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  test('lists the vendors but shows bids, compliance and awarded spend as loading while RFQs still load', async () => {
    mockUseApp.mockReturnValue({ rfqs: [], isLoadingRFQs: true });
    renderConsole();
    const row = within(await screen.findByTestId(`vendor-card-${networkVendor.id}`));

    // The counters come from the vendor page, which has loaded.
    expect(within(screen.getByRole('button', { name: ALL_SUPPLIERS_TAB })).getByText('2')).toBeInTheDocument();
    expect(row.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(3);
    expect(row.queryByText(formatCurrency(0))).not.toBeInTheDocument();
    expect(row.queryByText(UI_STRINGS.dataLoad.emptyCell)).not.toBeInTheDocument();

    const dialog = within(openVendor(networkVendor.id));
    // The bid badge and the awarded spend, compliance and lead time figures wait for the RFQs.
    expect(dialog.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(4);
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.quotes);
    expect(dialog.queryByText(NO_BIDS_FOUND)).not.toBeInTheDocument();
  });

  test('shows the RFQ-based figures and the real "no bids" state once RFQs have loaded', async () => {
    // A second award with no recorded amount adds nothing to the awarded spend.
    const unpricedAward: RFQItem = { ...awardedRfq, id: 'vc-rfq-unpriced', rfqNumber: 'RFQ-VC-UNPRICED', awardedAmount: undefined, quotes: [] };
    mockUseApp.mockReturnValue({ rfqs: [awardedRfq, unpricedAward], isLoadingRFQs: false });
    renderConsole();
    const row = within(await screen.findByTestId(`vendor-card-${networkVendor.id}`));

    expect(row.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(row.getByText(formatCurrency(5000))).toBeInTheDocument();
    expect(row.getByText('100%')).toBeInTheDocument();

    const dialog = within(openVendor(selfVendor.id));
    expect(dialog.getByText(NO_BIDS_FOUND)).toBeInTheDocument();
    expect(dialog.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(dialog.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  test('keeps the rows on screen with a syncing badge while a refresh is in flight', async () => {
    const refresh = deferred<ReturnType<typeof page>>();
    renderConsole();
    await screen.findByTestId(`vendor-card-${networkVendor.id}`);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    mockFetchAllVendors.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.getByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(streamBar()).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();

    await act(async () => {
      refresh.resolve(page([networkVendor]));
    });
    await flushPromises();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(screen.getByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`vendor-card-${selfVendor.id}`)).not.toBeInTheDocument();
  });

  test('keeps the loaded rows on screen while the next page loads', async () => {
    const nextPage = deferred<ReturnType<typeof page>>();
    mockFetchAllVendors.mockResolvedValueOnce(page([networkVendor], 1, 2)).mockReturnValueOnce(nextPage.promise);
    renderConsole();
    fireEvent.click(await screen.findByTestId('load-more-vendor-cards'));

    expect(screen.getByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByTestId('load-more-vendor-cards')).toBeDisabled();

    await act(async () => {
      nextPage.resolve(page([selfVendor], 2, 2));
    });
    await flushPromises();

    expect(screen.getByTestId(`vendor-card-${selfVendor.id}`)).toBeInTheDocument();
  });

  test('keeps the rows on screen while a refresh is superseded by a filter change, and ignores the older response', async () => {
    const refresh = deferred<ReturnType<typeof page>>();
    const filtered = deferred<ReturnType<typeof page>>();
    renderConsole();
    await screen.findByTestId(`vendor-card-${networkVendor.id}`);
    await flushPromises();

    mockFetchAllVendors.mockReturnValueOnce(refresh.promise).mockReturnValueOnce(filtered.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: DIVISION } });

    expect(mockFetchAllVendors).toHaveBeenLastCalledWith(expect.objectContaining({ category: DIVISION }));
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
    expect(screen.getByTestId(`vendor-card-${selfVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();

    // The refresh was issued before the filter change, so its response is dropped.
    await act(async () => {
      refresh.resolve(page([]));
    });
    await flushPromises();
    expect(screen.getByTestId(`vendor-card-${selfVendor.id}`)).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();

    await act(async () => {
      filtered.resolve(page([networkVendor]));
    });
    await flushPromises();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(screen.getByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(`vendor-card-${selfVendor.id}`)).not.toBeInTheDocument();
  });

  test('shows the loading state, not "No Vendors Found", while a search re-queries an empty list', async () => {
    const search = deferred<ReturnType<typeof page>>();
    mockFetchAllVendors.mockResolvedValueOnce(page([])).mockReturnValueOnce(search.promise);
    renderConsole();
    await screen.findByText(NO_VENDORS_FOUND);

    fireEvent.change(screen.getByPlaceholderText(/Search Vendor name/), { target: { value: 'Network' } });
    expect(await screen.findByTestId(LOADING_INDICATOR_TEST_IDS.state, {}, { timeout: 3000 })).toHaveTextContent(
      LOADING.messages.vendors
    );
    expect(screen.queryByText(NO_VENDORS_FOUND)).not.toBeInTheDocument();

    await act(async () => {
      search.resolve(page([networkVendor]));
    });
    await flushPromises();

    expect(screen.getByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  test('reuses store categoryTaxonomy without firing a duplicate fetchCategoryTaxonomy request', async () => {
    mockUseApp.mockReturnValue({
      rfqs: [],
      isLoadingRFQs: false,
      categoryTaxonomy: [{ majorCategory: 'Hydraulics', minorCategories: ['Valves'] }],
      isLoadingCategoryTaxonomy: false,
    });
    renderConsole();
    await screen.findByTestId(`vendor-card-${networkVendor.id}`);

    expect(mockFetchCategoryTaxonomy).not.toHaveBeenCalled();
    expect(screen.getByRole('option', { name: 'Hydraulics' })).toBeInTheDocument();
    fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: 'Hydraulics' } });
    await flushPromises();
    expect(screen.getByRole('option', { name: 'Valves' })).toBeInTheDocument();
  });

  test('shows the categories as loading while the store taxonomy is still loading with none loaded', async () => {
    mockUseApp.mockReturnValue({ rfqs: [], isLoadingRFQs: false, categoryTaxonomy: [], isLoadingCategoryTaxonomy: true });
    const { rerender } = renderConsole();
    await screen.findByTestId(`vendor-card-${networkVendor.id}`);
    await flushPromises();

    fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: DIVISION } });
    // Lets the vendor re-query for the chosen division settle.
    await flushPromises();
    expect(minorPlaceholder()).toBe(LOADING.messages.categories);

    mockUseApp.mockReturnValue({ rfqs: [], isLoadingRFQs: false, categoryTaxonomy: [], isLoadingCategoryTaxonomy: false });
    rerender(<VendorConsole onNavigateToMatrix={jest.fn()} />);

    expect(minorPlaceholder()).toBe(NO_CATEGORIES);
  });

  test('re-fetches cleanly under React StrictMode and never surfaces an aborted mount error', async () => {
    mockFetchAllVendors
      .mockResolvedValueOnce({ success: false, reason: 'ABORTED', error: UI_STRINGS.auth.requestCancelled })
      .mockResolvedValueOnce(page([networkVendor, selfVendor]));

    render(
      <React.StrictMode>
        <VendorConsole onNavigateToMatrix={jest.fn()} />
      </React.StrictMode>
    );

    expect(await screen.findByTestId(`vendor-card-${networkVendor.id}`)).toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.auth.requestCancelled)).not.toBeInTheDocument();
    expect(mockFetchAllVendors).toHaveBeenCalledTimes(2);
  });
});
