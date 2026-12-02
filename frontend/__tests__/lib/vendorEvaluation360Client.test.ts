import {
  exportBatchDocumentCsv,
  exportVendorEvaluation360Csv,
  fetchVendorEvaluation360Requests,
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
});
