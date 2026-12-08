import React from 'react';
import { fireEvent, render, screen, within } from '@testing-library/react';
import BuyerAccountTable from '@/app/buyer/buyer-account-table';
import { useApp } from '@/lib/store';
import type { BuyerAccount } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { CATEGORY_TAXONOMY_FIXTURE } from '../../../test-fixtures/categoryTaxonomy';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const LOADING = UI_STRINGS.loadingStates;
/** The screen hard-codes the copy of its empty table and its add dialog. */
const NO_ACCOUNTS = 'No buyer accounts matching your query.';
const ADD_BUYER = /Add Existing Public Buyer/i;

/**
 * Every figure computed from the directory: the four KPI cards (count and verified badge, count and legacy
 * share, web signups, and the three mode badges) and the three source filter tabs.
 */
const DIRECTORY_FIGURE_COUNT = 11;

function buildAccount(overrides: Partial<BuyerAccount> = {}): BuyerAccount {
  return {
    id: 'buyer-load-1',
    organizationName: 'Bharat Forge Limited',
    brandName: 'Kalyani Group',
    industrySector: 'Forgings',
    corporateEmail: 'procurement@bharatforge.com',
    contactPerson: 'Asha Kulkarni',
    mobileNumber: '+91 98200 10101',
    primaryPlantLocation: 'Mundhwa, Pune',
    gstin: '27AAACB1234A1Z1',
    sourcingMode: 'mode_1',
    subscriptionPlan: 'version_1',
    remainingFreeRFQs: 3,
    totalRFQsCreated: 4,
    totalSpend: '$1.2M',
    accountSource: 'public_system',
    status: 'ACTIVE_VERIFIED',
    syncTimestamp: '2026-08-29 10:00 UTC',
    createdDate: '2026-01-15',
    supportedMajorCategories: [],
    ...overrides,
  };
}

describe('BuyerAccountTable loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      buyerAccounts: [],
      activeBuyerAccount: null,
      addBuyerAccount: jest.fn(),
      updateBuyerAccount: jest.fn(),
      deleteBuyerAccount: jest.fn(),
      alignActiveBuyerAccount: jest.fn(),
      showToast: jest.fn(),
      categoryTaxonomy: CATEGORY_TAXONOMY_FIXTURE,
      categoryTaxonomyError: null,
      isLoadingDB: false,
      isLoadingActiveBuyerAccount: false,
      isLoadingCategoryTaxonomy: false,
      ...overrides,
    });
  };

  const spinners = () => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('while the directory is still loading', () => {
    it('shows a spinner for every directory figure instead of zeros', () => {
      mockStore({ isLoadingDB: true });
      render(<BuyerAccountTable />);

      expect(spinners()).toHaveLength(DIRECTORY_FIGURE_COUNT);
      spinners().forEach((spinner) => expect(spinner).toHaveAccessibleName(LOADING.value));
      expect(screen.queryByText('0')).not.toBeInTheDocument();
      expect(screen.queryByText(/0%/)).not.toBeInTheDocument();
      expect(screen.queryByText(/V1: 0/)).not.toBeInTheDocument();
    });

    it('shows a loading row in the table instead of the empty-table message', () => {
      mockStore({ isLoadingDB: true });
      render(<BuyerAccountTable />);

      const row = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow);
      expect(within(row).getByText(LOADING.messages.buyers)).toBeInTheDocument();
      expect(screen.queryByText(NO_ACCOUNTS)).not.toBeInTheDocument();
    });
  });

  describe('once the directory has loaded', () => {
    it('shows the real zeros and the empty-table message when there are no accounts', () => {
      mockStore();
      render(<BuyerAccountTable />);

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
      expect(screen.getByText(NO_ACCOUNTS)).toBeInTheDocument();
      // Integrated, public system and web signup counts.
      expect(screen.getAllByText('0')).toHaveLength(3);
      expect(screen.getByText('0 Verified')).toBeInTheDocument();
      expect(screen.getByText('0% Legacy')).toBeInTheDocument();
      expect(screen.getByText('V1: 0')).toBeInTheDocument();
      expect(screen.getByText('All Sources (0)')).toBeInTheDocument();
    });

    it('keeps the accounts and their figures on screen while the directory refreshes', () => {
      const accounts = [
        buildAccount(),
        buildAccount({
          id: 'buyer-load-2',
          organizationName: 'Sundaram Fasteners',
          corporateEmail: 'buy@sundaram.com',
          accountSource: 'web_registration',
          sourcingMode: 'mode_2',
          status: 'PENDING_ALIGNMENT',
        }),
      ];
      mockStore({ isLoadingDB: true, buyerAccounts: accounts });
      render(<BuyerAccountTable />);

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
      expect(screen.getAllByText('Sundaram Fasteners').length).toBeGreaterThan(0);
      expect(screen.getByText('1 Verified')).toBeInTheDocument();
      expect(screen.getByText('50% Legacy')).toBeInTheDocument();
      expect(screen.getByText('All Sources (2)')).toBeInTheDocument();
      expect(screen.getByText('V2: 1')).toBeInTheDocument();
    });
  });

  describe('current session buyer', () => {
    it('shows a spinner while the buyer account loads, then the organisation name', () => {
      mockStore({ isLoadingActiveBuyerAccount: true });
      const { rerender } = render(<BuyerAccountTable />);

      expect(screen.getByRole('img', { name: LOADING.messages.buyerAccount })).toBeInTheDocument();
      expect(screen.queryByText('—')).not.toBeInTheDocument();

      mockStore({ activeBuyerAccount: buildAccount() });
      rerender(<BuyerAccountTable />);

      expect(screen.queryByRole('img', { name: LOADING.messages.buyerAccount })).not.toBeInTheDocument();
      expect(screen.getAllByText('Bharat Forge Limited').length).toBeGreaterThan(0);
    });

    it('shows a dash once the account load has finished without an account', () => {
      mockStore();
      render(<BuyerAccountTable />);

      expect(screen.getByText('—')).toBeInTheDocument();
    });
  });

  describe('division picker in the add dialog', () => {
    it('shows a loading state while the category master loads, not the empty-master message', () => {
      mockStore({ isLoadingCategoryTaxonomy: true, categoryTaxonomy: [] });
      render(<BuyerAccountTable />);
      fireEvent.click(screen.getByRole('button', { name: ADD_BUYER }));

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.categories);
      expect(screen.queryByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).not.toBeInTheDocument();
    });

    it('shows the empty-master message once the category master has loaded empty', () => {
      mockStore({ categoryTaxonomy: [] });
      render(<BuyerAccountTable />);
      fireEvent.click(screen.getByRole('button', { name: ADD_BUYER }));

      expect(screen.getByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });

    it('lists the divisions once the category master has loaded', () => {
      mockStore({ isLoadingCategoryTaxonomy: true });
      render(<BuyerAccountTable />);
      fireEvent.click(screen.getByRole('button', { name: ADD_BUYER }));

      expect(screen.getByRole('button', { name: CATEGORY_TAXONOMY_FIXTURE[0].majorCategory })).toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    });
  });
});
