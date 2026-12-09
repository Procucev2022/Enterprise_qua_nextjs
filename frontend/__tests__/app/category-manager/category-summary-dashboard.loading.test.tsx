import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import CategorySummaryDashboard from '@/app/category-manager/category-summary-dashboard';
import * as storeModule from '@/lib/store';
import * as dashboardClient from '@/lib/categoryManagerDashboardClient';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('@/lib/store');
jest.mock('@/lib/categoryManagerDashboardClient', () => ({
  fetchCategorySummary: jest.fn(),
}));
jest.mock('next/navigation', () => ({
  usePathname: jest.fn(() => '/category-manager/category-summary'),
}));

function mockStore(overrides: Record<string, unknown> = {}) {
  (storeModule.useApp as jest.Mock).mockReturnValue({
    rfqs: [],
    buyerVendors: [],
    buyerAccounts: [],
    categoryTaxonomy: [],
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

describe('CategorySummaryDashboard loading states', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('shows loading spinners while initial data is in flight', () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockImplementation(() => new Promise(() => {}));
    mockStore({
      isLoadingRFQs: true,
      isLoadingVendors: true,
      isLoadingCategoryTaxonomy: true,
    });

    render(<CategorySummaryDashboard />);
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value).length).toBeGreaterThan(0);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toBeInTheDocument();
  });

  test('renders taxonomy empty message when no divisions exist and loading finished', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: false, error: 'Empty' });
    mockStore({ categoryTaxonomy: [] });

    render(<CategorySummaryDashboard />);
    await waitFor(() => {
      expect(screen.getByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).toBeInTheDocument();
    });
  });

  test('renders divisions from store taxonomy when backend call settles', async () => {
    (dashboardClient.fetchCategorySummary as jest.Mock).mockResolvedValue({ success: false, error: 'Fallback' });
    mockStore({ categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE });

    render(<CategorySummaryDashboard />);
    await waitFor(() => {
      expect(screen.getByText('Civil Works')).toBeInTheDocument();
    });
  });
});
