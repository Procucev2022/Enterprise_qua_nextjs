import React from 'react';
import { render, screen, fireEvent, waitFor, within, act } from '@testing-library/react';
import VendorEvaluation360Dashboard from '@/app/category-manager/components/VendorEvaluation360Dashboard';
import { UI_STRINGS } from '@/lib/uiStrings';
import * as client from '@/lib/vendorEvaluation360Client';
import * as userPreferencesClient from '@/lib/userPreferencesClient';
import type { VendorEvaluation360Record } from '@/lib/types';

jest.mock('@/lib/vendorEvaluation360Client', () => {
  const actual = jest.requireActual('@/lib/vendorEvaluation360Client');
  return {
    ...actual,
    fetchVendorEvaluation360Requests: jest.fn(),
    exportVendorEvaluation360Csv: jest.fn(),
    exportBatchDocumentCsv: jest.fn(),
  };
});

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

const RECORD_COMPLETED: VendorEvaluation360Record = {
  id: 'eval360_v1',
  vendorId: 'v1',
  vendorCode: 'VND-001',
  vendorName: 'Apex Valves Pvt Ltd',
  contactPerson: 'Rajesh Sharma',
  vendorEmail: 'sales@apex.test',
  vendorPhone: '+919876543210',
  majorCategory: 'Mechanical',
  minorCategories: ['Valves'],
  gstin: '27AABCU9603R1ZM',
  city: 'Pune',
  state: 'Maharashtra',
  pincode: '411001',
  location: 'Pune, Maharashtra',
  rating: 4.6,
  vendorSource: 'buyer_uploaded',
  vendorStatus: 'PREFERRED ENTERPRISE SUPPLIER',
  buyerId: 'buyer-1',
  buyerName: 'Anita Desai',
  buyerCompanyName: 'Tata Procurement Corp',
  buyerEmail: 'anita@tata.test',
  buyerPhone: '+919811112222',
  evaluationNotes: 'Priority Q4 supplier qualification',
  hasEvaluation: true,
  evaluationStatus: 'COMPLETED',
  evaluationGradeStatus: 'PREFERRED ENTERPRISE SUPPLIER',
  overallScore: 88,
  evaluation: {
    id: 'eval-1',
    vendorId: 'v1',
    vendorName: 'Apex Valves Pvt Ltd',
    contactPerson: 'Rajesh Sharma',
    email: 'sales@apex.test',
    phone: '+919876543210',
    category: 'Mechanical',
    submissionDate: '2026-11-29T12:00:00.000Z',
    status: 'PREFERRED ENTERPRISE SUPPLIER',
    overallScore: 88,
    systemAction: 'Auto-Approved',
    capaNotes: 'Minor calibration renewal due Q1',
    moduleScores: {
      commercial: { score: 88, maxScore: 100, weightedScore: 22, weight: 25, remarks: 'Competitive' },
      technical: { score: 93, maxScore: 100, weightedScore: 14, weight: 15, remarks: 'Strong R&D' },
      quality: { score: 90, maxScore: 100, weightedScore: 18, weight: 20, remarks: 'ISO 9001' },
      delivery: { score: 85, maxScore: 100, weightedScore: 17, weight: 20, remarks: 'On-time' },
      financial: { score: 90, maxScore: 100, weightedScore: 9, weight: 10, remarks: 'Healthy' },
      governance: { score: 80, maxScore: 100, weightedScore: 8, weight: 10, remarks: 'Compliant' },
    },
    documents: [],
  },
  documents: [
    {
      id: 'doc-pdf-1',
      documentName: 'ISO 9001 Certificate',
      fileName: 'iso-9001.pdf',
      fileSize: 204800,
      mimeType: 'application/pdf',
      category: 'Quality',
      fileUrl: 'https://cdn.test/iso-9001.pdf',
      uploadedBy: 'Anita Desai',
      uploadedAt: '2026-11-28T09:30:00.000Z',
      source: 'buyer_upload',
    },
    {
      id: 'doc-img-1',
      documentName: 'Factory Photo',
      fileName: 'factory.png',
      fileSize: 1500000,
      mimeType: 'image/png',
      category: 'Profile',
      fileUrl: 'https://cdn.test/factory.png',
      uploadedBy: 'Anita Desai',
      uploadedAt: '2026-11-28T09:35:00.000Z',
      source: 'seller_dossier',
    },
    {
      id: 'doc-batch-1',
      documentName: 'Q4 Vendor Master Upload',
      fileName: 'q4-vendors.xlsx',
      mimeType: 'text/csv',
      source: 'vendor_upload_history',
      records: [{ name: 'Apex Valves Pvt Ltd', email: 'sales@apex.test' }],
      uploadedAt: '2026-11-20T08:00:00.000Z',
    },
    {
      id: 'doc-meta-1',
      documentName: 'Audit Checklist',
      fileName: 'checklist.docx',
      source: 'evaluation',
    },
  ],
  documentsCount: 4,
  requestedAt: '2026-11-28T10:00:00.000Z',
  evaluatedAt: '2026-11-29T12:00:00.000Z',
  vendorCreatedAt: '2026-11-20T08:00:00.000Z',
  latestActivityAt: '2026-11-29T12:00:00.000Z',
};

