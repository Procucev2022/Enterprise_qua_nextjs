import { authClient } from './authClient';
import { logger } from './logger';
import { isAbortOrPageUnloadError } from './errorUtils';
import type { BuyerDashboardDateRange, BuyerDashboardOverviewResponse } from './types';

const OVERVIEW_CLIENT_CACHE_TTL_MS = 30_000;

interface CachedOverviewEntry {
  fetchedAt: number;
  data: BuyerDashboardOverviewResponse;
}

const overviewCache = new Map<string, CachedOverviewEntry>();

function buildCacheKey(token: string | null, dateRange: BuyerDashboardDateRange, category: string): string {
  const tokenPrefix = token ? token.slice(-16) : 'anon';
  return `${tokenPrefix}|${dateRange}|${category.trim().toLowerCase() || 'all categories'}`;
}

export function clearBuyerDashboardOverviewCache(): void {
  overviewCache.clear();
}

export interface FetchBuyerDashboardOverviewOptions {
  dateRange?: BuyerDashboardDateRange;
  category?: string;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

/**
 * Fetches pre-aggregated Overview metrics, funnel, price spread, aging buckets, and category options
 * with short-TTL (30s) per-filter client caching.
 */
export async function fetchBuyerDashboardOverview(
  options: FetchBuyerDashboardOverviewOptions = {}
): Promise<BuyerDashboardOverviewResponse | null> {
  const dateRange: BuyerDashboardDateRange = options.dateRange || '7d';
  const category = (options.category || 'All categories').trim() || 'All categories';
  const token = typeof authClient?.getToken === 'function' ? authClient.getToken() : null;
  if (!token) {
    return null;
  }

  const cacheKey = buildCacheKey(token, dateRange, category);
  if (!options.bypassCache) {
    const cached = overviewCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < OVERVIEW_CLIENT_CACHE_TTL_MS) {
      return cached.data;
    }
  }

  const params = new URLSearchParams();
  params.set('dateRange', dateRange);
  params.set('category', category);

  try {
    const res = await fetch(`/api/rfqs/buyer-dashboard-overview?${params.toString()}`, {
      method: 'GET',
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
    overviewCache.set(cacheKey, { fetchedAt: Date.now(), data: normalized });
    return normalized;
  } catch (err: unknown) {
    if (!isAbortOrPageUnloadError(err)) {
      logger.warn('Failed to fetch buyer dashboard overview', { error: err }, 'BUYER_DASHBOARD_CLIENT');
    }
    return null;
  }
}
