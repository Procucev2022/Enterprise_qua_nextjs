import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import CommandCenter from '@/app/buyer/command-center';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type { AIBotFeedItem, RFQItem, SourcingMode } from '@/lib/types';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const LOADING = UI_STRINGS.loadingStates;

/**
 * Every count, percentage and total on the dashboard that is unknown while the RFQs load: the four
 * KPI cards (1 + 3 intake rows + 2 + 4), the "shown" count, four source tabs and the feed's "All" tab.
 */
const RFQ_DERIVED_VALUE_COUNT = 16;

/** Minimal but type-complete RFQ, so each test only states what it cares about. */
function buildRFQ(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-load-1',
    rfqNumber: 'RFQ-LOAD-001',
    title: 'Centrifugal Water Pumps',
    category: 'Mechanical',
    createdAt: '2026-08-29',
    targetDeliveryDate: '2026-09-20',
    status: 'In Evaluation',
    sourcingMode: 'mode_1' as SourcingMode,
    quotesCount: 2,
    budget: 500000,
    source: 'web_portal',
    extractedEntities: [],
    quotes: [],
    chasingActive: true,
    ...overrides,
  } as RFQItem;
}

const FEED_EVENT: AIBotFeedItem = {
  id: 'feed-load-1',
  title: 'WhatsApp Quotation Prompt Delivered',
  message: 'Bid link viewed by supplier coordinator.',
  timestamp: '2026-08-29T10:45:00Z',
  timeAgo: '15m ago',
  type: 'whatsapp',
  channel: 'whatsapp',
  recipient: 'Global Valves Ltd',
  rfqNumber: 'RFQ-LOAD-001',
  status: 'completed',
};

