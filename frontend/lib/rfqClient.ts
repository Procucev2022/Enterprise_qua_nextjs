import { authClient } from './authClient';
import { getSettledApiWrites } from './apiMutationTracker';
import { logger } from './logger';
import { ALL_RFQS_EXPORT_CONFIG, resolveAttachmentMimeType } from './constants';
import { UI_STRINGS, formatString } from './uiStrings';
import { VENDOR_DIRECTORY_QUERY_SCHEMA } from './validationSchemas';
import { getPendingVendorFetchSignal, withVendorFetchSignal } from './vendorFetchSignal';
import { isAbortOrPageUnloadError } from './errorUtils';
import type {
  BuyerDashboardDateRange,
  BuyerDashboardVendorSummaryResponse,
  ExtractedEntity,
  FetchAllVendorsOptions,
  RFQAttachment,
  RFQAttachmentResult,
  RFQBroadcast,
  RFQCreatePayload,
  RFQDeleteResult,
  RFQExtractionRequest,
  RFQExtractionResult,
  RFQFetchResult,
  RFQIngestionResponse,
  RFQInviteVendorsResult,
  RFQItem,
  RFQListResult,
  RFQMutationResult,
  RFQPortfolioSummary,
  RFQUpdatePayload,
  RFQExtensionResult,
  RFQExcludedVendor,
  RFQQuoteAttachment,
  RFQVendorCandidate,
  RFQVendorCandidatesResult,
  RFQVendorPageResult,
  VendorPageMeta,
} from './types';

function getRfqTransportErrorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function logRfqTransportFailure(operation: string, error: unknown): void {
  logger.error(operation, {
    errorName: error instanceof Error ? error.name : 'UnknownError',
    errorMessage: getRfqTransportErrorMessage(error, 'Unknown request failure'),
    ...(error instanceof Error ? { error } : {}),
  }, 'RFQ_CLIENT');
}

export async function fetchQuoteAttachmentBlob(
  rfqIdOrNumber: string,
  attachment: RFQQuoteAttachment,
  options?: { inline?: boolean }
): Promise<{ success: boolean; blob?: Blob; contentType?: string | null; error?: string }> {
  const token = authClient.getToken();
  const inlineSuffix = options?.inline ? '?inline=true' : '';
  try {
    const response = await fetch(
      `/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/quote-attachments/${encodeURIComponent(attachment.id)}${inlineSuffix}`,
      { headers: token ? { Authorization: `Bearer ${token}` } : {} }
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      return { success: false, error: body.error || 'The bid document could not be downloaded.' };
    }
    const contentType = typeof response.headers?.get === 'function' ? response.headers.get('content-type') : null;
    return { success: true, blob: await response.blob(), contentType };
  } catch (error: unknown) {
    logRfqTransportFailure('Quote attachment download request failed', error);
    return { success: false, error: UI_STRINGS.auth.networkUnreachable };
  }
}

export async function downloadQuoteAttachment(
  rfqIdOrNumber: string,
  attachment: RFQQuoteAttachment
): Promise<{ success: boolean; url?: string; error?: string }> {
  const result = await fetchQuoteAttachmentBlob(rfqIdOrNumber, attachment);
  if (!result.success || !result.blob) {
    return { success: false, error: result.error || 'The bid document could not be downloaded.' };
  }
  return { success: true, url: URL.createObjectURL(result.blob) };
}

/**
 * Transport for AI RFQ document extraction.
 *
 * The Gemini API key lives only on the server, so the browser never talks to
 * Gemini directly: it posts the document (flattened spreadsheet text, or base64
 * for a PDF/image) to the backend, which performs the extraction and classifies
 * the result. A document that cannot be read is a normal outcome rather than an
 * error, so every failure resolves with `success: false` plus a machine-readable
 * `reason` the wizard maps onto its manual-entry fallback.
 */
