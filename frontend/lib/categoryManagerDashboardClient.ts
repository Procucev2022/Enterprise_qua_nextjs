import { authClient } from './authClient';
import { logger } from './logger';
import type {
  CategoryManagerDashboardKPI,
  CategoryManagerDashboardCharts,
  CategoryManagerDashboardRecordType,
  CategoryManagerDashboardPopupRecord,
  CategoryManagerDashboardMetricsResponse,
  CategoryManagerDashboardRecordsResponse,
  CategorySummaryResponse,
} from './types';

/** Standardized authorization headers matching all Category Manager clients */
function authHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export interface DashboardMetricsResult {
  success: boolean;
  kpi?: CategoryManagerDashboardKPI;
  charts?: CategoryManagerDashboardCharts;
  error?: string;
  status?: number;
}

export interface DashboardRecordsResult {
  success: boolean;
  records?: CategoryManagerDashboardPopupRecord[];
  total?: number;
  error?: string;
  status?: number;
}

/**
 * Fetch KPI metrics and 6-month chart trends from the backend.
 * Uses exact same relative URL and auth header conventions as All RFQs and Action Center.
 */
export async function fetchDashboardMetrics(options: {
  preset?: string;
  startDate?: string;
  endDate?: string;
} = {}): Promise<DashboardMetricsResult> {
  const params = new URLSearchParams();
  if (options.preset && options.preset !== 'custom' && options.preset !== 'all') {
    params.set('preset', options.preset);
  }
  if (options.startDate) params.set('startDate', options.startDate);
  if (options.endDate) params.set('endDate', options.endDate);

  const queryStr = params.toString() ? `?${params.toString()}` : '';
  const url = `/api/category-manager/dashboard/metrics${queryStr}`;

  try {
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '');
      const logMethod = res.status === 401 ? logger.warn : logger.error;
      logMethod.call(logger, 'Dashboard metrics request failed', {
        status: res.status,
        url,
        errorBody,
      }, 'CM_DASHBOARD_CLIENT');
      return {
        success: false,
        status: res.status,
        error: `HTTP ${res.status}: ${errorBody || res.statusText}`,
      };
    }
    const data: CategoryManagerDashboardMetricsResponse = await res.json();
    return {
      success: true,
      kpi: data.kpi,
      charts: data.charts,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Dashboard metrics network failure', { url, error: err }, 'CM_DASHBOARD_CLIENT');
    return {
      success: false,
      error: `Network error: ${msg}`,
    };
  }
}

/**
 * Fetch popup drilldown records for a specific KPI metric card.
 */
export async function fetchDashboardRecords(options: {
  type: CategoryManagerDashboardRecordType;
  preset?: string;
  startDate?: string;
  endDate?: string;
  search?: string;
}): Promise<DashboardRecordsResult> {
  const params = new URLSearchParams({ type: options.type });
  if (options.preset && options.preset !== 'custom' && options.preset !== 'all') {
    params.set('preset', options.preset);
  }
  if (options.startDate) params.set('startDate', options.startDate);
  if (options.endDate) params.set('endDate', options.endDate);
  if (options.search) params.set('search', options.search);

  const queryStr = `?${params.toString()}`;
  const url = `/api/category-manager/dashboard/records${queryStr}`;

  try {
    const res = await fetch(url, { headers: authHeaders() });
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '');
      const logMethod = res.status === 401 ? logger.warn : logger.error;
      logMethod.call(logger, 'Dashboard records request failed', {
        status: res.status,
        url,
        errorBody,
      }, 'CM_DASHBOARD_CLIENT');
      return {
        success: false,
        status: res.status,
        error: `HTTP ${res.status}: ${errorBody || res.statusText}`,
      };
    }
    const data: CategoryManagerDashboardRecordsResponse = await res.json();
    return {
      success: true,
      records: data.records || [],
      total: data.total || 0,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Dashboard records network failure', { url, error: err }, 'CM_DASHBOARD_CLIENT');
    return {
      success: false,
      error: `Network error: ${msg}`,
    };
  }
}


export interface CategorySummaryResult {
  success: boolean;
  data?: CategorySummaryResponse;
  error?: string;
  status?: number;
}

/**
 * Fetch Categories & Trends KPIs, division/sub-category counts, Top 10 RFQ categories,
 * and drill-down RFQ/quote records from the backend.
 */
export async function fetchCategorySummary(options: {
  startDate?: string;
  endDate?: string;
  signal?: AbortSignal;
} = {}): Promise<CategorySummaryResult> {
  const params = new URLSearchParams();
  if (options.startDate) params.set('startDate', options.startDate);
  if (options.endDate) params.set('endDate', options.endDate);

  const queryStr = params.toString() ? `?${params.toString()}` : '';
  const url = `/api/category-manager/category-summary${queryStr}`;

  try {
    const res = await fetch(url, { headers: authHeaders(), signal: options.signal });
    if (!res.ok) {
      const errorBody = await res.text().catch(() => '');
      const logMethod = res.status === 401 ? logger.warn : logger.error;
      logMethod.call(logger, 'Category summary request failed', {
        status: res.status,
        url,
        errorBody,
      }, 'CM_DASHBOARD_CLIENT');
      return {
        success: false,
        status: res.status,
        error: `HTTP ${res.status}: ${errorBody || res.statusText}`,
      };
    }
    const data: CategorySummaryResponse = await res.json();
    return {
      success: true,
      data,
    };
  } catch (err: unknown) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return { success: false, error: 'Aborted' };
    }
    const msg = err instanceof Error ? err.message : String(err);
    logger.error('Category summary network failure', { url, error: err }, 'CM_DASHBOARD_CLIENT');
    return {
      success: false,
      error: `Network error: ${msg}`,
    };
  }
}
