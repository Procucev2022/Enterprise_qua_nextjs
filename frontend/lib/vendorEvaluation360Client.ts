import { authClient } from './authClient';
import { USER_PREFERENCE_KEYS } from './constants';
import { logger } from './logger';
import { exportReportToCsv } from './reportsClient';
import { saveUserPreference } from './userPreferencesClient';
import { UI_STRINGS, formatString } from './uiStrings';
import type {
  CriterionReviewRecord,
  QuestionEvaluationItem,
  VendorEvaluation360Document,
  VendorEvaluation360FilterParams,
  VendorEvaluation360Record,
  VendorEvaluation360Summary,
  VendorEvaluationRecord,
} from './types';

const LOG_CATEGORY = 'VENDOR_EVALUATION_360_CLIENT';
const RESOURCES = UI_STRINGS.dataLoad.resources;
const PENDING_EVAL_COUNT_TTL_MS = 10_000;

let pendingEvalCountInFlight: Promise<number | null> | null = null;
let pendingEvalCountCachedValue: number | null = null;
let pendingEvalCountCachedAt = 0;
let pendingEvalCountEpoch = 0;
const inFlightEvalRequests = new Map<string, Promise<FetchVendorEvaluation360Result>>();

export function resetPendingEvaluationReviewCountCache(): void {
  pendingEvalCountEpoch += 1;
  pendingEvalCountInFlight = null;
  pendingEvalCountCachedValue = null;
  pendingEvalCountCachedAt = 0;
  inFlightEvalRequests.clear();
}

export interface FetchVendorEvaluation360Result {
  records: VendorEvaluation360Record[];
  summary: VendorEvaluation360Summary | null;
  error?: string;
}