export async function extractLineItemsFromDocument(
  payload: RFQExtractionRequest
): Promise<RFQExtractionResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch('/api/rfqs/extract', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    // The API is unreachable. Fail closed so the buyer is never shown
    // fabricated line items.
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  // A 5xx is the API failing or absent, not the model misreading the document.
  // The endpoint reports every genuine extraction failure as a 422 with a reason,
  // so anything in the 500s is a transport problem and has to say so.
  if (res.status >= 500) {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  let body: Partial<RFQExtractionResult> & { data?: unknown } = {};
  try {
    body = await res.json();
  } catch {
    return { success: false, reason: 'AI_FAILED', error: UI_STRINGS.rfqExtraction.unreadableResponse };
  }

  if (!res.ok || !body.success || !body.data) {
    return {
      success: false,
      reason: body.reason || 'AI_FAILED',
      error: body.error || UI_STRINGS.rfqExtraction.unreadableResponse,
      // Carried through for debugging — the real server-side cause of the failure.
      ...(body.detail ? { detail: body.detail } : {}),
    };
  }

  return {
    success: true,
    data: body.data as RFQExtractionResult['data'],
    classification: body.classification,
    extraction: body.extraction,
  };
}

/**
 * Upload a document's raw bytes ahead of extraction, so the browser never has
 * to base64-encode it into a JSON body: a 14MB PDF is a 14MB fetch body here
 * instead of a ~19MB base64 string folded into the /extract request (which is
 * what produced the backend's exceededMemory 503s on large uploads).
 *
 * Returns the key extractLineItemsFromDocument's `fileKey` field expects in
 * place of `inlineData`.
 */
export async function stageDocumentForExtraction(
  file: File,
  mimeType: string
): Promise<{ success: boolean; key?: string; error?: string; tooLarge?: boolean }> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/extract/stage?mimeType=${encodeURIComponent(mimeType || 'application/octet-stream')}`, {
      method: 'POST',
      headers: {
        'Content-Type': mimeType || 'application/octet-stream',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: file,
    });
  } catch {
    return { success: false, error: UI_STRINGS.auth.networkUnreachable };
  }

  if (res.status === 413) {
    return { success: false, tooLarge: true, error: 'This document is too large to extract from.' };
  }

  let body: { success?: boolean; data?: { key?: string }; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return { success: false, error: UI_STRINGS.rfqExtraction.unreadableResponse };
  }

  if (!res.ok || !body.success || !body.data?.key) {
    return { success: false, error: body.error || UI_STRINGS.rfqExtraction.unreadableResponse };
  }

  return { success: true, key: body.data.key };
}

/**
 * Re-classify line items against the shared major/minor taxonomy.
 *
 * The wizard used to do this in the browser with a three-keyword lookup, which
 * silently downgraded anything it did not recognise to a default minor category.
 * The server owns the full 280+ category taxonomy and the same precedence rules
 * the ingest pipeline applies, so classification is asked of it instead.
 *
 * Rows are sent as-is and their existing categories are deliberately omitted: an
 * explicit category takes precedence server-side, so leaving them in would make
 * re-classification a no-op.
 */
export async function classifyLineItems(
  items: ExtractedEntity[],
  onProgress?: (progress: { processed: number; total: number; percent: number }) => void
): Promise<RFQIngestionResponse> {
  if (!items || items.length === 0) {
    return {
      success: true,
      data: {
        title: '',
        category: '',
        targetDeliveryDate: '',
        estimatedBudget: null,
        extractedEntities: [],
        source: 'manual_entry',
      },
    };
  }

  const token = authClient.getToken();
  const BATCH_SIZE = 50;

  // Single-batch fast path for small sets (<= 50 items)
  if (items.length <= BATCH_SIZE) {
    const lineItems = items.map((item) => ({
      id: item.id,
      itemName: item.itemName,
      quantity: item.quantity,
      unit: item.unit,
      targetDate: item.targetDate,
      technicalSpecs: item.technicalSpecs,
    }));

    let res: Response;
    try {
      res = await fetch('/api/rfqs/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ lineItems }),
      });
    } catch {
      return { success: false, error: UI_STRINGS.auth.networkUnreachable };
    }

    if (res.status >= 500) {
      return { success: false, error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }) };
    }

    let body: Partial<RFQIngestionResponse> = {};
    try {
      body = await res.json();
    } catch {
      return { success: false, error: UI_STRINGS.rfqExtraction.classifyFailed };
    }

    if (!res.ok || !body.success || !body.data) {
      return { success: false, error: body.error || UI_STRINGS.rfqExtraction.classifyFailed };
    }

    onProgress?.({ processed: items.length, total: items.length, percent: 100 });
    return { success: true, data: body.data, classification: body.classification };
  }

  // Multi-batch path for large sets (e.g. 100, 279+ items)
  const allClassified: ExtractedEntity[] = [];
  let firstError: string | null = null;
  const itemMap = new Map<string, ExtractedEntity>(items.map((it) => [it.id, it]));

  for (let i = 0; i < items.length; i += BATCH_SIZE) {
    const chunk = items.slice(i, i + BATCH_SIZE);
    const lineItems = chunk.map((item) => ({
      id: item.id,
      itemName: item.itemName,
      quantity: item.quantity,
      unit: item.unit,
      targetDate: item.targetDate,
      technicalSpecs: item.technicalSpecs,
    }));

    try {
      const res = await fetch('/api/rfqs/ingest', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ lineItems }),
      });

      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        if (!firstError) {
          firstError =
            res.status >= 500
              ? formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status })
              : body.error || UI_STRINGS.rfqExtraction.classifyFailed;
        }
      } else {
        const body: Partial<RFQIngestionResponse> = await res.json();
        if (body.success && body.data?.extractedEntities) {
          for (const entity of body.data.extractedEntities) {
            const original = itemMap.get(entity.id);
            allClassified.push({
              ...(original || {}),
              id: entity.id,
              itemName: original?.itemName || entity.itemName,
              quantity: original?.quantity ?? entity.quantity,
              unit: original?.unit || entity.unit,
              targetDate: original?.targetDate || entity.targetDate,
              technicalSpecs: original?.technicalSpecs ?? entity.technicalSpecs,
              category: entity.minorCategory || entity.category || '',
              majorCategory: entity.majorCategory || '',
              minorCategory: entity.minorCategory || '',
              confidence: entity.confidence ?? 0,
            });
          }
        } else if (!firstError) {
          firstError = body.error || UI_STRINGS.rfqExtraction.classifyFailed;
        }
      }
    } catch {
      if (!firstError) firstError = UI_STRINGS.auth.networkUnreachable;
    }

    const processed = Math.min(i + BATCH_SIZE, items.length);
    onProgress?.({
      processed,
      total: items.length,
      percent: Math.round((processed / items.length) * 100),
    });
  }

  // A failed batch leaves its items unclassified. Returning the items that did classify as a
  // success would let the caller read the missing items as complete, so any batch failure is an error.
  if (firstError) {
    return { success: false, error: firstError };
  }

  return {
    success: true,
    data: {
      title: '',
      category: allClassified[0]?.majorCategory || '',
      targetDeliveryDate: '',
      estimatedBudget: null,
      extractedEntities: allClassified,
      source: 'manual_entry',
    },
  };
}

/** Where a stored attachment is served from, used directly as a link target. */
export function rfqAttachmentUrl(attachmentId: string): string {
  return `/api/rfqs/attachments/${encodeURIComponent(attachmentId)}`;
}

/**
 * Store a supporting document against an RFQ.
 *
 * Deliberately separate from `extractLineItemsFromDocument`: this is the manual
 * path, where the document is evidence to keep rather than something to read, so
 * no extraction is performed and no Gemini quota is spent.
 */
export async function uploadRFQAttachment(file: File): Promise<RFQAttachmentResult> {
  const token = authClient.getToken();

  let content: string;
  try {
    content = await readFileAsBase64(file);
  } catch {
    return { success: false, error: UI_STRINGS.rfqExtraction.attachUnreachable };
  }

  let res: Response;
  try {
    res = await fetch('/api/rfqs/attachments', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      // The browser leaves `type` empty for some uploads; the server allow-list
      // rejects an unrecognised value, which is the outcome we want.
      body: JSON.stringify({
        fileName: file.name,
        mimeType: resolveAttachmentMimeType(file.name, file.type),
        content,
      }),
    });
  } catch {
    return { success: false, error: UI_STRINGS.auth.networkUnreachable };
  }

  if (res.status >= 500) {
    return { success: false, error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }) };
  }

  let body: { success?: boolean; data?: RFQAttachment; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return { success: false, error: UI_STRINGS.rfqExtraction.attachUnreachable };
  }

  if (!res.ok || !body.success || !body.data) {
    return { success: false, error: body.error || UI_STRINGS.rfqExtraction.attachUnreachable };
  }

  return { success: true, data: body.data };
}

/** Read a file as the base64 body the upload endpoint accepts. */
function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('read failed'));
    reader.onload = () => {
      const result = String(reader.result || '');
      // Strip the "data:<mime>;base64," prefix the API does not expect.
      resolve(result.slice(result.indexOf(',') + 1));
    };
    reader.readAsDataURL(file);
  });
}

const rfqClient = { extractLineItemsFromDocument, classifyLineItems, uploadRFQAttachment, rfqAttachmentUrl };

export default rfqClient;

/**
 * Create an RFQ.
 *
 * The response is the authority on what was saved, so callers must adopt it
 * rather than keeping the object they submitted. The server owns the RFQ number
 * (allocated under the same scheme the Java p2pservices app uses), the row id,
 * the created timestamp and the generated summary — none of which the client can
 * know in advance. The previous fire-and-forget POST discarded all of it, leaving
 * the browser and the database holding different records for the same RFQ.
 */
export async function createRFQ(payload: RFQCreatePayload): Promise<RFQMutationResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch('/api/rfqs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: {
    success?: boolean;
    data?: RFQItem;
    remainingFreeRFQs?: number | null;
    error?: string;
    fieldErrors?: Record<string, string>;
  } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (!res.ok || !body.success || !body.data) {
    // Field errors are surfaced so the wizard can put each message against the
    // input that caused it rather than showing one generic failure.
    return {
      success: false,
      reason: res.status === 400 ? 'VALIDATION' : 'SERVER',
      error: body.error || UI_STRINGS.rfqDetails.loadFailed,
      fieldErrors: body.fieldErrors,
    };
  }

  let remainingFreeRFQs: number | null | undefined = undefined;
  if (typeof body.remainingFreeRFQs === 'number') {
    remainingFreeRFQs = body.remainingFreeRFQs;
  } else if (body.data && typeof (body.data as any).remainingFreeRFQs === 'number') {
    remainingFreeRFQs = (body.data as any).remainingFreeRFQs;
  }

  return { success: true, rfq: body.data, remainingFreeRFQs };
}

/**
 * Fetch one RFQ by its number or row id.
 *
 * Reads through the authenticated, organisation-scoped endpoint, so an RFQ
 * belonging to another buyer reports as not found rather than being returned.
 */
export async function fetchRFQById(identifier: string): Promise<RFQFetchResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(identifier)}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQItem; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (res.status === 404) {
    return { success: false, reason: 'NOT_FOUND', error: body.error || UI_STRINGS.rfqDetails.notFoundMessage };
  }
  if (!res.ok || !body.success || !body.data) {
    return { success: false, reason: 'SERVER', error: body.error || UI_STRINGS.rfqDetails.loadFailed };
  }

  return { success: true, rfq: body.data };
}

/**
 * List the signed-in buyer organisation's RFQs.
 *
 * Reads the authenticated, org-scoped endpoint. There is no way to ask for
 * anything wider: the previous global list is what leaked RFQs between buyers.
 */
export async function fetchRFQList(
  options: { summary?: boolean; limit?: number } = {}
): Promise<RFQListResult> {
  const token = authClient.getToken();
  const params = new URLSearchParams();
  if (options.summary) params.set('summary', 'true');
  if (options.limit) params.set('limit', String(options.limit));
  const queryStr = params.toString() ? `?${params.toString()}` : '';

  let res: Response;
  try {
    res = await fetch(`/api/rfqs${queryStr}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQItem[]; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (!res.ok || !body.success || !Array.isArray(body.data)) {
    return { success: false, reason: 'SERVER', error: body.error || UI_STRINGS.rfqDetails.loadFailed };
  }

  return { success: true, rfqs: body.data };
}

