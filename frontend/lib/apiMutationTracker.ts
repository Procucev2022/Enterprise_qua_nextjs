import {
  API_MUTATION_TRACKING_EXEMPT_PATHS,
  API_MUTATION_TRACKING_EXEMPT_PATTERNS,
  ROUTE_DATA_FRESH_MS,
} from './constants';
import type { RouteDataKey, RouteDataLoad } from './types';

/**
 * How many writes through the API have settled in this tab.
 *
 * A load notes this count when its request starts, and its data is reused on the next page only
 * while the count is unchanged. Any create, update or delete that settles after the load started
 * therefore makes the next page change reload. A count is used instead of a time because a write
 * and a load can start in the same millisecond. The fetch patch records every non-GET `/api/*`
 * request when it settles, whatever its outcome.
 */
let settledApiWrites = 0;

const READ_ONLY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export function recordApiMutation(): void {
  settledApiWrites += 1;
}

export function getSettledApiWrites(): number {
  return settledApiWrites;
}

/** Whether a request to `url` (a relative `/api/...` path) can change data that pages load. */
export function isApiMutationRequest(url: string, init?: RequestInit): boolean {
  const method = String(init?.method || 'GET').toUpperCase();
  if (READ_ONLY_METHODS.has(method)) return false;
  const path = url.split('?')[0];
  if (API_MUTATION_TRACKING_EXEMPT_PATHS.includes(path)) return false;
  return !API_MUTATION_TRACKING_EXEMPT_PATTERNS.some((pattern) => pattern.test(path));
}

/** Called when a collection's request starts. The store keeps the result once the load succeeds. */
export function startRouteDataLoad(now: number = Date.now()): RouteDataLoad {
  return { startedAt: now, settledWrites: settledApiWrites };
}

/**
 * Whether the collection's last successful load can be reused: no API write has settled since its
 * request started, and it started less than ROUTE_DATA_FRESH_MS ago.
 */
export function isRouteDataFresh(
  loads: Partial<Record<RouteDataKey, RouteDataLoad>>,
  key: RouteDataKey,
  now: number = Date.now()
): boolean {
  const load = loads[key];
  return load !== undefined && load.settledWrites === settledApiWrites && now - load.startedAt < ROUTE_DATA_FRESH_MS;
}
