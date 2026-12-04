import { render, waitFor, act } from '@testing-library/react';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { logger } from '@/lib/logger';
import type { UserRole } from '@/lib/types';

// The store's network boundary. Requests not held by a test get these answers.
const mockFetch = jest.fn();
global.fetch = mockFetch;

const ACCOUNT_URL = '/api/buyer-accounts/active';
const CREDITS_URL = '/api/vendors/rfq-credits';
const isFeedUrl = (url: string) => url.startsWith('/api/ai-feed');
const isRfqListUrl = (url: string) => /^\/api\/rfqs(\?|$)/.test(url);
const isTaxonomyUrl = (url: string) => url.includes('/api/buyer-profile/categories');

function response(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: { get: () => null },
    json: async () => body,
  };
}

const ACCOUNT_BODY = { success: true, data: { id: 'acc-loading-1', organizationName: 'Loading Org' } };
const creditsBody = (remaining: number) => ({
  success: true,
  data: { freeCreditsRemaining: remaining, freeCreditsAllocated: 5, freeCreditsUsed: 5 - remaining, unlockedRfqIds: [] },
});

function serveDefaults(url: string) {
  if (url === '/api/bootstrap') {
    return Promise.resolve(
      response(200, {
        success: true,
        data: { buyerAccounts: [], vendors: [], evaluations: [], auditLogs: [], aiFeed: [], systemConfig: {} },
      })
    );
  }
  if (/\/api\/rfqs(\?|$)/.test(url)) return Promise.resolve(response(200, { success: true, data: [] }));
  if (isFeedUrl(url)) return Promise.resolve(response(200, { success: true, data: [] }));
  if (url === CREDITS_URL) return Promise.resolve(response(200, creditsBody(4)));
  if (url === ACCOUNT_URL) return Promise.resolve(response(200, ACCOUNT_BODY));
  return Promise.resolve(response(200, { success: true, data: {} }));
}

/**
 * Holds every request whose URL matches until `release` is called, then answers
 * that request and any later matching one with the released response.
 */
function holdRequests(matches: (url: string) => boolean) {
  const pending: Array<(value: unknown) => void> = [];
  let settled: { status: number; body: unknown } | null = null;
  mockFetch.mockImplementation((rawUrl: string) => {
    const url = String(rawUrl);
    if (!matches(url)) return serveDefaults(url);
    if (settled) return Promise.resolve(response(settled.status, settled.body));
    return new Promise((resolve) => pending.push(resolve));
  });
  return {
    pendingCount: () => pending.length,
    release(status: number, body: unknown) {
      settled = { status, body };
      pending.splice(0).forEach((resolve) => resolve(response(status, body)));
    },
  };
}

function signIn(role: UserRole) {
  authClient.setSession(
    {
      id: `usr-${role}-loading`,
      email: `${role}@procucev.com`,
      name: 'Loading Tester',
      role,
      orgId: 'org-loading-1',
      orgName: 'Loading Org',
    },
    `${role}-loading-token`
  );
}

type StoreValue = ReturnType<typeof useApp>;

/** Mounts the store and returns an accessor for its latest value. Does not wait for any request. */
function mountStore(): () => StoreValue {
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
  return () => {
    if (!latest) throw new Error('The store has not mounted.');
    return latest;
  };
}

/** Waits for the bootstrap the store starts on mount, so its late updates do not leak past the test. */
async function settle(app: () => StoreValue) {
  await waitFor(() => expect(app().isLoadingDB).toBe(false));
}