/**
 * List every RFQ in the system, for the category manager's "All RFQs" console.
 *
 * Backed by `GET /api/rfqs/all`, which the server gates to the category_manager
 * and admin roles. A buyer or vendor token gets a 403 here — this is not a
 * wider view of the buyer-scoped `fetchRFQList`, it is a separate oversight
 * endpoint. The rows come back newest first.
 */
export async function fetchAllRFQs(
  options: {
    summary?: boolean;
    limit?: number;
    page?: number;
    search?: string;
    status?: string;
    buyer?: string;
    startDate?: string;
    endDate?: string;
    skipCount?: boolean;
    signal?: AbortSignal;
  } = {}
): Promise<RFQListResult> {
  const token = authClient.getToken();
  const params = new URLSearchParams();
  if (options.summary) params.set('summary', 'true');
  if (options.limit) params.set('limit', String(options.limit));
  if (options.page) params.set('page', String(options.page));
  if (options.search && options.search.trim()) params.set('search', options.search.trim());
  if (options.status && options.status !== 'all') params.set('status', options.status);
  if (options.buyer && options.buyer !== 'all') params.set('buyer', options.buyer);
  if (options.startDate) params.set('startDate', options.startDate);
  if (options.endDate) params.set('endDate', options.endDate);
  if (options.skipCount) params.set('skipCount', 'true');
  const queryStr = params.toString() ? `?${params.toString()}` : '';

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/all${queryStr}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: options.signal,
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: {
    success?: boolean;
    data?: RFQItem[];
    rfqs?: RFQItem[];
    total?: number;
    page?: number;
    limit?: number;
    totalPages?: number;
    error?: string;
  } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  const rawList = Array.isArray(body.data) ? body.data : (Array.isArray(body.rfqs) ? body.rfqs : null);
  if (!res.ok || !body.success || !rawList) {
    return { success: false, reason: 'SERVER', error: body.error || UI_STRINGS.rfqDetails.loadFailed };
  }

  const rfqs = rawList;
  const page = typeof body.page === 'number' ? body.page : (options.page || 1);
  const limit = typeof body.limit === 'number' ? body.limit : (options.limit || 100);
  const total = typeof body.total === 'number'
    ? body.total
    : (options.skipCount ? undefined : rfqs.length);
  const totalPages = typeof body.totalPages === 'number'
    ? body.totalPages
    : (typeof total === 'number' ? Math.max(1, Math.ceil(total / limit)) : undefined);

  return {
    success: true,
    rfqs,
    ...(typeof total === 'number' ? { total } : {}),
    page,
    limit,
    ...(typeof totalPages === 'number' ? { totalPages } : {}),
  };
}

