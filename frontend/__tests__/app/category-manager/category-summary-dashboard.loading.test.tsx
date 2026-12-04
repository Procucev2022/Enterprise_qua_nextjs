import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import CategorySummaryDashboard from '@/app/category-manager/category-summary-dashboard';
import * as storeModule from '@/lib/store';
import type { BuyerAccount, MajorMinorCategory, RFQItem, VendorEntry } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

// Same setup as category-summary-dashboard.test.tsx: useApp returns a plain object (so a loading
// flag a test leaves out reads as "not loading") and "now" is fixed so the timeframe windows are exact.
jest.mock('@/lib/store');

const NOW = new Date('2026-06-15T00:00:00Z');
const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
const CIVIL_WORKS = 'Civil Works';
const DIVISION_COUNT = CATEGORY_TAXONOMY_FIXTURE.length;
// Copy the component writes inline rather than reading from UI_STRINGS.
const NO_BUYER_ACTIVITY = 'No buyer activity yet';
const NO_SEARCH_MATCH = 'No categories match this search.';
const EMPTY_KPI_MESSAGES = [
  'No RFQs created in this timeframe.',
  'No quotation responses recorded in this timeframe.',
  'No registered enterprise buyer accounts found.',
  'No suppliers found in directory.',
];

interface StoreState {
  rfqs?: RFQItem[];
  buyerVendors?: VendorEntry[];
  buyerAccounts?: BuyerAccount[];
  categoryTaxonomy?: MajorMinorCategory[];
  isLoadingRFQs?: boolean;
  isLoadingVendors?: boolean;
  isLoadingDB?: boolean;
  isLoadingCategoryTaxonomy?: boolean;
}

function mockStore({ rfqs = [], buyerVendors = [], buyerAccounts = [], categoryTaxonomy = [], ...flags }: StoreState = {}) {
  (storeModule.useApp as jest.Mock).mockReturnValue({
    rfqs,
    buyerVendors,
    buyerAccounts,
    categoryTaxonomy,
    categoryTaxonomyError: null,
    addAuditLog: jest.fn(),
    showToast: jest.fn(),
    ...flags,
  });
}

/** Every data set still on its first load. */
const ALL_LOADING = {
  isLoadingRFQs: true,
  isLoadingVendors: true,
  isLoadingDB: true,
  isLoadingCategoryTaxonomy: true,
};

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-summary-loading',
    rfqNumber: 'RFQ-SUMMARY-LOADING',
    title: 'Summary Loading RFQ',
    category: CIVIL_WORKS,
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 1,
    targetDeliveryDate: '2026-12-01',
    budget: 10000,
    createdAt: '2026-06-10',
    buyerAccountId: 'buyer-summary-1',
    buyerAccountName: 'Summary Buyer Org',
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
    ...overrides,
  };
}

function makeVendor(overrides: Partial<VendorEntry> = {}): VendorEntry {
  return {
    id: 'vendor-summary-1',
    name: 'Summary Vendor Co',
    contactPerson: 'Vendor Contact',
    phone: '+91 90000 00000',
    email: 'vendor@summary.test',
    majorCategory: CIVIL_WORKS,
    minorCategories: [],
    location: 'Mumbai',
    rating: 4.5,
    source: 'buyer_manual',
    ...overrides,
  } as VendorEntry;
}

function makeAccount(overrides: Partial<BuyerAccount> = {}): BuyerAccount {
  return {
    id: 'buyer-summary-1',
    organizationName: 'Summary Buyer Org',
    corporateEmail: 'buyer@summary.test',
    contactPerson: 'Summary Buyer',
    mobileNumber: '+91 90000 00001',
    gstin: '27AAAAA0000A1Z5',
    industrySector: 'Testing',
    sourcingMode: 'mode_1',
    subscriptionPlan: 'version_1',
    remainingFreeRFQs: 5,
    accountSource: 'web_registration',
    status: 'ACTIVE_VERIFIED',
    primaryPlantLocation: 'Mumbai',
    supportedMajorCategories: [],
    totalRFQsCreated: 0,
    totalSpend: '',
    syncTimestamp: '2026-01-01 00:00 UTC',
    createdDate: '2026-01-01',
    ...overrides,
  } as BuyerAccount;
}

/** The KPI card whose label matches. */
function kpiCard(label: RegExp): HTMLElement {
  return screen.getAllByText(label)[0].closest('button') as HTMLElement;
}

function categoryRow(majorCategory: string): HTMLElement {
  return screen.getByRole('button', { name: `Expand ${majorCategory} categories` }).closest('tr') as HTMLElement;
}

function openKpi(label: RegExp): HTMLElement {
  fireEvent.click(kpiCard(label));
  return screen.getByRole('dialog');
}

