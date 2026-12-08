import React from 'react';
import { act, render, screen, waitFor } from '@testing-library/react';
import BuyerProfilePage from '@/app/buyer/buyer-profile';
import { useApp } from '@/lib/store';
import { fetchBuyerProfile, fetchCategoryTaxonomy } from '@/lib/buyerProfileClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { BuyerProfile } from '@/lib/types';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));
jest.mock('@/lib/buyerProfileClient', () => ({
  fetchBuyerProfile: jest.fn(),
  fetchCategoryTaxonomy: jest.fn(),
  saveBuyerProfile: jest.fn(),
  flattenCategorySelection: jest.requireActual('@/lib/buyerProfileClient').flattenCategorySelection,
  expandCategorySelection: jest.requireActual('@/lib/buyerProfileClient').expandCategorySelection,
}));

const LOADING = UI_STRINGS.loadingStates;
/** The screen hard-codes these labels and badges. */
const INVALID_GSTIN = 'Invalid GSTIN';
const DEFAULT_CONSTITUTION = 'Public Limited Company';
const SAVE_PROFILE = /Save Organization Profile/i;
/** One field label from each of the organisation, address and contact sections. */
const PROFILE_FIELD_LABELS = ['Legal Entity Name *', 'Street Address', 'Full Name'];
/** Organisation, address and contact sections. */
const PROFILE_SECTION_COUNT = 3;

const TAXONOMY = [
  { majorCategory: 'Civil Works', minorCategories: ['Piling', 'Excavation'] },
  { majorCategory: 'IT', minorCategories: ['Laptop', 'Servers'] },
];

const PROFILE: BuyerProfile = {
  organizationId: 'org-load-1',
  userId: 'user-load-1',
  companyName: 'Thermax Limited',
  brandName: 'Thermax Energy',
  organizationType: 'Private Limited',
  panNumber: 'AAACT3921P',
  gstNumber: '27AAACT3921P1Z9',
  cinNumber: 'L29299PN1980PLC022787',
  website: 'https://www.example.com',
  annualTurnover: 'INR 9,000 Cr',
  street: 'Sai Chambers, Wakdewadi',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411003',
  country: 'India',
  contactName: 'Rohan Deshpande',
  contactDesignation: 'Head of Procurement',
  contactEmail: 'rohan@thermax.test',
  contactPhone: '+919800000001',
  categories: [
    { major: 'Civil Works', minor: 'Piling' },
    { major: 'IT', minor: 'Laptop' },
  ],
};

describe('BuyerProfilePage loading states', () => {
  let resolveProfile: (value: unknown) => void = () => undefined;

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      addAuditLog: jest.fn(),
      showToast: jest.fn(),
      categoryTaxonomy: [],
      isLoadingCategoryTaxonomy: false,
      ...overrides,
    });
  };

  const profileLoadingStates = () =>
    screen
      .queryAllByTestId(LOADING_INDICATOR_TEST_IDS.state)
      .filter((state) => state.textContent === LOADING.messages.profile);

  beforeEach(() => {
    jest.clearAllMocks();
    mockStore();
    (fetchCategoryTaxonomy as jest.Mock).mockResolvedValue({ success: true, data: TAXONOMY });
    (fetchBuyerProfile as jest.Mock).mockReturnValue(
      new Promise((resolve) => {
        resolveProfile = resolve;
      })
    );
  });

  it('shows a loading state for each section instead of blank or default fields while the profile loads', async () => {
    render(<BuyerProfilePage />);
    await waitFor(() => expect(fetchBuyerProfile).toHaveBeenCalled());

    expect(profileLoadingStates()).toHaveLength(PROFILE_SECTION_COUNT);
    // No blank field, default constitution or validation badge is shown for a record that has not arrived.
    PROFILE_FIELD_LABELS.forEach((label) => expect(screen.queryByText(label)).not.toBeInTheDocument());
    expect(screen.queryByDisplayValue(DEFAULT_CONSTITUTION)).not.toBeInTheDocument();
    expect(screen.queryByText(INVALID_GSTIN)).not.toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: SAVE_PROFILE })[0]).toBeDisabled();
  });

  it('shows the category picker and its selection count as loading until the profile arrives', async () => {
    render(<BuyerProfilePage />);
    await waitFor(() => expect(fetchBuyerProfile).toHaveBeenCalled());

    const pickerStates = screen
      .queryAllByTestId(LOADING_INDICATOR_TEST_IDS.state)
      .filter((state) => state.textContent === LOADING.messages.categories);
    expect(pickerStates).toHaveLength(1);
    expect(screen.getByRole('img', { name: LOADING.messages.categories })).toBeInTheDocument();
    expect(screen.queryByText(/0 Divisions/)).not.toBeInTheDocument();
    expect(screen.queryByText(/0 \/ 2 Selected/)).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).not.toBeInTheDocument();
  });

  it('shows the stored values and the selection once the profile has loaded', async () => {
    render(<BuyerProfilePage />);
    await act(async () => {
      resolveProfile({ success: true, data: PROFILE });
    });

    await waitFor(() => expect(screen.getByDisplayValue('Thermax Limited')).toBeInTheDocument());
    expect(screen.getByDisplayValue('Pune')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Rohan Deshpande')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(0);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    PROFILE_FIELD_LABELS.forEach((label) => expect(screen.getByText(label)).toBeInTheDocument());
    expect(screen.getByText(/2 Divisions/)).toBeInTheDocument();
    // Civil Works and IT each have one of their two categories selected.
    expect(screen.getAllByText('1 / 2 Selected')).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: SAVE_PROFILE })[0]).toBeEnabled();
  });

  it('keeps the picker loading while the store copy of the taxonomy is still loading', async () => {
    (fetchCategoryTaxonomy as jest.Mock).mockResolvedValue({ success: true, data: [] });
    mockStore({ isLoadingCategoryTaxonomy: true });
    const { rerender } = render(<BuyerProfilePage />);
    await act(async () => {
      resolveProfile({ success: true, data: PROFILE });
    });
    await waitFor(() => expect(screen.getByDisplayValue('Thermax Limited')).toBeInTheDocument());

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(LOADING.messages.categories);
    expect(screen.queryByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).not.toBeInTheDocument();

    mockStore({ isLoadingCategoryTaxonomy: false });
    rerender(<BuyerProfilePage />);

    expect(screen.getByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });
});
