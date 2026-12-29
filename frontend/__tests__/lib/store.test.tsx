import React from 'react';
import { render, screen, act, waitFor, fireEvent } from '@testing-library/react';
import { AppProvider, useApp } from '@/lib/store';
import { RFQItem, VendorEntry, BuyerAccount, VendorEvaluationRecord, ExtractedEntity, type UserSession } from '@/lib/types';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { STORE_MESSAGES } from '@/lib/constants';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';

// Mock global fetch for API calls triggered by store
const mockFetch = jest.fn();
global.fetch = mockFetch;
const originalLoggerRemoteSyncEnabled = logger.isRemoteSyncEnabled;

afterAll(() => {
  logger.isRemoteSyncEnabled = originalLoggerRemoteSyncEnabled;
  logger.clearLogs();
});

// RFQs are served from the authenticated GET /api/rfqs, which returns a bare
// array, while /api/bootstrap returns the reference-data object. The mock has to
// distinguish them or the store reads the wrong shape and reports no RFQs.
const STORE_RFQ_FIXTURES = [
  {
    id: 'rfq-1',
    title: 'Centrifugal Slurry Pumps',
    category: 'Mechanical',
    createdAt: '2026-08-29',
    targetDeliveryDate: '2026-09-20',
    status: 'Quotes Pending',
    sourcingMode: 'mode_1',
    quotesCount: 2,
    budget: 500000,
    extractedEntities: [
      {
        id: 'ent-1',
        itemName: 'Centrifugal Pump 50HP',
        quantity: 4,
        unit: 'units',
        targetDate: '2026-09-20',
        technicalSpecs: '50HP 1450RPM',
        confidence: 95,
        category: 'Centrifugal Pumps',
      },
    ],
    quotes: [
      {
        id: 'q-1',
        vendorId: 'v-001',
        vendorName: 'Apex Industrial Dynamics Pvt Ltd',
        unitPrice: 37500,
        totalPrice: 150000,
        leadTimeDays: 14,
        complianceScore: 96,
        status: 'Under Review',
        submittedAt: '2026-08-29',
        deviationNotes: 'Exact spec match',
      },
    ],
    chasingActive: true,
    followUpData: {
      totalTargetVendors: 3,
      respondedVendors: 1,
      pendingVendors: 2,
      nextScheduledChaser: 'Today 04:00 PM',
      channelStats: { whatsappDelivered: 3, whatsappRead: 2, callsConnected: 2, smsSent: 3 },
      callStats: { connected: 2, total: 3, avgDuration: '1m 30s' },
      whatsappStats: { read: 2, total: 3, responseRate: '66%' },
      smsStats: { delivered: 3, total: 3 },
      emailStats: { opened: 2, total: 3 },
      vendors: [
        {
          vendorId: 'v-001',
          vendorName: 'Apex Supplies Ltd.',
          phone: '+91 98201 44820',
          contactPerson: 'Rajesh Nair',
          call: { status: 'completed', lastAttempt: '2h ago' },
          whatsapp: { status: 'read', lastAttempt: '1h ago' },
          sms: { status: 'delivered', lastAttempt: '3h ago' },
          email24h: { is24hReminderSent: true },
          overallStatus: 'Pending',
          lastInteraction: '1h ago',
          attemptsCount: 3,
          bidStatus: 'Pending',
        },
        {
          vendorId: 'v-002',
          vendorName: 'Global Valve Systems Ltd',
          phone: '+91 98201 44777',
          contactPerson: 'Karan Mehra',
          call: { status: 'pending', lastAttempt: 'never' },
          whatsapp: { status: 'pending', lastAttempt: 'never' },
          sms: { status: 'pending', lastAttempt: 'never' },
          email24h: { is24hReminderSent: false },
          overallStatus: 'Pending',
          lastInteraction: 'never',
          attemptsCount: 0,
          bidStatus: 'Pending',
        },
      ],
    },
  },
];