function getAuthHeaders(): Record<string, string> {
  const token = authClient.getToken();
  return {
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export async function fetchVendorEvaluation360Requests(
  params: VendorEvaluation360FilterParams = {}
): Promise<FetchVendorEvaluation360Result> {
  const resource = RESOURCES.vendorEvaluation360;
  try {
    const query = new URLSearchParams();
    if (params.search?.trim()) query.set('search', params.search.trim());
    if (params.status && params.status !== 'all') query.set('status', params.status);
    if (params.startDate) query.set('startDate', params.startDate);
    if (params.endDate) query.set('endDate', params.endDate);
    if (typeof params.limit === 'number' && params.limit > 0) query.set('limit', String(params.limit));

    const qs = query.toString();
    const url = qs ? `/api/evaluations/requests?${qs}` : '/api/evaluations/requests';
    const existing = inFlightEvalRequests.get(url);
    if (existing) {
      return await existing;
    }
    const reqPromise = (async (): Promise<FetchVendorEvaluation360Result> => {
      const res = await fetch(url, { headers: getAuthHeaders() });

      if (!res.ok) {
        const errBody = await res.json().catch((): { error?: string } => ({}));
        const message =
          errBody.error ||
          formatString(UI_STRINGS.dataLoad.failedWithStatus, { resource, status: res.status });
        logger.error('Failed to fetch 360 vendor evaluation requests', { status: res.status, message }, LOG_CATEGORY);
        return { records: [], summary: null, error: message };
      }

      const json = await res.json();
      if (!json || json.success !== true || !Array.isArray(json.data)) {
        const message = formatString(UI_STRINGS.dataLoad.unexpectedResponse, { resource });
        logger.error('Unexpected 360 vendor evaluation response shape', { json }, LOG_CATEGORY);
        return { records: [], summary: null, error: message };
      }

      return {
        records: json.data as VendorEvaluation360Record[],
        summary: (json.summary as VendorEvaluation360Summary) ?? null,
      };
    })();
    inFlightEvalRequests.set(url, reqPromise);
    try {
      return await reqPromise;
    } finally {
      if (inFlightEvalRequests.get(url) === reqPromise) {
        inFlightEvalRequests.delete(url);
      }
    }
  } catch (err: unknown) {
    const message = formatString(UI_STRINGS.dataLoad.networkFailed, { resource });
    logger.error(
      'Network error loading 360 vendor evaluation requests',
      { error: err instanceof Error ? err.message : String(err) },
      LOG_CATEGORY
    );
    return { records: [], summary: null, error: message };
  }
}

export function exportVendorEvaluation360Csv(records: VendorEvaluation360Record[]): void {
  if (!records.length) return;
  const rows = records.map((rec) => ({
    'Record ID': rec.id,
    'Vendor ID': rec.vendorId ?? '',
    'Vendor Code': rec.vendorCode ?? '',
    'Vendor Company': rec.vendorName,
    'Contact Person': rec.contactPerson ?? '',
    'Vendor Email': rec.vendorEmail ?? '',
    'Vendor Phone': rec.vendorPhone ?? '',
    'Category': rec.majorCategory ?? '',
    'GSTIN': rec.gstin ?? '',
    'Location': rec.location ?? [rec.city, rec.state].filter(Boolean).join(', '),
    'Buyer ID': rec.buyerId ?? '',
    'Buyer Name': rec.buyerName ?? '',
    'Buyer Company': rec.buyerCompanyName ?? '',
    'Buyer Email': rec.buyerEmail ?? '',
    'Evaluation Status': rec.evaluationStatus,
    'Qualification Grade': rec.evaluationGradeStatus ?? '',
    '360 Score (%)': rec.overallScore ?? '',
    'Buyer Documents Count': rec.documentsCount,
    'Buyer Documents': rec.documents.map((d) => d.fileName || d.documentName).join('; '),
    'Requested At': rec.requestedAt ?? '',
    'Evaluated At': rec.evaluatedAt ?? '',
  }));

  exportReportToCsv(rows, `vendor_evaluation_360_${new Date().toISOString().slice(0, 10)}`);
}

import { EVALUATION_REVIEW_UPDATED_EVENT, type EvaluationAnalysisRun } from './evaluationRubric';

export interface AnalyzeDocumentsResult {
  success: boolean;
  data: EvaluationAnalysisRun | null;
  error?: string;
}

export interface OverrideEvidenceResult {
  success: boolean;
  data?: {
    evaluation_id: string;
    run_id: string;
    verified_overall_score: number;
    indicator_score_found_only: number | null;
    evidence_coverage_pct: number;
    status: string;
    manual_review_required: boolean;
    override: {
      overridden_score: number;
      overridden_by: string;
      override_reason: string;
      overridden_at: string;
    };
  };
  error?: string;
}

const ANALYZE_DOCUMENTS_TIMEOUT_MS = 60_000;

export async function analyzeEvaluationDocuments(params: {
  files: File[];
  vendorId?: string;
  targetContractValueInr?: number | null;
  targetBoqSummary?: string | null;
  selfScores?: Record<string, number>;
  rubricVersion?: string;
  targetRefId?: string;
  timeoutMs?: number;
}): Promise<AnalyzeDocumentsResult> {
  const controller = new AbortController();
  const timeoutMs = params.timeoutMs ?? ANALYZE_DOCUMENTS_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    timer = setTimeout(() => controller.abort(), timeoutMs);
    const token = authClient.getToken();
    const formData = new FormData();
    params.files.forEach((file) => {
      formData.append('files', file, file.name);
    });
    if (params.vendorId) formData.append('vendor_id', params.vendorId);
    if (params.targetContractValueInr !== undefined && params.targetContractValueInr !== null) {
      formData.append('target_contract_value_inr', String(params.targetContractValueInr));
    }
    if (params.targetBoqSummary) formData.append('target_boq_summary', params.targetBoqSummary);
    if (params.selfScores) formData.append('self_scores', JSON.stringify(params.selfScores));
    if (params.rubricVersion) formData.append('rubric_version', params.rubricVersion);
    if (params.targetRefId) formData.append('target_ref_id', params.targetRefId);

    const res = await fetch('/api/evaluations/analyze-documents', {
      method: 'POST',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      body: formData,
      signal: controller.signal,
    });
    const json = await res.json().catch((): { success?: boolean; data?: EvaluationAnalysisRun; error?: string } => ({}));
    if (!res.ok || !json.success || !json.data) {
      if (res.status === 413) {
        return {
          success: false,
          data: null,
          error: json.error || 'Upload payload too large (HTTP 413). Please try scanning smaller batches of 3–5 PDFs at a time.',
        };
      }
      return {
        success: false,
        data: null,
        error: json.error || `Document analysis failed (HTTP ${res.status}).`,
      };
    }
    return { success: true, data: json.data };
  } catch (err: unknown) {
    if (err instanceof Error && err.name === 'AbortError') {
      return {
        success: false,
        data: null,
        error: 'Document scan timed out after 1 minute. Please try fewer pages or a smaller batch of 3–5 PDFs.',
      };
    }
    const rawMsg = err instanceof Error ? err.message : '';
    if (!rawMsg || /failed to fetch|networkerror|load failed/i.test(rawMsg)) {
      return {
        success: false,
        data: null,
        error: 'Unable to reach the document analysis service (network/CORS or server limit reached). If uploading many or large PDFs, please try scanning smaller batches of 3–5 PDFs at a time.',
      };
    }
    return {
      success: false,
      data: null,
      error: rawMsg,
    };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function submitEvidenceOverride(params: {
  evaluationId: string;
  refId: string;
  overriddenScore: number;
  overrideReason: string;
}): Promise<OverrideEvidenceResult> {
  try {
    const res = await fetch(
      `/api/evaluations/${encodeURIComponent(params.evaluationId)}/evidence/${encodeURIComponent(params.refId)}/override`,
      {
        method: 'PATCH',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          overridden_score: params.overriddenScore,
          override_reason: params.overrideReason,
        }),
      }
    );
    const json = await res.json().catch((): { success?: boolean; data?: OverrideEvidenceResult['data']; error?: string } => ({}));
    if (!res.ok || !json.success || !json.data) {
      return {
        success: false,
        error: json.error || `Failed to save override (HTTP ${res.status}).`,
      };
    }
    return { success: true, data: json.data };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Network error saving evidence override.',
    };
  }
}

