import React from 'react';
import { render, screen, fireEvent, within } from '@testing-library/react';
import RFQSummary from '@/app/buyer/rfq-summary';
import { useApp } from '@/lib/store';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { LOADING_INDICATOR_TEST_IDS, SOURCING_MODES, formatCurrency } from '@/lib/constants';
import type { RFQItem, SourcingMode } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const RFQ = UI_STRINGS.rfqSummary;
const LOADING = UI_STRINGS.loadingStates;

/** Four KPI cards, a count and a share per sourcing mode, and the "Showing x of y" line. */
const LOADING_VALUE_COUNT = 4 + SOURCING_MODES.length * 2 + 1;

/** Minimal but type-complete RFQ, so tests only state what they care about. */
function buildRFQ(overrides: Partial<RFQItem> = {}): RFQItem {
  return {
    id: 'rfq-1',
    rfqNumber: 'RFQ-2026-00421',
    title: 'Centrifugal Water Pumps 500 GPM',
    category: 'Engineering Spares - Mechanical',
    sourcingMode: 'mode_1' as SourcingMode,
    status: 'Quotes Pending',
    quotesCount: 0,
    targetDeliveryDate: '2026-09-15',
    budget: 145000,
    createdAt: '2026-09-01 10:00 UTC',
    extractedEntities: [],
    quotes: [],
    chasingActive: true,
    source: 'web_portal',
    ...overrides,
  } as RFQItem;
}

describe('Buyer RFQ Summary loading states', () => {
  const renderScreen = (rfqs: RFQItem[], isLoadingRFQs: boolean) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs,
      showToast: jest.fn(),
      setSelectedRFQForMatrix: jest.fn(),
      openRFQDeepDive: jest.fn(),
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: jest.fn(),
      selectedRFQForDeepDive: null,
      isLoadingRFQs,
    });
    return render(<RFQSummary onViewQuotes={jest.fn()} onCreateRFQ={jest.fn()} onViewDetails={jest.fn()} />);
  };

  const spinners = () => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('while the first RFQ fetch is in flight', () => {
    it('shows spinners for the KPI strip, the mode breakdown and the result count instead of zeros', () => {
      renderScreen([], true);

      expect(spinners()).toHaveLength(LOADING_VALUE_COUNT);
      spinners().forEach((spinner) => expect(spinner).toHaveAccessibleName(LOADING.value));
      expect(screen.queryByText('0')).not.toBeInTheDocument();
      expect(screen.queryByText(/0%/)).not.toBeInTheDocument();
      expect(screen.queryByText(formatCurrency(0))).not.toBeInTheDocument();
      expect(screen.queryByText(formatString(RFQ.resultCount, { shown: 0, total: 0 }))).not.toBeInTheDocument();
    });

    it('marks each mode share bar as indeterminate rather than 0%', () => {
      renderScreen([], true);

      const bars = screen.getAllByRole('progressbar');
      expect(bars).toHaveLength(SOURCING_MODES.length);
      bars.forEach((bar) => {
        expect(bar).not.toHaveAttribute('aria-valuenow');
        expect(bar).toHaveAttribute('aria-busy', 'true');
      });
    });

    it('shows a loading panel in place of the empty portfolio', () => {
      renderScreen([], true);

      const panel = screen.getByTestId(LOADING_INDICATOR_TEST_IDS.state);
      expect(within(panel).getByText(LOADING.messages.rfqs)).toBeInTheDocument();
      expect(screen.queryByText(RFQ.emptyPortfolioTitle)).not.toBeInTheDocument();
      expect(screen.queryByText(RFQ.emptyPortfolioMessage)).not.toBeInTheDocument();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    });
  });

  describe('once RFQs have loaded and there are none', () => {
    it('shows the real zeros and the empty portfolio with no spinner', () => {
      renderScreen([], false);

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.getByText(RFQ.emptyPortfolioTitle)).toBeInTheDocument();
      expect(screen.getByText(formatCurrency(0))).toBeInTheDocument();
      expect(screen.getByText(formatString(RFQ.resultCount, { shown: 0, total: 0 }))).toBeInTheDocument();
      screen.getAllByRole('progressbar').forEach((bar) => {
        expect(bar).toHaveAttribute('aria-valuenow', '0');
        expect(bar).not.toHaveAttribute('aria-busy');
      });
    });
  });

  describe('once RFQs have loaded with data', () => {
    const rfqs = [
      buildRFQ({ id: 'a', rfqNumber: 'RFQ-A', budget: 100, sourcingMode: 'mode_1' as SourcingMode }),
      buildRFQ({ id: 'b', rfqNumber: 'RFQ-B', budget: 400, sourcingMode: 'mode_3' as SourcingMode }),
    ];

    it('shows the figures and the table with no spinner', () => {
      renderScreen(rfqs, false);

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state)).not.toBeInTheDocument();
      expect(screen.getByText(formatCurrency(500))).toBeInTheDocument();
      expect(screen.getByText(formatString(RFQ.resultCount, { shown: 2, total: 2 }))).toBeInTheDocument();
      expect(screen.getByRole('table')).toBeInTheDocument();
      expect(screen.getByText('RFQ-A')).toBeInTheDocument();
    });

    it('keeps the RFQs on screen while they are refreshed', () => {
      renderScreen(rfqs, true);

      expect(spinners()).toHaveLength(0);
      expect(screen.queryByText(LOADING.messages.rfqs)).not.toBeInTheDocument();
      expect(screen.getByText(formatCurrency(500))).toBeInTheDocument();
      expect(screen.getByText('RFQ-B')).toBeInTheDocument();
    });

    it('keeps the table loading row, not the no-match message, when a filter empties the table during a refresh', () => {
      renderScreen(rfqs, true);

      fireEvent.change(screen.getByLabelText(RFQ.searchLabel), { target: { value: 'no-such-rfq' } });

      expect(screen.queryByText(RFQ.noMatchesMessage)).not.toBeInTheDocument();
      expect(screen.queryByText('RFQ-A')).not.toBeInTheDocument();
    });
  });
});
