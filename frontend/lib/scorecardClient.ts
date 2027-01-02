import { authClient } from './authClient';
import { logger } from './logger';
import { UI_STRINGS, formatString } from './uiStrings';
import type { ScorecardData } from './types';

const SCORECARD_LOG_CATEGORY = 'SCORECARD_CLIENT';

function authHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export interface ScorecardParams {
  period?: 'today' | 'this_week' | 'this_month' | 'last_month' | 'this_quarter' | 'financial_year' | 'custom';
  startDate?: string;
  endDate?: string;
  project?: string;
  pillar?: string;
  executiveId?: string | null;
}

/** Result of the scorecard request. `data` is null when it could not be loaded. */
export interface ScorecardResult {
  data: ScorecardData | null;
  error?: string;
}

/**
 * Fetch scorecard performance data for team or individual executive.
 * On failure `data` is null and `error` says why.
 */
export async function fetchScorecardData(params: ScorecardParams = {}): Promise<ScorecardResult> {
  const resource = UI_STRINGS.dataLoad.resources.scorecard;
  try {
    const query = new URLSearchParams();
    if (params.period) query.set('period', params.period);
    if (params.startDate) query.set('startDate', params.startDate);
    if (params.endDate) query.set('endDate', params.endDate);
    if (params.project && params.project !== 'all') query.set('project', params.project);
    if (params.pillar && params.pillar !== 'all') query.set('pillar', params.pillar);
    if (params.executiveId && params.executiveId !== 'all') query.set('executiveId', params.executiveId);

    const res = await fetch(`/api/scorecard?${query.toString()}`, { headers: authHeaders() });
    if (!res.ok) {
      return {
        data: null,
        error: formatString(UI_STRINGS.dataLoad.failedWithStatus, { resource, status: res.status }),
      };
    }
    const json = await res.json();
    if (!json?.data) {
      return {
        data: null,
        error: formatString(UI_STRINGS.dataLoad.unexpectedResponse, { resource }),
      };
    }
    return { data: json.data };
  } catch (error: unknown) {
    logger.error('Scorecard request failed', { error }, SCORECARD_LOG_CATEGORY);
    return {
      data: null,
      error: formatString(UI_STRINGS.dataLoad.networkFailed, { resource }),
    };
  }
}

export interface AddScorecardRosterMemberPayload {
  name: string;
  role?: string | null;
  email?: string | null;
  existingId?: string | null;
}

export interface ScorecardRosterMutationResult {
  success: boolean;
  restored?: boolean;
  error?: string;
  status?: number;
}

export async function addScorecardRosterMember(
  payload: AddScorecardRosterMemberPayload
): Promise<ScorecardRosterMutationResult> {
  try {
    const res = await fetch('/api/scorecard/roster', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify(payload),
    });
    const json = await res.json().catch(() => ({} as { success?: boolean; error?: string; data?: { restored?: boolean } }));
    if (!res.ok || json.success !== true) {
      return {
        success: false,
        status: res.status,
        error: json.error || formatString(UI_STRINGS.dataLoad.failedWithStatus, {
          resource: UI_STRINGS.dataLoad.resources.scorecard,
          status: res.status,
        }),
      };
    }
    return { success: true, restored: Boolean(json.data?.restored), status: res.status };
  } catch (error: unknown) {
    logger.error('Add scorecard roster member failed', { error }, SCORECARD_LOG_CATEGORY);
    return {
      success: false,
      error: formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.scorecard }),
    };
  }
}

export async function removeScorecardRosterMember(
  memberId: string
): Promise<ScorecardRosterMutationResult> {
  try {
    const res = await fetch(`/api/scorecard/roster/${encodeURIComponent(memberId)}`, {
      method: 'DELETE',
      headers: authHeaders(),
    });
    const json = await res.json().catch(() => ({} as { success?: boolean; error?: string }));
    if (!res.ok || json.success !== true) {
      return {
        success: false,
        status: res.status,
        error: json.error || formatString(UI_STRINGS.dataLoad.failedWithStatus, {
          resource: UI_STRINGS.dataLoad.resources.scorecard,
          status: res.status,
        }),
      };
    }
    return { success: true, status: res.status };
  } catch (error: unknown) {
    logger.error('Remove scorecard roster member failed', { error }, SCORECARD_LOG_CATEGORY);
    return {
      success: false,
      error: formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.scorecard }),
    };
  }
}
