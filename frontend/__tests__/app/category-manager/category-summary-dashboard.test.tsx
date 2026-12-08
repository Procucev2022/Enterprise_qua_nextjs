import React from 'react';
import { render, screen, fireEvent, waitFor, within, cleanup } from '@testing-library/react';
import * as nextNavigation from 'next/navigation';
import CategorySummaryDashboard, {
  parseTimestamp,
  rfqsInWindow,
  growthPercentFor,
  demandStatusFor,
  GrowthBadge,
  extractQuotesFromRfqs,
  doesBuyerMatchRfq,
  formatLocation,
  formatContactInfo,
  formatRating,
  formatContactPerson,
  doesCategoryMatch,
  formatAmountOrDash,
} from '@/app/category-manager/category-summary-dashboard';
import * as storeModule from '@/lib/store';
import * as dashboardClient from '@/lib/categoryManagerDashboardClient';
import type { RFQItem, VendorEntry, BuyerAccount, CategorySummaryResponse } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('@/lib/store');
jest.mock('@/lib/categoryManagerDashboardClient', () => ({
  fetchCategorySummary: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  usePathname: jest.fn(() => '/category-manager/category-summary'),
}));

const STRINGS = UI_STRINGS.categorySummary;
const NOW = new Date('2026-06-15T00:00:00Z');

function makeRfq(overrides: Partial<RFQItem> & { category: string; createdAt: string }): RFQItem {
  return {
    id: `rfq-${Math.random().toString(36).slice(2)}`,
    rfqNumber: `RFQ-${Math.random().toString(36).slice(2)}`,
    title: 'Test RFQ',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-12-01',
    budget: 10000,
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
    ...overrides,
  };
}

function makeVendor(overrides: Partial<VendorEntry> & { majorCategory: string }): VendorEntry {
  return {
    id: `v-${Math.random().toString(36).slice(2)}`,
    name: 'Test Vendor Co',
    contactPerson: 'Test Contact',
    phone: '+91 90000 00000',
    email: 'vendor@test.com',
    minorCategories: [],
    location: 'Mumbai',
    rating: 4.2,
    source: 'buyer_manual',
    ...overrides,
  };
}

function makeBuyerAccount(overrides: Partial<BuyerAccount> & { id: string }): BuyerAccount {
  return {
    organizationName: 'Test Buyer Org',
    corporateEmail: 'buyer@test.com',
    contactPerson: 'Test Buyer',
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
    totalSpend: '₹0',
    syncTimestamp: '2026-01-01 00:00 UTC',
    createdDate: '2026-01-01',
    ...overrides,
  };
}

