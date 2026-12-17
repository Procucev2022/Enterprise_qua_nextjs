import { authClient } from './authClient';
import { MOCK_DB_OVERLOAD_CONFIG, MOCK_DB_OVERLOAD_OPERATIONS, MOCK_DB_OVERLOAD_ROLES } from './constants';
import { logger } from './logger';
import type { MockDbOverloadOperation, MockDbOverloadResponseBody } from './types';
import { UI_STRINGS } from './uiStrings';
import { MOCK_DB_OVERLOAD_SWITCH_SCHEMA } from './validationSchemas';

/**
 * Database overload experiment: mocked "database is busy" replies for selected admin and category
 * manager writes, used to try out how screens handle a Cloudflare D1 overload.
 *
 * While the experiment is on and the signed-in role is admin or category_manager, a request listed in
 * MOCK_DB_OVERLOAD_OPERATIONS is not sent. After MOCK_DB_OVERLOAD_CONFIG.RESPONSE_DELAY_MS the caller
 * gets the reply the backend sends for a D1 overload (backend/src/middleware/errorHandler.js): HTTP 503,
 * a Retry-After header and `{ success: false, error, retryable: true }`. Each screen therefore runs its
 * real error handling. The backend never sees the request, so it writes no access log, no error log and
 * no D1 rows. Every attempt fails while the experiment is on; every other request is sent as usual.
 *
 * The experiment follows the MOCK_DB_OVERLOAD build variable, which only "true" turns on. The query
 * parameter `?MOCK_DB_OVERLOAD=true` or `?MOCK_DB_OVERLOAD=false` overrides it for the browser tab. The
 * value is kept in sessionStorage, so it survives page changes and the redirect after sign-in.
 */

const LOG_CATEGORY = MOCK_DB_OVERLOAD_CONFIG.LOG_CATEGORY;
const ENABLED_VALUES: readonly string[] = MOCK_DB_OVERLOAD_SWITCH_SCHEMA.enabledValues;
const DISABLED_VALUES: readonly string[] = MOCK_DB_OVERLOAD_SWITCH_SCHEMA.disabledValues;

/** true for "true" and false for "false", in any case and with surrounding spaces; null for anything else. */
export function parseMockDbOverloadSwitch(value: unknown): boolean | null {
  if (typeof value !== 'string') return null;
  const normalized = value.trim().toLowerCase();
  if (ENABLED_VALUES.includes(normalized)) return true;
  if (DISABLED_VALUES.includes(normalized)) return false;
  return null;
}

/**
 * The MOCK_DB_OVERLOAD build variable. Keep the exact expression `process.env.MOCK_DB_OVERLOAD`:
 * next.config.mjs (`env`) and vite.config.ts (`define`) replace it with the value at build time.
 */
export function isMockDbOverloadOnByDefault(): boolean {
  return parseMockDbOverloadSwitch(process.env.MOCK_DB_OVERLOAD) === true;
}

function readStoredOverride(): boolean | null {
  try {
    return parseMockDbOverloadSwitch(window.sessionStorage.getItem(MOCK_DB_OVERLOAD_CONFIG.SESSION_STORAGE_KEY));
  } catch {
    // The browser blocks storage, so only the query parameter applies.
    return null;
  }
}

function storeOverride(enabled: boolean): void {
  try {
    window.sessionStorage.setItem(MOCK_DB_OVERLOAD_CONFIG.SESSION_STORAGE_KEY, String(enabled));
  } catch {
    // Storage is blocked or full: the value still applies while the query parameter is in the URL.
  }
}

/**
 * The tab's override: `?MOCK_DB_OVERLOAD=` in the current URL, else the value an earlier URL stored for
 * this tab, else null. A valid value from the URL is stored for the pages that follow.
 */
export function readMockDbOverloadOverride(): boolean | null {
  if (typeof window === 'undefined') return null;
  const stored = readStoredOverride();
  const fromUrl = parseMockDbOverloadSwitch(
    new URLSearchParams(window.location.search).get(MOCK_DB_OVERLOAD_CONFIG.QUERY_PARAM)
  );
  if (fromUrl === null) return stored;
  if (fromUrl !== stored) {
    storeOverride(fromUrl);
    logger.log(
      'INFO',
      fromUrl
        ? 'Mock database overload turned on for this tab by the URL'
        : 'Mock database overload turned off for this tab by the URL',
      { queryParam: MOCK_DB_OVERLOAD_CONFIG.QUERY_PARAM, enabled: fromUrl },
      LOG_CATEGORY,
      { localOnly: true }
    );
  }
  return fromUrl;
}

