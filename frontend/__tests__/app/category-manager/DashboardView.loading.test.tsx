import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import DashboardView from '@/app/category-manager/dashboard/DashboardView';
import {
  fetchDashboardMetrics,
  fetchDashboardRecords,
  type DashboardMetricsResult,
  type DashboardRecordsResult,
} from '@/lib/categoryManagerDashboardClient';
import type { CategoryManagerDashboardCharts, CategoryManagerDashboardKPI } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/categoryManagerDashboardClient', () => ({
  fetchDashboardMetrics: jest.fn(),
  fetchDashboardRecords: jest.fn(),
}));

const mockFetchMetrics = fetchDashboardMetrics as jest.MockedFunction<typeof fetchDashboardMetrics>;
const mockFetchRecords = fetchDashboardRecords as jest.MockedFunction<typeof fetchDashboardRecords>;

const strings = UI_STRINGS.categoryManagerDashboard;

const KPI_CARD_IDS = [
  'kpi-card-total-rfqs',
  'kpi-card-open-rfqs',
  'kpi-card-rfqs-without-quotes',
  'kpi-card-buyer-subscriptions',
  'kpi-card-vendor-subscriptions',
  'kpi-card-total-buyers',
  'kpi-card-total-vendors',
  'kpi-card-buyer-registration',
  'kpi-card-vendor-registration',
  'kpi-card-total-logins',
];

const KPI: CategoryManagerDashboardKPI = {
  totalRfqs: 1245,
  openRfqs: 342,
  rfqsWithoutQuotes: 89,
  buyerSubscriptions: 156,
  vendorSubscriptions: 412,
  totalBuyers: 890,
  totalVendors: 2150,
  buyerRegistration: 124,
  vendorRegistration: 238,
  totalLogins: 184,
};

const ZERO_KPI: CategoryManagerDashboardKPI = {
  totalRfqs: 0,
  openRfqs: 0,
  rfqsWithoutQuotes: 0,
  buyerSubscriptions: 0,
  vendorSubscriptions: 0,
  totalBuyers: 0,
  totalVendors: 0,
  buyerRegistration: 0,
  vendorRegistration: 0,
  totalLogins: 0,
};

const CHARTS: CategoryManagerDashboardCharts = {
  months: ['Oct', 'Nov'],
  totalRfqsAndSubs: [
    { month: 'Oct', rfqs: 40, buyerSubs: 5, vendorSubs: 9 },
    { month: 'Nov', rfqs: 55, buyerSubs: 7, vendorSubs: 11 },
  ],
  newRegistrations: [
    { month: 'Oct', newBuyers: 3, newVendors: 6 },
    { month: 'Nov', newBuyers: 4, newVendors: 8 },
  ],
  activityRfqsVsQuotes: [
    { month: 'Oct', rfqsRaised: 12, vendorQuotes: 30 },
    { month: 'Nov', rfqsRaised: 15, vendorQuotes: 41 },
  ],
};

const EMPTY_CHARTS: CategoryManagerDashboardCharts = {
  months: [],
  totalRfqsAndSubs: [],
  newRegistrations: [],
  activityRfqsVsQuotes: [],
};

const RECORDS: DashboardRecordsResult = {
  success: true,
  total: 2,
  records: [
    { id: 'rfq-1', rfqNumber: 'RFQ1001', title: 'Structural Steel Supply', category: 'Metals', status: 'OPEN', quotesCount: 3 },
    { id: 'rfq-2', rfqNumber: 'RFQ1002', title: 'Precision Flanges', category: 'Valves', status: 'CLOSED', quotesCount: 1 },
  ],
};

const loaded = (
  kpi: CategoryManagerDashboardKPI,
  charts: CategoryManagerDashboardCharts = CHARTS
): DashboardMetricsResult => ({ success: true, kpi, charts });

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

