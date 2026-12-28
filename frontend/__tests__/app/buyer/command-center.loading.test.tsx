import React from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import CommandCenter from '@/app/buyer/command-center';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import {
  clearBuyerDashboardOverviewCache,
  fetchBuyerDashboardOverview,
} from '@/lib/buyerDashboardClient';
import {
  clearBuyerVendorSummaryCache,
  fetchBuyerDashboardVendorSummary,
} from '@/lib/rfqClient';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));
jest.mock('@/lib/buyerDashboardClient', () => {
  const actual = jest.requireActual('@/lib/buyerDashboardClient');
  return {
    ...actual,
    fetchBuyerDashboardOverview: jest.fn().mockResolvedValue(null),
  };
});
jest.mock('@/lib/rfqClient', () => {
  const actual = jest.requireActual('@/lib/rfqClient');
  return {
    ...actual,
    fetchBuyerDashboardVendorSummary: jest.fn().mockResolvedValue(null),
  };
});

describe('CommandCenter loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      aiFeed: [],
      currentMode: 'mode_1',
      setSelectedRFQForMatrix: jest.fn(),
      showToast: jest.fn(),
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: jest.fn(),
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: jest.fn(),
      openRFQDeepDive: jest.fn(),
      activeBuyerAccount: null,
      buyerVendors: [],
      currentUserSession: null,
      setInitialSetupModalOpen: jest.fn(),
      initialSetupCompleted: true,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ...overrides,
    });
  };

  afterEach(() => {
    jest.clearAllMocks();
    clearBuyerDashboardOverviewCache();
    clearBuyerVendorSummaryCache();
  });

  it('renders syncing indicator while RFQs are loading', () => {
    mockStore({ isLoadingRFQs: true });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    expect(screen.getByRole('navigation', { name: UI_STRINGS.buyerDashboard.pageTitle })).toBeInTheDocument();
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toBeInTheDocument();
  });

  it('renders without syncing indicator when RFQs finish loading', () => {
    mockStore({ isLoadingRFQs: false });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
  });

  it('shows Overview loading skeletons until authoritative backend response arrives and ignores stale out-of-order responses', async () => {
    let resolve7d: (val: unknown) => void = () => undefined;
    let resolve30d: (val: unknown) => void = () => undefined;
    (fetchBuyerDashboardOverview as jest.Mock).mockImplementation(({ dateRange }: { dateRange?: string }) => {
      if (dateRange === '30d') {
        return new Promise((resolve) => {
          resolve30d = resolve;
        });
      }
      return new Promise((resolve) => {
        resolve7d = resolve;
      });
    });

    mockStore({ isLoadingRFQs: false });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    // Must render loading skeletons on Overview KPI cards and body panels instead of flashing 0 before backend settles
    expect(screen.getAllByLabelText(UI_STRINGS.buyerDashboard.loadingMetricAriaLabel).length).toBeGreaterThanOrEqual(6);
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state).length).toBeGreaterThanOrEqual(3);
    expect(screen.queryByText('0 L')).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.buyerDashboard.priceSpread.emptyFiltered)).not.toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();

    // User switches dateRange to 30d BEFORE slow 7d request settles
    fireEvent.change(screen.getByLabelText(UI_STRINGS.buyerDashboard.dateRangeAriaLabel), {
      target: { value: '30d' },
    });

    // Resolve newer 30d response first (81 active RFQs, 72.2 L)
    await act(async () => {
      resolve30d({
        snapshot: {
          activeRfqs: 81,
          awaitingCount: 63,
          quotedCount: 17,
          readyCount: 1,
          totalSpendLakhs: 72.2,
          responseRatePercent: 40,
          responseRateDeltaPts: 0,
          totalQuotations: 23,
          timeToFirstQuoteHours: 15,
          timeToFirstQuoteFasterHours: 0,
          avgCycleTimeDays: 2.6,
          needsActionCount: 78,
          funnelCreatedTotal: 81,
          funnelStages: [{ id: 'created', label: 'RFQs created', count: 81, barClassName: 'bg-blue-600' }],
          biggestDropLabel: 'Quotes received',
          biggestDropPercent: 20,
          noResponseYetCount: 63,
          actionQueue: [],
          priceSpreadTotalLakhs: 0,
          priceSpreadRfqCount: 0,
          priceSpreadRows: [],
          vendorComparison: {
            yourResponseRatePercent: 50,
            networkResponseRatePercent: 50,
            quotesReceivedOwn: 10,
            quotesReceivedNetwork: 13,
            timesL1Own: 2,
            timesL1Network: 3,
            newVendorsDiscovered: 5,
            networkLowestPercent: 60,
          },
          categories: [],
          agingBuckets: [],
          aiContactedVendors: 0,
          aiSavedHours: 0,
        },
        categoryOptions: [],
      });
    });

    await waitFor(() => {
      expect(screen.getByText('72.2 L')).toBeInTheDocument();
    });

    // Stale 7d response arrives late with 999 -> MUST BE IGNORED
    await act(async () => {
      resolve7d({
        snapshot: {
          activeRfqs: 999,
          awaitingCount: 0,
          quotedCount: 0,
          readyCount: 0,
          totalSpendLakhs: 999.9,
          responseRatePercent: 0,
          responseRateDeltaPts: 0,
          totalQuotations: 0,
          timeToFirstQuoteHours: 0,
          timeToFirstQuoteFasterHours: 0,
          avgCycleTimeDays: 0,
          needsActionCount: 0,
          funnelCreatedTotal: 0,
          funnelStages: [{ id: 'created', label: 'RFQs created', count: 0, barClassName: 'bg-blue-600' }],
          biggestDropLabel: '',
          biggestDropPercent: 0,
          noResponseYetCount: 0,
          actionQueue: [],
          priceSpreadTotalLakhs: 0,
          priceSpreadRfqCount: 0,
          priceSpreadRows: [],
          vendorComparison: {
            yourResponseRatePercent: 0,
            networkResponseRatePercent: 0,
            quotesReceivedOwn: 0,
            quotesReceivedNetwork: 0,
            timesL1Own: 0,
            timesL1Network: 0,
            newVendorsDiscovered: 0,
            networkLowestPercent: 0,
          },
          categories: [],
          agingBuckets: [],
          aiContactedVendors: 0,
          aiSavedHours: 0,
        },
        categoryOptions: [],
      });
    });

    expect(screen.getByText('72.2 L')).toBeInTheDocument();
    expect(screen.queryByText('999.9 L')).not.toBeInTheDocument();
  });

  it('shows Suppliers 50/50 card skeletons until authoritative summary resolves to 28 without flicker', async () => {
    (fetchBuyerDashboardOverview as jest.Mock).mockResolvedValueOnce(null);
    let resolveSummary: (val: unknown) => void = () => undefined;
    (fetchBuyerDashboardVendorSummary as jest.Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSummary = resolve;
        })
    );

    mockStore({ isLoadingRFQs: false });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.suppliers }));

    // 4 equal 50/50 cards show loading skeletons plus 3 top KPI subtitles + 2 invited card subtitles
    expect(screen.getAllByLabelText(UI_STRINGS.buyerDashboard.loadingCountsAriaLabel)).toHaveLength(4);
    expect(screen.getAllByLabelText(UI_STRINGS.loadingStates.value)).toHaveLength(5);
    expect(screen.queryByText('28')).not.toBeInTheDocument();

    // Open invited breakdown popup while still pending -> must show loading state, not empty text
    fireEvent.click(screen.getByText(UI_STRINGS.buyerDashboard.suppliersTab.yourVendorsInvitedHeading));
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.buyerDashboard.loadingCountsAriaLabel
    );
    expect(screen.queryByText(UI_STRINGS.buyerDashboard.suppliersTab.invitedPopupEmpty)).not.toBeInTheDocument();

    await act(async () => {
      resolveSummary({
        yourVendorsCount: 28,
        yourVendorsActiveCount: 26,
        yourVendorsInactiveCount: 2,
        procucevNetworkVendorsCount: 633801,
        networkCategoryCounts: { mechanical: 200 },
        snapshotCutoffDate: '2026-12-17',
        suppliersRfqMetrics: {
          activeRfqsCount: 81,
          yourQuotesReceived: 23,
          procucevQuotesSourced: 0,
          yourVendorsInvited: 85,
          procucevVendorsInvited: 2564376,
          rfqInvitedBreakdown: [],
          rfqCategoryCounts: { Mechanical: 10 },
          invitedCategoryCounts: { Mechanical: 85 },
        },
      });
    });

    await waitFor(() => {
      expect(screen.getByText('28')).toBeInTheDocument();
      expect(screen.getByText('85')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.buyerDashboard.suppliersTab.invitedPopupEmpty)).toBeInTheDocument();
    });
    expect(screen.queryAllByLabelText(UI_STRINGS.buyerDashboard.loadingCountsAriaLabel)).toHaveLength(0);
    fireEvent.click(screen.getAllByRole('button', { name: UI_STRINGS.buyerDashboard.suppliersTab.closePopup })[0]);
  });

  it('shows loading panels in quote intelligence, RFQs, and AI activity tabs while pending', () => {
    (fetchBuyerDashboardOverview as jest.Mock).mockImplementationOnce(() => new Promise(() => undefined));
    mockStore({ isLoadingRFQs: true, isLoadingAIFeed: true });
    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );

    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.quoteIntelligence }));
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.buyerDashboard.loadingMetricAriaLabel
    );

    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.rfqs }));
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.loadingStates.messages.rfqs
    );
    expect(screen.queryByText(UI_STRINGS.buyerDashboard.rfqsTab.emptyTitle)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.aiActivity }));
    expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state)).toHaveTextContent(
      UI_STRINGS.loadingStates.messages.outreachFeed
    );
    expect(screen.queryByText(UI_STRINGS.buyerDashboard.aiTab.emptyFeed)).not.toBeInTheDocument();
  });

  it('reuses warm overview and supplier caches across remounts without flashing loading skeletons and filters inactive tabs lazily', async () => {
    (fetchBuyerDashboardOverview as jest.Mock).mockResolvedValueOnce({
      snapshot: {
        activeRfqs: 5,
        awaitingCount: 2,
        quotedCount: 2,
        readyCount: 1,
        totalSpendLakhs: 12.5,
        responseRatePercent: 50,
        responseRateDeltaPts: 2,
        totalQuotations: 4,
        timeToFirstQuoteHours: 6,
        timeToFirstQuoteFasterHours: 1,
        avgCycleTimeDays: 1.4,
        needsActionCount: 2,
        funnelCreatedTotal: 5,
        funnelStages: [{ id: 'created', label: 'RFQs created', count: 5, barClassName: 'bg-blue-600' }],
        biggestDropLabel: '',
        biggestDropPercent: 0,
        noResponseYetCount: 2,
        actionQueue: [],
        priceSpreadTotalLakhs: 0,
        priceSpreadRfqCount: 0,
        priceSpreadRows: [],
        vendorComparison: {
          yourResponseRatePercent: 50,
          networkResponseRatePercent: 25,
          quotesReceivedOwn: 2,
          quotesReceivedNetwork: 2,
          timesL1Own: 1,
          timesL1Network: 1,
          newVendorsDiscovered: 1,
          networkLowestPercent: 50,
        },
        categories: [],
        agingBuckets: [],
        aiContactedVendors: 2,
        aiSavedHours: 1,
      },
      categoryOptions: ['Valves'],
    });
    (fetchBuyerDashboardVendorSummary as jest.Mock).mockResolvedValueOnce({
      yourVendorsCount: 28,
      yourVendorsActiveCount: 26,
      yourVendorsInactiveCount: 2,
      procucevNetworkVendorsCount: 633801,
      networkCategoryCounts: { valves: 10 },
      snapshotCutoffDate: '2026-12-17',
    });

    mockStore({
      isLoadingRFQs: false,
      rfqs: [
        {
          id: 'r-cat-match',
          rfqNumber: 'RFQ-V1',
          title: 'Gate Valve',
          category: 'Valves',
          status: 'ACTIVE',
          sourcingMode: 'mode_2',
          quotes: [],
        },
        {
          id: 'r-cat-other',
          rfqNumber: 'RFQ-P1',
          title: 'Steel Pipe',
          category: 'Pipes',
          status: 'ACTIVE',
          sourcingMode: 'mode_2',
          quotes: [],
        },
      ],
      ensureRFQs: jest.fn(),
      ensureAIFeed: jest.fn(),
    });

    // Warm the real caches via a direct module call first
    const actualDashboardClient = jest.requireActual('@/lib/buyerDashboardClient') as {
      getCachedBuyerDashboardOverview?: () => unknown;
    };
    expect(typeof actualDashboardClient.getCachedBuyerDashboardOverview).toBe('function');

    const { unmount } = render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );
    await waitFor(() => expect(screen.getByText('12.5 L')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.suppliers }));
    await waitFor(() => expect(screen.getByText('28')).toBeInTheDocument());

    // Switch to RFQs tab with category filter applied, then AI activity tab
    fireEvent.change(screen.getByLabelText(UI_STRINGS.buyerDashboard.categoryFilterAriaLabel), {
      target: { value: 'Valves' },
    });
    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.rfqs }));
    expect(screen.getByText('Gate Valve')).toBeInTheDocument();
    expect(screen.queryByText('Steel Pipe')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.aiActivity }));
    unmount();

    // Pre-populate client caches so second mount takes the synchronous cache-hit paths
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes('buyer-dashboard-overview')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            snapshot: {
              activeRfqs: 5,
              awaitingCount: 2,
              quotedCount: 2,
              readyCount: 1,
              totalSpendLakhs: 12.5,
              responseRatePercent: 50,
              responseRateDeltaPts: 2,
              totalQuotations: 4,
              timeToFirstQuoteHours: 6,
              timeToFirstQuoteFasterHours: 1,
              avgCycleTimeDays: 1.4,
              needsActionCount: 2,
              funnelCreatedTotal: 5,
              funnelStages: [{ id: 'created', label: 'RFQs created', count: 5, barClassName: 'bg-blue-600' }],
              biggestDropLabel: '',
              biggestDropPercent: 0,
              noResponseYetCount: 2,
              actionQueue: [],
              priceSpreadTotalLakhs: 0,
              priceSpreadRfqCount: 0,
              priceSpreadRows: [],
              vendorComparison: {
                yourResponseRatePercent: 50,
                networkResponseRatePercent: 25,
                quotesReceivedOwn: 2,
                quotesReceivedNetwork: 2,
                timesL1Own: 1,
                timesL1Network: 1,
                newVendorsDiscovered: 1,
                networkLowestPercent: 50,
              },
              categories: [],
              agingBuckets: [],
              aiContactedVendors: 2,
              aiSavedHours: 1,
            },
            categoryOptions: ['Valves'],
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          yourVendorsCount: 28,
          procucevNetworkVendorsCount: 633801,
          networkCategoryCounts: { valves: 10 },
          snapshotCutoffDate: '2026-12-17',
        }),
      });
    }) as unknown as typeof fetch;

    const realOverviewMod = jest.requireActual('@/lib/buyerDashboardClient') as {
      fetchBuyerDashboardOverview: () => Promise<unknown>;
    };
    const realRfqMod = jest.requireActual('@/lib/rfqClient') as {
      fetchBuyerDashboardVendorSummary: (opts: { dateRange?: string; category?: string }) => Promise<unknown>;
    };
    await realOverviewMod.fetchBuyerDashboardOverview();
    await realRfqMod.fetchBuyerDashboardVendorSummary({ dateRange: '7d', category: 'All categories' });

    render(
      <CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />
    );
    expect(screen.getByText('12.5 L')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: UI_STRINGS.buyerDashboard.tabs.suppliers }));
    expect(screen.getByText('28')).toBeInTheDocument();
  });
});