/**
 * Fetch every RFQ matching the active All RFQs console filters sequentially in
 * bounded pages (using `skipCount: true` so D1 skips expensive window counts on
 * every chunk and never receives concurrent overload bursts). Deduplicates rows
 * by `id || rfqNumber` so live writes during export cannot produce duplicates.
 */
export async function fetchAllRFQsForExport(
  options: {
    search?: string;
    status?: string;
    buyer?: string;
    startDate?: string;
    endDate?: string;
    pageSize?: number;
    maxPages?: number;
    signal?: AbortSignal;
    onProgress?: (loadedCount: number) => void;
  } = {}
): Promise<RFQListResult> {
  const pageSize = Math.max(1, Math.min(options.pageSize ?? ALL_RFQS_EXPORT_CONFIG.PAGE_SIZE, 100));
  const maxPages = Math.max(1, options.maxPages ?? ALL_RFQS_EXPORT_CONFIG.MAX_PAGES);
  const collected: RFQItem[] = [];
  const seenKeys = new Set<string>();

  for (let page = 1; page <= maxPages; page += 1) {
    if (options.signal?.aborted) {
      return { success: false, reason: 'NETWORK', error: UI_STRINGS.allRfqs.exportFailed };
    }

    const result = await fetchAllRFQs({
      summary: true,
      limit: pageSize,
      page,
      search: options.search,
      status: options.status,
      buyer: options.buyer,
      startDate: options.startDate,
      endDate: options.endDate,
      skipCount: true,
      signal: options.signal,
    });

    if (!result.success) {
      return result;
    }

    const pageRows = Array.isArray(result.rfqs) ? result.rfqs : [];
    let addedCount = 0;
    for (const rfq of pageRows) {
      const dedupeKey = rfq?.id || rfq?.rfqNumber || '';
      if (dedupeKey) {
        if (seenKeys.has(dedupeKey)) continue;
        seenKeys.add(dedupeKey);
      }
      collected.push(rfq);
      addedCount += 1;
    }

    options.onProgress?.(collected.length);

    if (pageRows.length === 0 || pageRows.length < pageSize || addedCount === 0) {
      return { success: true, rfqs: collected, total: collected.length, page, limit: pageSize, totalPages: page };
    }

    if (typeof result.totalPages === 'number' && page >= result.totalPages) {
      return { success: true, rfqs: collected, total: collected.length, page, limit: pageSize, totalPages: result.totalPages };
    }
  }

  return {
    success: false,
    reason: 'SERVER',
    error: UI_STRINGS.allRfqs.exportLimitExceeded,
  };
}

/**
 * The category-matched vendor pool a category manager can invite to an RFQ.
 *
 * Backed by `GET /api/rfqs/:id/vendor-candidates`, gated to category_manager/
 * admin. Being in this list grants no visibility by itself — only actually
 * inviting a vendor (inviteVendorsToRFQ) does.
 */
export async function fetchVendorCandidates(rfqId: string, limit?: number): Promise<RFQVendorCandidatesResult> {
  const token = authClient.getToken();
  const queryParam = limit && limit > 0 ? `?limit=${encodeURIComponent(limit)}` : '';

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(rfqId)}/vendor-candidates${queryParam}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQVendorCandidate[]; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (!res.ok || !body.success || !Array.isArray(body.data)) {
    return { success: false, reason: 'SERVER', error: body.error || UI_STRINGS.rfqDetails.loadFailed };
  }

  return { success: true, candidates: body.data };
}

/**
 * Every vendor in the system, unfiltered by category.
 *
 * Backed by `GET /api/vendors?buyerId=all`. Used by InviteVendorsModal's
 * "All Vendors" mode, which lets a category manager invite someone the
 * category-matched candidate pool (fetchVendorCandidates) wouldn't surface —
 * inviteVendorsToRFQ never validates category match server-side, so any real
 * vendor id already invites successfully.
 */
export { withVendorFetchSignal };

