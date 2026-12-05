import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import EnterpriseInquiriesConsole from '@/app/category-manager/enterprise-inquiries';
import { useApp } from '@/lib/store';
import type { EnterpriseInquiry } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

type FetchResponse = { ok: boolean; status: number; json: () => Promise<unknown> };

const mockUseApp = useApp as jest.Mock;
const mockShowToast = jest.fn();
const fetchMock = jest.fn();
const originalFetch = global.fetch;

const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
// The console hard-codes this copy (it is not in UI_STRINGS), so it is asserted literally.
const COPY = {
  refresh: 'Refresh Leads',
  refreshing: 'Refreshing...',
  emptyTitle: 'No Enterprise Contract Inquiries Found',
} as const;
// Caption printed under each KPI number; the number is the element just before it.
const KPI = {
  total: 'submissions',
  pending: 'need outreach',
  talks: 'in talks',
  converted: 'converted',
} as const;
const KPI_CAPTIONS = Object.values(KPI);
// Four KPI figures plus the count badges on the All Leads, New and Signed tabs.
const FIRST_LOAD_SPINNERS = KPI_CAPTIONS.length + 3;

const inquiry = (id: string, status: EnterpriseInquiry['status'], createdAt: string): EnterpriseInquiry => ({
  id,
  companyName: `Company ${id}`,
  email: `${id}@company.test`,
  mobile: '+91 98200 12345',
  status,
  createdAt,
});

// 2 new, 2 in talks (contacted and in discussion) and 1 signed, so every figure differs.
const INQUIRIES: EnterpriseInquiry[] = [
  inquiry('inq-1', 'NEW', '2026-10-15T09:00:00Z'),
  inquiry('inq-2', 'NEW', '2026-10-14T09:00:00Z'),
  inquiry('inq-3', 'CONTACTED', '2026-10-13T09:00:00Z'),
  inquiry('inq-4', 'IN_DISCUSSION', '2026-10-12T09:00:00Z'),
  inquiry('inq-5', 'CONTRACT_SIGNED', '2026-10-11T09:00:00Z'),
];

const listing = (data: EnterpriseInquiry[]): FetchResponse => ({
  ok: true,
  status: 200,
  json: async () => ({ success: true, data }),
});

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const kpiValue = (caption: string): HTMLElement => screen.getByText(caption).previousElementSibling as HTMLElement;
const valueSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
const loadingPanel = (): HTMLElement | null => screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state);

const expectLoadedCounts = (total: number): void => {
  expect(kpiValue(KPI.total)).toHaveTextContent(String(total));
  expect(kpiValue(KPI.pending)).toHaveTextContent('2');
  expect(kpiValue(KPI.talks)).toHaveTextContent('2');
  expect(kpiValue(KPI.converted)).toHaveTextContent('1');
  expect(screen.getByRole('button', { name: new RegExp(`^All Leads\\s*${total}$`) })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^New\s*2$/ })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /^Signed\s*1$/ })).toBeInTheDocument();
};

async function renderLoaded(): Promise<void> {
  fetchMock.mockResolvedValueOnce(listing(INQUIRIES));
  render(<EnterpriseInquiriesConsole />);
  expect(await screen.findByRole('button', { name: COPY.refresh })).toBeEnabled();
}

describe('EnterpriseInquiriesConsole loading states', () => {
  beforeEach(() => {
    mockShowToast.mockClear();
    fetchMock.mockReset();
    global.fetch = fetchMock as unknown as typeof fetch;
    mockUseApp.mockReturnValue({ showToast: mockShowToast, currentUserSession: { name: 'Vikas Sharma' } });
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('shows spinners for every count and a loading list, not zeros or the empty state, until the first list arrives', async () => {
    const firstLoad = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(firstLoad.promise);

    render(<EnterpriseInquiriesConsole />);

    KPI_CAPTIONS.forEach((caption) => {
      expect(within(kpiValue(caption)).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    });
    expect(valueSpinners()).toHaveLength(FIRST_LOAD_SPINNERS);
    expect(loadingPanel()).toHaveTextContent(UI_STRINGS.loadingStates.messages.inquiries);
    expect(screen.queryByText(COPY.emptyTitle)).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: COPY.refreshing })).toBeDisabled();

    await act(async () => {
      firstLoad.resolve(listing(INQUIRIES));
    });

    expect(valueSpinners()).toHaveLength(0);
    expect(loadingPanel()).not.toBeInTheDocument();
    expectLoadedCounts(INQUIRIES.length);
    expect(screen.getByRole('heading', { name: 'Company inq-1' })).toBeInTheDocument();
  });

  it('shows real zero counts and the empty state once loaded with no inquiries', async () => {
    fetchMock.mockResolvedValueOnce(listing([]));

    render(<EnterpriseInquiriesConsole />);

    expect(await screen.findByText(COPY.emptyTitle)).toBeInTheDocument();
    KPI_CAPTIONS.forEach((caption) => expect(kpiValue(caption)).toHaveTextContent('0'));
    expect(screen.getByRole('button', { name: /^All Leads\s*0$/ })).toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(loadingPanel()).not.toBeInTheDocument();
  });

  it('shows dashes, not spinners or zeros, once the first load has failed', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));

    render(<EnterpriseInquiriesConsole />);

    expect(await screen.findByRole('alert')).toHaveTextContent(UI_STRINGS.enterpriseInquiry.loadErrorMessage);
    KPI_CAPTIONS.forEach((caption) => expect(kpiValue(caption)).toHaveTextContent(EMPTY_VALUE));
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(loadingPanel()).not.toBeInTheDocument();
  });

  it('returns to the loading state when a failed first load is retried', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    render(<EnterpriseInquiriesConsole />);
    expect(await screen.findByRole('alert')).toBeInTheDocument();

    const retry = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByRole('button', { name: COPY.refresh }));

    expect(valueSpinners()).toHaveLength(FIRST_LOAD_SPINNERS);
    expect(loadingPanel()).toBeInTheDocument();

    await act(async () => {
      retry.resolve(listing(INQUIRIES));
    });

    expect(valueSpinners()).toHaveLength(0);
    expectLoadedCounts(INQUIRIES.length);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps the counts and the list on screen while Refresh Leads reloads them', async () => {
    await renderLoaded();

    const refresh = createDeferred<FetchResponse>();
    fetchMock.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole('button', { name: COPY.refresh }));

    expect(screen.getByRole('button', { name: COPY.refreshing })).toBeDisabled();
    expect(valueSpinners()).toHaveLength(0);
    expect(loadingPanel()).not.toBeInTheDocument();
    expectLoadedCounts(INQUIRIES.length);
    expect(screen.getByRole('heading', { name: 'Company inq-5' })).toBeInTheDocument();

    const refreshed = [...INQUIRIES, inquiry('inq-6', 'CLOSED', '2026-10-01T09:00:00Z')];
    await act(async () => {
      refresh.resolve(listing(refreshed));
    });

    expectLoadedCounts(refreshed.length);
    expect(screen.getByRole('button', { name: COPY.refresh })).toBeEnabled();
  });
});
