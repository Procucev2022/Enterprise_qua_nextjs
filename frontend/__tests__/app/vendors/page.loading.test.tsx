import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import PublicVendorDirectoryPage from '@/app/vendors/page';
import { fetchPublicVendors, fetchPublicVendorFilters } from '@/lib/vendorDirectoryClient';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { PublicVendor, PublicVendorPageResult } from '@/lib/types';

jest.mock('@/lib/vendorDirectoryClient', () => ({
  fetchPublicVendors: jest.fn(),
  fetchPublicVendorById: jest.fn(),
  fetchPublicVendorFilters: jest.fn(),
}));

const S = UI_STRINGS.publicVendorDirectory;
// The page sends a search 350 ms after the last change. Advancing past that sends the request.
const PAST_SEARCH_DEBOUNCE_MS = 400;
const DIRECTORY_ERROR = 'Directory unavailable';

const mockFetchVendors = fetchPublicVendors as jest.MockedFunction<typeof fetchPublicVendors>;

const VENDOR: PublicVendor = {
  id: 'v-load-1',
  name: 'Bharat Heavy Engineering Works',
  majorCategory: 'Mechanical',
  minorCategories: ['Forging'],
  city: 'Pune',
  state: 'Maharashtra',
  rating: 4.8,
  isVerified: true,
};
const SECOND_VENDOR: PublicVendor = {
  id: 'v-load-2',
  name: 'Gujarat Valve Industries',
  majorCategory: 'Mechanical',
  minorCategories: [],
  city: 'Vadodara',
  state: 'Gujarat',
  rating: 4.1,
};

const pageResult = (data: PublicVendor[], totalPages = 1): PublicVendorPageResult => ({
  success: true,
  data,
  pagination: { page: 1, pageSize: 24, total: data.length, totalPages },
});

const totalFound = (count: number) => formatString(S.totalFound, { count: count.toLocaleString('en-IN') });

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

async function sendPendingSearch() {
  await act(async () => {
    jest.advanceTimersByTime(PAST_SEARCH_DEBOUNCE_MS);
  });
}

describe('Public vendor directory loading states', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useFakeTimers();
    (fetchPublicVendorFilters as jest.Mock).mockResolvedValue({ success: true, categories: [], states: [] });
    window.sessionStorage.setItem(
      'procucev_vendor_directory_auth',
      JSON.stringify({ token: 'vdir_test_token', authenticated: true, expiresAt: Date.now() + 86400000 })
    );
    window.scrollTo = jest.fn();
  });

  afterEach(() => {
    window.sessionStorage.clear();
    jest.useRealTimers();
  });

  it('shows a count spinner, not "0 suppliers found" or the empty state, until the first response arrives', async () => {
    const firstPage = createDeferred<PublicVendorPageResult>();
    mockFetchVendors.mockReturnValueOnce(firstPage.promise);

    render(<PublicVendorDirectoryPage />);

    // Before the debounced request is even sent, the grid is not reported as empty.
    expect(screen.getByRole('img', { name: S.loadingText })).toBeInTheDocument();
    expect(screen.queryByText(S.noVendorsFound)).not.toBeInTheDocument();
    expect(screen.queryByText(totalFound(0))).not.toBeInTheDocument();

    await sendPendingSearch();

    expect(mockFetchVendors).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('img', { name: S.loadingText })).toBeInTheDocument();
    expect(screen.queryByText(S.noVendorsFound)).not.toBeInTheDocument();

    await act(async () => {
      firstPage.resolve(pageResult([VENDOR]));
    });

    expect(screen.getByText(VENDOR.name)).toBeInTheDocument();
    expect(screen.getByText(totalFound(1))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('shows the real empty state and a zero count once the response has no vendors', async () => {
    mockFetchVendors.mockResolvedValueOnce(pageResult([]));

    render(<PublicVendorDirectoryPage />);
    await sendPendingSearch();

    expect(screen.getByText(S.noVendorsFound)).toBeInTheDocument();
    expect(screen.getByText(totalFound(0))).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
  });

  it('keeps the current cards, count and pages on screen with a syncing badge while a re-query loads', async () => {
    mockFetchVendors.mockResolvedValueOnce(pageResult([VENDOR], 2));
    render(<PublicVendorDirectoryPage />);
    await sendPendingSearch();
    expect(screen.getByText(VENDOR.name)).toBeInTheDocument();

    const searchResult = createDeferred<PublicVendorPageResult>();
    mockFetchVendors.mockReturnValueOnce(searchResult.promise);
    fireEvent.change(screen.getByPlaceholderText(S.searchPlaceholder), { target: { value: 'valves' } });
    await sendPendingSearch();

    expect(mockFetchVendors).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'valves' }));
    expect(screen.getByText(VENDOR.name)).toBeInTheDocument();
    expect(screen.getByText(totalFound(1))).toBeInTheDocument();
    expect(screen.getByText(S.pagination.next)).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(UI_STRINGS.loadingStates.syncing);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();

    await act(async () => {
      searchResult.resolve(pageResult([SECOND_VENDOR]));
    });

    expect(screen.getByText(SECOND_VENDOR.name)).toBeInTheDocument();
    expect(screen.queryByText(VENDOR.name)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('shows the error without a count or spinner when the request fails, and the spinner again on retry', async () => {
    mockFetchVendors.mockResolvedValueOnce({ ...pageResult([]), success: false, error: DIRECTORY_ERROR });
    render(<PublicVendorDirectoryPage />);
    await sendPendingSearch();

    expect(screen.getByText(DIRECTORY_ERROR)).toBeInTheDocument();
    expect(screen.queryByText(totalFound(0))).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();

    const retry = createDeferred<PublicVendorPageResult>();
    mockFetchVendors.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByText(S.retryButton));

    // Nothing is on screen after the failure, so the retry shows the loading state rather than a stale message.
    expect(screen.getByRole('img', { name: S.loadingText })).toBeInTheDocument();
    expect(screen.queryByText(DIRECTORY_ERROR)).not.toBeInTheDocument();
    expect(screen.queryByText(S.noVendorsFound)).not.toBeInTheDocument();

    await act(async () => {
      retry.resolve(pageResult([VENDOR]));
    });
    expect(screen.getByText(VENDOR.name)).toBeInTheDocument();
  });
});