export async function fetchAllVendors(
  options: FetchAllVendorsOptions = {}
): Promise<RFQVendorPageResult> {
  const activeSignal = getPendingVendorFetchSignal();
  const token = authClient.getToken();
  const {
    page = 1,
    pageSize = 50,
    search = '',
    category = '',
    majors = [],
    minors = [],
    buckets = [],
    publicOnly = false,
    state = '',
    city = '',
    pincode = '',
    preferredPincode = '',
    preferredLocation = '',
    mode3 = false,
  } = options;

  // The database stores category names with a plain hyphen ("Others - New Product"), while some
  // UI labels use an en/em dash ("Others – New Product"). Send the stored form so the filter matches.
  const toStoredCategory = (value: string): string => String(value || '').replace(/[–—]/g, '-').trim();
  const cleanFilterValues = (values: string[]): string[] =>
    Array.from(new Set(values.map(toStoredCategory).filter(Boolean)));
  // Keep multi-category BOQs (up to all 310+ categories) within the API query
  // string limit (16000 chars / 400 entries) instead of failing with HTTP 400.
  const joinCappedFilterValues = (values: string[], maxCount = 400, maxLength = 16000): string => {
    const picked: string[] = [];
    let length = 0;
    for (const value of values) {
      if (picked.length >= maxCount) break;
      const nextLength = picked.length === 0 ? value.length : length + 1 + value.length;
      if (nextLength > maxLength) break;
      picked.push(value);
      length = nextLength;
    }
    return picked.join(',');
  };
  const cleanMajors = cleanFilterValues(majors);
  const cleanMinors = cleanFilterValues(minors);
  const cleanCategory = toStoredCategory(category);

  const trimmedSearch = search.trim();
  if (trimmedSearch.length > VENDOR_DIRECTORY_QUERY_SCHEMA.search.maxLength) {
    return {
      success: false,
      reason: 'SERVER',
      error: formatString(UI_STRINGS.inviteVendors.searchTooLong, {
        length: trimmedSearch.length,
        max: VENDOR_DIRECTORY_QUERY_SCHEMA.search.maxLength,
      }),
    };
  }

  const params = new URLSearchParams({ buyerId: 'all', page: String(page), pageSize: String(pageSize) });
  if (publicOnly) params.set('publicOnly', 'true');
  if (trimmedSearch) params.set('search', trimmedSearch);
  if (cleanCategory) params.set('category', cleanCategory);
  if (cleanMajors.length > 0) params.set('majors', joinCappedFilterValues(cleanMajors));
  if (cleanMinors.length > 0) params.set('minors', joinCappedFilterValues(cleanMinors));
  if (Array.isArray(buckets) && buckets.length > 0) {
    const cleanBuckets = buckets
      .map((b) => ({ division: toStoredCategory(b.division), category: toStoredCategory(b.category) }))
      .filter((b) => b.category.length > 0);
    if (cleanBuckets.length > 0) {
      params.set('buckets', JSON.stringify(cleanBuckets));
    }
  }
  if (state.trim()) params.set('state', state.trim());
  if (city.trim()) params.set('city', city.trim());
  const cleanPincode = String(pincode || '').replace(/\s+/g, '');
  if (/^\d{3,6}$/.test(cleanPincode)) params.set('pincode', cleanPincode);
  const cleanPreferredPincode = String(preferredPincode || '').replace(/\s+/g, '');
  if (/^\d{3,6}$/.test(cleanPreferredPincode)) params.set('preferredPincode', cleanPreferredPincode);
  const cleanPreferredLocation = String(preferredLocation || '').trim();
  if (cleanPreferredLocation) params.set('preferredLocation', cleanPreferredLocation);
  if (mode3) params.set('mode3', 'true');
  if (options.subscription || options.subscriptionOnly) params.set('subscription', 'true');
  if (options.buyerUploadedOnly) params.set('buyerUploadedOnly', 'true');
  if (options.accountFilter && options.accountFilter !== 'all') {
    params.set('accountFilter', options.accountFilter);
  }

  let res: Response;
  try {
    res = await fetch(`/api/vendors?${params.toString()}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      ...(activeSignal ? { signal: activeSignal } : {}),
    });
  } catch (err: unknown) {
    const isAbortError =
      activeSignal?.aborted === true ||
      (err instanceof Error && err.name === 'AbortError') ||
      (typeof err === 'object' && err !== null && (err as { name?: string }).name === 'AbortError');
    if (isAbortError) {
      return { success: false, reason: 'ABORTED', error: UI_STRINGS.auth.requestCancelled };
    }
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQVendorCandidate[]; error?: string; errors?: Record<string, string>; pagination?: VendorPageMeta } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (!res.ok || !body.success || !Array.isArray(body.data) || !body.pagination) {
    const fieldErrors =
      body.errors && typeof body.errors === 'object'
        ? Object.values(body.errors).filter(Boolean).join(' ')
        : '';
    const baseError = body.error || UI_STRINGS.rfqDetails.loadFailed;
    const errorMessage = fieldErrors && !baseError.includes(fieldErrors)
      ? `${baseError} ${fieldErrors}`
      : baseError;
    return { success: false, reason: 'SERVER', error: errorMessage };
  }

  // alreadyInvited isn't computed server-side for this endpoint (unlike
  // vendor-candidates) — the caller derives it from the RFQ's own
  // assignedVendors list.
  return {
    success: true,
    candidates: body.data.map((v) => ({ ...v, alreadyInvited: false })),
    pagination: body.pagination,
  };
}

/**
 * A category manager invites specific vendors to an RFQ.
 *
 * Backed by `POST /api/rfqs/:id/invite-vendors`, gated to category_manager/
 * admin. The server sends each newly-invited vendor an in-app notification and
 * an email. `invitedCount` is the number the server reports as invited, and is
 * never inferred on the client.
 */
export async function inviteVendorsToRFQ(rfqId: string, vendorIds: string[]): Promise<RFQInviteVendorsResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(rfqId)}/invite-vendors`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ vendorIds }),
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: {
    success?: boolean;
    data?: RFQItem;
    invitedCount?: number;
    excludedCount?: number;
    excludedVendors?: RFQExcludedVendor[];
    provisionedCount?: number;
    provisioningErrors?: Array<{ id: string; email: string; error?: string }>;
    error?: string;
  } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (!res.ok || !body.success || !body.data) {
    return {
      success: false,
      reason: res.status === 400 ? 'VALIDATION' : 'SERVER',
      error: body.error || UI_STRINGS.rfqDetails.loadFailed,
    };
  }

  if (typeof body.invitedCount !== 'number') {
    return { success: false, reason: 'SERVER', error: UI_STRINGS.dataLoad.inviteCountMissing };
  }
  return {
    success: true,
    rfq: body.data,
    invitedCount: body.invitedCount,
    ...(typeof body.excludedCount === 'number' && body.excludedCount > 0 ? { excludedCount: body.excludedCount } : {}),
    ...(Array.isArray(body.excludedVendors) && body.excludedVendors.length > 0
      ? { excludedVendors: body.excludedVendors }
      : {}),
    ...(typeof body.provisionedCount === 'number' && body.provisionedCount > 0
      ? { provisionedCount: body.provisionedCount }
      : {}),
    ...(Array.isArray(body.provisioningErrors) && body.provisioningErrors.length > 0
      ? { provisioningErrors: body.provisioningErrors }
      : {}),
  };
}

/**
 * Apply an edit to one RFQ.
 *
 * Partial by design: only the fields the caller supplies are sent, and the API
 * writes only those columns. The response is again the authority — it carries the
 * stored record including the new `updatedAt` — so the caller adopts it rather
 * than patching its own copy and hoping the two agree.
 *
 * An RFQ belonging to another organisation reports NOT_FOUND, the same as an id
 * that does not exist.
 */
export async function updateRFQ(
  identifier: string,
  changes: RFQUpdatePayload
): Promise<RFQMutationResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(identifier)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(changes),
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQItem; error?: string; fieldErrors?: Record<string, string> } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (res.status === 404) {
    return { success: false, reason: 'NOT_FOUND', error: body.error || UI_STRINGS.rfqDetails.notFoundMessage };
  }
  if (!res.ok || !body.success || !body.data) {
    return {
      success: false,
      reason: res.status === 400 ? 'VALIDATION' : 'SERVER',
      error: body.error || UI_STRINGS.rfqEdit.saveFailed,
      fieldErrors: body.fieldErrors,
    };
  }

  return { success: true, rfq: body.data };
}

/**
 * Extends the closing deadline of an open RFQ by a whole number of days (strictly one-time).
 *
 * Backed by POST /api/rfqs/:id/extend.
 */
