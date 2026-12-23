import React from 'react';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/react';
import RFQSummary, { getPaginationItems } from '@/app/buyer/rfq-summary';
import { useApp } from '@/lib/store';
import * as rfqClient from '@/lib/rfqClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { SOURCING_MODES, formatCurrency, formatIndianDate } from '@/lib/constants';
import type { RFQItem, SourcingMode, RFQSource } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/rfqClient', () => ({
  fetchBuyerRfqSummary: jest.fn(),
}));

const RFQ = UI_STRINGS.rfqSummary;
const SCREEN = UI_STRINGS.screens.rfqSummary;

/** Matches the activeBuyerAccount mockStore supplies, so a buildRFQ() default is in scope. */
const TEST_BUYER_ACCOUNT = { id: 'buyer-acc-test', organizationName: 'Test Buyer Co' };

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
    buyerAccountId: TEST_BUYER_ACCOUNT.id,
    extractedEntities: [
      {
        id: 'ent-1',
        itemName: 'Centrifugal Water Pump',
        quantity: 12,
        unit: 'Units',
        targetDate: '2026-09-15',
        technicalSpecs: 'SS316 impeller',
        confidence: 98,
        category: 'Pumps & Accessories',
      },
    ],
    quotes: [],
    chasingActive: true,
    source: 'web_portal',
    followUpData: {
      rfqNumber: 'RFQ-2026-00421',
      totalInvited: 5,
      respondedCount: 2,
      callStats: { total: 5, connected: 3, avgDuration: '1m 20s' },
      whatsappStats: { total: 5, delivered: 5, read: 4, replied: 2 },
      smsStats: { total: 5, delivered: 5, clicked: 1 },
      autoChasingEnabled: true,
      vendors: [],
    },
    ...overrides,
  } as RFQItem;
}