const RECORD_PENDING: VendorEvaluation360Record = {
  id: 'eval360_v2',
  vendorId: 'v2',
  vendorCode: null,
  vendorName: 'Beta Polymers Ltd',
  contactPerson: null,
  vendorEmail: 'contact@beta.test',
  vendorPhone: '+919900112233',
  majorCategory: 'Chemicals',
  minorCategories: [],
  gstin: null,
  city: null,
  state: null,
  pincode: null,
  location: null,
  rating: null,
  vendorSource: null,
  vendorStatus: 'PENDING EVALUATION',
  buyerId: 'buyer-2',
  buyerName: 'Suresh Menon',
  buyerCompanyName: 'Reliance Industries',
  buyerEmail: 'suresh@reliance.test',
  buyerPhone: null,
  evaluationNotes: null,
  hasEvaluation: false,
  evaluationStatus: 'PENDING',
  evaluationGradeStatus: null,
  overallScore: null,
  evaluation: null,
  documents: [],
  documentsCount: 0,
  requestedAt: '2026-11-25T09:00:00.000Z',
  evaluatedAt: null,
  vendorCreatedAt: '2026-11-25T08:00:00.000Z',
  latestActivityAt: '2026-11-25T09:00:00.000Z',
};

describe('VendorEvaluation360Dashboard', () => {
  const strings = UI_STRINGS.actionCenter.vendorEvaluation360;

  beforeEach(() => {
    jest.clearAllMocks();
    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValue({
      records: [RECORD_COMPLETED, RECORD_PENDING],
      summary: {
        total: 2,
        completed: 1,
        pending: 1,
        withDocuments: 1,
        avgScore: 88,
      },
    });
  });

  it('renders KPI cards, toolbar utilities, and table rows', async () => {
    render(<VendorEvaluation360Dashboard />);

    expect(await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();

    expect(within(screen.getByTestId('card-eval360-total')).getByText('2')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-eval360-completed')).getByText('1')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-eval360-pending')).getByText('1')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-eval360-docs')).getByText('1')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-eval360-avg-score')).getByText('88%')).toBeInTheDocument();
  });

  it('filters by KPI cards, search query, status dropdown, documents dropdown, and date drawer', async () => {
    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 });

    // Click Pending KPI card
    fireEvent.click(screen.getByTestId('card-eval360-pending'));
    expect(screen.queryByText('Apex Valves Pvt Ltd')).not.toBeInTheDocument();
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();

    // Click Completed KPI card
    fireEvent.click(screen.getByTestId('card-eval360-completed'));
    expect(screen.getByText('Apex Valves Pvt Ltd')).toBeInTheDocument();
    expect(screen.queryByText('Beta Polymers Ltd')).not.toBeInTheDocument();

    // Click Documents KPI card
    fireEvent.click(screen.getByTestId('card-eval360-docs'));
    expect(screen.getByText('Apex Valves Pvt Ltd')).toBeInTheDocument();

    // Click Total KPI card to reset
    fireEvent.keyDown(screen.getByTestId('card-eval360-total'), { key: 'Enter' });
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();

    // Search filter + clear button
    const searchInput = screen.getByTestId('eval360-search-input');
    fireEvent.change(searchInput, { target: { value: 'Beta' } });
    expect(screen.queryByText('Apex Valves Pvt Ltd')).not.toBeInTheDocument();
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText(strings.filters.clearSearch));
    expect(screen.getByText('Apex Valves Pvt Ltd')).toBeInTheDocument();

    // Status & docs dropdowns
    fireEvent.change(screen.getByTestId('eval360-docs-filter'), { target: { value: 'no_docs' } });
    expect(screen.queryByText('Apex Valves Pvt Ltd')).not.toBeInTheDocument();
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('eval360-docs-filter'), { target: { value: 'all' } });
    fireEvent.change(screen.getByTestId('eval360-status-filter'), { target: { value: 'pending' } });
    expect(screen.queryByText('Apex Valves Pvt Ltd')).not.toBeInTheDocument();

    // Open date drawer and filter + reset
    fireEvent.click(screen.getByTestId('eval360-filter-btn'));
    fireEvent.change(screen.getByLabelText(strings.filters.fromDate), { target: { value: '2026-11-28' } });
    fireEvent.change(screen.getByLabelText(strings.filters.toDate), { target: { value: '2026-11-30' } });
    fireEvent.click(screen.getByText(strings.filters.clearDateFilters));
    expect(screen.getByText('Apex Valves Pvt Ltd')).toBeInTheDocument();
    expect(screen.getByText('Beta Polymers Ltd')).toBeInTheDocument();
  });

  it('supports ascending and descending sorting on every sortable column', async () => {
    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 });

    const headers = [
      strings.table.colVendor,
      strings.table.colBuyer,
      strings.table.colContact,
      strings.table.colCategory,
      strings.table.colStatus,
      strings.table.colScore,
      strings.table.colDocuments,
      strings.table.colRequestedAt,
    ];

    for (const label of headers) {
      const th = screen.getByText(label);
      fireEvent.click(th);
      fireEvent.click(th);
    }

    // After sorting by RequestedAt (first click sets desc, second toggles to asc), oldest (Beta) is first row
    const rows = within(screen.getByTestId('eval360-table')).getAllByRole('row');
    expect(rows[1]).toHaveTextContent('Beta Polymers Ltd');

    // Click once more to toggle back to desc -> newest (Apex) is first row
    fireEvent.click(screen.getByText(strings.table.colRequestedAt));
    const descRows = within(screen.getByTestId('eval360-table')).getAllByRole('row');
    expect(descRows[1]).toHaveTextContent('Apex Valves Pvt Ltd');
  });

  it('opens ColumnSettingsPopup via gear icon and persists column visibility & reset', async () => {
    (userPreferencesClient.getUserPreference as jest.Mock).mockResolvedValueOnce([
      { key: 'vendor', label: 'Vendor Details', visible: true, required: true },
      { key: 'buyer', label: 'Requested By (Buyer)', visible: true },
      { key: 'actions', label: 'Actions', visible: true, required: true },
    ]);

    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 });

    fireEvent.click(screen.getByTestId('eval360-gear-btn'));
    expect(screen.getByRole('dialog', { name: strings.columnSettingsTitle })).toBeInTheDocument();

    fireEvent.click(screen.getByText('Done'));
    expect(userPreferencesClient.saveUserPreference).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('eval360-gear-btn'));
    fireEvent.click(screen.getByText('Reset to Default'));
    expect(userPreferencesClient.deleteUserPreference).toHaveBeenCalled();
  });

  it('opens detail modal on row click, closes on backdrop click & Escape, and supports document preview/download', async () => {
    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 });

    // Click row to open modal
    fireEvent.click(screen.getByTestId(`eval360-row-${RECORD_COMPLETED.id}`));
    const modal = screen.getByTestId('eval360-detail-modal');
    expect(within(modal).getByText(strings.details.modalTitle)).toBeInTheDocument();
    expect(within(modal).getByText('Tata Procurement Corp')).toBeInTheDocument();
    expect(within(modal).getAllByText('Anita Desai').length).toBeGreaterThan(0);
    expect(within(modal).getByText('anita@tata.test')).toBeInTheDocument();
    expect(within(modal).getByText('Auto-Approved')).toBeInTheDocument();

    // Click batch download button
    const batchBtn = within(modal).getAllByText(strings.actions.downloadDocument).find((el) => el.closest('button'));
    expect(batchBtn).toBeTruthy();
    if (batchBtn) fireEvent.click(batchBtn);
    expect(client.exportBatchDocumentCsv).toHaveBeenCalled();

    // Preview PDF, then close preview with Escape, then preview image, then preview batch JSON, then close via X
    const viewButtons = within(modal).getAllByText(strings.actions.previewDocument);
    fireEvent.click(viewButtons[0]); // PDF
    expect(screen.getByTestId('eval360-doc-preview-backdrop')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('eval360-doc-preview-backdrop')).not.toBeInTheDocument();

    fireEvent.click(viewButtons[1]); // Image
    expect(screen.getByTestId('eval360-doc-preview-backdrop')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('eval360-doc-preview-backdrop'));
    expect(screen.queryByTestId('eval360-doc-preview-backdrop')).not.toBeInTheDocument();

    fireEvent.click(viewButtons[2]); // Batch JSON preview
    const previewBackdrop = screen.getByTestId('eval360-doc-preview-backdrop');
    expect(previewBackdrop).toHaveTextContent('Apex Valves Pvt Ltd');
    fireEvent.click(within(previewBackdrop).getByLabelText(strings.actions.closeDetails));
    expect(screen.queryByTestId('eval360-doc-preview-backdrop')).not.toBeInTheDocument();

    // Clicking outside (backdrop click) closes the detail modal
    fireEvent.click(screen.getByTestId('eval360-detail-backdrop'));
    expect(screen.queryByTestId('eval360-detail-modal')).not.toBeInTheDocument();

    // Clicking View Details button on pending row opens pending modal, close via footer button
    fireEvent.click(screen.getByTestId(`eval360-view-${RECORD_PENDING.id}`));
    expect(screen.getByText(strings.details.pendingEvaluationNotice)).toBeInTheDocument();
    const pendingModal = screen.getByTestId('eval360-detail-modal');
    const closeBtns = within(pendingModal).getAllByLabelText(strings.actions.closeDetails);
    fireEvent.click(closeBtns[0]);
    expect(screen.queryByTestId('eval360-detail-modal')).not.toBeInTheDocument();
  });

  it('supports pagination, keyboard card shortcuts, unsupported doc preview fallback, and empty filtered state', async () => {
    const manyRecords: VendorEvaluation360Record[] = Array.from({ length: 12 }, (_, idx) => ({
      ...RECORD_PENDING,
      id: `eval360_bulk_${idx}`,
      vendorId: `v_bulk_${idx}`,
      vendorName: `Bulk Vendor ${idx + 1}`,
      requestedAt: idx === 0 ? 'invalid-date' : `2026-11-${String(10 + idx).padStart(2, '0')}T10:00:00.000Z`,
      latestActivityAt: idx === 0 ? null : `2026-11-${String(10 + idx).padStart(2, '0')}T10:00:00.000Z`,
      documents: idx === 0
        ? [
            {
              id: 'doc-other-1',
              documentName: 'Spec Sheet',
              fileName: 'spec.docx',
              fileSize: 512,
              mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
              fileUrl: 'https://cdn.test/spec.docx',
              source: 'buyer_upload',
            },
          ]
        : [],
      documentsCount: idx === 0 ? 1 : 0,
    }));

    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: manyRecords,
      summary: { total: 12, completed: 0, pending: 12, withDocuments: 1, avgScore: null },
    });

    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Bulk Vendor 12', {}, { timeout: 5000 });

    // Navigate to Page 2 and back to Page 1
    fireEvent.click(screen.getByLabelText('Next Page'));
    expect(screen.getByText('Page 2 of 2')).toBeInTheDocument();
    expect(screen.getByText('Bulk Vendor 1')).toBeInTheDocument();

    // Open Bulk Vendor 1 and preview unsupported docx with download fallback
    fireEvent.click(screen.getByTestId('eval360-row-eval360_bulk_0'));
    const modal = screen.getByTestId('eval360-detail-modal');
    fireEvent.click(within(modal).getByText(strings.actions.previewDocument));
    expect(screen.getByText(strings.details.previewUnsupported)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.keyDown(window, { key: 'Escape' });

    fireEvent.click(screen.getByLabelText('Previous Page'));
    expect(screen.getByText('Page 1 of 2')).toBeInTheDocument();

    // Keyboard Space trigger on KPI cards
    fireEvent.keyDown(screen.getByTestId('card-eval360-completed'), { key: ' ' });
    expect(screen.getByText(strings.table.emptyFiltered)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByTestId('card-eval360-pending'), { key: ' ' });
    fireEvent.keyDown(screen.getByTestId('card-eval360-docs'), { key: ' ' });
  });

  it('covers fallback buyer/vendor/evaluation fields, low-score amber badge, null sorting, and toast timeout', async () => {
    jest.useFakeTimers();
    const fallbackRecord: VendorEvaluation360Record = {
      id: 'eval360_fallback',
      vendorId: 'v-fb',
      vendorCode: null,
      vendorName: 'Fallback Vendor',
      contactPerson: null,
      vendorEmail: null,
      vendorPhone: null,
      majorCategory: null,
      minorCategories: [],
      gstin: null,
      city: 'Surat',
      state: 'Gujarat',
      pincode: null,
      location: null,
      rating: null,
      vendorSource: null,
      vendorStatus: null,
      buyerId: 'buyer-fb-only',
      buyerName: null,
      buyerCompanyName: null,
      buyerEmail: null,
      buyerPhone: null,
      evaluationNotes: null,
      hasEvaluation: true,
      evaluationStatus: 'COMPLETED',
      evaluationGradeStatus: null,
      overallScore: 62,
      evaluation: {
        id: 'eval-fb',
        vendorId: 'v-fb',
        vendorName: 'Fallback Vendor',
        contactPerson: '',
        email: '',
        phone: '',
        category: '',
        submissionDate: '2026-11-28T10:00:00.000Z',
        status: 'CONDITIONAL / UNDER REVIEW',
        overallScore: 62,
        systemAction: '',
        moduleScores: {
          commercial: { score: 60, maxScore: 100, weightedScore: 15, weight: 25 },
          technical: { score: 66, maxScore: 100, weightedScore: 10, weight: 15 },
          quality: { score: 60, maxScore: 100, weightedScore: 12, weight: 20 },
          delivery: { score: 60, maxScore: 100, weightedScore: 12, weight: 20 },
          financial: { score: 70, maxScore: 100, weightedScore: 7, weight: 10 },
          governance: { score: 60, maxScore: 100, weightedScore: 6, weight: 10 },
        },
        documents: [],
      },
      documents: [
        {
          id: 'doc-tiny',
          documentName: 'Tiny Note',
          fileName: 'note.txt',
          fileSize: 200,
          source: 'buyer_upload',
        },
      ],
      documentsCount: 1,
      requestedAt: null,
      evaluatedAt: '2026-11-28T10:00:00.000Z',
      vendorCreatedAt: null,
      latestActivityAt: null,
    };

    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: [fallbackRecord, { ...RECORD_PENDING, buyerCompanyName: null, buyerName: null, buyerEmail: 'b@t.com' }],
      summary: { total: 2, completed: 1, pending: 1, withDocuments: 1, avgScore: 62 },
    });

    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Fallback Vendor', {}, { timeout: 5000 });

    // Sort by buyer, vendor email, category, score to exercise null fallbacks
    fireEvent.click(screen.getByText(strings.table.colBuyer));
    fireEvent.click(screen.getByText(strings.table.colContact));
    fireEvent.click(screen.getByText(strings.table.colCategory));
    fireEvent.click(screen.getByText(strings.table.colScore));

    // Export CSV and flush toast timer
    fireEvent.click(screen.getByTestId('eval360-export-csv-btn'));
    expect(screen.getByRole('status')).toHaveTextContent(strings.actions.exportCsvSuccess);
    act(() => {
      jest.advanceTimersByTime(3600);
    });

    // Open fallback record modal to cover amber score (<75), empty systemAction/remarks, 200 B size
    fireEvent.click(screen.getByTestId('eval360-row-eval360_fallback'));
    expect(within(screen.getByTestId('eval360-detail-modal')).getByText('62%')).toBeInTheDocument();

    // Non-Escape key does not close modal
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.getByTestId('eval360-detail-modal')).toBeInTheDocument();
    jest.useRealTimers();
  });

  it('exports CSV, refreshes data, and renders load errors cleanly', async () => {
    render(<VendorEvaluation360Dashboard />);
    await screen.findByText('Apex Valves Pvt Ltd', {}, { timeout: 5000 });

    fireEvent.click(screen.getByTestId('eval360-export-csv-btn'));
    expect(client.exportVendorEvaluation360Csv).toHaveBeenCalledTimes(1);

    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: [],
      summary: null,
      error: 'Unable to reach evaluation service',
    });
    fireEvent.click(screen.getByTestId('eval360-refresh-btn'));

    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Unable to reach evaluation service');
    });
    expect(screen.getByText(strings.table.empty)).toBeInTheDocument();
  });

  it('renders N/A module badge when applicableMaxWeight is 0 and uses reduced applicableMaxWeight denominator', async () => {
    const baseRec = RECORD_COMPLETED;
    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: [
        {
          ...baseRec,
          id: 'eval360_na_mod',
          evaluation: {
            ...baseRec.evaluation,
            id: 'eval_na_mod',
            overallScore: 66.67,
            moduleScores: {
              commercial: { score: 0, maxScore: 5, weight: 25, applicableMaxWeight: 0, weightedScore: 0, remarks: '' },
              technical: { score: 5, maxScore: 5, weight: 15, applicableMaxWeight: 11.25, weightedScore: 11.25, remarks: '' },
              quality: { score: 0, maxScore: 5, weight: 0, weightedScore: 0, remarks: '' },
              delivery: { score: 4, maxScore: 5, weight: 20, weightedScore: 16, remarks: '' },
              financial: { score: 0, maxScore: 5, weight: 10, weightedScore: null, remarks: '' },
              governance: { score: 0, maxScore: 5, weight: 10, weightedScore: 0, remarks: '' },
            },
          },
        },
      ],
      summary: { totalRequests: 1, pending: 0, completed: 1, preferred: 0, conditional: 1, disqualified: 0 },
      error: null,
    });

    render(<VendorEvaluation360Dashboard />);
    await screen.findByTestId('eval360-row-eval360_na_mod', {}, { timeout: 5000 });
    fireEvent.click(screen.getByTestId('eval360-row-eval360_na_mod'));
    const modal = screen.getByTestId('eval360-detail-modal');
    expect(within(modal).getByText('N/A')).toBeInTheDocument();
    expect(within(modal).getByText('11.25/11.25%')).toBeInTheDocument();
    expect(within(modal).getByText('0/20%')).toBeInTheDocument();
  });

  it('marks evaluations seen only after a successful load and never on failed fetch', async () => {
    const saveMock = userPreferencesClient.saveUserPreference as jest.Mock;
    saveMock.mockClear();

    // Failed fetch must NOT persist lastSeenAt or clear unseen badge
    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: [],
      summary: null,
      error: 'Server unavailable',
    });
    const { unmount } = render(<VendorEvaluation360Dashboard />);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent('Server unavailable');
    });
    expect(saveMock).not.toHaveBeenCalled();
    unmount();

    // Successful load persists seen cursor via user_preferences
    (client.fetchVendorEvaluation360Requests as jest.Mock).mockResolvedValueOnce({
      records: [RECORD_COMPLETED],
      summary: { total: 1, pending: 0, completed: 1, withDocuments: 0, avgScore: 80 },
      error: undefined,
    });
    render(<VendorEvaluation360Dashboard />);
    await waitFor(() => {
      expect(saveMock).toHaveBeenCalledWith(
        'eval_review_last_seen_at',
        expect.objectContaining({
          seenIds: [RECORD_COMPLETED.evaluation?.id],
        })
      );
    });
  });
});