const SAMPLE_API_DATA: CategorySummaryResponse = {
  success: true,
  kpi: {
    totalDivisions: 2,
    totalCategories: 3,
    topRfqCategory: { name: 'TMT BARS', division: 'Civil Works', rfqsCount: 14, quotesCount: 6 },
    totalRfqs: 20,
    rfqsGrowth: 25.5,
    totalQuotes: 8,
    responseRate: 40,
  },
  divisions: [
    {
      division: 'Civil Works',
      categoriesCount: 2,
      rfqsCount: 16,
      quotesCount: 6,
      growthPercentage: 77.8,
      demandStatus: 'High Demand',
      activeBuyers: ['Veera Solutions Pvt Ltd', 'JD Creation'],
      availableVendorsCount: 45,
      minorCategories: [
        { name: 'TMT BARS', rfqsCount: 14, quotesCount: 6, availableVendorsCount: 30 },
        { name: 'Bricks', rfqsCount: 2, quotesCount: 0, availableVendorsCount: 15 },
      ],
    },
    {
      division: 'Engineering Spares - Electrical',
      categoriesCount: 1,
      rfqsCount: 4,
      quotesCount: 2,
      growthPercentage: -10,
      demandStatus: 'Growing',
      activeBuyers: ['Apex Infra'],
      availableVendorsCount: 12,
      minorCategories: [
        { name: 'LT Power Cables', rfqsCount: 4, quotesCount: 2, availableVendorsCount: 12 },
      ],
    },
  ],
  allCategories: [
    { categoryName: 'TMT BARS', division: 'Civil Works', rfqsCount: 14, quotesCount: 6, activeBuyersCount: 2, availableVendorsCount: 30 },
    { categoryName: 'LT Power Cables', division: 'Engineering Spares - Electrical', rfqsCount: 4, quotesCount: 2, activeBuyersCount: 1, availableVendorsCount: 12 },
    { categoryName: 'Bricks', division: 'Civil Works', rfqsCount: 2, quotesCount: 0, activeBuyersCount: 1, availableVendorsCount: 15 },
  ],
  topCategories: [
    { rank: 1, categoryName: 'TMT BARS', division: 'Civil Works', rfqsCount: 14, quotesCount: 6, activeBuyersCount: 2, availableVendorsCount: 30 },
    { rank: 2, categoryName: 'LT Power Cables', division: 'Engineering Spares - Electrical', rfqsCount: 4, quotesCount: 2, activeBuyersCount: 1, availableVendorsCount: 12 },
    { rank: 3, categoryName: 'Bricks', division: 'Civil Works', rfqsCount: 2, quotesCount: 0, activeBuyersCount: 1, availableVendorsCount: 15 },
  ],
  rfqRecords: [
    {
      id: 'rfq-1',
      rfqNumber: 'RFQ-1001',
      title: 'Supply of TMT Bars',
      category: 'Civil Works',
      division: 'Civil Works',
      buyerAccountName: 'Veera Solutions Pvt Ltd',
      status: 'Quotes Received',
      quotesCount: 2,
      createdAt: '2026-06-10T00:00:00Z',
    },
  ],
  quoteRecords: [
    {
      rfqId: 'rfq-1',
      rfqNumber: 'RFQ-1001',
      category: 'Civil Works',
      division: 'Civil Works',
      vendorName: 'SteelCorp India',
      unitPrice: 52000,
      totalPrice: 520000,
      leadTimeDays: 7,
      complianceStatus: 'Compliant',
      createdAt: '2026-06-10T00:00:00Z',
    },
  ],
};

function setupStoreMock(overrides: Partial<ReturnType<typeof storeModule.useApp>> = {}) {
  (storeModule.useApp as jest.Mock).mockReturnValue({
    rfqs: [],
    buyerVendors: [makeVendor({ id: 'v1', name: 'SteelCorp India', majorCategory: 'Civil Works', city: 'Mumbai', state: 'MH' })],
    buyerAccounts: [],
    categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
    categoryTaxonomyError: null,
    addAuditLog: jest.fn(),
    showToast: jest.fn(),
    isLoadingRFQs: false,
    isLoadingVendors: false,
    isLoadingDB: false,
    isLoadingCategoryTaxonomy: false,
    ...overrides,
  });
}

