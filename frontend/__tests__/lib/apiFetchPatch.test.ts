import { installApiFetchPatch } from '@/lib/apiFetchPatch';
import { isRouteDataFresh, startRouteDataLoad } from '@/lib/apiMutationTracker';
import { authClient } from '@/lib/authClient';
import { MOCK_DB_OVERLOAD_CONFIG } from '@/lib/constants';
import type { UserRole } from '@/lib/types';

// jsdom has no fetch Response class; the browsers the experiment runs in always do.
const { Response: PolyfillResponse } = require('whatwg-fetch') as { Response: typeof Response };

function signInAs(role: UserRole): void {
  authClient.setSession(
    { id: `usr-${role}`, email: `${role}@procucev.com`, name: `Test ${role}`, role, orgId: 'org-procucev', orgName: 'Procucev' },
    'test-session-token'
  );
}

describe('apiFetchPatch', () => {
  const originalEnv = process.env;
  const originalFetch = window.fetch;

  beforeEach(() => {
    process.env = { ...originalEnv };
    delete (window as unknown as { __apiFetchPatched?: boolean }).__apiFetchPatched;
  });

  afterEach(() => {
    process.env = originalEnv;
    window.fetch = originalFetch;
    delete (window as unknown as { __apiFetchPatched?: boolean }).__apiFetchPatched;
  });

  test('rewrites /api/* calls to NEXT_PUBLIC_BACKEND_URL with default cache no-store while respecting explicit cache and non-api URLs', async () => {
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com/';
    const spyFetch = jest.fn().mockResolvedValue({ ok: true });
    window.fetch = spyFetch as unknown as typeof fetch;

    installApiFetchPatch();
    // Second call is idempotent
    installApiFetchPatch();

    await window.fetch('/api/bootstrap', { headers: { Authorization: 'Bearer tok' } });
    expect(spyFetch).toHaveBeenLastCalledWith('https://api.example.com/api/bootstrap', {
      headers: { Authorization: 'Bearer tok' },
      cache: 'no-store',
    });

    await window.fetch('/api/bootstrap', { cache: 'reload' });
    expect(spyFetch).toHaveBeenLastCalledWith('https://api.example.com/api/bootstrap', {
      cache: 'reload',
    });

    await window.fetch('https://other.example.com/data');
    expect(spyFetch).toHaveBeenLastCalledWith('https://other.example.com/data', undefined);
  });

  test('a settled write ends the reuse of earlier page data; reads, log beacons and the heartbeat do not', async () => {
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
    window.fetch = jest.fn().mockResolvedValue({ ok: true }) as unknown as typeof fetch;
    installApiFetchPatch();
    const loads = { rfqs: startRouteDataLoad() };
    await window.fetch('/api/rfqs?limit=500');
    await window.fetch('/api/logs', { method: 'POST' });
    await window.fetch('/api/vendors/heartbeat', { method: 'POST' });
    expect(isRouteDataFresh(loads, 'rfqs')).toBe(true);
    await window.fetch('/api/rfqs', { method: 'POST' });
    expect(isRouteDataFresh(loads, 'rfqs')).toBe(false);
  });
  test('a write that fails still ends the reuse of page data loaded before it', async () => {
    process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
    window.fetch = jest.fn().mockRejectedValue(new TypeError('Failed to fetch')) as unknown as typeof fetch;
    installApiFetchPatch();
    const loads = { bootstrap: startRouteDataLoad() };
    await expect(window.fetch('/api/vendors/v-1', { method: 'DELETE' })).rejects.toThrow('Failed to fetch');
    expect(isRouteDataFresh(loads, 'bootstrap')).toBe(false);
  });
  test('applies cache no-store to relative /api/* requests in non-test runtime even without NEXT_PUBLIC_BACKEND_URL', async () => {
    delete process.env.NEXT_PUBLIC_BACKEND_URL;
    (process.env as Record<string, string | undefined>).NODE_ENV = 'production';
    const spyFetch = jest.fn().mockResolvedValue({ ok: true });
    window.fetch = spyFetch as unknown as typeof fetch;

    installApiFetchPatch();
    await window.fetch('/api/rfqs');
    expect(spyFetch).toHaveBeenCalledWith('/api/rfqs', { cache: 'no-store' });
  });

  describe('database overload experiment', () => {
    const originalSession = authClient.getSessionUser();
    const originalToken = authClient.getToken();
    const originalResponse = globalThis.Response;

    beforeAll(() => {
      if (typeof globalThis.Response !== 'function') globalThis.Response = PolyfillResponse;
    });

    afterAll(() => {
      globalThis.Response = originalResponse;
    });

    afterEach(() => {
      jest.useRealTimers();
      authClient.setSession(originalSession, originalToken);
      window.sessionStorage.removeItem(MOCK_DB_OVERLOAD_CONFIG.SESSION_STORAGE_KEY);
      window.history.replaceState(null, '', '/');
    });

    test('a covered admin write gets the mocked reply without being sent or counted as a write', async () => {
      jest.useFakeTimers();
      // A fixed past clock: the logger pause a mocked reply starts must not outlast the test.
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
      process.env.MOCK_DB_OVERLOAD = 'true';
      signInAs('admin');
      const spyFetch = jest.fn().mockResolvedValue({ ok: true });
      window.fetch = spyFetch as unknown as typeof fetch;
      installApiFetchPatch();
      const loads = { adminAccounts: startRouteDataLoad() };

      const pending = window.fetch('/api/admin/accounts/acc-1/convert-role', {
        method: 'PATCH',
        body: JSON.stringify({ targetRole: 'vendor' }),
      });
      await jest.advanceTimersByTimeAsync(MOCK_DB_OVERLOAD_CONFIG.RESPONSE_DELAY_MS);
      const response = await pending;

      expect(response.status).toBe(503);
      expect(response.headers.get(MOCK_DB_OVERLOAD_CONFIG.RESPONSE_HEADER)).toBe('true');
      expect(spyFetch).not.toHaveBeenCalled();
      expect(isRouteDataFresh(loads, 'adminAccounts')).toBe(true);

      // Requests outside the experiment are still sent.
      await window.fetch('/api/admin/accounts?limit=250');
      expect(spyFetch).toHaveBeenCalledWith('https://api.example.com/api/admin/accounts?limit=250', { cache: 'no-store' });
    });

    test('keeps a ?MOCK_DB_OVERLOAD= override from the first URL after the redirect drops it', async () => {
      jest.useFakeTimers();
      // A fixed past clock: the logger pause a mocked reply starts must not outlast the test.
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      process.env.NEXT_PUBLIC_BACKEND_URL = 'https://api.example.com';
      delete process.env.MOCK_DB_OVERLOAD;
      signInAs('category_manager');
      window.history.replaceState(null, '', `/login?${MOCK_DB_OVERLOAD_CONFIG.QUERY_PARAM}=true`);
      const spyFetch = jest.fn().mockResolvedValue({ ok: true });
      window.fetch = spyFetch as unknown as typeof fetch;
      installApiFetchPatch();
      window.history.replaceState(null, '', '/category-manager/internal-tasks?tab=payment_dues');

      const pending = window.fetch('/api/vendors/vendor-1/request-credit-approval', {
        method: 'POST',
        body: JSON.stringify({ requestType: 'Offline Payments', sellerSourceMode: 'Connect Model' }),
      });
      await jest.advanceTimersByTimeAsync(MOCK_DB_OVERLOAD_CONFIG.RESPONSE_DELAY_MS);

      await expect(pending).resolves.toHaveProperty('status', 503);
      expect(spyFetch).not.toHaveBeenCalled();
    });
  });
});
