import { authClient } from './authClient';
import { getSettledApiWrites } from './apiMutationTracker';
import { logger } from './logger';
import { isAbortOrPageUnloadError } from './errorUtils';
import type { BuyerDashboardDateRange, BuyerDashboardOverviewResponse } from './types';

const OVERVIEW_CLIENT_CACHE_TTL_MS = 30_000;

interface CachedOverviewEntry {
  fetchedAt: number;
  settledWrites: number;
  data: BuyerDashboardOverviewResponse;
}

const overviewCache = new Map<string, CachedOverviewEntry>();
const inFlightOverview = new Map<string, Promise<BuyerDashboardOverviewResponse | null>>();

function getOverviewSessionIdentity(): string {
  try {
    const session = typeof authClient?.getSessionUser === 'function' ? authClient.getSessionUser() : null;
    if (!session) return 'anon';
    return [
      session.id || '',
      String(session.email || '').trim().toLowerCase(),
      session.role || '',
      session.orgId || '',
    ].join(':');
  } catch {
    return 'anon';
  }
}

function buildCacheKey(
  token: string | null,
  dateRange: BuyerDashboardDateRange,
  category: string,
  sourcingMode = '',
  startDate = '',
  endDate = ''
): string {
  const tokenPrefix = token ? token.slice(-16) : 'anon';
  const sessionKey = getOverviewSessionIdentity();
  return `${sessionKey}|${tokenPrefix}|${dateRange}|${category.trim().toLowerCase() || 'all categories'}|${sourcingMode.trim().toLowerCase()}|${startDate}|${endDate}`;
}

export function clearBuyerDashboardOverviewCache(): void {
  overviewCache.clear();
  inFlightOverview.clear();
}

export interface FetchBuyerDashboardOverviewOptions {
  dateRange?: BuyerDashboardDateRange;
  category?: string;
  sourcingMode?: string;
  startDate?: string;
  endDate?: string;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

/**
 * Synchronously reads a fresh cached Overview response for the active scope/filter key
 * so initial mounts and tab/filter switches can render immediately without skeleton flicker.
 */
export function getCachedBuyerDashboardOverview(
  options: FetchBuyerDashboardOverviewOptions = {}
): BuyerDashboardOverviewResponse | null {
  const dateRange: BuyerDashboardDateRange = options.dateRange || '7d';
  const category = (options.category || 'All categories').trim() || 'All categories';
  const sourcingMode = (options.sourcingMode || '').trim();
  const startDate = (options.startDate || '').trim();
  const endDate = (options.endDate || '').trim();
  const token = typeof authClient?.getToken === 'function' ? authClient.getToken() : null;
  if (!token) {
    return null;
  }
  const cacheKey = buildCacheKey(token, dateRange, category, sourcingMode, startDate, endDate);
  const currentWrites = getSettledApiWrites();
  const cached = overviewCache.get(cacheKey);
  if (
    cached &&
    cached.settledWrites === currentWrites &&
    Date.now() - cached.fetchedAt < OVERVIEW_CLIENT_CACHE_TTL_MS
  ) {
    return cached.data;
  }
  return null;
}

/**
 * Fetches pre-aggregated Overview metrics, funnel, price spread, aging buckets, and category options
 * with short-TTL (30s) mutation-aware per-filter client caching and in-flight deduplication.
 */
export async function fetchBuyerDashboardOverview(
  options: FetchBuyerDashboardOverviewOptions = {}
): Promise<BuyerDashboardOverviewResponse | null> {
  const dateRange: BuyerDashboardDateRange = options.dateRange || '7d';
  const category = (options.category || 'All categories').trim() || 'All categories';
  const sourcingMode = (options.sourcingMode || '').trim();
  const startDate = (options.startDate || '').trim();
  const endDate = (options.endDate || '').trim();
  const token = typeof authClient?.getToken === 'function' ? authClient.getToken() : null;
  if (!token) {
    return null;
  }

  const cacheKey = buildCacheKey(token, dateRange, category, sourcingMode, startDate, endDate);
  const currentWrites = getSettledApiWrites();
  if (!options.bypassCache) {
    const cached = overviewCache.get(cacheKey);
    if (
      cached &&
      cached.settledWrites === currentWrites &&
      Date.now() - cached.fetchedAt < OVERVIEW_CLIENT_CACHE_TTL_MS
    ) {
      return cached.data;
    }
    const existing = inFlightOverview.get(cacheKey);
    if (existing && !options.signal) {
      return existing;
    }
  }

  const params = new URLSearchParams();
  params.set('dateRange', dateRange);
  params.set('category', category);
  if (sourcingMode) params.set('sourcingMode', sourcingMode);
  if (startDate) params.set('startDate', startDate);
  if (endDate) params.set('endDate', endDate);

  let requestPromise: Promise<BuyerDashboardOverviewResponse | null> | null = null;
  requestPromise = (async (): Promise<BuyerDashboardOverviewResponse | null> => {
    try {
      const res = await fetch(`/api/rfqs/buyer-dashboard-overview?${params.toString()}`, {
        method: 'GET',
        cache: 'no-store',
        signal: options.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) {
        return null;
      }
      const body = (await res.json()) as Partial<BuyerDashboardOverviewResponse>;
      if (!body || !body.snapshot || typeof body.snapshot !== 'object') {
        return null;
      }
      const normalized: BuyerDashboardOverviewResponse = {
        snapshot: body.snapshot,
        categoryOptions: Array.isArray(body.categoryOptions) ? body.categoryOptions : [],
      };
      overviewCache.set(cacheKey, {
        fetchedAt: Date.now(),
        settledWrites: getSettledApiWrites(),
        data: normalized,
      });
      return normalized;
    } catch (err: unknown) {
      if (!isAbortOrPageUnloadError(err)) {
        logger.warn('Failed to fetch buyer dashboard overview', { error: err }, 'BUYER_DASHBOARD_CLIENT');
      }
      return null;
    } finally {
      if (inFlightOverview.get(cacheKey) === requestPromise) {
        inFlightOverview.delete(cacheKey);
      }
    }
  })();

  if (!options.bypassCache && !options.signal) {
    inFlightOverview.set(cacheKey, requestPromise);
  }
  return requestPromise;
}
