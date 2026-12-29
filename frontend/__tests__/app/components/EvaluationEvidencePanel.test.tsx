import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import EvaluationEvidencePanel from '@/app/components/EvaluationEvidencePanel';
import * as evalClient from '@/lib/vendorEvaluation360Client';
import type { EvaluationAnalysisRun } from '@/lib/evaluationRubric';

jest.mock('@/lib/vendorEvaluation360Client', () => ({
  fetchEvaluationDocumentBlob: jest.fn(),
  submitEvidenceOverride: jest.fn(),
}));

const BASE_RUN: EvaluationAnalysisRun = {
  run_id: 'run_test_1',
  rubric_version: 'v1.0',
  prompt_version: 'v2.0',
  model_id: 'gemini-2.5-flash',
  threshold_config_version: 'v1.0',
  identity_status: 'MATCHED',
  has_ocr_required: true,
  verified_overall_score: 50,
  indicator_score_found_only: 80,
  evidence_coverage_pct: 50,
  status: 'DISQUALIFIED SUPPLIER',
  contradiction_count: 1,
  conflict_count: 1,
  security_flags: ['Prompt injection detected in brochure.pdf'],
  manual_review_required: true,
  uploaded_documents: [
    {
      doc_id: 'doc_r2_1',
      filename: 'iso_cert.pdf',
      mime_type: 'application/pdf',
      size_bytes: 2048,
      storage_provider: 'r2',
      storage_available: true,
    },
    {
      doc_id: 'doc_legacy_1',
      filename: 'old_brochure.pdf',
      mime_type: 'application/pdf',
      size_bytes: 1024,
      storage_provider: 'unavailable',
      storage_available: false,
    },
  ],
  criteria_results: [
    {
      ref_id: 'M1-Q1',
      module: 'M1',
      parameter: 'Commercial Payment Terms',
      raw_score: 2,
      weighted_score: 2.5,
      selected_option: 'Net 15 Days',
      extracted_value: 'Net 15',
      match_status: 'VERIFIED_MATCH',
      confidence: 'HIGH',
      doc_authority: 'OFFICIAL_CERT_OR_GOV',
      document_id: 'doc_r2_1',
      filename: 'iso_cert.pdf',
      unit_type: 'page',
      unit_ref: '1',
      evidence_quote: 'Payment terms Net 15 days',
      quote_verified: true,
      storage_available: true,
      expiry_date: '2028-12-31',
      conflict_notes: 'Conflicting brochure note',
      reasoning: 'Matched Net 15',
      self_claimed_score: 5,
      is_contradiction: true,
    },
    {
      ref_id: 'M3-Q1',
      module: 'M3',
      parameter: 'ISO 9001:2015 Certification',
      raw_score: null,
      weighted_score: 0,
      selected_option: null,
      extracted_value: null,
      match_status: 'NOT_FOUND',
      confidence: 'LOW',
      doc_authority: null,
      document_id: 'doc_legacy_1',
      filename: 'old_brochure.pdf',
      unit_type: 'page',
      unit_ref: '1',
      evidence_quote: 'Some quote',
      quote_verified: false,
      storage_available: false,
      expiry_date: null,
      conflict_notes: null,
      reasoning: 'No file stored',
      self_claimed_score: null,
      is_contradiction: false,
    },
  ],
};

