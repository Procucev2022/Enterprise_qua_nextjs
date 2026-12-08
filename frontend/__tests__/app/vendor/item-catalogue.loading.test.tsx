/**
 * Loading states of the vendor item catalogue (app/vendor/item-catalogue.tsx).
 *
 * useApp returns a plain object, as in vendorScreenRemainingBranches.test.tsx. The screen's own
 * catalogue request is held open until the test releases it, so the first paint, the loaded result and
 * a re-fetch can each be checked on their own.
 */
import React from 'react';
import { act, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom';
import ItemCatalogue from '@/app/vendor/item-catalogue';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { UserSession, VendorOpportunity } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/subscriptionPaymentClient', () => ({ fetchSubscriptionPricing: jest.fn() }));
jest.mock('@/lib/catalogueUploadClient', () => ({
  parseCatalogueWorkbook: jest.fn(),
  downloadCatalogueTemplate: jest.fn(),
}));
jest.mock('next/navigation', () => ({ useRouter: () => ({ push: jest.fn() }) }));

const LOADING = UI_STRINGS.loadingStates;
const SESSION: UserSession = {
  id: 'vendor-catalogue-loading',
  email: 'catalogue@loading.test',
  name: 'Catalogue Vendor',
  role: 'vendor',
  orgId: 'org-catalogue',
  orgName: 'Catalogue Supplies',
};
const PRODUCT = {
  id: 'prod-1',
  name: 'Centrifugal Pump',
  category: 'Pumps & Fluid Dynamics',
  sku: 'SKU-LOAD-PUMP',
  specs: '15 HP',
  unitPrice: 1200,
  leadTimeDays: 7,
  moq: 1,
};
const MATCHING_OPPORTUNITY: VendorOpportunity = {
  id: 'opp-1',
  rfqNumber: 'RFQ-CAT-1',
  title: 'Centrifugal Pump Supply',
  buyer: 'Buyer Co',
  deadline: '2027-01-01',
  daysRemaining: 30,
  type: 'direct_invitation',
  deliveryLocation: 'Pune',
  status: 'pending_bid',
  lineItems: [],
  majorCategory: '',
  minorCategory: '',
};

let store: Partial<ReturnType<typeof useApp>>;
let releaseCatalogue: (products: unknown[]) => void = () => undefined;
const originalFetch = global.fetch;

/** The vendor lookup and the catalogue read answer only when the test calls `releaseCatalogue`. */
function holdCatalogueRequest() {
  const answered = new Promise<unknown[]>((resolve) => {
    releaseCatalogue = resolve;
  });
  global.fetch = jest.fn((url: string) =>
    answered.then((products) => ({
      ok: true,
      status: 200,
      json: async () =>
        String(url).startsWith('/api/vendors/')
          ? { success: true, data: { id: 'v-1' } }
          : { success: true, data: products },
    }))
  ) as unknown as typeof fetch;
}

function replyToVendorLookup(status: number) {
  global.fetch = jest.fn(() =>
    Promise.resolve({ ok: status < 400, status, json: async () => ({ success: false }) })
  ) as unknown as typeof fetch;
}

const catalogueSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.catalogue });
const planSpinners = () => screen.queryAllByRole('img', { name: LOADING.messages.subscription });
const rfqSummary = () => screen.getByRole('button', { name: /Summary:/ });
const productsLabel = (count: number) =>
  formatString(UI_STRINGS.vendorWorkspace.catalogueProductsWithoutLimit, { count });

beforeEach(() => {
  jest.clearAllMocks();
  store = {
    showToast: jest.fn(),
    addAuditLog: jest.fn(),
    vendorCatalogue: [],
    // The screen writes the loaded catalogue to the store and reads it back on its next render.
    setVendorCatalogue: jest.fn((next: unknown[] | ((previous: unknown[]) => unknown[])) => {
      store.vendorCatalogue = typeof next === 'function' ? next(store.vendorCatalogue || []) : next;
    }),
    vendorOpportunities: [],
    vendorSubscription: 'select',
    currentUserSession: SESSION,
    categoryTaxonomy: [],
    isLoadingRFQs: false,
    isLoadingDB: false,
  };
  jest.mocked(useApp).mockImplementation(() => store as ReturnType<typeof useApp>);
  // The plan limit is not under test here, so the pricing request never answers.
  jest.mocked(fetchSubscriptionPricing).mockReturnValue(new Promise(() => undefined));
});

