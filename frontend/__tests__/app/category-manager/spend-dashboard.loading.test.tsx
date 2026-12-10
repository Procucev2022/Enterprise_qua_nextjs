import React from 'react';
import { render, screen, within } from '@testing-library/react';
import SpendDashboard from '@/app/category-manager/spend-dashboard';
import { useApp } from '@/lib/store';
import type { AuditLogEntry, RFQItem } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';

// Same store mock as spend-dashboard.test.tsx: useApp returns a plain object, so a loading
// flag a test leaves out is undefined and reads as "not loading".
jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const mockUseApp = useApp as jest.MockedFunction<typeof useApp>;

const LOADING = UI_STRINGS.loadingStates;
const EMPTY_VALUE = UI_STRINGS.dataLoad.emptyCell;
// Copy the component writes inline rather than reading from UI_STRINGS.
const RAISED_CARD_LABEL = 'RFQs Received (Raised)';
const DOWNLOADED_CARD_LABEL = 'RFQs Downloaded';
const VENDORS_CARD_LABEL = 'Avg Vendors / RFQ';
const RESPONSE_CARD_LABEL = 'Vendor Response Rate';
const NO_CHANNEL_ATTEMPTS = 'No attempts recorded for this channel';
const DOWNLOAD_ACTION = 'Vendor downloaded RFQ specification';

interface StoreState {
  rfqs?: RFQItem[];
  auditLogs?: AuditLogEntry[];
  isLoadingRFQs?: boolean;
  isLoadingDB?: boolean;
}

function mockStore({ rfqs = [], auditLogs = [], ...flags }: StoreState = {}) {
  mockUseApp.mockReturnValue({ rfqs, auditLogs, ...flags } as unknown as ReturnType<typeof useApp>);
}

function makeRfq(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-spend-1',
    rfqNumber: 'RFQ-SPEND-1',
    title: 'Spend RFQ',
    category: 'Industrial',
    sourcingMode: 'mode_1',
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-12-01',
    budget: 1000,
    createdAt: new Date(Date.now() - 60_000).toISOString(),
    extractedEntities: [],
    quotes: [],
    chasingActive: false,
    assignedVendors: [{ id: 'v-1', name: 'Vendor One' }],
    followUpData: { totalInvited: 2, respondedCount: 1 },
    ...overrides,
  } as RFQItem;
}

function downloadLog(rfqNumber: string): AuditLogEntry {
  return { action: `${DOWNLOAD_ACTION} for ${rfqNumber}`, rfqNumber } as AuditLogEntry;
}

/** The KPI card with this label. The mode cards reuse some labels, and the KPI strip comes first. */
function card(label: string): HTMLElement {
  return screen.getAllByText(label)[0].closest('button') as HTMLElement;
}

function chartPanel(title: string): HTMLElement {
  return screen.getByRole('heading', { name: title }).closest('.glass-panel') as HTMLElement;
}

function renderDashboard() {
  return render(<SpendDashboard onBackToKanban={jest.fn()} />);
}

