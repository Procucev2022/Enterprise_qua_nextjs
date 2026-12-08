import React, { useEffect } from 'react';
import { render, screen, act, waitFor } from '@testing-library/react';
import {
  AppProvider,
  useApp,
  dedupeRequest,
  clearInFlightRequests,
  getSessionCache,
  setSessionCache,
  clearSessionCache,
  getLastHistoricalDataError,
} from '@/lib/store';
import { RFQ_MODES, ROUTE_DATA_FRESH_MS } from '@/lib/constants';
import { recordApiMutation } from '@/lib/apiMutationTracker';
import { authClient } from '@/lib/authClient';
import * as rfqClient from '@/lib/rfqClient';
import * as buyerProfileClient from '@/lib/buyerProfileClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import { logger } from '@/lib/logger';

jest.mock('@/lib/rfqClient', () => {
  const actual = jest.requireActual('@/lib/rfqClient');
  return {
    ...actual,
    createRFQ: jest.fn().mockResolvedValue({ success: true, rfq: { id: 'rfq-1', rfqNumber: 'RFQ-001', title: 'Default' } }),
    fetchRFQList: jest.fn().mockResolvedValue({ success: true, rfqs: [] }),
    fetchAllRFQs: jest.fn().mockResolvedValue({ success: true, rfqs: [] }),
    fetchVendorRfqCredits: jest.fn().mockResolvedValue({ success: true, data: { credits: 10, unlockedRfqIds: [] } }),
    downloadAndUnlockRFQ: jest.fn().mockResolvedValue({ success: true, alreadyUnlocked: false, freeCreditsRemaining: 4 }),
    getVendorRfqCredits: jest.fn().mockResolvedValue({
      success: true,
      data: {
        credits: 10,
        freeCreditsAllocated: 5,
        freeCreditsUsed: 1,
        unlockedRfqIds: ['rfq-1'],
      },
    }),
  };
});

jest.mock('@/lib/buyerProfileClient', () => {
  const actual = jest.requireActual('@/lib/buyerProfileClient');
  return {
    ...actual,
    fetchCategoryTaxonomy: jest.fn().mockResolvedValue({
      success: true,
      data: [{ majorCategory: 'Civil Works', minorCategories: ['Piling'] }],
    }),
  };
});