afterEach(() => {
  global.fetch = originalFetch;
});

describe('ItemCatalogue first catalogue load', () => {
  test('shows spinners for the product count, the table and the footer, then the loaded products', async () => {
    holdCatalogueRequest();
    render(<ItemCatalogue />);

    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).toHaveTextContent(LOADING.messages.catalogue);
    // The capacity count and the footer total.
    expect(catalogueSpinners()).toHaveLength(2);
    expect(screen.queryByText(productsLabel(0))).not.toBeInTheDocument();
    expect(within(rfqSummary()).getByRole('img', { name: LOADING.value })).toBeInTheDocument();
    expect(rfqSummary()).not.toHaveTextContent(/\b0\b/);

    await act(async () => {
      releaseCatalogue([PRODUCT]);
    });
    expect(await screen.findByText(PRODUCT.sku)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(catalogueSpinners()).toHaveLength(0);
    expect(screen.getByText(productsLabel(1))).toBeInTheDocument();
    expect(within(rfqSummary()).queryByRole('img', { name: LOADING.value })).not.toBeInTheDocument();
  });

  test('loaded and empty: shows the real zero count and no loading row', async () => {
    replyToVendorLookup(404);
    render(<ItemCatalogue />);

    expect(await screen.findByText(productsLabel(0))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(catalogueSpinners()).toHaveLength(0);
    expect(rfqSummary()).toHaveTextContent(/\b0\b/);
  });

  test('a failed load shows the unavailable message, not a loading row', async () => {
    replyToVendorLookup(500);
    render(<ItemCatalogue />);

    expect(await screen.findByRole('alert')).toHaveTextContent(UI_STRINGS.vendorWorkspace.catalogueUnavailable);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(catalogueSpinners()).toHaveLength(0);
  });
});

describe('ItemCatalogue re-fetch and related data', () => {
  test('a re-fetch keeps the products already on screen and shows the syncing badge', async () => {
    store.vendorCatalogue = [PRODUCT];
    holdCatalogueRequest();
    render(<ItemCatalogue />);

    expect(screen.getByText(PRODUCT.sku)).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.tableRow)).not.toBeInTheDocument();
    expect(catalogueSpinners()).toHaveLength(0);

    await act(async () => {
      releaseCatalogue([PRODUCT]);
    });
    await waitFor(() => expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument());
    expect(screen.getByText(PRODUCT.sku)).toBeInTheDocument();
  });

  test('waits for the RFQ list before counting products with matching RFQs', () => {
    store.vendorCatalogue = [PRODUCT];
    store.vendorOpportunities = [MATCHING_OPPORTUNITY];
    store.isLoadingRFQs = true;
    holdCatalogueRequest();
    const { rerender } = render(<ItemCatalogue />);
    expect(within(rfqSummary()).getByRole('img', { name: LOADING.value })).toBeInTheDocument();

    store.isLoadingRFQs = false;
    rerender(<ItemCatalogue />);
    expect(within(rfqSummary()).queryByRole('img', { name: LOADING.value })).not.toBeInTheDocument();
    expect(rfqSummary()).toHaveTextContent(/\b1\b/);
  });

  test('shows the plan labels as loading until the plan is known', () => {
    store.vendorSubscription = null;
    store.isLoadingDB = true;
    holdCatalogueRequest();
    const { container, rerender } = render(<ItemCatalogue />);

    // The plan badge, the subscription button and the form's submit button.
    expect(planSpinners()).toHaveLength(3);
    // The plan-required notice in the form waits for the plan as well.
    expect(container.querySelector('form .bg-amber-50')).not.toBeInTheDocument();

    store.vendorSubscription = 'premium';
    store.isLoadingDB = false;
    rerender(<ItemCatalogue />);
    expect(planSpinners()).toHaveLength(0);
    expect(container.querySelector('form .bg-amber-50')).toBeInTheDocument();
  });

  test('a bootstrap re-fetch does not hide a plan that is already known', () => {
    store.isLoadingDB = true;
    holdCatalogueRequest();
    const { container } = render(<ItemCatalogue />);
    expect(planSpinners()).toHaveLength(0);
    expect(container.querySelector('form .bg-amber-50')).not.toBeInTheDocument();
  });
});
