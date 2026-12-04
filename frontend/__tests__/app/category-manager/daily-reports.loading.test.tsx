import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, fireEvent, render, screen } from '@testing-library/react';
import DailyDownloadableReports from '@/app/category-manager/daily-reports';
import { fetchReportData } from '@/lib/reportsClient';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

jest.mock('@/lib/reportsClient', () => {
  const actual = jest.requireActual('@/lib/reportsClient');
  return {
    ...actual,
    fetchReportData: jest.fn(),
    exportReportToExcel: jest.fn(),
    exportReportToCsv: jest.fn(),
  };
});

type FetchResult = Awaited<ReturnType<typeof fetchReportData>>;

const mockFetchReportData = jest.mocked(fetchReportData);

// The screen hard-codes its copy (none of it comes from UI_STRINGS), so the literals are asserted as rendered.
const REFRESH_LABEL = 'Refresh / Query Report';
const LOADING_TEXT = 'Fetching and preparing report dataset...';
const EMPTY_TEXT = 'No records found for the selected date range or query.';
const showingRecords = (from: number, to: number, total: number): string => `Showing ${from}-${to} of ${total} records`;

const ROWS = [
  { RFQID: 'RFQ-101', SellerCompanyName: 'Orion Fabricators', Status: 'Quote Submitted' },
  { RFQID: 'RFQ-102', SellerCompanyName: 'Zenith Valves', Status: 'Pending Bid' },
];

const loaded = (data: Record<string, unknown>[]): FetchResult => ({ success: true, data, totalRecords: data.length });

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const countSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);

describe('DailyDownloadableReports loading states', () => {
  beforeEach(() => {
    mockFetchReportData.mockReset();
  });

  it('renders the loading state, not the empty state, on the very first paint', () => {
    // Effects do not run in a server render, so this is what the page shows before the first query starts.
    const markup = renderToStaticMarkup(<DailyDownloadableReports />);

    expect(markup).toContain(LOADING_TEXT);
    expect(markup).toContain(`data-testid="${LOADING_INDICATOR_TEST_IDS.value}"`);
    expect(markup).not.toContain(EMPTY_TEXT);
    expect(markup).not.toContain('Showing 0');
    expect(mockFetchReportData).not.toHaveBeenCalled();
  });

  it('shows a spinner for the record count, not a zero, until the first report arrives', async () => {
    const firstLoad = createDeferred<FetchResult>();
    mockFetchReportData.mockReturnValueOnce(firstLoad.promise);

    render(<DailyDownloadableReports />);

    expect(countSpinners()).toHaveLength(1);
    expect(screen.queryByText(showingRecords(0, 0, 0))).not.toBeInTheDocument();
    expect(screen.getByText(LOADING_TEXT)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TEXT)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve(loaded(ROWS));
    });

    expect(countSpinners()).toHaveLength(0);
    expect(screen.getByText(showingRecords(1, 2, 2))).toBeInTheDocument();
    expect(screen.getByText('Orion Fabricators')).toBeInTheDocument();
  });

  it('shows the real zero count and the empty state once a report without rows has loaded', async () => {
    mockFetchReportData.mockResolvedValueOnce(loaded([]));

    render(<DailyDownloadableReports />);

    expect(await screen.findByText(EMPTY_TEXT)).toBeInTheDocument();
    expect(screen.getByText(showingRecords(0, 0, 0))).toBeInTheDocument();
    expect(countSpinners()).toHaveLength(0);
  });

  it('shows the error, not a spinner, once the first report has failed', async () => {
    mockFetchReportData.mockResolvedValueOnce({ success: false, error: 'Backend service timeout' });

    render(<DailyDownloadableReports />);

    expect(await screen.findByText('Backend service timeout')).toBeInTheDocument();
    expect(screen.getByText(REFRESH_LABEL)).toBeInTheDocument();
    expect(countSpinners()).toHaveLength(0);
  });

  it('keeps the record count of the rows already loaded while the report is re-queried', async () => {
    mockFetchReportData.mockResolvedValueOnce(loaded(ROWS));
    render(<DailyDownloadableReports />);
    expect(await screen.findByText(showingRecords(1, 2, 2))).toBeInTheDocument();

    const refresh = createDeferred<FetchResult>();
    mockFetchReportData.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByRole('button', { name: REFRESH_LABEL }));

    expect(screen.getByText(LOADING_TEXT)).toBeInTheDocument();
    expect(screen.getByText(showingRecords(1, 2, 2))).toBeInTheDocument();
    expect(countSpinners()).toHaveLength(0);

    await act(async () => {
      refresh.resolve(loaded([ROWS[0]]));
    });

    expect(screen.getByText(showingRecords(1, 1, 1))).toBeInTheDocument();
    expect(screen.queryByText(LOADING_TEXT)).not.toBeInTheDocument();
  });
});