describe('lib/store.tsx - AppProvider and useApp', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    logger.isRemoteSyncEnabled = false;
    logger.clearLogs();
    // RFQs come from GET /api/rfqs as a bare array; /api/bootstrap returns the
    // reference-data object. Distinguished here or the store reads the wrong shape.
    const bootstrapPayload = {
      success: true,
      data: {
        buyerAccounts: [
          {
            id: 'buyer-acc-1',
            organizationName: 'Larsen & Toubro Limited',
            industry: 'Engineering & Construction',
            corporateEmail: 'buyer@procucev.com',
            contactPerson: 'Vikram Malhotra',
            phone: '+91 98201 44820',
            sourcingMode: 'mode_1',
            subscriptionPlan: 'version_1',
            remainingFreeRFQs: 5,
            totalRFQsCreated: 2,
            totalSpend: '$450,000',
            accountSource: 'direct_enterprise_signup',
            syncTimestamp: '2026-08-29 10:00 UTC',
            createdDate: '2026-08-29',
          },
          {
            id: 'buyer-acc-2',
            organizationName: 'Siemens Energy Ltd',
            industry: 'Power',
            corporateEmail: 'siemens@procucev.com',
            contactPerson: 'Ravi Verma',
            phone: '+91 98201 55667',
            sourcingMode: 'mode_2',
            subscriptionPlan: 'version_2',
            remainingFreeRFQs: 10,
            accountSource: 'direct_enterprise_signup',
          },
        ],
        vendors: [
          {
            id: 'v-001',
            name: 'Apex Industrial Dynamics Pvt Ltd',
            contactPerson: 'Rajesh Nair',
            email: 'rajesh@apexindustrial.in',
            phone: '+91 98201 44820',
            majorCategory: 'Engineering Spares - Mechanical',
            minorCategories: ['Centrifugal Pumps', 'Slurry Pumps'],
            clientMappedCategories: ['Centrifugal Pumps'],
            vendorSelectedCategories: ['Centrifugal Pumps'],
            location: 'Pune, Maharashtra',
            rating: 4.8,
            source: 'buyer_manual',
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            score: 94,
            evaluated: true,
            hasRecord: true,
          },
          {
            id: 'v-002',
            name: 'Global Valve Systems Ltd',
            contactPerson: 'Karan Mehra',
            email: 'karan@globalvalves.in',
            phone: '+91 98201 44777',
            majorCategory: 'Engineering Spares - Mechanical',
            minorCategories: ['Slurry Valves'],
            clientMappedCategories: ['Slurry Valves'],
            vendorSelectedCategories: [],
            location: 'Delhi',
            rating: 4.3,
            source: 'platform_database',
            status: 'REGISTERED / NOT EVALUATED',
            score: 76,
            evaluated: false,
            hasRecord: false,
          },
          {
            id: 'v-003',
            name: 'Mumbai Tech Dynamics',
            contactPerson: 'Sanjay Deshmukh',
            email: 'sanjay@mumbaitech.in',
            phone: '+91 98201 44666',
            majorCategory: 'Electrical',
            minorCategories: ['Switchgears'],
            location: 'Mumbai',
            rating: 0,
            source: 'buyer_manual',
            status: 'REGISTERED / NOT EVALUATED',
            evaluated: false,
          },
          {
            id: 'v-004',
            name: 'MH Spares Ltd',
            contactPerson: 'Nitin Patel',
            email: 'nitin@mhspares.in',
            phone: '+91 98201 44555',
            majorCategory: 'Engineering Spares - Mechanical',
            minorCategories: ['Custom Spares'],
            location: 'MH Hub',
            rating: 4.2,
            source: 'buyer_excel',
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            evaluated: true,
          },
        ],
        evaluations: [
          {
            id: 'eval-1',
            vendorId: 'v-001',
            vendorName: 'Apex Industrial Dynamics Pvt Ltd',
            contactPerson: 'Rajesh Nair',
            email: 'rajesh@apexindustrial.in',
            phone: '+91 98201 44820',
            category: 'Engineering Spares - Mechanical',
            submissionDate: '2026-08-29',
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            overallScore: 92.4,
            systemAction: 'Auto-Promoted to Preferred Tier',
            moduleScores: {
              commercial: { score: 92, weightedScore: 23.0, maxScore: 25, weight: 25, remarks: 'Fair price' },
              technical: { score: 90, weightedScore: 13.5, maxScore: 15, weight: 15, remarks: 'High tech' },
              quality: { score: 94, weightedScore: 18.8, maxScore: 20, weight: 20, remarks: 'High quality' },
              delivery: { score: 93, weightedScore: 18.6, maxScore: 20, weight: 20, remarks: 'Fast delivery' },
              financial: { score: 80, weightedScore: 8.0, maxScore: 10, weight: 10, remarks: 'Solid finances' },
              governance: { score: 94, weightedScore: 9.4, maxScore: 10, weight: 10, remarks: 'Compliant' },
            },
            documents: [
              { id: 'doc-1', name: 'ISO 9001.pdf', type: 'Quality', uploadDate: '2026-08-29', verified: true, status: 'Verified' },
            ],
          },
          {
            id: 'eval-2',
            vendorId: 'v-002',
            vendorName: 'Global Valve Systems Ltd',
            contactPerson: 'Karan Mehra',
            email: 'karan@globalvalves.in',
            phone: '+91 98201 44777',
            category: 'Engineering Spares - Mechanical',
            submissionDate: '2026-08-29',
            status: 'CONDITIONAL / UNDER REVIEW',
            overallScore: 76.0,
            systemAction: 'Pending Review',
            moduleScores: {
              commercial: { score: 75, weightedScore: 18.75, maxScore: 25, weight: 25, remarks: 'Standard price' },
              technical: { score: 80, weightedScore: 12.0, maxScore: 15, weight: 15, remarks: 'Acceptable tech' },
              quality: { score: 75, weightedScore: 15.0, maxScore: 20, weight: 20, remarks: 'Standard quality' },
              delivery: { score: 75, weightedScore: 15.0, maxScore: 20, weight: 20, remarks: 'Standard delivery' },
              financial: { score: 70, weightedScore: 7.0, maxScore: 10, weight: 10, remarks: 'Stable' },
              governance: { score: 80, weightedScore: 8.0, maxScore: 10, weight: 10, remarks: 'Compliant' },
            },
            documents: [],
          },
        ],
        auditLogs: [
          {
            id: 'log-1',
            timestamp: '2026-08-29 10:00:00',
            action: 'Initial system bootstrap',
            user: 'System Bot',
            hash: 'abc123sha256',
          },
        ],
        aiFeed: [
          {
            id: 'feed-1',
            timestamp: '10:00 AM',
            title: 'Bootstrap Completed',
            message: 'System loaded successfully',
            type: 'system',
          },
        ],
        systemConfig: {
          ollamaModel: 'Llama 3 (8B Instruct)',
          ollamaActive: true,
          ocrExtractionThreshold: 85,
          whatsappAutoChaser: true,
          voiceCallAutoChaser: true,
          smsAutoChaser: true,
          escalationIntervalHours: 24,
        },
      },
    };
    // Method-aware: GET /api/rfqs lists (an array), POST /api/rfqs creates (one
    // record). The server allocates the RFQ number, so the created record carries
    // one the caller did not supply — which is exactly what the store must adopt.
    let allocated = 0;
    let allocatedVendors = 0;
    let allocatedBuyerAccounts = 0;
    // The account the server reports as active. Activation changes it, and GET /api/buyer-accounts/active reads it.
    let serverActiveAccountId = 'buyer-acc-1';
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      const isRfqEndpoint = typeof url === 'string' && /\/api\/rfqs(\?|$)/.test(url);
      const isVendorsEndpoint = typeof url === 'string' && /\/api\/vendors(\?|$)/.test(url);
      const isBuyerAccountEndpoint = typeof url === 'string' && /^\/api\/buyer-accounts\/[^/?]+$/.test(url);
      if (isBuyerAccountEndpoint && init?.method === 'DELETE') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { activeAccount: null } }),
        });
      }
      if (isVendorsEndpoint && init?.method === 'POST') {
        allocatedVendors += 1;
        const sent = JSON.parse(init.body || '{}');
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({ success: true, data: { ...sent, id: `v-added-${allocatedVendors}` } }),
        });
      }
      if (isRfqEndpoint && init?.method === 'POST') {
        allocated += 1;
        const sent = JSON.parse(init.body || '{}');
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: {
              ...sent,
              id: `${allocated}`,
              rfqId: `RFQ26040900000${allocated}`,
              rfqNumber: `RFQ26040900000${allocated}`,
              createdAt: '2026-09-04T10:00:00.000Z',
              quotes: [],
              quotesCount: 0,
              chasingActive: false,
              aiSummary: null,
            },
          }),
        });
      }
      if (url === '/api/buyer-accounts' && init?.method === 'POST') {
        allocatedBuyerAccounts += 1;
        const sent = JSON.parse(init.body || '{}');
        return Promise.resolve({
          ok: true,
          status: 201,
          json: async () => ({
            success: true,
            data: { ...sent, id: `buyer-acc-new-${allocatedBuyerAccounts}`, createdDate: '2026-09-04', syncTimestamp: '2026-09-04 10:00 UTC' },
          }),
        });
      }
      const activateMatch = typeof url === 'string' ? url.match(/^\/api\/buyer-accounts\/([^/?]+)\/activate$/) : null;
      if (activateMatch && init?.method === 'POST') {
        serverActiveAccountId = activateMatch[1];
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: { activeAccountId: serverActiveAccountId } }) });
      }
      if (url === '/api/buyer-accounts/active') {
        const known = bootstrapPayload.data.buyerAccounts.find((account) => account.id === serverActiveAccountId);
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: known ?? null }) });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => (isRfqEndpoint ? { success: true, data: STORE_RFQ_FIXTURES } : bootstrapPayload),
      });
    });
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('throws error when useApp is called outside of AppProvider', () => {
    const spy = jest.spyOn(console, 'error').mockImplementation(() => { });
    const TestComponent = () => {
      useApp();
      return <div>Test</div>;
    };
    expect(() => render(<TestComponent />)).toThrow('useApp must be used within an AppProvider');
    spy.mockRestore();
  });

  it('hydrates initial state from /api/bootstrap and exposes store contexts', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return (
        <div>
          <span data-testid="role">{contextValue.currentRole}</span>
          <span data-testid="mode">{contextValue.currentMode}</span>
          <span data-testid="theme">{contextValue.theme}</span>
          <span data-testid="db">{contextValue.dbConnected ? 'connected' : 'disconnected'}</span>
          <span data-testid="rfq-count">{contextValue.rfqs.length}</span>
          <button onClick={() => contextValue.toggleTheme()}>Toggle Theme</button>
        </div>
      );
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('rfq-count')).toHaveTextContent('1');
    });

    expect(contextValue.rfqs.length).toBe(1);
    expect(contextValue.buyerAccounts.length).toBe(2);
    expect(contextValue.buyerVendors.length).toBe(4);
    expect(contextValue.vendorEvaluations.length).toBe(2);

    // Call refreshFromDB again when activeBuyerAccount is already set
    await act(async () => {
      await contextValue.refreshFromDB();
    });

    // Call refreshFromDB with live azureHealth array
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {
          azureHealth: [{ service: 'Database Live', status: 'Healthy' }],
        },
      }),
    });
    await act(async () => {
      await contextValue.refreshFromDB();
    });
    expect(contextValue.azureHealth[0].service).toBe('Database Live');

    // Call refreshFromDB when data is empty object (takes all fallback branches)
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({
        success: true,
        data: {},
      }),
    });
    await act(async () => {
      await contextValue.refreshFromDB();
    });

    // Test Theme toggle twice (light -> dark -> light)
    fireEvent.click(screen.getByText('Toggle Theme'));
    expect(contextValue.theme).toBe('dark');
    fireEvent.click(screen.getByText('Toggle Theme'));
    expect(contextValue.theme).toBe('light');

    // Test mount with saved 'dark' theme hydrated from backend /api/user-preferences
    const { clearUserPreferencesCache } = await import('@/lib/userPreferencesClient');
    clearUserPreferencesCache();
    authClient.setSession(
      { id: 'u-theme-1', email: 'theme@buyer.test', name: 'Theme Buyer', role: 'buyer', orgId: 'org-t', orgName: 'Theme Org' },
      'theme-token-1'
    );
    const prevFetchImpl = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (String(url).startsWith('/api/user-preferences')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { theme: 'dark' } }),
        });
      }
      return prevFetchImpl ? prevFetchImpl(url, init) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
    });
    let darkThemeContext: any;
    const DarkConsumer = () => {
      darkThemeContext = useApp();
      return <div>Theme: {darkThemeContext.theme}</div>;
    };
    render(
      <AppProvider>
        <DarkConsumer />
      </AppProvider>
    );
    await waitFor(() => {
      expect(darkThemeContext.theme).toBe('dark');
    });
    act(() => {
      darkThemeContext.setTheme('light');
    });
    expect(darkThemeContext.theme).toBe('light');
    clearUserPreferencesCache();
    authClient.setSession(null, null);
    if (prevFetchImpl) {
      mockFetch.mockImplementation(prevFetchImpl);
    }

    // Call refreshFromDB when activeBuyerAccount is already set to buyer-acc-1 (matching)
    await act(async () => {
      await contextValue.alignActiveBuyerAccount('buyer-acc-1');
    });
    await act(async () => {
      await contextValue.refreshFromDB();
    });

    // Vendor subscription and payment links with vendor session
    authClient.setSession(
      { id: 'u-vendor-1', email: 'rajesh@apexindustrial.in', name: 'Rajesh Nair', role: 'vendor', orgId: 'org-v-1', orgName: 'Apex Industrial' },
      'vendor-token'
    );

    // updateVendorSubscription network error
    mockFetch.mockRejectedValueOnce(new Error('Sub network error'));
    await act(async () => {
      const netErrSub = await contextValue.updateVendorSubscription('connect');
      expect(netErrSub).toBe(false);
    });
    expect(logger.buffer).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'ERROR',
        category: 'VENDOR_SUBSCRIPTION',
        message: 'Failed to update vendor subscription',
        metadata: expect.objectContaining({ error: expect.any(Error) }),
      }),
    ]));

    // updateVendorSubscription failed response with error message
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ success: false, error: 'Cannot upgrade' }),
    });
    await act(async () => {
      const failSub = await contextValue.updateVendorSubscription('connect');
      expect(failSub).toBe(false);
    });
    expect(logger.buffer).toEqual(expect.arrayContaining([
      expect.objectContaining({
        level: 'ERROR',
        category: 'VENDOR_SUBSCRIPTION',
        message: 'Vendor subscription update was rejected',
        metadata: expect.objectContaining({ status: 403, responseError: 'Cannot upgrade' }),
      }),
    ]));

    // updateVendorSubscription failed response with no error message (fallback)
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false }),
    });
    await act(async () => {
      const failSubNoErr = await contextValue.updateVendorSubscription('connect');
      expect(failSubNoErr).toBe(false);
    });

    // updateVendorSubscription successful response
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { subscriptionPlan: 'select', rfqDownloadsUsed: 2 } }),
    });
    await act(async () => {
      const okSub = await contextValue.updateVendorSubscription('select');
      expect(okSub).toBe(true);
    });

    // createVendorPaymentLink failure
    mockFetch.mockResolvedValueOnce({
      ok: false,
      json: async () => ({ success: false, error: 'Gateway unavailable' }),
    });
    let failPayLink: string | null = null;
    await act(async () => {
      failPayLink = await contextValue.createVendorPaymentLink('select');
    });
    expect(failPayLink).toBeNull();

    // createVendorPaymentLink success
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { paymentUrl: 'https://pay.vendor.example.com' } }),
    });
    let okPayLink: string | null = null;
    await act(async () => {
      okPayLink = await contextValue.createVendorPaymentLink('select');
    });
    expect(okPayLink).toBe('https://pay.vendor.example.com');

    // checkVendorPaymentLinkStatus
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: [{ id: 'v-link-1', status: 'PAID' }] }),
    });
    const vLinkStatus = await contextValue.checkVendorPaymentLinkStatus('v-link-1');
    expect(vLinkStatus).toBe('PAID');

    authClient.setSession(
      { id: 'usr-buyer-001', email: 'buyer@procucev.com', name: 'Test Buyer', role: 'buyer', orgId: 'org-buyer-01', orgName: 'Test Buyer Org' },
      'test-session-token'
    );
  });

  it('handles role switching and tab defaults', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return (
        <div>
          <span data-testid="role">{contextValue.currentRole}</span>
          <span data-testid="tab">{contextValue.activeTab}</span>
        </div>
      );
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.dbConnected).toBe(true));

    act(() => {
      contextValue.setCurrentRole('category_manager');
    });
    expect(contextValue.activeTab).toBe('kanban_board');

    act(() => {
      contextValue.setCurrentRole('vendor');
    });
    expect(contextValue.activeTab).toBe('vendor_feed');

    act(() => {
      contextValue.setCurrentRole('admin');
    });
    expect(contextValue.activeTab).toBe('infra_control');

    act(() => {
      contextValue.setCurrentRole('buyer');
    });
    expect(contextValue.activeTab).toBe('command_center');
  });

  it('handles all state setters (systemConfig, subscriptions, catalogue, selfEvaluation)', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Config: {contextValue.systemConfig?.ollamaModel ?? ''}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    // No system config is substituted before the server returns one.
    expect(contextValue.systemConfig).toBeNull();
    expect(contextValue.azureHealth).toEqual([]);
    expect(contextValue.remainingFreeRFQs).toBeNull();
    expect(contextValue.activeSubscription).toBeNull();
    expect(contextValue.vendorSelfEvaluationScore).toBeNull();

    await waitFor(() => expect(contextValue.dbConnected).toBe(true));

    act(() => {
      contextValue.setIsLoggedIn(false);
      contextValue.setCurrentMode('mode_3');
      contextValue.setActiveTab('custom_tab');
      contextValue.setSystemConfig({ ...contextValue.systemConfig, ollamaActive: false });
      contextValue.setRemainingFreeRFQs(3);
      contextValue.setActiveSubscription('version_3');
      contextValue.setVendorSubscription('select');
      contextValue.setVendorRfqDownloadsUsed(10);
      contextValue.setVendorCatalogue([{ id: 'cat-1', name: 'Item SKU 1' }]);
      contextValue.setVendorSelfEvaluationCompleted(true);
      contextValue.setVendorSelfEvaluationScore(98.5);
      contextValue.setInitialSetupModalOpen(true);
      contextValue.setInitialSetupCompleted(true);
      contextValue.setHistoricalPurchaseDataPeriod('3_years');
      contextValue.setSelectedRFQForMatrix(null);
    });

    expect(contextValue.isLoggedIn).toBe(false);
    expect(contextValue.currentMode).toBe('mode_3');
    expect(contextValue.activeTab).toBe('custom_tab');
    expect(contextValue.vendorSubscription).toBe('select');
    expect(contextValue.isVendorEvaluationFeeWaived).toBe(true);
    expect(contextValue.vendorSelfEvaluationScore).toBe(98.5);
    expect(contextValue.vendorCatalogue.length).toBe(1);
    expect(contextValue.initialSetupCompleted).toBe(true);
    expect(contextValue.historicalPurchaseDataPeriod).toBe('3_years');
  });

  it('handles buyer accounts operations (add, update, delete, align, import)', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Buyer Accounts: {contextValue.buyerAccounts.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.dbConnected).toBe(true));

    // 1. Adding an account stores the record the server returns and makes it the active account.
    const saved: { account: BuyerAccount | null } = { account: null };
    await act(async () => {
      saved.account = await contextValue.addBuyerAccount({
        organizationName: 'Tata Projects Ltd',
        industry: 'Infrastructure',
        corporateEmail: 'tata@procucev.com',
        contactPerson: 'Karan Sharma',
        phone: '+91 98201 11223',
        sourcingMode: 'mode_2',
        subscriptionPlan: 'version_2',
        remainingFreeRFQs: 10,
        accountSource: 'direct_enterprise_signup',
      });
    });
    const newAcc = saved.account as BuyerAccount;
    expect(newAcc.id).toBe('buyer-acc-new-1');
    expect(contextValue.buyerAccounts[0].id).toBe('buyer-acc-new-1');
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-new-1');

    // Updates go to the gated PUT route. The local record changes only after the server accepts them.
    // Activation of 'non-existent-id' is refused by the server; every other request keeps the shared mock.
    const sharedFetch = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url === '/api/buyer-accounts/non-existent-id/activate') {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: async () => ({ success: false, error: 'Buyer account not found.' }),
        });
      }
      const match = typeof url === 'string' ? url.match(/^\/api\/buyer-accounts\/([^/?]+)$/) : null;
      if (match && init?.method === 'PUT') {
        const id = match[1];
        const known = contextValue.buyerAccounts.find((account: BuyerAccount) => account.id === id);
        if (!known) {
          return Promise.resolve({
            ok: false,
            status: 404,
            json: async () => ({ success: false, error: `Buyer account ${id} not found.` }),
          });
        }
        const sent = JSON.parse(init.body || '{}');
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: { ...known, ...sent } }),
        });
      }
      return sharedFetch?.(url, init);
    });

    act(() => {
      contextValue.updateBuyerAccount(newAcc.id, { industry: 'Heavy Infrastructure & Power' });
      contextValue.updateBuyerAccount('buyer-acc-2', { industry: 'Renewable Power' });
      contextValue.updateBuyerAccount('non-existent-id', { industry: 'Noop' });
    });
    await waitFor(() =>
      expect(contextValue.activeBuyerAccount?.industry).toBe('Heavy Infrastructure & Power')
    );
    await waitFor(() =>
      expect(contextValue.buyerAccounts.find((a: BuyerAccount) => a.id === 'buyer-acc-2')?.industry).toBe('Renewable Power')
    );
    expect(contextValue.buyerAccounts.some((a: BuyerAccount) => a.id === 'non-existent-id')).toBe(false);

    // 3. Activating an account the server refuses returns false and leaves the active account unchanged.
    await act(async () => {
      expect(await contextValue.alignActiveBuyerAccount('non-existent-id')).toBe(false);
    });
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-new-1');

    // 4. Switching to an existing account is confirmed by the server and then reloaded as the active account.
    await act(async () => {
      expect(await contextValue.alignActiveBuyerAccount('buyer-acc-2')).toBe(true);
    });
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-2'));

    // 5. Deleting a non-active account the server confirms removes it and keeps the active account.
    await act(async () => {
      expect(await contextValue.deleteBuyerAccount(newAcc.id)).toBe(true);
    });
    expect(contextValue.buyerAccounts.some((a: BuyerAccount) => a.id === newAcc.id)).toBe(false);
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-2');
  });

  it('syncs currentMode from activeBuyerAccount on hydration and account switch', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <span data-testid="synced-mode">{contextValue.currentMode}</span>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.dbConnected).toBe(true));
    await act(async () => {
      expect(await contextValue.alignActiveBuyerAccount('buyer-acc-1')).toBe(true);
    });
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-1'));
    expect(screen.getByTestId('synced-mode')).toHaveTextContent('mode_1');

    await act(async () => {
      expect(await contextValue.alignActiveBuyerAccount('buyer-acc-2')).toBe(true);
    });
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-2'));
    expect(screen.getByTestId('synced-mode')).toHaveTextContent('mode_2');
  });

  it.each([
    ['HTTP failure', { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({ success: false, error: 'Database unavailable' }) }],
    ['unconfirmed response', { ok: true, status: 200, statusText: 'OK', json: async () => ({ success: false, error: 'Deletion not confirmed' }) }],
    ['malformed response', { ok: true, status: 200, statusText: 'OK', json: async () => { throw new SyntaxError('Invalid JSON'); } }],
  ])('keeps buyer-account state when deletion returns a %s', async (_label, failureResponse) => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return null;
    };
    render(<AppProvider><Consumer /></AppProvider>);
    await waitFor(() => expect(contextValue.dbConnected).toBe(true));
    await act(async () => {
      await contextValue.alignActiveBuyerAccount('buyer-acc-1');
    });

    const previousImplementation = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (typeof url === 'string' && url.endsWith('/buyer-acc-1') && init?.method === 'DELETE') {
        return Promise.resolve(failureResponse);
      }
      return previousImplementation?.(url, init) ?? Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: {} }),
      });
    });

    let deleted: boolean | undefined;
    await act(async () => {
      deleted = await contextValue.deleteBuyerAccount('buyer-acc-1');
    });

    expect(deleted).toBe(false);
    expect(contextValue.buyerAccounts.some((account: BuyerAccount) => account.id === 'buyer-acc-1')).toBe(true);
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-1');
    expect(logger.getLogs({ level: 'ERROR', category: 'BUYER_ACCOUNT' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: 'Buyer account deletion request failed' })])
    );
  });

  it('updates an existing active-account replacement after confirmed deletion', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return null;
    };
    render(<AppProvider><Consumer /></AppProvider>);
    await waitFor(() => expect(contextValue.dbConnected).toBe(true));
    await act(async () => {
      await contextValue.alignActiveBuyerAccount('buyer-acc-1');
    });

    const existingReplacement = contextValue.buyerAccounts.find((account: BuyerAccount) => account.id === 'buyer-acc-2');
    const previousImplementation = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (typeof url === 'string' && url.endsWith('/buyer-acc-1') && init?.method === 'DELETE') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: { activeAccount: { ...existingReplacement, organizationName: 'Updated Active Buyer' } },
          }),
        });
      }
      return previousImplementation?.(url, init);
    });

    await act(async () => {
      expect(await contextValue.deleteBuyerAccount('buyer-acc-1')).toBe(true);
    });

    expect(contextValue.buyerAccounts.some((account: BuyerAccount) => account.id === 'buyer-acc-1')).toBe(false);
    expect(contextValue.buyerAccounts.find((account: BuyerAccount) => account.id === 'buyer-acc-2')?.organizationName)
      .toBe('Updated Active Buyer');
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-2');
  });

  it('preserves the active buyer when a different account is deleted successfully', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return null;
    };
    render(<AppProvider><Consumer /></AppProvider>);
    await waitFor(() => expect(contextValue.dbConnected).toBe(true));
    await act(async () => {
      await contextValue.alignActiveBuyerAccount('buyer-acc-1');
    });

    await act(async () => {
      expect(await contextValue.deleteBuyerAccount('buyer-acc-2')).toBe(true);
    });

    expect(contextValue.buyerAccounts.some((account: BuyerAccount) => account.id === 'buyer-acc-2')).toBe(false);
    expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-1');
  });

  it('logs network failures and preserves buyer-account state when deletion is unconfirmed', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return null;
    };
    render(<AppProvider><Consumer /></AppProvider>);
    await waitFor(() => expect(contextValue.dbConnected).toBe(true));
    const previousImplementation = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (typeof url === 'string' && url.endsWith('/buyer-acc-1') && init?.method === 'DELETE') {
        return Promise.reject(new Error('connection reset'));
      }
      return previousImplementation?.(url, init) ?? Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: {} }),
      });
    });

    let deleted: boolean | undefined;
    await act(async () => {
      deleted = await contextValue.deleteBuyerAccount('buyer-acc-1');
    });

    expect(deleted).toBe(false);
    expect(contextValue.buyerAccounts.some((account: BuyerAccount) => account.id === 'buyer-acc-1')).toBe(true);
    expect(logger.getLogs({ level: 'ERROR', category: 'BUYER_ACCOUNT' })).toEqual(
      expect.arrayContaining([expect.objectContaining({ message: 'Buyer account deletion request could not reach the backend' })])
    );
  });

  it('handles buyer vendors, matching, reminders, and profile completion with dual-stream category resolution', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Vendors: {contextValue.buyerVendors.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.buyerVendors.length).toBeGreaterThan(0));

    // 1. Add single Buyer Vendor (new and existing in DB)
    let addedVendor: VendorEntry | null = null;
    await act(async () => {
      addedVendor = await contextValue.addBuyerVendor({
        name: 'Precision Hydro Pumps',
        contactPerson: 'Karan Sharma',
        email: 'karan@precisionhydro.in',
        phone: '+91 98201 44999',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        clientMappedCategories: ['Centrifugal Pumps'],
        vendorSelectedCategories: ['Centrifugal Pumps'],
        location: 'Ahmedabad, Gujarat',
        rating: 4.5,
        source: 'buyer_manual',
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        score: 88,
        evaluated: true,
      });
      // Add existing vendor in DB
      await contextValue.addBuyerVendor({
        name: 'Apex Industrial Dynamics Pvt Ltd',
        contactPerson: 'Rajesh Nair',
        email: 'rajesh@apexindustrial.in',
        phone: '+91 98201 44820',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Centrifugal Pumps'],
        location: 'Pune',
      });
    });
    expect(contextValue.buyerVendors.some((v: VendorEntry) => v.name === 'Precision Hydro Pumps')).toBe(true);

    // 2. Add further buyer vendors with diverse category mappings (real bulk
    // upload now goes through POST /api/vendors/bulk-import, covered
    // separately in VendorUploadModal.test.tsx and the backend's own
    // storeService.test.js — this just needs more vendors on the client-side
    // buyerVendors list for the matching assertions below).
    await act(async () => {
      await contextValue.addBuyerVendor({
        name: 'FlowTech Systems',
        contactPerson: 'Sunil Rao',
        email: 'sunil@flowtech.in',
        phone: '+91 98201 44111',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: ['Slurry Pumps'],
        clientMappedCategories: ['Slurry Pumps'],
        vendorSelectedCategories: [],
        location: 'Mumbai, Maharashtra',
        rating: 4.6,
        source: 'buyer_manual',
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        score: 90,
        evaluated: true,
      });
      await contextValue.addBuyerVendor({
        name: 'Self Declared Vendor',
        contactPerson: 'Amit Kumar',
        email: 'amit@selfdeclared.in',
        phone: '+91 98201 44222',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategories: [],
        clientMappedCategories: [],
        vendorSelectedCategories: ['High Pressure Valves'],
        location: '', // empty location branch
        rating: 0,    // rating 0 branch
        source: 'buyer_manual',
        status: 'REGISTERED / NOT EVALUATED',
        evaluated: false,
      });
    });
    expect(contextValue.buyerVendors.some((v: VendorEntry) => v.name === 'FlowTech Systems')).toBe(true);

    // 3. Match Suitable Vendors across mode_1, mode_2, mode_3, unmatched categories, and customList
    const entities: ExtractedEntity[] = [
      {
        id: 'e1',
        itemName: 'Centrifugal Pump 50HP',
        quantity: 2,
        unit: 'units',
        targetDate: '2026-10-15',
        technicalSpecs: '50HP',
        confidence: 90,
        category: 'Centrifugal Pumps',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Centrifugal Pumps',
      },
      {
        id: 'e2',
        itemName: 'Slurry Pump 100GPM',
        quantity: 1,
        unit: 'units',
        targetDate: '2026-10-15',
        technicalSpecs: '100GPM',
        confidence: 90,
        category: 'Slurry Pumps',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'Slurry Pumps',
      },
      {
        id: 'e3',
        itemName: 'High Pressure Valve 4-inch',
        quantity: 5,
        unit: 'units',
        targetDate: '2026-10-15',
        technicalSpecs: '4-inch',
        confidence: 90,
        category: 'High Pressure Valves',
        majorCategory: 'Engineering Spares - Mechanical',
        minorCategory: 'High Pressure Valves',
      },
    ];

    const unmatchedEntities: ExtractedEntity[] = [
      {
        id: 'e-unmatched',
        itemName: 'Obscure Aerospace Part XYZ',
        quantity: 1,
        unit: 'units',
        targetDate: '2026-10-15',
        technicalSpecs: 'XYZ',
        confidence: 10,
        category: 'Aerospace Obscurity',
        majorCategory: 'Aerospace',
        minorCategory: 'Aerospace Obscurity',
      },
    ];

    let matchedMode1: VendorEntry[] = [];
    let matchedMode2: VendorEntry[] = [];
    let matchedMode3: VendorEntry[] = [];
    let matchedCustom: VendorEntry[] = [];
    let matchedFallbackMode1: VendorEntry[] = [];
    let matchedFallbackMode2: VendorEntry[] = [];
    let matchedFallbackMode3: VendorEntry[] = [];

    act(() => {
      matchedMode1 = contextValue.matchSuitableVendors(entities, 'mode_1');
      matchedMode2 = contextValue.matchSuitableVendors(entities, 'mode_2');
      matchedMode3 = contextValue.matchSuitableVendors(entities, 'mode_3');
      matchedCustom = contextValue.matchSuitableVendors(entities, 'mode_1', [addedVendor, addedVendor]);
      matchedFallbackMode1 = contextValue.matchSuitableVendors(unmatchedEntities, 'mode_1');
      matchedFallbackMode2 = contextValue.matchSuitableVendors(unmatchedEntities, 'mode_2');
      matchedFallbackMode3 = contextValue.matchSuitableVendors(unmatchedEntities, 'mode_3');

      // Test sorting permutations for mode 2 and mode 3 (unevaluated vs evaluated, and equal evaluations)
      const unEvalVendor: VendorEntry = { id: 'v-uneval', name: 'Unevaluated Corp', contactPerson: 'Tester', phone: '+91 99999 11111', majorCategory: 'Mechanical', minorCategories: ['Centrifugal Pumps'], email: 'un@eval.com', rating: 0, location: 'Delhi', source: 'buyer_manual', status: 'REGISTERED / NOT EVALUATED' };
      const evalVendor: VendorEntry = { id: 'v-eval', name: 'Evaluated Corp', contactPerson: 'Tester', phone: '+91 99999 22222', majorCategory: 'Mechanical', minorCategories: ['Centrifugal Pumps'], email: 'ev@eval.com', rating: 4.5, location: 'Mumbai', source: 'buyer_manual', status: 'PREFERRED ENTERPRISE SUPPLIER' };
      contextValue.matchSuitableVendors(entities, 'mode_2', [unEvalVendor, evalVendor]);
      contextValue.matchSuitableVendors(entities, 'mode_2', [evalVendor, evalVendor]);
      contextValue.matchSuitableVendors(entities, 'mode_3', [unEvalVendor, evalVendor]);
      contextValue.matchSuitableVendors(entities, 'mode_3', [evalVendor, evalVendor]);
    });
    expect(matchedMode1.length).toBeGreaterThan(0);
    expect(matchedMode2.length).toBeGreaterThan(0);
    expect(matchedMode3.length).toBeGreaterThan(0);
    expect(matchedCustom.length).toBe(2);
    // No fallback list: an entity that no vendor matches yields no vendors in any mode.
    expect(matchedFallbackMode1).toEqual([]);
    expect(matchedFallbackMode2).toEqual([]);
    expect(matchedFallbackMode3).toEqual([]);

    // 4. Generate Standard RFQ Email (mode_1, mode_2, mode_3)
    const sampleRfq: RFQItem = {
      id: 'r-1',
      rfqNumber: 'RFQ260409000001',
      title: 'Sample RFQ',
      category: 'Mechanical',
      createdAt: '2026-08-29',
      targetDeliveryDate: '2026-09-30',
      status: 'Quotes Pending',
      sourcingMode: 'mode_2',
      quotesCount: 0,
      budget: 100000,
      extractedEntities: entities,
      quotes: [],
      chasingActive: true,
    };
    const rfqEmailMode2 = contextValue.generateStandardRFQEmail(sampleRfq, addedVendor!);
    expect(rfqEmailMode2.specialInstructions).toContain('Hybrid Competitive Sourcing');

    const sampleRfqMode3: RFQItem = { ...sampleRfq, sourcingMode: 'mode_3' };
    const rfqEmailMode3 = contextValue.generateStandardRFQEmail(sampleRfqMode3, { ...addedVendor!, minorCategories: [] });
    expect(rfqEmailMode3.specialInstructions).toContain('Mode 3 360-Degree');

    // Test mode 1 with vendor without minor categories, empty majorCategory, empty contact fields and empty extracted entities
    const sampleRfqMode1: RFQItem = { ...sampleRfq, sourcingMode: 'mode_1', budget: 0, category: '', createdAt: '', extractedEntities: [{ itemName: 'Bare Item' } as any] };
    const rfqEmailMode1 = contextValue.generateStandardRFQEmail(sampleRfqMode1, {
      id: 'v-fallback',
      name: 'Fallback Vendor',
      email: 'fallback@vendor.com',
      majorCategory: '',
      minorCategories: [],
      source: 'buyer_manual',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      evaluated: false,
    });
    expect(rfqEmailMode1.specialInstructions).toContain('Strict Single-Roster');
    // With no category on the vendor, the RFQ or its line items, none is named. No stand-in category is substituted.
    expect(rfqEmailMode1.matchedMajorCategory).toBe('');

    // Test invalid sourcing mode fallback
    const invalidModeEmail = contextValue.generateStandardRFQEmail({ ...sampleRfq, sourcingMode: 'invalid_mode' as any }, addedVendor!);
    expect(invalidModeEmail.sourcingModeName).toBeDefined();

    // Open standard email modal without passing vendor and with followUpData null or non-matching vendor
    act(() => {
      contextValue.openStandardEmailModal(sampleRfq);
      contextValue.openStandardEmailModal({ ...sampleRfq, followUpData: undefined as any });
      contextValue.openStandardEmailModal({ ...sampleRfq, followUpData: { vendors: [{ vendorName: 'Unknown Nonexistent Supplier' }] } as any });
    });
    // None of these calls names a recipient the directory holds, so no email is built.
    expect(contextValue.emailModalOpen).toBe(false);
    expect(contextValue.toastMessage?.title).toBe(STORE_MESSAGES.emailNoRecipientTitle);

    // 5. Open Onboarding Email Modal & Generate Onboarding Email
    const emailNew = contextValue.generateVendorOnboardingEmail({
      ...addedVendor!,
      minorCategories: ['Centrifugal Pumps'],
    }, false);
    expect(emailNew.subject).toContain('Preferred Vendor Network');
    expect(emailNew).not.toHaveProperty('tempPassword');
    expect(emailNew.authInstructions).toContain('verification steps shown on the portal');

    const emailExistingMapped = contextValue.generateVendorOnboardingEmail({
      ...addedVendor!,
      minorCategories: ['Centrifugal Pumps'],
    }, true);
    expect(emailExistingMapped.subject).toContain('Network Association');

    const emailUnmapped = contextValue.generateVendorOnboardingEmail({
      ...addedVendor!,
      majorCategory: 'Uncategorized (No Past POs)',
      minorCategories: [],
    }, false);
    expect(emailUnmapped.subject).toContain('Set Up Categories');

    const emailUnassigned = contextValue.generateVendorOnboardingEmail({
      ...addedVendor!,
      majorCategory: '(None Assigned by Buyer)',
      minorCategories: [],
    }, false);
    expect(emailUnassigned.assignedMajorCategory).toBe('(None Assigned by Buyer)');

    act(() => {
      contextValue.openOnboardingEmailModal(addedVendor!);
    });
    expect(contextValue.onboardingEmailModalOpen).toBe(true);
    expect(contextValue.selectedOnboardingEmail).not.toBeNull();

    // 6. Trigger Vendor Reminder & Complete Profile
    // 7. Save Vendor Profile Categories (aligned and mismatched)
    act(() => {
      // Aligned: clientCats and vendorCats identical (hitting line 694)
      contextValue.saveVendorProfileCategories('karan@precisionhydro.in', ['Centrifugal Pumps'], ['Centrifugal Pumps']);
      // Mismatched: clientCats and vendorCats different
      contextValue.saveVendorProfileCategories('karan@precisionhydro.in', ['Cat A', 'Cat B'], ['Cat A', 'Cat C']);
      // Non-matching vendor email
      contextValue.saveVendorProfileCategories('nobody@nowhere.com', ['Cat A'], ['Cat B']);
      contextValue.setClientMappedCategories(['Cat A']);
      contextValue.setVendorSelectedCategories(['Cat B']);
    });

    // 8. Delete Buyer Vendor. The server confirms the vendor it holds and refuses the unknown id.
    const sharedFetch = mockFetch.getMockImplementation();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      if (url === `/api/vendors/${addedVendor!.id}` && init?.method === 'DELETE') {
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      }
      if (url === '/api/vendors/non-existent-vendor-id' && init?.method === 'DELETE') {
        return Promise.resolve({ ok: false, status: 404, json: async () => ({ success: false, error: 'Vendor not found.' }) });
      }
      return sharedFetch?.(url, init);
    });
    await act(async () => {
      expect(await contextValue.deleteBuyerVendor(addedVendor!.id)).toBe(true);
      expect(await contextValue.deleteBuyerVendor('non-existent-vendor-id')).toBe(false);
    });
    expect(contextValue.buyerVendors.some((v: VendorEntry) => v.id === addedVendor!.id)).toBe(false);
  });

  it('handles RFQ creation, working hours calculations, subscription limits validation, and sequence timers', async () => {
    jest.useFakeTimers();
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>RFQs: {contextValue.rfqs.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.buyerVendors.length).toBeGreaterThan(0));

    // 1. Subscription limit validation errors inside act
    act(() => {
      contextValue.setActiveSubscription('none');
    });
    // Rejected rather than thrown: addNewRFQ persists before touching state.
    await expect(
      contextValue.addNewRFQ({
        title: 'Error RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_1',
        budget: 100000,
        extractedEntities: [],
      })
    ).rejects.toThrow('Subscription required');

    act(() => {
      contextValue.setActiveSubscription('free_trial');
      contextValue.setRemainingFreeRFQs(0);
    });
    await expect(
      contextValue.addNewRFQ({
        title: 'Error RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_1',
        budget: 100000,
        extractedEntities: [],
      })
    ).rejects.toThrow('Free account quota exhausted');

    act(() => {
      contextValue.setActiveSubscription('version_1');
    });
    await expect(
      contextValue.addNewRFQ({
        title: 'Error RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_2',
        budget: 100000,
        extractedEntities: [],
      })
    ).rejects.toThrow('Subscription required');

    await expect(
      contextValue.addNewRFQ({
        title: 'Error RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_3',
        budget: 100000,
        extractedEntities: [],
      })
    ).rejects.toThrow('Subscription required');

    // 2. Add New RFQ with free_trial and mode_1
    act(() => {
      contextValue.setActiveSubscription('free_trial');
      contextValue.setRemainingFreeRFQs(5);
    });

    // Test addWorkingHours on Saturday night at 20:00 (rolls over Sunday to Monday)
    const saturdayNight = new Date(2026, 7, 29, 20, 0, 0); // Saturday 8 PM local
    jest.setSystemTime(saturdayNight);

    let createdRfqMode1: RFQItem;
    await act(async () => {
      createdRfqMode1 = await contextValue.addNewRFQ({
        title: 'High Pressure Water Turbines',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_1',
        budget: 600000,
        extractedEntities: [
          {
            id: 'ent-99',
            itemName: 'Water Turbine 100kW',
            quantity: 2,
            unit: 'units',
            targetDate: '2026-10-15',
            technicalSpecs: '100kW Pelton Turbine',
            confidence: 92,
            category: 'Turbines',
          },
        ],
        customMatchedVendors: [
          {
            id: 'v-apex-custom',
            name: 'Apex Supplies Ltd.',
            contactPerson: 'Rajesh Nair',
            email: 'rajesh@apex.in',
            phone: '+91 98201 44820',
            majorCategory: 'Mechanical',
            minorCategories: ['Turbines'],
            location: 'Pune',
            rating: 4.8,
            source: 'buyer_manual',
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            evaluated: true,
          },
          {
            id: 'v-other-custom',
            name: 'Other Non-Apex Vendor',
            contactPerson: 'Karan Mehra',
            email: 'karan@other.in',
            phone: '+91 98201 44777',
            majorCategory: 'Mechanical',
            minorCategories: ['Turbines'],
            location: 'Delhi',
            rating: 4.3,
            source: 'buyer_manual',
            status: 'REGISTERED / NOT EVALUATED',
            evaluated: false,
          },
          {
            id: 'v-dup',
            name: 'Duplicate Vendor',
            email: 'karan@other.in', // Duplicate email exercises seenKeys.has(key)
            location: 'Delhi',
          },
          {
            id: '',
            name: 'Nameless Vendor',
            phone: '',
            contactPerson: '',
            location: 'Delhi',
          },
        ],
      });
      contextValue.setSelectedRFQForDeepDive(createdRfqMode1);
    });
    // Server-allocated: the client no longer chooses this.
    expect(createdRfqMode1!.rfqNumber).toMatch(/^RFQ\d+$/);

    // Test Sunday start with budget = 0 and source email_gateway
    const sundayDate = new Date(2026, 7, 30, 10, 0, 0); // Sunday 10 AM local
    jest.setSystemTime(sundayDate);
    await act(async () => {
      await contextValue.addNewRFQ({
        title: 'Sunday RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_2',
        budget: 0,
        extractedEntities: [],
        source: 'email_gateway',
      });
    });

    // Test free_trial with mode_3 (testing 'Version 3 (Autonomous AI)' branch in modeName)
    await act(async () => {
      await contextValue.addNewRFQ({
        title: 'Free Trial Mode 3 RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_3',
        budget: 200000,
        extractedEntities: [],
      });
    });

    // Test early morning before 8 AM
    const earlyDate = new Date(2026, 7, 31, 5, 0, 0); // Monday 5 AM local
    jest.setSystemTime(earlyDate);
    await act(async () => {
      await contextValue.addNewRFQ({
        title: 'Early Morning RFQ',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_2',
        budget: 100000,
        extractedEntities: [],
      });
    });

    // First advance timers with matching selectedRFQForDeepDive (executing lines 1955-1970)
    act(() => {
      jest.advanceTimersByTime(20000);
    });

    // Create another mode 1 RFQ and advance timers with non-matching selectedRFQForDeepDive (executing line 1978)
    await act(async () => {
      await contextValue.addNewRFQ({
        title: 'Turbine Spares B',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_1',
        budget: 50000,
        extractedEntities: [],
        customMatchedVendors: [
          {
            id: 'v-apex-b',
            name: 'Apex Supplies Ltd.',
            contactPerson: 'Rajesh Nair',
            email: 'rajesh@apex.in',
            phone: '+91 98201 44820',
            majorCategory: 'Mechanical',
            minorCategories: ['Turbines'],
            location: 'Pune',
            rating: 4.8,
            source: 'buyer_manual',
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            evaluated: true,
          },
        ],
      });
      contextValue.setSelectedRFQForDeepDive({ id: 'other-rfq', rfqNumber: 'RFQ-OTHER' } as any);
    });

    act(() => {
      jest.advanceTimersByTime(20000);
    });

    // 3. Add New RFQ with mode_3 and version_3 plan
    act(() => {
      contextValue.setActiveSubscription('version_3');
    });

    await act(async () => {
      await contextValue.addNewRFQ({
        title: 'Autonomous Slurry Valves',
        category: 'Mechanical',
        targetDeliveryDate: '2026-11-20',
        sourcingMode: 'mode_3',
        budget: 450000,
        extractedEntities: [
          {
            id: 'ent-m3',
            itemName: 'Slurry Valve 8-inch',
            quantity: 5,
            unit: 'units',
            targetDate: '2026-11-20',
            technicalSpecs: '8-inch Flanged ANSI 300',
            confidence: 94,
            category: 'Valves',
          },
        ],
      });
    });

    // 4. Batch chaser goes through the server route. Single-vendor chasers are not sent.
    await act(async () => {
      await contextValue.triggerBatchChannelChaser('RFQ-2026-001', ['call', 'whatsapp', 'sms']);
    });

    // 5. Approve PO
    await act(async () => {
      await contextValue.approvePO('RFQ-2026-999', 'v-apex-b', 'Apex Supplies Ltd.', 580000, 'Test approval note');
      await contextValue.approvePO('RFQ-2026-NONEXISTENT', null, 'Unknown', 100);
    });

    // Approve PO failure paths: a rejected response and a network-level throw
    // must both resolve to { success: false } without navigating or updating
    // RFQ state, rather than throwing out of the handler.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false, error: 'PO rejected' }) });
    await act(async () => {
      const result = await contextValue.approvePO('RFQ-2026-999', 'v-apex-b', 'Apex Supplies Ltd.', 580000, 'Rejected case');
      expect(result.success).toBe(false);
    });

    mockFetch.mockRejectedValueOnce(new Error('Network down'));
    await act(async () => {
      const result = await contextValue.approvePO('RFQ-2026-999', 'v-apex-b', 'Apex Supplies Ltd.', 580000, 'Network failure case');
      expect(result.success).toBe(false);
    });

    // 7. Open Deep Dive & Modal triggers
    act(() => {
      contextValue.openRFQDeepDive(createdRfqMode1!);
      contextValue.openStandardEmailModal(createdRfqMode1!);
    });
    expect(contextValue.deepDiveModalOpen).toBe(true);
    // No recipient was passed and this RFQ names no assigned vendor, so no email is built and the modal stays closed.
    expect(contextValue.emailModalOpen).toBe(false);
    expect(contextValue.toastMessage?.title).toBe(STORE_MESSAGES.emailNoRecipientTitle);

    jest.useRealTimers();
  });

  it('projects a vendor opportunity from an RFQ with no deadline or budget without inventing values', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>RFQs: {contextValue.rfqs.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.buyerVendors.length).toBeGreaterThan(0));

    act(() => {
      contextValue.setActiveSubscription('version_3');
    });

    let created: RFQItem;
    await act(async () => {
      created = await contextValue.addNewRFQ({
        rfqNumber: 'RFQ-NO-DEADLINE',
        title: 'Undated Sourcing Request',
        category: 'Mechanical',
        targetDeliveryDate: '',
        sourcingMode: 'mode_1',
        budget: 0,
        extractedEntities: [],
      });
    });

    // The server allocates the real rfqNumber, ignoring whatever the client sent.
    const opportunity = contextValue.vendorOpportunities.find((o: any) => o.rfqNumber === created.rfqNumber);
    expect(opportunity).toBeDefined();
    // No deadline was ever set — daysRemaining must not fall back to a
    // fabricated countdown, and estimatedValue must not fall back to a
    // fabricated budget ceiling the buyer never stated.
    expect(opportunity.deadline).toBe('');
    expect(opportunity.daysRemaining).toBe(0);
    expect(opportunity.estimatedValue).toBeUndefined();
  });

  it('handles vendor evaluation, rating revisions, audit logs, and feed items', async () => {
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Logs: {contextValue.auditLogs.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.vendorEvaluations.length).toBeGreaterThan(0));

    // 1. Add Vendor Evaluation Record
    const evalRecord: VendorEvaluationRecord = {
      id: 'eval-99',
      vendorId: 'v-001',
      vendorName: 'Apex Industrial Dynamics Pvt Ltd',
      contactPerson: 'Rajesh Nair',
      email: 'rajesh@apexindustrial.in',
      phone: '+91 98201 44820',
      category: 'Mechanical',
      submissionDate: '2026-08-29',
      status: 'PREFERRED ENTERPRISE SUPPLIER',
      overallScore: 95.0,
      systemAction: 'Promoted',
      moduleScores: {
        commercial: { score: 95, weightedScore: 23.75, maxScore: 25, weight: 25, remarks: 'Best' },
        technical: { score: 95, weightedScore: 14.25, maxScore: 15, weight: 15, remarks: 'High' },
        quality: { score: 95, weightedScore: 19.0, maxScore: 20, weight: 20, remarks: 'High' },
        delivery: { score: 95, weightedScore: 19.0, maxScore: 20, weight: 20, remarks: 'Fast delivery' },
        financial: { score: 90, weightedScore: 9.0, maxScore: 10, weight: 10, remarks: 'Strong' },
        governance: { score: 95, weightedScore: 9.5, maxScore: 10, weight: 10, remarks: 'Compliant' },
      },
      documents: [
        { id: 'd1', name: 'Cert.pdf', type: 'Quality', uploadDate: '2026-08-29', verified: true, status: 'Verified' },
      ],
    };

    await act(async () => {
      const saved = await contextValue.addVendorEvaluation(evalRecord);
      expect(saved).toBe(true);
      contextValue.openVendorEvaluationSummary(evalRecord);
    });
    expect(contextValue.evaluationModalOpen).toBe(true);

    // Failure paths: the caller must learn a submission was NOT saved,
    // whether the request itself failed or the server reported success:false.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) });
    await act(async () => {
      const saved = await contextValue.addVendorEvaluation({ ...evalRecord, id: 'eval-fail-1' });
      expect(saved).toBe(false);
    });

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false, error: 'Rejected' }) });
    await act(async () => {
      const saved = await contextValue.addVendorEvaluation({ ...evalRecord, id: 'eval-fail-2' });
      expect(saved).toBe(false);
    });

    // 2. Revise Vendor Rating (preferred, conditional, disqualified, and unknown vendor).
    // reviseVendorRating awaits the real POST /api/vendors/:id/rating-revision and
    // uses the server's response as the source of truth, so each call needs an
    // explicit mocked response shaped like the real endpoint's { success, data:
    // { revisionRecord, updatedVendor } } payload.
    const mockRevisionResponse = (overrides: Record<string, unknown> = {}) => ({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          revisionRecord: {
            id: `rev-${Date.now()}`,
            vendorId: 'v-001',
            vendorName: 'Apex Supplies Ltd.',
            buyerCompany: 'Larsen & Toubro Limited',
            buyerName: 'Vikram Malhotra',
            buyerEmail: 'buyer@procucev.com',
            timestamp: new Date().toISOString(),
            qualityScore: 92,
            costScore: 94,
            deliveryScore: 90,
            buyerAverage: 92,
            previousScore: 85,
            newCompositeScore: 90,
            previousRating: 4.3,
            newRating: 4.5,
            remarks: 'Excellent quality performance',
            emailDispatched: true,
            shaSignature: 'sha256-test',
            ...overrides,
          },
          updatedVendor: { id: 'v-001', score: 90, rating: 4.5 },
        },
      }),
    });

    let revision1: any;
    await act(async () => {
      mockFetch.mockResolvedValueOnce(mockRevisionResponse());
      revision1 = await contextValue.reviseVendorRating('v-001', 92, 94, 90, 'Excellent quality performance');
      contextValue.openRatingRevisionEmailModal(revision1);

      mockFetch.mockResolvedValueOnce(mockRevisionResponse({ newCompositeScore: 65, remarks: 'Conditional review' }));
      const revision2 = await contextValue.reviseVendorRating('v-001', 65, 70, 60, 'Conditional review');
      expect(revision2.newCompositeScore).toBeDefined();

      mockFetch.mockResolvedValueOnce(
        mockRevisionResponse({ newCompositeScore: 40, remarks: 'Disqualified due to performance' })
      );
      const revision3 = await contextValue.reviseVendorRating('v-001', 40, 45, 40, 'Disqualified due to performance');
      expect(revision3.newCompositeScore).toBeDefined();

      // Revise with empty remarks and unknown vendor
      mockFetch.mockResolvedValueOnce(mockRevisionResponse({ vendorId: 'unknown-vendor-id', remarks: '' }));
      await contextValue.reviseVendorRating('unknown-vendor-id', 80, 80, 80, '');
      // Revise vendor with score 0
      mockFetch.mockResolvedValueOnce(mockRevisionResponse({ vendorId: 'v-003' }));
      await contextValue.reviseVendorRating('v-003', 70, 70, 70, 'Revised score 0 vendor');

      // Revise synthetic master vendor with vendorDetails and synthetic hints
      mockFetch.mockResolvedValueOnce(
        mockRevisionResponse({
          vendorId: 'v-master-vmr-f43a98f1-33a4-4bbc-9364-754414c99da0',
          vendorName: 'Srinu Solutions Pvt LTD',
          newRating: 3.9,
          newCompositeScore: 78,
        })
      );
      const syntheticRevision = await contextValue.reviseVendorRating(
        'v-master-vmr-f43a98f1-33a4-4bbc-9364-754414c99da0',
        81,
        83,
        71,
        'Overall performance is satisfactory',
        {
          id: 'v-master-vmr-f43a98f1-33a4-4bbc-9364-754414c99da0',
          name: 'Srinu Solutions Pvt LTD',
          email: 'srinivas.mukku@procucev.com',
          majorCategory: 'Motors',
        }
      );
      expect(syntheticRevision).toBeDefined();
      expect(syntheticRevision.newRating).toBe(3.9);
    });
    expect(contextValue.ratingRevisionEmailModalOpen).toBe(true);

    // Failure paths: the caller must learn a revision was NOT saved, whether the
    // request itself failed or the server reported success:false.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) });
    await act(async () => {
      const saved = await contextValue.reviseVendorRating('v-001', 50, 50, 50, 'Network failure case');
      expect(saved).toBeNull();
    });

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false, error: 'Rejected' }) });
    await act(async () => {
      const saved = await contextValue.reviseVendorRating('v-001', 50, 50, 50, 'Rejected case');
      expect(saved).toBeNull();
    });

    // Request Vendor Evaluation
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, message: 'Evaluation request sent' }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001', 'Please submit performance form');
      expect(res.success).toBe(true);
    });

    // Request Vendor Evaluation returns a saved evaluation and sends no new request
    const savedForRequest: VendorEvaluationRecord = { ...evalRecord, id: 'eval-saved-for-request', overallScore: 81 };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        message: 'A saved evaluation already exists.',
        evaluationExists: true,
        data: { evaluation: savedForRequest },
      }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res).toEqual({
        success: true,
        message: 'A saved evaluation already exists.',
        evaluationExists: true,
        evaluation: savedForRequest,
      });
    });
    expect(contextValue.vendorEvaluations[0]).toEqual(savedForRequest);
    expect(contextValue.toastMessage).toEqual(
      expect.objectContaining({ title: UI_STRINGS.vendorEvaluationRequest.existingTitle, type: 'info' })
    );

    // fetchVendorEvaluation: blank input, local matches by id and by name, and the database fallback
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('')).toBeNull();
      expect(await contextValue.fetchVendorEvaluation('V-001')).toEqual(savedForRequest);
      expect(await contextValue.fetchVendorEvaluation('apex industrial dynamics pvt ltd')).toEqual(savedForRequest);
    });

    // refreshEvaluationQuota: success, non-ok, and network error
    const sampleQuota = {
      effectiveMode: 'mode_1' as const,
      subscriptionActive: true,
      monthlyLimit: 10,
      used: 3,
      remaining: 7,
      canEvaluate: true,
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: sampleQuota }),
    });
    await act(async () => {
      const q = await contextValue.refreshEvaluationQuota?.();
      expect(q).toEqual(sampleQuota);
    });
    expect(contextValue.evaluationQuota).toEqual(sampleQuota);

    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => null });
    await act(async () => {
      expect(await contextValue.refreshEvaluationQuota?.()).toBeNull();
    });

    mockFetch.mockRejectedValueOnce(new Error('quota network fail'));
    await act(async () => {
      expect(await contextValue.refreshEvaluationQuota?.()).toBeNull();
    });

    // fetchVendorEvaluation: 403 SUBSCRIPTION_REQUIRED sets evaluationAccessError and quota
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        code: 'SUBSCRIPTION_REQUIRED',
        error: 'Active subscription required',
        quota: { ...sampleQuota, effectiveMode: 'mode_0', subscriptionActive: false, monthlyLimit: 0, canEvaluate: false },
      }),
    });
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('v-001')).toBeNull();
    });
    expect(contextValue.evaluationAccessError).toEqual({
      code: 'SUBSCRIPTION_REQUIRED',
      error: 'Active subscription required',
    });

    // fetchVendorEvaluation: 403 VENDOR_NOT_OWNED does NOT poison global evaluationAccessError
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({
        success: false,
        code: 'VENDOR_NOT_OWNED',
        error: 'You can only evaluate vendors belonging to your organization.',
      }),
    });
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('v-other-org')).toBeNull();
    });
    expect(contextValue.evaluationAccessError).toEqual({
      code: 'SUBSCRIPTION_REQUIRED',
      error: 'Active subscription required',
    });

    // fetchVendorEvaluation: 200 with quota clears evaluationAccessError
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: [savedForRequest],
        quota: sampleQuota,
      }),
    });
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('v-001')).toEqual(savedForRequest);
    });
    expect(contextValue.evaluationAccessError).toBeNull();

    // requestVendorEvaluation: 429 EVALUATION_QUOTA_EXCEEDED updates quota and returns code
    const exhaustedQuota = { ...sampleQuota, used: 10, remaining: 0 };
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 429,
      json: async () => ({
        success: false,
        code: 'EVALUATION_QUOTA_EXCEEDED',
        error: 'Monthly vendor evaluation limit reached (10/10).',
        quota: exhaustedQuota,
      }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res.success).toBe(false);
      expect(res.code).toBe('EVALUATION_QUOTA_EXCEEDED');
      expect(res.quota).toEqual(exhaustedQuota);
    });

    // requestVendorEvaluation: evaluationExists with quota
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        message: 'Existing',
        evaluationExists: true,
        data: { evaluation: savedForRequest },
        quota: sampleQuota,
      }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res.quota).toEqual(sampleQuota);
    });

    // reviseVendorRating: 200 with quota updates evaluationQuota
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          revisionRecord: { id: 'rev-q1', newRating: 4.5, qualityScore: 90, costScore: 90, deliveryScore: 90, remarks: 'Good' },
          updatedVendor: { id: 'v-001', rating: 4.5, score: 90 },
        },
        quota: sampleQuota,
      }),
    });
    await act(async () => {
      const rev = await contextValue.reviseVendorRating('v-001', 90, 90, 90, 'Good');
      expect(rev).not.toBeNull();
    });
    expect(contextValue.evaluationQuota).toEqual(sampleQuota);
    const remoteEvaluation: VendorEvaluationRecord = {
      ...evalRecord,
      id: 'eval-remote-404',
      vendorId: 'v-404',
      vendorName: 'Remote Supplier',
      overallScore: 66,
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: [remoteEvaluation] }),
    });
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('v-404')).toEqual(remoteEvaluation);
    });
    expect(contextValue.vendorEvaluations[0]).toEqual(remoteEvaluation);

    // Database responses without a usable scored record return null
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false }) });
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false, data: [] }) });
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: [{ id: 'eval-unscored', vendorId: 'v-405' }] }),
    });
    mockFetch.mockRejectedValueOnce(new Error('network down'));
    await act(async () => {
      expect(await contextValue.fetchVendorEvaluation('v-405')).toBeNull();
      expect(await contextValue.fetchVendorEvaluation('v-405')).toBeNull();
      expect(await contextValue.fetchVendorEvaluation('v-405')).toBeNull();
      expect(await contextValue.fetchVendorEvaluation('v-405')).toBeNull();
    });

    // A request failure with no server message or error object uses the UI string fallbacks
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false }) });
    mockFetch.mockRejectedValueOnce({});
    await act(async () => {
      const failed = await contextValue.requestVendorEvaluation('v-001');
      expect(failed).toEqual({ success: false, message: UI_STRINGS.vendorEvaluationRequest.requestFailedFallback });
      const unreachable = await contextValue.requestVendorEvaluation('v-001');
      expect(unreachable).toEqual({ success: false, message: undefined });
    });

    // A request the server sent takes its time, status and buyer from the server's record
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        message: 'Evaluation request sent',
        data: {
          vendorId: 'v-001',
          evaluationRequested: true,
          evaluationRequestedAt: '2026-11-14T06:00:00.000Z',
          evaluationRequestedBy: 'Server Buyer Ltd',
          status: 'PENDING EVALUATION',
        },
      }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res).toEqual({ success: true, message: 'Evaluation request sent' });
    });
    expect(contextValue.buyerVendors.find((v: { id: string }) => v.id === 'v-001')).toEqual(
      expect.objectContaining({
        evaluationRequested: true,
        evaluationRequestedAt: '2026-11-14T06:00:00.000Z',
        evaluationRequestedBy: 'Server Buyer Ltd',
        status: 'PENDING EVALUATION',
      })
    );

    // A supplier the server does not hold for this buyer gets the not-found message and the next step
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: 'Vendor with ID v-001 not found.' }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res).toEqual({ success: false, message: UI_STRINGS.vendorEvaluationRequest.vendorNotFoundBody });
    });
    expect(contextValue.toastMessage).toEqual(
      expect.objectContaining({ title: UI_STRINGS.vendorEvaluationRequest.vendorNotFoundTitle, type: 'warning' })
    );

    // Request evaluation for non-existent vendor
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('nonexistent-vendor');
      expect(res.success).toBe(false);
    });

    // Request evaluation failure response from server
    mockFetch.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ success: false, error: 'Internal failure' }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-001');
      expect(res.success).toBe(false);
    });

    // Synthetic v-master-* supplier sends email/name hints and stores the promoted vendor id on success
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        message: 'Evaluation request sent',
        data: {
          vendorId: 'v-ingest-promoted-9',
          evaluationRequested: true,
          evaluationRequestedAt: '2026-11-16T10:00:00.000Z',
          evaluationRequestedBy: 'Veera solutions pvt ltd',
          status: 'PENDING EVALUATION',
        },
      }),
    });
    await act(async () => {
      const res = await contextValue.requestVendorEvaluation('v-master-rec-9', '', {
        id: 'v-master-rec-9',
        name: 'Govardhan Solutions pvt LTD',
        email: 'govardhan.kilari@procucev.com',
        contactPerson: 'Govardhan',
      });
      expect(res.success).toBe(true);
    });
    expect(
      contextValue.buyerVendors.find((v: { id: string }) => v.id === 'v-ingest-promoted-9')
    ).toEqual(
      expect.objectContaining({
        evaluationRequested: true,
        evaluationRequestedBy: 'Veera solutions pvt ltd',
      })
    );

    // 3. Add Audit Log & Feed Item across all role contexts and feed types
    // Audit events go to the frontend log. Feed entries stay in this session.
    await act(async () => {
      await contextValue.addAuditLog('Custom administrative policy update', 'RFQ-2026-001');
      await contextValue.addAuditLog('Userless log with buyer role');
      contextValue.setCurrentRole('category_manager');
      await contextValue.addAuditLog('Userless log with CM role');
      contextValue.setCurrentRole('vendor');
      await contextValue.addAuditLog('Userless log with vendor role');
      contextValue.setCurrentRole('admin');
      await contextValue.addAuditLog('Userless log with admin role');
      contextValue.setCurrentRole('buyer');

      // Feed items with implicit and explicit channels
      await contextValue.addFeedItem('Urgent Call Notification', 'Action required', 'call');
      await contextValue.addFeedItem('WhatsApp Alert', 'Dispatched WA', 'whatsapp');
      await contextValue.addFeedItem('SMS Alert', 'Dispatched SMS', 'sms');
      await contextValue.addFeedItem('Email Alert', 'Dispatched Email', 'email');
      await contextValue.addFeedItem('System Scoring', 'Evaluation done', 'system', 'RFQ-2026-001', 'Apex', 'system');
      await contextValue.addFeedItem('Plain Feed', 'Message only', 'system');
    });
    expect(logger.getLogs({ category: 'AUDIT_TRAIL' }).some((entry) => entry.message === 'Custom administrative policy update')).toBe(true);
    expect(logger.getLogs({ category: 'AUDIT_TRAIL' }).some((entry) => entry.message === 'Userless log with admin role')).toBe(true);
    expect(contextValue.auditLogs.some((l: any) => l.action === 'Custom administrative policy update')).toBe(false);
    expect(contextValue.aiFeed.some((item: any) => item.title === 'Urgent Call Notification')).toBe(true);

    // 4. Toast Notifications
    act(() => {
      contextValue.showToast('Test Toast', 'Description toast', 'success');
      contextValue.showToast('Default Info Toast', 'Default info description');
    });
    expect(contextValue.toastMessage).toEqual({
      title: 'Default Info Toast',
      description: 'Default info description',
      type: 'info',
    });
    act(() => {
      contextValue.dismissToast();
    });
    expect(contextValue.toastMessage).toBeNull();

    // 5. Process Historical Purchase Data (1_year, 2_years, 3_years). This now
    // awaits the real POST /api/buyer-accounts/historical-data and returns
    // whatever importedCount the server reports (dedup happens server-side),
    // so each call needs its own mocked response.
    const mockIngestResponse = (importedCount: number, summary = {}) => ({
      ok: true,
      status: 200,
      json: async () => ({ success: true, importedCount, period: '1_year', totalVendors: importedCount, ...summary }),
    });

    await act(async () => {
      mockFetch.mockResolvedValueOnce(mockIngestResponse(1, {
        mappedCount: 1,
        mappedEmailsSent: 0,
        mappedEmailsQueued: 1,
        unmappedCount: 0,
        unmappedEmailsSent: 0,
        unmappedEmailsQueued: 0,
      }));
      const processedCount1 = await contextValue.processHistoricalPurchaseData('1_year', [
        {
          id: 'h-0',
          companyName: 'One Year Vendor Ltd',
          contactPerson: 'Rohan Sen',
          email: 'rohan@oneyear.in',
          phone: '+91 98888 00000',
          address: 'Chennai',
          gstNumber: '33AAAAA1234A1Z1',
          hasPoHistory: true,
          categoriesMappedByBuyer: true,
          itemsSupplied: ['Pipes'],
          vendorRatingScore: 85,
          firstSetMajorCategory: 'Raw Materials',
          secondSetMinorCategories: ['Steel Pipes'],
        },
      ]);
      expect(processedCount1).toBe(1);

      mockFetch.mockResolvedValueOnce(mockIngestResponse(2));
      const processedCount2 = await contextValue.processHistoricalPurchaseData('2_years', [
        {
          id: 'h-1',
          companyName: 'Historical Steel Dynamics Ltd',
          contactPerson: 'Sanjay Gupta',
          email: 'sanjay@steel.in',
          phone: '+91 98888 11111',
          address: 'Mumbai, Maharashtra',
          gstNumber: '27AAAAA1234A1Z5',
          hasPoHistory: true,
          categoriesMappedByBuyer: true,
          itemsSupplied: ['Steel Plates'],
          vendorRatingScore: 75,
          firstSetMajorCategory: 'Raw Materials',
          secondSetMinorCategories: ['Steel Plates'],
        },
        {
          id: 'h-2',
          companyName: 'Uncategorized Vendor Ltd',
          contactPerson: 'Arun Varma',
          email: 'arun@uncat.in',
          phone: '+91 98888 22222',
          address: 'Delhi',
          gstNumber: '07AAAAA1234A1Z6',
          hasPoHistory: false,
          categoriesMappedByBuyer: false,
          itemsSupplied: [],
          firstSetMajorCategory: '',
          secondSetMinorCategories: [],
        },
      ]);
      expect(processedCount2).toBe(2);

      // Process 3_years with unmapped categories.
      mockFetch.mockResolvedValueOnce(mockIngestResponse(1, {
        mappedCount: 1,
        mappedEmailsSent: 0,
        mappedEmailsQueued: 1,
        unmappedCount: 0,
        unmappedEmailsSent: 0,
        unmappedEmailsQueued: 0,
      }));
      const processedCount3 = await contextValue.processHistoricalPurchaseData('3_years', [
        {
          id: 'h-3',
          companyName: 'Three Year Vendor Ltd',
          contactPerson: '',
          email: 'three@vendor.in',
          phone: '+91 98888 33333',
          address: 'Kolkata',
          gstNumber: '19AAAAA1234A1Z7',
          hasPoHistory: true,
          categoriesMappedByBuyer: true,
          itemsSupplied: ['Valves'],
          vendorRatingScore: undefined,
          firstSetMajorCategory: '',
          secondSetMinorCategories: [],
        },
      ]);
      expect(processedCount3).toBe(1);
    });
    expect(contextValue.lastIngestionSummary).toMatchObject({
      mappedEmailsSent: 0,
      mappedEmailsQueued: 1,
      unmappedEmailsQueued: 0,
    });

    // Failure paths: the caller must learn the import did NOT happen, whether
    // the request itself failed or the server reported success:false.
    mockFetch.mockResolvedValueOnce({ ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) });
    await act(async () => {
      const processedCount = await contextValue.processHistoricalPurchaseData('1_year', []);
      expect(processedCount).toBe(0);
    });

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: false, error: 'Rejected' }) });
    await act(async () => {
      const processedCount = await contextValue.processHistoricalPurchaseData('1_year', []);
      expect(processedCount).toBe(0);
    });

    mockFetch.mockRejectedValueOnce(new Error('Network down'));
    await act(async () => {
      const processedCount = await contextValue.processHistoricalPurchaseData('1_year', []);
      expect(processedCount).toBe(0);
    });
  });


  // A failed RFQ save used to be swallowed by an unawaited POST, leaving the RFQ on
  // screen as though it had been dispatched while the database held nothing. It now
  // rejects and adds nothing.
  it('rejects an RFQ save failure instead of showing an RFQ the database does not hold', async () => {
    mockFetch.mockRejectedValue(new Error('Background write failed'));
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div data-testid="count">{contextValue.rfqs.length}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );
    await waitFor(() => expect(contextValue.isLoadingDB).toBe(false));

    const before = contextValue.rfqs.length;

    await expect(
      contextValue.addNewRFQ({
        title: 'RFQ DB Fail',
        category: 'Mechanical',
        targetDeliveryDate: '2026-10-15',
        sourcingMode: 'mode_1',
        budget: 100000,
        extractedEntities: [],
      })
    ).rejects.toThrow();

    expect(contextValue.rfqs.length).toBe(before);
  });

  it('handles background DB write rejections cleanly without unhandled exceptions', async () => {
    mockFetch.mockRejectedValue(new Error('Background write failed'));
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Test</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => {
      expect(contextValue.isLoadingDB).toBe(false);
    });

    // Every request rejects. Each write must settle with its failure value and must not throw out of the act.
    await act(async () => {
      expect(await contextValue.addBuyerAccount({
        organizationName: 'Async Error Corp',
        industry: 'Testing',
        corporateEmail: 'err@procucev.com',
        contactPerson: 'Tester',
        phone: '+91 99999 99999',
        sourcingMode: 'mode_1',
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
        accountSource: 'direct_enterprise_signup',
      })).toBeNull();
      contextValue.updateBuyerAccount('buyer-acc-1', { industry: 'Heavy Testing' });
      expect(await contextValue.deleteBuyerAccount('buyer-acc-1')).toBe(false);
      expect(await contextValue.reviseVendorRating('v-1', 85, 85, 85, 'Revision DB failure')).toBeNull();
      await contextValue.addAuditLog('Action with rejected DB');
      await contextValue.addFeedItem('Feed with rejected DB', 'msg', 'system');
      const evalSaved = await contextValue.addVendorEvaluation({
        id: 'eval-err',
        vendorId: 'v-err',
        vendorName: 'Error Vendor',
        contactPerson: 'Tester',
        email: 'err@vendor.com',
        phone: '+91 99999 99999',
        category: 'Test',
        submissionDate: '2026-08-29',
        status: 'PREFERRED ENTERPRISE SUPPLIER',
        overallScore: 80,
        systemAction: 'None',
        moduleScores: {
          commercial: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
          technical: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
          quality: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
          delivery: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
          financial: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
          governance: { score: 20, weightedScore: 20, maxScore: 25, weight: 25, remarks: '' },
        },
        documents: [],
      });
      expect(evalSaved).toBe(false);
    });
  });

  it('resolves activeBuyerAccount from the real identity-schema endpoint on session change, with no fallback on failure', async () => {
    // The signed-in buyer's account is resolved via GET /api/buyer-accounts/active
    // (buyerAccountResolver on the backend) rather than matching session email
    // against the bootstrap-hydrated buyerAccounts array — that match was never
    // reliable since the shared identity schema has no unique index on email.
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { id: 'buyer-acc-99', organizationName: 'Session Matched Org', corporateEmail: 'pub@procucev.com' },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });

    authClient.setSession(
      { id: 'u-1', email: 'pub@procucev.com', name: 'Test User', role: 'buyer', orgId: 'org-1', orgName: 'Test Org' },
      'test-token'
    );

    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Test</div>;
    };
    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('buyer-acc-99'));

    // A failed lookup clears it rather than falling back to any previous or
    // fabricated value — showing another organisation's account is the bug
    // this design replaced.
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({ ok: true, json: async () => ({ success: false, error: 'not linked' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    authClient.setSession(
      { id: 'u-2', email: 'other@procucev.com', name: 'Other User', role: 'buyer', orgId: 'org-2', orgName: 'Other Org' },
      'other-token'
    );
    await act(async () => {
      await contextValue.setCurrentUserSession({ id: 'u-2', email: 'other@procucev.com', name: 'Other User', role: 'buyer', orgId: 'org-2', orgName: 'Other Org' });
    });

    await waitFor(() => expect(contextValue.activeBuyerAccount).toBeNull());
    expect(logger.getLogs({ category: 'BUYER_ACCOUNT' }).some((entry) =>
      entry.message === 'Active buyer account lookup returned no linked account'
    )).toBe(true);
    authClient.setSession(null);
  });

  it('logs active buyer account HTTP, parsing, and transport failures', async () => {
    authClient.setSession(
      { id: 'account-error-user', email: 'buyer@procucev.com', name: 'Test User', role: 'buyer', orgId: 'org-1', orgName: 'Test Org' },
      'account-error-token'
    );
    const account = { id: 'account-error-1', organizationName: 'Account Error Org' };
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => ({ success: true, data: account }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });

    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Test</div>;
    };
    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('account-error-1'));

    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({ ok: false, status: 503, statusText: 'Service Unavailable' });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    await act(async () => contextValue.refreshActiveBuyerAccount());
    expect(contextValue.activeBuyerAccount).toBeNull();
    expect(logger.getLogs({ category: 'BUYER_ACCOUNT' }).some((entry) =>
      entry.message === 'Active buyer account lookup failed' && entry.metadata?.status === 503
    )).toBe(true);

    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => { throw new SyntaxError('invalid JSON'); } });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    await act(async () => contextValue.refreshActiveBuyerAccount());
    expect(logger.getLogs({ category: 'BUYER_ACCOUNT' }).some((entry) =>
      entry.message === 'Active buyer account refresh failed' && entry.metadata?.error instanceof SyntaxError
    )).toBe(true);

    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.reject(new TypeError('network unavailable'));
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    await act(async () => contextValue.refreshActiveBuyerAccount());
    expect(logger.getLogs({ category: 'BUYER_ACCOUNT' }).some((entry) =>
      entry.message === 'Active buyer account refresh failed' && entry.metadata?.error instanceof TypeError
    )).toBe(true);

    // Aborted fetches do not spam ERROR telemetry logs
    logger.clearLogs();
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      if (typeof url === 'string' && url.includes('/api/bootstrap')) {
        return Promise.reject(new DOMException('Aborted', 'AbortError'));
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    await act(async () => contextValue.refreshActiveBuyerAccount());
    await act(async () => contextValue.refreshFromDB());
    expect(logger.getLogs({ level: 'ERROR', category: 'BUYER_ACCOUNT' })).toHaveLength(0);
    expect(logger.getLogs({ level: 'ERROR', category: 'REFERENCE_DATA' })).toHaveLength(0);

    // 401 session expiration logs WARN (not ERROR) and clears local session/login state
    logger.clearLogs();
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        return Promise.resolve({ ok: false, status: 401, statusText: 'Unauthorized' });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });
    await act(async () => contextValue.refreshActiveBuyerAccount());
    expect(logger.getLogs({ level: 'ERROR', category: 'BUYER_ACCOUNT' })).toHaveLength(0);
    expect(logger.getLogs({ level: 'WARN', category: 'BUYER_ACCOUNT' }).some((entry) =>
      entry.message === 'Active buyer account lookup skipped because the session expired'
    )).toBe(true);
    expect(authClient.getToken()).toBeNull();
    expect(contextValue.isLoggedIn).toBe(false);

    authClient.setSession(null);
  });

  it('ignores a delayed active account response after the signed-in user changes', async () => {
    const firstUser: UserSession = { id: 'first-user', email: 'first@procucev.com', name: 'First User', role: 'buyer', orgId: 'org-1', orgName: 'First Org' };
    const secondUser: UserSession = { id: 'second-user', email: 'second@procucev.com', name: 'Second User', role: 'buyer', orgId: 'org-2', orgName: 'Second Org' };
    const firstAccount = { id: 'first-account', organizationName: 'First Org' };
    const secondAccount = { id: 'second-account', organizationName: 'Second Org' };
    authClient.setSession(firstUser, 'first-token');
    let holdNextLookup = false;
    let releaseHeldLookup: ((response: Response) => void) | null = null;
    mockFetch.mockImplementation((url: string) => {
      if (typeof url === 'string' && url.includes('/api/buyer-accounts/active')) {
        if (holdNextLookup) {
          holdNextLookup = false;
          return new Promise<Response>((resolve) => {
            releaseHeldLookup = resolve;
          });
        }
        const data = authClient.getToken() === 'second-token' ? secondAccount : firstAccount;
        return Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => ({ success: true, data }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    });

    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>Test</div>;
    };
    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('first-account'));

    holdNextLookup = true;
    const previousUserRequest = contextValue.refreshActiveBuyerAccount();
    await waitFor(() => expect(releaseHeldLookup).toBeInstanceOf(Function));
    await act(async () => {
      authClient.setSession(secondUser, 'second-token');
      contextValue.setCurrentUserSession(secondUser);
    });
    await waitFor(() => expect(contextValue.activeBuyerAccount?.id).toBe('second-account'));

    await act(async () => {
      releaseHeldLookup?.({
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ success: true, data: firstAccount }),
      } as Response);
      await previousUserRequest;
    });
    expect(contextValue.activeBuyerAccount?.id).toBe('second-account');
    authClient.setSession(null);
  });

  it('handles error gracefully when refreshFromDB fetch fails or returns false', async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: false }),
    });
    let contextValue: any;
    const Consumer = () => {
      contextValue = useApp();
      return <div>DB: {contextValue.dbConnected ? 'ok' : 'failed'}</div>;
    };

    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );

    await waitFor(() => {
      expect(contextValue.isLoadingDB).toBe(false);
    });
    expect(contextValue.dbConnected).toBe(false);
  });
});

