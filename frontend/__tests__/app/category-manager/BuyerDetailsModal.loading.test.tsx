import React from 'react';
import { act, render, screen, within } from '@testing-library/react';
import BuyerDetailsModal from '@/app/category-manager/BuyerDetailsModal';
import { useApp } from '@/lib/store';
import type { BuyerAccount } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// The store is mocked as in modalsCoverage.test.tsx; the profile request goes through a fetch mock
// that each test settles when it needs to.
jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const mockUseApp = useApp as jest.Mock;

const LOADING = UI_STRINGS.loadingStates;
// Copy the component writes inline rather than reading from UI_STRINGS.
const NOT_PROVIDED = 'Not Provided';
const LOCATION_NOT_PROVIDED = 'Location Not Provided';
const CONTACT_UNAVAILABLE = 'Unavailable';
const DEFAULT_ENTITY_TYPE = 'Public Limited';
const PROFILE_SYNCING = 'Syncing...';
const ENTITY_TYPE_LABEL = 'Entity Type';
const SOURCING_MODE_LABEL = 'Sourcing Mode';
const PLAN_TIER_LABEL = 'Plan Tier';
const TOTAL_SPEND_LABEL = 'Total Spend';

const ACCOUNT_ID = 'buyer-modal-loading';
const SPARSE_ACCOUNT = {
  id: ACCOUNT_ID,
  organizationName: 'Sparse Buyer Ltd',
  sourcingMode: 'mode_1',
  subscriptionPlan: 'version_2',
  totalSpend: '₹4,50,000',
  status: 'PENDING_VERIFICATION',
} as unknown as BuyerAccount;

const FULL_ACCOUNT = {
  ...SPARSE_ACCOUNT,
  organizationType: 'Private Limited',
  status: 'ACTIVE_VERIFIED',
  contactPerson: 'Ravi Account',
  corporateEmail: 'ravi@account.test',
  mobileNumber: '+91 90000 22222',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  gstin: '27AAAAA0000A1Z5',
  panNumber: 'AAAAA0000A',
  cinNumber: 'U11111MH2020PTC111111',
} as unknown as BuyerAccount;

const PROFILE = {
  organizationType: 'Partnership',
  contactName: 'Priya Profile',
  contactEmail: 'priya@profile.test',
  contactPhone: '+91 90000 11111',
  city: 'Nagpur',
  state: 'Maharashtra',
  pincode: '440001',
  gstin: '27ABCDE1234F1Z5',
  panNumber: 'ABCDE1234F',
  cinNumber: 'U12345MH2020PTC123456',
};

interface ProfileResponse {
  ok: boolean;
  json: () => Promise<unknown>;
}

const originalFetch = global.fetch;
const mockFetch = jest.fn();

function profileResponse(data: Record<string, unknown>): ProfileResponse {
  return { ok: true, json: () => Promise.resolve({ success: true, data }) };
}

const FAILED_RESPONSE: ProfileResponse = { ok: false, json: () => Promise.resolve({ success: false }) };

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function renderModal(isOpen = true) {
  return render(<BuyerDetailsModal isOpen={isOpen} onClose={jest.fn()} buyerAccountId={ACCOUNT_ID} />);
}

/** The value printed under a quick-stats label. */
function statValue(label: string): HTMLElement {
  return screen.getByText(label).nextElementSibling as HTMLElement;
}

function spinners(): HTMLElement[] {
  return screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
}

/** Lets the profile request chain settle. */
async function flushPromises(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockReset();
  global.fetch = mockFetch as unknown as typeof fetch;
  mockUseApp.mockReturnValue({ buyerAccounts: [SPARSE_ACCOUNT], isLoadingDB: false });
});

afterAll(() => {
  global.fetch = originalFetch;
});