describe('lib/store.tsx Dedicated Booster Suite', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    sessionStorage.clear();
    localStorage.clear();
    (rfqClient.fetchRFQList as jest.Mock).mockResolvedValue({ success: true, rfqs: [] });
    (rfqClient.downloadAndUnlockRFQ as jest.Mock).mockResolvedValue({ success: true, alreadyUnlocked: false, freeCreditsRemaining: 4 });
    (buyerProfileClient.fetchCategoryTaxonomy as jest.Mock).mockResolvedValue({
      success: true,
      data: [{ majorCategory: 'Civil Works', minorCategories: ['Piling'] }],
    });
  });

  describe('Standalone Cache & Dedupe Helpers', () => {
    test('dedupeRequest reuses in-flight promise and cleans up key after settling', async () => {
      let resolveFirst: (val: string) => void = () => { };
      const promise1 = new Promise<string>((res) => {
        resolveFirst = res;
      });

      const p1 = dedupeRequest('test-key', () => promise1);
      const p2 = dedupeRequest('test-key', () => Promise.resolve('second-call-not-used'));

      expect(p1).toBe(p2);

      resolveFirst('first-value');
      const val1 = await p1;
      const val2 = await p2;
      expect(val1).toBe('first-value');
      expect(val2).toBe('first-value');

      // Next call after settlement creates a new promise
      const p3 = dedupeRequest('test-key', () => Promise.resolve('fresh-call'));
      expect(await p3).toBe('fresh-call');
    });

    test('clearInFlightRequests makes the next caller start its own request, which a stale settle does not evict', async () => {
      let resolveStale: (val: string) => void = () => { };
      const stale = dedupeRequest('session-key', () => new Promise<string>((res) => { resolveStale = res; }));

      clearInFlightRequests();
      let resolveFresh: (val: string) => void = () => { };
      const fresh = dedupeRequest('session-key', () => new Promise<string>((res) => { resolveFresh = res; }));
      expect(fresh).not.toBe(stale);

      // The previous session's request settling must not remove the new session's entry.
      resolveStale('previous-session');
      await stale;
      expect(dedupeRequest('session-key', () => Promise.resolve('unused'))).toBe(fresh);

      resolveFresh('current-session');
      expect(await fresh).toBe('current-session');
    });

    test('getSessionCache, setSessionCache, and clearSessionCache execute safely', () => {
      expect(getSessionCache('vendors')).toBeNull();
      setSessionCache('vendors', [{ id: 'v1' }]);
      clearSessionCache();
      expect(sessionStorage.getItem('procucev_cache_vendors')).toBeNull();
    });
  });

  describe('useApp vendor unlock and ensure methods', () => {
    let capturedApp: ReturnType<typeof useApp> | null = null;

    function TestConsumer({ onReady }: { onReady: (app: ReturnType<typeof useApp>) => void }) {
      const app = useApp();
      useEffect(() => {
        onReady(app);
      }, [app, onReady]);
      return <div data-testid="ready">Store Ready</div>;
    }

    beforeEach(() => {
      capturedApp = null;
      global.fetch = jest.fn().mockImplementation((url: string) => {
        if (url.includes('/api/bootstrap')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                vendors: [
                  { id: 'v-1', name: 'Vendor 1', email: 'procucevvendor@gmail.com', subscriptionPlan: 'premium', rfqDownloadsUsed: 2 },
                  { id: 'v-2', name: 'Vendor 2', email: 'v2@test.com', subscriptionPlan: 'connect' },
                ],
                evaluations: [{ id: 'ev-1', vendorName: 'Vendor 1' }],
                buyerAccounts: [{ id: 'b-1', organizationName: 'Buyer Corp' }],
                auditLogs: [{ id: 'a-1', action: 'LOGIN' }],
                systemConfig: { maintenanceMode: false },
              },
            }),
          });
        }
        if (url.includes('/api/rfqs')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: [
                { id: 'rfq-1', rfqNumber: 'RFQ-001', title: 'Pumps', status: 'Quotes Pending' },
              ],
            }),
          });
        }
        if (url.includes('/api/buyer-accounts/active')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: { id: 'b-active', organizationName: 'Active Org' },
            }),
          });
        }
        if (url.includes('/api/vendors/')) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              data: {
                credits: 10,
                freeCreditsAllocated: 5,
                freeCreditsUsed: 1,
                unlockedRfqIds: ['rfq-1'],
              },
            }),
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: [] }),
        });
      });
    });

    test('unlockRFQForVendor handles success, credit decrements, and errors', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );

      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Mock downloadAndUnlockRFQ success with credit updates
      (rfqClient.downloadAndUnlockRFQ as jest.Mock).mockResolvedValueOnce({
        success: true,
        alreadyUnlocked: false,
        freeCreditsRemaining: 4,
      });

      let unlockRes;
      await act(async () => {
        unlockRes = await capturedApp?.unlockRFQForVendor('rfq-100');
      });
      expect(unlockRes).toEqual({ success: true, alreadyUnlocked: false });
      expect(capturedApp?.vendorFreeCreditsRemaining).toBe(4);
      expect(capturedApp?.vendorUnlockedRfqIds).toContain('rfq-100');

      // Mock alreadyUnlocked: true
      (rfqClient.downloadAndUnlockRFQ as jest.Mock).mockResolvedValueOnce({
        success: true,
        alreadyUnlocked: true,
      });
      await act(async () => {
        unlockRes = await capturedApp?.unlockRFQForVendor('rfq-100');
      });
      expect(unlockRes).toEqual({ success: true, alreadyUnlocked: true });

      // Mock downloadAndUnlockRFQ failure (exhausted)
      (rfqClient.downloadAndUnlockRFQ as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'Free credits exhausted',
        exhausted: true,
      });
      await act(async () => {
        unlockRes = await capturedApp?.unlockRFQForVendor('rfq-200');
      });
      expect(unlockRes).toEqual({
        success: false,
        error: 'Free credits exhausted',
        exhausted: true,
        alreadyUnlocked: false,
      });
    });

    test('ensureRFQs, ensureBootstrapData, ensureActiveBuyerAccount, ensureCategoryTaxonomy force variations', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue('jwt-token-123');
      (rfqClient.fetchRFQList as jest.Mock).mockResolvedValue({
        success: true,
        rfqs: [{ id: 'rfq-force-1', rfqNumber: 'RFQ-F1', title: 'Valves' }],
      });
      (buyerProfileClient.fetchCategoryTaxonomy as jest.Mock).mockResolvedValue({
        success: true,
        data: [{ majorCategory: 'Civil Works', minorCategories: ['Piling'] }],
      });

      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Load bootstrap once, then verify both shared loaders use its warm cache.
      await act(async () => {
        await capturedApp?.ensureVendors(true);
        await capturedApp?.ensureVendors(false);
        await capturedApp?.ensureVendorEvaluations(false);
      });

      // ensureRFQs
      await act(async () => {
        await capturedApp?.ensureRFQs(true);
        await capturedApp?.ensureRFQs(false);
      });

      // ensureRouteData
      await act(async () => {
        await capturedApp?.ensureRouteData('buyer');
        await capturedApp?.ensureRouteData('vendor');
        await capturedApp?.ensureRouteData('category_manager');
        await capturedApp?.ensureRouteData('admin');
        await capturedApp?.ensureVendors(true);
        await capturedApp?.ensureVendors(false);
        await capturedApp?.ensureVendorEvaluations(true);
        await capturedApp?.ensureVendorEvaluations(false);
        await capturedApp?.ensureAIFeed(true);
        await capturedApp?.ensureAIFeed(false);
      });

      // ensureActiveBuyerAccount
      await act(async () => {
        await capturedApp?.ensureActiveBuyerAccount(true);
        await capturedApp?.ensureActiveBuyerAccount(false);
      });

      // ensureCategoryTaxonomy
      await act(async () => {
        await capturedApp?.ensureCategoryTaxonomy(true);
        await capturedApp?.ensureCategoryTaxonomy(false);
      });

      expect(capturedApp?.categoryTaxonomy.length).toBeGreaterThan(0);

      // A signed-out caller clears the AI feed without making a request.
      jest.spyOn(authClient, 'getToken').mockReturnValue(null);
      await act(async () => {
        await capturedApp?.ensureAIFeed(true);
      });
    });

    test('signed out state clears RFQs, activeBuyerAccount, and taxonomy', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue(null);

      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      await act(async () => {
        await capturedApp?.ensureRFQs(true);
        await capturedApp?.ensureActiveBuyerAccount(true);
        await capturedApp?.ensureCategoryTaxonomy(true);
      });

      expect(capturedApp?.rfqs).toEqual([]);
      expect(capturedApp?.activeBuyerAccount).toBeNull();
      expect(capturedApp?.categoryTaxonomy).toEqual([]);
    });

    test('refreshCategoryTaxonomy falls back to default taxonomy when API returns empty or fails', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue('token-xyz');
      (buyerProfileClient.fetchCategoryTaxonomy as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'API down',
      });

      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      await act(async () => {
        await capturedApp?.ensureCategoryTaxonomy(true);
      });

      expect(capturedApp?.categoryTaxonomy.length).toBeGreaterThan(0);
    });

    test('state setters update UI state without regressions', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      act(() => {
        capturedApp?.setCurrentRole('vendor');
        capturedApp?.setActiveTab('quotations');
        capturedApp?.setSelectedRFQForMatrix({ id: 'rfq-sel-1', rfqNumber: 'RFQ-S1' } as any);
        capturedApp?.setSelectedRFQForDeepDive({ id: 'rfq-sel-2', rfqNumber: 'RFQ-S2' } as any);
        capturedApp?.setSelectedVendorEvaluation({ id: 'ev-sel', vendorName: 'Vendor Sel' } as any);
        capturedApp?.setTheme('dark');
        capturedApp?.toggleTheme();
      });

      expect(capturedApp?.currentRole).toBe('vendor');
      expect(capturedApp?.selectedRFQForMatrix?.id).toBe('rfq-sel-1');
      expect(capturedApp?.selectedRFQForDeepDive?.id).toBe('rfq-sel-2');
      expect(capturedApp?.selectedVendorEvaluation?.id).toBe('ev-sel');
    });

    test('processHistoricalPurchaseData handles network errors, API failure payloads, and success', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      const vendorRecords: any = [
        { companyName: 'Old Vendor', contactPerson: 'John', email: 'v@test.com', phone: '9876543210', categoriesMappedByBuyer: true, firstSetMajorCategory: 'Mechanical' },
      ];

      // Network error
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network drop on import'));
      let count = await capturedApp?.processHistoricalPurchaseData('1_year', vendorRecords);
      expect(count).toBe(0);

      // API error with data.error
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, error: 'Malformed records' }),
      });
      count = await capturedApp?.processHistoricalPurchaseData('1_year', vendorRecords);
      expect(count).toBe(0);

      // API error with data.message
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, message: 'Schema failure' }),
      });
      count = await capturedApp?.processHistoricalPurchaseData('2_years', vendorRecords);
      expect(count).toBe(0);

      // HTTP 502 with statusText
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => { throw new Error('Not JSON'); },
      });
      count = await capturedApp?.processHistoricalPurchaseData('3_years', vendorRecords);
      expect(count).toBe(0);

      // Success
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          importedCount: 5,
          totalProcessed: 5,
          mappedCount: 3,
        }),
      });
      count = await capturedApp?.processHistoricalPurchaseData('1_year', vendorRecords);
      expect(count).toBe(5);
    });

    test('approvePO covers object vendorId, numeric vendorName, and error handling', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Object with id & name
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          poNumber: 'PO-TEST-001',
          issueDate: '2026-10-25',
          shaSignature: 'sha256-mock',
          lineItems: [],
        }),
      });
      let res = await capturedApp?.approvePO(
        'RFQ-001',
        { id: 'v-obj-1', name: 'Vendor Object 1' } as any,
        'Vendor Object 1',
        50000
      );
      expect(res?.success).toBe(true);

      // Object with vendorId & vendorName
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          poNumber: 'PO-TEST-002',
          issueDate: '2026-10-25',
          shaSignature: 'sha256-mock',
        }),
      });
      res = await capturedApp?.approvePO(
        'RFQ-001',
        { vendorId: 'v-obj-2', vendorName: 'Vendor Object 2' } as any,
        'Vendor Object 2',
        75000
      );
      expect(res?.success).toBe(true);

      // Numeric vendorName parameter (effectiveAmount fallback) and null vendorId
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true, poNumber: 'PO-NUM-1' }),
      });
      res = await capturedApp?.approvePO('RFQ-001', null as any, 99000 as any, 0);
      expect(res?.success).toBe(true);

      // Server error
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, error: 'Budget exceeded' }),
      });
      res = await capturedApp?.approvePO('RFQ-001', 'v-1', 'Vendor 1', 100000);
      expect(res?.success).toBe(false);
      expect(res?.error).toBe('Budget exceeded');

      // Network throw
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Transport crash'));
      res = await capturedApp?.approvePO('RFQ-001', 'v-1', 'Vendor 1', 100000);
      expect(res?.success).toBe(false);
    });

    test('triggerChannelChaser covers companyName, Supplier fallback, and batch chaser', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      act(() => {
        // All pending suppliers
        capturedApp?.triggerChannelChaser('RFQ-001', 'call', 'all pending suppliers', 'Urgent quote needed');
        capturedApp?.triggerChannelChaser('RFQ-001', 'sms', '', undefined, true);
        capturedApp?.triggerChannelChaser('RFQ-001', 'email', 'Acme', undefined, true);
        capturedApp?.triggerBatchChannelChaser('RFQ-001', ['call', 'whatsapp', 'sms']);
      });

      expect(screen.getByTestId('ready')).toBeInTheDocument();
    });

    test('matchVendorsForRFQ and addNewRFQ cover category matching and deduplication', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Mock createRFQ
      (rfqClient.createRFQ as jest.Mock).mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-new-1',
          rfqNumber: 'RFQ-NEW-001',
          title: 'Mechanical Seals',
          sourcingMode: 'mode_1',
          assignedVendors: [],
          extractedEntities: [
            { id: 'e-1', itemName: 'Seal 50mm', quantity: 2, unit: 'Nos', majorCategory: 'Mechanical', minorCategory: 'Seals' },
          ],
        },
      });

      let created: any;
      await act(async () => {
        created = await capturedApp?.addNewRFQ({
          title: 'Mechanical Seals',
          category: 'Mechanical',
          sourcingMode: 'mode_1',
          extractedEntities: [
            { id: 'e-1', itemName: 'Seal 50mm', quantity: 2, unit: 'Nos', category: 'Mechanical' } as any,
          ],
        } as any);
      });

      expect(created?.rfqNumber).toBe('RFQ-NEW-001');
    });

    test('ensureRouteData exercises all buyer subpaths, vendor role, and admin role', async () => {
      jest.spyOn(authClient, 'getToken').mockReturnValue('valid-token-route');

      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      const paths = [
        '/buyer',
        '/buyer/dashboard',
        '/buyer/command-center',
        '/buyer/rfq-summary',
        '/buyer/rfqs',
        '/buyer/rfq-details/123',
        '/buyer/quote-matrix',
        '/buyer/vendor-summary',
        '/buyer/vendor-evaluation-summary',
        '/buyer/profile',
        '/buyer/ingestion-wizard',
        '/buyer/buyer-directory',
        '/buyer/subscription-center',
        '/buyer/billing-history',
        '/buyer/other-unmatched',
      ];

      await act(async () => {
        for (const p of paths) {
          await capturedApp?.ensureRouteData(p, 'buyer');
        }
        await capturedApp?.ensureRouteData('/vendor/dashboard', 'vendor');
        await capturedApp?.ensureRouteData('/vendor/rfq-details?rfq=123', 'vendor');
        await capturedApp?.ensureRouteData('/admin/overview', 'admin');
        await capturedApp?.ensureRouteData('/category-manager/kanban', 'category_manager');
        await capturedApp?.ensureRouteData('/category-manager/rfq-details?rfq=123', 'category_manager');
      });

      expect(screen.getByTestId('ready')).toBeInTheDocument();
    });

    const bootstrapCalls = () => (global.fetch as jest.Mock).mock.calls
      .filter(([url]) => String(url).includes('/api/bootstrap')).length;

    async function renderSettledProvider(token: string) {
      jest.spyOn(authClient, 'getToken').mockReturnValue(token);
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());
      // Let the provider's own startup loads settle so only the route loads below are counted.
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    test('a stale management or unrecognised-role route load sends one shared /api/bootstrap request', async () => {
      await renderSettledProvider('valid-token-dedupe');

      for (const [routePath, role] of [
        ['/category-manager/kanban', 'category_manager'],
        ['/admin/overview', 'admin'],
        ['/somewhere', 'custom_role'],
      ] as const) {
        // A write makes every loaded collection stale, so this load must reload the bootstrap data once.
        recordApiMutation();
        const before = bootstrapCalls();
        await act(async () => {
          await capturedApp?.ensureRouteData(routePath, role as never);
        });
        expect(bootstrapCalls() - before).toBe(1);
      }
    });

    test('page changes inside the freshness window reuse loaded data until a write or the window ends', async () => {
      await renderSettledProvider('valid-token-fresh');
      // The provider picks the list endpoint from its own role, so both RFQ list reads are counted.
      const rfqListCalls = () =>
        (rfqClient.fetchAllRFQs as jest.Mock).mock.calls.length + (rfqClient.fetchRFQList as jest.Mock).mock.calls.length;
      const loadConsole = () => act(async () => {
        await capturedApp?.ensureRouteData('/category-manager/kanban', 'category_manager');
      });

      recordApiMutation();
      await loadConsole();
      const bootstrapAfterFirst = bootstrapCalls();
      const rfqsAfterFirst = rfqListCalls();

      // Inside the window with no write since the loads started: nothing is fetched again.
      await loadConsole();
      expect(bootstrapCalls()).toBe(bootstrapAfterFirst);
      expect(rfqListCalls()).toBe(rfqsAfterFirst);

      // A write that settles afterwards makes the next page change reload once, through the shared request.
      recordApiMutation();
      await loadConsole();
      expect(bootstrapCalls()).toBe(bootstrapAfterFirst + 1);
      expect(rfqListCalls()).toBeGreaterThan(rfqsAfterFirst);

      // With no further write, the data goes stale when the window ends.
      const rfqsAfterWrite = rfqListCalls();
      const later = Date.now() + ROUTE_DATA_FRESH_MS + 1;
      const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(later);
      try {
        await loadConsole();
      } finally {
        nowSpy.mockRestore();
      }
      expect(bootstrapCalls()).toBe(bootstrapAfterFirst + 2);
      expect(rfqListCalls()).toBeGreaterThan(rfqsAfterWrite);
    });

    test('a vendor page change reloads RFQ credits only when they are stale', async () => {
      await renderSettledProvider('valid-token-vendor-fresh');
      const creditCalls = () => (rfqClient.fetchVendorRfqCredits as jest.Mock).mock.calls.length;
      const loadDashboard = () => act(async () => {
        await capturedApp?.ensureRouteData('/vendor/dashboard', 'vendor');
      });

      recordApiMutation();
      await loadDashboard();
      const afterFirst = creditCalls();
      expect(afterFirst).toBeGreaterThan(0);

      await loadDashboard();
      expect(creditCalls()).toBe(afterFirst);

      recordApiMutation();
      await loadDashboard();
      expect(creditCalls()).toBeGreaterThan(afterFirst);
    });

    test('a failed load is not reused, so the next page change retries it', async () => {
      await renderSettledProvider('valid-token-failed-load');
      const creditCalls = () => (rfqClient.fetchVendorRfqCredits as jest.Mock).mock.calls.length;
      const loadDashboard = () => act(async () => {
        await capturedApp?.ensureRouteData('/vendor/dashboard', 'vendor');
      });

      recordApiMutation();
      (rfqClient.fetchVendorRfqCredits as jest.Mock).mockResolvedValue({ success: false, error: 'unavailable' });
      try {
        await loadDashboard();
        const afterFailure = creditCalls();
        await loadDashboard();
        expect(creditCalls()).toBeGreaterThan(afterFailure);
      } finally {
        (rfqClient.fetchVendorRfqCredits as jest.Mock).mockResolvedValue({ success: true, data: { credits: 10, unlockedRfqIds: [] } });
      }
    });

    test('addAuditLog writes the event to the frontend log and never posts it to the server or the audit list', async () => {
      authClient.setSession(
        { id: 'usr-1', email: 'buyer@procucev.com', name: 'Buyer', role: 'buyer', orgId: 'org-1', orgName: 'Org' },
        'test-session-token'
      );
      global.fetch = jest.fn().mockImplementation(() =>
        Promise.resolve({ ok: true, status: 200, statusText: 'OK', json: async () => ({ success: true, data: [] }) })
      ) as unknown as typeof fetch;

      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());
      const auditCountBefore = capturedApp?.auditLogs.length ?? 0;

      await act(async () => {
        await capturedApp?.addAuditLog('Action Buyer');
        await capturedApp?.addAuditLog('Action on RFQ', 'RFQ-100');
      });

      const requestedUrls = (global.fetch as jest.Mock).mock.calls.map(([url]) => url);
      expect(requestedUrls).not.toContain('/api/audit');
      expect(capturedApp?.auditLogs).toHaveLength(auditCountBefore);
      expect(logger.getLogs({ category: 'AUDIT_TRAIL' })).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ level: 'INFO', message: 'Action Buyer' }),
          expect.objectContaining({ level: 'INFO', message: 'Action on RFQ', metadata: expect.objectContaining({ rfqNumber: 'RFQ-100' }) }),
        ])
      );
    });

    test('updateRFQ handles longer assignedVendors, fallback to changes or empty', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Mock updateRFQ in rfqClient
      const rfqClientModule = require('@/lib/rfqClient');
      jest.spyOn(rfqClientModule, 'updateRFQ').mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-up-1',
          rfqNumber: 'RFQ-UP-001',
          title: 'Updated RFQ',
          assignedVendors: [{ id: 'v-1' }],
        },
      });

      let updated: any;
      await act(async () => {
        updated = await capturedApp?.updateRFQ('RFQ-UP-001', {
          title: 'Updated RFQ',
          assignedVendors: [{ id: 'v-1' }, { id: 'v-2' }] as any,
        });
      });
      expect(updated?.rfqNumber).toBe('RFQ-UP-001');

      // Failure branch
      jest.spyOn(rfqClientModule, 'updateRFQ').mockResolvedValueOnce({
        success: false,
        error: 'RFQ is locked',
      });

      await expect(
        act(async () => {
          await capturedApp?.updateRFQ('RFQ-UP-001', { title: 'Failed Edit' });
        })
      ).rejects.toThrow('RFQ is locked');
    });

    test('approvePO and triggerChannelChaser cover all remaining fallback branches', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      (global.fetch as jest.Mock).mockResolvedValue({
        ok: true,
        json: async () => ({ success: true, poNumber: 'PO-BRANCH-1', issueDate: '2026-10-25' }),
      });

      // approvePO where vendorName is not string, vendorId is object with no name or vendorName
      await capturedApp?.approvePO('RFQ-001', { someKey: 123 } as any, null as any, 1000);

      // approvePO where vendorName is not string, vendorId is not object, vendorName is null
      await capturedApp?.approvePO('RFQ-001', null as any, null as any, 1000);

      // triggerChannelChaser where rfq has no followUpData
      act(() => {
        capturedApp?.triggerChannelChaser('RFQ-NEW-001', 'call', '', 'Chasing without followUpData', true);
        capturedApp?.triggerChannelChaser('RFQ-NEW-001', 'whatsapp', 'Acme', 'WhatsApp Chaser', true);
      });

      expect(screen.getByTestId('ready')).toBeInTheDocument();
    });

    test('matchSuitableVendors covers apex email, empty categories fallback, and key fallbacks', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Seed vendors via refreshFromDB
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            vendors: [
              // Apex vendor with minorCategories
              {
                id: 'v-apex-1',
                name: 'Apex Mechanical',
                email: 'sales@apex.com',
                majorCategory: 'Mechanical',
                minorCategories: ['Seals', 'Pumps'],
                rating: 4.5,
              },
              // Vendor with clientMappedCategories and vendorSelectedCategories
              {
                id: 'v-mapped-1',
                name: 'Mapped Supplier',
                email: 'mapped@supplier.com',
                majorCategory: 'Mechanical',
                clientMappedCategories: ['Seals'],
                vendorSelectedCategories: ['Gaskets'],
                rating: 4.8,
              },
              // Vendor with no email, only name
              {
                id: 'v-noname-1',
                name: 'Only Name Co',
                majorCategory: 'Mechanical',
                minorCategories: ['Valves'],
              },
              // Vendor with no email, no name, only id
              {
                id: 'v-onlyid-1',
                majorCategory: 'Mechanical',
                minorCategories: ['Pipes'],
              },
              // Vendor with empty email, empty name, empty id
              {
                majorCategory: 'Mechanical',
                minorCategories: ['Bearings'],
              },
              // Duplicate vendor
              {
                id: 'v-mapped-1',
                email: 'mapped@supplier.com',
                majorCategory: 'Mechanical',
              },
              // Mode 2 Regional Hub vendor
              {
                id: 'v-delhi-1',
                name: 'Delhi Supplier',
                email: 'delhi@supplier.com',
                location: 'New Delhi, DL',
                majorCategory: 'Mechanical',
                source: 'buyer_manual',
              },
            ],
            evaluations: [],
            auditLogs: [],
          },
        }),
      });

      await act(async () => {
        await capturedApp?.refreshFromDB();
      });

      // Test Mode 1 matching
      const mode1Matches = capturedApp?.matchSuitableVendors(
        [{ id: 'e-1', itemName: 'Seal', majorCategory: 'Mechanical', minorCategory: 'Seals' } as any],
        'mode_1'
      );
      expect(mode1Matches).toBeDefined();

      // Test Mode 2 matching
      const mode2Matches = capturedApp?.matchSuitableVendors(
        [{ id: 'e-2', itemName: 'Valve', majorCategory: 'Mechanical', minorCategory: 'Valves' } as any],
        'mode_2'
      );
      expect(mode2Matches).toBeDefined();
    });

    test('addBuyerVendor handles onboarding email status branches and warning message', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Failed email status with warning
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            id: 'v-fail-1',
            name: 'Failed Email Vendor',
            email: 'fail@vendor.com',
            onboardingEmailStatus: 'failed',
          },
          warning: 'SMTP relay down',
        }),
      });

      let added = await capturedApp?.addBuyerVendor({
        name: 'Failed Email Vendor',
        email: 'fail@vendor.com',
      } as any);
      expect(added?.name).toBe('Failed Email Vendor');

      // Account exists status
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            id: 'v-exist-1',
            name: 'Existing Account Vendor',
            email: 'exist@vendor.com',
            onboardingEmailStatus: 'account_exists',
          },
        }),
      });

      added = await capturedApp?.addBuyerVendor({
        name: 'Existing Account Vendor',
        email: 'exist@vendor.com',
      } as any);
      expect(added?.name).toBe('Existing Account Vendor');

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            id: 'v-pending-1',
            name: 'Queued Email Vendor',
            email: 'queued@vendor.com',
            onboardingEmailStatus: 'pending',
          },
        }),
      });

      await act(async () => {
        added = await capturedApp?.addBuyerVendor({
          name: 'Queued Email Vendor',
          email: 'queued@vendor.com',
        } as any);
      });
      expect(added?.onboardingEmailStatus).toBe('pending');
      expect(capturedApp?.toastMessage).toEqual({
        title: UI_STRINGS.vendorOnboarding.credentialsQueuedTitle,
        description: formatString(UI_STRINGS.vendorOnboarding.credentialsQueuedMessage, {
          name: 'Queued Email Vendor',
          email: 'queued@vendor.com',
        }),
        type: 'success',
      });
    });

    test('getSessionCache and setSessionCache do not persist stale domain cache and clearSessionCache purges legacy keys', () => {
      const origEnv = process.env.NODE_ENV;
      try {
        (process.env as any).NODE_ENV = 'development';
        sessionStorage.setItem('procucev_cache_vendors', JSON.stringify([{ id: 'stale' }]));

        // Domain session cache is intentionally disabled so all browsers read live backend API data
        expect(getSessionCache<{ cached: boolean }>('test_key')).toBeNull();

        const setItemSpy = jest.spyOn(Storage.prototype, 'setItem');
        setSessionCache('test_save', { saved: 1 });
        expect(setItemSpy).not.toHaveBeenCalled();

        // clearSessionCache purges any legacy procucev_cache_* keys safely
        clearSessionCache();
        expect(sessionStorage.getItem('procucev_cache_vendors')).toBeNull();

        const removeItemSpy = jest.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => {
          throw new Error('Storage denied');
        });
        expect(() => clearSessionCache()).not.toThrow();
        removeItemSpy.mockRestore();
        setItemSpy.mockRestore();
      } finally {
        (process.env as any).NODE_ENV = origEnv;
      }
    });

    test('startup session revalidation syncs live user from backend and logs out when token is rejected', async () => {
      const origEnv = process.env.NODE_ENV;
      const getTokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('live-jwt-token');
      const getSessionUserSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'u-boot-1',
        email: 'stale@buyer.test',
        name: 'Stale Name',
        role: 'buyer',
        orgId: 'org-1',
        orgName: 'Stale Org',
      });
      const getSessionSpy = jest.spyOn(authClient, 'getSession');

      try {
        (process.env as any).NODE_ENV = 'development';
        localStorage.setItem('procucev_theme', 'dark');

        // 1. Live session returns refreshed name and role
        getSessionSpy.mockResolvedValueOnce({
          id: 'u-boot-1',
          email: 'live@buyer.test',
          name: 'Fresh Live Name',
          role: 'category_manager',
          orgId: 'org-1',
          orgName: 'Fresh Live Org',
        });

        let stateA: any;
        const { unmount } = render(
          <AppProvider>
            <TestConsumer onReady={(app) => { stateA = app; }} />
          </AppProvider>
        );
        await waitFor(() => {
          expect(stateA?.currentUserSession?.name).toBe('Fresh Live Name');
          expect(stateA?.currentRole).toBe('category_manager');
        });
        expect(localStorage.getItem('procucev_theme')).toBeNull();
        unmount();

        // 2. Expired/revoked token returns null -> clears session cleanly
        getSessionSpy.mockResolvedValueOnce(null);
        let stateB: any;
        const { unmount: unmountB } = render(
          <AppProvider>
            <TestConsumer onReady={(app) => { stateB = app; }} />
          </AppProvider>
        );
        await waitFor(() => {
          expect(stateB?.isLoggedIn).toBe(false);
          expect(stateB?.currentUserSession).toBeNull();
        });
        unmountB();
      } finally {
        (process.env as any).NODE_ENV = origEnv;
        getSessionSpy.mockRestore();
        getSessionUserSpy.mockRestore();
        getTokenSpy.mockRestore();
      }
    });

    test('refreshFromDB takes the plan from the vendor record, and leaves it unknown without one', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // 1. Unlimited vendor match
      jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'u-unlimited',
        email: 'procucevvendor@gmail.com',
        role: 'vendor',
      } as any);

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            vendors: [
              { id: 'v-unlim', email: 'procucevvendor@gmail.com', rfqDownloadsUsed: 10, subscriptionPlan: 'unlimited' },
            ],
            evaluations: [],
          },
        }),
      });

      await act(async () => {
        await capturedApp?.refreshFromDB();
      });

      expect(capturedApp?.vendorSubscription).toBe('unlimited');

      // 2. Select plan vendor match
      jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'u-select',
        email: 'selectvendor@test.com',
        role: 'vendor',
      } as any);

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            vendors: [
              { id: 'v-sel', email: 'selectvendor@test.com', rfqDownloadsUsed: 2, subscriptionPlan: 'select' },
            ],
            evaluations: [],
          },
        }),
      });

      await act(async () => {
        await capturedApp?.refreshFromDB();
      });

      expect(capturedApp?.vendorSubscription).toBe('select');

      // 3. Session with no vendor record. No allow-list email grants a plan, so the plan stays unknown.
      jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'u-nonvend',
        email: 'procucevvendor@gmail.com',
        role: 'vendor',
      } as any);

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            vendors: [],
            evaluations: [],
          },
        }),
      });

      await act(async () => {
        await capturedApp?.refreshFromDB();
      });

      expect(capturedApp?.vendorSubscription).toBeNull();
      expect(capturedApp?.vendorRfqDownloadsUsed).toBeNull();
    });

    test('triggerChannelChaser covers all pending suppliers, name, companyName, and Supplier fallback', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // Seed an RFQ with various vendor name fields
      act(() => {
        capturedApp?.adoptCreatedRFQ({
          id: 'rfq-chaser-vendors',
          rfqNumber: 'RFQ-CHASE-01',
          title: 'Chaser RFQ',
          status: 'Quotes Pending',
          followUpData: {
            vendors: [
              { vendorId: 'v-1', vendorName: 'Apex Tech' } as any,
              { vendorId: 'v-2', name: 'Beta Supplies' } as any,
              { vendorId: 'v-3', companyName: 'Gamma Corp' } as any,
              { vendorId: 'v-4' } as any,
            ],
            callStats: { total: 4, connected: 0 },
            whatsappStats: { total: 4, delivered: 0, read: 0 },
            smsStats: { total: 4, delivered: 0 },
            emailStats: { total: 4, sent24h: 0, opened: 0 },
          },
        } as any);
      });

      // Target "all pending suppliers"
      act(() => {
        capturedApp?.triggerChannelChaser('RFQ-CHASE-01', 'call', 'all pending suppliers', 'Calling all', true);
        capturedApp?.triggerChannelChaser('RFQ-CHASE-01', 'whatsapp', 'Beta Supplies', 'WA Beta', true);
        capturedApp?.triggerChannelChaser('RFQ-CHASE-01', 'sms', 'Gamma Corp', 'SMS Gamma', true);
        capturedApp?.triggerChannelChaser('RFQ-CHASE-01', 'call', 'Supplier', 'Calling fallback Supplier', true);
      });

      expect(screen.getByTestId('ready')).toBeInTheDocument();
    });

    test('addNewRFQ posts the RFQ and adopts the record the server returns', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      const rfqClientModule = require('@/lib/rfqClient');
      jest.spyOn(rfqClientModule, 'createRFQ').mockResolvedValueOnce({
        success: true,
        rfq: {
          id: 'rfq-cust-1',
          rfqNumber: 'RFQ-CUST-001',
          title: 'Custom Vendors RFQ',
          sourcingMode: 'mode_1',
          assignedVendors: [],
          extractedEntities: [{ id: 'e-1', itemName: 'Item 1' }],
        },
      });

      let created: any;
      await act(async () => {
        created = await capturedApp?.addNewRFQ({
          title: 'Custom Vendors RFQ',
          category: 'Pumps',
          sourcingMode: 'mode_1',
          extractedEntities: [{ itemName: 'Item 1', quantity: 1 } as any],
        } as any);
      });

      expect(created?.rfqNumber).toBe('RFQ-CUST-001');
    });

    test('processHistoricalPurchaseData handles data.message, status with text, status without text, and zero status', async () => {
      render(
        <AppProvider>
          <TestConsumer onReady={(app) => { capturedApp = app; }} />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('ready')).toBeInTheDocument());

      // 1. data.message
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, message: 'Invalid PO date format' }),
      });
      let res = await capturedApp?.processHistoricalPurchaseData('1_year', [{ companyName: 'Vendor 1' } as any]);
      expect(res).toBe(0);

      // 2. res.status with res.statusText
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 502,
        statusText: 'Bad Gateway',
        json: async () => null,
      });
      res = await capturedApp?.processHistoricalPurchaseData('1_year', [{ companyName: 'Vendor 1' } as any]);
      expect(res).toBe(0);

      // 3. res.status without res.statusText
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 500,
        statusText: '',
        json: async () => null,
      });
      res = await capturedApp?.processHistoricalPurchaseData('1_year', [{ companyName: 'Vendor 1' } as any]);
      expect(res).toBe(0);

      // 4. res.status 0
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 0,
        json: async () => null,
      });
      res = await capturedApp?.processHistoricalPurchaseData('1_year', [{ companyName: 'Vendor 1' } as any]);
      expect(res).toBe(0);
    });

    test('refreshRFQs handles category_manager, admin, fetchAllRFQs failure fallback, and total error', async () => {
      let captured: any = null;
      function TestCM() {
        captured = useApp();
        return <div data-testid="cm-ready">CM Ready</div>;
      }

      const { unmount } = render(
        <AppProvider>
          <TestCM />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('cm-ready')).toBeInTheDocument());

      // Set role to category_manager
      await act(async () => {
        captured.setCurrentRole('category_manager');
      });

      (rfqClient.fetchAllRFQs as jest.Mock).mockResolvedValueOnce({
        success: true,
        rfqs: [{ id: 'rfq-all-1', rfqNumber: 'RFQ-ALL-1', title: 'All RFQ' }],
      });

      await act(async () => {
        await captured.ensureRFQs(true);
      });
      expect(rfqClient.fetchAllRFQs).toHaveBeenCalled();

      // 2. role: category_manager with fetchAllRFQs failing, falling back to fetchRFQList
      (rfqClient.fetchAllRFQs as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'All RFQs endpoint timed out',
      });
      (rfqClient.fetchRFQList as jest.Mock).mockResolvedValueOnce({
        success: true,
        rfqs: [{ id: 'rfq-fallback-1', rfqNumber: 'RFQ-FB-1', title: 'Fallback RFQ' }],
      });

      await act(async () => {
        await captured.refreshRFQs();
      });
      expect(rfqClient.fetchRFQList).toHaveBeenCalled();

      // 3. role: admin with both failing
      await act(async () => {
        captured.setCurrentRole('admin');
      });
      (rfqClient.fetchAllRFQs as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'Forbidden',
      });
      (rfqClient.fetchRFQList as jest.Mock).mockResolvedValueOnce({
        success: false,
        error: 'List failed too',
      });
      const errSpy = jest.spyOn(logger, 'log');

      await act(async () => {
        await captured.refreshRFQs();
      });
      expect(errSpy).toHaveBeenCalledWith('ERROR', 'Failed to load RFQs', { error: 'List failed too' }, 'RFQ_STORE');
      errSpy.mockRestore();

      // 4. authClient token absent
      const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue(null as any);
      await act(async () => {
        await captured.refreshRFQs();
      });
      tokenSpy.mockRestore();

      unmount();
    });

    test('exercises store branch boosts for payment links, feed, ensure methods, and deletions', async () => {
      let captured: any = null;
      function TestConsumer() {
        captured = useApp();
        return <div data-testid="boost-ready">Boost Ready</div>;
      }

      const { unmount } = render(
        <AppProvider>
          <TestConsumer />
        </AppProvider>
      );
      await waitFor(() => expect(screen.getByTestId('boost-ready')).toBeInTheDocument());

      // 1. getLastHistoricalDataError
      expect(typeof getLastHistoricalDataError()).toBe('string');

      // 2. createVendorPaymentLink when vendor profile is not found
      const getSessionUserSpy = jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
        id: 'usr-unknown',
        email: 'unknown-vendor@test.com',
        role: 'vendor',
      } as any);
      const resVendorLink = await captured.createVendorPaymentLink('connect', 'annual');
      expect(resVendorLink).toBeNull();
      getSessionUserSpy.mockRestore();

      // 3. refreshVendorCredits catch error
      const creditSpy = jest.spyOn(rfqClient, 'fetchVendorRfqCredits').mockRejectedValueOnce(new Error('credit fetch failed'));
      const errSpy = jest.spyOn(logger, 'log');
      await act(async () => {
        await captured.refreshVendorCredits();
      });
      expect(errSpy).toHaveBeenCalledWith('ERROR', 'Failed to refresh vendor RFQ credits', {
        error: expect.any(Error),
      }, 'VENDOR_CREDITS');
      creditSpy.mockRestore();

      // 3b. refreshVendorCredits with numbers and null unlockedRfqIds
      const creditNumSpy = jest.spyOn(rfqClient, 'fetchVendorRfqCredits').mockResolvedValueOnce({
        success: true,
        data: { freeCreditsRemaining: 5, freeCreditsAllocated: 10, freeCreditsUsed: 5, unlockedRfqIds: null as any } as any,
      });
      await act(async () => {
        await captured.refreshVendorCredits();
      });
      creditNumSpy.mockRestore();

      // 3c. refreshVendorCredits when res.success is false
      const creditFailSpy = jest.spyOn(rfqClient, 'fetchVendorRfqCredits').mockResolvedValueOnce({
        success: false,
        error: 'Credits unavailable',
      } as any);
      await act(async () => {
        await captured.refreshVendorCredits();
      });
      creditFailSpy.mockRestore();

      // 3d. refreshVendorCredits when no token
      const creditNoToken = jest.spyOn(authClient, 'getToken').mockReturnValue(null as any);
      await act(async () => {
        await captured.refreshVendorCredits();
      });
      creditNoToken.mockRestore();

      // 4. ensureBootstrapData early return when already loaded via refreshFromDB
      await act(async () => {
        await captured.refreshFromDB();
        await captured.ensureVendors(false);
      });

      // 5. refreshAIFeed when token absent
      const noToken = jest.spyOn(authClient, 'getToken').mockReturnValue(null as any);
      await act(async () => {
        await captured.refreshAIFeed();
      });
      noToken.mockRestore();

      // 6. ensureRouteData with unrecognised/other role
      await act(async () => {
        await captured.ensureRouteData('/somewhere', 'custom_role' as any);
      });

      // 7. deleteBuyerAccount backend failure and network error
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        json: async () => ({ success: false, error: 'Cannot delete account' }),
      });
      await act(async () => {
        captured.deleteBuyerAccount('b-1');
      });

      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network error on delete'));
      await act(async () => {
        captured.deleteBuyerAccount('b-1');
      });

      // 8. deleteMultipleBuyerVendors fallback when bulk DELETE fails (not ok)
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ success: false }),
      });
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });
      await act(async () => {
        await captured.deleteMultipleBuyerVendors(['v-1']);
      });

      // deleteMultipleBuyerVendors fallback when bulk DELETE throws
      (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('bulk delete exploded'));
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({ success: true }),
      });
      await act(async () => {
        await captured.deleteMultipleBuyerVendors(['v-2']);
      });

      // 9. addNewRFQ with Mode 0 on free_trial
      const rfqMode0 = {
        title: 'Mode 0 Test RFQ',
        sourcingMode: RFQ_MODES.MODE_0,
        category: 'Civil Works',
        extractedEntities: [],
      };
      (rfqClient.createRFQ as jest.Mock).mockResolvedValueOnce({
        success: true,
        rfq: { id: 'rfq-m0', rfqNumber: 'RFQ-M0', sourcingMode: RFQ_MODES.MODE_0 },
        remainingFreeRFQs: 5,
      });
      await act(async () => {
        captured.setActiveSubscription('free_trial');
        captured.alignActiveBuyerAccount('b-1');
      });
      await act(async () => {
        await captured.addNewRFQ(rfqMode0 as any);
      });

      errSpy.mockRestore();
      unmount();
    });
  });
});