// ==============================================================================
// EDITING, ADOPTING AND DELETING AN RFQ
// ==============================================================================
// All three only touch local state once the API has confirmed. The alternative —
// patching state from the request and hoping the two agree — is the failure the
// RFQ create path already had: the browser and the database ended up holding
// different records for the same RFQ.
// ==============================================================================

describe('lib/store.tsx - RFQ edit and delete', () => {
  // Given an explicit rfqNumber. The shared fixture above has none, and every
  // assertion here turns on matching that number — without one the store would be
  // comparing undefined to undefined and the tests would pass regardless.
  const STORED = {
    ...(STORE_RFQ_FIXTURES[0] as unknown as RFQItem),
    id: 'rfq-1',
    rfqNumber: 'RFQ260409000512',
  } as RFQItem;

  /**
   * Serve the RFQ list, then answer PUT and DELETE however the test asks.
   * The list is served first so the store has a row to act on.
   */
  function serveRFQs(
    handlers: {
      put?: (body: unknown) => { status: number; body: unknown };
      del?: () => { status: number; body: unknown };
      /** The free-tier balance the server holds for the signed-in buyer's account. */
      balance?: { remaining: number };
    } = {}
  ) {
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
      const isRfqEndpoint = typeof url === 'string' && /\/api\/rfqs/.test(url);

      if (isRfqEndpoint && init?.method === 'PUT') {
        const answer = handlers.put
          ? handlers.put(JSON.parse(init.body || '{}'))
          : { status: 200, body: { success: true, data: { ...STORED, title: 'Revised title' } } };
        return Promise.resolve({
          ok: answer.status >= 200 && answer.status < 300,
          status: answer.status,
          json: async () => answer.body,
        });
      }

      if (isRfqEndpoint && init?.method === 'DELETE') {
        const answer = handlers.del
          ? handlers.del()
          : { status: 200, body: { success: true, data: { rfqNumber: STORED.rfqNumber } } };
        return Promise.resolve({
          ok: answer.status >= 200 && answer.status < 300,
          status: answer.status,
          json: async () => answer.body,
        });
      }

      // The signed-in buyer's account, with the free-tier balance the server holds for it.
      if (url === '/api/buyer-accounts/active') {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'buyer-acc-1',
              organizationName: 'Test Buyer Org',
              sourcingMode: 'mode_1',
              subscriptionPlan: 'free_trial',
              remainingFreeRFQs: handlers.balance?.remaining ?? 5,
            },
          }),
        });
      }

      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          /\/api\/rfqs(\?|$)/.test(String(url))
            ? { success: true, data: [STORED] }
            : { success: true, data: {} },
      });
    });
  }

  /** Mount the provider and wait for the RFQ list to arrive. */
  async function mountStore() {
    // refreshRFQs clears the list (and never calls fetchRFQList) when there is
    // no token, so a session must exist before mounting.
    authClient.setSession(
      { id: 'usr-buyer-001', email: 'buyer@procucev.com', name: 'Test Buyer', role: 'buyer', orgId: 'org-buyer-01', orgName: 'Test Buyer Org' },
      'test-session-token'
    );
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let ctx: any;
    const Consumer = () => {
      ctx = useApp();
      return <div data-testid="rfq-count">{ctx.rfqs.length}</div>;
    };
    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );
    await waitFor(() => expect(screen.getByTestId('rfq-count')).toHaveTextContent('1'));
    return () => ctx;
  }

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('updateRFQ', () => {
    it('adopts the record the API stored, not the change that was sent', async () => {
      serveRFQs({
        put: () => ({
          status: 200,
          // Deliberately different from what the caller sent: the response wins.
          body: { success: true, data: { ...STORED, title: 'What the database holds' } },
        }),
      });
      const ctx = await mountStore();

      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { title: 'What the caller sent' });
      });

      expect(ctx().rfqs[0].title).toBe('What the database holds');
    });

    it('sends only the fields it was given', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { status: 'In Evaluation' });
      });

      const put = mockFetch.mock.calls.find((call) => call[1]?.method === 'PUT');
      expect(JSON.parse(put?.[1].body)).toEqual({ status: 'In Evaluation' });
    });

    it('reports the edit on screen and in the audit log', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { title: 'Revised title' });
      });

      expect(ctx().toastMessage?.title).toBe(UI_STRINGS.rfqEdit.savedTitle);
      await waitFor(() => expect(logger.getLogs({ category: 'AUDIT_TRAIL' }).some((entry) => entry.message.includes('Edited'))).toBe(true));
    });

    it('keeps the vendor opportunity for that RFQ in step', async () => {
      serveRFQs({
        put: () => ({
          status: 200,
          body: { success: true, data: { ...STORED, title: 'Renamed for vendors' } },
        }),
      });
      const ctx = await mountStore();

      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { title: 'Renamed for vendors' });
      });

      const opp = ctx().vendorOpportunities.find(
        (o: { rfqNumber: string }) => o.rfqNumber === STORED.rfqNumber
      );
      expect(opp.title).toBe('Renamed for vendors');
    });

    // A screen already holding this RFQ would otherwise show the pre-edit terms.
    it('refreshes a selection pointing at the edited RFQ', async () => {
      serveRFQs({
        put: () => ({
          status: 200,
          body: { success: true, data: { ...STORED, title: 'Refreshed selection' } },
        }),
      });
      const ctx = await mountStore();

      await act(async () => {
        ctx().setSelectedRFQForMatrix(STORED);
        ctx().openRFQDeepDive(STORED);
      });
      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { title: 'Refreshed selection' });
      });

      expect(ctx().selectedRFQForMatrix.title).toBe('Refreshed selection');
      expect(ctx().selectedRFQForDeepDive.title).toBe('Refreshed selection');
    });

    it('leaves an unrelated selection alone', async () => {
      serveRFQs();
      const other = { ...STORED, id: 'other', rfqNumber: 'RFQ-OTHER' } as RFQItem;
      const ctx = await mountStore();

      await act(async () => {
        ctx().setSelectedRFQForMatrix(other);
      });
      await act(async () => {
        await ctx().updateRFQ(STORED.rfqNumber, { title: 'Revised title' });
      });

      expect(ctx().selectedRFQForMatrix.rfqNumber).toBe('RFQ-OTHER');
    });

    // A rejected edit must not leave the dashboard showing a change the database
    // does not hold.
    it('throws and changes nothing when the API rejects the edit', async () => {
      serveRFQs({ put: () => ({ status: 500, body: { error: 'Database unavailable.' } }) });
      const ctx = await mountStore();

      await act(async () => {
        await expect(ctx().updateRFQ(STORED.rfqNumber, { title: 'Revised title' })).rejects.toThrow(
          'Database unavailable.'
        );
      });

      expect(ctx().rfqs[0].title).toBe(STORED.title);
      expect(ctx().toastMessage?.title).toBe(UI_STRINGS.rfqEdit.saveFailedTitle);
    });

    it('throws when the RFQ belongs to another organisation', async () => {
      serveRFQs({ put: () => ({ status: 404, body: { error: 'Not found under your organisation.' } }) });
      const ctx = await mountStore();

      await act(async () => {
        await expect(ctx().updateRFQ('RFQ-SOMEONE-ELSE', { title: 'Rewritten' })).rejects.toThrow(
          'Not found under your organisation.'
        );
      });

      expect(ctx().rfqs).toHaveLength(1);
    });
  });

  describe('deleteRFQ', () => {
    it('drops the RFQ from every list once the API confirms', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        await ctx().deleteRFQ(STORED.rfqNumber);
      });

      expect(ctx().rfqs).toHaveLength(0);
      expect(
        ctx().vendorOpportunities.some((o: { rfqNumber: string }) => o.rfqNumber === STORED.rfqNumber)
      ).toBe(false);
    });

    it('reports the deletion on screen and in the audit log', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        await ctx().deleteRFQ(STORED.rfqNumber);
      });

      expect(ctx().toastMessage?.title).toBe(UI_STRINGS.rfqEdit.deletedTitle);
      await waitFor(() => expect(logger.getLogs({ category: 'AUDIT_TRAIL' }).some((entry) => entry.message.includes('Deleted'))).toBe(true));
    });

    // A selection pointing at a deleted record would render a stale RFQ.
    it('clears a selection pointing at the deleted RFQ', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        ctx().setSelectedRFQForMatrix(STORED);
        ctx().openRFQDeepDive(STORED);
      });
      await act(async () => {
        await ctx().deleteRFQ(STORED.rfqNumber);
      });

      expect(ctx().selectedRFQForMatrix).toBeNull();
      expect(ctx().selectedRFQForDeepDive).toBeNull();
    });

    it('leaves an unrelated selection alone', async () => {
      serveRFQs();
      const other = { ...STORED, id: 'other', rfqNumber: 'RFQ-OTHER' } as RFQItem;
      const ctx = await mountStore();

      await act(async () => {
        ctx().setSelectedRFQForMatrix(other);
      });
      await act(async () => {
        await ctx().deleteRFQ(STORED.rfqNumber);
      });

      expect(ctx().selectedRFQForMatrix.rfqNumber).toBe('RFQ-OTHER');
    });

    // Removing the row anyway would hide a record the database still holds.
    it('throws and keeps the row when the API refuses', async () => {
      serveRFQs({ del: () => ({ status: 500, body: { error: 'Delete failed.' } }) });
      const ctx = await mountStore();

      await act(async () => {
        await expect(ctx().deleteRFQ(STORED.rfqNumber)).rejects.toThrow('Delete failed.');
      });

      expect(ctx().rfqs).toHaveLength(1);
      expect(ctx().toastMessage?.title).toBe(UI_STRINGS.rfqEdit.deleteFailedTitle);
    });

    // The API echoes the number it removed, which is what the store drops.
    it('drops the row the API named rather than the identifier it was given', async () => {
      serveRFQs({
        del: () => ({ status: 200, body: { success: true, data: { rfqNumber: STORED.rfqNumber } } }),
      });
      const ctx = await mountStore();

      // Addressed by row id; the response names the RFQ number.
      await act(async () => {
        await ctx().deleteRFQ('rfq-1');
      });

      expect(ctx().rfqs).toHaveLength(0);
    });
  });

  describe('adoptCreatedRFQ', () => {
    it('takes a server-created RFQ into state and logs it', async () => {
      serveRFQs();
      const ctx = await mountStore();
      const created = { ...STORED, id: '99', rfqNumber: 'RFQ260409000099' } as RFQItem;

      await act(async () => {
        ctx().adoptCreatedRFQ(created);
      });

      expect(ctx().rfqs[0].rfqNumber).toBe('RFQ260409000099');
      await waitFor(() => expect(logger.getLogs({ category: 'AUDIT_TRAIL' }).some((entry) => entry.message.includes('Created'))).toBe(true));
    });

    // A concurrent refresh must not leave two copies of one RFQ.
    it('replaces an existing entry with the same number', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await act(async () => {
        ctx().adoptCreatedRFQ({ ...STORED, title: 'Adopted again' } as RFQItem);
      });

      expect(ctx().rfqs).toHaveLength(1);
      expect(ctx().rfqs[0].title).toBe('Adopted again');
    });

    it('does not decrement the free balance locally, whatever the sourcing mode', async () => {
      serveRFQs();
      const ctx = await mountStore();

      await waitFor(() => expect(ctx().remainingFreeRFQs).toBe(5));

      // The balance comes from the server. Adopting an RFQ leaves the count where the server put it.
      const rfq1 = { ...STORED, id: '101', rfqNumber: 'RFQ260409000101', sourcingMode: 'mode_3' } as RFQItem;
      await act(async () => {
        ctx().adoptCreatedRFQ(rfq1);
      });
      expect(ctx().remainingFreeRFQs).toBe(5);

      const rfqV0 = { ...STORED, id: '103', rfqNumber: 'RFQ260409000103', sourcingMode: 'mode_0' } as RFQItem;
      await act(async () => {
        ctx().adoptCreatedRFQ(rfqV0);
      });
      expect(ctx().remainingFreeRFQs).toBe(5);
      expect(ctx().rfqs.map((r: RFQItem) => r.rfqNumber)).toEqual(
        expect.arrayContaining(['RFQ260409000101', 'RFQ260409000103'])
      );
    });

    it('adopts the balance the server reports with the created RFQ', async () => {
      const balance = { remaining: 5 };
      serveRFQs({ balance });
      const ctx = await mountStore();
      await waitFor(() => expect(ctx().remainingFreeRFQs).toBe(5));

      // The server stores the new balance with the RFQ, so a later account read returns the same figure.
      balance.remaining = 1;
      const rfqServer = { ...STORED, id: '104', rfqNumber: 'RFQ260409000104', sourcingMode: 'mode_1' } as RFQItem;
      await act(async () => {
        ctx().adoptCreatedRFQ(rfqServer, 1);
      });
      expect(ctx().remainingFreeRFQs).toBe(1);
      await waitFor(() => expect(ctx().activeBuyerAccount?.remainingFreeRFQs).toBe(1));
    });

    it('ignores a balance embedded in the RFQ record and keeps the server-loaded count', async () => {
      serveRFQs();
      const ctx = await mountStore();
      await waitFor(() => expect(ctx().remainingFreeRFQs).toBe(5));
      const rfqWithEmbeddedBalance = {
        ...STORED,
        id: '105',
        rfqNumber: 'RFQ260409000105',
        sourcingMode: 'mode_1',
        remainingFreeRFQs: 2,
      } as RFQItem;

      await act(async () => {
        ctx().adoptCreatedRFQ(rfqWithEmbeddedBalance);
      });

      expect(ctx().remainingFreeRFQs).toBe(5);
    });

    it('immediately refreshes activeBuyerAccount with cache: no-store after RFQ creation', async () => {
      const balance = { remaining: 5 };
      serveRFQs({ balance });
      const ctx = await mountStore();
      await waitFor(() => expect(ctx().remainingFreeRFQs).toBe(5));

      balance.remaining = 4;
      mockFetch.mockClear();
      const created = { ...STORED, id: '106', rfqNumber: 'RFQ260409000106', sourcingMode: 'mode_2' } as RFQItem;
      await act(async () => {
        ctx().adoptCreatedRFQ(created, 4);
      });

      await waitFor(() => {
        const activeAccountCalls = mockFetch.mock.calls.filter(([u]) => u === '/api/buyer-accounts/active');
        expect(activeAccountCalls.length).toBeGreaterThanOrEqual(1);
        expect(activeAccountCalls[activeAccountCalls.length - 1][1]).toEqual(
          expect.objectContaining({ cache: 'no-store' })
        );
      });
      expect(ctx().remainingFreeRFQs).toBe(4);
      expect(ctx().activeBuyerAccount?.remainingFreeRFQs).toBe(4);
    });
  });
});