describe('CategorySummaryDashboard', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    window.localStorage.clear();
    (nextNavigation.usePathname as jest.Mock).mockReturnValue('/category-manager/category-summary');
    setupStoreMock();
  });

  test('renders top 5 KPI buttons and opens/closes all 5 KPI popups including outside-click and Escape', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: true, data: SAMPLE_API_DATA });

    render(<CategorySummaryDashboard />);

    await waitFor(() => {
      expect(screen.getByText('TMT BARS')).toBeInTheDocument();
    });

    // KPI 1: TOTAL DIVISION -> All Divisions modal + outside-click close
    fireEvent.click(screen.getByRole('button', { name: /TOTAL DIVISION/i }));
    const dialog1 = screen.getByRole('dialog');
    expect(within(dialog1).getByText(/All Divisions \(2\)/)).toBeInTheDocument();
    expect(within(dialog1).getByText('45 Vendors')).toBeInTheDocument();
    fireEvent.click(dialog1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // KPI 2: TOTAL CATEGORIES -> All Categories modal + Escape close
    fireEvent.click(screen.getByRole('button', { name: /TOTAL CATEGORIES/i }));
    const dialog2 = screen.getByRole('dialog');
    expect(within(dialog2).getByText(/All Categories \(3\)/)).toBeInTheDocument();
    expect(within(dialog2).getByText('LT Power Cables')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // KPI 3: TOP RFQ CATEGORY -> Top 10 RFQ Categories modal
    fireEvent.click(screen.getByRole('button', { name: /TOP RFQ CATEGORY/i }));
    const dialog3 = screen.getByRole('dialog');
    expect(within(dialog3).getByText(STRINGS.modals.topCategoriesTitle)).toBeInTheDocument();
    expect(within(dialog3).getByText('30 Vendors')).toBeInTheDocument();
    fireEvent.click(within(dialog3).getAllByRole('button', { name: STRINGS.modals.close })[0]);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // KPI 4: RFQ RAISED -> RFQs Raised modal with working RFQ link
    fireEvent.click(screen.getByRole('button', { name: /RFQ RAISED/i }));
    const dialog4 = screen.getByRole('dialog');
    const rfqLink = within(dialog4).getByRole('link', { name: /RFQ-1001/i });
    expect(rfqLink).toHaveAttribute('href', '/category-manager/rfq-details?rfq=RFQ-1001');
    fireEvent.click(dialog4);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // KPI 5: QUOTE SUBMITTED -> Quotes Submitted modal with working RFQ link
    fireEvent.click(screen.getByRole('button', { name: /QUOTE SUBMITTED/i }));
    const dialog5 = screen.getByRole('dialog');
    expect(within(dialog5).getByText('SteelCorp India')).toBeInTheDocument();
    expect(within(dialog5).getByRole('link', { name: /RFQ-1001/i })).toHaveAttribute(
      'href',
      '/category-manager/rfq-details?rfq=RFQ-1001'
    );
  });

  test('uses /admin prefix for drill-down links when rendered on Admin portal', async () => {
    (nextNavigation.usePathname as jest.Mock).mockReturnValue('/admin/category-summary');
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: true, data: SAMPLE_API_DATA });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /RFQ RAISED/i }));
    const link = within(screen.getByRole('dialog')).getByRole('link', { name: /RFQ-1001/i });
    expect(link).toHaveAttribute('href', '/admin/rfq-details?rfq=RFQ-1001');
  });

  test('supports toolbar search, date range filtering, refresh, sorting on all columns, row expansion, and Active Buyers hover popover', async () => {
    const fetchSpy = (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: true, data: SAMPLE_API_DATA });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(STRINGS.toolbar.startDateLabel), { target: { value: '2026-06-01' } });
    fireEvent.change(screen.getByLabelText(STRINGS.toolbar.endDateLabel), { target: { value: '2026-06-30' } });
    await waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledWith(expect.objectContaining({ startDate: '2026-06-01', endDate: '2026-06-30' }));
    });

    fireEvent.click(screen.getByRole('button', { name: STRINGS.toolbar.refreshLabel }));
    await waitFor(() => expect(fetchSpy.mock.calls.length).toBeGreaterThanOrEqual(3));

    for (const colLabel of Object.values(STRINGS.columns)) {
      const btn = screen.getByRole('button', { name: colLabel });
      fireEvent.click(btn);
      fireEvent.click(btn);
    }

    const buyersPill = screen.getByText('2 Buyers');
    fireEvent.mouseEnter(buyersPill.parentElement as HTMLElement);
    expect(screen.getByRole('tooltip')).toHaveTextContent('Veera Solutions Pvt Ltd');
    fireEvent.mouseLeave(buyersPill.parentElement as HTMLElement);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText('Civil Works'));
    expect(screen.getByText(/Categories in Civil Works \(2\)/)).toBeInTheDocument();
    expect(screen.getByText('30 Vendors')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: 'LT Power Cables' } });
    expect(screen.queryByText('Civil Works')).not.toBeInTheDocument();
    expect(screen.getByText('Engineering Spares - Electrical')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: 'nonexistent-xyz' } });
    expect(screen.getByText(STRINGS.table.noMatches)).toBeInTheDocument();
  });

  test('supports Column Settings Gear modal and Division Details modal tabs', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: true, data: SAMPLE_API_DATA });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: STRINGS.toolbar.columnSettingsLabel }));
    const colDialog = screen.getByRole('dialog', { name: STRINGS.modals.columnSettingsTitle });
    expect(colDialog).toBeInTheDocument();
    fireEvent.click(within(colDialog).getByRole('button', { name: /Reset/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: STRINGS.toolbar.columnSettingsLabel }));
    const colDialog2 = screen.getByRole('dialog', { name: STRINGS.modals.columnSettingsTitle });
    fireEvent.click(within(colDialog2).getByRole('button', { name: /Done/i }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    const detailsButtons = screen.getAllByRole('button', { name: STRINGS.table.details });
    fireEvent.click(detailsButtons[0]);
    const detailDialog = screen.getByRole('dialog');
    expect(within(detailDialog).getByText('Civil Works')).toBeInTheDocument();

    fireEvent.click(within(detailDialog).getByRole('button', { name: /Quotes & Pricing/i }));
    expect(within(detailDialog).getByText('SteelCorp India')).toBeInTheDocument();

    fireEvent.click(within(detailDialog).getByRole('button', { name: /Enterprise Buyers/i }));
    expect(within(detailDialog).getByText('Veera Solutions Pvt Ltd')).toBeInTheDocument();

    fireEvent.click(within(detailDialog).getByRole('button', { name: /Available Suppliers/i }));
    expect(within(detailDialog).getByRole('link', { name: /Open Vendor Directory/i })).toHaveAttribute(
      'href',
      '/category-manager/sellers-directory'
    );

    fireEvent.click(within(detailDialog).getByRole('button', { name: /Categories \(2\)/i }));
    expect(within(detailDialog).getByText('TMT BARS')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });

  test('falls back to store data when backend fetch fails', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: false, error: 'Offline' });
    setupStoreMock({
      rfqs: [
        makeRfq({
          rfqNumber: 'RFQ-LOCAL-1',
          category: 'Civil Works',
          buyerAccountName: 'Local Buyer',
          createdAt: new Date().toISOString(),
          quotesCount: 1,
        }),
      ],
      buyerVendors: [makeVendor({ majorCategory: 'Civil Works' })],
    });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());
    expect(screen.getByText('1 Vendors')).toBeInTheDocument();
  });

  test('loads saved column order from localStorage and handles empty modal/detail states', async () => {
    window.localStorage.setItem(
      'category_summary_columns_v1',
      JSON.stringify([
        { key: 'division', visible: true },
        { key: 'vendors', visible: false },
        { key: 'actions', visible: true },
      ])
    );
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        success: true,
        kpi: { totalDivisions: 2, totalCategories: 0, topRfqCategory: null, totalRfqs: 0, rfqsGrowth: 0, totalQuotes: 0, responseRate: 0 },
        divisions: [
          {
            division: 'Optimal Div',
            categoriesCount: 0,
            rfqsCount: 0,
            quotesCount: 0,
            growthPercentage: 0,
            demandStatus: 'Optimal',
            activeBuyers: [],
            availableVendorsCount: 0,
            minorCategories: [],
          },
          {
            division: 'Idle Div',
            categoriesCount: 0,
            rfqsCount: 0,
            quotesCount: 0,
            growthPercentage: null,
            demandStatus: 'No Activity',
            activeBuyers: [],
            availableVendorsCount: 0,
            minorCategories: [],
          },
        ],
        allCategories: [],
        topCategories: [],
        rfqRecords: [],
        quoteRecords: [],
      },
    });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Optimal Div')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: STRINGS.columns.vendors })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /RFQ RAISED/i }));
    expect(screen.getByText(/No RFQs match the active filters/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: /QUOTE SUBMITTED/i }));
    expect(screen.getByText(/No submitted quotes match the active filters/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.click(screen.getAllByRole('button', { name: STRINGS.table.details })[0]);
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText(/No RFQs raised under Optimal Div yet/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Quotes & Pricing/i }));
    expect(within(dialog).getByText(/No supplier quotations received for this division yet/i)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: /Enterprise Buyers/i }));
    expect(within(dialog).getByText(/No active buyers have issued RFQs for this division yet/i)).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    // Test invalid localStorage JSON fallback and singular 1 Buyer pill
    window.localStorage.setItem('category_summary_columns_v1', '{invalid-json');
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        success: true,
        kpi: { totalDivisions: 1, totalCategories: 1, topRfqCategory: null, totalRfqs: 1, rfqsGrowth: -5, totalQuotes: 1, responseRate: 100 },
        divisions: [
          {
            division: 'Solo Div',
            categoriesCount: 1,
            rfqsCount: 1,
            quotesCount: 1,
            growthPercentage: -5,
            demandStatus: 'Emerging',
            activeBuyers: ['Single Buyer Co'],
            availableVendorsCount: 1,
            minorCategories: [{ name: 'Solo Minor', rfqsCount: 1, quotesCount: 1, availableVendorsCount: 1 }],
          },
        ],
        allCategories: [{ categoryName: 'Solo Minor', division: 'Solo Div', rfqsCount: 1, quotesCount: 1, activeBuyersCount: 1, availableVendorsCount: 1 }],
        topCategories: [{ rank: 1, categoryName: 'Solo Minor', division: 'Solo Div', rfqsCount: 1, quotesCount: 1, activeBuyersCount: 1, availableVendorsCount: 1 }],
        rfqRecords: [{ id: 'r-solo', rfqNumber: 'RFQ-SOLO', title: 'Solo RFQ', category: 'Solo Div', division: 'Solo Div', buyerAccountName: '', status: 'Open', quotesCount: 0, createdAt: '' }],
        quoteRecords: [{ rfqId: 'r-solo', rfqNumber: 'RFQ-SOLO', category: 'Solo Div', division: 'Solo Div', vendorName: '', unitPrice: null, totalPrice: null, leadTimeDays: null, complianceStatus: '', createdAt: '' }],
      },
    });
    cleanup();
    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('1 Buyer')).toBeInTheDocument());

    // Search filtering inside RFQs Raised and Quotes Submitted modals
    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: 'Solo' } });
    fireEvent.click(screen.getByRole('button', { name: /RFQ RAISED/i }));
    const rfqDialog = screen.getByRole('dialog');
    fireEvent.click(within(rfqDialog).getByText('RFQ-SOLO')); // stopPropagation inside modal
    expect(within(rfqDialog).getByText('RFQ-SOLO')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: /QUOTE SUBMITTED/i }));
    expect(screen.getByText('RFQ-SOLO')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });

    // Available Suppliers tab with 0 store vendors
    setupStoreMock({ buyerVendors: [] });
    cleanup();
    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Solo Div')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: STRINGS.table.details }));
    const dModal = screen.getByRole('dialog');
    fireEvent.click(within(dModal).getByRole('button', { name: /Available Suppliers/i }));
    expect(within(dModal).getByRole('link', { name: /Open Vendor Directory/i })).toBeInTheDocument();
  });

  test('fallbackData handles date ranges, minorCategories, vendorSelectedCategories, and vendor search matching', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: false, error: 'Offline' });
    setupStoreMock({
      rfqs: [
        makeRfq({
          rfqNumber: 'RFQ-IN-RANGE',
          category: 'Civil Works',
          buyerAccountName: 'Range Buyer',
          createdAt: '2026-06-10T00:00:00Z',
          extractedEntities: [{ minorCategory: 'Bricks', itemName: 'Bricks', quantity: 10, unit: 'Nos' }] as unknown as RFQItem['extractedEntities'],
          quotes: [{ vendorName: 'Range Vendor', unitPrice: 100, totalPrice: 1000, leadTimeDays: 3, complianceStatus: 'Compliant' }] as unknown as RFQItem['quotes'],
        }),
        makeRfq({
          rfqNumber: 'RFQ-TOO-EARLY',
          category: 'Civil Works',
          createdAt: '2025-01-01T00:00:00Z',
        }),
        makeRfq({
          rfqNumber: 'RFQ-TOO-LATE',
          category: 'Civil Works',
          createdAt: '2027-01-01T00:00:00Z',
        }),
      ],
      buyerVendors: [
        makeVendor({ name: 'Bricks Master', majorCategory: 'Civil Works', minorCategories: ['Bricks'] }),
        makeVendor({ name: 'Selected Cat Vendor', majorCategory: 'Civil Works', vendorSelectedCategories: ['TMT BARS'] }),
      ],
    });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());

    fireEvent.change(screen.getByLabelText(STRINGS.toolbar.startDateLabel), { target: { value: '2026-06-01' } });
    fireEvent.change(screen.getByLabelText(STRINGS.toolbar.endDateLabel), { target: { value: '2026-06-30' } });
    await waitFor(() => expect(screen.getByText('1 RFQs')).toBeInTheDocument());

    // Search by vendor name and by active buyer name
    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: 'Bricks Master' } });
    expect(screen.getByText('Civil Works')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: 'Range Buyer' } });
    expect(screen.getByText('Civil Works')).toBeInTheDocument();

    // Clear search then hover on 0 Buyers pill (no tooltip) and mouseLeave on non-hovered division
    fireEvent.change(screen.getByPlaceholderText(STRINGS.toolbar.searchPlaceholder), { target: { value: '' } });
    const zeroPill = screen.getAllByText('0 Buyers')[0];
    fireEvent.mouseEnter(zeroPill.parentElement as HTMLElement);
    expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
    fireEvent.mouseLeave(zeroPill.parentElement as HTMLElement);

    // Clear startDate (endDate-only filter)
    fireEvent.change(screen.getByLabelText(STRINGS.toolbar.startDateLabel), { target: { value: '' } });
    await waitFor(() => expect(screen.getByText('Civil Works')).toBeInTheDocument());

    // Storage quota error handling in handleSaveColumns / handleResetColumns
    const setItemSpy = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Quota'); });
    const removeItemSpy = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error('Quota'); });
    fireEvent.click(screen.getByRole('button', { name: STRINGS.toolbar.columnSettingsLabel }));
    const colDlg = screen.getByRole('dialog', { name: STRINGS.modals.columnSettingsTitle });
    fireEvent.click(within(colDlg).getByRole('button', { name: /Done/i }));
    fireEvent.click(screen.getByRole('button', { name: STRINGS.toolbar.columnSettingsLabel }));
    const colDlg2 = screen.getByRole('dialog', { name: STRINGS.modals.columnSettingsTitle });
    fireEvent.click(within(colDlg2).getByRole('button', { name: /Reset/i }));
    setItemSpy.mockRestore();
    removeItemSpy.mockRestore();
  });

  test('covers categoryTaxonomyError empty state and additional helper branches', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: false, error: 'Err' });
    setupStoreMock({
      categoryTaxonomy: [],
      categoryTaxonomyError: 'Failed to load taxonomy',
    });

    render(<CategorySummaryDashboard />);
    await waitFor(() => expect(screen.getByText('Failed to load taxonomy')).toBeInTheDocument());

    expect(formatRating(undefined)).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(extractQuotesFromRfqs([
      makeRfq({
        category: 'Civil Works',
        createdAt: '2026-06-10T00:00:00Z',
        quotes: undefined as unknown as RFQItem['quotes'],
        quoteComparison: [{ vendorId: 'v-99', complianceStatus: 'Pending' }],
        bestQuoteVendor: 'Best Co',
        lowestQuote: 450,
      } as unknown as RFQItem & { category: string; createdAt: string }),
    ])[0].quote).toMatchObject({ vendorName: 'Best Co', unitPrice: 450, totalPrice: 450, vendorId: 'v-99' });

    const rfqEmail = makeRfq({ category: 'Civil Works', createdAt: '2026-06-10T00:00:00Z', buyerAccountName: 'Test Buyer', raisedByEmail: 'buyer@test.com' });
    expect(doesBuyerMatchRfq(makeBuyerAccount({ id: 'other', organizationName: 'Test Buyer' }), rfqEmail)).toBe(true);
    expect(doesBuyerMatchRfq(makeBuyerAccount({ id: 'other', organizationName: 'Other', contactPerson: 'Test Buyer' }), rfqEmail)).toBe(true);
    expect(doesBuyerMatchRfq(makeBuyerAccount({ id: 'other', organizationName: 'Other', contactPerson: 'Other', corporateEmail: 'buyer@test.com' }), rfqEmail)).toBe(true);
    expect(doesBuyerMatchRfq(makeBuyerAccount({ id: 'other', organizationName: 'Other', contactPerson: 'Other', corporateEmail: 'none@test.com' }), rfqEmail)).toBe(false);
  });

  test('exported helper functions behave accurately', () => {
    jest.useFakeTimers().setSystemTime(NOW);
    expect(parseTimestamp('2026-06-15T00:00:00Z')).toBeGreaterThan(0);
    expect(parseTimestamp('invalid')).toBe(0);
    expect(doesCategoryMatch('Civil Works', 'civil works')).toBe(true);
    expect(doesCategoryMatch('', 'Civil Works')).toBe(false);
    expect(demandStatusFor(0)).toBe('No Activity');
    expect(demandStatusFor(1)).toBe('Emerging');
    expect(demandStatusFor(3)).toBe('Growing');
    expect(demandStatusFor(6)).toBe('Optimal');
    expect(demandStatusFor(12)).toBe('High Demand');
    expect(formatAmountOrDash(1000)).toContain('1,000');
    expect(formatAmountOrDash(null)).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(formatLocation('Pune', 'MH')).toBe('Pune, MH');
    expect(formatLocation('Pune')).toBe('Pune');
    expect(formatLocation('')).toBe(UI_STRINGS.dataLoad.emptyCell);
    expect(formatContactInfo('123', 'a@b.com')).toBe('123');
    expect(formatContactInfo('', 'a@b.com')).toBe('a@b.com');
    expect(formatContactInfo('', '')).toBe('—');
    expect(formatRating(4.5)).toBe('4.5');
    expect(formatContactPerson('  Alice  ')).toBe('Alice');
    expect(formatContactPerson('')).toBe(UI_STRINGS.dataLoad.emptyCell);

    const rfqs = [
      makeRfq({ category: 'Civil Works', createdAt: '2026-06-10T00:00:00Z', buyerAccountId: 'b1', quotes: [{ vendorName: 'V1', unitPrice: 10, totalPrice: 100, leadTimeDays: 2, complianceStatus: 'OK' }] as unknown as RFQItem['quotes'] }),
      makeRfq({ category: 'Civil Works', createdAt: '2026-04-01T00:00:00Z' }),
    ];
    expect(rfqsInWindow(rfqs, 30, 0, 'Civil Works')).toHaveLength(1);
    expect(growthPercentFor(rfqs, 30, 'Civil Works')).toBeNull();
    expect(extractQuotesFromRfqs(rfqs)).toHaveLength(1);
    expect(doesBuyerMatchRfq(makeBuyerAccount({ id: 'b1' }), rfqs[0])).toBe(true);

    const { rerender } = render(<GrowthBadge value={null} />);
    expect(screen.getByText('New')).toBeInTheDocument();
    rerender(<GrowthBadge value={0} />);
    expect(screen.getByText('Flat')).toBeInTheDocument();
    rerender(<GrowthBadge value={15} />);
    expect(screen.getByText('+15%')).toBeInTheDocument();
    rerender(<GrowthBadge value={-5} />);
    expect(screen.getByText('-5%')).toBeInTheDocument();
    jest.useRealTimers();
  });
});
