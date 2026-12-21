import { authClient } from '@/lib/authClient';
import { MOCK_DB_OVERLOAD_CONFIG, MOCK_DB_OVERLOAD_OPERATIONS } from '@/lib/constants';
import { logger } from '@/lib/logger';
import {
  createMockDbOverloadResponse,
  findMockDbOverloadOperation,
  getMockDbOverloadResponse,
  isMockDbOverloadEnabled,
  isMockDbOverloadOnByDefault,
  isMockDbOverloadRole,
  parseMockDbOverloadSwitch,
  readMockDbOverloadOverride,
} from '@/lib/mockDbOverload';
import type { UserRole } from '@/lib/types';
import { UI_STRINGS } from '@/lib/uiStrings';

// jsdom has no fetch Response class; the browsers the experiment runs in always do.
const { Response: PolyfillResponse } = require('whatwg-fetch') as { Response: typeof Response };

const STORAGE_KEY = MOCK_DB_OVERLOAD_CONFIG.SESSION_STORAGE_KEY;
const PARAM = MOCK_DB_OVERLOAD_CONFIG.QUERY_PARAM;
const DELAY_MS = MOCK_DB_OVERLOAD_CONFIG.RESPONSE_DELAY_MS;
const OFFLINE_PAYMENT_BODY = JSON.stringify({ requestType: 'Offline Payments', amount: 1500, buyerSourceMode: 'Mode 2' });
const BUYER_OFFLINE_PAYMENT_URL = '/api/buyer-accounts/buyer-1/request-credit-approval';
const SELLER_OFFLINE_PAYMENT_URL = '/api/vendors/vendor-1/request-credit-approval';

function signInAs(role: UserRole): void {
  authClient.setSession(
    { id: `usr-${role}`, email: `${role}@procucev.com`, name: `Test ${role}`, role, orgId: 'org-procucev', orgName: 'Procucev' },
    'test-session-token'
  );
}

function setSearch(search: string): void {
  window.history.replaceState(null, '', `/admin/infra-control${search}`);
}

function remoteLogCalls(fetchMock: jest.Mock): unknown[][] {
  return fetchMock.mock.calls.filter(([url]) => String(url).startsWith('/api/logs'));
}