function closeBreakdown() {
  fireEvent.click(screen.getByText('Close Breakdown'));
}

function openCategoryDetails(majorCategory: string): HTMLElement {
  fireEvent.click(within(categoryRow(majorCategory)).getByRole('button', { name: 'Details' }));
  return screen.getByRole('dialog');
}

describe('CategorySummaryDashboard loading states', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.clearAllMocks();
  });

  it('shows spinners for every KPI and a loading row for the table while the first load is in flight', () => {
    mockStore(ALL_LOADING);
    render(<CategorySummaryDashboard />);

    [/Active Categories/, /RFQs Raised/, /Quotes Received/, /Active Buyers/, /Available Vendors/].forEach((label) => {
      expect(within(kpiCard(label)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(2);
    });
    expect(screen.queryByText(/^0 /)).not.toBeInTheDocument();
    expect(screen.queryByText(/0\.0/)).not.toBeInTheDocument();
    expect(screen.queryByText('Flat')).not.toBeInTheDocument();
    expect(screen.queryAllByText(EMPTY_VALUE)).toHaveLength(0);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.categories);
    expect(screen.queryByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).not.toBeInTheDocument();
  });

  it('shows loading states, not empty messages or zero totals, in KPI breakdowns opened during the first load', () => {
    mockStore(ALL_LOADING);
    render(<CategorySummaryDashboard />);

    const breakdowns: Array<[RegExp, string]> = [
      [/Active Categories/, LOADING.messages.categories],
      [/RFQs Raised/, LOADING.messages.rfqs],
      [/Quotes Received/, LOADING.messages.quotes],
      [/Active Buyers/, LOADING.messages.buyers],
      [/Available Vendors/, LOADING.messages.vendors],
    ];
    breakdowns.forEach(([label, message]) => {
      const dialog = within(openKpi(label));
      expect(dialog.getByRole('status')).toHaveTextContent(message);
      // The totals in the title wait for their data too.
      expect(within(dialog.getByRole('heading', { level: 3 })).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(dialog.queryByText(/\(0 /)).not.toBeInTheDocument();
      closeBreakdown();
    });
    EMPTY_KPI_MESSAGES.forEach((message) => expect(screen.queryByText(message)).not.toBeInTheDocument());
  });

  it('lists the loaded categories with their RFQ and vendor figures as loading while RFQs and vendors still load', () => {
    mockStore({
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      buyerAccounts: [makeAccount()],
      isLoadingRFQs: true,
      isLoadingVendors: true,
      isLoadingDB: false,
      isLoadingCategoryTaxonomy: false,
    });
    render(<CategorySummaryDashboard />);

    expect(within(kpiCard(/Active Categories/)).getByText(`${DIVISION_COUNT} Divisions`)).toBeInTheDocument();
    const buyersKpi = within(kpiCard(/Active Buyers/));
    expect(buyersKpi.getByText('1 Buyers')).toBeInTheDocument();
    // The active share also needs the RFQs.
    expect(buyersKpi.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(1);

    const row = within(categoryRow(CIVIL_WORKS));
    // Demand badge, RFQs, quotes, per-RFQ ratio, growth, buyer activity and vendor count.
    expect(row.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(7);
    expect(row.queryByText('No Activity')).not.toBeInTheDocument();
    expect(row.queryByText(NO_BUYER_ACTIVITY)).not.toBeInTheDocument();
    expect(row.queryByText(/^0 /)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: `Expand ${CIVIL_WORKS} categories` }));
    const bricks = screen.getByText('Bricks').closest('div') as HTMLElement;
    expect(within(bricks).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(bricks).not.toHaveTextContent('0 RFQs');

    // A search also matches buyer and vendor names, so an empty result is not "no match" yet.
    fireEvent.change(screen.getByPlaceholderText(/Search category, buyer, or vendor/i), { target: { value: 'Pending Buyer Name' } });
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.fetching);
    expect(screen.queryByText(NO_SEARCH_MATCH)).not.toBeInTheDocument();
  });

  it('shows the category details as loading, then fills the open dialog in when the RFQs and vendors arrive', () => {
    mockStore({
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      isLoadingRFQs: true,
      isLoadingVendors: true,
      isLoadingDB: false,
      isLoadingCategoryTaxonomy: false,
    });
    const view = render(<CategorySummaryDashboard />);

    const dialog = within(openCategoryDetails(CIVIL_WORKS));
    // Demand badge, four quick metrics and the four counted tabs.
    expect(dialog.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(9);
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.rfqs);
    expect(dialog.queryByText(/No RFQs raised under/)).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: /Quotes & Pricing/ }));
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.quotes);
    expect(dialog.queryByText(/No supplier quotations received/)).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: /Enterprise Buyers/ }));
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.buyers);
    expect(dialog.queryByText(/No active buyers have issued RFQs/)).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: /Available Suppliers/ }));
    expect(dialog.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.vendors);
    expect(dialog.queryByText(/No suppliers mapped to/)).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole('button', { name: /Categories \(/ }));
    const excavation = dialog.getByText('Excavation').closest('div') as HTMLElement;
    expect(within(excavation).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();

    mockStore({
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      rfqs: [makeRfq()],
      buyerVendors: [makeVendor()],
      isLoadingRFQs: false,
      isLoadingVendors: false,
      isLoadingDB: false,
      isLoadingCategoryTaxonomy: false,
    });
    view.rerender(<CategorySummaryDashboard />);

    const loaded = within(screen.getByRole('dialog'));
    expect(loaded.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    // The dialog reads the live figures, so the counts that were loading now show the real values.
    expect(loaded.getByText('RFQs in Scope').parentElement).toHaveTextContent('1 (30d)');
    expect(loaded.getByText('Available Suppliers', { selector: 'span' }).parentElement).toHaveTextContent('1 verified');
    expect(loaded.getByRole('button', { name: /Enterprise Buyers \(1\)/ })).toBeInTheDocument();
    expect(loaded.getByText('Emerging')).toBeInTheDocument();
  });

  it('keeps showing the chosen category when it drops out of the taxonomy while its dialog is open', () => {
    mockStore({ categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE, rfqs: [makeRfq()] });
    const view = render(<CategorySummaryDashboard />);
    openCategoryDetails(CIVIL_WORKS);

    mockStore({ categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE.slice(1), rfqs: [makeRfq()] });
    view.rerender(<CategorySummaryDashboard />);

    expect(within(screen.getByRole('dialog')).getByRole('heading', { name: CIVIL_WORKS })).toBeInTheDocument();
  });

  it('shows the real zeros and empty messages once loading has finished with no data', () => {
    mockStore({
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      isLoadingRFQs: false,
      isLoadingVendors: false,
      isLoadingDB: false,
      isLoadingCategoryTaxonomy: false,
    });
    render(<CategorySummaryDashboard />);

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(within(kpiCard(/RFQs Raised/)).getByText('0 RFQs')).toBeInTheDocument();
    expect(within(kpiCard(/Active Buyers/)).getByText('0 Buyers')).toBeInTheDocument();
    expect(within(kpiCard(/Active Buyers/)).getByText('0% Active')).toBeInTheDocument();
    expect(within(kpiCard(/Available Vendors/)).getByText(`★ ${EMPTY_VALUE} Avg`)).toBeInTheDocument();

    const row = within(categoryRow(CIVIL_WORKS));
    expect(row.getByText('No Activity')).toBeInTheDocument();
    expect(row.getByText(NO_BUYER_ACTIVITY)).toBeInTheDocument();
    expect(row.getByText('0 Vendors')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/Search category, buyer, or vendor/i), { target: { value: 'Nothing Matches This' } });
    expect(screen.getByText(NO_SEARCH_MATCH)).toBeInTheDocument();

    EMPTY_KPI_MESSAGES.forEach((message, index) => {
      const label = [/RFQs Raised/, /Quotes Received/, /Active Buyers/, /Available Vendors/][index];
      expect(within(openKpi(label)).getByText(message)).toBeInTheDocument();
      closeBreakdown();
    });
  });

  it('shows the taxonomy message, not a spinner, when the loaded taxonomy is empty while RFQs still load', () => {
    mockStore({ isLoadingRFQs: true, isLoadingCategoryTaxonomy: false });
    render(<CategorySummaryDashboard />);

    expect(screen.getByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
  });

  it('keeps loaded figures on screen with no spinner while the taxonomy and bootstrap are re-fetched', () => {
    mockStore({
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      rfqs: [makeRfq()],
      buyerVendors: [makeVendor()],
      buyerAccounts: [makeAccount()],
      isLoadingRFQs: false,
      isLoadingVendors: false,
      isLoadingDB: true,
      isLoadingCategoryTaxonomy: true,
    });
    render(<CategorySummaryDashboard />);

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(within(kpiCard(/Active Categories/)).getByText(`${DIVISION_COUNT} Divisions`)).toBeInTheDocument();
    expect(within(kpiCard(/Active Buyers/)).getByText('100% Active')).toBeInTheDocument();
    expect(within(categoryRow(CIVIL_WORKS)).getByText('1 RFQs')).toBeInTheDocument();
    expect(within(categoryRow(CIVIL_WORKS)).getByText('1 Vendors')).toBeInTheDocument();
  });
});
