import { authClient } from './authClient';
import { logger } from './logger';
import { exportReportToCsv } from './reportsClient';
import { UI_STRINGS, formatString } from './uiStrings';
import type {
  VendorEvaluation360Document,
  VendorEvaluation360FilterParams,
  VendorEvaluation360Record,
  VendorEvaluation360Summary,
} from './types';

const LOG_CATEGORY = 'VENDOR_EVALUATION_360_CLIENT';
const RESOURCES = UI_STRINGS.dataLoad.resources;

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

export function exportBatchDocumentCsv(doc: VendorEvaluation360Document): void {
  if (!doc.records || doc.records.length === 0) return;
  const baseName = (doc.fileName || doc.documentName || 'buyer_vendor_upload')
    .replace(/\.[^/.]+$/, '');
  exportReportToCsv(doc.records, baseName);
}