// ==============================================================================
// MULTI-CHANNEL CHASER TELEMETRY
// ==============================================================================
// These branches only run for an RFQ that carries followUpData. The persisted
// mapper does not return that field, so they are unreachable through the API path
// today — but the chaser screens still read them, and an RFQ that does carry the
// block has to be updated correctly rather than silently ignored.
// ==============================================================================

describe('lib/store.tsx - channel chasers and bids', () => {
  const VENDOR = 'Apex Supplies Ltd.';
  const OTHER_VENDOR = 'Global Valve Systems Ltd';

  /** An RFQ with outreach telemetry, which is what these paths act on. */
  const withTelemetry = () =>
    ({
      ...(STORE_RFQ_FIXTURES[0] as unknown as RFQItem),
      id: 'rfq-chase',
      rfqNumber: 'RFQ260409000900',
    }) as RFQItem;

  function serve(rfq: RFQItem) {
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () =>
          /\/api\/rfqs(\?|$)/.test(String(url))
            ? { success: true, data: [rfq] }
            : { success: true, data: {} },
      })
    );
  }

  async function mountStore(rfq: RFQItem = withTelemetry()) {
    // refreshRFQs clears the list (and never calls fetchRFQList) when there is
    // no token, so a session must exist before mounting for the fixture below
    // to actually be fetched and hydrated.
    authClient.setSession(
      { id: 'usr-buyer-001', email: 'buyer@procucev.com', name: 'Test Buyer', role: 'buyer', orgId: 'org-buyer-01', orgName: 'Test Buyer Org' },
      'test-session-token'
    );
    serve(rfq);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let ctx: any;
    const Consumer = () => {
      ctx = useApp();
      return <div data-testid="rfq-count">{ctx.rfqs.length}</div>;
    };
    render(
      <AppProvider>
        <Consumer />
      </AppProvider>
    );
    await waitFor(() => expect(screen.getByTestId('rfq-count')).toHaveTextContent('1'));
    return () => ctx;
  }

  /** The telemetry record for one vendor on the first RFQ. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const vendorRecord = (ctx: () => any, name = VENDOR) =>
    ctx().rfqs[0].followUpData.vendors.find(
      (v: { vendorName: string }) => v.vendorName === name
    );

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('triggerChannelChaser — single-vendor call', () => {
    /** Buyers and category managers may place calls; most tests here sign in as a category manager. */
    async function mountAsCategoryManager() {
      const ctx = await mountStore();
      await act(async () => { ctx().setCurrentRole('category_manager'); });
      return ctx;
    }

    const callRequests = () =>
      mockFetch.mock.calls.filter(([url]) => String(url).includes('/call-vendor'));

    /** Serves the RFQ list as usual and answers the call-vendor POST with `reply`. */
    function serveCall(rfq: RFQItem, reply: () => Promise<unknown>) {
      mockFetch.mockImplementation((url: string) => {
        if (String(url).includes('/call-vendor')) return reply();
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => (/\/api\/rfqs(\?|$)/.test(String(url)) ? { success: true, data: [rfq] } : { success: true, data: {} }),
        });
      });
    }

    it('asks the server to call the named vendor and reports the placed call', async () => {
      const ctx = await mountAsCategoryManager();
      serveCall(withTelemetry(), () => Promise.resolve({
        ok: true, status: 200, json: async () => ({ success: true, campaignId: 'C-1', vendorName: 'Apex Supplies' }),
      }));
      let placed: boolean | undefined;

      await act(async () => {
        placed = await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR, 'script');
      });

      expect(placed).toBe(true);
      const [url, init] = callRequests()[0];
      expect(url).toBe('/api/rfqs/RFQ260409000900/call-vendor');
      expect(init.method).toBe('POST');
      expect(JSON.parse(init.body)).toEqual({ vendorName: VENDOR });
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callPlacedTitle);
      expect(ctx().toastMessage?.description).toContain('Apex Supplies');
    });

    it('names the requested vendor when the server does not echo one, and can stay silent', async () => {
      const ctx = await mountAsCategoryManager();
      serveCall(withTelemetry(), () => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }));

      await act(async () => {
        await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });
      expect(ctx().toastMessage?.description).toContain(VENDOR);

      const before = ctx().toastMessage;
      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR, undefined, true)).toBe(true);
      });
      expect(ctx().toastMessage).toBe(before);
    });

    it('shows the server error when the call is refused', async () => {
      const ctx = await mountAsCategoryManager();
      serveCall(withTelemetry(), () => Promise.resolve({
        ok: false, status: 503, json: async () => ({ success: false, error: 'OBD voice calling gateway is not configured' }),
      }));

      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR)).toBe(false);
      });

      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callNotPlacedTitle);
      expect(ctx().toastMessage?.description).toBe('OBD voice calling gateway is not configured');
    });

    it('falls back to a generic message for an unreadable or unsuccessful reply, and stays silent when asked', async () => {
      const ctx = await mountAsCategoryManager();
      serveCall(withTelemetry(), () => Promise.resolve({ ok: true, status: 200, json: async () => { throw new Error('bad json'); } }));

      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR)).toBe(false);
      });
      expect(ctx().toastMessage?.description).toBe(STORE_MESSAGES.callRequestFailed);

      const before = ctx().toastMessage;
      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR, undefined, true)).toBe(false);
      });
      expect(ctx().toastMessage).toBe(before);
    });

    it('reports an unreachable server', async () => {
      const ctx = await mountAsCategoryManager();
      serveCall(withTelemetry(), () => Promise.reject(new Error('offline')));

      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR)).toBe(false);
      });
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callNotPlacedTitle);
      expect(ctx().toastMessage?.description).toBe(STORE_MESSAGES.chaserUnreachable);

      const before = ctx().toastMessage;
      await act(async () => {
        expect(await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR, undefined, true)).toBe(false);
      });
      expect(ctx().toastMessage).toBe(before);
    });

    it('shows the server message when the vendor was already called today', async () => {
      const ctx = await mountAsCategoryManager();
      const message = 'This vendor was already called today. The next call can be placed tomorrow.';
      serveCall(withTelemetry(), () => Promise.resolve({
        ok: false, status: 409, json: async () => ({ success: false, alreadyCalledToday: true, error: message }),
      }));
      let placed: boolean | undefined;

      await act(async () => {
        placed = await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      expect(placed).toBe(false);
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callNotPlacedTitle);
      expect(ctx().toastMessage?.description).toBe(message);
    });

    it('places the call for a buyer too', async () => {
      const ctx = await mountStore();
      serveCall(withTelemetry(), () => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }));
      let placed: boolean | undefined;

      await act(async () => {
        placed = await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      expect(placed).toBe(true);
      expect(callRequests()).toHaveLength(1);
    });

    it('places no call for another role: nothing is sent and the user is told who can call', async () => {
      const ctx = await mountStore();
      await act(async () => { ctx().setCurrentRole('admin'); });
      serveCall(withTelemetry(), () => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }));
      let placed: boolean | undefined;

      await act(async () => {
        placed = await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      expect(placed).toBe(false);
      expect(callRequests()).toHaveLength(0);
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callNotPlacedTitle);
      expect(ctx().toastMessage?.description).toBe(STORE_MESSAGES.callNotAllowed);
    });

    it.each(['Closed', 'Expired', 'PO Generated'])('places no call on a %s RFQ and says the RFQ is closed', async (status) => {
      const closedRfq = { ...withTelemetry(), status } as RFQItem;
      const ctx = await mountStore(closedRfq);
      serveCall(closedRfq, () => Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) }));
      let placed: boolean | undefined;

      await act(async () => {
        placed = await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      expect(placed).toBe(false);
      expect(callRequests()).toHaveLength(0);
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.callNotPlacedTitle);
      expect(ctx().toastMessage?.description).toBe(STORE_MESSAGES.callRfqClosed);
    });

    it('drops the call channel of a batch on a closed RFQ and still sends the others', async () => {
      const closedRfq = { ...withTelemetry(), status: 'Closed' } as RFQItem;
      const ctx = await mountStore(closedRfq);
      const bodies: string[] = [];
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (String(url).includes('/batch-chaser') && init?.method === 'POST') {
          bodies.push(String(init.body));
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, sentCount: 1, count: 1, results: [] }) });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => (/\/api\/rfqs(\?|$)/.test(String(url)) ? { success: true, data: [closedRfq] } : { success: true, data: {} }),
        });
      });

      await act(async () => {
        await ctx().triggerBatchChannelChaser('RFQ260409000900', ['call', 'sms']);
      });
      expect(bodies).toEqual([JSON.stringify({ channels: ['sms'] })]);

      let sent = true;
      await act(async () => {
        sent = await ctx().triggerBatchChannelChaser('RFQ260409000900', ['call']);
      });
      expect(sent).toBe(false);
      expect(bodies).toHaveLength(1);
      expect(ctx().toastMessage?.description).toBe(STORE_MESSAGES.callRfqClosed);
    });
  });

  describe('triggerChannelChaser', () => {
    const serveBatch = (ok: boolean, status: number, body: Record<string, unknown>, rfq = withTelemetry()) => {
      mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
        if (url === '/api/rfqs/RFQ260409000900/batch-chaser' && init?.method === 'POST') {
          return Promise.resolve({
            ok,
            status,
            json: async () => body,
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => (/\/api\/rfqs(\?|$)/.test(String(url)) ? { success: true, data: [rfq] } : { success: true, data: {} }),
        });
      });
    };

    it.each(['whatsapp', 'sms', 'email'] as const)('dispatches single-vendor %s chaser via POST /batch-chaser and shows success toast', async (channel) => {
      const ctx = await mountStore();
      serveBatch(true, 200, {
        success: true,
        sentCount: 1,
        count: 1,
        results: [{ vendorId: 'v-1', vendorName: VENDOR, channel, status: 'sent', success: true }],
      });

      let sent: boolean | undefined;
      await act(async () => {
        sent = await ctx().triggerChannelChaser('RFQ260409000900', channel, VENDOR, 'Please share your quote', false, 'v-1');
      });

      expect(sent).toBe(true);
      const batchCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/batch-chaser'));
      expect(batchCall).toBeDefined();
      const body = JSON.parse(String((batchCall?.[1] as { body?: string })?.body || '{}'));
      expect(body).toEqual({
        channels: [channel],
        vendorName: VENDOR,
        vendorId: 'v-1',
        customNote: 'Please share your quote',
      });
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.chaserSentTitle);
    });

    it('accepts vendorId passed as the 5th argument and leaves other vendors untouched for calls', async () => {
      const ctx = await mountStore();
      const before = vendorRecord(ctx, OTHER_VENDOR).attemptsCount;
      serveBatch(true, 200, {
        success: true,
        sentCount: 1,
        count: 1,
        results: [{ vendorId: 'v-direct-5', vendorName: VENDOR, channel: 'email', status: 'sent', success: true }],
      });

      let sent = false;
      await act(async () => {
        await ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
        sent = await ctx().triggerChannelChaser('RFQ260409000900', 'email', VENDOR, 'Reminder note', 'v-direct-5');
      });

      expect(sent).toBe(true);
      expect(vendorRecord(ctx, OTHER_VENDOR).attemptsCount).toBe(before);
      const emailCall = mockFetch.mock.calls.find(([url]) => String(url).includes('/batch-chaser'));
      const payload = JSON.parse(String((emailCall?.[1] as { body?: string })?.body || '{}'));
      expect(payload.vendorId).toBe('v-direct-5');
    });

    it('reports server failure toast on non-OK single-vendor chaser response and supports suppressToast', async () => {
      const ctx = await mountStore();
      serveBatch(false, 422, {
        success: false,
        error: 'The vendor has no email address on record, so no email was sent.',
      });

      let sent = true;
      await act(async () => {
        sent = await ctx().triggerChannelChaser('RFQ260409000900', 'email', VENDOR);
      });
      expect(sent).toBe(false);
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.chaserNotSentTitle);
      expect(ctx().toastMessage?.description).toContain('no email address');

      let silentSent = true;
      await act(async () => {
        silentSent = await ctx().triggerChannelChaser('RFQ260409000900', 'whatsapp', VENDOR, 'Hi', true);
      });
      expect(silentSent).toBe(false);
    });

    // An RFQ without telemetry has nothing to update, and must not throw.
    it('does nothing for an RFQ that carries no telemetry', async () => {
      const bare = { ...withTelemetry(), followUpData: undefined } as unknown as RFQItem;
      const ctx = await mountStore(bare);

      await act(async () => {
        ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      expect(ctx().rfqs[0].followUpData).toBeUndefined();
    });

    it('does nothing for an RFQ number it does not hold', async () => {
      const ctx = await mountStore();
      const before = vendorRecord(ctx).attemptsCount;

      await act(async () => {
        ctx().triggerChannelChaser('RFQ-NOT-HERE', 'call', VENDOR);
      });

      expect(vendorRecord(ctx).attemptsCount).toBe(before);
    });

    it('refreshes a deep-dive selection pointing at the chased RFQ', async () => {
      const ctx = await mountStore();

      await act(async () => {
        ctx().openRFQDeepDive(ctx().rfqs[0]);
      });
      await act(async () => {
        ctx().triggerChannelChaser('RFQ260409000900', 'call', VENDOR);
      });

      const selected = ctx().selectedRFQForDeepDive.followUpData.vendors.find(
        (v: { vendorName: string }) => v.vendorName === VENDOR
      );
      expect(selected.call.status).toBe('completed');
    });
  });

  describe('approvePO', () => {
    it('returns the server response for the approval and does not mark the RFQ as approved locally', async () => {
      const ctx = await mountStore();
      mockFetch.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ success: true, poNumber: 'PO-2026-001', issueDate: '2026-09-04', shaSignature: 'sha-po', lineItems: [] }),
      });
      let result: { success: boolean; poNumber?: string } | undefined;

      await act(async () => {
        result = await ctx().approvePO('RFQ260409000900', 'v-001', VENDOR, 250000, 'Approved');
      });

      expect(result?.success).toBe(true);
      expect(result?.poNumber).toBe('PO-2026-001');
      expect(mockFetch.mock.calls.some(([url]) => String(url).includes('/approve-po'))).toBe(true);
    });
  });

  describe('updateBuyerVendor & deleteBuyerVendor', () => {
    it('updates a buyer vendor and syncs to backend', async () => {
      const ctx = await mountStore();
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: 'v-store-1' } }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });
      let createdVendor: any = null;
      await act(async () => {
        createdVendor = await ctx().addBuyerVendor({
          name: 'Store Test Vendor',
          email: 'storetest@vendor.com',
          phone: '+91 9876543210',
          categories: ['Industrial Valves'],
          rating: 4.5,
          location: 'Mumbai',
        });
      });
      expect(createdVendor?.id).toBe('v-store-1');

      // The server confirms the update for the vendor it holds and refuses the unknown id.
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === `/api/vendors/${createdVendor.id}` && init?.method === 'PUT') {
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { ...createdVendor, name: 'Updated Store Vendor' } }),
          });
        }
        if (url === '/api/vendors/non-existent-vendor-id-999' && init?.method === 'PUT') {
          return Promise.resolve({
            ok: false,
            status: 404,
            json: async () => ({ success: false, error: 'Vendor not found.' }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      await act(async () => {
        expect(await ctx().updateBuyerVendor(createdVendor.id, { name: 'Updated Store Vendor' })).toBe(true);
        expect(await ctx().updateBuyerVendor('non-existent-vendor-id-999', { name: 'Ignored' })).toBe(false);
      });
      expect(ctx().buyerVendors.find((v: { id: string }) => v.id === createdVendor.id)?.name).toBe('Updated Store Vendor');
      expect(ctx().buyerVendors.some((v: { name: string }) => v.name === 'Ignored')).toBe(false);

      await act(async () => {
        expect(await ctx().deleteBuyerVendor(createdVendor.id)).toBe(true);
      });
      expect(ctx().buyerVendors.find((v: { id: string }) => v.id === createdVendor.id)).toBeUndefined();
    });

    it('handles deleteMultipleBuyerVendors with bulk-delete API and empty input', async () => {
      const ctx = await mountStore();
      // The server allocates each vendor id on create and reports the ids it deleted at the top level of its response.
      let vendorSequence = 0;
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          vendorSequence += 1;
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: `v-multi-${vendorSequence}` } }),
          });
        }
        if (url === '/api/vendors/bulk-delete' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, deletedIds: sent.vendorIds, skippedIds: [] }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      let v1: any;
      let v2: any;
      await act(async () => {
        v1 = await ctx().addBuyerVendor({
          name: 'Multi Del Vendor 1',
          majorCategory: 'Mechanical',
          email: 'multi1@vendor.com',
        } as any);
        v2 = await ctx().addBuyerVendor({
          name: 'Multi Del Vendor 2',
          majorCategory: 'Electrical',
          email: 'multi2@vendor.com',
        } as any);
      });

      expect(ctx().buyerVendors.some((v: any) => v.id === v1.id)).toBe(true);
      expect(ctx().buyerVendors.some((v: any) => v.id === v2.id)).toBe(true);

      // Empty input sends no request.
      await act(async () => {
        await ctx().deleteMultipleBuyerVendors([]);
      });
      expect(mockFetch.mock.calls.some(([url]) => url === '/api/vendors/bulk-delete')).toBe(false);

      await act(async () => {
        await ctx().deleteMultipleBuyerVendors([v1.id, v2.id]);
      });

      expect(mockFetch.mock.calls.filter(([url]) => url === '/api/vendors/bulk-delete')).toHaveLength(1);
      expect(ctx().buyerVendors.some((v: any) => v.id === v1.id)).toBe(false);
      expect(ctx().buyerVendors.some((v: any) => v.id === v2.id)).toBe(false);
    });

    it('prunes a vendor the server 404s as not found from buyerVendors and the upload-history cache, instead of leaving a ghost row that fails on every retry', async () => {
      const ctx = await mountStore();
      localStorage.setItem(
        'procucev_vendor_upload_history',
        JSON.stringify([
          {
            id: 'batch-ghost',
            records: [{ id: 'v-hist-ghost-1', name: 'Ghost Supplier', email: 'ghost@vendor.test', category: 'IT' }],
          },
        ])
      );
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: 'v-hist-ghost-1' } }),
          });
        }
        if (url === '/api/vendors/v-hist-ghost-1' && init?.method === 'PUT') {
          return Promise.resolve({
            ok: false,
            status: 404,
            json: async () => ({ success: false, error: 'Vendor with ID v-hist-ghost-1 not found.' }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      await act(async () => {
        await ctx().addBuyerVendor({ name: 'Ghost Supplier', majorCategory: 'IT', email: 'ghost@vendor.test' } as any);
      });
      expect(ctx().buyerVendors.some((v: any) => v.id === 'v-hist-ghost-1')).toBe(true);

      await act(async () => {
        const ok = await ctx().updateBuyerVendor('v-hist-ghost-1', { majorCategory: 'IT Infrastructure' });
        expect(ok).toBe(false);
      });

      // The ghost row is gone from in-memory state, so it can't fail the same way again on the next click.
      expect(ctx().buyerVendors.some((v: any) => v.id === 'v-hist-ghost-1')).toBe(false);
    });

    it('prunes a vendor the status endpoint 404s as not found from buyerVendors', async () => {
      const ctx = await mountStore();
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: 'v-hist-ghost-2' } }),
          });
        }
        if (url === '/api/vendors/v-hist-ghost-2/status' && init?.method === 'PATCH') {
          return Promise.resolve({
            ok: false,
            status: 404,
            json: async () => ({ success: false, error: 'Vendor with ID v-hist-ghost-2 not found.' }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      await act(async () => {
        await ctx().addBuyerVendor({ name: 'Ghost Supplier Two', majorCategory: 'IT', email: 'ghost2@vendor.test' } as any);
      });
      expect(ctx().buyerVendors.some((v: any) => v.id === 'v-hist-ghost-2')).toBe(true);

      await act(async () => {
        const ok = await ctx().setBuyerVendorActiveStatus('v-hist-ghost-2', false);
        expect(ok).toBe(false);
      });
      expect(ctx().buyerVendors.some((v: any) => v.id === 'v-hist-ghost-2')).toBe(false);
    });

    it('cleans up buyerVendors, vendorEvaluations, and upload history using targetVendor/targetVendors hints across single and bulk delete', async () => {
      const ctx = await mountStore();
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: sent.email === 'hint1@vendor.com' ? 'v-hint-1' : 'v-hint-2' } }),
          });
        }
        if (String(url).startsWith('/api/vendors/v-hint-') && init?.method === 'DELETE') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
        }
        if (url === '/api/vendors/bulk-delete' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, deletedIds: [] }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      await act(async () => {
        await ctx().addBuyerVendor({ name: 'Hint Vendor One', majorCategory: 'Mechanical', email: 'hint1@vendor.com' } as any);
        await ctx().addBuyerVendor({ name: 'Hint Vendor Two', majorCategory: 'Electrical', email: 'hint2@vendor.com' } as any);
        await ctx().addBuyerVendor({ name: 'Kept Vendor', majorCategory: 'Civil', email: 'kept@vendor.com' } as any);
        await ctx().addVendorEvaluation({
          id: 'eval-hint-1',
          vendorId: 'v-hint-1',
          vendorName: 'Hint Vendor One',
          email: 'hint1@vendor.com',
          overallScore: 88,
        } as any);
        await ctx().addVendorEvaluation({
          id: 'eval-hint-2',
          vendorId: 'v-other-id',
          vendorName: 'Hint Vendor Two',
          email: 'hint2@vendor.com',
          overallScore: 84,
        } as any);
        await ctx().addVendorEvaluation({
          id: 'eval-kept',
          vendorId: 'v-kept-eval',
          vendorName: 'Kept Vendor',
          email: 'kept@vendor.com',
          overallScore: 91,
        } as any);
      });

      // Single delete passing targetVendor hints removes matching evaluation and vendor
      await act(async () => {
        const ok = await ctx().deleteBuyerVendor('hint1@vendor.com', {
          id: 'v-hint-1',
          email: 'hint1@vendor.com',
          name: 'Hint Vendor One',
        });
        expect(ok).toBe(true);
      });
      expect(ctx().vendorEvaluations.some((e: any) => e.id === 'eval-hint-1')).toBe(false);
      expect(ctx().vendorEvaluations.some((e: any) => e.id === 'eval-kept')).toBe(true);

      // Bulk delete passing targetVendors hints with empty deletedIds from server falls back to vendorIds.length
      await act(async () => {
        await ctx().deleteMultipleBuyerVendors(['hint2@vendor.com'], [
          { id: 'v-hint-2', email: 'hint2@vendor.com', name: 'Hint Vendor Two' },
          {},
        ]);
      });
      expect(ctx().buyerVendors.some((v: any) => v.email === 'hint2@vendor.com')).toBe(false);
      expect(ctx().vendorEvaluations.some((e: any) => e.id === 'eval-hint-2')).toBe(false);
      expect(ctx().vendorEvaluations.some((e: any) => e.id === 'eval-kept')).toBe(true);
    });

    it('keeps every vendor and logs the failure when bulk deletion is refused', async () => {
      const ctx = await mountStore();
      const countBefore = ctx().buyerVendors.length;
      mockFetch.mockImplementation((url: string) => {
        if (url === '/api/vendors/bulk-delete') {
          return Promise.resolve({
            ok: false,
            status: 503,
            statusText: 'Unavailable',
            json: async () => ({ success: false, error: 'Vendor store unavailable' }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      await act(async () => {
        await ctx().deleteMultipleBuyerVendors(['vendor-delete-rejected', 'vendor-delete-unsuccessful']);
      });

      // No per-vendor fallback is attempted, and no row leaves the list.
      expect(mockFetch.mock.calls.some(([url]) => url === '/api/vendors/vendor-delete-rejected')).toBe(false);
      expect(ctx().buyerVendors.length).toBe(countBefore);
      expect(ctx().toastMessage?.title).toBe(STORE_MESSAGES.vendorDeleteFailedTitle);
      expect(logger.getLogs({ level: 'ERROR', category: 'VENDOR_PROFILE' })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            message: 'Bulk vendor deletion request failed',
            metadata: expect.objectContaining({ status: 503, requestedCount: 2 }),
          }),
        ])
      );
    });

    it('handles addBuyerVendor API error and network failure in update/delete', async () => {
      const ctx = await mountStore();

      mockFetch.mockImplementation((url: string) => {
        if (typeof url === 'string' && url.includes('/api/vendors')) {
          return Promise.resolve({
            ok: false,
            status: 400,
            json: async () => ({ success: false, error: 'Validation failed' }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: [] }),
        });
      });

      let failedVendorResult: any = 'not-null';
      await act(async () => {
        failedVendorResult = await ctx().addBuyerVendor({
          name: 'Fail Vendor',
          email: 'fail@vendor.com',
          phone: '1234567890',
          categories: ['Valves'],
          rating: 4.0,
          location: 'Delhi',
        });
      });
      expect(failedVendorResult).toBeNull();

      // Network throw on addBuyerVendor
      mockFetch.mockRejectedValue(new Error('Network error on add'));
      let netErrResult: any = 'not-null';
      await act(async () => {
        netErrResult = await ctx().addBuyerVendor({
          name: 'Net Err Vendor',
          email: 'neterr@vendor.com',
          phone: '1234567890',
          categories: ['Valves'],
          rating: 4.0,
          location: 'Delhi',
        });
      });
      expect(netErrResult).toBeNull();

      // res.json() parse failure on addBuyerVendor
      mockFetch.mockImplementation(() =>
        Promise.resolve({
          ok: false,
          status: 500,
          json: () => Promise.reject(new Error('JSON parse error')),
        })
      );
      let jsonErrResult: any = 'not-null';
      await act(async () => {
        jsonErrResult = await ctx().addBuyerVendor({
          name: 'Json Err Vendor',
          email: 'jsonerr@vendor.com',
          phone: '1234567890',
          categories: ['Valves'],
          rating: 4.0,
          location: 'Delhi',
        });
      });
      expect(jsonErrResult).toBeNull();

      // Network rejection on update & delete
      mockFetch.mockRejectedValue(new Error('Network error'));
      await act(async () => {
        ctx().updateBuyerVendor('v-net-err', { name: 'Net Err' });
        ctx().deleteBuyerVendor('v-net-err');
      });
    });

    it('exercises payment link methods for buyer and vendor', async () => {
      const ctx = await mountStore();

      // updateVendorSubscription when myVendor is missing
      const noVendorSubRes = await ctx().updateVendorSubscription('connect');
      expect(noVendorSubRes).toBe(false);

      // checkBuyerPaymentLinkStatus when activeBuyerAccount is null / present
      const nullBuyerLinkStatus = await ctx().checkBuyerPaymentLinkStatus('link-1');
      expect(nullBuyerLinkStatus).toBeNull();

      // checkVendorPaymentLinkStatus when myVendor is null
      const nullVendorLinkStatus = await ctx().checkVendorPaymentLinkStatus('link-1');
      expect(nullVendorLinkStatus).toBeNull();

      // createBuyerPaymentLink when activeBuyerAccount is missing
      let noBuyerPayResult: string | null = null;
      await act(async () => {
        noBuyerPayResult = await ctx().createBuyerPaymentLink('annual_pro');
      });
      expect(noBuyerPayResult).toBeNull();

      // Add a buyer account through the server and make it active, then read a payment-link status.
      const statusAccount = {
        id: 'buyer-pay-1',
        organizationName: 'Status Buyer',
        corporateEmail: 'status@buyer.com',
        industry: 'Industrial',
        contactPerson: 'Status Person',
        phone: '+91 9111111111',
        sourcingMode: 'mode_1',
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
      };
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/buyer-accounts' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 201, json: async () => ({ success: true, data: statusAccount }) });
        }
        if (url === '/api/buyer-accounts/buyer-pay-1/activate' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: { activeAccountId: 'buyer-pay-1' } }) });
        }
        if (url === '/api/buyer-accounts/active') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: statusAccount }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });
      await act(async () => {
        await ctx().addBuyerAccount({
          organizationName: 'Status Buyer',
          corporateEmail: 'status@buyer.com',
          industry: 'Industrial',
          contactPerson: 'Status Person',
          phone: '+91 9111111111',
          sourcingMode: 'mode_1',
          subscriptionPlan: 'version_1',
          remainingFreeRFQs: 5,
        });
      });
      await act(async () => {
        expect(await ctx().alignActiveBuyerAccount('buyer-pay-1')).toBe(true);
      });
      await waitFor(() => expect(ctx().activeBuyerAccount?.id).toBe('buyer-pay-1'));

      mockFetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, data: [{ id: 'link-1', status: 'PAID' }] }),
      });
      const activeBuyerLinkStatus = await ctx().checkBuyerPaymentLinkStatus('link-1');
      expect(activeBuyerLinkStatus).toBe('PAID');

      // Toggle theme between dark and light
      act(() => {
        ctx().toggleTheme();
      });
      expect(ctx().theme).toBe('dark');
      act(() => {
        ctx().toggleTheme();
      });
      expect(ctx().theme).toBe('light');
    });

    it('handles successful and failed createBuyerPaymentLink requests when buyer account exists', async () => {
      const ctx = await mountStore();
      const payAccount = {
        id: 'buyer-pay-2',
        organizationName: 'Buyer Corp',
        corporateEmail: 'buyer@procucev.com',
        industry: 'Tech',
        contactPerson: 'Buyer Person',
        phone: '+91 9999999999',
        sourcingMode: 'mode_1',
        subscriptionPlan: 'version_1',
        remainingFreeRFQs: 5,
      };
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/buyer-accounts' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 201, json: async () => ({ success: true, data: payAccount }) });
        }
        if (url === '/api/buyer-accounts/buyer-pay-2/activate' && init?.method === 'POST') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: { activeAccountId: 'buyer-pay-2' } }) });
        }
        if (url === '/api/buyer-accounts/active') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: payAccount }) });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });
      await act(async () => {
        await ctx().addBuyerAccount({
          organizationName: 'Buyer Corp',
          corporateEmail: 'buyer@procucev.com',
          industry: 'Tech',
          contactPerson: 'Buyer Person',
          phone: '+91 9999999999',
          sourcingMode: 'mode_1',
          subscriptionPlan: 'version_1',
          remainingFreeRFQs: 5,
        });
      });
      await act(async () => {
        expect(await ctx().alignActiveBuyerAccount('buyer-pay-2')).toBe(true);
      });
      await waitFor(() => expect(ctx().activeBuyerAccount?.id).toBe('buyer-pay-2'));

      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        const urlStr = String(url);
        if (urlStr.includes('/subscription-payment')) {
          const body = JSON.parse(init?.body || '{}');
          if (body.plan === 'version_2') {
            return Promise.resolve({
              ok: false,
              status: 400,
              json: async () => ({ success: false, error: 'Payment gateway offline' }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { paymentUrl: 'https://pay.example.com/checkout' } }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: async () => ({ success: true, data: {} }),
        });
      });

      let payUrl: string | null = null;
      await act(async () => {
        payUrl = await ctx().createBuyerPaymentLink('version_1');
      });
      expect(payUrl).toBe('https://pay.example.com/checkout');

      let failedPayUrl: string | null = null;
      await act(async () => {
        failedPayUrl = await ctx().createBuyerPaymentLink('version_2');
      });
      expect(failedPayUrl).toBeNull();
    });

    it('exercises vendor payment link and resolveVendorId flows', async () => {
      const ctx = await mountStore();

      mockFetch.mockImplementation(async (url: string) => {
        const u = String(url);
        if (u.includes('/payment-links')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: [{ id: 'link-v-1', status: 'PAID' }] }),
          };
        }
        if (u.includes('/payment-link')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { paymentUrl: 'https://pay.zoho.com/vendor-checkout' } }),
          };
        }
        if (u.includes('/subscription')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { subscriptionPlan: 'connect', rfqDownloadsUsed: 0 } }),
          };
        }
        if (u.includes('/api/vendors')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'v-acme-1',
                name: 'Acme Supplies',
                email: 'buyer@procucev.com',
                phone: '+91 9888877777',
              },
            }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true, data: [] }) };
      });

      // 1. Add vendor to buyerVendors
      await act(async () => {
        await ctx().addBuyerVendor({
          name: 'Acme Supplies',
          email: 'buyer@procucev.com',
          phone: '+91 9888877777',
          majorCategory: 'Mechanical',
          minorCategories: [],
          city: 'Hyderabad',
          state: 'Telangana',
          pincode: '500001',
          country: 'India',
          address: '123 Main St',
          gstin: '36AAAAA0000A1Z5',
          pan: 'AAAAA0000A',
          turnover: '10 - 50 Cr',
          status: 'PREFERRED ENTERPRISE',
          rating: 4.5,
          contactPerson: 'Acme Rep',
          contactDesignation: 'Manager',
        });
      });

      let vendorPayUrl: string | null = null;
      await act(async () => {
        vendorPayUrl = await ctx().createVendorPaymentLink('connect', '12_months');
      });
      expect(vendorPayUrl).toBe('https://pay.zoho.com/vendor-checkout');

      // 3. updateVendorSubscription with matching vendor
      let updateRes: boolean = false;
      await act(async () => {
        updateRes = await ctx().updateVendorSubscription('connect');
      });
      expect(updateRes).toBe(true);

      // 4. checkVendorPaymentLinkStatus
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: [{ id: 'link-v-1', status: 'PAID' }] }),
      }));
      const linkStatus = await ctx().checkVendorPaymentLinkStatus('link-v-1');
      expect(linkStatus).toBe('PAID');

      // 5. checkVendorPaymentLinkStatus not found
      mockFetch.mockImplementationOnce(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: [{ id: 'link-v-other', status: 'PAID' }] }),
      }));
      const missingLinkStatus = await ctx().checkVendorPaymentLinkStatus('link-v-1');
      expect(missingLinkStatus).toBeNull();

      // 6. HTTP failure & exception on createVendorPaymentLink
      mockFetch.mockImplementationOnce(async () => ({
        ok: false,
        status: 500,
        json: async () => ({ success: false }),
      }));
      const failedVendorPay = await ctx().createVendorPaymentLink('select');
      expect(failedVendorPay).toBeNull();

      mockFetch.mockRejectedValueOnce(new Error('Network error'));
      const netErrVendorPay = await ctx().createVendorPaymentLink('select');
      expect(netErrVendorPay).toBeNull();
    });

    it('syncRFQRecord updates matching RFQ lists, opportunities, selections, and prepends new RFQs without audit log noise', async () => {
      const ctx = await mountStore();
      const targetRfq = ctx().rfqs[0];
      expect(targetRfq).toBeDefined();

      await act(async () => {
        ctx().setSelectedRFQForMatrix(targetRfq);
        ctx().openRFQDeepDive(targetRfq);
      });

      const beforeAuditCount = ctx().auditLogs.length;
      const closedTarget = { ...targetRfq, status: 'Closed' as const };

      await act(async () => {
        ctx().syncRFQRecord(closedTarget);
      });

      expect(ctx().rfqs.find((r: RFQItem) => r.rfqNumber === targetRfq.rfqNumber)?.status).toBe('Closed');
      expect(ctx().selectedRFQForMatrix?.status).toBe('Closed');
      expect(ctx().selectedRFQForDeepDive?.status).toBe('Closed');
      expect(ctx().auditLogs.length).toBe(beforeAuditCount);

      const newRfq = { ...targetRfq, id: 'rfq-sync-new', rfqNumber: 'RFQ261611999999', status: 'Closed' as const };
      await act(async () => {
        ctx().syncRFQRecord(newRfq);
      });
      expect(ctx().rfqs.find((r: RFQItem) => r.rfqNumber === 'RFQ261611999999')?.status).toBe('Closed');
    });

    it('promotes synthetic v-master/upload-history vendors in updateBuyerVendor and forwards VENDOR_CATEGORY_REQUIRED code on requestVendorEvaluation', async () => {
      const ctx = await mountStore();
      localStorage.setItem(
        'procucev_vendor_upload_history',
        JSON.stringify([
          {
            id: 'batch-syn-1',
            records: [
              {
                name: 'Govardhan Master Co',
                email: 'govardhan@master.test',
                phone: '9966766905',
                contactPerson: 'Govardhan',
                city: 'Bengaluru',
                state: 'Karnataka',
                pincode: '560037',
                gstin: '27AAACA1928K1Z4',
              },
            ],
          },
        ])
      );

      try {
        mockFetch.mockImplementationOnce(async () => ({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'vnd-promoted-001',
              name: 'Govardhan Master Co',
              email: 'govardhan@master.test',
              majorCategory: 'IT Infrastructure',
              minorCategories: ['Laptops'],
            },
          }),
        }));

        let saved = false;
        await act(async () => {
          saved = await ctx().updateBuyerVendor('v-hist-local-batch-syn-1-0', {
            name: 'Govardhan Master Co',
            email: 'govardhan@master.test',
            phone: '9966766905',
            contactPerson: 'Govardhan',
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560037',
            gstin: '27AAACA1928K1Z4',
            majorCategory: 'IT Infrastructure',
            minorCategories: ['Laptops'],
          });
        });

        expect(saved).toBe(true);
        const putCall = mockFetch.mock.calls.find(([u]: [string]) =>
          String(u).includes('/api/vendors/v-hist-local-batch-syn-1-0')
        );
        expect(putCall).toBeDefined();
        const sentBody = JSON.parse(String((putCall?.[1] as RequestInit | undefined)?.body || '{}'));
        expect(sentBody).toMatchObject({
          vendorEmail: 'govardhan@master.test',
          vendorName: 'Govardhan Master Co',
          majorCategory: 'IT Infrastructure',
          minorCategories: ['Laptops'],
        });

        // Route vendor update & evaluation fetch calls by URL so background addAuditLog fetches do not consume mocks
        let updateMode: 'ok_empty' | 'http_fail' | 'network_fail' = 'ok_empty';
        let evalMode: 'ok' | 'fail' = 'ok';
        mockFetch.mockImplementation(async (url: string) => {
          if (String(url).includes('/request-evaluation')) {
            if (evalMode === 'fail') {
              return { ok: false, status: 400, json: async () => ({ success: false, code: 'VENDOR_CATEGORY_REQUIRED', error: 'Assign category first' }) };
            }
            return {
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                message: 'Sent',
                data: { vendorId: 'vnd-eval-syn-2', evaluationRequestedAt: '2026-11-16T10:00:00.000Z', status: 'PENDING EVALUATION' },
              }),
            };
          }
          if (String(url).includes('/api/vendors/')) {
            if (updateMode === 'network_fail') throw new Error('Network down');
            if (updateMode === 'http_fail') return { ok: false, status: 400, json: async () => ({ success: false, error: 'Category required' }) };
            return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
          }
          if (String(url) === '/api/vendors') {
            return {
              ok: true,
              status: 201,
              json: async () => ({
                success: true,
                data: {
                  id: 'v-unrelated-1',
                  name: 'Unrelated Co',
                  email: 'unrelated@vendor.test',
                  onboardingEmailStatus: 'account_exists',
                },
              }),
            };
          }
          return { ok: true, status: 200, json: async () => ({ success: true, data: {} }) };
        });

        // Synthetic v-master evaluation with explicit vendorDetails (non-placeholder categories)
        let synEvalRes: { success: boolean } = { success: false };
        await act(async () => {
          synEvalRes = await ctx().requestVendorEvaluation('v-master-syn-eval', 'Need quote eval', {
            id: 'v-master-syn-eval',
            name: 'Synthetic Eval Master Co',
            email: 'syneval@master.test',
            contactPerson: 'Ravi',
            majorCategory: 'Electrical',
            minorCategories: ['Switchgear'],
          });
        });
        expect(synEvalRes.success).toBe(true);

        evalMode = 'fail';
        let evalRes: { success: boolean; code?: string } = { success: true };
        await act(async () => {
          evalRes = await ctx().requestVendorEvaluation('vnd-promoted-001');
        });
        expect(evalRes).toMatchObject({ success: false, code: 'VENDOR_CATEGORY_REQUIRED' });
        evalMode = 'ok';

        // Second vendor without matching email tests non-matching branch + account_exists toast
        await act(async () => {
          await ctx().addBuyerVendor({
            name: 'Unrelated Co',
            email: 'unrelated@vendor.test',
            majorCategory: 'Civil',
            minorCategories: ['Cement'],
            phone: '9876543211',
            source: 'buyer_manual',
            rating: 4,
            score: 80,
          });
        });

        // Synthetic v-master & v-hist-local with vendorCode + location in batch history
        localStorage.setItem(
          'procucev_vendor_upload_history',
          JSON.stringify([
            {
              id: 'batch-syn-2',
              records: [
                {
                  name: 'Second Master Co',
                  vendorCode: 'VC-200',
                  location: 'Indiranagar, Bengaluru',
                  email: 'secondmaster@master.test',
                  minorCategories: [],
                },
              ],
            },
          ])
        );

        let mergedUpdate = false;
        await act(async () => {
          mergedUpdate = await ctx().updateBuyerVendor('v-master-syn-2', {
            name: 'Govardhan Updated',
            email: 'govardhan@master.test',
            majorCategory: 'IT Infrastructure',
            minorCategories: ['Monitors'],
            contactPerson: 'Govardhan K',
            phone: '9966766905',
            city: 'Bengaluru',
            state: 'Karnataka',
            pincode: '560037',
            location: 'Bengaluru, Karnataka',
          });
        });
        expect(mergedUpdate).toBe(true);

        // Synthetic v-hist-local with vendorCode + location NOT in updates, then failure and network error
        updateMode = 'http_fail';
        let errUpdate = true;
        await act(async () => {
          errUpdate = await ctx().updateBuyerVendor('v-hist-local-batch-syn-2-0', {
            majorCategory: 'Electrical',
            minorCategories: ['Cables'],
          });
        });
        expect(errUpdate).toBe(false);

        updateMode = 'network_fail';
        let netUpdate = true;
        await act(async () => {
          netUpdate = await ctx().updateBuyerVendor('v-hist-local-batch-syn-2-0', {
            majorCategory: 'Electrical',
            minorCategories: ['Cables'],
          });
        });
        expect(netUpdate).toBe(false);

        // Request evaluation via synthetic ID whose email matches an already-persisted vendor in buyerVendors
        let persistedEvalRes: { success: boolean } = { success: false };
        await act(async () => {
          persistedEvalRes = await ctx().requestVendorEvaluation('v-master-by-email', undefined, {
            email: 'govardhan@master.test',
            name: 'Govardhan Updated',
          });
        });
        expect(persistedEvalRes.success).toBe(true);
      } finally {
        localStorage.removeItem('procucev_vendor_upload_history');
      }
    });

    it('marks vendors inactive/active via setBuyerVendorActiveStatus & setMultipleBuyerVendorsActiveStatus and excludes inactive vendors from matchSuitableVendors', async () => {
      const ctx = await mountStore();
      localStorage.setItem(
        'procucev_vendor_upload_history',
        JSON.stringify([
          {
            id: 'batch-active-toggle',
            records: [
              { id: 'v-tog-1', name: 'Active Pump Co', email: 'tog1@vendor.test', category: 'Mechanical' },
            ],
          },
        ])
      );

      let toggleMode: 'ok' | 'http_fail' | 'network_fail' = 'ok';
      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/vendors' && init?.method === 'POST') {
          const sent = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({ success: true, data: { ...sent, id: sent.email === 'tog1@vendor.test' ? 'v-tog-1' : 'v-tog-2' } }),
          });
        }
        if (String(url).includes('/status') && init?.method === 'PATCH') {
          const body = JSON.parse(init.body || '{}');
          if (toggleMode === 'network_fail') return Promise.reject(new Error('offline'));
          if (toggleMode === 'http_fail') {
            return Promise.resolve({ ok: false, status: 400, json: async () => ({ success: false, error: 'Status rejected' }) });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              data: {
                id: 'v-tog-1',
                name: 'Active Pump Co',
                email: 'tog1@vendor.test',
                isActive: body.isActive,
                disabled: !body.isActive,
                status: body.isActive ? 'REGISTERED / NOT EVALUATED' : 'INACTIVE',
              },
            }),
          });
        }
        if (url === '/api/vendors/bulk-status' && init?.method === 'POST') {
          const body = JSON.parse(init.body || '{}');
          if (toggleMode === 'network_fail') return Promise.reject(new Error('bulk offline'));
          if (toggleMode === 'http_fail') {
            return Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false, error: 'Bulk status failed' }) });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              updatedIds: ['v-tog-2'],
              skippedIds: [],
              data: [
                {
                  id: 'v-tog-2',
                  name: 'Second Valve Co',
                  email: 'tog2@vendor.test',
                  isActive: body.isActive,
                  disabled: !body.isActive,
                  status: body.isActive ? 'REGISTERED / NOT EVALUATED' : 'INACTIVE',
                },
              ],
            }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      try {
        await act(async () => {
          await ctx().addBuyerVendor({ name: 'Active Pump Co', majorCategory: 'Mechanical', minorCategories: ['Pumps'], email: 'tog1@vendor.test', source: 'buyer_manual' } as any);
          await ctx().addBuyerVendor({ name: 'Second Valve Co', majorCategory: 'Mechanical', minorCategories: ['Valves'], email: 'tog2@vendor.test', source: 'buyer_manual' } as any);
        });

        let okSingle = false;
        await act(async () => {
          okSingle = await ctx().setBuyerVendorActiveStatus('v-tog-1', false);
        });
        expect(okSingle).toBe(true);
        const disabledVendor = ctx().buyerVendors.find((v: any) => v.id === 'v-tog-1');
        expect(disabledVendor?.isActive).toBe(false);
        expect(disabledVendor?.status).toBe('INACTIVE');

        // Inactive vendor is excluded from matchSuitableVendors across Mode 1 / 2 / 3 while active remains
        const sampleEntities: any[] = [{ id: 'ent-1', itemName: 'Pump & Valve', quantity: 1, unit: 'Nos', targetDate: '', technicalSpecs: '', confidence: 90, category: 'Mechanical', majorCategory: 'Mechanical', minorCategory: '' }];
        expect(ctx().matchSuitableVendors(sampleEntities, 'mode_1').map((v: any) => v.id)).not.toContain('v-tog-1');
        expect(ctx().matchSuitableVendors(sampleEntities, 'mode_2').map((v: any) => v.id)).not.toContain('v-tog-1');
        expect(ctx().matchSuitableVendors(sampleEntities, 'mode_3').map((v: any) => v.id)).toContain('v-tog-2');

        // Reactivate single vendor
        await act(async () => {
          await ctx().setBuyerVendorActiveStatus('v-tog-1', true);
        });
        expect(ctx().buyerVendors.find((v: any) => v.id === 'v-tog-1')?.isActive).toBe(true);

        // Bulk disable & empty guard
        let emptyBulk = true;
        await act(async () => {
          emptyBulk = await ctx().setMultipleBuyerVendorsActiveStatus([], false);
        });
        expect(emptyBulk).toBe(false);

        let okBulk = false;
        await act(async () => {
          okBulk = await ctx().setMultipleBuyerVendorsActiveStatus(['v-tog-2'], false);
        });
        expect(okBulk).toBe(true);
        expect(ctx().buyerVendors.find((v: any) => v.id === 'v-tog-2')?.isActive).toBe(false);

        // Error and network failure branches
        toggleMode = 'http_fail';
        await act(async () => {
          expect(await ctx().setBuyerVendorActiveStatus('v-tog-1', false)).toBe(false);
          expect(await ctx().setMultipleBuyerVendorsActiveStatus(['v-tog-2'], true)).toBe(false);
        });
        toggleMode = 'network_fail';
        await act(async () => {
          expect(await ctx().setBuyerVendorActiveStatus('v-master-offline-1', false, { name: 'Master Co', email: 'm@co.test', vendorCode: 'MC1', phone: '9999999999', city: 'Pune', state: 'Maharashtra', pincode: '411001', gstin: '27AAAAA0000A1Z5', contactPerson: 'Lead', location: 'Pune' })).toBe(false);
          expect(await ctx().setMultipleBuyerVendorsActiveStatus(['v-master-offline-1'], false, [{ id: 'v-master-offline-1', name: 'Master Co', email: 'm@co.test' }])).toBe(false);
        });

        // Synthetic fallback status change (history lookup + persistedByEmail + omitted json.data + bulk reactivation/fallback)
        toggleMode = 'ok';
        mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
          if (String(url).includes('/status') && init?.method === 'PATCH') {
            return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true }) });
          }
          if (url === '/api/vendors/bulk-status' && init?.method === 'POST') {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                skippedIds: ['v-skip-1'],
              }),
            });
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
        });
        localStorage.setItem(
          'procucev_vendor_upload_history',
          JSON.stringify([
            {
              id: 'batch-syn-tog',
              records: [{ id: 'syn-tog-rec', name: 'Upload History Vendor', email: 'hist-tog@vendor.test', category: 'Mechanical' }],
            },
          ])
        );
        await act(async () => {
          // Synthetic not in buyerVendors prepends updated record even when response omits data
          expect(await ctx().setBuyerVendorActiveStatus('v-master-syn-tog-rec', false)).toBe(true);
          // Synthetic with email matching persisted vendor in buyerVendors redirects to persisted ID
          expect(await ctx().setBuyerVendorActiveStatus('v-master-redirect', false, { email: 'tog1@vendor.test' })).toBe(true);
          // Bulk reactivate when backend omits updatedIds/data and skips one ID
          expect(await ctx().setMultipleBuyerVendorsActiveStatus(['v-tog-2', 'v-skip-1'], true)).toBe(true);
        });
        expect(ctx().buyerVendors.some((v: any) => v.id === 'v-master-syn-tog-rec' && v.isActive === false)).toBe(true);
        expect(ctx().buyerVendors.find((v: any) => v.id === 'v-tog-2')?.isActive).toBe(true);
      } finally {
        localStorage.removeItem('procucev_vendor_upload_history');
      }
    });

    it('bulk inactive handles zero-updated responses as failures, reconciles promoted IDs, and avoids mutating skipped/unselected vendors', async () => {
      let ctx!: () => ReturnType<typeof useApp>;
      const Harness = () => {
        const value = useApp();
        ctx = () => value;
        return null;
      };

      mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
        if (url === '/api/rfqs' || url === '/api/rfqs?limit=500') {
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: [] }) });
        }
        if (url === '/api/vendors' && init?.method === 'POST') {
          const body = JSON.parse(init.body || '{}');
          return Promise.resolve({
            ok: true,
            status: 201,
            json: async () => ({
              success: true,
              data: { id: `v-keep-${body.vendorCode || Date.now()}`, ...body, buyerId: 'buyer-bulk-rec-1' },
            }),
          });
        }
        if (url === '/api/vendors/bulk-status' && init?.method === 'POST') {
          const body = JSON.parse(init.body || '{}');
          if (body.vendorIds.includes('v-zero-case')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                updatedCount: 0,
                updatedIds: [],
                skippedIds: ['v-zero-case'],
                data: [],
              }),
            });
          }
          if (body.vendorIds.includes('v-master-rec-bulk-1')) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                updatedCount: 2,
                updatedIds: ['v-ingest-promoted-bulk-1', 'v-ingest-hist-bulk-2'],
                idMappings: {
                  'v-master-rec-bulk-1': 'v-ingest-promoted-bulk-1',
                  'v-hist-local-batch-0': 'v-ingest-hist-bulk-2',
                },
                skippedIds: ['v-unskipped-missing-check'],
                data: [
                  {
                    id: 'v-ingest-promoted-bulk-1',
                    masterRecordId: 'rec-bulk-1',
                    name: 'Master Promoted Without Email',
                    isActive: false,
                    disabled: true,
                    status: 'INACTIVE',
                  },
                  {
                    id: 'v-ingest-hist-bulk-2',
                    name: 'Local History Promoted',
                    email: 'histbulk@vendor.test',
                    isActive: false,
                    disabled: true,
                    status: 'INACTIVE',
                  },
                ],
              }),
            });
          }
          return Promise.resolve({
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              updatedCount: 1,
              updatedIds: ['v-keep-B1'],
              idMappings: { 'v-keep-B1': 'v-keep-B1' },
              skippedIds: ['v-keep-B2'],
              data: [
                {
                  id: 'v-keep-B1',
                  name: 'Bulk One',
                  email: 'bulk1@vendor.test',
                  isActive: false,
                  disabled: true,
                  status: 'INACTIVE',
                },
              ],
            }),
          });
        }
        return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
      });

      localStorage.setItem(
        'procucev_vendor_upload_history',
        JSON.stringify([
          {
            id: 'batch-bulk-1',
            records: [
              { id: 'hist-b1', vendorName: 'Bulk One', email: 'bulk1@vendor.test', category: 'IT' },
              { id: 'hist-b2', vendorName: 'Bulk Two', email: 'bulk2@vendor.test', category: 'IT' },
            ],
          },
        ])
      );

      render(
        <AppProvider>
          <Harness />
        </AppProvider>
      );

      try {
        await act(async () => {
          await ctx().addBuyerVendor({ name: 'Bulk One', email: 'bulk1@vendor.test', vendorCode: 'B1', majorCategory: 'IT', minorCategories: ['Laptop'], source: 'buyer_manual' } as any);
          await ctx().addBuyerVendor({ name: 'Bulk Two', email: 'bulk2@vendor.test', vendorCode: 'B2', majorCategory: 'IT', minorCategories: ['Laptop'], source: 'buyer_manual' } as any);
        });

        // 1. Server returns HTTP 200 with updatedCount: 0 -> returns false and leaves storage/state clean
        let zeroResult = true;
        await act(async () => {
          zeroResult = await ctx().setMultipleBuyerVendorsActiveStatus(['v-zero-case'], false);
        });
        expect(zeroResult).toBe(false);
        expect(ctx().toastMessage).toMatchObject({
          title: UI_STRINGS.vendorStatusControl.updateFailedTitle,
          description: UI_STRINGS.vendorStatusControl.bulkUpdateNoneUpdatedMessage,
        });

        // 2. Partial skip: updated B1, skipped B2 -> only B1 becomes inactive in buyerVendors & localStorage
        let partialOk = false;
        await act(async () => {
          partialOk = await ctx().setMultipleBuyerVendorsActiveStatus(['v-keep-B1', 'v-keep-B2'], false);
        });
        expect(partialOk).toBe(true);
        expect(ctx().buyerVendors.find((v: any) => v.id === 'v-keep-B1')?.isActive).toBe(false);
        expect(ctx().buyerVendors.find((v: any) => v.id === 'v-keep-B2')?.isActive).not.toBe(false);
        expect(ctx().toastMessage).toMatchObject({
          description: formatString(UI_STRINGS.vendorStatusControl.bulkPartialUpdateToast, {
            updatedCount: 1,
            skippedCount: 1,
          }),
        });

        // 3. Promoted synthetic master/history rows absent from buyerVendors are added with persisted server IDs
        let promotedOk = false;
        await act(async () => {
          promotedOk = await ctx().setMultipleBuyerVendorsActiveStatus(
            ['v-master-rec-bulk-1', 'v-hist-local-batch-0', 'v-unskipped-missing-check'],
            false,
            [
              { id: 'v-master-rec-bulk-1', name: 'Master Promoted Without Email', source: 'vendor_master_ingestion' },
              { id: 'v-hist-local-batch-0', name: 'Local History Promoted', email: 'histbulk@vendor.test', source: 'buyer_uploaded' },
            ]
          );
        });
        expect(promotedOk).toBe(true);
        expect(ctx().buyerVendors.some((v: any) => v.id === 'v-ingest-promoted-bulk-1' && v.isActive === false)).toBe(true);
        expect(ctx().buyerVendors.some((v: any) => v.id === 'v-ingest-hist-bulk-2' && v.isActive === false)).toBe(true);

        // 4. Bulk reactivate missing local vendor when backend omits data array (confirmedResolutions fallback)
        mockFetch.mockImplementationOnce(() =>
          Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, skippedIds: [] }) })
        );
        let fallbackReactivate = false;
        await act(async () => {
          fallbackReactivate = await ctx().setMultipleBuyerVendorsActiveStatus(
            ['v-hist-local-fallback-only'],
            true,
            [{ id: 'v-hist-local-fallback-only', name: 'Omitted Data Co', email: 'omitted-bulk@vendor.test', previousStatus: 'PREFERRED ENTERPRISE SUPPLIER' }]
          );
        });
        expect(fallbackReactivate).toBe(true);
        expect(
          ctx().buyerVendors.some(
            (v: any) => v.id === 'v-hist-local-fallback-only' && v.isActive === true && v.status === 'PREFERRED ENTERPRISE SUPPLIER'
          )
        ).toBe(true);
      } finally {
        localStorage.removeItem('procucev_vendor_upload_history');
      }
    });

    it('refreshRFQs updates open deep-dive and matrix selections and openRFQDeepDive refreshes authenticated live stats', async () => {
      let currentSmsSent = 1;
      const buildServerRfq = (smsSent: number): RFQItem => ({
        ...(STORE_RFQ_FIXTURES[0] as unknown as RFQItem),
        id: 'rfq-refresh-sel-1',
        rfqNumber: 'RFQ261711888111',
        title: `Live Sync RFQ (${smsSent})`,
        followUpData: {
          rfqNumber: 'RFQ261711888111',
          autoChasingEnabled: true,
          totalInvited: 10,
          respondedCount: 0,
          callStats: { total: 0, connected: 0, avgDuration: '0s' },
          whatsappStats: { total: 10, sent: 0, delivered: 0, read: 0, replied: 0 },
          smsStats: { total: 10, sent: smsSent, delivered: 0, clicked: 0 },
          emailStats: { total: 10, sent24h: 0, delivered: 0, opened: 0 },
          vendors: [],
        },
      });

      authClient.setSession(
        { id: 'u-deepdive-1', email: 'buyer@procucev.com', name: 'Buyer One', role: 'buyer', orgId: 'org-1', orgName: 'Org One' },
        'deepdive-refresh-token'
      );

      try {
        const ctx = await mountStore(buildServerRfq(1));
        mockFetch.mockImplementation((url: string) => {
          if (/\/api\/rfqs(\?|$)/.test(String(url))) {
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                data: [buildServerRfq(currentSmsSent)],
              }),
            });
          }
          return Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
        });

        await waitFor(() => expect(ctx().rfqs.some((r: RFQItem) => r.rfqNumber === 'RFQ261711888111')).toBe(true));

        const initial = ctx().rfqs.find((r: RFQItem) => r.rfqNumber === 'RFQ261711888111')!;
        const unrelated: RFQItem = { ...initial, id: 'rfq-unrelated', rfqNumber: 'RFQ-UNRELATED' };

        await act(async () => {
          ctx().setSelectedRFQForMatrix(initial);
          ctx().openRFQDeepDive({ ...initial, followUpData: { ...initial.followUpData!, smsStats: { total: 10, sent: 0, delivered: 0, clicked: 0 } } });
        });
        expect(ctx().selectedRFQForDeepDive?.followUpData?.smsStats?.sent).toBe(1);

        currentSmsSent = 7;
        await act(async () => {
          await ctx().refreshRFQs();
        });
        expect(ctx().selectedRFQForDeepDive?.followUpData?.smsStats?.sent).toBe(7);
        expect(ctx().selectedRFQForMatrix?.followUpData?.smsStats?.sent).toBe(7);

        // Unrelated selections are preserved
        await act(async () => {
          ctx().setSelectedRFQForMatrix(unrelated);
        });
        currentSmsSent = 9;
        await act(async () => {
          await ctx().refreshRFQs();
        });
        expect(ctx().selectedRFQForMatrix?.rfqNumber).toBe('RFQ-UNRELATED');
        expect(ctx().selectedRFQForDeepDive?.followUpData?.smsStats?.sent).toBe(9);
      } finally {
        authClient.setSession(null);
      }
    });

    it('allows opening InitialSetupModal for a buyer', async () => {
      authClient.setSession(
        {
          id: 'u-lock-1',
          email: 'buyer@locked.test',
          name: 'Locked Buyer',
          role: 'buyer',
          orgId: 'org-lock-1',
          orgName: 'Locked Org',
          vendorMasterUploaded: false,
        },
        'lock-token'
      );

      try {
        const ctx = await mountStore(STORE_RFQ_FIXTURES[0] as unknown as RFQItem);
        await act(async () => {
          ctx().setInitialSetupModalOpen(true);
        });
        expect(ctx().initialSetupModalOpen).toBe(true);

        await act(async () => {
          ctx().setInitialSetupModalOpen(false);
          ctx().setInitialSetupCompleted(true);
        });
        expect(ctx().initialSetupCompleted).toBe(true);

        await act(async () => {
          ctx().setInitialSetupModalOpen(true);
        });
        expect(ctx().initialSetupModalOpen).toBe(true);
      } finally {
        authClient.setSession(null);
      }
    });

    it('skips buyer-account bootstrap for vendor sessions and resolves promoted v-master vendors via masterRecordId', async () => {
      try {
        const ctx = await mountStore(STORE_RFQ_FIXTURES[0] as unknown as RFQItem);
        mockFetch.mockClear();
        await act(async () => {
          authClient.setSession(
            {
              id: 'u-vendor-only',
              email: 'only@vendor.test',
              name: 'Only Vendor',
              role: 'vendor',
              orgId: '',
              orgName: '',
            },
            'vendor-tok'
          );
          ctx().setCurrentRole('vendor');
        });
        const calledUrls = mockFetch.mock.calls.map(([u]: [string]) => String(u));
        expect(calledUrls.some((u) => u.includes('/api/buyer-accounts'))).toBe(false);
        await act(async () => {
          ctx().setCurrentRole('buyer');
        });

        // Update promoted vendor using synthetic v-master-<masterRecordId> id when stored vendor has promoted id
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'v-promoted-real-55',
              masterRecordId: 'rec-55',
              name: 'Promoted Supplier 55',
              email: 'p55@vendor.test',
              majorCategory: 'IT',
              minorCategories: ['Laptop'],
            },
          }),
        });
        await act(async () => {
          await ctx().addBuyerVendor({
            id: 'v-promoted-real-55',
            masterRecordId: 'rec-55',
            name: 'Promoted Supplier 55',
            email: 'p55@vendor.test',
            majorCategory: 'IT',
            minorCategories: [],
          } as unknown as Parameters<ReturnType<typeof ctx>['addBuyerVendor']>[0]);
        });
        mockFetch.mockClear();
        mockFetch.mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            data: {
              id: 'v-promoted-real-55',
              masterRecordId: 'rec-55',
              name: 'Promoted Supplier 55',
              email: 'p55@vendor.test',
              majorCategory: 'IT',
              minorCategories: ['Laptop'],
            },
          }),
        });
        let updated = false;
        await act(async () => {
          updated = await ctx().updateBuyerVendor('v-master-rec-55', {
            majorCategory: 'IT',
            minorCategories: ['Laptop'],
          });
        });
        expect(updated).toBe(true);
      } finally {
        authClient.setSession(null);
      }
    });

    it('adds and deduplicates buyer vendors with optional rfqId and renders RFQ invitation toasts', async () => {
      const postVendorResponses = [
        {
          ok: true,
          status: 201,
          data: { onboardingEmailStatus: 'pending' },
          rfqInvite: { rfqId: 'rfq-1', rfqNumber: 'RFQ-INV-101', invitedCount: 1 },
        },
        {
          ok: true,
          status: 200,
          existingVendor: true,
          data: { onboardingEmailStatus: 'account_exists' },
          rfqInvite: { rfqId: 'rfq-1', rfqNumber: 'RFQ-INV-101', invitedCount: 1 },
        },
        {
          ok: true,
          status: 201,
          data: { onboardingEmailStatus: 'sent' },
          rfqInvite: { rfqId: 'rfq-2', rfqNumber: 'RFQ-INV-102', invitedCount: 1 },
        },
      ];
      let postIndex = 0;

      const vendorDraft = {
        name: 'RFQ Invite Forge',
        contactPerson: 'Neeraj Kulkarni',
        email: 'neeraj@rfqforge.in',
        phone: '9876501234',
        majorCategory: 'Mechanical',
        minorCategories: ['Valves'],
        location: 'Pune, Maharashtra',
        rating: 4.5,
        source: 'buyer_manual' as const,
        rfqId: 'rfq-1',
      };

      mockFetch.mockImplementation(async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        if (u.includes('/api/vendors') && init?.method === 'POST') {
          const next = postVendorResponses[postIndex++] || postVendorResponses[postVendorResponses.length - 1];
          const id = next.rfqInvite.rfqNumber === 'RFQ-INV-102' ? 'v-inv-sent' : 'v-inv-queued';
          return {
            ok: next.ok,
            status: next.status,
            json: async () => ({
              success: true,
              existingVendor: Boolean(next.existingVendor),
              data: { ...vendorDraft, id, onboardingEmailStatus: next.data.onboardingEmailStatus },
              rfqInvite: next.rfqInvite,
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => (u.includes('/api/rfqs') ? [] : { success: true, data: {} }),
        };
      });

      let currentCtx!: ReturnType<typeof useApp>;
      const Capture = () => {
        currentCtx = useApp();
        return null;
      };
      render(
        <AppProvider>
          <Capture />
        </AppProvider>
      );

      await waitFor(() => expect(currentCtx).toBeDefined());

      // 1. New vendor invited with credentials queued ('pending')
      await act(async () => {
        await currentCtx.addBuyerVendor(vendorDraft);
      });
      expect(currentCtx.buyerVendors.filter((v) => v.id === 'v-inv-queued')).toHaveLength(1);
      expect(currentCtx.toastMessage).toEqual({
        title: UI_STRINGS.vendorOnboarding.credentialsQueuedTitle,
        description: formatString(UI_STRINGS.vendorOnboarding.credentialsQueuedInvitedMessage, {
          name: vendorDraft.name,
          email: vendorDraft.email,
          rfqNumber: 'RFQ-INV-101',
        }),
        type: 'success',
      });

      // 2. Existing vendor invited ('account_exists') deduplicates buyerVendors without adding a duplicate entry
      await act(async () => {
        await currentCtx.addBuyerVendor(vendorDraft);
      });
      expect(currentCtx.buyerVendors.filter((v) => v.id === 'v-inv-queued')).toHaveLength(1);
      expect(currentCtx.toastMessage).toEqual({
        title: UI_STRINGS.vendorOnboarding.addedTitle,
        description: formatString(UI_STRINGS.vendorOnboarding.accountExistsInvitedMessage, {
          name: vendorDraft.name,
          rfqNumber: 'RFQ-INV-101',
        }),
        type: 'success',
      });

      // 3. New vendor invited with immediate email dispatch ('sent')
      await act(async () => {
        await currentCtx.addBuyerVendor({ ...vendorDraft, rfqId: 'rfq-2' });
      });
      expect(currentCtx.toastMessage).toEqual({
        title: UI_STRINGS.vendorOnboarding.addedTitle,
        description: formatString(UI_STRINGS.vendorOnboarding.credentialsSentInvitedMessage, {
          name: vendorDraft.name,
          email: vendorDraft.email,
          rfqNumber: 'RFQ-INV-102',
        }),
        type: 'success',
      });
    });
  });

  describe('Admin infra-control store hydration & mutation sync', () => {
    it('hydrates via ensureRouteData, handles loadMore/errors, and syncs create/convert/delete into buyerAccounts & buyerVendors', async () => {
      try {
        const rawCtx = await mountStore(STORE_RFQ_FIXTURES[0] as unknown as RFQItem);
        const ctx = () => {
          const val = rawCtx() as ReturnType<typeof useApp> | null;
          if (!val) throw new Error('AppContext unavailable');
          return val;
        };
        authClient.setSession(
          {
            id: 'adm-store-1',
            email: 'admin@procucev.com',
            name: 'Platform Admin',
            role: 'admin',
            orgId: 'org-admin',
            orgName: 'Procucev',
          },
          'admin-tok'
        );
        const defaultImpl = mockFetch.getMockImplementation();
        let accountsFetchMode: 'initial' | 'moreFail' | 'moreOk' | 'reject' = 'initial';
        mockFetch.mockImplementation((url: string, init?: { method?: string; body?: string }) => {
          if (typeof url === 'string' && url.includes('/api/admin/accounts')) {
            if (accountsFetchMode === 'reject') {
              return Promise.reject(new Error('network drop'));
            }
            if (accountsFetchMode === 'moreFail') {
              return Promise.resolve({
                ok: false,
                status: 500,
                json: async () => ({ success: false, error: 'Page fetch failed' }),
              });
            }
            if (accountsFetchMode === 'moreOk') {
              return Promise.resolve({
                ok: true,
                status: 200,
                json: async () => ({
                  success: true,
                  accounts: [
                    {
                      id: 'buyer-acc-1',
                      companyName: 'Larsen & Toubro Limited',
                      name: 'Vikram Malhotra',
                      email: 'buyer@procucev.com',
                      phone: '+919820144820',
                      address: 'Mumbai',
                      registerDate: '2026-08-29T00:00:00.000Z',
                      role: 'buyer',
                      status: 'Active',
                    },
                    {
                      id: 'v-append-99',
                      companyName: 'Appended Hydraulics',
                      name: 'Rajesh Kumar',
                      email: 'rajesh@hydraulics.in',
                      phone: '+919900112233',
                      address: 'Chennai',
                      registerDate: '2026-09-05T00:00:00.000Z',
                      role: 'vendor',
                      status: 'Inactive',
                    },
                  ],
                  counts: { buyersCount: 1, vendorsCount: 2, allAccountsCount: 3, rfqsCount: 1 },
                  totalMatching: 3,
                  hasMore: false,
                }),
              });
            }
            return Promise.resolve({
              ok: true,
              status: 200,
              json: async () => ({
                success: true,
                accounts: [
                  {
                    id: 'buyer-acc-1',
                    companyName: 'Larsen & Toubro Limited',
                    name: 'Vikram Malhotra',
                    email: 'buyer@procucev.com',
                    phone: '+919820144820',
                    address: 'Mumbai',
                    registerDate: '2026-08-29T00:00:00.000Z',
                    role: 'buyer',
                    status: 'Active',
                  },
                  {
                    id: 'v-existing-1',
                    companyName: 'Apex Supplies Ltd.',
                    name: 'Rajesh Nair',
                    email: 'v1@procucev.com',
                    phone: '+919820144821',
                    address: 'Pune',
                    registerDate: '2026-08-30T00:00:00.000Z',
                    role: 'vendor',
                    status: 'Active',
                  },
                ],
                counts: { buyersCount: 1, vendorsCount: 2, allAccountsCount: 3, rfqsCount: 1 },
                totalMatching: 3,
                hasMore: true,
              }),
            });
          }
          return defaultImpl ? defaultImpl(url, init) : Promise.resolve({ ok: true, status: 200, json: async () => ({ success: true, data: {} }) });
        });

        await act(async () => {
          await ctx().ensureRouteData('/admin/infra-control', 'admin');
        });
        expect(ctx().adminAccountsCounts?.allAccountsCount).toBe(3);
        expect(ctx().adminAccountsHasMore).toBe(true);

        // ensureAdminAccounts without force short-circuits when already loaded
        const callsBeforeShortCircuit = mockFetch.mock.calls.filter(([u]) => String(u).includes('/api/admin/accounts')).length;
        await act(async () => {
          await ctx().ensureAdminAccounts();
        });
        expect(mockFetch.mock.calls.filter(([u]) => String(u).includes('/api/admin/accounts')).length).toBe(callsBeforeShortCircuit);

        // loadMore failure branch
        accountsFetchMode = 'moreFail';
        await act(async () => {
          await ctx().loadMoreAdminAccounts();
        });
        expect(ctx().adminAccountsError).toBe('Page fetch failed');

        // loadMore success + deduplication branch
        accountsFetchMode = 'moreOk';
        await act(async () => {
          await ctx().loadMoreAdminAccounts();
        });
        expect(ctx().adminAccounts.some((a) => a.id === 'v-append-99')).toBe(true);
        expect(ctx().buyerVendors.some((v) => v.id === 'v-append-99')).toBe(true);

        // loadMore when hasMore=false returns early without fetching
        const countBeforeNoMore = mockFetch.mock.calls.filter(([u]) => String(u).includes('/api/admin/accounts')).length;
        await act(async () => {
          await ctx().loadMoreAdminAccounts();
        });
        expect(mockFetch.mock.calls.filter(([u]) => String(u).includes('/api/admin/accounts')).length).toBe(countBeforeNoMore);

        // refreshAdminAccounts network error propagates surfaced client message
        accountsFetchMode = 'reject';
        await act(async () => {
          await ctx().refreshAdminAccounts();
        });
        expect(ctx().adminAccountsError).toBe('network drop');

        // applyAdminAccountMutation: create sparse buyer, create vendor with profile, convert vendor->buyer with profile, delete buyer
        act(() => {
          ctx().applyAdminAccountMutation('create', {
            success: true,
            account: {
              id: 'adm-buyer-created',
              companyName: '',
              name: '',
              email: 'neha@newbuyer.com',
              phone: '',
              address: '',
              registerDate: '',
              role: 'buyer',
              status: 'Active',
            },
            counts: { buyersCount: 2, vendorsCount: 2, allAccountsCount: 4, rfqsCount: 1 },
          });
          ctx().applyAdminAccountMutation('create', {
            success: true,
            account: {
              id: 'adm-vendor-with-prof',
              companyName: 'With Profile Vendor',
              name: 'Suresh',
              email: 'suresh@withprof.com',
              phone: '+919900001111',
              address: 'Surat',
              registerDate: '2026-10-02T00:00:00.000Z',
              role: 'vendor',
              status: 'Active',
            },
            vendorProfile: {
              id: 'adm-vendor-with-prof',
              name: 'With Profile Vendor',
              contactPerson: 'Suresh',
              email: 'suresh@withprof.com',
              phone: '+919900001111',
              location: 'Surat',
              majorCategory: 'Pumps',
              minorCategories: [],
              rating: 4.5,
            } as unknown as VendorEntry,
            counts: { buyersCount: 2, vendorsCount: 3, allAccountsCount: 5, rfqsCount: 1 },
          });
        });
        expect(ctx().buyerAccounts.some((b) => b.id === 'adm-buyer-created')).toBe(true);
        expect(ctx().buyerVendors.some((v) => v.id === 'adm-vendor-with-prof')).toBe(true);

        act(() => {
          ctx().applyAdminAccountMutation('convert', {
            success: true,
            account: {
              id: 'v-append-99',
              companyName: 'Appended Hydraulics',
              name: 'Rajesh Kumar',
              email: 'rajesh@hydraulics.in',
              phone: '+919900112233',
              address: 'Chennai',
              registerDate: '2026-09-05T00:00:00.000Z',
              role: 'buyer',
              status: 'Active',
            },
            buyerProfile: {
              id: 'v-append-99',
              userId: 'v-append-99',
              organizationName: 'Appended Hydraulics',
              brandName: 'Appended Hydraulics',
              corporateEmail: 'rajesh@hydraulics.in',
              contactPerson: 'Rajesh Kumar',
              mobileNumber: '+919900112233',
              gstin: '',
              industrySector: 'Industrial',
              sourcingMode: 'mode_2',
              subscriptionPlan: 'free_trial',
              remainingFreeRFQs: 3,
              accountSource: 'web_registration',
              status: 'ACTIVE_VERIFIED',
              primaryPlantLocation: 'Chennai',
              supportedMajorCategories: [],
              totalRFQsCreated: 0,
              totalSpend: '0',
              syncTimestamp: '2026-09-05',
              createdDate: '2026-09-05',
            } as unknown as BuyerAccount,
            counts: { buyersCount: 3, vendorsCount: 1, allAccountsCount: 4, rfqsCount: 1 },
          });
        });
        expect(ctx().buyerAccounts.some((b) => b.id === 'v-append-99')).toBe(true);
        expect(ctx().buyerVendors.some((v) => v.id === 'v-append-99')).toBe(false);

        act(() => {
          ctx().applyAdminAccountMutation('delete', {
            success: true,
            removedId: 'adm-buyer-created',
            removedEmail: 'neha@newbuyer.com',
            counts: { buyersCount: 2, vendorsCount: 1, allAccountsCount: 3, rfqsCount: 1 },
          });
        });
        expect(ctx().buyerAccounts.some((b) => b.id === 'adm-buyer-created')).toBe(false);
      } finally {
        authClient.setSession(null);
      }
    });
  });
});