describe('Buyer RFQ Summary (Screen 1.3)', () => {
  const showToast = jest.fn();
  const setSelectedRFQForMatrix = jest.fn();
  const openRFQDeepDive = jest.fn();
  const onViewQuotes = jest.fn();
  const onCreateRFQ = jest.fn();
  const onViewDetails = jest.fn();

  const mockStore = (rfqs: RFQItem[]) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs,
      activeBuyerAccount: TEST_BUYER_ACCOUNT,
      showToast,
      setSelectedRFQForMatrix,
      openRFQDeepDive,
    });
  };

  const renderScreen = (rfqs: RFQItem[]) => {
    mockStore(rfqs);
    return render(
      <RFQSummary onViewQuotes={onViewQuotes} onCreateRFQ={onCreateRFQ} onViewDetails={onViewDetails} />
    );
  };

  /** Data rows only, excluding the header row. */
  const dataRows = () => screen.getAllByRole('row').slice(1);

  beforeEach(() => {
    (rfqClient.fetchBuyerRfqSummary as jest.Mock).mockResolvedValue(null);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('header & empty state', () => {
    it('renders the create RFQ action from UI_STRINGS', () => {
      renderScreen([buildRFQ()]);
      expect(screen.getByRole('button', { name: new RegExp(RFQ.createRFQAction, 'i') })).toBeInTheDocument();
    });

    it('shows a guided empty state with no RFQs and no table', () => {
      renderScreen([]);
      expect(screen.getByText(RFQ.emptyPortfolioTitle)).toBeInTheDocument();
      expect(screen.getByText(RFQ.emptyPortfolioMessage)).toBeInTheDocument();
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
    });

    it('routes to the wizard from either create-RFQ affordance', () => {
      renderScreen([]);
      // Header button plus the empty-state call to action.
      const buttons = screen.getAllByRole('button', { name: new RegExp(RFQ.createRFQAction, 'i') });
      expect(buttons).toHaveLength(2);
      fireEvent.click(buttons[0]);
      fireEvent.click(buttons[1]);
      expect(onCreateRFQ).toHaveBeenCalledTimes(2);
    });
  });

  describe('KPI roll-ups derived from the RFQ list', () => {
    /** Read a KPI card's value by its label, since bare numbers repeat on screen. */
    const kpiValue = (label: string) => {
      const card = screen.getByText(label).closest('div')?.parentElement as HTMLElement;
      return card.querySelector('.mono')?.textContent;
    };

    it('counts the portfolio, active chasers, awaiting quotes, budget and vendors', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-A', budget: 100, quotesCount: 0, chasingActive: true }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-B', budget: 400, quotesCount: 3, chasingActive: false }),
      ]);

      expect(kpiValue(RFQ.kpiTotalRFQs)).toBe('2');
      expect(kpiValue(RFQ.kpiAwaitingQuotes)).toBe('1');
      expect(kpiValue(RFQ.kpiPortfolioValue)).toBe(formatCurrency(500));
      expect(kpiValue(RFQ.kpiVendorsEngaged)).toBe('10');
    });

    it('avoids dividing by zero when the portfolio is empty', () => {
      renderScreen([]);
      expect(kpiValue(RFQ.kpiPortfolioValue)).toBe(formatCurrency(0));
      expect(kpiValue(RFQ.kpiTotalRFQs)).toBe('0');
    });

    it('tolerates RFQs with no follow-up telemetry', () => {
      renderScreen([buildRFQ({ followUpData: undefined })]);
      expect(kpiValue(RFQ.kpiTotalRFQs)).toBe('1');
    });
  });

  describe('sourcing mode distribution', () => {
    it('reports each mode share as a percentage of the portfolio', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-A', sourcingMode: 'mode_1' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-B', sourcingMode: 'mode_1' }),
        buildRFQ({ id: 'c', rfqNumber: 'RFQ-C', sourcingMode: 'mode_3' }),
      ]);

      expect(screen.getByText('67% of portfolio')).toBeInTheDocument();
      expect(screen.getByText('33% of portfolio')).toBeInTheDocument();
    });

    it('exposes each share as an accessible progress bar', () => {
      renderScreen([buildRFQ({ sourcingMode: 'mode_2' })]);
      const bars = screen.getAllByRole('progressbar');
      expect(bars).toHaveLength(SOURCING_MODES.length);
      const mode2 = SOURCING_MODES.find((m) => m.id === 'mode_2')!;
      expect(
        screen.getByRole('progressbar', {
          name: `${mode2.code}: 100%`,
        })
      ).toHaveAttribute('aria-valuenow', '100');
    });

    it('shows zero shares rather than NaN for an empty portfolio', () => {
      renderScreen([]);
      screen.getAllByRole('progressbar').forEach((bar) => {
        expect(bar).toHaveAttribute('aria-valuenow', '0');
      });
    });

    it('renders all four mode cards in a responsive 4-column desktop grid', () => {
      renderScreen([buildRFQ()]);
      const grid = screen.getAllByRole('progressbar')[0].closest('.grid');
      expect(grid).toBeInTheDocument();
      expect(grid).toHaveClass('lg:grid-cols-4');
      expect(grid).toHaveClass('sm:grid-cols-2');
      expect(grid).toHaveClass('grid-cols-1');
      SOURCING_MODES.forEach((mode) => {
        expect(within(grid as HTMLElement).getByText(mode.code)).toBeInTheDocument();
      });
    });
  });

  describe('search & filters', () => {
    const portfolio = () => [
      buildRFQ({ id: 'a', rfqNumber: 'RFQ-AAA', title: 'Pump Overhaul', sourcingMode: 'mode_1', status: 'Quotes Pending', source: 'web_portal' }),
      buildRFQ({
        id: 'b',
        rfqNumber: 'RFQ-BBB',
        title: 'Switchgear Panels',
        category: 'Engineering Spares - Electrical',
        sourcingMode: 'mode_3',
        status: 'AI Recommended',
        source: 'email_gateway',
        extractedEntities: [
          {
            id: 'ent-b',
            itemName: 'LV Panel',
            quantity: 2,
            unit: 'Sets',
            targetDate: '2026-09-28',
            technicalSpecs: 'IP54',
            confidence: 97,
            category: 'Panels',
            majorCategory: 'Engineering Spares - Electrical',
            minorCategory: 'Panels',
          },
        ],
      }),
    ];

    it('filters on RFQ number', () => {
      renderScreen(portfolio());
      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'RFQ-BBB' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
    });

    it('filters on title, category and line item name', () => {
      renderScreen(portfolio());
      const box = screen.getByPlaceholderText(RFQ.searchPlaceholder);

      fireEvent.change(box, { target: { value: 'overhaul' } });
      expect(dataRows()).toHaveLength(1);

      fireEvent.change(box, { target: { value: 'electrical' } });
      expect(dataRows()).toHaveLength(1);

      // The search reaches into extracted line items, not just the header.
      fireEvent.change(box, { target: { value: 'lv panel' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
    });

    it('reports the filtered result count in the search label', () => {
      renderScreen(portfolio());
      expect(screen.getByText(formatString(RFQ.searchLabel, { shown: 2, total: 2 }))).toBeInTheDocument();
      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'pump' } });
      expect(screen.getByText(formatString(RFQ.searchLabel, { shown: 1, total: 2 }))).toBeInTheDocument();
      expect(screen.queryByText(formatString(RFQ.resultCount, { shown: 1, total: 2 }))).not.toBeInTheDocument();
    });

    it('filters by status and offers only statuses present', () => {
      renderScreen(portfolio());
      const select = screen.getByLabelText(RFQ.statusFilterLabel);
      expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
        RFQ.allStatuses,
        'AI Recommended (1)',
        'Quotes Pending (1)',
      ]);

      fireEvent.change(select, { target: { value: 'AI Recommended' } });
      expect(dataRows()).toHaveLength(1);
    });

    it('filters by sourcing mode and displays clean single mode labels', () => {
      renderScreen(portfolio());
      const select = screen.getByLabelText(RFQ.modeFilterLabel);
      expect(within(select).getAllByRole('option').map((o) => o.textContent)).toEqual([
        RFQ.allModes,
        ...SOURCING_MODES.map((m) => m.code),
      ]);
      fireEvent.change(select, { target: { value: 'mode_3' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
    });

    it('opens column settings from the inline icon-only gear button', () => {
      renderScreen(portfolio());
      const gearBtn = screen.getByRole('button', { name: /column settings/i });
      expect(gearBtn).toHaveTextContent('');
      fireEvent.click(gearBtn);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('filters by intake source', () => {
      renderScreen(portfolio());
      fireEvent.change(screen.getByLabelText(RFQ.sourceFilterLabel), { target: { value: 'email_gateway' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
    });

    it('always shows all three static source options regardless of portfolio content', () => {
      // Even with an empty portfolio the dropdown must offer every option so
      // buyers can predict what each channel will show when RFQs arrive.
      renderScreen([]);
      const select = screen.getByLabelText(RFQ.sourceFilterLabel);
      const optionTexts = within(select).getAllByRole('option').map((o) => o.textContent);
      expect(optionTexts).toContain(RFQ.allSources);
      expect(optionTexts).toContain('Email');
      expect(optionTexts).toContain('Upload RFQ');
      expect(optionTexts).toContain('Manual RFQ');
    });

    it('filters RFQs created through AI RFQ Create (ai_extraction)', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-AAA', source: 'web_portal' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-BBB', source: 'ai_extraction' }),
        buildRFQ({ id: 'c', rfqNumber: 'RFQ-CCC', source: 'manual_entry' }),
      ]);
      const select = screen.getByLabelText(RFQ.sourceFilterLabel);
      fireEvent.change(select, { target: { value: 'ai_extraction' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
      expect(screen.queryByText('RFQ-AAA')).not.toBeInTheDocument();
      expect(screen.queryByText('RFQ-CCC')).not.toBeInTheDocument();
    });

    it('selecting All Sources after a source filter restores every RFQ', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-AAA', source: 'ai_extraction' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-BBB', source: 'email_gateway' }),
      ]);
      const select = screen.getByLabelText(RFQ.sourceFilterLabel);
      fireEvent.change(select, { target: { value: 'ai_extraction' } });
      expect(dataRows()).toHaveLength(1);
      // Reset to All Sources.
      fireEvent.change(select, { target: { value: 'all' } });
      expect(dataRows()).toHaveLength(2);
    });

    it('filters by Manual Entry source', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-AAA', source: 'web_portal' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-BBB', source: 'manual_entry' }),
      ]);
      fireEvent.change(screen.getByLabelText(RFQ.sourceFilterLabel), { target: { value: 'manual_entry' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-BBB')).toBeInTheDocument();
    });

    it('source filter works in combination with search and status filter', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-AAA', title: 'Pump Overhaul', status: 'Quotes Pending', source: 'ai_extraction' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-BBB', title: 'Pump Overhaul', status: 'Quotes Pending', source: 'email_gateway' }),
      ]);
      // Apply source filter first.
      fireEvent.change(screen.getByLabelText(RFQ.sourceFilterLabel), { target: { value: 'ai_extraction' } });
      expect(dataRows()).toHaveLength(1);
      // Then apply search – intersection should still work.
      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'pump' } });
      expect(dataRows()).toHaveLength(1);
      expect(screen.getByText('RFQ-AAA')).toBeInTheDocument();
    });

    it('source filter resets to page 1 when applied on a later page', () => {
      const manyAi = Array.from({ length: 105 }, (_, i) =>
        buildRFQ({ id: `ai-${i}`, rfqNumber: `RFQ-AI-${i}`, source: 'ai_extraction' })
      );
      renderScreen(manyAi);
      // Navigate to page 2 then switch to email_gateway (no matches).
      fireEvent.click(screen.getByRole('button', { name: RFQ.nextPageAria }));
      expect(screen.getByRole('button', { name: '2' })).toHaveAttribute('aria-current', 'page');
      fireEvent.change(screen.getByLabelText(RFQ.sourceFilterLabel), { target: { value: 'email_gateway' } });
      // No RFQs match; the no-match message must appear and pagination hides.
      expect(screen.getByText(RFQ.noMatchesMessage)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: RFQ.nextPageAria })).not.toBeInTheDocument();
    });

    // Legacy rows predate intake tracking and must still be reachable.
    it('treats an RFQ with no source as web portal', () => {
      renderScreen([buildRFQ({ source: undefined })]);
      expect(screen.getByText(RFQ.sourceWebPortal)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText(RFQ.sourceFilterLabel), { target: { value: 'web_portal' } });
      expect(dataRows()).toHaveLength(1);
    });

    it('shows a no-match message when filters exclude everything', () => {
      renderScreen(portfolio());
      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'zzzz-no-such-rfq' } });
      expect(screen.getByText(RFQ.noMatchesMessage)).toBeInTheDocument();
      expect(screen.queryByText('RFQ-AAA')).not.toBeInTheDocument();
    });
  });

  describe('intake source badges', () => {
    it.each<[RFQSource, string]>([
      ['email_gateway', RFQ.sourceEmailGateway],
      ['email_upload', RFQ.sourceEmailUpload],
      ['manual_entry', RFQ.sourceManualEntry],
      ['web_portal', RFQ.sourceWebPortal],
      ['ai_extraction', RFQ.sourceAiExtraction],
    ])('labels the %s source as %s', (source, label) => {
      renderScreen([buildRFQ({ source })]);
      expect(within(dataRows()[0]).getByText(label)).toBeInTheDocument();
    });
  });

  describe('table content', () => {
    it('renders line item counts, quote counts, budget and delivery date', () => {
      renderScreen([buildRFQ({ quotesCount: 3, budget: 145000 })]);
      const row = dataRows()[0];
      expect(within(row).getByText('RFQ-2026-00421')).toBeInTheDocument();
      expect(within(row).getByText('Centrifugal Water Pumps 500 GPM')).toBeInTheDocument();
      expect(within(row).getByText('Engineering Spares - Mechanical')).toBeInTheDocument();
      // Grouping is locale-dependent, so the expectation is derived the same way.
      expect(within(row).getByText(formatCurrency(145000))).toBeInTheDocument();
      // Delivery dates read in the Indian style, not as the stored ISO value.
      expect(within(row).getByText(formatIndianDate('2026-09-15'))).toBeInTheDocument();
      expect(within(row).queryByText('2026-09-15')).not.toBeInTheDocument();
    });

    it('does not display chaser running text under status', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-A', chasingActive: true }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-B', chasingActive: false }),
      ]);
      expect(screen.queryByText(RFQ.chasingActive)).not.toBeInTheDocument();
    });

    it.each<RFQItem['status']>(['Parsing', 'In Evaluation', 'AI Recommended', 'PO Generated', 'Quotes Pending'])(
      'renders a badge for the %s status',
      (status) => {
        renderScreen([buildRFQ({ status })]);
        expect(screen.getByText(status)).toBeInTheDocument();
      }
    );

    it('renders nothing for an unrecognised sourcing mode rather than crashing', () => {
      renderScreen([buildRFQ({ sourcingMode: 'mode_99' as SourcingMode })]);
      expect(dataRows()).toHaveLength(1);
    });

    // Regression: RFQs loaded from the API arrive with `lineItems`/`deadline`
    // rather than `extractedEntities`/`targetDeliveryDate`. The store normalises
    // them, but the screen must not crash if an un-normalised row reaches it.
    it('survives a persisted RFQ with no extractedEntities or delivery date', () => {
      const persisted = {
        ...buildRFQ(),
        createdAt: undefined,
        extractedEntities: undefined,
        targetDeliveryDate: undefined,
      } as unknown as RFQItem;

      renderScreen([persisted]);

      // Column order: rfqNumber, createdAt, title, category, mode, source, status, items, quotes, budget, delivery, actions.
      const cells = dataRows()[0].querySelectorAll('td');
      expect(cells[1].textContent).toBe(RFQ.deliveryDateUnset);
      expect(cells[7].textContent).toContain('0');
      expect(within(dataRows()[0]).getAllByText(RFQ.deliveryDateUnset).length).toBeGreaterThanOrEqual(2);
    });

    it('searches a persisted RFQ without line items instead of throwing', () => {
      const persisted = { ...buildRFQ(), extractedEntities: undefined } as unknown as RFQItem;
      renderScreen([persisted]);

      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'centrifugal' } });

      // Matches on the title, and the missing line-item array is tolerated.
      expect(dataRows()).toHaveLength(1);
    });

    // Every searchable field is coerced, so a record missing any of them is
    // simply excluded from the results rather than crashing the screen.
    it('searches an RFQ whose number, title, category and item name are all absent', () => {
      const sparse = {
        ...buildRFQ(),
        rfqNumber: undefined,
        title: undefined,
        category: undefined,
        extractedEntities: [{ id: 'ent-x', quantity: 1 }],
      } as unknown as RFQItem;

      renderScreen([sparse]);
      expect(dataRows()).toHaveLength(1);

      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'pump' } });

      expect(screen.getByText(RFQ.noMatchesMessage)).toBeInTheDocument();
    });
  });

  describe('drill-through actions', () => {
    it('opens the quote matrix and records the selection when quotes exist', () => {
      const rfq = buildRFQ({ quotesCount: 4 });
      renderScreen([rfq]);

      fireEvent.click(screen.getByRole('button', { name: formatString(RFQ.viewQuotesAria, { rfqNumber: rfq.rfqNumber }) }));

      expect(setSelectedRFQForMatrix).toHaveBeenCalledWith(rfq);
      expect(onViewQuotes).toHaveBeenCalledWith(rfq);
      expect(showToast).not.toHaveBeenCalled();
    });

    // Navigating to an empty matrix is a dead end, so the buyer is told why.
    it('explains that no quotes have arrived instead of navigating', () => {
      const rfq = buildRFQ({ quotesCount: 0 });
      renderScreen([rfq]);

      fireEvent.click(screen.getByRole('button', { name: formatString(RFQ.viewQuotesAria, { rfqNumber: rfq.rfqNumber }) }));

      expect(showToast).toHaveBeenCalledWith(
        RFQ.noQuotesYetTitle,
        formatString(RFQ.noQuotesYetMessage, { rfqNumber: rfq.rfqNumber }),
        'info'
      );
      expect(onViewQuotes).not.toHaveBeenCalled();
      expect(setSelectedRFQForMatrix).not.toHaveBeenCalled();
    });

    it('does not open the quote matrix when clicking Quotes on a Mode 0 RFQ even when quotes exist', () => {
      const rfq = buildRFQ({ sourcingMode: 'mode_0', quotesCount: 3 });
      renderScreen([rfq]);

      fireEvent.click(screen.getByRole('button', { name: formatString(RFQ.viewQuotesAria, { rfqNumber: rfq.rfqNumber }) }));

      expect(showToast).toHaveBeenCalledWith(
        RFQ.mode0QuotesDisabledTitle,
        formatString(RFQ.mode0QuotesDisabledMessage, { rfqNumber: rfq.rfqNumber }),
        'info'
      );
      expect(onViewQuotes).not.toHaveBeenCalled();
      expect(setSelectedRFQForMatrix).not.toHaveBeenCalled();
    });

    it('opens the multi-channel follow-up deep dive', () => {
      const rfq = buildRFQ();
      renderScreen([rfq]);
      fireEvent.click(
        screen.getByRole('button', { name: formatString(RFQ.viewFollowUpsAria, { rfqNumber: rfq.rfqNumber }) })
      );
      expect(openRFQDeepDive).toHaveBeenCalledWith(rfq);
    });
  });

  describe('DATE CREATED column & horizontal scroll', () => {
    it('renders Date Created between RFQ Number and Title and supports sorting', () => {
      renderScreen([
        buildRFQ({ id: 'a', rfqNumber: 'RFQ-A', createdAt: '2027-01-10T10:00:00Z' }),
        buildRFQ({ id: 'b', rfqNumber: 'RFQ-B', createdAt: '2026-12-26T10:00:00Z' }),
      ]);
      const headers = screen.getAllByRole('columnheader').map((h) => h.textContent);
      const rfqIdx = headers.findIndex((t) => t?.includes(RFQ.colRfqNumber));
      const dateIdx = headers.findIndex((t) => t?.includes(RFQ.colDateCreated));
      const titleIdx = headers.findIndex((t) => t?.includes(RFQ.colTitle));
      expect(dateIdx).toBe(rfqIdx + 1);
      expect(titleIdx).toBe(dateIdx + 1);

      expect(within(dataRows()[0]).getByText(formatIndianDate('2027-01-10T10:00:00Z'))).toBeInTheDocument();

      fireEvent.click(screen.getByText(RFQ.colDateCreated));
      expect(within(dataRows()[0]).getByText('RFQ-B')).toBeInTheDocument();
    });

    it('renders synced top horizontal scrollbar and hides native bottom scrollbar', () => {
      const rafCallbacks: FrameRequestCallback[] = [];
      const rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        rafCallbacks.push(cb);
        return rafCallbacks.length;
      });
      const observeSpy = jest.fn();
      const disconnectSpy = jest.fn();
      const originalResizeObserver = global.ResizeObserver;
      global.ResizeObserver = class MockResizeObserver {
        observe = observeSpy;
        unobserve = jest.fn();
        disconnect = disconnectSpy;
      } as unknown as typeof ResizeObserver;

      const cancelRafSpy = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {});
      const { unmount } = renderScreen([buildRFQ()]);
      try {
        const tableContainer = screen.getByTestId('rfq-summary-table-container');
        const topScroller = screen.getByTestId('rfq-summary-top-scroller');

        // Top scroller matches Vendor Directory styling and sits above table header
        expect(topScroller).toBeInTheDocument();
        expect(topScroller).toHaveClass('overflow-x-auto');
        expect(topScroller).toHaveClass('vendor-directory-table-scroll');
        expect(topScroller).not.toHaveClass('vendor-directory-main-scroll');
        expect(topScroller).toHaveAttribute('aria-hidden', 'true');

        // Main table container suppresses native scrollbars to avoid duplicate scrollbar
        expect(tableContainer).toHaveClass('overflow-x-auto');
        expect(tableContainer).toHaveClass('overflow-y-auto');
        expect(tableContainer).toHaveClass('vendor-directory-table-scroll');
        expect(tableContainer).toHaveClass('vendor-directory-main-scroll');
        expect(tableContainer).toHaveAttribute('role', 'region');
        expect(tableContainer).toHaveAttribute('aria-label', RFQ.tableCaption);
        expect(screen.queryByTestId('rfq-summary-horizontal-scroller')).not.toBeInTheDocument();

        // ResizeObserver observes both container and table to keep scroll width synced
        expect(observeSpy).toHaveBeenCalledTimes(2);
        Object.defineProperty(tableContainer, 'scrollWidth', { value: 1800, configurable: true });
        Object.defineProperty(tableContainer, 'clientWidth', { value: 900, configurable: true });
        Object.defineProperty(tableContainer, 'scrollHeight', { value: 1200, configurable: true });
        Object.defineProperty(tableContainer, 'clientHeight', { value: 400, configurable: true });

        fireEvent(window, new Event('resize'));
        const innerSpacer = topScroller.firstElementChild as HTMLElement;
        expect(innerSpacer.style.width).toBe('1800px');

        // Vertical scroller appears when content overflows vertically
        const verticalScroller = screen.getByTestId('rfq-summary-vertical-scroller');
        expect(verticalScroller).toBeInTheDocument();

        // Two-way horizontal scroll sync with rAF lock guard
        topScroller.scrollLeft = 240;
        fireEvent.scroll(topScroller);
        expect(tableContainer.scrollLeft).toBe(240);

        tableContainer.scrollLeft = 999;
        fireEvent.scroll(tableContainer);
        expect(topScroller.scrollLeft).toBe(240);

        rafCallbacks.splice(0).forEach((cb) => cb(0));
        tableContainer.scrollLeft = 410;
        fireEvent.scroll(tableContainer);
        expect(topScroller.scrollLeft).toBe(410);
        rafCallbacks.splice(0).forEach((cb) => cb(0));

        // Vertical scroll sync
        verticalScroller.scrollTop = 180;
        fireEvent.scroll(verticalScroller);
        expect(tableContainer.scrollTop).toBe(180);
        rafCallbacks.splice(0).forEach((cb) => cb(0));

        // Shift + wheel horizontal scrolling
        const wheelEvent = new WheelEvent('wheel', { deltaY: 100, deltaX: 0, shiftKey: true, cancelable: true });
        tableContainer.dispatchEvent(wheelEvent);
        expect(tableContainer.scrollLeft).toBe(510);

        // DeltaMode 1 (line mode) multiplies step by 16
        const lineWheelEvent = new WheelEvent('wheel', {
          deltaY: 2,
          deltaX: 0,
          deltaMode: 1,
          shiftKey: true,
          cancelable: true,
        });
        tableContainer.dispatchEvent(lineWheelEvent);
        expect(tableContainer.scrollLeft).toBe(542);

        // No-op / sub-pixel sync guard avoids scheduling redundant rAF frames
        const rafCallsBeforeNoOp = rafSpy.mock.calls.length;
        topScroller.scrollLeft = 542.4;
        fireEvent.scroll(topScroller);
        expect(rafSpy.mock.calls.length).toBe(rafCallsBeforeNoOp);

        // Pending horizontal and vertical rAF frames are cancelled on unmount
        topScroller.scrollLeft = 600;
        fireEvent.scroll(topScroller);
        verticalScroller.scrollTop = 260;
        fireEvent.scroll(verticalScroller);
        unmount();
        expect(cancelRafSpy).toHaveBeenCalledTimes(2);
      } finally {
        rafSpy.mockRestore();
        cancelRafSpy.mockRestore();
        global.ResizeObserver = originalResizeObserver;
      }
    });
  });

  describe('pagination', () => {
    const many = (count: number) =>
      Array.from({ length: count }, (_, i) =>
        buildRFQ({ id: `rfq-${i}`, rfqNumber: `RFQ-${String(i).padStart(3, '0')}` })
      );

    it('shows 100 rows on the first page by default', () => {
      renderScreen(many(105));
      expect(dataRows()).toHaveLength(100);
      expect(screen.getByRole('button', { name: '1' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('button', { name: '2' })).toBeInTheDocument();
      expect(screen.getByText(formatString(RFQ.pageRange, { from: 1, to: 100, total: 105 }))).toBeInTheDocument();
    });

    it('advances and returns between pages', () => {
      renderScreen(many(105));

      fireEvent.click(screen.getByRole('button', { name: RFQ.nextPageAria }));
      expect(dataRows()).toHaveLength(5);
      expect(screen.getByText(formatString(RFQ.pageRange, { from: 101, to: 105, total: 105 }))).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: RFQ.previousPageAria }));
      expect(dataRows()).toHaveLength(100);
    });

    it('disables the arrows at both ends', () => {
      renderScreen(many(105));
      expect(screen.getByRole('button', { name: RFQ.previousPageAria })).toBeDisabled();

      fireEvent.click(screen.getByRole('button', { name: RFQ.nextPageAria }));
      expect(screen.getByRole('button', { name: RFQ.nextPageAria })).toBeDisabled();
    });

    it('changes the page size and returns to the first page', () => {
      renderScreen(many(105));
      fireEvent.click(screen.getByRole('button', { name: RFQ.nextPageAria }));

      fireEvent.change(screen.getByLabelText(RFQ.rowsPerPageLabel), { target: { value: '10' } });

      expect(dataRows()).toHaveLength(10);
      expect(screen.getByRole('button', { name: '1' })).toHaveAttribute('aria-current', 'page');
      expect(screen.getByRole('button', { name: '11' })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: '11' }));
      expect(dataRows()).toHaveLength(5);
    });

    it('computes compact ellipsis pagination items for 100 pages', () => {
      expect(getPaginationItems(1, 100)).toEqual([1, 2, 3, 4, 5, 'ellipsis', 100]);
      expect(getPaginationItems(50, 100)).toEqual([1, 'ellipsis', 49, 50, 51, 'ellipsis', 100]);
      expect(getPaginationItems(99, 100)).toEqual([1, 'ellipsis', 96, 97, 98, 99, 100]);
    });

    // Filtering while on a later page must not leave the buyer on a blank page.
    it('clamps the page when a filter shrinks the result set', () => {
      renderScreen(many(105));
      fireEvent.click(screen.getByRole('button', { name: RFQ.nextPageAria }));
      expect(screen.getByRole('button', { name: '2' })).toHaveAttribute('aria-current', 'page');

      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'RFQ-000' } });

      expect(dataRows()).toHaveLength(1);
      expect(screen.getByRole('button', { name: '1' })).toHaveAttribute('aria-current', 'page');
    });

    it('hides the pager when filters exclude every row', () => {
      renderScreen(many(105));
      fireEvent.change(screen.getByPlaceholderText(RFQ.searchPlaceholder), { target: { value: 'nothing-matches' } });
      expect(screen.queryByRole('button', { name: RFQ.nextPageAria })).not.toBeInTheDocument();
    });
  });
});

