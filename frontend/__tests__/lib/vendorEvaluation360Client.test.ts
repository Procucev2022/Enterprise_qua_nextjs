import {
  analyzeEvaluationDocuments,
  exportBatchDocumentCsv,
  exportVendorEvaluation360Csv,
  fetchEvaluationDocumentBlob,
  fetchVendorEvaluation360Requests,
  submitCriterionRemarkReview,
  submitEvidenceOverride,
} from '@/lib/vendorEvaluation360Client';
import { authClient } from '@/lib/authClient';
import { exportReportToCsv } from '@/lib/reportsClient';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';
import type { VendorEvaluation360Document, VendorEvaluation360Record } from '@/lib/types';

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getToken: jest.fn(() => 'test-token-123'),
  },
}));

jest.mock('@/lib/reportsClient', () => ({
  exportReportToCsv: jest.fn(),
}));

const SAMPLE_RECORD: VendorEvaluation360Record = {
  id: 'eval360_v1',
  vendorId: 'v1',
  vendorCode: 'VC-101',
  vendorName: 'Apex Engineering',
  contactPerson: 'Rajesh',
  vendorEmail: 'sales@apex.test',
  vendorPhone: '+919876543210',
  majorCategory: 'Mechanical',
  minorCategories: ['Valves'],
  gstin: '27AABCU9603R1ZM',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  location: 'Pune, Maharashtra',
  rating: 4.5,
  vendorSource: 'buyer_uploaded',
  vendorStatus: 'PENDING EVALUATION',
  buyerId: 'b1',
  buyerName: 'Anita',
  buyerCompanyName: 'Tata Corp',
  buyerEmail: 'anita@tata.test',
  buyerPhone: '+919811112222',
  evaluationNotes: 'Urgent',
  hasEvaluation: true,
  evaluationStatus: 'COMPLETED',
  evaluationGradeStatus: 'PREFERRED ENTERPRISE SUPPLIER',
  overallScore: 88,
  evaluation: null,
  documents: [
    {
      id: 'd1',
      documentName: 'ISO Cert',
      fileName: 'iso.pdf',
      source: 'buyer_upload',
      fileUrl: 'https://cdn.test/iso.pdf',
    },
  ],
  documentsCount: 1,
  requestedAt: '2026-11-28T10:00:00.000Z',
  evaluatedAt: '2026-11-29T12:00:00.000Z',
  vendorCreatedAt: '2026-11-20T08:00:00.000Z',
  latestActivityAt: '2026-11-29T12:00:00.000Z',
};

