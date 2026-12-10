import { authClient } from './authClient';
import { ADMIN_ACCOUNTS_DEFAULT_FETCH_LIMIT, ADMIN_ACCOUNTS_ENDPOINT } from './constants';
import { logger } from './logger';
import type {
  AdminAccountCreatePayload,
  AdminAccountMutationResponse,
  AdminAccountRole,
  AdminAccountRoleFilter,
  AdminAccountSortField,
  AdminAccountsResponse,
} from './types';

const LOG_CATEGORY = 'ADMIN_ACCOUNTS_CLIENT';
const EMPTY_COUNTS = { allAccountsCount: 0, buyersCount: 0, vendorsCount: 0, rfqsCount: 0 };

function buildHeaders(includeJson = false): Record<string, string> {
  const token = authClient.getToken();
  return {
    ...(includeJson ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

function getErrorMessage(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

async function sendMutation(
  url: string,
  method: 'POST' | 'PATCH' | 'DELETE',
  fallbackError: string,
  body?: unknown
): Promise<AdminAccountMutationResponse & { buyerProfile?: unknown; vendorProfile?: unknown }> {
  try {
    const res = await fetch(url, {
      method,
      headers: buildHeaders(body !== undefined),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      return {
        success: false,
        error: json?.error || `${fallbackError} (HTTP ${res.status}).`,
        details: json?.details,
      };
    }
    return json;
  } catch (err) {
    return {
      success: false,
      error: getErrorMessage(err, fallbackError),
    };
  }
}

export interface FetchAdminAccountsParams {
  role?: AdminAccountRoleFilter;
  search?: string;
  sortBy?: AdminAccountSortField;
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
  signal?: AbortSignal;
}

export async function fetchAdminAccounts(params: FetchAdminAccountsParams = {}): Promise<AdminAccountsResponse> {
  const qs = new URLSearchParams();
  if (params.role) qs.set('role', params.role);
  if (params.search && params.search.trim()) qs.set('search', params.search.trim());
  if (params.sortBy) qs.set('sortBy', params.sortBy);
  if (params.sortOrder) qs.set('sortOrder', params.sortOrder);
  const limit = params.limit ?? ADMIN_ACCOUNTS_DEFAULT_FETCH_LIMIT;
  qs.set('limit', String(limit));
  if (typeof params.offset === 'number' && params.offset > 0) qs.set('offset', String(params.offset));

  const queryStr = qs.toString();
  const url = `${ADMIN_ACCOUNTS_ENDPOINT}?${queryStr}`;

  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: buildHeaders(false),
      cache: 'no-store',
      ...(params.signal ? { signal: params.signal } : {}),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok || !json?.success) {
      const error = json?.error || `Failed to load accounts (HTTP ${res.status}).`;
      logger.error('Admin accounts list request failed', { status: res.status, error }, LOG_CATEGORY);
      return { success: false, accounts: [], counts: EMPTY_COUNTS, error };
    }
    const accounts = Array.isArray(json.accounts) ? json.accounts : [];
    return {
      success: true,
      accounts,
      counts: json.counts || { ...EMPTY_COUNTS, allAccountsCount: accounts.length },
      totalMatching: typeof json.totalMatching === 'number' ? json.totalMatching : undefined,
      hasMore: Boolean(json.hasMore),
    };
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') {
      return { success: false, accounts: [], counts: EMPTY_COUNTS, aborted: true };
    }
    const message = getErrorMessage(err, 'Unable to reach server.');
    logger.error('Admin accounts network error', { error: err }, LOG_CATEGORY);
    return { success: false, accounts: [], counts: EMPTY_COUNTS, error: message };
  }
}

export function createAdminAccount(payload: AdminAccountCreatePayload) {
  return sendMutation(ADMIN_ACCOUNTS_ENDPOINT, 'POST', 'Failed to create account', payload);
}

export function convertAdminAccountRole(id: string, targetRole?: AdminAccountRole) {
  return sendMutation(
    `${ADMIN_ACCOUNTS_ENDPOINT}/${encodeURIComponent(id)}/convert-role`,
    'PATCH',
    'Failed to switch account role',
    targetRole ? { targetRole } : {}
  );
}

export function deleteAdminAccount(id: string): Promise<AdminAccountMutationResponse> {
  return sendMutation(
    `${ADMIN_ACCOUNTS_ENDPOINT}/${encodeURIComponent(id)}`,
    'DELETE',
    'Failed to delete account'
  );
}