/** Whether the experiment is on for this tab: the tab's override when there is one, else the build variable. */
export function isMockDbOverloadEnabled(): boolean {
  return readMockDbOverloadOverride() ?? isMockDbOverloadOnByDefault();
}

/** Whether `role` is one of the roles the experiment applies to. */
export function isMockDbOverloadRole(role: unknown): boolean {
  return MOCK_DB_OVERLOAD_ROLES.some((covered) => covered === role);
}

function readRequestType(body: RequestInit['body']): string | null {
  if (typeof body !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== 'object') return null;
    const { requestType } = parsed as { requestType?: unknown };
    return typeof requestType === 'string' ? requestType : null;
  } catch {
    return null;
  }
}

function getRequestPath(url: string): string {
  return url.split(/[?#]/)[0];
}

/** The covered operation a request matches, or null. `url` is the relative `/api/...` path given to fetch(). */
export function findMockDbOverloadOperation(url: string, init?: RequestInit): MockDbOverloadOperation | null {
  const method = String(init?.method || 'GET').toUpperCase();
  const path = getRequestPath(url);
  const match = MOCK_DB_OVERLOAD_OPERATIONS.find(
    (operation) =>
      operation.method === method &&
      operation.pathPattern.test(path) &&
      (operation.requestType === undefined || readRequestType(init?.body) === operation.requestType)
  );
  return match ?? null;
}

/** A reply shaped like the backend's D1 overload reply, marked with MOCK_DB_OVERLOAD_CONFIG.RESPONSE_HEADER. */
export function createMockDbOverloadResponse(): Response {
  const body: MockDbOverloadResponseBody = {
    success: false,
    error: UI_STRINGS.dataLoad.databaseBusy,
    retryable: true,
  };
  return new Response(JSON.stringify(body), {
    status: MOCK_DB_OVERLOAD_CONFIG.RESPONSE_STATUS,
    statusText: MOCK_DB_OVERLOAD_CONFIG.RESPONSE_STATUS_TEXT,
    headers: {
      'Content-Type': 'application/json',
      'Retry-After': String(MOCK_DB_OVERLOAD_CONFIG.RETRY_AFTER_SECONDS),
      [MOCK_DB_OVERLOAD_CONFIG.RESPONSE_HEADER]: 'true',
    },
  });
}

function createAbortError(): DOMException {
  return new DOMException('The operation was aborted.', 'AbortError');
}

/** Resolves after `delayMs`. Rejects with an AbortError, as fetch() does, when `signal` aborts first. */
function waitForMockDelay(delayMs: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * The mocked reply for a request, or null when the request should be sent. Only requests listed in
 * MOCK_DB_OVERLOAD_OPERATIONS, made by an admin or category manager while the experiment is on, get one.
 */
export function getMockDbOverloadResponse(url: string, init?: RequestInit): Promise<Response> | null {
  const operation = findMockDbOverloadOperation(url, init);
  if (!operation) return null;
  if (!isMockDbOverloadRole(authClient.getSessionUser()?.role)) return null;
  if (!isMockDbOverloadEnabled()) return null;

  const delayMs = MOCK_DB_OVERLOAD_CONFIG.RESPONSE_DELAY_MS;
  return waitForMockDelay(delayMs, init?.signal).then(() => {
    // The caller's error handling runs right after this and may log the failure. Keeping those entries
    // in the browser means the backend log never shows a failure that did not happen.
    logger.pauseRemoteSync(MOCK_DB_OVERLOAD_CONFIG.LOCAL_LOG_WINDOW_MS, LOG_CATEGORY);
    logger.log(
      'WARN',
      'Returned a mocked database overload reply; the request was not sent',
      {
        operation: operation.id,
        method: operation.method,
        path: getRequestPath(url),
        delayMs,
        status: MOCK_DB_OVERLOAD_CONFIG.RESPONSE_STATUS,
      },
      LOG_CATEGORY,
      { localOnly: true }
    );
    return createMockDbOverloadResponse();
  });
}