/** Every KPI card holds a spinner, never the zero default or an ellipsis. */
const expectKpiCardsLoading = () => {
  for (const id of KPI_CARD_IDS) {
    const card = screen.getByTestId(id);
    expect(within(card).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    expect(card).not.toHaveTextContent('0');
    expect(card).not.toHaveTextContent('...');
  }
};

describe('DashboardView loading states', () => {
  beforeEach(() => {
    mockFetchMetrics.mockReset();
    mockFetchRecords.mockReset();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows a spinner in every KPI card and a loading panel per chart until the first metrics arrive', async () => {
    const firstLoad = createDeferred<DashboardMetricsResult>();
    mockFetchMetrics.mockReturnValueOnce(firstLoad.promise);

    render(<DashboardView />);

    expectKpiCardsLoading();
    const chartPanels = screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(chartPanels).toHaveLength(3);
    chartPanels.forEach((panel) => expect(panel).toHaveTextContent(UI_STRINGS.loadingStates.messages.charts));
    // No chart (so no flat zero line) is drawn yet, and a first load is not shown as a background sync.
    expect(screen.queryByText(strings.charts.rfqs)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve(loaded(KPI));
    });

    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(0);
    expect(within(screen.getByTestId('kpi-card-total-rfqs')).getByText('1,245')).toBeInTheDocument();
    expect(within(screen.getByTestId('kpi-card-total-vendors')).getByText('2,150')).toBeInTheDocument();
    expect(screen.getByText(strings.charts.rfqs)).toBeInTheDocument();
    expect(screen.getByText(strings.charts.newBuyers)).toBeInTheDocument();
    expect(screen.getByText(strings.charts.rfqsRaisedByClients)).toBeInTheDocument();
  });

  it('shows real zero figures and draws the charts once loaded with no activity', async () => {
    mockFetchMetrics.mockResolvedValueOnce(loaded(ZERO_KPI, EMPTY_CHARTS));

    render(<DashboardView />);

    expect(await screen.findByText(strings.charts.rfqs)).toBeInTheDocument();
    for (const id of KPI_CARD_IDS) {
      const card = screen.getByTestId(id);
      expect(within(card).getByText('0')).toBeInTheDocument();
      expect(within(card).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    }
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
  });

  it('keeps the figures and charts on screen with a syncing badge while a filter re-query runs', async () => {
    mockFetchMetrics.mockResolvedValueOnce(loaded(KPI));
    render(<DashboardView />);
    expect(await screen.findByText('1,245')).toBeInTheDocument();

    const requery = createDeferred<DashboardMetricsResult>();
    mockFetchMetrics.mockReturnValueOnce(requery.promise);
    fireEvent.click(screen.getByTestId('filter-preset-today'));

    expect(await screen.findByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(
      UI_STRINGS.loadingStates.syncing
    );
    expect(screen.getByText('1,245')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(screen.getByText(strings.charts.rfqs)).toBeInTheDocument();

    await act(async () => {
      requery.resolve(loaded({ ...KPI, totalRfqs: 4321 }));
    });

    expect(within(screen.getByTestId('kpi-card-total-rfqs')).getByText('4,321')).toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    expect(mockFetchMetrics).toHaveBeenLastCalledWith(expect.objectContaining({ preset: 'today' }));
  });

  it('shows spinners again when retrying a failed first load, because no figures were ever loaded', async () => {
    // The view logs the failed request; keep that expected log out of the test output.
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockFetchMetrics.mockResolvedValueOnce({ success: false, status: 503 });
    render(<DashboardView />);

    expect(await screen.findByTestId('metrics-error-banner')).toHaveTextContent(strings.errors.metricsLoadFailed);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    const retry = createDeferred<DashboardMetricsResult>();
    mockFetchMetrics.mockReturnValueOnce(retry.promise);
    fireEvent.click(screen.getByTestId('retry-metrics-btn'));

    expectKpiCardsLoading();
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(3);
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();

    await act(async () => {
      retry.resolve(loaded(KPI));
    });

    expect(within(screen.getByTestId('kpi-card-total-logins')).getByText('184')).toBeInTheDocument();
    expect(screen.queryByTestId('metrics-error-banner')).not.toBeInTheDocument();
  });

  it('shows a spinner for the drill-down record count until the records arrive', async () => {
    mockFetchMetrics.mockResolvedValueOnce(loaded(KPI));
    render(<DashboardView />);
    expect(await screen.findByText('1,245')).toBeInTheDocument();

    const records = createDeferred<DashboardRecordsResult>();
    mockFetchRecords.mockReturnValueOnce(records.promise);
    fireEvent.click(screen.getByTestId('kpi-card-total-rfqs'));

    const modal = screen.getByTestId('drilldown-modal');
    expect(within(modal).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
    // The badge holds only the spinner and its label: no "0 Records Found" while the request is open.
    expect(within(modal).getByText(strings.modal.recordsFound)).toBeInTheDocument();
    expect(within(modal).queryByText(`0 ${strings.modal.recordsFound}`)).not.toBeInTheDocument();

    await act(async () => {
      records.resolve(RECORDS);
    });

    expect(within(modal).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(within(modal).getByText(`2 ${strings.modal.recordsFound}`)).toBeInTheDocument();
    expect(within(modal).getByText('RFQ1001')).toBeInTheDocument();
  });

  it('displays interactive cursor hover tooltips with exact month values across all three charts', async () => {
    mockFetchMetrics.mockResolvedValueOnce(loaded(KPI));
    render(<DashboardView />);
    expect(await screen.findByText('1,245')).toBeInTheDocument();

    const chart1Col = screen.getByTestId('chart-hover-col-totalRfqsAndSubs-0');
    fireEvent.mouseEnter(chart1Col);
    const tooltip1 = screen.getByTestId('chart-tooltip-totalRfqsAndSubs');
    expect(tooltip1).toHaveTextContent('Oct');
    expect(tooltip1).toHaveTextContent(`${strings.charts.rfqs}:40`);
    expect(tooltip1).toHaveTextContent(`${strings.charts.buyerSubs}:5`);
    expect(tooltip1).toHaveTextContent(`${strings.charts.vendorSubs}:9`);

    fireEvent.mouseLeave(chart1Col.closest('div') as HTMLElement);
    expect(screen.queryByTestId('chart-tooltip-totalRfqsAndSubs')).not.toBeInTheDocument();

    const chart2Col = screen.getByTestId('chart-hover-col-newRegistrations-1');
    fireEvent.focus(chart2Col);
    const tooltip2 = screen.getByTestId('chart-tooltip-newRegistrations');
    expect(tooltip2).toHaveTextContent('Nov');
    expect(tooltip2).toHaveTextContent(`${strings.charts.newBuyers}:4`);
    expect(tooltip2).toHaveTextContent(`${strings.charts.newVendors}:8`);
    fireEvent.blur(chart2Col);
    expect(screen.queryByTestId('chart-tooltip-newRegistrations')).not.toBeInTheDocument();

    const chart3Col = screen.getByTestId('chart-hover-col-activityRfqsVsQuotes-1');
    fireEvent.mouseEnter(chart3Col);
    const tooltip3 = screen.getByTestId('chart-tooltip-activityRfqsVsQuotes');
    expect(tooltip3).toHaveTextContent('Nov');
    expect(tooltip3).toHaveTextContent(`${strings.charts.rfqsRaisedByClients}:15`);
    expect(tooltip3).toHaveTextContent(`${strings.charts.noOfVendorQuotes}:41`);
  });
});