describe('BuyerDetailsModal loading states', () => {
  test('shows spinners, not "Not Provided" or defaults, for values the profile may still supply', async () => {
    const profile = deferred<ProfileResponse>();
    mockFetch.mockReturnValue(profile.promise);
    renderModal();

    expect(screen.getByText(PROFILE_SYNCING)).toBeInTheDocument();
    // Verification badge, entity type, contact badge and value, email, phone, location card,
    // GSTIN, PAN, CIN and the registered address block.
    expect(spinners()).toHaveLength(11);
    expect(screen.getAllByRole('img', { name: LOADING.value }).length).toBeGreaterThan(0);
    expect(screen.queryByText(UI_STRINGS.buyerProfile.unverifiedBuyer)).not.toBeInTheDocument();
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();
    expect(screen.queryByText(LOCATION_NOT_PROVIDED)).not.toBeInTheDocument();
    expect(screen.queryByText(CONTACT_UNAVAILABLE)).not.toBeInTheDocument();
    expect(screen.queryByText(DEFAULT_ENTITY_TYPE)).not.toBeInTheDocument();
    // Values the store account already holds are shown straight away.
    expect(statValue(SOURCING_MODE_LABEL)).toHaveTextContent(/mode 1/i);
    expect(statValue(PLAN_TIER_LABEL)).toHaveTextContent('version 2');
    expect(statValue(TOTAL_SPEND_LABEL)).toHaveTextContent('₹4,50,000');

    await act(async () => {
      profile.resolve(profileResponse({ companyName: 'Sparse Buyer Ltd' }));
    });
    await flushPromises();

    // The profile had nothing more, so the real "not provided" state and the defaults show.
    expect(spinners()).toHaveLength(0);
    expect(screen.queryByText(PROFILE_SYNCING)).not.toBeInTheDocument();
    expect(screen.getByText(UI_STRINGS.buyerProfile.unverifiedBuyer)).toBeInTheDocument();
    expect(statValue(ENTITY_TYPE_LABEL)).toHaveTextContent(DEFAULT_ENTITY_TYPE);
    expect(screen.getByText(CONTACT_UNAVAILABLE)).toBeInTheDocument();
    expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(6);
    expect(screen.getByText(LOCATION_NOT_PROVIDED)).toBeInTheDocument();
  });

  test('replaces the spinners with the values the live profile supplies', async () => {
    const profile = deferred<ProfileResponse>();
    mockFetch.mockReturnValue(profile.promise);
    renderModal();
    expect(spinners().length).toBeGreaterThan(0);

    await act(async () => {
      profile.resolve(profileResponse(PROFILE));
    });
    await flushPromises();

    expect(spinners()).toHaveLength(0);
    expect(screen.getByText(UI_STRINGS.buyerProfile.verifiedBuyer)).toBeInTheDocument();
    expect(statValue(ENTITY_TYPE_LABEL)).toHaveTextContent(PROFILE.organizationType);
    expect(screen.getByText(PROFILE.contactName)).toBeInTheDocument();
    expect(screen.getByText(PROFILE.contactEmail)).toBeInTheDocument();
    expect(screen.getByText(PROFILE.contactPhone)).toBeInTheDocument();
    expect(screen.getByText(PROFILE.gstin)).toBeInTheDocument();
    expect(screen.getByText(PROFILE.panNumber)).toBeInTheDocument();
    expect(screen.getByText(PROFILE.cinNumber)).toBeInTheDocument();
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();
  });

  test('shows the store account values without spinners while the profile is still loading', () => {
    mockUseApp.mockReturnValue({ buyerAccounts: [FULL_ACCOUNT], isLoadingDB: false });
    mockFetch.mockReturnValue(deferred<ProfileResponse>().promise);
    renderModal();

    // Only the existing header badge marks the profile request.
    expect(screen.getByText(PROFILE_SYNCING)).toBeInTheDocument();
    expect(spinners()).toHaveLength(0);
    expect(screen.getByText(UI_STRINGS.buyerProfile.verifiedBuyer)).toBeInTheDocument();
    expect(statValue(ENTITY_TYPE_LABEL)).toHaveTextContent('Private Limited');
    expect(screen.getByText('Ravi Account')).toBeInTheDocument();
    expect(screen.getByText('27AAAAA0000A1Z5')).toBeInTheDocument();
  });

  test('keeps the account values loading until the buyer accounts arrive, even after the profile request ends', async () => {
    mockUseApp.mockReturnValue({ buyerAccounts: [], isLoadingDB: true });
    mockFetch.mockResolvedValue(FAILED_RESPONSE);
    const { rerender } = render(
      <BuyerDetailsModal isOpen onClose={jest.fn()} buyerAccountId={ACCOUNT_ID} buyerName="Sparse Buyer Ltd" />
    );
    await flushPromises();

    expect(screen.getByRole('alert')).toHaveTextContent(UI_STRINGS.buyerProfile.detailsLoadError);
    // Without the account, total spend, sourcing mode and plan are not known yet.
    expect(within(statValue(TOTAL_SPEND_LABEL)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(statValue(SOURCING_MODE_LABEL)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(within(statValue(PLAN_TIER_LABEL)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();

    mockUseApp.mockReturnValue({ buyerAccounts: [SPARSE_ACCOUNT], isLoadingDB: false });
    rerender(<BuyerDetailsModal isOpen onClose={jest.fn()} buyerAccountId={ACCOUNT_ID} buyerName="Sparse Buyer Ltd" />);
    await flushPromises();

    expect(statValue(TOTAL_SPEND_LABEL)).toHaveTextContent('₹4,50,000');
    expect(statValue(PLAN_TIER_LABEL)).toHaveTextContent('version 2');
    expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(6);
    expect(spinners()).toHaveLength(0);
  });

  test('shows the defaults once nothing could supply the sourcing mode or plan', async () => {
    mockUseApp.mockReturnValue({ buyerAccounts: [], isLoadingDB: false });
    mockFetch.mockResolvedValue(FAILED_RESPONSE);
    render(<BuyerDetailsModal isOpen onClose={jest.fn()} buyerName="Unlisted Buyer" />);
    await flushPromises();

    expect(statValue(SOURCING_MODE_LABEL)).toHaveTextContent(/mode 0/i);
    expect(statValue(PLAN_TIER_LABEL)).toHaveTextContent('free trial');
    expect(statValue(TOTAL_SPEND_LABEL)).toHaveTextContent('₹0');
    expect(spinners()).toHaveLength(0);
  });

  test('starts in the loading state again when the modal is reopened', async () => {
    mockFetch.mockResolvedValue(profileResponse({ companyName: 'Sparse Buyer Ltd' }));
    const { rerender } = renderModal();
    await flushPromises();
    expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(6);

    rerender(<BuyerDetailsModal isOpen={false} onClose={jest.fn()} buyerAccountId={ACCOUNT_ID} />);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    mockFetch.mockReturnValue(deferred<ProfileResponse>().promise);
    rerender(<BuyerDetailsModal isOpen onClose={jest.fn()} buyerAccountId={ACCOUNT_ID} />);

    expect(screen.getByText(PROFILE_SYNCING)).toBeInTheDocument();
    expect(screen.queryByText(NOT_PROVIDED)).not.toBeInTheDocument();
    expect(spinners()).toHaveLength(11);
  });

  test('shows the real "Not Provided" state straight away when there is nothing to look the profile up by', () => {
    mockUseApp.mockReturnValue({ buyerAccounts: [] });
    render(<BuyerDetailsModal isOpen onClose={jest.fn()} />);

    expect(mockFetch).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent(UI_STRINGS.buyerProfile.detailsIdentifierMissing);
    expect(screen.getAllByText(NOT_PROVIDED)).toHaveLength(6);
    expect(spinners()).toHaveLength(0);
  });
});
