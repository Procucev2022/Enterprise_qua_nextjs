import React from 'react';
import { render, waitFor, act } from '@testing-library/react';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import { recordApiMutation } from '@/lib/apiMutationTracker';
import type { UserRole } from '@/lib/types';

// The store's network boundary: every request is answered here and recorded.
const mockFetch = jest.fn();
global.fetch = mockFetch;

function respond(status: number, body: unknown) {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    json: async () => body,
  });
}

function serveDefaults(url: string) {
  if (url === '/api/bootstrap') {
    return respond(200, {
      success: true,
      data: { buyerAccounts: [], vendors: [], evaluations: [], auditLogs: [], aiFeed: [], systemConfig: {} },
    });
  }
  if (url.startsWith('/api/rfqs')) return respond(200, { success: true, data: [] });
  if (url.startsWith('/api/ai-feed')) return respond(200, { success: true, data: [] });
  if (url.startsWith('/api/buyer-profile/categories')) {
    return respond(200, { success: true, data: [{ id: 'major-1', name: 'Valves', minorCategories: [] }] });
  }
  return respond(200, { success: true, data: {} });
}

type StoreValue = ReturnType<typeof useApp>;

async function mountStore(role: UserRole): Promise<() => StoreValue> {
  authClient.setSession(
    { id: `usr-${role}`, email: `${role}@procucev.com`, name: `Test ${role}`, role, orgId: 'org-1', orgName: 'Procucev' },
    'test-session-token'
  );
  let latest: StoreValue | null = null;
  const Consumer = () => {
    latest = useApp();
    return null;
  };
  render(
    <AppProvider>
      <Consumer />
    </AppProvider>
  );
  await waitFor(() => expect(latest?.isLoadingDB).toBe(false));
  return () => {
    if (!latest) throw new Error('The store has not mounted.');
    return latest;
  };
}

const requestedUrls = () => mockFetch.mock.calls.map(([url]) => String(url));
const routeCollectionRequests = (urls: string[]) =>
  urls.filter((url) => url.startsWith('/api/rfqs') || url === '/api/bootstrap' || url.startsWith('/api/buyer-profile/categories'));