describe('vendorEvaluation360Client', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (authClient.getToken as jest.Mock).mockReturnValue('test-token-123');
    global.fetch = jest.fn();
  });

  it('fetches 360 vendor evaluation requests with query filters and authorization header', async () => {
    (global.fetch as jest.Mock).mockResolvedValue({
      ok: true,
      json: async () => ({
        success: true,
        data: [SAMPLE_RECORD],
        summary: { total: 1, completed: 1, pending: 0, withDocuments: 1, avgScore: 88 },
      }),
    });

    const res = await fetchVendorEvaluation360Requests({
      search: 'Apex',
      status: 'completed',
      startDate: '2026-11-01',
      endDate: '2026-11-30',
      limit: 50,
    });

    expect(global.fetch).toHaveBeenCalledWith(
      '/api/evaluations/requests?search=Apex&status=completed&startDate=2026-11-01&endDate=2026-11-30&limit=50',
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: 'Bearer test-token-123' }),
      })
    );
    expect(res.records).toHaveLength(1);
    expect(res.summary?.avgScore).toBe(88);
    expect(res.error).toBeUndefined();
  });

  it('handles HTTP error responses, malformed responses, and network failures gracefully', async () => {
    (authClient.getToken as jest.Mock).mockReturnValue(null);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => ({ error: 'Server failure' }),
    });

    const httpErr = await fetchVendorEvaluation360Requests();
    expect(httpErr.records).toEqual([]);
    expect(httpErr.error).toBe('Server failure');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => {
        throw new Error('non-json');
      },
    });
    const fallbackHttpErr = await fetchVendorEvaluation360Requests();
    expect(fallbackHttpErr.error).toBe(
      formatString(UI_STRINGS.dataLoad.failedWithStatus, {
        resource: UI_STRINGS.dataLoad.resources.vendorEvaluation360,
        status: 503,
      })
    );

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: false }),
    });
    const unexpectedErr = await fetchVendorEvaluation360Requests();
    expect(unexpectedErr.error).toBe(
      formatString(UI_STRINGS.dataLoad.unexpectedResponse, {
        resource: UI_STRINGS.dataLoad.resources.vendorEvaluation360,
      })
    );

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network down'));
    const netErr = await fetchVendorEvaluation360Requests();
    expect(netErr.error).toBe(
      formatString(UI_STRINGS.dataLoad.networkFailed, {
        resource: UI_STRINGS.dataLoad.resources.vendorEvaluation360,
      })
    );
  });

  it('exports evaluation records and batch documents to CSV', () => {
    exportVendorEvaluation360Csv([]);
    expect(exportReportToCsv).not.toHaveBeenCalled();

    exportVendorEvaluation360Csv([
      SAMPLE_RECORD,
      {
        ...SAMPLE_RECORD,
        id: 'eval360_v2',
        vendorId: null,
        vendorCode: null,
        contactPerson: null,
        vendorEmail: null,
        vendorPhone: null,
        majorCategory: null,
        gstin: null,
        location: null,
        city: 'Delhi',
        state: 'DL',
        buyerId: null,
        buyerName: null,
        buyerCompanyName: null,
        buyerEmail: null,
        evaluationGradeStatus: null,
        overallScore: null,
        requestedAt: null,
        evaluatedAt: null,
      },
    ]);
    expect(exportReportToCsv).toHaveBeenCalledTimes(1);

    const emptyBatch: VendorEvaluation360Document = {
      id: 'b0',
      documentName: 'Empty',
      fileName: 'empty.csv',
      source: 'vendor_upload_history',
      records: [],
    };
    exportBatchDocumentCsv(emptyBatch);
    expect(exportReportToCsv).toHaveBeenCalledTimes(1);

    const validBatch: VendorEvaluation360Document = {
      id: 'b1',
      documentName: 'Batch',
      fileName: 'q4_vendors.xlsx',
      source: 'vendor_upload_history',
      records: [{ name: 'Apex Engineering', email: 'sales@apex.test' }],
    };
    exportBatchDocumentCsv(validBatch);
    expect(exportReportToCsv).toHaveBeenCalledWith(validBatch.records, 'q4_vendors');
  });

  it('analyzes evaluation documents with multipart FormData and handles errors', async () => {
    const file = new File(['ISO 9001:2015'], 'iso.pdf', { type: 'application/pdf' });
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { run_id: 'run_1', verified_overall_score: 50 } }),
    });

    const ok = await analyzeEvaluationDocuments({
      files: [file],
      vendorId: 'v1',
      targetContractValueInr: 1000000,
      targetBoqSummary: 'SS316 Valves',
      selfScores: { 'M1-Q1': 5 },
      rubricVersion: 'v1.0',
    });
    expect(ok.success).toBe(true);
    expect(ok.data?.run_id).toBe('run_1');

    (authClient.getToken as jest.Mock).mockReturnValueOnce(null);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 400,
      json: async () => ({ error: 'Bad file' }),
    });
    const bad = await analyzeEvaluationDocuments({ files: [file] });
    expect(bad.success).toBe(false);
    expect(bad.error).toBe('Bad file');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => { throw new Error('non-json'); },
    });
    const fallback = await analyzeEvaluationDocuments({ files: [file] });
    expect(fallback.success).toBe(false);
    expect(fallback.error).toContain('HTTP 500');

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Offline'));
    const netErr = await analyzeEvaluationDocuments({ files: [file] });
    expect(netErr.success).toBe(false);
    expect(netErr.error).toBe('Offline');

    (global.fetch as jest.Mock).mockRejectedValueOnce('raw-err');
    const netUnknown = await analyzeEvaluationDocuments({ files: [file] });
    expect(netUnknown.error).toContain('smaller batches of 3–5 PDFs');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 413,
      json: async () => { throw new Error('non-json'); },
    });
    const tooLarge = await analyzeEvaluationDocuments({ files: [file] });
    expect(tooLarge.success).toBe(false);
    expect(tooLarge.error).toContain('HTTP 413');
    expect(tooLarge.error).toContain('3–5 PDFs');

    const abortErr = new Error('The operation was aborted.');
    abortErr.name = 'AbortError';
    (global.fetch as jest.Mock).mockRejectedValueOnce(abortErr);
    const timedOut = await analyzeEvaluationDocuments({ files: [file] });
    expect(timedOut.success).toBe(false);
    expect(timedOut.error).toContain('timed out after 1 minute');
    expect(timedOut.error).toContain('fewer pages');

    // Default AbortController timeout is 60s (1 minute)
    jest.useFakeTimers();
    let receivedSignal: AbortSignal | undefined;
    (global.fetch as jest.Mock).mockImplementationOnce((_url, init: { signal?: AbortSignal }) => {
      receivedSignal = init?.signal;
      return new Promise((_, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const err = new Error('The operation was aborted.');
          err.name = 'AbortError';
          reject(err);
        });
      });
    });
    const pending60s = analyzeEvaluationDocuments({ files: [file] });
    await jest.advanceTimersByTimeAsync(59_999);
    expect(receivedSignal?.aborted).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(receivedSignal?.aborted).toBe(true);
    const res60s = await pending60s;
    jest.useRealTimers();
    expect(res60s.success).toBe(false);
    expect(res60s.error).toContain('1 minute');

    (global.fetch as jest.Mock).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const corsNet = await analyzeEvaluationDocuments({ files: [file] });
    expect(corsNet.success).toBe(false);
    expect(corsNet.error).toContain('network/CORS');
    expect(corsNet.error).toContain('3–5 PDFs');
  });

  it('submits evidence overrides and handles HTTP/network errors', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { run_id: 'run_1', verified_overall_score: 62.5 } }),
    });
    const ok = await submitEvidenceOverride({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      overriddenScore: 5,
      overrideReason: 'Verified addendum',
    });
    expect(ok.success).toBe(true);

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Forbidden' }),
    });
    expect((await submitEvidenceOverride({ evaluationId: 'e', refId: 'M1-Q1', overriddenScore: 5, overrideReason: 'reason' })).error).toBe('Forbidden');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 502,
      json: async () => { throw new Error('bad'); },
    });
    expect((await submitEvidenceOverride({ evaluationId: 'e', refId: 'M1-Q1', overriddenScore: 5, overrideReason: 'reason' })).error).toContain('HTTP 502');

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Timeout'));
    expect((await submitEvidenceOverride({ evaluationId: 'e', refId: 'M1-Q1', overriddenScore: 5, overrideReason: 'reason' })).error).toBe('Timeout');

    (global.fetch as jest.Mock).mockRejectedValueOnce('other');
    expect((await submitEvidenceOverride({ evaluationId: 'e', refId: 'M1-Q1', overriddenScore: 5, overrideReason: 'reason' })).error).toContain('Network error');
  });

  it('fetches evaluation document blobs for inline view and download and handles errors', async () => {
    const mockBlob = new Blob(['%PDF-1.4'], { type: 'application/pdf' });
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      headers: {
        get: (name: string) => {
          if (name.toLowerCase() === 'content-type') return 'application/pdf';
          if (name.toLowerCase() === 'content-disposition') return 'attachment; filename="iso_cert.pdf"';
          return null;
        },
      },
      blob: async () => mockBlob,
    });
    const ok = await fetchEvaluationDocumentBlob('eval_1', 'doc_1', true);
    expect('blob' in ok && ok.filename).toBe('iso_cert.pdf');

    (authClient.getToken as jest.Mock).mockReturnValueOnce(null);
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      headers: { get: () => null },
      blob: async () => mockBlob,
    });
    const noHeaders = await fetchEvaluationDocumentBlob('', 'doc_2', false);
    expect('blob' in noHeaders && noHeaders.filename).toBe('doc_2');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Not found' }),
    });
    expect(await fetchEvaluationDocumentBlob('eval_1', 'missing', false)).toEqual({ error: 'Not found' });

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => { throw new Error('non-json'); },
    });
    expect(await fetchEvaluationDocumentBlob('eval_1', 'err', false)).toEqual({ error: 'Failed to load file (HTTP 500).' });

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Conn reset'));
    expect(await fetchEvaluationDocumentBlob('eval_1', 'net', false)).toEqual({ error: 'Conn reset' });

    (global.fetch as jest.Mock).mockRejectedValueOnce('unknown');
    expect(await fetchEvaluationDocumentBlob('eval_1', 'unk', false)).toEqual({ error: 'Network error loading evaluation file.' });
  });

  it('submits criterion remark reviews and handles HTTP/network errors', async () => {
    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { evaluation_id: 'eval_1', ref_id: 'M1-Q1', overallScore: 6.25 } }),
    });
    const ok = await submitCriterionRemarkReview({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      action: 'APPROVE',
      newRawScore: 5,
      reviewerNote: 'Verified addendum',
    });
    expect(ok.success).toBe(true);
    expect(ok.data?.overallScore).toBe(6.25);

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Forbidden' }),
    });
    const denied = await submitCriterionRemarkReview({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      action: 'REJECT',
      reviewerNote: 'No proof',
    });
    expect(denied.success).toBe(false);
    expect(denied.error).toBe('Forbidden');

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => { throw new Error('bad json'); },
    });
    const fallback = await submitCriterionRemarkReview({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      action: 'APPROVE',
    });
    expect(fallback.success).toBe(false);
    expect(fallback.error).toContain('HTTP 500');

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('Network down'));
    const netErr = await submitCriterionRemarkReview({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      action: 'APPROVE',
    });
    expect(netErr.error).toBe('Network down');

    (global.fetch as jest.Mock).mockRejectedValueOnce('raw');
    const unkErr = await submitCriterionRemarkReview({
      evaluationId: 'eval_1',
      refId: 'M1-Q1',
      action: 'APPROVE',
    });
    expect(unkErr.error).toContain('Network error saving criterion review');
  });

  it('fetches pending evaluation review count and dispatches review-updated event', async () => {
    const {
      fetchPendingEvaluationReviewCount,
      notifyEvaluationReviewUpdated,
      resetPendingEvaluationReviewCountCache,
    } = require('@/lib/vendorEvaluation360Client');
    const { EVALUATION_REVIEW_UPDATED_EVENT } = require('@/lib/evaluationRubric');
    resetPendingEvaluationReviewCountCache();

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { pendingReviewCount: 4 } }),
    });
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBe(4);
    // Coalesces repeated calls within TTL window without hitting fetch again
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBe(4);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    resetPendingEvaluationReviewCountCache();
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 403 });
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBeNull();

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: false }),
    });
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBeNull();

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => { throw new Error('bad'); },
    });
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBeNull();

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { pendingReviewCount: -1 } }),
    });
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBeNull();

    (global.fetch as jest.Mock).mockRejectedValueOnce(new Error('offline'));
    await expect(fetchPendingEvaluationReviewCount()).resolves.toBeNull();

    const handler = jest.fn();
    window.addEventListener(EVALUATION_REVIEW_UPDATED_EVENT, handler);
    notifyEvaluationReviewUpdated();
    expect(handler).toHaveBeenCalledTimes(1);
    window.removeEventListener(EVALUATION_REVIEW_UPDATED_EVENT, handler);
  });

  it('deduplicates concurrent fetchPendingEvaluationReviewCount and fetchVendorEvaluation360Requests calls', async () => {
    const {
      fetchPendingEvaluationReviewCount,
      fetchVendorEvaluation360Requests,
      resetPendingEvaluationReviewCountCache,
    } = require('@/lib/vendorEvaluation360Client');
    resetPendingEvaluationReviewCountCache();
    (global.fetch as jest.Mock).mockClear();

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: { pendingReviewCount: 7 } }),
    });
    const [c1, c2] = await Promise.all([
      fetchPendingEvaluationReviewCount(),
      fetchPendingEvaluationReviewCount(),
    ]);
    expect([c1, c2]).toEqual([7, 7]);
    expect(global.fetch).toHaveBeenCalledTimes(1);

    (global.fetch as jest.Mock).mockResolvedValueOnce({
      ok: true,
      json: async () => ({ success: true, data: [], summary: { total: 0, completed: 0, pending: 0, withDocuments: 0, avgScore: null } }),
    });
    const [r1, r2] = await Promise.all([
      fetchVendorEvaluation360Requests(),
      fetchVendorEvaluation360Requests(),
    ]);
    expect(r1.records).toEqual([]);
    expect(r2.records).toEqual([]);
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('markEvaluationsAsSeen persists max submission timestamp (ignoring updatedAt) and dispatches cleared event only on success', async () => {
    const { markEvaluationsAsSeen } = require('@/lib/vendorEvaluation360Client');
    const { authClient } = require('@/lib/authClient');
    const { USER_PREFERENCE_KEYS } = require('@/lib/constants');
    const { EVALUATION_REVIEW_UPDATED_EVENT } = require('@/lib/evaluationRubric');

    const tokenSpy = jest.spyOn(authClient, 'getToken').mockReturnValue('test-token-eval-seen');
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: true, json: async () => ({ success: true }) });
    const receivedDetails: unknown[] = [];
    const handler = (e: Event) => receivedDetails.push((e as CustomEvent).detail);
    window.addEventListener(EVALUATION_REVIEW_UPDATED_EVENT, handler);

    const records = [
      {
        id: 'r-pending',
        hasEvaluation: false,
        evaluatedAt: '2027-01-05T00:00:00.000Z',
        evaluation: null,
      },
      {
        id: 'r-iso',
        hasEvaluation: true,
        evaluatedAt: '2026-12-30T10:00:00.000Z',
        evaluation: {
          id: 'ev-iso',
          submissionDate: '2026-12-31T14:50:00.000Z',
          updatedAt: '2027-02-01T00:00:00.000Z',
        },
      },
      {
        id: 'r-epoch',
        hasEvaluation: true,
        evaluatedAt: '2026-12-20',
        evaluation: {
          id: 'eval-1798800000000',
          submissionDate: '2026-12-20',
        },
      },
      {
        id: 'r-created',
        hasEvaluation: true,
        evaluatedAt: '2026-12-25',
        evaluation: {
          id: 'ev-created',
          submissionDate: '2026-12-25',
          createdAt: '2026-12-25T09:00:00.000Z',
        },
      },
      {
        id: 'r-date',
        hasEvaluation: true,
        evaluatedAt: '2026-12-10',
        evaluation: {
          id: 'ev-date-only',
          submissionDate: '2026-12-10',
        },
      },
    ];

    await expect(markEvaluationsAsSeen(records)).resolves.toBe(true);
    expect(global.fetch).toHaveBeenCalledWith(
      `/api/user-preferences/${encodeURIComponent(USER_PREFERENCE_KEYS.EVAL_REVIEW_LAST_SEEN_AT)}`,
      expect.objectContaining({
        method: 'PUT',
        body: JSON.stringify({
          value: {
            lastSeenAt: new Date(1798800000000).toISOString(),
            seenIds: ['ev-iso', 'eval-1798800000000', 'ev-created', 'ev-date-only'],
          },
        }),
      })
    );
    expect(receivedDetails).toEqual([{ pendingReviewCount: 0 }]);

    // Empty records fall back to current ISO timestamp; failed save does NOT emit cleared event
    (global.fetch as jest.Mock).mockResolvedValueOnce({ ok: false, status: 503 });
    await expect(markEvaluationsAsSeen([])).resolves.toBe(false);
    expect(receivedDetails).toHaveLength(1);

    // Empty page when summary reports completed evaluations exist MUST NOT advance lastSeenAt to Date.now()
    const beforeEmptyPage = (global.fetch as jest.Mock).mock.calls.length;
    await expect(markEvaluationsAsSeen([], { total: 5, completed: 5, pending: 0, withDocuments: 0, avgScore: 80 })).resolves.toBe(false);
    expect((global.fetch as jest.Mock).mock.calls.length).toBe(beforeEmptyPage);

    window.removeEventListener(EVALUATION_REVIEW_UPDATED_EVENT, handler);
    tokenSpy.mockRestore();
  });
});