export interface CriterionRemarkReviewPayload {
  evaluationId: string;
  refId: string;
  action: 'APPROVE' | 'REJECT' | 'UPDATE_SCORE';
  newRawScore?: number | null;
  reviewerNote?: string;
}

export interface CriterionRemarkReviewResult {
  success: boolean;
  data?: {
    evaluation_id: string;
    ref_id: string;
    overallScore: number;
    original_overall_score: number | null;
    status: VendorEvaluationRecord['status'];
    systemAction: string;
    moduleScores: VendorEvaluationRecord['moduleScores'];
    criterionReview: CriterionReviewRecord;
    questionItem: QuestionEvaluationItem | null;
    questionBreakdown: QuestionEvaluationItem[];
    documents?: VendorEvaluationRecord['documents'];
    criterionReviews: Record<string, CriterionReviewRecord>;
  };
  error?: string;
}

export async function fetchPendingEvaluationReviewCount(
  options: { force?: boolean } = {}
): Promise<number | null> {
  const now = Date.now();
  if (
    !options.force &&
    pendingEvalCountCachedValue !== null &&
    now - pendingEvalCountCachedAt < PENDING_EVAL_COUNT_TTL_MS
  ) {
    return pendingEvalCountCachedValue;
  }
  if (!options.force && pendingEvalCountInFlight) {
    return pendingEvalCountInFlight;
  }
  const epoch = pendingEvalCountEpoch;
  let reqPromise: Promise<number | null> | null = null;
  reqPromise = (async (): Promise<number | null> => {
    try {
      const res = await fetch('/api/evaluations/pending-review-count', {
        headers: getAuthHeaders(),
      });
      if (!res.ok) return null;
      const json = await res.json().catch((): { success?: boolean; data?: { pendingReviewCount?: unknown } } => ({}));
      if (!json || json.success !== true) return null;
      const n = Number(json.data?.pendingReviewCount);
      const parsed = Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
      if (parsed !== null && epoch === pendingEvalCountEpoch) {
        pendingEvalCountCachedValue = parsed;
        pendingEvalCountCachedAt = Date.now();
      }
      return parsed;
    } catch {
      return null;
    } finally {
      if (pendingEvalCountInFlight === reqPromise) {
        pendingEvalCountInFlight = null;
      }
    }
  })();
  pendingEvalCountInFlight = reqPromise;
  return reqPromise;
}

export function notifyEvaluationReviewUpdated(detail?: { pendingReviewCount?: number }): void {
  pendingEvalCountEpoch += 1;
  pendingEvalCountInFlight = null;
  if (typeof detail?.pendingReviewCount === 'number' && Number.isFinite(detail.pendingReviewCount)) {
    pendingEvalCountCachedValue = Math.max(0, Math.floor(detail.pendingReviewCount));
    pendingEvalCountCachedAt = Date.now();
  } else {
    pendingEvalCountCachedValue = null;
    pendingEvalCountCachedAt = 0;
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(EVALUATION_REVIEW_UPDATED_EVENT, detail ? { detail } : undefined));
  }
}

const EVAL_ID_EPOCH_PATTERN = /^eval-(\d{13})(?:\D|$)/;
const ISO_HAS_TIME_PATTERN = /[T\s]\d{2}:\d{2}/;
const MAX_SEEN_EVAL_IDS = 100;