describe('CommandCenter loading states', () => {
  const showToast = jest.fn();

  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      aiFeed: [],
      currentMode: 'mode_1',
      setSelectedRFQForMatrix: jest.fn(),
      showToast,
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

  const renderScreen = (overrides: Record<string, unknown> = {}) => {
    mockStore(overrides);
    return render(<CommandCenter onNavigateToWizard={jest.fn()} onNavigateToMatrix={jest.fn()} />);
  };

  const spinners = () => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('while the first RFQ fetch is in flight', () => {
    it('shows a spinner for every RFQ figure instead of zeros, percentages or dashes', () => {
      renderScreen({ isLoadingRFQs: true });

      expect(spinners()).toHaveLength(RFQ_DERIVED_VALUE_COUNT);
      spinners().forEach((spinner) => expect(spinner).toHaveAccessibleName(LOADING.value));
      expect(screen.queryByText('0')).not.toBeInTheDocument();
      expect(screen.queryByText(/\(0%\)/)).not.toBeInTheDocument();
      expect(screen.queryByText('—')).not.toBeInTheDocument();
    });

    it('shows loading panels for the pipeline and the outreach feed instead of their empty states', () => {
      renderScreen({ isLoadingRFQs: true });

      const panels = screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.state);
      expect(panels).toHaveLength(2);
      expect(within(panels[0]).getByText(LOADING.messages.pipeline)).toBeInTheDocument();
      expect(within(panels[1]).getByText(LOADING.messages.outreachFeed)).toBeInTheDocument();
      // Nothing is on screen yet, so there is nothing to mark as syncing.
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
    });

    it('says the RFQs are loading when a KPI card is clicked, instead of opening an empty modal', () => {
      const { container } = renderScreen({ isLoadingRFQs: true });
      const before = container.innerHTML;
      const [activePipeline, emailIntake, , , pendingQuotes, , outreachTotal] = spinners();

      [activePipeline, emailIntake, pendingQuotes, outreachTotal].forEach((spinner) => fireEvent.click(spinner));

      expect(showToast).toHaveBeenCalledTimes(4);
      showToast.mock.calls.forEach((call) => expect(call).toEqual([LOADING.messages.rfqs, LOADING.fetching, 'info']));
      expect(container.innerHTML).toBe(before);
    });
  });

  describe('once RFQs have loaded and there are none', () => {
    it('shows the real zeros and dashes with no spinner', () => {
      renderScreen();

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      // Active pipeline and supplier quotes.
      expect(screen.getAllByText('0')).toHaveLength(2);
      // Email, AI create and manual intake rows.
      expect(screen.getAllByText('0 (0%)')).toHaveLength(3);
      expect(screen.queryByText(LOADING.messages.pipeline)).not.toBeInTheDocument();
      expect(screen.queryByText(LOADING.messages.outreachFeed)).not.toBeInTheDocument();
    });

    it('keeps the "no RFQs" response on the Live Outreach card', () => {
      renderScreen();

      // The outreach total and its three channel badges read as "not reported".
      const notReported = screen.getAllByText('—');
      expect(notReported).toHaveLength(4);
      fireEvent.click(notReported[0]);

      expect(showToast).toHaveBeenCalledTimes(1);
      expect(showToast.mock.calls[0][0]).not.toBe(LOADING.messages.rfqs);
      expect(showToast.mock.calls[0][2]).toBe('info');
    });
  });

  describe('once RFQs have loaded with data', () => {
    const rfqs = [
      buildRFQ({
        followUpData: {
          rfqNumber: 'RFQ-LOAD-001',
          autoChasingEnabled: true,
          totalInvited: 3,
          respondedCount: 1,
          callStats: { total: 1, connected: 1, avgDuration: '1m 10s' },
          whatsappStats: { total: 3, delivered: 3, read: 2, replied: 1 },
          smsStats: { total: 2, delivered: 2, clicked: 1 },
          vendors: [],
        },
      }),
      buildRFQ({ id: 'rfq-load-2', rfqNumber: 'RFQ-LOAD-002', source: 'manual_entry', status: 'Parsing', quotesCount: 0 }),
    ];

    it('shows the values and the pipeline with no spinner', () => {
      renderScreen({ rfqs, aiFeed: [FEED_EVENT] });

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.getByText('RFQ-LOAD-001')).toBeInTheDocument();
      expect(screen.getByText('RFQ-LOAD-002')).toBeInTheDocument();
      // The outreach total adds the reported WhatsApp and SMS messages.
      expect(screen.getByText('5')).toBeInTheDocument();
      expect(screen.getByText(FEED_EVENT.title)).toBeInTheDocument();
    });

    it('keeps the RFQs on screen during a refresh and still opens the KPI modal', () => {
      const { container } = renderScreen({ rfqs, isLoadingRFQs: true });
      const before = container.innerHTML;

      expect(spinners()).toHaveLength(0);
      expect(screen.getByText('RFQ-LOAD-002')).toBeInTheDocument();

      fireEvent.click(screen.getByText('5'));

      expect(showToast).not.toHaveBeenCalled();
      expect(container.innerHTML).not.toBe(before);
    });
  });

  describe('outreach feed', () => {
    const rfqWithoutEvents = buildRFQ();
    const rfqWithInvitedVendor = buildRFQ({ assignedVendors: [{ id: 'v-apex', name: 'Apex Industrial Supplies' }] });

    it('shows the feed loading panel while the AI feed has not loaded and no events exist yet', () => {
      renderScreen({ rfqs: [rfqWithoutEvents], isLoadingAIFeed: true });

      const panel = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
      expect(within(panel).getByText(LOADING.messages.outreachFeed)).toBeInTheDocument();
      // Only the feed's event count is unknown. The RFQ figures have loaded.
      expect(spinners()).toHaveLength(1);
      expect(screen.getByText('RFQ-LOAD-001')).toBeInTheDocument();
    });

    it('keeps events derived from the RFQs visible and marks the feed as syncing', () => {
      renderScreen({ rfqs: [rfqWithInvitedVendor], isLoadingAIFeed: true });

      expect(screen.getByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).toHaveTextContent(LOADING.syncing);
      expect(screen.getByText('Apex Industrial Supplies')).toBeInTheDocument();
      expect(screen.queryByText(LOADING.messages.outreachFeed)).not.toBeInTheDocument();
      expect(spinners()).toHaveLength(0);
    });

    it('shows the empty feed state once the AI feed has loaded with no events', () => {
      renderScreen({ rfqs: [rfqWithoutEvents] });

      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing)).not.toBeInTheDocument();
      expect(spinners()).toHaveLength(0);
    });
  });
});