describe('EvaluationEvidencePanel', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    Object.defineProperty(URL, 'createObjectURL', { writable: true, value: jest.fn(() => 'blob:mock-url') });
    Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: jest.fn() });
    window.open = jest.fn();
  });

  test('returns null when run is absent', () => {
    const { container } = render(<EvaluationEvidencePanel run={null} />);
    expect(container.firstChild).toBeNull();
  });

  test('renders KPI summary, warnings, Uploaded Evaluation Files, and gates View/Download strictly on storage_available', () => {
    render(<EvaluationEvidencePanel evaluationId="eval_1" run={BASE_RUN} allowOverride={true} />);

    expect(screen.getAllByText('50%')).toHaveLength(1);
    expect(screen.getByText('50% (1/2)')).toBeInTheDocument();
    expect(screen.getByText('80%')).toBeInTheDocument();
    expect(screen.getByText('Document Check Summary')).toBeInTheDocument();
    expect(screen.getByText('Company Matched')).toBeInTheDocument();
    expect(screen.queryByText('Rules v1.0')).not.toBeInTheDocument();
    expect(screen.getByText('Avg. on Matched Files')).toBeInTheDocument();
    expect(screen.getByText('Proof Added')).toBeInTheDocument();
    expect(screen.getByText('Issues Found')).toBeInTheDocument();
    expect(screen.getByText('1 Mismatch')).toBeInTheDocument();
    expect(screen.getByText(/OCR_REQUIRED/i)).toBeInTheDocument();
    expect(screen.getByText(/Prompt injection detected/i)).toBeInTheDocument();
    expect(screen.getByText(/Uploaded Files \(2\)/i)).toBeInTheDocument();
    expect(screen.getByText('No file stored')).toBeInTheDocument();
    expect(screen.getAllByText('View')).toHaveLength(1);
    expect(screen.getAllByText('Download')).toHaveLength(1);
  });

  test('renders compact single-row summary without duplicate Uploaded Files list and maps all 17 status labels', () => {
    const {
      getEvidenceStatusLabel,
      getIdentityDisplayLabel,
      EVALUATION_UI_LABELS,
    } = require('@/lib/evaluationRubric');

    expect(getIdentityDisplayLabel('MATCHED')).toBe('Company Matched');
    expect(getIdentityDisplayLabel('PARTIAL_MATCH')).toBe('Name Matched');
    expect(getIdentityDisplayLabel('MISMATCH')).toBe('Wrong Company');
    expect(getIdentityDisplayLabel('NOT_FOUND_IN_DOC')).toBe('Company Not Found in Files');
    expect(getIdentityDisplayLabel('UNKNOWN_VALUE')).toBe('Company Not Found in Files');

    expect(getEvidenceStatusLabel('VERIFIED_MATCH')).toBe('Verified');
    expect(getEvidenceStatusLabel('NOT_FOUND')).toBe('No Proof Found');
    expect(getEvidenceStatusLabel('IRRELEVANT_DOCUMENT')).toBe('Unrelated File');
    expect(getEvidenceStatusLabel('WRONG_DOCUMENT_TYPE')).toBe('Wrong File Type');
    expect(getEvidenceStatusLabel('IDENTITY_MISMATCH')).toBe('Wrong Company');
    expect(getEvidenceStatusLabel('IDENTITY_UNVERIFIED')).toBe('Company Not Found');
    expect(getEvidenceStatusLabel('EMPTY_FILE')).toBe('Empty File');
    expect(getEvidenceStatusLabel('INVALID_PDF')).toBe('Broken PDF');
    expect(getEvidenceStatusLabel('OCR_REQUIRED')).toBe('No Readable Text');
    expect(getEvidenceStatusLabel('PARSE_ERROR')).toBe('Could Not Read File');
    expect(getEvidenceStatusLabel('EXPIRED_CERT')).toBe('Expired');
    expect(getEvidenceStatusLabel('NEGATION_OR_LOW_TIER')).toBe('In Progress');
    expect(getEvidenceStatusLabel('UNVERIFIED_QUOTE')).toBe('Proof Text Unclear');
    expect(getEvidenceStatusLabel('NEEDS_REFERENCE_VALUE')).toBe('Needs Target Value');
    expect(getEvidenceStatusLabel('NEEDS_MANUAL_REVIEW')).toBe('Needs Review');
    expect(getEvidenceStatusLabel('PENDING')).toBe(EVALUATION_UI_LABELS.waitingToCheck);
    expect(getEvidenceStatusLabel('UNKNOWN_STATUS')).toBe('No Proof Found');

    const threeVerifiedRun: EvaluationAnalysisRun = {
      ...BASE_RUN,
      identity_status: 'NOT_FOUND_IN_DOC',
      has_ocr_required: false,
      verified_overall_score: 17.5,
      indicator_score_found_only: null, // Verify fallback computation => 17.50 / 18.75 = 93.3%
      evidence_coverage_pct: 12.5,
      contradiction_count: 12,
      conflict_count: 0,
      security_flags: [],
      criteria_results: [
        { ...BASE_RUN.criteria_results![0], ref_id: 'M1-Q1', raw_score: 4, weighted_score: 5, max_weight: 6.25, match_status: 'VERIFIED_MATCH' },
        { ...BASE_RUN.criteria_results![0], ref_id: 'M1-Q2', raw_score: 5, weighted_score: 6.25, max_weight: 6.25, match_status: 'VERIFIED_MATCH' },
        { ...BASE_RUN.criteria_results![0], ref_id: 'M1-Q3', raw_score: 5, weighted_score: 6.25, max_weight: 6.25, match_status: 'VERIFIED_MATCH' },
      ],
    };

    render(
      <EvaluationEvidencePanel
        evaluationId="eval_compact"
        run={threeVerifiedRun}
        showUploadedFilesList={false}
        compactSummaryRow={true}
      />
    );
    expect(screen.getByTestId('compact-summary-row')).toBeInTheDocument();
    // Compact strip hides identity status pill and Rules v1.0 pill
    expect(screen.queryByText('Company Not Found in Files')).not.toBeInTheDocument();
    expect(screen.queryByText('Rules v1.0')).not.toBeInTheDocument();
    expect(screen.getByText('93.3%')).toBeInTheDocument();
    expect(screen.getByText('12.5% (3/3)')).toBeInTheDocument();
    expect(screen.getByText('12 Mismatches')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /View All Checks \(3\)/i })).toBeInTheDocument();
    expect(screen.queryByText(/Uploaded Files/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Differs from Answer/i)).not.toBeInTheDocument();

    // Expand to confirm Verified · <pct>% Match badge renders (amber on mismatch, green on 100%)
    fireEvent.click(screen.getByRole('button', { name: /View All Checks \(3\)/i }));
    expect(screen.getByText('Verified · 80% Match')).toBeInTheDocument();
    expect(screen.getAllByText('Verified · 100% Match')).toHaveLength(2);
    expect(screen.queryByText(/Differs from Answer/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Mismatch \(Your Selection: 6\.25 pts vs Check: 5\.00 pts\)/i)).toBeInTheDocument();

    // Null raw_score mismatch displays Unverified instead of blank or "?"
    render(
      <EvaluationEvidencePanel
        evaluationId="eval_null_check"
        run={{
          ...threeVerifiedRun,
          criteria_results: [
            {
              ...BASE_RUN.criteria_results![1],
              ref_id: 'M6-Q2',
              parameter: 'ISO 14001 / ISO 45001 Certs',
              max_weight: 2.5,
              raw_score: null,
              weighted_score: 0,
              self_claimed_score: 5,
              match_status: 'NEEDS_MANUAL_REVIEW',
              is_contradiction: true,
            },
          ],
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /View All Checks \(1\)/i }));
    expect(screen.getByText('Mismatch (Your Selection: 2.50 pts vs Check: Unverified)')).toBeInTheDocument();
  });

  test('opens inline View and triggers Download with authenticated blob fetch and handles errors', async () => {
    (evalClient.fetchEvaluationDocumentBlob as jest.Mock)
      .mockResolvedValueOnce({ blob: new Blob(['pdf']), filename: 'iso_cert.pdf', contentType: 'application/pdf' })
      .mockResolvedValueOnce({ blob: new Blob(['pdf']), filename: 'iso_cert.pdf', contentType: 'application/pdf' })
      .mockResolvedValueOnce({ error: 'Forbidden' });

    render(<EvaluationEvidencePanel evaluationId="eval_1" run={BASE_RUN} />);
    fireEvent.click(screen.getByText('View'));
    await waitFor(() => expect(window.open).toHaveBeenCalledWith('blob:mock-url', '_blank', 'noopener,noreferrer'));

    fireEvent.click(screen.getByText('Download'));
    await waitFor(() => expect(evalClient.fetchEvaluationDocumentBlob).toHaveBeenCalledWith('eval_1', 'doc_r2_1', true));

    fireEvent.click(screen.getByText('View'));
    await waitFor(() => expect(evalClient.fetchEvaluationDocumentBlob).toHaveBeenCalledTimes(3));
  });

  test('expands criteria evidence and executes reviewer override flow with validation', async () => {
    const onOverrideSaved = jest.fn();
    (evalClient.submitEvidenceOverride as jest.Mock).mockResolvedValue({
      success: true,
      data: {
        evaluation_id: 'eval_1',
        run_id: 'run_test_1',
        verified_overall_score: 62.5,
        indicator_score_found_only: 100,
        evidence_coverage_pct: 50,
        status: 'DISQUALIFIED SUPPLIER',
        manual_review_required: true,
        override: {
          overridden_score: 5,
          overridden_by: 'admin@procucev.com',
          override_reason: 'Approved updated addendum',
          overridden_at: '2026-12-23T06:00:00Z',
        },
      },
    });

    render(<EvaluationEvidencePanel evaluationId="eval_1" run={BASE_RUN} allowOverride={true} onOverrideSaved={onOverrideSaved} />);
    fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));
    expect(screen.getByText('M1-Q1')).toBeInTheDocument();
    expect(screen.getByText(/Conflicting brochure note/i)).toBeInTheDocument();

    const overrideBtns = screen.getAllByRole('button', { name: /Override Score/i });
    fireEvent.click(overrideBtns[0]);

    // Validation error for short reason
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(screen.getByText(/minimum 3 characters/i)).toBeInTheDocument();

    // Valid override
    fireEvent.change(screen.getByLabelText('Override score for M1-Q1'), { target: { value: '5' } });
    fireEvent.change(screen.getByPlaceholderText(/Required reason/i), { target: { value: 'Approved updated addendum' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));

    await waitFor(() => expect(onOverrideSaved).toHaveBeenCalledTimes(1));
    expect(screen.getByText(/Human Override: 5\/5/i)).toBeInTheDocument();
  });

  test('renders Clear flags badge when no contradictions, conflicts, or security flags exist', () => {
    render(
      <EvaluationEvidencePanel
        run={{
          ...BASE_RUN,
          has_ocr_required: false,
          indicator_score_found_only: null,
          contradiction_count: 0,
          conflict_count: 0,
          security_flags: [],
          manual_review_required: false,
          uploaded_documents: [],
          criteria_results: [],
        }}
      />
    );
    expect(screen.getByText('0 Issues')).toBeInTheDocument();
    expect(screen.getByText('N/A')).toBeInTheDocument();
  });

  test('covers expanded criteria View/Download, Cancel override, and failed override response', async () => {
    (evalClient.fetchEvaluationDocumentBlob as jest.Mock).mockResolvedValue({
      blob: new Blob(['pdf']),
      filename: 'iso_cert.pdf',
      contentType: 'application/pdf',
    });
    (evalClient.submitEvidenceOverride as jest.Mock).mockResolvedValueOnce({
      success: false,
      error: 'Override rejected',
    });

    render(<EvaluationEvidencePanel evaluationId="eval_1" run={BASE_RUN} allowOverride={true} />);
    fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));

    // View & Download inside expanded criteria evidence row
    const viewButtons = screen.getAllByText('View');
    const dlButtons = screen.getAllByText('Download');
    fireEvent.click(viewButtons[viewButtons.length - 1]);
    fireEvent.click(dlButtons[dlButtons.length - 1]);
    await waitFor(() => expect(evalClient.fetchEvaluationDocumentBlob).toHaveBeenCalledTimes(2));

    // Open override, trigger API failure, then cancel
    const overrideBtns = screen.getAllByRole('button', { name: /Override Score/i });
    fireEvent.click(overrideBtns[0]);
    fireEvent.change(screen.getByPlaceholderText(/Required reason/i), { target: { value: 'Valid reason here' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.getByText('Override rejected')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument();
  });

  test('covers plural warning badges, evidence fallback array, pre-existing override, and empty filename fallback', async () => {
    (evalClient.fetchEvaluationDocumentBlob as jest.Mock).mockResolvedValueOnce({
      blob: new Blob(['x']),
      filename: '',
      contentType: 'application/pdf',
    });

    const pluralRun: EvaluationAnalysisRun = {
      ...BASE_RUN,
      identity_status: 'MISMATCH',
      contradiction_count: 2,
      conflict_count: 3,
      criteria_results: undefined,
      evidence: [
        {
          ...BASE_RUN.criteria_results![0],
          match_status: 'EXPIRED_CERT',
          override: {
            overridden_score: 4,
            overridden_by: 'cm@procucev.com',
            override_reason: 'Renewed certificate verified',
            overridden_at: '2026-12-23T05:00:00Z',
          },
        },
      ],
      uploaded_documents: [
        {
          document_id: 'doc_alt',
          filename: 'alt.pdf',
          mime_type: 'application/pdf',
          size_bytes: 100,
          storage_provider: 'r2',
          storage_available: true,
        },
      ],
    };

    render(<EvaluationEvidencePanel run={pluralRun} allowOverride={false} />);
    expect(screen.getByText('2 Mismatches')).toBeInTheDocument();
    expect(screen.getByText('3 Conflicts')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));
    expect(screen.getByText(/Human Override: 4\/5/i)).toBeInTheDocument();
    fireEvent.click(screen.getAllByText('Download')[0]);
    await waitFor(() => expect(evalClient.fetchEvaluationDocumentBlob).toHaveBeenCalledWith('pending', 'doc_alt', true));

    // Also cover run with no criteria_results/evidence, no uploaded_documents, no security_flags, unknown identity/match status
    render(
      <EvaluationEvidencePanel
        evaluationId="eval_empty"
        allowOverride={true}
        run={{
          ...BASE_RUN,
          identity_status: 'UNKNOWN_ID' as EvaluationAnalysisRun['identity_status'],
          criteria_results: undefined,
          evidence: undefined,
          uploaded_documents: undefined,
          security_flags: undefined as unknown as string[],
        }}
      />
    );
    expect(screen.getByText(/View All Checks \(0\)/i)).toBeInTheDocument();

    // Cover fallback doc key (no doc_id/document_id) and unknown match_status + empty override/raw_score
    render(
      <EvaluationEvidencePanel
        evaluationId="eval_fallback"
        allowOverride={true}
        run={{
          ...BASE_RUN,
          uploaded_documents: [{ filename: 'no_id.pdf', mime_type: 'application/pdf', size_bytes: 10, storage_available: false }],
          criteria_results: [
            {
              ...BASE_RUN.criteria_results![1],
              ref_id: 'M6-Q1',
              match_status: 'UNKNOWN_MATCH' as never,
              evidence_quote: 'Some quote',
              filename: 'no_id.pdf',
              unit_type: null,
              unit_ref: null,
            },
          ],
        }}
      />
    );
    fireEvent.click(screen.getAllByRole('button', { name: /View All Checks/i })[1]);
    expect(screen.getByText('M6-Q1')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Override Score/i }));
  });

  it('hides Download buttons and opens inline preview modal (with PDF #toolbar=0&navpanes=0 and unsupported fallback) when allowDownload=false', async () => {
    const createUrlSpy = jest.fn().mockReturnValue('blob:mock-buyer-doc');
    const revokeUrlSpy = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { writable: true, value: createUrlSpy });
    Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: revokeUrlSpy });

    (evalClient.fetchEvaluationDocumentBlob as jest.Mock)
      .mockResolvedValueOnce({
        blob: new Blob(['%PDF'], { type: 'application/pdf' }),
        filename: 'iso_cert.pdf',
        contentType: 'application/pdf',
      })
      .mockResolvedValueOnce({
        blob: new Blob(['sheet'], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }),
        filename: 'audit.xlsx',
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });

    render(<EvaluationEvidencePanel evaluationId="eval_buyer" run={BASE_RUN} allowOverride={false} allowDownload={false} />);
    expect(screen.queryByRole('button', { name: /Download/i })).not.toBeInTheDocument();

    // Expand checks so both uploadedDocs and criteria evidence View buttons exist
    fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));
    expect(screen.queryByRole('button', { name: /Download/i })).not.toBeInTheDocument();

    // Click View on PDF -> opens preview modal with #toolbar=0&navpanes=0, no <a download>
    const viewButtons = screen.getAllByRole('button', { name: /^View$/i });
    fireEvent.click(viewButtons[0]);
    await waitFor(() => {
      const iframe = screen.getByTestId('buyer-doc-preview-iframe') as HTMLIFrameElement;
      expect(iframe.src).toContain('blob:mock-buyer-doc#toolbar=0&navpanes=0');
    });
    expect(document.querySelector('a[download]')).toBeNull();
    expect(within(screen.getByTestId('buyer-doc-preview-modal')).queryByRole('button', { name: /Download/i })).not.toBeInTheDocument();

    // Close revokes blob URL
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:mock-buyer-doc');

    // Non-previewable file shows read-only message without downloading
    fireEvent.click(viewButtons[0]);
    await waitFor(() => {
      expect(screen.getByTestId('buyer-doc-preview-unsupported')).toHaveTextContent(
        /Inline preview is not available for this file type\. Downloads are disabled for buyer accounts\./i
      );
    });
    // Clicking inside modal dialog does not close it
    fireEvent.click(screen.getByTestId('buyer-doc-preview-modal'));
    expect(screen.getByTestId('buyer-doc-preview-modal')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Close$/i }));

    // Image preview renders with draggable=false and blocks right-click contextMenu; error state renders readable alert
    (evalClient.fetchEvaluationDocumentBlob as jest.Mock)
      .mockResolvedValueOnce({
        blob: new Blob(['img'], { type: 'image/png' }),
        filename: 'stamp.png',
        contentType: 'image/png',
      })
      .mockResolvedValueOnce({
        error: 'Buyers can view evaluation documents only and cannot download them.',
      });

    fireEvent.click(viewButtons[0]);
    await waitFor(() => {
      const img = screen.getByTestId('buyer-doc-preview-image') as HTMLImageElement;
      expect(img).toHaveAttribute('draggable', 'false');
      fireEvent.contextMenu(img);
    });
    fireEvent.click(screen.getByTestId('buyer-doc-preview-modal-backdrop'));

    fireEvent.click(viewButtons[0]);
    await waitFor(() => {
      expect(screen.getByRole('alert')).toHaveTextContent(/Buyers can view evaluation documents only/i);
    });
  });
});