describe('lib/store.tsx - first-load flags for values shown before their data arrives', () => {
  beforeEach(() => {
    mockFetch.mockReset();
    mockFetch.mockImplementation((url: string) => serveDefaults(String(url)));
    logger.clearLogs();
    logger.isRemoteSyncEnabled = false;
  });

  afterEach(() => {
    authClient.setSession(null, null);
    jest.restoreAllMocks();
  });

  test('a signed-out visitor starts with none of the first-load flags set', async () => {
    authClient.setSession(null, null);
    const app = mountStore();

    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    expect(app().isLoadingVendorCredits).toBe(false);
    expect(app().isLoadingAIFeed).toBe(false);
    await settle(app);
  });

  test('a token without a stored user does not start the account or credit flags', async () => {
    authClient.setSession(null, 'orphan-token');
    const app = mountStore();

    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    expect(app().isLoadingVendorCredits).toBe(false);
    await settle(app);
  });

  test('a restored buyer session shows its account as loading until it arrives, and a refresh does not', async () => {
    signIn('buyer');
    const gate = holdRequests((url) => url === ACCOUNT_URL);
    const app = mountStore();

    expect(app().isLoadingActiveBuyerAccount).toBe(true);
    await waitFor(() => expect(gate.pendingCount()).toBeGreaterThan(0));
    expect(app().isLoadingActiveBuyerAccount).toBe(true);
    expect(app().activeBuyerAccount).toBeNull();

    await act(async () => {
      gate.release(200, ACCOUNT_BODY);
    });
    await waitFor(() => expect(app().isLoadingActiveBuyerAccount).toBe(false));
    expect(app().activeBuyerAccount?.id).toBe('acc-loading-1');

    // A refresh, such as the one after a payment, keeps the loaded account on screen.
    const refreshGate = holdRequests((url) => url === ACCOUNT_URL);
    let refresh!: Promise<void>;
    act(() => {
      refresh = app().refreshActiveBuyerAccount();
    });
    expect(refreshGate.pendingCount()).toBe(1);
    expect(app().isLoadingActiveBuyerAccount).toBe(false);

    await act(async () => {
      refreshGate.release(200, ACCOUNT_BODY);
      await refresh;
    });
    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    await settle(app);
  });

  test('a failed account read ends the loading state, and the next attempt shows as loading again', async () => {
    signIn('buyer');
    const gate = holdRequests((url) => url === ACCOUNT_URL);
    const app = mountStore();

    await act(async () => {
      gate.release(404, { success: false, error: 'No buyer account is linked to this session.' });
    });
    await waitFor(() => expect(app().isLoadingActiveBuyerAccount).toBe(false));
    expect(app().activeBuyerAccount).toBeNull();

    const retryGate = holdRequests((url) => url === ACCOUNT_URL);
    let retry!: Promise<void>;
    act(() => {
      retry = app().refreshActiveBuyerAccount();
    });
    expect(app().isLoadingActiveBuyerAccount).toBe(true);

    await act(async () => {
      retryGate.release(200, ACCOUNT_BODY);
      await retry;
    });
    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    expect(app().activeBuyerAccount?.id).toBe('acc-loading-1');
    await settle(app);
  });

  test('a restored vendor session shows its credit balance as loading until it arrives, and a refresh does not', async () => {
    signIn('vendor');
    const gate = holdRequests((url) => url === CREDITS_URL);
    const app = mountStore();

    expect(app().isLoadingVendorCredits).toBe(true);
    await waitFor(() => expect(gate.pendingCount()).toBeGreaterThan(0));
    expect(app().vendorFreeCreditsRemaining).toBeNull();

    await act(async () => {
      gate.release(200, creditsBody(3));
    });
    await waitFor(() => expect(app().isLoadingVendorCredits).toBe(false));
    expect(app().vendorFreeCreditsRemaining).toBe(3);

    const refreshGate = holdRequests((url) => url === CREDITS_URL);
    let refresh!: Promise<void>;
    act(() => {
      refresh = app().refreshVendorCredits();
    });
    expect(refreshGate.pendingCount()).toBe(1);
    expect(app().isLoadingVendorCredits).toBe(false);

    await act(async () => {
      refreshGate.release(200, creditsBody(2));
      await refresh;
    });
    expect(app().isLoadingVendorCredits).toBe(false);
    expect(app().vendorFreeCreditsRemaining).toBe(2);
    await settle(app);
  });

  test('a refused credit read ends the loading state, and the next attempt shows as loading again', async () => {
    signIn('vendor');
    const gate = holdRequests((url) => url === CREDITS_URL);
    const app = mountStore();

    await act(async () => {
      gate.release(500, { success: false, error: 'Credits unavailable.' });
    });
    await waitFor(() => expect(app().isLoadingVendorCredits).toBe(false));
    expect(app().vendorFreeCreditsRemaining).toBeNull();

    const retryGate = holdRequests((url) => url === CREDITS_URL);
    let retry!: Promise<void>;
    act(() => {
      retry = app().refreshVendorCredits();
    });
    expect(app().isLoadingVendorCredits).toBe(true);

    await act(async () => {
      retryGate.release(200, creditsBody(1));
      await retry;
    });
    expect(app().isLoadingVendorCredits).toBe(false);
    expect(app().vendorFreeCreditsRemaining).toBe(1);
    await settle(app);
  });

  test('without a token the account and credit reads clear their flags and request nothing', async () => {
    signIn('vendor');
    const app = mountStore();
    await waitFor(() => expect(app().isLoadingVendorCredits).toBe(false));

    authClient.setSession(null, null);
    mockFetch.mockClear();
    await act(async () => {
      await app().refreshVendorCredits();
      await app().refreshActiveBuyerAccount();
    });

    expect(app().isLoadingVendorCredits).toBe(false);
    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    const requested = mockFetch.mock.calls.map(([url]) => String(url));
    expect(requested.filter((url) => url === CREDITS_URL || url === ACCOUNT_URL)).toHaveLength(0);
    await settle(app);
  });

  test('the AI feed shows as loading only until its first response, and a refresh keeps the events on screen', async () => {
    signIn('buyer');
    const gate = holdRequests(isFeedUrl);
    const app = mountStore();

    await waitFor(() => expect(gate.pendingCount()).toBeGreaterThan(0));
    expect(app().isLoadingAIFeed).toBe(true);

    await act(async () => {
      gate.release(200, { success: true, data: [{ id: 'ev-loading-1', title: 'Call connected' }] });
    });
    await waitFor(() => expect(app().isLoadingAIFeed).toBe(false));
    expect(app().aiFeed).toHaveLength(1);

    const refreshGate = holdRequests(isFeedUrl);
    let refresh!: Promise<void>;
    act(() => {
      refresh = app().refreshAIFeed();
    });
    expect(refreshGate.pendingCount()).toBe(1);
    expect(app().isLoadingAIFeed).toBe(false);

    await act(async () => {
      refreshGate.release(200, { success: true, data: [] });
      await refresh;
    });
    expect(app().isLoadingAIFeed).toBe(false);
    await settle(app);
  });

  test('a session the feed is not offered to never shows the feed as loading', async () => {
    signIn('vendor');
    const app = mountStore();
    await waitFor(() => expect(app().isLoadingVendorCredits).toBe(false));

    await act(async () => {
      await app().refreshAIFeed();
    });

    expect(app().isLoadingAIFeed).toBe(false);
    expect(mockFetch.mock.calls.some(([url]) => isFeedUrl(String(url)))).toBe(false);
    await settle(app);
  });

  test('an account with no RFQs shows the RFQ list as loading on its first load only', async () => {
    signIn('buyer');
    const gate = holdRequests(isRfqListUrl);
    const app = mountStore();

    await waitFor(() => expect(gate.pendingCount()).toBeGreaterThan(0));
    expect(app().isLoadingRFQs).toBe(true);
    await act(async () => {
      gate.release(200, { success: true, data: [] });
    });
    await waitFor(() => expect(app().isLoadingRFQs).toBe(false));
    expect(app().rfqs).toEqual([]);

    // Navigating back re-fetches the list. The settled empty state stays instead of flashing a spinner.
    const refreshGate = holdRequests(isRfqListUrl);
    let refresh!: Promise<void>;
    act(() => {
      refresh = app().refreshRFQs();
    });
    expect(refreshGate.pendingCount()).toBe(1);
    expect(app().isLoadingRFQs).toBe(false);

    await act(async () => {
      refreshGate.release(200, { success: true, data: [] });
      await refresh;
    });
    expect(app().isLoadingRFQs).toBe(false);
    await settle(app);
  });

  test('the buyer vendor directory route loads the RFQs its engagement badges are computed from', async () => {
    signIn('buyer');
    // The first RFQ read fails, so the list has not loaded when the directory opens.
    mockFetch.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      if (isRfqListUrl(url)) return Promise.resolve(response(500, { success: false, error: 'RFQs unavailable.' }));
      return serveDefaults(url);
    });
    const app = mountStore();
    await settle(app);
    await waitFor(() => expect(app().isLoadingRFQs).toBe(false));

    mockFetch.mockClear();
    mockFetch.mockImplementation((url: string) => serveDefaults(String(url)));
    await act(async () => {
      await app().ensureRouteData('/buyer/vendor-summary', 'buyer');
    });

    const requested = mockFetch.mock.calls.map(([url]) => String(url));
    expect(requested.some(isRfqListUrl)).toBe(true);
    await settle(app);
  });
  test('the buyer directory route loads the category master its add-account dialog lists', async () => {
    signIn('buyer');
    // The first category read fails, so the master has not loaded when the directory opens.
    mockFetch.mockImplementation((rawUrl: string) => {
      const url = String(rawUrl);
      if (isTaxonomyUrl(url)) return Promise.resolve(response(500, { success: false, error: 'Categories unavailable.' }));
      return serveDefaults(url);
    });
    const app = mountStore();
    await settle(app);
    await waitFor(() => expect(app().isLoadingCategoryTaxonomy).toBe(false));

    mockFetch.mockClear();
    mockFetch.mockImplementation((url: string) => serveDefaults(String(url)));
    await act(async () => {
      await app().ensureRouteData('/buyer/buyer-directory', 'buyer');
    });

    const requested = mockFetch.mock.calls.map(([url]) => String(url));
    expect(requested.some(isTaxonomyUrl)).toBe(true);
    await settle(app);
  });
  test('signing out clears the first-load flags even while a request is still in flight', async () => {
    signIn('buyer');
    const gate = holdRequests((url) => url === ACCOUNT_URL || isFeedUrl(url));
    const app = mountStore();
    await waitFor(() => expect(app().isLoadingAIFeed).toBe(true));
    expect(app().isLoadingActiveBuyerAccount).toBe(true);

    act(() => {
      app().setIsLoggedIn(false);
    });
    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    expect(app().isLoadingAIFeed).toBe(false);
    expect(app().isLoadingVendorCredits).toBe(false);

    await act(async () => {
      gate.release(200, ACCOUNT_BODY);
    });
    expect(app().isLoadingActiveBuyerAccount).toBe(false);
    expect(app().isLoadingAIFeed).toBe(false);
    await settle(app);
  });
});