export async function extendRFQ(
  identifier: string,
  days: number
): Promise<RFQExtensionResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(identifier)}/extend`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ days }),
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: RFQItem; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (res.status === 404) {
    return { success: false, reason: 'NOT_FOUND', error: body.error || UI_STRINGS.rfqDetails.notFoundMessage };
  }
  if (!res.ok || !body.success || !body.data) {
    return {
      success: false,
      reason: res.status === 400 ? 'VALIDATION' : 'SERVER',
      error: body.error || UI_STRINGS.rfqDetails.extensionFailedTitle,
    };
  }

  return { success: true, rfq: body.data };
}

/**
 * Delete one RFQ.
 *
 * Returns the number that was removed so the caller can drop that row without
 * having to know whether it addressed the RFQ by number or by row id.
 */
export async function deleteRFQ(identifier: string): Promise<RFQDeleteResult> {
  const token = authClient.getToken();

  let res: Response;
  try {
    res = await fetch(`/api/rfqs/${encodeURIComponent(identifier)}`, {
      method: 'DELETE',
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
  } catch {
    return { success: false, reason: 'NETWORK', error: UI_STRINGS.auth.networkUnreachable };
  }

  let body: { success?: boolean; data?: { rfqNumber?: string }; error?: string } = {};
  try {
    body = await res.json();
  } catch {
    return {
      success: false,
      reason: 'NETWORK',
      error: formatString(UI_STRINGS.rfqExtraction.apiUnavailable, { status: res.status }),
    };
  }

  if (res.status === 401 || res.status === 403) {
    if (res.status === 401) {
      authClient.setSession(null, null);
    }
    return { success: false, reason: 'UNAUTHORIZED', error: body.error || UI_STRINGS.auth.sessionExpired };
  }
  if (res.status === 404) {
    return { success: false, reason: 'NOT_FOUND', error: body.error || UI_STRINGS.rfqDetails.notFoundMessage };
  }
  if (!res.ok || !body.success) {
    return { success: false, reason: 'SERVER', error: body.error || UI_STRINGS.rfqEdit.deleteFailed };
  }

  // Falls back to what the caller asked for: the row still has to be dropped even
  // if the response omitted the echo.
  return { success: true, rfqNumber: body.data?.rfqNumber || identifier };
}

/**
 * Submit a vendor clarification / inquiry on an RFQ.
 */
export async function submitRFQInquiry(
  rfqIdOrNumber: string,
  payload: { message: string; vendorName?: string; vendorEmail?: string | null; rfqNumber?: string }
): Promise<{ success: boolean; data?: any; rfq?: any; error?: string }> {
  const token = authClient.getToken();

  try {
    const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/inquiries`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });

    const body = await res.json();
    if (!res.ok || !body.success) {
      return { success: false, error: body.error || 'Failed to submit inquiry.' };
    }
    return { success: true, data: body.data, rfq: body.rfq };
  } catch (err: unknown) {
    logRfqTransportFailure('RFQ inquiry submission request failed', err);
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error submitting inquiry.') };
  }
}

/**
 * Reply to a vendor inquiry (buyer-side).
 */
export async function replyToRFQInquiry(
  rfqIdOrNumber: string,
  inquiryId: string,
  payload: { reply: string; repliedBy?: string }
): Promise<{ success: boolean; data?: any; rfq?: any; error?: string }> {
  const token = authClient.getToken();

  try {
    const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/inquiries/${encodeURIComponent(inquiryId)}/reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });

    const body = await res.json();
    if (!res.ok || !body.success) {
      return { success: false, error: body.error || 'Failed to submit reply.' };
    }
    return { success: true, data: body.data, rfq: body.rfq };
  } catch (err: unknown) {
    logRfqTransportFailure('RFQ inquiry reply request failed', err);
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error submitting reply.') };
  }
}

/**
 * Publish an information broadcast / announcement on an RFQ (buyer/category manager).
 */
export async function publishRFQBroadcast(
  rfqIdOrNumber: string,
  payload: { title?: string; message: string; attachments?: RFQAttachment[] }
): Promise<{ success: boolean; data?: RFQBroadcast; rfq?: RFQItem; error?: string }> {
  const token = authClient.getToken();

  try {
    const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/broadcasts`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(payload),
    });

    const body = await res.json();
    if (!res.ok || !body.success) {
      return { success: false, error: body.error || 'Failed to publish broadcast announcement.' };
    }
    return { success: true, data: body.data, rfq: body.rfq };
  } catch (err: unknown) {
    logRfqTransportFailure('RFQ broadcast publish request failed', err);
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error publishing broadcast announcement.') };
  }
}

/**
 * Fetch all broadcast announcements for an RFQ.
 */
export async function fetchRFQBroadcasts(
  rfqIdOrNumber: string
): Promise<{ success: boolean; data?: RFQBroadcast[]; error?: string }> {
  const token = authClient.getToken();

  try {
    const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/broadcasts`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });

    const body = await res.json();
    if (!res.ok || !body.success) {
      return { success: false, error: body.error || 'Failed to fetch broadcast announcements.' };
    }
    return { success: true, data: body.data || [] };
  } catch (err: unknown) {
    logRfqTransportFailure('RFQ broadcasts fetch request failed', err);
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error fetching broadcast announcements.') };
  }
}

export interface RequestVendorCategoryUpdatePayload {
  idempotencyKey?: string;
  vendorId?: string;
  vendorEmail?: string;
  vendorName?: string;
  rfqCategory?: string;
  rfqTitle?: string;
  rfqNumber?: string;
}

/**
 * Dispatch an email to a vendor requesting them to update their category details.
 */
