import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import CommandCenter from '@/app/buyer/command-center';
import { useApp } from '@/lib/store';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import {
  buildBuyerDashboardSnapshot,
  buildBuyerSuppliersDashboardMetrics,
  buildMergedAiOutreachFeed,
  formatDashboardDate,
  formatInrAmount,
} from '@/app/buyer/buyerDashboardAnalytics';
import { fetchBuyerDashboardVendorSummary } from '@/lib/rfqClient';
import { fetchBuyerDashboardOverview } from '@/lib/buyerDashboardClient';
import type { AIBotFeedItem, RFQItem } from '@/lib/types';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/buyerDashboardClient', () => ({
  fetchBuyerDashboardOverview: jest.fn().mockResolvedValue(null),
}));

jest.mock('@/lib/rfqClient', () => ({
  fetchBuyerDashboardVendorSummary: jest.fn().mockResolvedValue({
    yourVendorsCount: 11,
    procucevNetworkVendorsCount: 2032,
    networkCategoryCounts: {
      'engineering spares - mechanical': 840,
      'it & hardware': 512,
      'civil works': 380,
      'office & stationery': 195,
      packaging: 60,
      electrical: 45,
    },
    snapshotCutoffDate: '2026-12-13T00:00:00.000Z',
  }),
}));

describe('app/buyer/command-center.tsx & buyerDashboardAnalytics.ts', () => {
  const mockNavigateToWizard = jest.fn();
  const mockNavigateToMatrix = jest.fn();
  const mockNavigateToSubscription = jest.fn();
  const mockNavigateToDirectory = jest.fn();

  const mockSetSelectedRFQForMatrix = jest.fn();
  const mockShowToast = jest.fn();
  const mockSetSelectedRFQForDeepDive = jest.fn();
  const mockSetDeepDiveModalOpen = jest.fn();
  const mockOpenRFQDeepDive = jest.fn();
  const mockEnsureAIFeed = jest.fn();

  const mockRfqs: RFQItem[] = [
    {
      id: 'rfq-1',
      rfqNumber: 'RFQ-2026-001',
      title: 'Centrifugal Slurry Pumps',
      category: 'Engineering: mechanical',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-09-20',
      status: 'AI Recommended',
      sourcingMode: 'mode_1',
      quotesCount: 3,
      budget: 500000,
      source: 'web_portal',
      extractedEntities: [],
      quotes: [],
      chasingActive: true,
      followUpData: {
        rfqNumber: 'RFQ-2026-001',
        autoChasingEnabled: true,
        totalInvited: 4,
        respondedCount: 3,
        callStats: { total: 3, connected: 2, avgDuration: '1m 30s' },
        whatsappStats: { total: 3, delivered: 3, read: 2, replied: 1 },
        smsStats: { total: 3, delivered: 3, clicked: 2 },
        vendors: [],
      },
    },
    {
      id: 'rfq-2',
      rfqNumber: 'RFQ-2026-002',
      title: 'Titanium Valves',
      category: 'Engineering: mechanical',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-09-25',
      status: 'In Evaluation',
      sourcingMode: 'mode_2',
      quotesCount: 1,
      budget: 300000,
      source: 'email_gateway',
      extractedEntities: [],
      quotes: [],
      chasingActive: true,
    },
    {
      id: 'rfq-3',
      rfqNumber: 'RFQ-2026-003',
      title: 'Electrical Transformers',
      category: 'Engineering: electrical',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-09-30',
      status: 'PO Generated',
      sourcingMode: 'mode_3',
      quotesCount: 5,
      budget: 800000,
      source: 'manual_entry',
      extractedEntities: [],
      quotes: [],
      chasingActive: false,
    },
    {
      id: 'rfq-4',
      rfqNumber: 'RFQ-2026-004',
      title: 'Hydraulic Seals',
      category: 'MRO & consumables',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-10-05',
      status: 'Parsing',
      sourcingMode: 'mode_1',
      quotesCount: 0,
      budget: 50000,
      extractedEntities: [],
      quotes: [],
      chasingActive: true,
    },
  ];

  const mockAiFeed: AIBotFeedItem[] = [
    {
      id: 'feed-1',
      title: 'Call Connected with Rajesh',
      message: 'Autonomous voice agent confirmed delivery timeline.',
      timestamp: '10:30 AM',
      timeAgo: '10m ago',
      type: 'call',
      channel: 'call',
      recipient: 'Apex Supplies Ltd.',
      rfqNumber: 'RFQ-2026-001',
      status: 'completed',
    },
    {
      id: 'feed-2',
      title: 'WhatsApp Follow-Up Dispatched',
      message: 'Bid link delivered to vendor.',
      timestamp: '11:00 AM',
      timeAgo: '5m ago',
      type: 'whatsapp',
      channel: 'whatsapp',
      recipient: 'Bharat Valves',
      rfqNumber: 'RFQ-2026-002',
      status: 'delivered',
    },
  ];

  const strings = UI_STRINGS.buyerDashboard;

  const setupStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      rfqs: mockRfqs,
      aiFeed: mockAiFeed,
      currentMode: 'mode_1',
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      showToast: mockShowToast,
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: mockSetSelectedRFQForDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      openRFQDeepDive: mockOpenRFQDeepDive,
      activeBuyerAccount: null,
      buyerVendors: [],
      currentUserSession: null,
      setInitialSetupModalOpen: jest.fn(),
      initialSetupCompleted: true,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ensureAIFeed: mockEnsureAIFeed,
      ...overrides,
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    setupStore();
  });

  it('renders header, sample pill, filters, tabs, KPI strip, analytical rows, and bottom AI strip', async () => {
    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
        onNavigateToSubscription={mockNavigateToSubscription}
        onNavigateToDirectory={mockNavigateToDirectory}
      />
    );

    expect(screen.getByRole('navigation', { name: strings.pageTitle })).toBeInTheDocument();
    expect(screen.queryByText(strings.sampleDataPill)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.liveDataPill)).not.toBeInTheDocument();
    expect(screen.getByText(strings.kpis.activeRfqs)).toBeInTheDocument();
    expect(screen.getByText(strings.kpis.supplierResponseRate)).toBeInTheDocument();
    expect(screen.getByText(strings.kpis.avgQuotesPerRfq)).toBeInTheDocument();
    expect(screen.getByText(strings.kpis.timeToFirstQuote)).toBeInTheDocument();
    expect(screen.getByText(strings.kpis.avgCycleTime)).toBeInTheDocument();
    expect(screen.getByText(strings.kpis.needsMyAction)).toBeInTheDocument();
    expect((screen.getByLabelText(strings.dateRangeAriaLabel) as HTMLSelectElement).value).toBe('7d');
    expect(await screen.findByText('Multiple quotes received')).toBeInTheDocument();
    expect(screen.getByText('STEP IN')).toBeInTheDocument();
    expect(screen.getByText('FOLLOWUP')).toBeInTheDocument();
    expect(screen.queryByText(strings.priceSpread.columns.highest)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.priceSpread.columns.spread)).not.toBeInTheDocument();
    expect(mockEnsureAIFeed).not.toHaveBeenCalled();

    expect(screen.getByText(strings.funnel.title)).toBeInTheDocument();
    expect(screen.getByText(strings.actionQueue.title)).toBeInTheDocument();
    expect(screen.getByText(strings.priceSpread.title)).toBeInTheDocument();
    expect(screen.getByText(strings.vendorComparison.title)).toBeInTheDocument();
    expect(screen.getByText(strings.categories.title)).toBeInTheDocument();
    expect(screen.getByText(strings.aging.title)).toBeInTheDocument();
    expect(screen.getByText(strings.aiStrip.viewAiActivity)).toBeInTheDocument();
  });

  it('navigates to AI RFQ Generator when primary button is clicked', () => {
    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    fireEvent.click(screen.getByText(strings.aiRfqGeneratorBtn.replace(/^\+\s*/, '')));
    expect(mockNavigateToWizard).toHaveBeenCalledTimes(1);
  });

  it('updates analytics when date range and category filters change', async () => {
    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    const dateSelect = screen.getByLabelText(strings.dateRangeAriaLabel);
    fireEvent.change(dateSelect, { target: { value: '7d' } });
    expect(
      await screen.findByText(
        formatString(strings.funnel.metaTemplate, {
          range: 'Last 7 days',
          count: mockRfqs.length,
        })
      )
    ).toBeInTheDocument();

    const categorySelect = screen.getByLabelText(strings.categoryFilterAriaLabel);
    fireEvent.change(categorySelect, { target: { value: 'IT hardware' } });
    expect((categorySelect as HTMLSelectElement).value).toBe('IT hardware');
  });

  it('shows zero live counts when RFQs are empty', async () => {
    setupStore({ rfqs: [], aiFeed: [] });
    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );
    expect(screen.getByText(strings.kpis.activeRfqs)).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText('0 L')).toBeInTheDocument();
    });
    expect(screen.getAllByText('0%').length).toBeGreaterThan(0);
  });

  it('switches across all sub-navigation tabs and supports RFQ search, source filters, and AI channel filters', async () => {
    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
        onNavigateToDirectory={mockNavigateToDirectory}
      />
    );

    // Quote intelligence tab
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.quoteIntelligence }));
    fireEvent.click(screen.getByText(strings.rfqsTab.openMatrix));
    expect(mockNavigateToMatrix).toHaveBeenCalled();

    // Suppliers tab
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.suppliers }));
    await waitFor(() => {
      expect(fetchBuyerDashboardVendorSummary).toHaveBeenCalled();
      expect(screen.getByText('2,032')).toBeInTheDocument();
    });
    expect(screen.getByText(strings.suppliersTab.yourVendorsHeading)).toBeInTheDocument();
    expect(screen.getByText(strings.suppliersTab.procucevNetworkHeading)).toBeInTheDocument();
    expect(screen.getByText('2,032')).toBeInTheDocument();
    expect(screen.queryByText(/Total Buyer Uploaded Vendors/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Total Network Vendors Available/i)).not.toBeInTheDocument();

    // Open and close shared Invited Vendors by RFQ popup
    fireEvent.click(screen.getByText(strings.suppliersTab.yourVendorsInvitedHeading));
    expect(screen.getByRole('dialog', { name: strings.suppliersTab.invitedPopupTitle })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[0]);
    expect(screen.queryByRole('dialog', { name: strings.suppliersTab.invitedPopupTitle })).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.suppliersTab.procucevVendorsInvitedHeading));
    expect(screen.getByRole('dialog', { name: strings.suppliersTab.invitedPopupTitle })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[1]);
    expect(screen.queryByRole('dialog', { name: strings.suppliersTab.invitedPopupTitle })).not.toBeInTheDocument();

    // Toggle category pie charts & open slice popup in BOTH invited & available modes + keyboard branches
    fireEvent.click(screen.getByRole('button', { name: strings.suppliersTab.toggleInvited }));
    expect(screen.getByText(strings.suppliersTab.invitedVendorPieTitle)).toBeInTheDocument();
    const invitedSliceBtn = screen.getAllByRole('button', { name: /Engineering/i })[0];
    if (invitedSliceBtn) {
      fireEvent.click(invitedSliceBtn);
      fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[0]);
    }
    fireEvent.click(screen.getByRole('button', { name: strings.suppliersTab.toggleAvailable }));
    expect(screen.getByText(strings.suppliersTab.availableVendorPieTitle)).toBeInTheDocument();

    const sliceButtons = screen.getAllByRole('button', { name: /Engineering Spares - Mechanical/i });
    fireEvent.click(sliceButtons[0]);
    expect(screen.getByRole('dialog', { name: 'Engineering Spares - Mechanical' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[0]);
    expect(screen.queryByRole('dialog', { name: 'Engineering Spares - Mechanical' })).not.toBeInTheDocument();

    fireEvent.keyDown(sliceButtons[0], { key: 'Enter' });
    expect(screen.getByRole('dialog', { name: 'Engineering Spares - Mechanical' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[1]);

    // Tab key does not open popup
    fireEvent.keyDown(sliceButtons[0], { key: 'Tab' });
    expect(screen.queryByRole('dialog', { name: 'Engineering Spares - Mechanical' })).not.toBeInTheDocument();

    // Re-click Suppliers tab within 30s to hit cache guard
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.overview }));
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.suppliers }));

    const refreshedSliceButtons = screen.getAllByRole('button', { name: /Engineering Spares - Mechanical/i });
    if (refreshedSliceButtons[1]) {
      fireEvent.click(refreshedSliceButtons[1]);
      expect(screen.getByRole('dialog', { name: 'Engineering Spares - Mechanical' })).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[0]);
    }

    // RFQs tab
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.rfqs }));
    expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.rfqsTab.emailUpload));
    expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
    expect(screen.queryByText('RFQ-2026-001')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.rfqsTab.aiRfqCreate));
    expect(screen.getByText('RFQ-2026-001')).toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.rfqsTab.manualRfq));
    expect(screen.getByText('RFQ-2026-003')).toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.rfqsTab.allSources));
    const searchInput = screen.getByPlaceholderText(strings.rfqsTab.searchPlaceholder);
    fireEvent.change(searchInput, { target: { value: 'Titanium' } });
    expect(screen.getByText('RFQ-2026-002')).toBeInTheDocument();
    expect(screen.queryByText('RFQ-2026-001')).not.toBeInTheDocument();

    fireEvent.click(screen.getByText(strings.rfqsTab.openDeepDive));
    expect(mockOpenRFQDeepDive).toHaveBeenCalledWith(mockRfqs[1]);

    const compareButtons = screen.getAllByText(strings.rfqsTab.openMatrix);
    fireEvent.click(compareButtons[0]);
    expect(mockSetSelectedRFQForMatrix).toHaveBeenCalledWith(mockRfqs[1]);

    fireEvent.change(searchInput, { target: { value: 'NONEXISTENT-999' } });
    expect(screen.getByText(strings.rfqsTab.emptyTitle)).toBeInTheDocument();

    // AI activity tab via bottom strip
    fireEvent.click(screen.getByText(strings.aiStrip.viewAiActivity));
    expect(mockEnsureAIFeed).toHaveBeenCalled();
    expect(screen.getByText('Call Connected with Rajesh')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'system' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'sms' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'email' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'whatsapp' }));
    expect(screen.getByText('WhatsApp Follow-Up Dispatched')).toBeInTheDocument();
    expect(screen.queryByText('Call Connected with Rajesh')).not.toBeInTheDocument();
  });

  it('opens action queue targets and deep dive modal when deepDiveModalOpen is true', async () => {
    setupStore({
      deepDiveModalOpen: true,
      selectedRFQForDeepDive: mockRfqs[0],
    });

    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    // Click Needs my action card -> switches to rfqs tab
    fireEvent.click(screen.getByText(strings.kpis.viewActionQueue));
    expect(screen.getByPlaceholderText(strings.rfqsTab.searchPlaceholder)).toBeInTheDocument();

    // Switch back to overview and click an action item once overview settles
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.overview }));
    fireEvent.click(await screen.findByText('COMPARE'));
    expect(screen.getByRole('tab', { name: strings.tabs.quoteIntelligence })).toHaveAttribute(
      'aria-selected',
      'true'
    );
  });

  it('formats INR amounts, dates, follow-up outreach feed, and builds live snapshots accurately', () => {
    expect(formatInrAmount(482000)).toBe('₹4,82,000');
    expect(formatInrAmount(Number.NaN)).toBe('₹0');
    expect(formatDashboardDate(undefined)).toBe('—');
    expect(formatDashboardDate('invalid-date')).toBe('—');
    expect(formatDashboardDate('2026-08-29')).toContain('2026');
    expect(formatDashboardDate('2026-12-10T14:30:00')).toContain('14:30');

    const merged = buildMergedAiOutreachFeed(
      [
        ...mockAiFeed,
        {
          id: 'feed-sms-dup',
          timestamp: '2026-08-30 10:00',
          timeAgo: '1h ago',
          type: 'sms',
          channel: 'sms',
          title: 'SMS Sent',
          message: 'Already recorded',
          recipient: 'Apex Industrial',
          rfqNumber: 'RFQ-2026-001',
          status: 'delivered',
        },
        {
          id: 'feed-type-only',
          timestamp: '2026-08-30 10:00',
          timeAgo: '1h ago',
          type: 'email',
          title: 'Email Sent',
          message: 'Type only fallback',
          status: 'delivered',
        },
      ],
      [
        {
          ...mockRfqs[0],
          title: '',
          buyerAccountId: '',
          followUpData: {
            ...mockRfqs[0].followUpData!,
            vendors: [
              {
                vendorId: 'v-sms',
                vendorName: 'Apex Industrial',
                email: 'apex@example.com',
                sms: { status: 'sent', lastAttempt: '2026-08-30T10:00:00Z' },
                emailSent: true,
                email24h: { is24hReminderSent: true, status: 'sent', lastAttempt: '2026-08-31T10:00:00Z' },
                whatsapp: { status: 'delivered', lastAttempt: '2026-08-30T11:00:00Z' },
                call: { status: 'connected', lastAttempt: '2026-08-30T12:00:00Z' },
              } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number],
              {
                vendorId: '',
                vendorName: '',
                sms: { status: 'delivered', lastAttempt: '' },
                email: { status: 'sent', lastAttempt: '' },
              } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number],
              {
                vendorId: 'v-pending',
                vendorName: 'Pending Vendor',
                sms: { status: 'pending' },
                whatsapp: { status: 'pending' },
                call: { status: 'scheduled' },
              } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number],
            ],
          },
        },
      ]
    );
    expect(merged.some((item) => item.channel === 'sms')).toBe(true);
    expect(merged.some((item) => item.channel === 'email')).toBe(true);

    expect(buildMergedAiOutreachFeed(undefined as unknown as AIBotFeedItem[], undefined as unknown as RFQItem[])).toEqual([]);
    expect(buildMergedAiOutreachFeed([], [{ ...mockRfqs[0], followUpData: { ...mockRfqs[0].followUpData!, vendors: [{ vendorId: 'v-str', vendorName: '', email: 'plain@example.com', sms: { status: 'sent' } } as unknown as NonNullable<RFQItem['followUpData']>['vendors'][number]] } }])).toHaveLength(1);

    const sampleCatSnap = buildBuyerDashboardSnapshot({
      rfqs: mockRfqs,
      aiFeed: mockAiFeed,
      dateRange: '7d',
      selectedCategory: 'IT hardware',
      useLiveData: false,
    });
    expect(sampleCatSnap.priceSpreadRows.every((r) => r.category === 'IT hardware')).toBe(true);

    const now = Date.now();
    const day = 86400000;
    const agingRfqs: RFQItem[] = [
      {
        ...mockRfqs[0],
        id: 'age-0',
        createdAt: new Date(now - day).toISOString(),
        targetDeliveryDate: new Date(now + day).toISOString(),
        quotes: [
          {
            vendorId: 'v1',
            vendorName: 'V1',
            amount: 1000,
            createdAt: new Date(now - 12 * 3600000).toISOString(),
          } as unknown as RFQItem['quotes'][number],
          { vendorId: 'v2', vendorName: 'V2', amount: 2000 } as unknown as RFQItem['quotes'][number],
        ],
      },
      {
        ...mockRfqs[1],
        id: 'age-5',
        status: 'Closed',
        createdAt: new Date(now - 5 * day).toISOString(),
        targetDeliveryDate: new Date(now + 10 * day).toISOString(),
        quotes: [
          {
            vendorId: 'v1',
            vendorName: 'V1',
            subtotal: 1000,
            submittedAt: new Date(now - 4 * day).toISOString(),
          } as unknown as RFQItem['quotes'][number],
          { vendorId: 'v2', vendorName: 'V2', totalPrice: 1200 } as unknown as RFQItem['quotes'][number],
        ],
      },
      {
        ...mockRfqs[2],
        id: 'age-10',
        status: 'PO Generated',
        createdAt: new Date(now - 10 * day).toISOString(),
        updatedAt: new Date(now - 2 * day).toISOString(),
      },
      {
        ...mockRfqs[3],
        id: 'age-20',
        createdAt: new Date(now - 20 * day).toISOString(),
        targetDeliveryDate: '',
      },
      {
        ...mockRfqs[3],
        id: 'age-bad',
        createdAt: '',
        targetDeliveryDate: '',
      },
    ];
    const agingLiveSnap = buildBuyerDashboardSnapshot({
      rfqs: agingRfqs,
      aiFeed: mockAiFeed,
      dateRange: '30d',
      selectedCategory: 'All categories',
      useLiveData: true,
    });
    expect(agingLiveSnap.deadlinesNext48h).toBe(1);
    expect(agingLiveSnap.priceSpreadRows).toHaveLength(2);
    expect(agingLiveSnap.agingBuckets.map((b) => b.count)).toEqual([2, 1, 1, 1]);
    expect(agingLiveSnap.timeToFirstQuoteHours).toBe(18);
    expect(agingLiveSnap.avgCycleTimeDays).toBe(6.5);

    const fallbackRangeSnap = buildBuyerDashboardSnapshot({
      rfqs: [],
      aiFeed: [],
      dateRange: 'unknown' as unknown as '30d',
      selectedCategory: 'All categories',
      useLiveData: false,
    });
    expect(fallbackRangeSnap.activeRfqs).toBeGreaterThan(0);

    const liveSnap = buildBuyerDashboardSnapshot({
      rfqs: mockRfqs,
      aiFeed: mockAiFeed,
      dateRange: '30d',
      selectedCategory: 'All categories',
      useLiveData: true,
    });
    expect(liveSnap.activeRfqs).toBe(4);
    expect(liveSnap.readyCount).toBe(2);
    expect(liveSnap.singleSourceRfqs).toBe(1);

    const filteredLiveSnap = buildBuyerDashboardSnapshot({
      rfqs: [
        {
          ...mockRfqs[1],
          quotes: [
            { vendorId: 'v1', vendorName: 'V1', amount: 1000 } as unknown as RFQItem['quotes'][number],
            { vendorId: 'v2', vendorName: 'V2', amount: 1500 } as unknown as RFQItem['quotes'][number],
          ],
        },
      ],
      aiFeed: [],
      dateRange: 'all',
      selectedCategory: 'Engineering: mechanical',
      useLiveData: true,
    });
    expect(filteredLiveSnap.activeRfqs).toBe(1);
    expect(filteredLiveSnap.priceSpreadRows).toHaveLength(1);
    expect(filteredLiveSnap.priceSpreadRows[0].createdDate).toContain('2026');

    const emptyLiveSnap = buildBuyerDashboardSnapshot({
      rfqs: [{ ...mockRfqs[3], category: '' }],
      aiFeed: [],
      dateRange: '90d',
      selectedCategory: 'IT hardware',
      useLiveData: true,
    });
    expect(emptyLiveSnap.activeRfqs).toBe(0);
  });

  it('handles empty price spread filter, See all action link, empty AI feed, and sealed quotes', async () => {
    setupStore({
      aiFeed: [],
      rfqs: [
        {
          ...mockRfqs[0],
          sourcingMode: 'mode_2',
          status: 'In Evaluation',
          quotes: [{ vendorId: 'v1', vendorName: 'V1', amount: 1000 } as unknown as RFQItem['quotes'][number]],
        },
      ],
    });

    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    expect(await screen.findByText(strings.priceSpread.columns.createdDate)).toBeInTheDocument();

    const categorySelect = screen.getByLabelText(strings.categoryFilterAriaLabel);
    fireEvent.change(categorySelect, { target: { value: 'MRO & consumables' } });
    expect(await screen.findByText(strings.priceSpread.emptyFiltered)).toBeInTheDocument();

    fireEvent.change(categorySelect, { target: { value: 'All categories' } });
    fireEvent.click(await screen.findByText(/See all/i));
    expect(screen.getByRole('tab', { name: strings.tabs.rfqs })).toHaveAttribute(
      'aria-selected',
      'true'
    );

    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.aiActivity }));
    expect(screen.getByText(strings.aiTab.emptyFeed)).toBeInTheDocument();
  });

  it('builds live Suppliers tab metrics with category filtering and pie grouping', () => {
    const sampleRfqs = [
      {
        id: 'rfq-1',
        rfqNumber: 'RFQ-1',
        title: 'Valves',
        category: 'Engineering Spares - Mechanical',
        sourcingMode: 'mode_2',
        status: 'QUOTES_RECEIVED',
        invitedVendors: [
          { vendorId: 'v1', buyerId: 'ba-1', source: 'buyer_vendor' },
          { vendorId: 'v2', source: 'network' },
        ],
        quotes: [
          { id: 'q1', vendorId: 'v1', buyerId: 'ba-1', totalPrice: 1000 },
          { id: 'q2', vendorId: 'v2', totalPrice: 900 },
        ],
      },
      {
        id: 'rfq-2',
        rfqNumber: 'RFQ-2',
        title: 'Cancelled',
        category: 'IT & Hardware',
        sourcingMode: 'mode_1',
        status: 'CANCELLED',
        quotes: [],
      },
    ] as unknown as RFQItem[];

    const metrics = buildBuyerSuppliersDashboardMetrics({
      rfqs: sampleRfqs,
      vendorSummary: {
        yourVendorsCount: 11,
        procucevNetworkVendorsCount: 2032,
        networkCategoryCounts: {
          'engineering spares - mechanical': 840,
          'it & hardware': 512,
          'civil works': 380,
          'office & stationery': 195,
          packaging: 60,
          electrical: 45,
        },
        snapshotCutoffDate: null,
      },
    });

    expect(metrics.activeRfqsCount).toBe(1);
    expect(metrics.yourVendorsInvited).toBe(1);
    expect(metrics.procucevVendorsInvited).toBe(1);
    expect(metrics.yourQuotesReceived).toBe(1);
    expect(metrics.procucevQuotesSourced).toBe(1);
    expect(metrics.availableVendorCategories.some((s) => s.name === 'Others')).toBe(true);

    const filtered = buildBuyerSuppliersDashboardMetrics({
      rfqs: sampleRfqs,
      vendorSummary: null,
      categoryFilter: 'IT & Hardware',
    });
    expect(filtered.activeRfqsCount).toBe(0);
    expect(filtered.rfqCategoryBreakdown).toEqual([]);

    const fallbackMetrics = buildBuyerSuppliersDashboardMetrics({
      rfqs: [
        {
          id: 'rfq-own-fb',
          rfqNumber: 'RFQ-OWN',
          title: 'Own fallback',
          category: 'Pipes',
          sourcingMode: 'mode_1',
          status: 'ACTIVE',
          empanelledVendorsCount: 4,
          quotes: [{ id: 'q-own', vendorId: 'v1', totalPrice: 500 }],
        },
        {
          id: 'rfq-net-fb',
          rfqNumber: 'RFQ-NET',
          title: 'Net fallback',
          category: 'Cables',
          sourcingMode: 'mode_0',
          status: 'ACTIVE',
          vendorIds: ['v2', 'v3'],
          quotes: [],
        },
      ] as unknown as RFQItem[],
      vendorSummary: {
        yourVendorsCount: 2,
        procucevNetworkVendorsCount: 100,
        networkCategoryCounts: { pipes: 60, cables: 40 },
        snapshotCutoffDate: null,
      },
    });
    expect(fallbackMetrics.yourVendorsInvited).toBe(4);
    expect(fallbackMetrics.procucevVendorsInvited).toBe(2);
    expect(fallbackMetrics.yourQuotesReceived).toBe(1);
  });

  it('renders single-slice circle pie and empty-state Suppliers popups cleanly', async () => {
    const singleCategoryRfq = [
      {
        id: 'rfq-single',
        rfqNumber: 'RFQ-SINGLE-1',
        title: 'Single Category Valve',
        category: 'Valves',
        sourcingMode: 'mode_1',
        status: 'ACTIVE',
        quotes: [],
      },
    ] as unknown as RFQItem[];

    (useApp as jest.Mock).mockReturnValue({
      rfqs: singleCategoryRfq,
      aiFeed: [],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: mockSetSelectedRFQForDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      openRFQDeepDive: mockOpenRFQDeepDive,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ensureAIFeed: mockEnsureAIFeed,
    });

    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.suppliers }));
    await waitFor(() => expect(fetchBuyerDashboardVendorSummary).toHaveBeenCalled());

    const singleSlice = screen.getAllByRole('button', { name: /Valves: 1/i })[0];
    fireEvent.keyDown(singleSlice, { key: ' ' });
    expect(screen.getByRole('dialog', { name: 'Valves' })).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: strings.suppliersTab.closePopup })[0]);

    // Also test empty RFQs invited popup
    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      aiFeed: [],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: mockSetSelectedRFQForDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      openRFQDeepDive: mockOpenRFQDeepDive,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ensureAIFeed: mockEnsureAIFeed,
    });

    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );
    const tabs = screen.getAllByRole('tab', { name: strings.tabs.suppliers });
    fireEvent.click(tabs[1]);
    await waitFor(() => expect(fetchBuyerDashboardVendorSummary).toHaveBeenCalled());
    fireEvent.click(screen.getAllByText(strings.suppliersTab.yourVendorsInvitedHeading)[1]);
    expect(screen.getByText(strings.suppliersTab.invitedPopupEmpty)).toBeInTheDocument();
  });

  it('uses DB-backed overview response when available, uses suppliersRfqMetrics on Suppliers tab, and lazy-loads ensureRFQs on RFQs tab', async () => {
    const mockEnsureRFQs = jest.fn();
    const overviewSnap = buildBuyerDashboardSnapshot({
      rfqs: mockRfqs,
      aiFeed: mockAiFeed,
      dateRange: '7d',
      selectedCategory: 'All categories',
      useLiveData: true,
    });
    overviewSnap.activeRfqs = 81;

    (fetchBuyerDashboardOverview as jest.Mock).mockResolvedValueOnce({
      snapshot: overviewSnap,
      categoryOptions: ['Valves', 'Motors'],
    });
    (fetchBuyerDashboardVendorSummary as jest.Mock).mockResolvedValueOnce({
      yourVendorsCount: 71,
      procucevNetworkVendorsCount: 633801,
      networkCategoryCounts: { valves: 200 },
      snapshotCutoffDate: '2026-12-15',
      suppliersRfqMetrics: {
        activeRfqsCount: 81,
        yourQuotesReceived: 12,
        procucevQuotesSourced: 24,
        yourVendorsInvited: 31,
        procucevVendorsInvited: 45,
        rfqInvitedBreakdown: [
          {
            rfqId: 'rfq-81',
            rfqNumber: 'RFQ-81',
            title: 'Valves Bulk Order',
            category: 'Valves',
            yourVendorsInvited: 3,
            procucevVendorsInvited: 4,
          },
        ],
        rfqCategoryCounts: { Valves: 40 },
        invitedCategoryCounts: { Valves: 76 },
      },
    });

    (useApp as jest.Mock).mockReturnValue({
      rfqs: [],
      aiFeed: [],
      setSelectedRFQForMatrix: mockSetSelectedRFQForMatrix,
      selectedRFQForDeepDive: null,
      setSelectedRFQForDeepDive: mockSetSelectedRFQForDeepDive,
      deepDiveModalOpen: false,
      setDeepDiveModalOpen: mockSetDeepDiveModalOpen,
      openRFQDeepDive: mockOpenRFQDeepDive,
      isLoadingRFQs: false,
      isLoadingAIFeed: false,
      ensureRFQs: mockEnsureRFQs,
      ensureAIFeed: mockEnsureAIFeed,
    });

    render(
      <CommandCenter
        onNavigateToWizard={mockNavigateToWizard}
        onNavigateToMatrix={mockNavigateToMatrix}
      />
    );

    await waitFor(() => expect(screen.getByText('81')).toBeInTheDocument());
    expect(screen.getByRole('option', { name: 'Valves' })).toBeInTheDocument();
    expect(mockEnsureRFQs).not.toHaveBeenCalled();

    // Activate Suppliers tab -> lazy loads vendor summary with 71 buyer vendors & DB RFQ counts
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.suppliers }));
    await waitFor(() => expect(screen.getByText('71')).toBeInTheDocument());
    expect(screen.getByText('31')).toBeInTheDocument();
    expect(screen.getByText('45')).toBeInTheDocument();

    // Activate RFQs tab -> lazy loads ensureRFQs, then switch back to Suppliers (cache hit)
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.rfqs }));
    expect(mockEnsureRFQs).toHaveBeenCalledTimes(1);
    const callCountBeforeCacheHit = (fetchBuyerDashboardVendorSummary as jest.Mock).mock.calls.length;
    fireEvent.click(screen.getByRole('tab', { name: strings.tabs.suppliers }));
    expect((fetchBuyerDashboardVendorSummary as jest.Mock).mock.calls.length).toBe(callCountBeforeCacheHit);

    // Fallback metrics also classify assignedVendors and followUpData.vendors cleanly
    const assignedFallbackMetrics = buildBuyerSuppliersDashboardMetrics({
      rfqs: [
        {
          id: 'rfq-assigned',
          rfqNumber: 'RFQ-A1',
          title: 'Assigned Vendors Test',
          category: 'Pipes',
          status: 'ACTIVE',
          sourcingMode: 'mode_2',
          assignedVendors: [
            { id: 'v-own', buyerAccountId: 'ba-1', vendorCategory: 'Client List' },
            { id: 'v-net', vendorCategory: 'Procucev Network' },
          ],
          quotes: [],
        } as unknown as RFQItem,
        {
          id: 'rfq-followup',
          rfqNumber: 'RFQ-F1',
          title: 'FollowUp Vendors Test',
          category: 'Pipes',
          status: 'ACTIVE',
          sourcingMode: 'mode_2',
          followUpData: {
            vendors: [{ id: 'v-fu-own', addedByBuyerCompany: 'Acme', source: 'buyer_uploaded' }],
          },
          quotes: [],
        } as unknown as RFQItem,
      ],
      vendorSummary: null,
    });
    expect(assignedFallbackMetrics.yourVendorsInvited).toBe(2);
    expect(assignedFallbackMetrics.procucevVendorsInvited).toBe(1);

    // Cover optional dbMetrics arrays/fields & full isBuyerOwnedEntry branches (procucev network / isBuyerUploaded / source variants)
    const minimalDbMetrics = buildBuyerSuppliersDashboardMetrics({
      rfqs: [],
      vendorSummary: {
        yourVendorsCount: 5,
        procucevNetworkVendorsCount: 100,
        networkCategoryCounts: { valves: 10, pumps: 5, cables: 4, pipes: 3, bolts: 2, others: 1, empty: 0 },
        snapshotCutoffDate: null,
        suppliersRfqMetrics: {
          activeRfqsCount: 0,
          yourQuotesReceived: 0,
          procucevQuotesSourced: 0,
          yourVendorsInvited: 0,
          procucevVendorsInvited: 0,
          rfqInvitedBreakdown: undefined as unknown as [],
          rfqCategoryCounts: undefined as unknown as Record<string, number>,
          invitedCategoryCounts: undefined as unknown as Record<string, number>,
        },
      },
    });
    expect(minimalDbMetrics.rfqInvitedBreakdown).toEqual([]);
    expect(minimalDbMetrics.availableVendorCategories.length).toBe(6);

    const ownershipBranches = buildBuyerSuppliersDashboardMetrics({
      rfqs: [
        {
          id: 'rfq-own-branches',
          rfqNumber: 'RFQ-OB',
          title: 'Branch Ownership',
          category: 'Pipes',
          status: 'ACTIVE',
          sourcingMode: 'mode_2',
          assignedVendors: [
            { id: 'v-up-true', isBuyerUploaded: true },
            { id: 'v-up-false', isBuyerUploaded: false },
            { id: 'v-net-cat', vendorCategory: 'Procucev - AI Rec' },
            { id: 'v-src-bv', source: 'buyer_vendor' },
            { id: 'v-src-net', source: 'procucev_network' },
          ],
          quotes: [
            { vendorId: 'q-own', isBuyerUploaded: true, totalPrice: 100 },
            { vendorId: 'q-net', isProcucevNetwork: true, totalPrice: 90 },
          ],
        } as unknown as RFQItem,
      ],
      vendorSummary: {
        yourVendorsCount: 0,
        procucevNetworkVendorsCount: 0,
        networkCategoryCounts: { valves: 1, pumps: 1, cables: 1, pipes: 1, bolts: 1, seals: 1, motors: 1 },
        snapshotCutoffDate: null,
      },
    });
    expect(ownershipBranches.yourVendorsInvited).toBe(2);
    expect(ownershipBranches.procucevVendorsInvited).toBe(3);
    expect(ownershipBranches.yourQuotesReceived).toBe(1);
    expect(ownershipBranches.procucevQuotesSourced).toBe(1);
  });

  it('shows exact quote counts on RFQs tab even for Mode 0 RFQs and uses >= 2 for Multiple quotes received', () => {
    const snap = buildBuyerDashboardSnapshot({
      rfqs: [
        {
          id: 'rfq-m0',
          rfqNumber: 'RFQ-M0-1',
          title: 'Mode 0 Two Quotes',
          category: 'Civil Works',
          sourcingMode: 'mode_0',
          status: 'CLOSED',
          quotesCount: 2,
          quotes: [],
          budget: 100000,
          createdAt: '2026-12-10T00:00:00.000Z',
          extractedEntities: [],
        } as unknown as RFQItem,
        {
          id: 'rfq-canc',
          rfqNumber: 'RFQ-CANC',
          title: 'Cancelled RFQ',
          category: 'Civil Works',
          sourcingMode: 'mode_1',
          status: 'CANCELLED',
          quotesCount: 4,
          quotes: [],
          budget: 50000,
          createdAt: '2026-12-10T00:00:00.000Z',
          extractedEntities: [],
        } as unknown as RFQItem,
      ],
      aiFeed: [],
      dateRange: '7d',
      selectedCategory: 'All categories',
      useLiveData: true,
    });
    expect(snap.activeRfqs).toBe(1);
    expect(snap.totalQuotations).toBe(2);
    expect(snap.funnelStages.find((s) => s.id === 'three_plus')?.count).toBe(1);
  });
});
