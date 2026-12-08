import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import AllRFQsConsole from '@/app/category-manager/all-rfqs';
import * as rfqClient from '@/lib/rfqClient';
import * as storeModule from '@/lib/store';
import type { RFQItem, RFQListResult } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// Same approach as all-rfqsCoverage.test.tsx: the data client and the store are mocked, the
// child modals render for real (closed).
jest.mock('@/lib/rfqClient');
jest.mock('@/lib/store');

const S = UI_STRINGS.allRfqs;
const LOADING = UI_STRINGS.loadingStates;
const REFRESH_BUTTON_TEST_ID = 'all-rfqs-refresh';
const PAGE_TOTAL = 150;
const PAGE_COUNT = 2;

const mockFetch = rfqClient.fetchAllRFQs as jest.Mock;

function makeRfq(overrides: Partial<RFQItem> & { id: string }): RFQItem {
  return {
    rfqNumber: `RFQ-2026-${overrides.id}`,
    title: `Title ${overrides.id}`,
    category: 'Cables',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-12-01',
    budget: 0,
    createdAt: '2026-09-01T00:00:00.000Z',
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
    buyerAccountName: 'Alpha Buyer Co',
    ...overrides,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

/** A server-paginated response: the presence of total/totalPages switches the console to server paging. */
function pagedResult(rfqs: RFQItem[], page: number): RFQListResult {
  return { success: true, rfqs, total: PAGE_TOTAL, page, limit: 100, totalPages: PAGE_COUNT } as RFQListResult;
}

async function renderLoaded(result: RFQListResult) {
  mockFetch.mockResolvedValueOnce(result);
  render(<AllRFQsConsole />);
  await screen.findByRole('table');
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetch.mockResolvedValue({ success: true, rfqs: [] });
  (storeModule.useApp as jest.Mock).mockReturnValue({ showToast: jest.fn() });
});

describe('AllRFQsConsole loading states', () => {
  it('shows a spinner with the loading message, and no table, counts or syncing badge, during the first load', async () => {
    const pending = deferred<RFQListResult>();
    mockFetch.mockReturnValueOnce(pending.promise);
    render(<AllRFQsConsole />);

    const loadingState = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(loadingState).toHaveTextContent(S.loading);
    expect(loadingState.querySelector('svg')).toHaveClass('animate-spin');
    expect(screen.queryByRole('table')).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(screen.queryByText(S.empty)).not.toBeInTheDocument();

    await act(async () => {
      pending.resolve({ success: true, rfqs: [makeRfq({ id: 'ld01', title: 'First Load RFQ' })] });
    });

    expect(screen.getByText('First Load RFQ')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('shows the real empty state, with no spinner, once the first load returns no RFQs', async () => {
    render(<AllRFQsConsole />);

    expect(await screen.findByText(S.empty)).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('keeps the rows on screen with a syncing badge while the refresh button reloads them', async () => {
    await renderLoaded({ success: true, rfqs: [makeRfq({ id: 'rf01', title: 'Before Refresh' })] });
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    const pending = deferred<RFQListResult>();
    mockFetch.mockReturnValueOnce(pending.promise);
    fireEvent.click(screen.getByTestId(REFRESH_BUTTON_TEST_ID));

    expect(screen.getByRole('table')).toBeInTheDocument();
    expect(screen.getByText('Before Refresh')).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByTestId(REFRESH_BUTTON_TEST_ID)).toBeDisabled();

    await act(async () => {
      pending.resolve({ success: true, rfqs: [makeRfq({ id: 'rf02', title: 'After Refresh' })] });
    });

    expect(screen.getByText('After Refresh')).toBeInTheDocument();
    expect(screen.queryByText('Before Refresh')).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('keeps the current page visible with a syncing badge while the next server page loads', async () => {
    await renderLoaded(pagedResult([makeRfq({ id: 'pg01', title: 'Page One Row' })], 1));

    const nextPage = deferred<RFQListResult>();
    mockFetch.mockReturnValueOnce(nextPage.promise);
    fireEvent.click(screen.getByRole('button', { name: 'Next page' }));

    expect(mockFetch).toHaveBeenLastCalledWith(expect.objectContaining({ page: 2 }));
    expect(screen.getByText('Page One Row')).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();

    await act(async () => {
      nextPage.resolve(pagedResult([makeRfq({ id: 'pg02', title: 'Page Two Row' })], 2));
    });

    expect(screen.getByText('Page Two Row')).toBeInTheDocument();
    expect(screen.queryByText('Page One Row')).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('shows the loading state, not "no matches", while a server-side search has no rows on screen yet', async () => {
    await renderLoaded(pagedResult([makeRfq({ id: 'sr01', title: 'Copper Cable' })], 1));

    const searchResult = deferred<RFQListResult>();
    mockFetch.mockReturnValueOnce(searchResult.promise);
    fireEvent.change(screen.getByLabelText(S.searchLabel), { target: { value: 'turbine' } });

    await waitFor(() => {
      expect(mockFetch).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'turbine', page: 1 }));
    });
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(S.loading);
    expect(screen.queryByText(S.noMatches)).not.toBeInTheDocument();
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    await act(async () => {
      searchResult.resolve(pagedResult([makeRfq({ id: 'sr02', title: 'Steam Turbine Rotor' })], 1));
    });

    expect(within(screen.getByRole('table')).getByText('Steam Turbine Rotor')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });
});