export async function requestVendorCategoryUpdateEmail(
  payload: RequestVendorCategoryUpdatePayload
): Promise<{
  success: boolean;
  deliveryStatus?: 'sent' | 'queued';
  status?: 'sent' | 'queued' | 'failed';
  idempotencyKey?: string;
  message?: string;
  error?: string;
}> {
  const token = authClient.getToken();
  let idempotencyKey = payload.idempotencyKey || '';

  try {
    if (!idempotencyKey) idempotencyKey = globalThis.crypto.randomUUID();
    const requestPayload = { ...payload, idempotencyKey };
    const res = await fetch('/api/rfqs/request-vendor-category-update', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify(requestPayload),
    });

    const body = await res.json();
    // Success needs the server's own delivery state: 'sent', or 'queued' for a retry.
    // A reply that omits it is not reported as sent.
    const deliveryStatus = body.deliveryStatus === 'sent' || body.deliveryStatus === 'queued'
      ? body.deliveryStatus
      : undefined;
    if (!res.ok || body.success !== true || !deliveryStatus) {
      return {
        success: false,
        status: 'failed',
        idempotencyKey,
        error: body.error || (res.ok ? UI_STRINGS.dataLoad.categoryUpdateNotConfirmed : 'Failed to dispatch category update email.'),
      };
    }
    return {
      success: true,
      deliveryStatus,
      status: deliveryStatus,
      idempotencyKey,
      message: body.message,
    };
  } catch (err: unknown) {
    logRfqTransportFailure('Vendor category update request failed', err);
    return {
      success: false,
      status: 'failed',
      ...(idempotencyKey ? { idempotencyKey } : {}),
      error: getRfqTransportErrorMessage(err, 'Network error requesting category update.'),
    };
  }
}

export interface VendorCreditInfo {
  vendorId: string;
  freeCreditsAllocated: number;
  freeCreditsUsed: number;
  freeCreditsRemaining: number;
  isSubscribed: boolean;
  subscriptionPlan: string;
  unlockedRfqIds: string[];
}

/**
 * Fetch authoritative server-side RFQ download credit balance for the authenticated vendor.
 */
export async function fetchVendorRfqCredits(vendorId?: string): Promise<{
  success: boolean;
  data?: VendorCreditInfo;
  error?: string;
}> {
  const token = authClient.getToken();
  try {
    const url = vendorId && vendorId !== 'me' ? `/api/vendors/${encodeURIComponent(vendorId)}/rfq-credits` : '/api/vendors/rfq-credits';
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    const body = await res.json();
    if (!res.ok || !body.success) {
      return { success: false, error: body.error || 'Failed to fetch vendor RFQ credits.' };
    }
    return { success: true, data: body.data };
  } catch (err: unknown) {
    if (!isAbortOrPageUnloadError(err)) {
      logRfqTransportFailure('Vendor RFQ credit request failed', err);
    }
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error fetching RFQ credits.') };
  }
}

/**
 * Atomically download & unlock an RFQ, consuming 1 credit if using free allowance.
 */
export async function downloadAndUnlockRFQ(rfqIdOrNumber: string): Promise<{
  success: boolean;
  data?: unknown;
  unlocked?: boolean;
  alreadyUnlocked?: boolean;
  freeCreditsRemaining?: number;
  exhausted?: boolean;
  error?: string;
}> {
  const token = authClient.getToken();
  try {
    const res = await fetch(`/api/rfqs/${encodeURIComponent(rfqIdOrNumber)}/download`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
    });
    const body = await res.json();
    if (!res.ok || !body.success) {
      return {
        success: false,
        error: body.error || 'Failed to download RFQ.',
        exhausted: body.exhausted || false,
        freeCreditsRemaining: body.freeCreditsRemaining,
      };
    }
    return {
      success: true,
      data: body.data,
      unlocked: body.unlocked,
      alreadyUnlocked: body.alreadyUnlocked,
      freeCreditsRemaining: body.freeCreditsRemaining,
    };
  } catch (err: unknown) {
    logRfqTransportFailure('RFQ unlock request failed', err);
    return { success: false, error: getRfqTransportErrorMessage(err, 'Network error downloading RFQ.') };
  }
}

const BUYER_SUMMARY_CLIENT_CACHE_TTL_MS = 30_000;

interface CachedClientEntry<T> {
  fetchedAt: number;
  settledWrites: number;
  data: T;
}

const buyerVendorSummaryCache = new Map<string, CachedClientEntry<BuyerDashboardVendorSummaryResponse>>();
const inFlightBuyerVendorSummary = new Map<string, Promise<BuyerDashboardVendorSummaryResponse | null>>();
const buyerRfqSummaryCache = new Map<string, CachedClientEntry<RFQPortfolioSummary>>();
const inFlightBuyerRfqSummary = new Map<string, Promise<RFQPortfolioSummary | null>>();

export function clearBuyerVendorSummaryCache(): void {
  buyerVendorSummaryCache.clear();
  inFlightBuyerVendorSummary.clear();
}

export function clearBuyerRfqSummaryCache(): void {
  buyerRfqSummaryCache.clear();
  inFlightBuyerRfqSummary.clear();
}

