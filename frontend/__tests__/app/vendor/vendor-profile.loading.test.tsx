/**
 * Loading states of the vendor supplier profile (app/vendor/vendor-profile.tsx).
 *
 * The setup mirrors vendor-profileCoverage.test.tsx: useApp returns a plain object and fetch is
 * mocked. The profile request is held open until the test answers it, so the category counters and
 * lists can be checked before and after the saved profile arrives.
 */
import React from 'react';
import { act, render, screen, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import VendorProfilePage from '@/app/vendor/vendor-profile';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { MajorMinorCategory, UserSession } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const LOADING = UI_STRINGS.loadingStates;
const ELECTRICAL = 'Engineering Spares - Electrical';
const ELECTRICAL_ONLY: MajorMinorCategory[] = [
  { majorCategory: ELECTRICAL, minorCategories: ['Cables', 'Motors', 'Panels'] },
];
const SESSION: UserSession = {
  id: 'usr-profile-loading',
  email: 'profile@loading.test',
  name: 'Profile Vendor',
  role: 'vendor',
  orgId: 'org-profile',
  orgName: 'Profile Supplies',
};
const VENDOR_RECORD = {
  id: 'v-profile-1',
  name: 'Profile Supplies Pvt Ltd',
  clientMappedCategories: ['Cables'],
  vendorSelectedCategories: ['Cables', 'Motors'],
};

let store: Partial<ReturnType<typeof useApp>>;
let answerProfile: (response: { ok: boolean; status: number; body: unknown }) => void = () => undefined;
const originalFetch = global.fetch;

function holdProfileRequest() {
  const response = new Promise<{ ok: boolean; status: number; body: unknown }>((resolve) => {
    answerProfile = resolve;
  });
  global.fetch = jest.fn(() =>
    response.then(({ ok, status, body }) => ({ ok, status, json: async () => body }))
  ) as unknown as typeof fetch;
}

const profileSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.profile });
const removeCategory = (category: string) => `${UI_STRINGS.vendorProfile.removeCategoryTitle}: ${category}`;

beforeEach(() => {
  jest.clearAllMocks();
  store = {
    addAuditLog: jest.fn(),
    showToast: jest.fn(),
    vendorSubscription: 'connect',
    vendorSelectedCategories: [],
    saveVendorProfileCategories: jest.fn(),
    currentUserSession: SESSION,
    categoryTaxonomy: ELECTRICAL_ONLY,
    categoryTaxonomyError: null,
    isLoadingCategoryTaxonomy: false,
    isLoadingDB: false,
  };
  jest.mocked(useApp).mockImplementation(() => store as ReturnType<typeof useApp>);
  holdProfileRequest();
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('VendorProfilePage while the saved profile loads', () => {
  test('shows spinners for the category counts and loading states for the category lists', async () => {
    render(<VendorProfilePage />);

    // Self-selected limit badge, categories selected, alignment badge, client-mapped count,
    // self-selected count, aligned count, vendor-extended count and the one division's selected count.
    expect(profileSpinners()).toHaveLength(8);
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.categories);
    // The client-mapped list and the self-selected table both load instead of reading as empty.
    expect(screen.getAllByText(LOADING.messages.categories)).toHaveLength(2);
    expect(screen.queryByText(UI_STRINGS.vendorProfile.noCategoriesSelected)).not.toBeInTheDocument();

    await act(async () => {
      answerProfile({ ok: true, status: 200, body: { success: true, data: VENDOR_RECORD } });
    });
    // The saved categories are listed once the profile arrives.
    expect(await screen.findByRole('button', { name: removeCategory('Motors') })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: removeCategory('Cables') })).toBeInTheDocument();
    expect(profileSpinners()).toHaveLength(0);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryByText(LOADING.messages.categories)).not.toBeInTheDocument();
  });

  test('loaded and empty: shows the real empty state once there is no saved profile', async () => {
    render(<VendorProfilePage />);
    await act(async () => {
      answerProfile({ ok: false, status: 404, body: { success: false } });
    });

    expect(await screen.findByText(UI_STRINGS.vendorProfile.noCategoriesSelected)).toBeInTheDocument();
    expect(profileSpinners()).toHaveLength(0);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });
});

describe('VendorProfilePage plan and category master', () => {
  test('shows the plan tier as loading until the plan is known', () => {
    store.vendorSubscription = null;
    store.isLoadingDB = true;
    const { rerender } = render(<VendorProfilePage />);
    expect(screen.getByRole('img', { name: LOADING.messages.subscription })).toBeInTheDocument();

    store.vendorSubscription = 'connect';
    store.isLoadingDB = false;
    rerender(<VendorProfilePage />);
    expect(screen.queryByRole('img', { name: LOADING.messages.subscription })).not.toBeInTheDocument();
  });

  test('shows a loading state for the category master instead of the "no categories" notice', async () => {
    store.categoryTaxonomy = [];
    store.isLoadingCategoryTaxonomy = true;
    const { rerender } = render(<VendorProfilePage />);
    // Let the profile settle first, so the only loading state left is the category master's.
    await act(async () => {
      answerProfile({ ok: false, status: 404, body: { success: false } });
    });
    await screen.findByText(UI_STRINGS.vendorProfile.noCategoriesSelected);

    const [masterLoading] = screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(1);
    expect(within(masterLoading).getByText(LOADING.messages.categories)).toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).not.toBeInTheDocument();

    // The load finished without any categories: the real notice replaces the loading state.
    store.isLoadingCategoryTaxonomy = false;
    rerender(<VendorProfilePage />);
    expect(screen.getByText(UI_STRINGS.buyerProfile.taxonomyEmpty)).toBeInTheDocument();
  });
});