describe('lib/store.tsx - request economy', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => serveDefaults(url));
    logger.clearLogs();
    logger.isRemoteSyncEnabled = false;
  });

  afterEach(() => {
    authClient.setSession(null, null);
  });

  test('store functions that screens list as effect dependencies keep one identity across store updates', async () => {
    const app = await mountStore('admin');
    const stableNames = [
      'showToast',
      'addAuditLog',
      'refreshAdminAccounts',
      'ensureAdminAccounts',
      'loadMoreAdminAccounts',
      'ensureAIFeed',
      'ensureVendors',
      'ensureCategoryTaxonomy',
      'refreshFromDB',
      'refreshActiveBuyerAccount',
      'checkBuyerPaymentLinkStatus',
      'checkVendorPaymentLinkStatus',
    ] as const;
    const before = stableNames.map((name) => app()[name]);
    const firstShowToast = app().showToast;

    // A store update: the toast state changes and the provider renders again.
    act(() => {
      app().showToast('Saved', 'The change was saved.', 'success');
    });
    expect(app().toastMessage?.title).toBe('Saved');
    stableNames.forEach((name, index) => expect(app()[name]).toBe(before[index]));

    // The stable function still works on the current state.
    act(() => {
      firstShowToast('Second', 'Another toast.', 'info');
    });
    expect(app().toastMessage?.title).toBe('Second');
  });

  test.each([
    '/admin/dashboard',
    '/admin/all-rfqs',
    '/admin/internal-tasks',
    '/admin/login-logs',
    '/admin/document-vault',
    '/admin/daily-reports',
    '/admin/enterprise-inquiries',
    '/admin/whatsapp-analytics',
  ])('%s loads its own data, like its category manager version, so the route reloads nothing', async (path) => {
    const app = await mountStore('admin');
    // A write makes earlier page data stale, so any route that reloads collections would do it now.
    recordApiMutation();
    mockFetch.mockClear();
    await act(async () => {
      await app().ensureRouteData(path, 'admin');
    });
    expect(routeCollectionRequests(requestedUrls())).toEqual([]);
  });

  test.each([
    { path: '/admin/vendor-console', role: 'admin' as UserRole },
    { path: '/category-manager/vendor-console', role: 'category_manager' as UserRole },
  ])('$path skips /api/bootstrap, reuses loaded category taxonomy, and reloads stale RFQs', async ({ path, role }) => {
    const app = await mountStore(role);
    recordApiMutation();
    mockFetch.mockClear();
    await act(async () => {
      await app().ensureRouteData(path, role);
    });
    const urls = routeCollectionRequests(requestedUrls());
    expect(urls).not.toContain('/api/bootstrap');
    expect(urls.some((url) => url.startsWith('/api/buyer-profile/categories'))).toBe(false);
    expect(urls.some((url) => url.startsWith('/api/rfqs'))).toBe(true);
  });

  test('/admin/vendor-console fetches category taxonomy when not yet loaded while still skipping /api/bootstrap', async () => {
    mockFetch.mockImplementation((url: string) => {
      if (url.startsWith('/api/buyer-profile/categories')) {
        return respond(200, { success: true, data: [] });
      }
      return serveDefaults(url);
    });
    const app = await mountStore('admin');
    recordApiMutation();
    mockFetch.mockClear();
    await act(async () => {
      await app().ensureRouteData('/admin/vendor-console', 'admin');
    });
    const urls = routeCollectionRequests(requestedUrls());
    expect(urls).not.toContain('/api/bootstrap');
    expect(urls.some((url) => url.startsWith('/api/buyer-profile/categories'))).toBe(true);
    expect(urls.some((url) => url.startsWith('/api/rfqs'))).toBe(true);
  });

  test('a route that needs the shared collections still reloads them once they are stale', async () => {
    const app = await mountStore('admin');
    recordApiMutation();
    mockFetch.mockClear();
    await act(async () => {
      await app().ensureRouteData('/admin/buyers-directory', 'admin');
    });
    const urls = routeCollectionRequests(requestedUrls());
    expect(urls.some((url) => url.startsWith('/api/rfqs'))).toBe(true);
    expect(urls).toContain('/api/bootstrap');
  });

  test('chasers sent together share the follow-up reloads of the RFQ list and the feed', async () => {
    const app = await mountStore('category_manager');
    const pendingRfqReloads: Array<() => void> = [];
    mockFetch.mockImplementation((url: string, init?: { method?: string }) => {
      if (url.includes('/batch-chaser') && init?.method === 'POST') {
        return respond(200, { success: true, sentCount: 1, results: [{ success: true }] });
      }
      if (url.startsWith('/api/rfqs/all') || url.startsWith('/api/rfqs?')) {
        // Each list reload stays open until the test releases it.
        return new Promise((resolve) => {
          pendingRfqReloads.push(() => resolve(respond(200, { success: true, data: [] })));
        });
      }
      return serveDefaults(url);
    });
    mockFetch.mockClear();

    await act(async () => {
      await Promise.all(
        ['RFQ-1', 'RFQ-2', 'RFQ-3', 'RFQ-4', 'RFQ-5'].map((rfqNumber) =>
          app().triggerBatchChannelChaser(rfqNumber, ['sms'], true)
        )
      );
    });
    const rfqListReloads = () => requestedUrls().filter((url) => url.startsWith('/api/rfqs/all') || url.startsWith('/api/rfqs?'));
    const feedReloads = () => requestedUrls().filter((url) => url.startsWith('/api/ai-feed'));
    expect(requestedUrls().filter((url) => url.includes('/batch-chaser'))).toHaveLength(5);
    expect(rfqListReloads()).toHaveLength(1);

    // The replies that settled during the first reload share one more reload, and then it stops.
    await act(async () => {
      pendingRfqReloads.shift()?.();
    });
    await waitFor(() => expect(rfqListReloads()).toHaveLength(2));
    await act(async () => {
      pendingRfqReloads.shift()?.();
    });
    await waitFor(() => expect(feedReloads().length).toBeGreaterThanOrEqual(1));
    expect(rfqListReloads()).toHaveLength(2);
    expect(feedReloads().length).toBeLessThanOrEqual(2);
  });
});