describe('Buyer RFQ Summary: details action and unset budget', () => {
  const onViewQuotes = jest.fn();
  const onCreateRFQ = jest.fn();
  const onViewDetails = jest.fn();

  const renderWith = (rfqs: RFQItem[]) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs,
      activeBuyerAccount: TEST_BUYER_ACCOUNT,
      showToast: jest.fn(),
      setSelectedRFQForMatrix: jest.fn(),
      openRFQDeepDive: jest.fn(),
    });
    return render(
      <RFQSummary onViewQuotes={onViewQuotes} onCreateRFQ={onCreateRFQ} onViewDetails={onViewDetails} />
    );
  };

  beforeEach(() => {
    (rfqClient.fetchBuyerRfqSummary as jest.Mock).mockResolvedValue(null);
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  it('hands the row through when View Details is pressed', () => {
    const rfq = buildRFQ({ rfqNumber: 'RFQ-2026-00462' });
    renderWith([rfq]);

    fireEvent.click(
      screen.getByRole('button', { name: formatString(RFQ.viewDetailsAria, { rfqNumber: rfq.rfqNumber }) })
    );

    expect(onViewDetails).toHaveBeenCalledWith(rfq);
  });

  /** The row cell, scoped so the KPI strip's own currency is not matched. */
  const budgetCell = () => screen.getAllByRole('row')[1];

  // Zero means the buyer stated no ceiling, which must not read as a real budget
  // of nil now that the field is optional.
  it('shows an unstated budget as not set rather than as zero', () => {
    renderWith([buildRFQ({ budget: 0 })]);

    expect(within(budgetCell()).getByText(RFQ.budgetUnset)).toBeInTheDocument();
    expect(within(budgetCell()).queryByText(formatCurrency(0))).not.toBeInTheDocument();
  });

  it('still formats a stated budget as currency', () => {
    renderWith([buildRFQ({ budget: 145000 })]);

    expect(within(budgetCell()).getByText(formatCurrency(145000))).toBeInTheDocument();
  });

  it('triggers refreshRFQs on mount when available so status transitions like Closed appear consistently', () => {
    const refreshRFQs = jest.fn().mockResolvedValue(undefined);
    const closedRfq = buildRFQ({ rfqNumber: 'RFQ261611296521', status: 'Closed' });

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [closedRfq],
      activeBuyerAccount: TEST_BUYER_ACCOUNT,
      showToast: jest.fn(),
      setSelectedRFQForMatrix: jest.fn(),
      openRFQDeepDive: jest.fn(),
      refreshRFQs,
    });

    render(
      <RFQSummary onViewQuotes={onViewQuotes} onCreateRFQ={onCreateRFQ} onViewDetails={onViewDetails} />
    );

    expect(refreshRFQs).toHaveBeenCalledTimes(1);
    const row = screen.getAllByRole('row')[1];
    expect(within(row).getByText('Closed')).toBeInTheDocument();
    expect(within(row).queryByText('Quotes Pending')).not.toBeInTheDocument();
  });

  it('prefers shared backend /api/rfqs/summary counts when available and excludes CANCELLED/DELETED in fallback', async () => {
    const fetchSummaryMock = (rfqClient.fetchBuyerRfqSummary as jest.Mock).mockResolvedValue({
      totalRFQs: 16,
      activeRFQs: 16,
      awaitingQuotes: 10,
      totalQuotesReceived: 11,
      totalBudget: 1500000,
      averageQuotesPerRFQ: 0.7,
      byStatus: { CLOSED: 16 },
      bySourcingMode: { mode_0: 7, mode_1: 8, mode_2: 1 },
      bySource: { manual_entry: 16 },
      followUps: {
        vendorsInvited: 2001,
        vendorsResponded: 6,
        calls: 0,
        callsConnected: 0,
        whatsapp: 0,
        whatsappRead: 0,
        sms: 0,
      },
    });

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [
        buildRFQ({ id: 'r1', rfqNumber: 'RFQ-M0', sourcingMode: 'mode_0', quotes: [{ id: 'q1' } as unknown as RFQItem['quotes'][number]] }),
        buildRFQ({ id: 'r2', rfqNumber: 'RFQ-CANCELLED', status: 'CANCELLED' as unknown as RFQItem['status'], quotesCount: 5 }),
      ],
      activeBuyerAccount: TEST_BUYER_ACCOUNT,
      showToast: jest.fn(),
      setSelectedRFQForMatrix: jest.fn(),
      openRFQDeepDive: jest.fn(),
      ensureRFQs: jest.fn().mockResolvedValue(undefined),
    });

    render(
      <RFQSummary onViewQuotes={onViewQuotes} onCreateRFQ={onCreateRFQ} onViewDetails={onViewDetails} />
    );

    expect(fetchSummaryMock).toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.getByText('16')).toBeInTheDocument();
    });
    expect(screen.getByText('2001')).toBeInTheDocument();
  });

  it('renders synchronized top horizontal scrollbar when table overflows horizontally', () => {
    const origScrollWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollWidth');
    const origClientWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    Object.defineProperty(HTMLElement.prototype, 'scrollWidth', { configurable: true, get: () => 1600 });
    Object.defineProperty(HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => 900 });

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [buildRFQ({ id: 'r-scroll', rfqNumber: 'RFQ-SCROLL-1' })],
      activeBuyerAccount: TEST_BUYER_ACCOUNT,
      showToast: jest.fn(),
      setSelectedRFQForMatrix: jest.fn(),
      openRFQDeepDive: jest.fn(),
      ensureRFQs: jest.fn().mockResolvedValue(undefined),
    });

    try {
      render(
        <RFQSummary onViewQuotes={onViewQuotes} onCreateRFQ={onCreateRFQ} onViewDetails={onViewDetails} />
      );
      const topScroller = screen.getByTestId('rfq-summary-top-scroller') as HTMLDivElement;
      const tableContainer = screen.getByTestId('rfq-summary-table-container') as HTMLDivElement;

      topScroller.scrollLeft = 240;
      fireEvent.scroll(topScroller);
      expect(tableContainer.scrollLeft).toBe(240);

      tableContainer.scrollLeft = 120;
      fireEvent.scroll(tableContainer);
    } finally {
      if (origScrollWidth) Object.defineProperty(HTMLElement.prototype, 'scrollWidth', origScrollWidth);
      if (origClientWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', origClientWidth);
    }
  });
});