describe('SpendDashboard loading states', () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  test('shows spinners, not zeros or dashes, while RFQs and audit logs are loading for the first time', () => {
    mockStore({ isLoadingRFQs: true, isLoadingDB: true });
    renderDashboard();

    [RAISED_CARD_LABEL, DOWNLOADED_CARD_LABEL, VENDORS_CARD_LABEL, RESPONSE_CARD_LABEL].forEach((label) => {
      const kpi = within(card(label));
      expect(kpi.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value).length).toBeGreaterThan(0);
      expect(kpi.getAllByRole('img', { name: LOADING.value }).length).toBeGreaterThan(0);
    });
    expect(within(card(RAISED_CARD_LABEL)).queryByText('0')).not.toBeInTheDocument();
    expect(within(card(DOWNLOADED_CARD_LABEL)).queryByText('0')).not.toBeInTheDocument();
    // No placeholder figure of any kind while the data is still on its way.
    expect(screen.queryAllByText(EMPTY_VALUE)).toHaveLength(0);
    expect(screen.queryByText(/0\.0/)).not.toBeInTheDocument();
    expect(screen.queryByText('Flat')).not.toBeInTheDocument();
    expect(screen.queryByText(/0 RFQs/)).not.toBeInTheDocument();

    // The two chart panels show a loading state instead of empty bars and "no attempts" rows.
    const loadingPanels = screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state);
    expect(loadingPanels).toHaveLength(2);
    loadingPanels.forEach((panel) => expect(panel).toHaveTextContent(LOADING.messages.charts));
    expect(screen.queryByText(NO_CHANNEL_ATTEMPTS)).not.toBeInTheDocument();
    expect(screen.queryByText(/Downloads \(/)).not.toBeInTheDocument();

    // The static mode descriptions stay on screen; only the figures wait.
    expect(screen.getByText('Private Client Roster')).toBeInTheDocument();
    expect(screen.getByText('Hybrid Base Network')).toBeInTheDocument();
  });

  test('shows the real zeros, dashes and empty channel rows once loading has finished with no data', () => {
    mockStore({ isLoadingRFQs: false, isLoadingDB: false });
    renderDashboard();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(card(RAISED_CARD_LABEL)).getByText('0')).toBeInTheDocument();
    expect(within(card(DOWNLOADED_CARD_LABEL)).getByText('0')).toBeInTheDocument();
    expect(screen.getByText(`Avg ${EMPTY_VALUE} downloads per RFQ`)).toBeInTheDocument();
    expect(within(card(VENDORS_CARD_LABEL)).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(within(card(RESPONSE_CARD_LABEL)).getByText(EMPTY_VALUE)).toBeInTheDocument();
    expect(screen.getAllByText(NO_CHANNEL_ATTEMPTS)).toHaveLength(4);
    expect(screen.getAllByText('0 RFQs')).toHaveLength(6);
  });

  test('waits only on the audit logs for the download figures when the RFQs have already loaded', () => {
    mockStore({ rfqs: [makeRfq()], isLoadingRFQs: false, isLoadingDB: true });
    renderDashboard();

    // RFQ figures are known.
    expect(within(card(RAISED_CARD_LABEL)).getByText('1')).toBeInTheDocument();
    expect(within(card(RAISED_CARD_LABEL)).queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(within(card(VENDORS_CARD_LABEL)).getByText('1.0')).toBeInTheDocument();
    expect(within(card(RESPONSE_CARD_LABEL)).getByText('50.0%')).toBeInTheDocument();
    expect(screen.getAllByText('1 RFQs').length).toBeGreaterThan(0);

    // Download figures wait for the audit log entries.
    const downloaded = within(card(DOWNLOADED_CARD_LABEL));
    expect(downloaded.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(3);
    expect(downloaded.queryByText('0')).not.toBeInTheDocument();

    // The download share needs the audit logs; the channel rows only need the RFQs.
    expect(within(chartPanel('Sourcing Engine RFQ Download Share')).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toBeInTheDocument();
    const channels = within(chartPanel('Multi-Channel Follow-Up Conversion Rate'));
    expect(channels.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(channels.getAllByText(NO_CHANNEL_ATTEMPTS)).toHaveLength(4);
  });

  test('waits only on the RFQs for the RFQ figures when the audit logs have already loaded', () => {
    mockStore({ auditLogs: [downloadLog('RFQ-SPEND-1'), downloadLog('RFQ-SPEND-2')], isLoadingRFQs: true, isLoadingDB: false });
    renderDashboard();

    const downloaded = within(card(DOWNLOADED_CARD_LABEL));
    expect(downloaded.getByText('2')).toBeInTheDocument();
    // The per-RFQ average also needs the RFQ count, so only that figure still spins.
    expect(downloaded.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(1);
    expect(within(card(RAISED_CARD_LABEL)).getAllByTestId(LOADING_INDICATOR_TEST_IDS.value).length).toBeGreaterThan(0);
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveLength(2);
  });

  test('keeps loaded figures on screen with no spinner while the bootstrap is re-fetched', () => {
    mockStore({
      rfqs: [makeRfq()],
      auditLogs: [downloadLog('RFQ-SPEND-1')],
      isLoadingRFQs: false,
      isLoadingDB: true,
    });
    renderDashboard();

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.value)).not.toBeInTheDocument();
    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
    expect(within(card(RAISED_CARD_LABEL)).getByText('1')).toBeInTheDocument();
    expect(within(card(DOWNLOADED_CARD_LABEL)).getByText('1')).toBeInTheDocument();
    expect(screen.getByText('Avg 1.0 downloads per RFQ')).toBeInTheDocument();
    expect(screen.getByText('1 Downloads (100.0%)')).toBeInTheDocument();
    expect(screen.getByText('Total 1 Downloads')).toBeInTheDocument();
  });
});