function getSessionCacheIdentity(): string {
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

function buildSummaryCacheKey(token: string | null, params: URLSearchParams): string {
  const tokenPrefix = token ? token.slice(-16) : 'anon';
  const sessionKey = getSessionCacheIdentity();
  return `${sessionKey}|${tokenPrefix}|${params.toString()}`;
}

export interface FetchBuyerDashboardVendorSummaryOptions {
  dateRange?: BuyerDashboardDateRange;
  category?: string;
  status?: string;
  search?: string;
  sourcingMode?: string;
  startDate?: string;
  endDate?: string;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

function buildVendorSummaryParams(options: FetchBuyerDashboardVendorSummaryOptions = {}): URLSearchParams {
  const params = new URLSearchParams();
  if (options.dateRange) {
    params.set('dateRange', options.dateRange);
  }
  if (options.category) {
    params.set('category', options.category);
  }
  if (options.status) {
    params.set('status', options.status);
  }
  if (options.search) {
    params.set('search', options.search);
  }
  if (options.sourcingMode) {
    params.set('sourcingMode', options.sourcingMode);
  }
  if (options.startDate) {
    params.set('startDate', options.startDate);
  }
  if (options.endDate) {
    params.set('endDate', options.endDate);
  }
  return params;
}

/**
 * Synchronously reads a fresh cached vendor summary for the given scope/filters
 * so navigation or repeat filter toggles skip redundant loading skeletons.
 */
export function getCachedBuyerDashboardVendorSummary(
  options: FetchBuyerDashboardVendorSummaryOptions = {}
): BuyerDashboardVendorSummaryResponse | null {
  const token = authClient.getToken();
  const params = buildVendorSummaryParams(options);
  const cacheKey = buildSummaryCacheKey(token, params);
  const currentWrites = getSettledApiWrites();
  const cached = buyerVendorSummaryCache.get(cacheKey);
  if (
    cached &&
    cached.settledWrites === currentWrites &&
    Date.now() - cached.fetchedAt < BUYER_SUMMARY_CLIENT_CACHE_TTL_MS
  ) {
    return cached.data;
  }
  return null;
}

/**
 * Fetches live database-backed vendor counts, RFQ invitation totals, and category distribution
 * for the Buyer Dashboard Suppliers tab and Vendor Directory with 30s mutation-aware caching.
 */
export async function fetchBuyerDashboardVendorSummary(
  options: FetchBuyerDashboardVendorSummaryOptions = {}
): Promise<BuyerDashboardVendorSummaryResponse | null> {
  const token = authClient.getToken();
  const params = buildVendorSummaryParams(options);

  const cacheKey = buildSummaryCacheKey(token, params);
  const currentWrites = getSettledApiWrites();
  if (!options.bypassCache) {
    const cached = buyerVendorSummaryCache.get(cacheKey);
    if (
      cached &&
      cached.settledWrites === currentWrites &&
      Date.now() - cached.fetchedAt < BUYER_SUMMARY_CLIENT_CACHE_TTL_MS
    ) {
      return cached.data;
    }
    const existing = inFlightBuyerVendorSummary.get(cacheKey);
    if (existing && !options.signal) {
      return existing;
    }
  }

  const qs = params.toString();
  const url = qs ? `/api/vendors/buyer-dashboard-summary?${qs}` : '/api/vendors/buyer-dashboard-summary';
  let requestPromise: Promise<BuyerDashboardVendorSummaryResponse | null> | null = null;
  requestPromise = (async (): Promise<BuyerDashboardVendorSummaryResponse | null> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        cache: 'no-store',
        signal: options.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
      });
      if (!res.ok) return null;
      const body = (await res.json()) as Partial<BuyerDashboardVendorSummaryResponse>;
      const yourVendorsCount = Number(body.yourVendorsCount) || 0;
      const normalized: BuyerDashboardVendorSummaryResponse = {
        yourVendorsCount,
        ...(body.yourVendorsActiveCount !== undefined
          ? { yourVendorsActiveCount: Number(body.yourVendorsActiveCount) || 0 }
          : {}),
        ...(body.yourVendorsInactiveCount !== undefined
          ? { yourVendorsInactiveCount: Number(body.yourVendorsInactiveCount) || 0 }
          : {}),
        procucevNetworkVendorsCount: Number(body.procucevNetworkVendorsCount) || 0,
        networkCategoryCounts: body.networkCategoryCounts && typeof body.networkCategoryCounts === 'object'
          ? body.networkCategoryCounts
          : {},
        snapshotCutoffDate: body.snapshotCutoffDate ?? null,
        ...(body.suppliersRfqMetrics ? { suppliersRfqMetrics: body.suppliersRfqMetrics } : {}),
      };
      buyerVendorSummaryCache.set(cacheKey, {
        fetchedAt: Date.now(),
        settledWrites: getSettledApiWrites(),
        data: normalized,
      });
      return normalized;
    } catch (err: unknown) {
      if (!isAbortOrPageUnloadError(err)) {
        logRfqTransportFailure('Buyer dashboard vendor summary fetch failed', err);
      }
      return null;
    } finally {
      if (inFlightBuyerVendorSummary.get(cacheKey) === requestPromise) {
        inFlightBuyerVendorSummary.delete(cacheKey);
      }
    }
  })();

  if (!options.bypassCache && !options.signal) {
    inFlightBuyerVendorSummary.set(cacheKey, requestPromise);
  }
  return requestPromise;
}

export interface FetchBuyerRfqSummaryOptions {
  dateRange?: BuyerDashboardDateRange | 'all';
  category?: string;
  sourcingMode?: string;
  startDate?: string;
  endDate?: string;
  signal?: AbortSignal;
  bypassCache?: boolean;
}

/**
 * Fetches authoritative RFQ portfolio summary counts from /api/rfqs/summary (Single Source of Truth)
 * with 30s mutation-aware caching and in-flight deduplication.
 */
export async function fetchBuyerRfqSummary(
  options: FetchBuyerRfqSummaryOptions = {}
): Promise<RFQPortfolioSummary | null> {
  const token = authClient.getToken();
  if (!token) return null;

  const params = new URLSearchParams();
  if (options.dateRange) params.set('dateRange', options.dateRange);
  if (options.category) params.set('category', options.category);
  if (options.sourcingMode) params.set('sourcingMode', options.sourcingMode);
  if (options.startDate) params.set('startDate', options.startDate);
  if (options.endDate) params.set('endDate', options.endDate);

  const cacheKey = buildSummaryCacheKey(token, params);
  const currentWrites = getSettledApiWrites();
  if (!options.bypassCache) {
    const cached = buyerRfqSummaryCache.get(cacheKey);
    if (
      cached &&
      cached.settledWrites === currentWrites &&
      Date.now() - cached.fetchedAt < BUYER_SUMMARY_CLIENT_CACHE_TTL_MS
    ) {
      return cached.data;
    }
    const existing = inFlightBuyerRfqSummary.get(cacheKey);
    if (existing && !options.signal) {
      return existing;
    }
  }

  const qs = params.toString();
  const url = qs ? `/api/rfqs/summary?${qs}` : '/api/rfqs/summary';
  let requestPromise: Promise<RFQPortfolioSummary | null> | null = null;
  requestPromise = (async (): Promise<RFQPortfolioSummary | null> => {
    try {
      const res = await fetch(url, {
        method: 'GET',
        cache: 'no-store',
        signal: options.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) return null;
      const json = (await res.json()) as { success?: boolean; data?: RFQPortfolioSummary };
      if (!json || !json.data || typeof json.data !== 'object') {
        return null;
      }
      buyerRfqSummaryCache.set(cacheKey, {
        fetchedAt: Date.now(),
        settledWrites: getSettledApiWrites(),
        data: json.data,
      });
      return json.data;
    } catch (err: unknown) {
      if (!isAbortOrPageUnloadError(err)) {
        logRfqTransportFailure('RFQ portfolio summary fetch failed', err);
      }
      return null;
    } finally {
      if (inFlightBuyerRfqSummary.get(cacheKey) === requestPromise) {
        inFlightBuyerRfqSummary.delete(cacheKey);
      }
    }
  })();

  if (!options.bypassCache && !options.signal) {
    inFlightBuyerRfqSummary.set(cacheKey, requestPromise);
  }
  return requestPromise;
}