describe('mockDbOverload', () => {
  const originalSession = authClient.getSessionUser();
  const originalToken = authClient.getToken();
  const originalSwitch = process.env.MOCK_DB_OVERLOAD;
  const originalFetch = global.fetch;
  const originalResponse = globalThis.Response;
  let fetchMock: jest.Mock;

  beforeAll(() => {
    if (typeof globalThis.Response !== 'function') globalThis.Response = PolyfillResponse;
  });

  afterAll(() => {
    globalThis.Response = originalResponse;
  });

  beforeEach(() => {
    logger.clearLogs();
    fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;
    delete process.env.MOCK_DB_OVERLOAD;
    window.sessionStorage.removeItem(STORAGE_KEY);
    setSearch('');
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    global.fetch = originalFetch;
    authClient.setSession(originalSession, originalToken);
    window.sessionStorage.removeItem(STORAGE_KEY);
    window.history.replaceState(null, '', '/');
    if (originalSwitch === undefined) {
      delete process.env.MOCK_DB_OVERLOAD;
    } else {
      process.env.MOCK_DB_OVERLOAD = originalSwitch;
    }
  });

  describe('switch values', () => {
    test.each([
      ['true', true],
      [' TRUE ', true],
      ['false', false],
      ['False', false],
      ['yes', null],
      ['', null],
      [undefined, null],
      [null, null],
      [1, null],
    ])('reads %p as %p', (value, expected) => {
      expect(parseMockDbOverloadSwitch(value)).toBe(expected);
    });

    test('only "true" in the build variable turns the experiment on by default', () => {
      expect(isMockDbOverloadOnByDefault()).toBe(false);
      process.env.MOCK_DB_OVERLOAD = 'true';
      expect(isMockDbOverloadOnByDefault()).toBe(true);
      process.env.MOCK_DB_OVERLOAD = 'false';
      expect(isMockDbOverloadOnByDefault()).toBe(false);
      process.env.MOCK_DB_OVERLOAD = 'on';
      expect(isMockDbOverloadOnByDefault()).toBe(false);
    });
  });

  describe('tab override', () => {
    test('is null without a query parameter or a stored value', () => {
      expect(readMockDbOverloadOverride()).toBeNull();
    });

    test('stores the query parameter for later pages and logs each change in the browser only', () => {
      setSearch(`?${PARAM}=true`);
      expect(readMockDbOverloadOverride()).toBe(true);
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('true');
      expect(readMockDbOverloadOverride()).toBe(true);

      // The redirect after sign-in drops the parameter; the stored value still applies.
      setSearch('');
      expect(readMockDbOverloadOverride()).toBe(true);

      setSearch(`?${PARAM}=FALSE`);
      expect(readMockDbOverloadOverride()).toBe(false);
      expect(window.sessionStorage.getItem(STORAGE_KEY)).toBe('false');

      const changes = logger.getLogs({ category: MOCK_DB_OVERLOAD_CONFIG.LOG_CATEGORY });
      // The buffer lists the newest entry first; reading an unchanged value logs nothing.
      expect(changes.map((entry) => entry.metadata?.enabled)).toEqual([false, true]);
      expect(remoteLogCalls(fetchMock)).toHaveLength(0);
    });

    test('ignores a query parameter value it does not recognise', () => {
      window.sessionStorage.setItem(STORAGE_KEY, 'true');
      setSearch(`?${PARAM}=maybe`);
      expect(readMockDbOverloadOverride()).toBe(true);
      window.sessionStorage.removeItem(STORAGE_KEY);
      expect(readMockDbOverloadOverride()).toBeNull();
    });

    test('uses the query parameter alone when the browser blocks storage', () => {
      jest.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
        throw new Error('storage blocked');
      });
      jest.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
        throw new Error('storage blocked');
      });
      expect(readMockDbOverloadOverride()).toBeNull();
      setSearch(`?${PARAM}=true`);
      expect(readMockDbOverloadOverride()).toBe(true);
    });

    test('wins over the build variable in both directions', () => {
      process.env.MOCK_DB_OVERLOAD = 'true';
      expect(isMockDbOverloadEnabled()).toBe(true);
      setSearch(`?${PARAM}=false`);
      expect(isMockDbOverloadEnabled()).toBe(false);

      process.env.MOCK_DB_OVERLOAD = 'false';
      setSearch(`?${PARAM}=true`);
      expect(isMockDbOverloadEnabled()).toBe(true);
    });
  });

  test('applies to admins and category managers only', () => {
    expect(isMockDbOverloadRole('admin')).toBe(true);
    expect(isMockDbOverloadRole('category_manager')).toBe(true);
    expect(isMockDbOverloadRole('buyer')).toBe(false);
    expect(isMockDbOverloadRole('vendor')).toBe(false);
    expect(isMockDbOverloadRole(undefined)).toBe(false);
  });

  describe('covered operations', () => {
    test('are the account create, switch and delete writes and the two offline payment submissions', () => {
      expect(MOCK_DB_OVERLOAD_OPERATIONS.map((operation) => operation.id)).toEqual([
        'ADMIN_ACCOUNT_CREATE',
        'ADMIN_ACCOUNT_CONVERT_ROLE',
        'ADMIN_ACCOUNT_DELETE',
        'BUYER_OFFLINE_PAYMENT_SUBMIT',
        'SELLER_OFFLINE_PAYMENT_SUBMIT',
      ]);
    });

    test.each<[string, RequestInit, string]>([
      ['/api/admin/accounts', { method: 'POST', body: '{"role":"vendor"}' }, 'ADMIN_ACCOUNT_CREATE'],
      ['/api/admin/accounts/acc-1/convert-role', { method: 'PATCH' }, 'ADMIN_ACCOUNT_CONVERT_ROLE'],
      ['/api/admin/accounts/acc-1', { method: 'delete' }, 'ADMIN_ACCOUNT_DELETE'],
      ['/api/admin/accounts/acc-1?confirm=true', { method: 'DELETE' }, 'ADMIN_ACCOUNT_DELETE'],
      [BUYER_OFFLINE_PAYMENT_URL, { method: 'POST', body: OFFLINE_PAYMENT_BODY }, 'BUYER_OFFLINE_PAYMENT_SUBMIT'],
      [SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: OFFLINE_PAYMENT_BODY }, 'SELLER_OFFLINE_PAYMENT_SUBMIT'],
    ])('match %s', (url, init, expectedId) => {
      expect(findMockDbOverloadOperation(url, init)?.id).toBe(expectedId);
    });

    test.each<[string, string, RequestInit | undefined]>([
      ['the account list read', '/api/admin/accounts?limit=250', undefined],
      ['an account read', '/api/admin/accounts/acc-1', { method: 'GET' }],
      ['a buyer credit addition', BUYER_OFFLINE_PAYMENT_URL, { method: 'POST', body: JSON.stringify({ requestType: 'Buyer Credit Addition' }) }],
      ['a seller credit addition, sent without requestType', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: JSON.stringify({ amount: 2 }) }],
      ['a requestType that is not text', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: JSON.stringify({ requestType: 7 }) }],
      ['a body that is not JSON', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: 'requestType=Offline Payments' }],
      ['a JSON null body', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: 'null' }],
      ['a JSON number body', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: '42' }],
      ['a body that is not text', SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: new Blob([OFFLINE_PAYMENT_BODY]) }],
      ['an unrelated write', '/api/internal-tasks', { method: 'POST' }],
    ])('ignore %s', (_label, url, init) => {
      expect(findMockDbOverloadOperation(url, init)).toBeNull();
    });
  });

  test('the mocked reply copies the backend reply for a D1 overload', async () => {
    const response = createMockDbOverloadResponse();
    expect(response.status).toBe(503);
    expect(response.ok).toBe(false);
    expect(response.headers.get('Retry-After')).toBe(String(MOCK_DB_OVERLOAD_CONFIG.RETRY_AFTER_SECONDS));
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(response.headers.get(MOCK_DB_OVERLOAD_CONFIG.RESPONSE_HEADER)).toBe('true');
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: UI_STRINGS.dataLoad.databaseBusy,
      retryable: true,
    });
  });

  describe('getMockDbOverloadResponse', () => {
    test('lets requests that are not covered through', () => {
      signInAs('admin');
      process.env.MOCK_DB_OVERLOAD = 'true';
      expect(getMockDbOverloadResponse('/api/internal-tasks', { method: 'POST' })).toBeNull();
    });

    test('never affects buyer, vendor or signed-out sessions', () => {
      process.env.MOCK_DB_OVERLOAD = 'true';
      signInAs('buyer');
      expect(getMockDbOverloadResponse('/api/admin/accounts', { method: 'POST' })).toBeNull();
      signInAs('vendor');
      expect(getMockDbOverloadResponse(SELLER_OFFLINE_PAYMENT_URL, { method: 'POST', body: OFFLINE_PAYMENT_BODY })).toBeNull();
      authClient.setSession(null, null);
      expect(getMockDbOverloadResponse('/api/admin/accounts', { method: 'POST' })).toBeNull();
    });

    test('lets covered requests through while the experiment is off', () => {
      signInAs('admin');
      expect(getMockDbOverloadResponse('/api/admin/accounts', { method: 'POST' })).toBeNull();
      setSearch(`?${PARAM}=false`);
      process.env.MOCK_DB_OVERLOAD = 'true';
      expect(getMockDbOverloadResponse('/api/admin/accounts', { method: 'POST' })).toBeNull();
    });

    test('fails every attempt after the delay and keeps the resulting log entries out of the backend', async () => {
      jest.useFakeTimers();
      jest.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      signInAs('category_manager');
      process.env.MOCK_DB_OVERLOAD = 'true';

      const attempts: RequestInit[] = [
        { method: 'POST', body: OFFLINE_PAYMENT_BODY },
        { method: 'POST', body: OFFLINE_PAYMENT_BODY, signal: new AbortController().signal },
      ];
      for (const init of attempts) {
        let settled = false;
        const pending = getMockDbOverloadResponse(BUYER_OFFLINE_PAYMENT_URL, init);
        expect(pending).not.toBeNull();
        const markSettled = () => {
          settled = true;
        };
        void pending?.then(markSettled, markSettled);

        await jest.advanceTimersByTimeAsync(DELAY_MS - 1);
        expect(settled).toBe(false);
        await jest.advanceTimersByTimeAsync(1);

        const response = await pending;
        expect(response?.status).toBe(503);
        await expect(response?.json()).resolves.toMatchObject({ error: UI_STRINGS.dataLoad.databaseBusy });
      }

      // The caller logs the failure right after the reply, as accountDocumentsClient does.
      logger.error('Credit approval request rejected', { status: 503, error: UI_STRINGS.dataLoad.databaseBusy });
      expect(remoteLogCalls(fetchMock)).toHaveLength(0);

      const mockEntries = logger.getLogs({ category: MOCK_DB_OVERLOAD_CONFIG.LOG_CATEGORY });
      expect(mockEntries).toHaveLength(2);
      expect(mockEntries[0]).toMatchObject({
        level: 'WARN',
        metadata: { operation: 'BUYER_OFFLINE_PAYMENT_SUBMIT', method: 'POST', path: BUYER_OFFLINE_PAYMENT_URL, delayMs: DELAY_MS, status: 503 },
      });

      // After the window, log entries reach the backend again.
      await jest.advanceTimersByTimeAsync(MOCK_DB_OVERLOAD_CONFIG.LOCAL_LOG_WINDOW_MS);
      logger.info('Unrelated action after the window');
      expect(remoteLogCalls(fetchMock)).toHaveLength(1);
    });

    test('rejects with an AbortError, like fetch, when the caller aborts', async () => {
      jest.useFakeTimers();
      signInAs('admin');
      process.env.MOCK_DB_OVERLOAD = 'true';

      const controller = new AbortController();
      const pending = getMockDbOverloadResponse('/api/admin/accounts/acc-1', { method: 'DELETE', signal: controller.signal });
      controller.abort();
      await expect(pending).rejects.toHaveProperty('name', 'AbortError');
      expect(jest.getTimerCount()).toBe(0);

      const aborted = new AbortController();
      aborted.abort();
      await expect(
        getMockDbOverloadResponse('/api/admin/accounts/acc-1', { method: 'DELETE', signal: aborted.signal })
      ).rejects.toHaveProperty('name', 'AbortError');
      expect(logger.getLogs({ category: MOCK_DB_OVERLOAD_CONFIG.LOG_CATEGORY })).toHaveLength(0);
    });
  });
});