function parseSubmissionMs(value?: string | null): number {
  if (typeof value !== 'string' || !value.trim()) return 0;
  const ms = new Date(value.trim()).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function resolveRecordSubmissionMs(rec: VendorEvaluation360Record): number {
  const ev = rec.evaluation as (VendorEvaluationRecord & { createdAt?: string }) | null | undefined;
  const subRaw = typeof ev?.submissionDate === 'string' ? ev.submissionDate.trim() : '';
  if (subRaw && ISO_HAS_TIME_PATTERN.test(subRaw)) {
    const ms = parseSubmissionMs(subRaw);
    if (ms > 0) return ms;
  }
  const createdMs = parseSubmissionMs(ev?.createdAt);
  if (createdMs > 0) return createdMs;
  const idStr = typeof ev?.id === 'string' ? ev.id.trim() : '';
  const idMatch = EVAL_ID_EPOCH_PATTERN.exec(idStr);
  if (idMatch) {
    const idMs = Number(idMatch[1]);
    if (Number.isFinite(idMs) && idMs > 0) return idMs;
  }
  return parseSubmissionMs(subRaw || rec.evaluatedAt);
}

/**
 * Persists the signed-in CM/Admin user's Evaluations seen cursor via the existing
 * per-user `user_preferences` API (no schema change). Ignores `updatedAt` so admin
 * review edits never re-trigger the sidebar badge.
 */
export async function markEvaluationsAsSeen(
  records: VendorEvaluation360Record[],
  summary?: VendorEvaluation360Summary | null
): Promise<boolean> {
  const submitted = (Array.isArray(records) ? records : []).filter((r) => r && r.hasEvaluation);
  // Avoid advancing lastSeenAt to Date.now() when the caller received an empty page/filter
  // while the server reports completed evaluations exist elsewhere.
  if (submitted.length === 0 && (summary?.completed ?? 0) > 0) {
    return false;
  }
  let latestSubmissionMs = 0;
  const seenIds: string[] = [];
  const seenSet = new Set<string>();

  for (const rec of submitted) {
    const ms = resolveRecordSubmissionMs(rec);
    if (ms > latestSubmissionMs) latestSubmissionMs = ms;
    const evId = typeof rec.evaluation?.id === 'string' ? rec.evaluation.id.trim() : '';
    if (evId && !seenSet.has(evId) && seenIds.length < MAX_SEEN_EVAL_IDS) {
      seenSet.add(evId);
      seenIds.push(evId);
    }
  }

  const lastSeenAt =
    latestSubmissionMs > 0
      ? new Date(latestSubmissionMs).toISOString()
      : new Date(Date.now()).toISOString();

  const saved = await saveUserPreference(USER_PREFERENCE_KEYS.EVAL_REVIEW_LAST_SEEN_AT, {
    lastSeenAt,
    seenIds,
  });
  if (saved) {
    notifyEvaluationReviewUpdated({ pendingReviewCount: 0 });
  }
  return saved;
}

export async function submitCriterionRemarkReview(
  params: CriterionRemarkReviewPayload
): Promise<CriterionRemarkReviewResult> {
  try {
    const body: {
      action: 'APPROVE' | 'REJECT' | 'UPDATE_SCORE';
      new_raw_score?: number;
      reviewer_note?: string;
    } = { action: params.action };
    if (params.newRawScore !== undefined && params.newRawScore !== null) {
      body.new_raw_score = params.newRawScore;
    }
    if (params.reviewerNote !== undefined) {
      body.reviewer_note = params.reviewerNote;
    }

    const res = await fetch(
      `/api/evaluations/${encodeURIComponent(params.evaluationId)}/criteria/${encodeURIComponent(params.refId)}/review`,
      {
        method: 'PATCH',
        headers: getAuthHeaders(),
        body: JSON.stringify(body),
      }
    );
    const json = await res.json().catch(
      (): { success?: boolean; data?: CriterionRemarkReviewResult['data']; error?: string } => ({})
    );
    if (!res.ok || !json.success || !json.data) {
      return {
        success: false,
        error: json.error || `Failed to save review decision (HTTP ${res.status}).`,
      };
    }
    return { success: true, data: json.data };
  } catch (err: unknown) {
    return {
      success: false,
      error: err instanceof Error ? err.message : 'Network error saving criterion review.',
    };
  }
}

export async function fetchEvaluationDocumentBlob(
  evaluationId: string,
  docId: string,
  download = false
): Promise<{ blob: Blob; filename: string; contentType: string } | { error: string }> {
  try {
    const token = authClient.getToken();
    const qs = download ? '?download=1' : '';
    const res = await fetch(
      `/api/evaluations/${encodeURIComponent(evaluationId || 'pending')}/documents/${encodeURIComponent(docId)}${qs}`,
      {
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      }
    );
    if (!res.ok) {
      const errBody = await res.json().catch((): { error?: string } => ({}));
      return { error: errBody.error || `Failed to load file (HTTP ${res.status}).` };
    }
    const contentType = res.headers.get('content-type') || 'application/octet-stream';
    const disp = res.headers.get('content-disposition') || '';
    const nameMatch = /filename="([^"]+)"/i.exec(disp);
    const filename = nameMatch ? nameMatch[1] : docId;
    const blob = await res.blob();
    return { blob, filename, contentType };
  } catch (err: unknown) {
    return { error: err instanceof Error ? err.message : 'Network error loading evaluation file.' };
  }
}

export function exportBatchDocumentCsv(doc: VendorEvaluation360Document): void {
  if (!doc.records || doc.records.length === 0) return;
  const baseName = (doc.fileName || doc.documentName || 'buyer_vendor_upload')
    .replace(/\.[^/.]+$/, '');
  exportReportToCsv(doc.records, baseName);
}
