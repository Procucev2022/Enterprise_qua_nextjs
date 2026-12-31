                                                                  import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import VendorQualificationForm from '@/app/vendor/qualification-form';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';

function QualificationFormWithSession({ onBack = jest.fn() }: { onBack?: () => void } = {}) {
  const { setCurrentUserSession } = useApp();
  React.useEffect(() => {
    setCurrentUserSession({
      id: 'user-1',
      email: 'vendor@test.com',
      name: 'Test Vendor',
      role: 'vendor',
      orgId: 'org-1',
      orgName: 'Test Vendor Co',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return <VendorQualificationForm onBack={onBack} onSuccess={jest.fn()} />;
}

function renderWithProvider(ui: React.ReactElement) {
  return render(<AppProvider>{ui}</AppProvider>);
}

async function waitForFormLoaded() {
  await waitFor(() => {
    expect(screen.queryByTestId('evaluation-loading-skeleton')).not.toBeInTheDocument();
  });
}

async function flushFakeFormLoad() {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(50);
  });
}

function QualificationFormCustomWrapper({
  onBack = jest.fn(),
  onSuccess = jest.fn(),
  customSubscription = 'select',
}: {
  onBack?: () => void;
  onSuccess?: (rec: any) => void;
  customSubscription?: any;
}) {
  const { setVendorSubscription } = useApp();

  React.useEffect(() => {
    setVendorSubscription(customSubscription);
  }, [setVendorSubscription, customSubscription]);

  return <VendorQualificationForm onBack={onBack} onSuccess={onSuccess} />;
}

const MODULE_TAB_NAMES = ['Commercial Terms', 'Technical Capabilities', 'Quality & Warranty', 'Operational Delivery', 'Financial Stability', 'Governance & ESG'];

// Helper retained for fast single-module file attachment without triggering 24 redundant auto-scans per test.
function attachSampleEvidenceOnCurrentTab() {
  const fileInput = document.querySelector('input[type="file"]:not([multiple])');
  if (fileInput) {
    const file = new File(['dummy'], 'evidence-sample.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [file] } });
  }
}

describe('VendorQualificationForm Comprehensive Suite', () => {
  // Several tests here attach evidence across all 24 questions and advance
  // real async timers — CPU-heavy in jsdom, and this file has grown enough
  // of them that the global 20s budget (jest.setup.ts) gets tight under a
  // full-suite run's resource contention, not just when run alone.
  jest.setTimeout(30000);

  beforeEach(() => {
    jest.clearAllMocks();
    global.fetch = jest.fn(() =>
      Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ success: true, data: {} }),
      })
    ) as any;
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('Module Tab Navigation, Stepper Prev/Next, and Back action', async () => {
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(<VendorQualificationForm onBack={onBack} onSuccess={onSuccess} />);
    await waitForFormLoaded();

    // Click Top Back Button
    const backBtn = screen.getByRole('button', { name: /← Back to Workspace/i });
    fireEvent.click(backBtn);
    expect(onBack).toHaveBeenCalled();

    // Click previous button while on first tab (boundary test)
    const prevBtnDisabled = screen.getByRole('button', { name: /Previous Module/i });
    fireEvent.click(prevBtnDisabled);

    // Step through each module tab using tab bar buttons
    const tabNames = ['Technical Capabilities', 'Quality & Warranty', 'Operational Delivery', 'Financial Stability', 'Governance & ESG', 'Commercial Terms'];
    tabNames.forEach((tabName) => {
      const tabBtns = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') });
      fireEvent.click(tabBtns[0]);
    });

    // Test Stepper Next / Prev buttons
    const nextBtns = screen.getAllByRole('button', { name: /Next Module/i });
    fireEvent.click(nextBtns[0]); // To M2

    const nextBtns2 = screen.getAllByRole('button', { name: /Next Module/i });
    fireEvent.click(nextBtns2[0]); // To M3

    const prevBtn = screen.getByRole('button', { name: /Previous Module/i });
    fireEvent.click(prevBtn); // Back to M2
  });

  test('Question Option Selection, Remarks Editing, File Upload, and Disqualified Score Submission (<65)', async () => {
    jest.useFakeTimers();
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(<VendorQualificationForm onBack={onBack} onSuccess={onSuccess} />);
    await flushFakeFormLoad();

    // In Module 1: Change all question options to 0 to drop score below 65
    const q1Selects = screen.getAllByRole('combobox');
    q1Selects.forEach((sel) => {
      fireEvent.change(sel, { target: { value: '0' } });
    });

    // Change question remarks via reused ExpandableCellInput popover
    const remarksInputs = screen.getAllByPlaceholderText(/Add remark/i);
    if (remarksInputs.length > 0) {
      fireEvent.change(remarksInputs[0], { target: { value: 'Updated payment remarks for Net 60 compliance.' } });
    }

    // Test Document upload on question (both with and without file)
    const fileInputs = document.querySelectorAll('input[type="file"]');
    if (fileInputs.length > 0) {
      fireEvent.change(fileInputs[0], { target: { files: [] } });
      const dummyFile = new File(['dummy doc'], 'Signed_Commercial_Agreement_2026.pdf', { type: 'application/pdf' });
      fireEvent.change(fileInputs[0], { target: { files: [dummyFile] } });
    }

    // Step to Module 2 and lower scores
    const tab2 = screen.getAllByRole('button', { name: /Technical Capabilities/i })[0];
    fireEvent.click(tab2);
    const m2Selects = screen.getAllByRole('combobox');
    m2Selects.forEach((sel) => {
      fireEvent.change(sel, { target: { value: '0' } });
    });

    // Step to Module 3 and lower scores
    const tab3 = screen.getAllByRole('button', { name: /Quality & Warranty/i })[0];
    fireEvent.click(tab3);
    const m3Selects = screen.getAllByRole('combobox');
    m3Selects.forEach((sel) => {
      fireEvent.change(sel, { target: { value: '0' } });
    });

    // Step through remaining tabs to Module 6
    const tab4 = screen.getAllByRole('button', { name: /Operational Delivery/i })[0];
    fireEvent.click(tab4);
    const tab5 = screen.getAllByRole('button', { name: /Financial Stability/i })[0];
    fireEvent.click(tab5);
    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    attachSampleEvidenceOnCurrentTab();
    fireEvent.click(screen.getAllByRole('button', { name: /Governance & ESG/i })[0]);

    // On Module 6, click Submit (with disqualified score <65)
    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    // The submit handler's setTimeout callback is now async (it awaits a
    // real fetch), so advancing fake timers must also flush that microtask
    // chain, not just fire the timer synchronously.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    expect(onSuccess).toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('Conditional Score Threshold (65-79) and Enterprise Plan Waived Banner', async () => {
    jest.useFakeTimers();
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(
      <QualificationFormCustomWrapper onBack={onBack} onSuccess={onSuccess} customSubscription="connect" />
    );
    await flushFakeFormLoad();

    // Every question now defaults to its own lowest option (BUGS.md #50), so
    // to land in the Conditional band (65-79%) deliberately: max out every
    // module except Module 1 (25% weight), left at its low defaults — total
    // lands around 79%.
    ['Technical Capabilities', 'Quality & Warranty', 'Operational Delivery', 'Financial Stability', 'Governance & ESG'].forEach((tabName) => {
      const tabBtn = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') })[0];
      fireEvent.click(tabBtn);
      screen.getAllByRole('combobox').forEach((sel) => fireEvent.change(sel, { target: { value: '5' } }));
    });

    // Navigate to Module 6 directly
    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    // Submit qualification
    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    // The submit handler's setTimeout callback is now async (it awaits a
    // real fetch), so advancing fake timers must also flush that microtask
    // chain, not just fire the timer synchronously.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    expect(onSuccess).toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('High Score Submission (>=80 PREFERRED ENTERPRISE SUPPLIER) with Select Subscription Plan (Waived Fee)', async () => {
    jest.useFakeTimers();
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(
      <QualificationFormCustomWrapper onBack={onBack} onSuccess={onSuccess} customSubscription="select" />
    );
    await flushFakeFormLoad();

    // Max out every question across every tab (defaults are now the lowest
    // option per question, not the highest — see BUGS.md #50) to reach a
    // high (>=80%) PREFERRED score.
    MODULE_TAB_NAMES.forEach((tabName) => {
      const tabBtn = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') })[0];
      fireEvent.click(tabBtn);
      screen.getAllByRole('combobox').forEach((sel) => fireEvent.change(sel, { target: { value: '5' } }));
    });

    // Navigate to Module 6 directly
    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    // Submit qualification with a maxed-out high score (>=80%)
    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    // The submit handler's setTimeout callback is now async (it awaits a
    // real fetch), so advancing fake timers must also flush that microtask
    // chain, not just fire the timer synchronously.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    expect(onSuccess).toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('High Score Submission (>=80 PREFERRED ENTERPRISE SUPPLIER) with Standard Subscription Plan', async () => {
    jest.useFakeTimers();
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(
      <QualificationFormCustomWrapper onBack={onBack} onSuccess={onSuccess} customSubscription="standard" />
    );
    await flushFakeFormLoad();

    // Max out every question across every tab — see previous test's comment.
    MODULE_TAB_NAMES.forEach((tabName) => {
      const tabBtn = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') })[0];
      fireEvent.click(tabBtn);
      screen.getAllByRole('combobox').forEach((sel) => fireEvent.change(sel, { target: { value: '5' } }));
    });

    // Navigate to Module 6 directly
    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    // Submit qualification with a maxed-out high score (>=80%)
    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    // The submit handler's setTimeout callback is now async (it awaits a
    // real fetch), so advancing fake timers must also flush that microtask
    // chain, not just fire the timer synchronously.
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    expect(onSuccess).toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('shows a failure toast and does not navigate away when the backend rejects the submission', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn(() => Promise.resolve({ ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) })) as any;
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(<QualificationFormCustomWrapper onBack={onBack} onSuccess={onSuccess} customSubscription="standard" />);
    await flushFakeFormLoad();

    MODULE_TAB_NAMES.forEach((tabName) => {
      const tabBtn = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') })[0];
      fireEvent.click(tabBtn);
      screen.getAllByRole('combobox').forEach((sel) => fireEvent.change(sel, { target: { value: '5' } }));
    });

    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    // Was fire-and-forget: previously this would have shown success and
    // navigated away regardless of the backend response.
    expect(onSuccess).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: /Submit Final Qualification/i })).toBeInTheDocument();
    jest.useRealTimers();
  });

  test('Issue 3: allows submission with optional/missing evidence attachments without blocking', async () => {
    jest.useFakeTimers();
    const onBack = jest.fn();
    const onSuccess = jest.fn();

    renderWithProvider(<QualificationFormCustomWrapper onBack={onBack} onSuccess={onSuccess} />);
    await flushFakeFormLoad();

    // Deliberately skip attachEvidenceToAllTabs() — evidence attachments are 100% optional (Issue 3)
    const tab6 = screen.getAllByRole('button', { name: /Governance & ESG/i })[0];
    fireEvent.click(tab6);

    const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
    fireEvent.click(submitBtn);

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });

    expect(onSuccess).toHaveBeenCalled();
    jest.useRealTimers();
  });

  test('Issue 3: toggles All 6 Modules Single Window view and displays structured tables', async () => {
    renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
    await waitForFormLoaded();

    const singleWindowBtn = screen.getByRole('button', { name: /All 6 Modules/i });
    expect(singleWindowBtn).toBeInTheDocument();
    act(() => {
      fireEvent.click(singleWindowBtn);
    });

    expect(screen.getByText('Viewing All 6 Evaluation Modules')).toBeInTheDocument();
    expect(screen.getAllByText(/Commercial Terms/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Governance & ESG/i).length).toBeGreaterThan(0);
  });

  test('loads the caller\'s own vendor record on mount to attribute the evaluation correctly', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/api\/vendors\/[^/]+$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: { id: 'v-q1', name: 'Real Vendor Co', contactPerson: 'Jane Doe', majorCategory: 'Valves' } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    }) as any;

    render(
      <AppProvider>
        <QualificationFormWithSession />
      </AppProvider>
    );

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith('/api/vendors/vendor%40test.com', expect.objectContaining({ headers: expect.any(Object) }));
    });
  });

  test('handles a failed/network-error vendor record lookup gracefully, falling back to the session identity', async () => {
    jest.useFakeTimers();
    global.fetch = jest.fn((url: string) => {
      if (/\/api\/vendors\/[^/]+$/.test(url)) return Promise.reject(new Error('offline'));
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    }) as any;
    render(
      <AppProvider>
        <QualificationFormWithSession />
      </AppProvider>
    );
    await waitFor(() => expect(screen.getByText(/360-Degree AI Self-Evaluation/i)).toBeInTheDocument());

    // myVendorRecord stays null, so the header and the submitted record both
    // fall back to currentUserSession's orgName/name instead.
    await waitForFormLoaded();
    expect(screen.getByText('Test Vendor Co')).toBeInTheDocument();
    expect(screen.queryByText(/Live AI Capability Rating/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/LEVEL 4/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/Current Module:/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /Governance & ESG/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    jest.useRealTimers();
  });

  test('falls all the way back to "Vendor" when there is no session at all', async () => {
    jest.useFakeTimers();
    // No currentUserSession means loadMyVendorRecord's `if (!email) return`
    // guard fires first (myVendorRecord never even attempts to load), and
    // the name/vendorName/email fallback chains all exhaust down to their
    // final literal — the previous test only ever got as far as orgName.
    authClient.setSession(null, null);
    global.fetch = jest.fn(() => Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) })) as any;

    renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
    expect(screen.getByText('Vendor')).toBeInTheDocument();
    expect(screen.queryByText(/Live AI Capability Rating/i)).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: /Governance & ESG/i })[0]);
    fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));

    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    jest.useRealTimers();
  });

  test('an attached evidence file is shown as attached but not verified', async () => {
    renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
    await waitForFormLoaded();

    expect(screen.getAllByText('No file').length).toBeGreaterThan(0);

    const fileInputs = document.querySelectorAll('input[type="file"]');
    const fileInput = fileInputs[1] as HTMLInputElement;
    const file = new File(['dummy'], 'evidence.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // Attaching a file now immediately triggers auto-scan (Scanning... pill shown, never labelled Verified prematurely).
    expect(screen.getAllByTitle('evidence.pdf').length).toBeGreaterThan(0);
    expect(screen.getAllByText('📄 M1-Q1').length).toBeGreaterThan(0);
    expect(screen.getByText('evidence.pdf')).toBeInTheDocument();
    expect(screen.getAllByText(/Scanning\.\.\./i).length).toBeGreaterThan(0);
    expect(screen.getAllByTitle('Text scan completes in under 1 min').length).toBeGreaterThan(0);
    expect(screen.getByText('Change')).toBeInTheDocument();
  });

  test('opens and closes the detailed report modal', async () => {
    renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
    await waitForFormLoaded();
    const viewReportBtn = screen.getByRole('button', { name: /View Detailed Report/i });
    fireEvent.click(viewReportBtn);
    expect(screen.getByText('Module Breakdown')).toBeInTheDocument();
    const closeBtn = screen.getByRole('button', { name: /Close Report/i });
    fireEvent.click(closeBtn);
    expect(screen.queryByText('Module Breakdown')).not.toBeInTheDocument();
  });

  it('loads previously submitted evaluation on mount, pre-fills responses, and displays banner', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'ev-saved-42',
                overallScore: 88,
                status: 'PREFERRED ENTERPRISE SUPPLIER',
                submissionDate: '2026-12-10T10:00:00.000Z',
                questionBreakdown: [
                  {
                    refId: 'M1-Q1',
                    score: 90,
                    weightedScore: 10,
                    attachmentName: 'saved-iso.pdf',
                    remarks: 'Verified ISO',
                  },
                  {
                    refId: 'M1-Q2',
                  },
                ],
                documents: [{ type: 'Fixed Price Contract (12 Mo)', name: 'Not Provided (Optional)' }],
              },
            ],
          }),
        } as unknown as Response;
      }
      return {
        ok: true,
        json: async () => ({ success: true, data: [] }),
      } as unknown as Response;
    }) as jest.Mock;

    try {
      await act(async () => {
        renderWithProvider(<QualificationFormWithSession />);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('evaluation-loading-skeleton')).not.toBeInTheDocument();
        expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
      });
      expect(screen.queryByText(/Previously Submitted Evaluation:/i)).not.toBeInTheDocument();
      // Stale previous-submission filename absent from active/stored evidenceRun must NOT populate Evidence cell
      expect(screen.queryByTitle('saved-iso.pdf')).not.toBeInTheDocument();
      expect(screen.getAllByText('No file').length).toBeGreaterThan(0);
      expect(screen.queryByText('Waiting to Check')).not.toBeInTheDocument();
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('supports adding/removing files and running Scan & Match (success and error paths)', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes('/api/evaluations/analyze-documents')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_scan_1',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 50,
              indicator_score_found_only: 80,
              evidence_coverage_pct: 50,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: false,
              criteria_results: [],
              uploaded_documents: [],
            },
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations')) {
        return { ok: true, json: async () => ({ success: true, data: { id: 'ev-new' } }) } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();

      const multiInput = document.querySelectorAll('input[type="file"]')[0] as HTMLInputElement;
      const pdfFile = new File(['ISO 9001'], 'iso_cert.pdf', { type: 'application/pdf' });
      const txtFile = new File(['Net 60'], 'terms.txt', { type: 'text/plain' });

      // Add files including duplicate — compact chips show 📄 File 1 / 📄 File 2 with full names on title/aria-label
      fireEvent.change(multiInput, { target: { files: [pdfFile, txtFile, pdfFile] } });
      expect(screen.getByTitle('iso_cert.pdf')).toBeInTheDocument();
      expect(screen.getByTitle('terms.txt')).toBeInTheDocument();
      expect(screen.getByText('📄 File 1')).toBeInTheDocument();
      expect(screen.getByText('📄 File 2')).toBeInTheDocument();

      // Remove one file
      fireEvent.click(screen.getByLabelText('Remove terms.txt'));
      expect(screen.queryByTitle('terms.txt')).not.toBeInTheDocument();

      // Adding files auto-triggers Scan & Match; wait for compact Document Check Summary (no duplicate Uploaded Files list)
      await waitFor(() => {
        expect(screen.getByText(/Document Check Summary/i)).toBeInTheDocument();
        expect(screen.getByTestId('compact-summary-row')).toBeInTheDocument();
        expect(screen.queryByText(/Uploaded Files/i)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: /Scan & Match Documents/i })).not.toBeDisabled();
      });

      // Trigger error path on next scan (both explicit error and manual_review_required=true)
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 500,
        json: async () => ({ success: false, error: 'Analysis failed' }),
      });
      fireEvent.click(screen.getByRole('button', { name: /Scan & Match Documents/i }));
      await waitFor(() => {
        expect(screen.getByText(/Analysis failed/i)).toBeInTheDocument();
      });

      // Success with manual_review_required: true warning toast
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            run_id: 'run_scan_warn',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'mock',
            threshold_config_version: 'v1.0',
            identity_status: 'MISMATCH',
            verified_overall_score: 20,
            indicator_score_found_only: 40,
            evidence_coverage_pct: 25,
            status: 'DISQUALIFIED SUPPLIER',
            contradiction_count: 1,
            conflict_count: 0,
            security_flags: [],
            manual_review_required: true,
            criteria_results: [],
            uploaded_documents: [],
          },
        }),
      });
      fireEvent.click(screen.getByRole('button', { name: /Scan & Match Documents/i }));
      await waitFor(() => {
        expect(screen.getByText('1 Mismatch')).toBeInTheDocument();
      });
      // Compact summary strip omits identity pill and Rules v1.0 pill
      expect(screen.queryByText('Wrong Company')).not.toBeInTheDocument();
      expect(screen.queryByText('Rules v1.0')).not.toBeInTheDocument();

      // Submit evaluation with linked run_id
      const submitBtn = screen.getByRole('button', { name: /Submit Final Qualification/i });
      fireEvent.click(submitBtn);
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalled();
      });
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('previews queued top-panel files (inline PDF and download fallback) and revokes object URLs on remove/unmount', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origOpen = window.open;
    const mockCreate = jest.fn(() => 'blob:mock-url');
    const mockRevoke = jest.fn();
    const mockOpen = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: mockCreate, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: mockRevoke, configurable: true, writable: true });
    window.open = mockOpen;

    try {
      const { unmount } = renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();
      const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      const pdfFile = new File(['%PDF-1.4'], 'cert.pdf', { type: 'application/pdf' });
      const txtFile = new File(['notes'], 'notes.txt', { type: 'text/plain' });

      fireEvent.change(fileInput, { target: { files: [pdfFile, txtFile] } });
      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'View cert.pdf' })).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'View notes.txt' })).toBeInTheDocument();
      });

      // PDF opens inline via window.open
      fireEvent.click(screen.getByRole('button', { name: 'View cert.pdf' }));
      expect(mockCreate).toHaveBeenCalledWith(pdfFile);
      expect(mockOpen).toHaveBeenCalledWith('blob:mock-url', '_blank', 'noopener,noreferrer');

      // Non-inline TXT triggers download fallback
      const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      fireEvent.click(screen.getByRole('button', { name: 'View notes.txt' }));
      expect(clickSpy).toHaveBeenCalled();
      clickSpy.mockRestore();

      // Remove revokes object URL
      fireEvent.click(screen.getByRole('button', { name: 'Remove cert.pdf' }));
      expect(mockRevoke).toHaveBeenCalledWith('blob:mock-url');

      unmount();
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true, writable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevokeObjectURL, configurable: true, writable: true });
      window.open = origOpen;
    }
  });

  it('previews per-row attached files via local blob and stored evaluation document endpoint', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    const origOpen = window.open;
    const origFetch = global.fetch;
    const mockCreate = jest.fn(() => 'blob:row-url');
    const mockRevoke = jest.fn();
    const mockOpen = jest.fn();
    Object.defineProperty(URL, 'createObjectURL', { value: mockCreate, configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: mockRevoke, configurable: true, writable: true });
    window.open = mockOpen;

    try {
      const QualificationFormWithSession = () => {
        const { setCurrentUserSession } = useApp();
        React.useEffect(() => {
          setCurrentUserSession({
            id: 'u-row-1',
            name: 'Vendor User',
            email: 'vendor@apex.test',
            role: 'vendor',
            orgId: 'org-row-1',
            orgName: 'Apex Test',
          });
        }, [setCurrentUserSession]);
        return <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />;
      };

      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'ev-row-1',
                  overallScore: 46,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-23T10:00:00.000Z',
                  questionBreakdown: [{ refId: 'M1-Q1', score: 5, weightedScore: 6.25, attachmentName: 'stored.pdf', remarks: '' }],
                  documents: [{ id: 'd1', type: 'Commercial Payment Terms', name: 'stored.pdf', uploadDate: '2026-12-23', verified: false, status: 'Pending Review' }],
                  evidenceRun: {
                    run_id: 'run_row_saved',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'mock',
                    threshold_config_version: 'v1.0',
                    identity_status: 'MATCHED',
                    verified_overall_score: 0,
                    indicator_score_found_only: null,
                    evidence_coverage_pct: 0,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: false,
                    criteria_results: [],
                    uploaded_documents: [
                      { doc_id: 'doc_stored_1', filename: 'stored.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                    ],
                  },
                },
                {
                  id: 'ev-row-0',
                  overallScore: 11,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-22T10:00:00.000Z',
                  questionBreakdown: [],
                  documents: [],
                },
              ],
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations/analyze-documents')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_row_1',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                verified_overall_score: 50,
                indicator_score_found_only: 50,
                evidence_coverage_pct: 50,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [],
                uploaded_documents: [
                  { doc_id: 'doc_stored_1', filename: 'stored.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (target.includes('/documents/doc_stored_1')) {
          return {
            ok: true,
            headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : 'inline; filename="stored.pdf"') },
            blob: async () => new Blob(['%PDF-1.4'], { type: 'application/pdf' }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      await act(async () => {
        renderWithProvider(<QualificationFormWithSession />);
      });
      await waitFor(() => {
        expect(screen.getByTitle('stored.pdf')).toBeInTheDocument();
      });

      // Adding scan.pdf auto-triggers analysis so analysisRun.uploaded_documents populates with stored.pdf
      const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      fireEvent.change(fileInput, { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } });

      await waitFor(() => {
        expect(screen.getByRole('button', { name: 'View stored.pdf' })).toBeInTheDocument();
      });

      // Click View on per-row stored.pdf -> fetches blob & opens inline
      fireEvent.click(screen.getByRole('button', { name: 'View stored.pdf' }));
      await waitFor(() => {
        expect(mockOpen).toHaveBeenCalledWith('blob:row-url', '_blank', 'noopener,noreferrer');
      });

      // Second click on same queued file reuses cached objectUrl (no extra createObjectURL call)
      const beforeCalls = mockCreate.mock.calls.length;
      const scanBtn = screen.getByRole('button', { name: 'View scan.pdf' });
      fireEvent.click(scanBtn);
      fireEvent.click(scanBtn);
      expect(mockCreate.mock.calls.length).toBe(beforeCalls + 1);

      // Attach a matching local file to M1-Q1 row and click View -> local preview branch
      fireEvent.click(screen.getByRole('button', { name: 'View stored.pdf' }));
      await waitFor(() => {
        expect(mockOpen).toHaveBeenCalled();
      });

      // Simulate stored doc preview returning non-inline TXT -> download fallback + error branch
      const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'text/plain' : 'attachment; filename="stored.txt"') },
        blob: async () => new Blob(['hi'], { type: 'text/plain' }),
      });
      fireEvent.click(screen.getByRole('button', { name: 'View stored.pdf' }));
      await waitFor(() => {
        expect(clickSpy).toHaveBeenCalled();
      });
      clickSpy.mockRestore();

      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: false,
        status: 403,
        json: async () => ({ error: 'Forbidden preview' }),
      });
      const fetchCallsBeforeErr = (global.fetch as jest.Mock).mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'View stored.pdf' }));
      await waitFor(() => {
        expect((global.fetch as jest.Mock).mock.calls.length).toBeGreaterThan(fetchCallsBeforeErr);
      });

      // Empty file.type with .pdf extension still opens inline; attaching matching local file previews locally
      const pdfNoMime = new File(['%PDF'], 'stored.pdf', { type: '' });
      fireEvent.change(fileInput, { target: { files: [pdfNoMime] } });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: 'View stored.pdf' }).length).toBeGreaterThan(1);
      });
      const rowViewBtns = screen.getAllByRole('button', { name: 'View stored.pdf' });
      fireEvent.click(rowViewBtns[rowViewBtns.length - 1]);
      expect(mockOpen).toHaveBeenCalled();

      // When URL.createObjectURL is unavailable, handlePreviewLocalFile safely returns
      Object.defineProperty(URL, 'createObjectURL', { value: undefined, configurable: true, writable: true });
      fireEvent.click(rowViewBtns[0]);
      Object.defineProperty(URL, 'createObjectURL', { value: mockCreate, configurable: true, writable: true });
    } finally {
      Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true, writable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevokeObjectURL, configurable: true, writable: true });
      window.open = origOpen;
      global.fetch = origFetch;
    }
  });

  it('shows loading skeleton (never flashes 11%) while GET /api/evaluations is pending, then shows 0 / 5.0 verified for unverified rows', async () => {
    const origFetch = global.fetch;
    let resolveEvals!: (val: Response) => void;
    const pendingEvals = new Promise<Response>((resolve) => {
      resolveEvals = resolve;
    });

    global.fetch = jest.fn((url: RequestInfo | URL) => {
      if (String(url).includes('/api/evaluations?limit=')) return pendingEvals;
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response);
    }) as jest.Mock;

    try {
      renderWithProvider(<QualificationFormWithSession />);
      // Must show loading skeleton and NEVER flash default 11%
      expect(screen.getByTestId('evaluation-loading-skeleton')).toBeInTheDocument();
      expect(screen.queryByTestId('banner-verified-score')).not.toBeInTheDocument();

      await act(async () => {
        resolveEvals({
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'ev-46',
                overallScore: 46,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-23T13:01:53.000Z',
                questionBreakdown: [{ refId: 'M1-Q1', score: 5, weightedScore: 6.25, attachmentName: '', remarks: '' }],
                documents: [],
              },
            ],
          }),
        } as unknown as Response);
      });

      await waitFor(() => {
        expect(screen.queryByTestId('evaluation-loading-skeleton')).not.toBeInTheDocument();
        expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
      });
      expect(screen.queryByText(/Previously Submitted Evaluation:/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/DISQUALIFIED SUPPLIER/i)).not.toBeInTheDocument();
      // Verified score is 0% (unscanned); "Your Selection: X% (not checked)" banner text is removed for all vendors
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      expect(screen.queryByTestId('banner-self-claim-score')).not.toBeInTheDocument();
      expect(screen.queryByText(/Your Selection:\s*\d+%\s*\(not checked\)/i)).not.toBeInTheDocument();
      // Descriptive subtitle paragraph removed
      expect(screen.queryByText(/Complete your 360° AI Self-Evaluation/i)).not.toBeInTheDocument();
      expect(screen.getAllByText(/0 \/ 6\.25/i).length).toBeGreaterThan(0);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('opens reused JUSTIFICATION REMARKS popover, commits multiline edits on Done, and displays verified/rejected/pending score states', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/evaluations/analyze-documents')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_grid_1',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 6.25,
              indicator_score_found_only: 100,
              evidence_coverage_pct: 4.17,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 1,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: 'M1-Q1',
                  module: 'M1',
                  raw_score: 5,
                  weighted_score: 6.25,
                  match_status: 'VERIFIED_MATCH',
                  confidence: 'HIGH',
                  evidence_quote: 'Net 60 days payment terms agreed.',
                  quote_verified: true,
                  reasoning: 'Matched contract.',
                  is_contradiction: false,
                },
                {
                  ref_id: 'M1-Q2',
                  module: 'M1',
                  raw_score: null,
                  weighted_score: 0,
                  match_status: 'IRRELEVANT_DOCUMENT',
                  confidence: 'LOW',
                  evidence_quote: null,
                  quote_verified: false,
                  reasoning: "Uploaded file 'offer.pdf' does not contain evidence for M1-Q2.",
                  is_contradiction: true,
                },
              ],
              uploaded_documents: [
                { doc_id: 'd_m1', filename: 'terms.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
              ],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const ToastProbe = () => {
        const { toastMessage } = useApp();
        return toastMessage ? <div data-testid="toast-probe">{toastMessage.title}: {toastMessage.description}</div> : null;
      };
      renderWithProvider(
        <>
          <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />
          <ToastProbe />
        </>
      );
      await waitForFormLoaded();

      // Open reused ExpandableCellInput popover for M1-Q1 Remarks
      const remarkInputs = screen.getAllByPlaceholderText('Add remark...');
      fireEvent.click(remarkInputs[0]);
      const expandedTextarea = screen.getByRole('textbox', { name: 'JUSTIFICATION REMARKS (expanded)' });
      fireEvent.change(expandedTextarea, { target: { value: 'Line 1: Net 60\nLine 2: Signed addendum' } });
      fireEvent.click(screen.getByRole('button', { name: /Done/i }));
      expect(screen.queryByTestId('expanded-cell-popover')).not.toBeInTheDocument();
      // Native <input type="text"> strips newlines in closed view; reopening confirms multiline state preserved
      expect((remarkInputs[0] as HTMLInputElement).value).toBe('Line 1: Net 60Line 2: Signed addendum');
      fireEvent.click(remarkInputs[0]);
      expect((screen.getByRole('textbox', { name: 'JUSTIFICATION REMARKS (expanded)' }) as HTMLTextAreaElement).value).toBe(
        'Line 1: Net 60\nLine 2: Signed addendum'
      );
      fireEvent.click(screen.getByRole('button', { name: /Done/i }));

      // Select matching Net 60+ (5) on M1-Q1 so uncapped proof (5 -> +6.25 / 6.25) is awarded
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '5' } });
      // Attach files on M1-Q1 and M1-Q2 so badges render Verified / Rejected cleanly after scan
      const fileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF'], 'terms.pdf', { type: 'application/pdf' })] } });
      fireEvent.change(fileInputs[2], { target: { files: [new File(['%PDF'], 'offer.pdf', { type: 'application/pdf' })] } });

      await waitFor(() => {
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('6%');
      });
      expect(screen.getByText('+6.25 / 6.25')).toBeInTheDocument();
      expect(screen.getByText('Verified · 100% Match')).toBeInTheDocument();
      expect(screen.queryByText(/Differs from Answer/i)).not.toBeInTheDocument();
      expect(screen.getAllByText('Unrelated File').length).toBeGreaterThan(0);

      // Re-scan with verified criteria summing to 85% (override unrestricted) to cover emerald banner threshold + override branch in liveAnalysisRun
      const highOverrideCriteria = [
        { ref_id: 'M1-Q1', module: 'M1', max_weight: 6.25 },
        { ref_id: 'M1-Q2', module: 'M1', max_weight: 6.25 },
        { ref_id: 'M1-Q3', module: 'M1', max_weight: 6.25 },
        { ref_id: 'M1-Q4', module: 'M1', max_weight: 6.25 },
        { ref_id: 'M3-Q1', module: 'M3', max_weight: 5 },
        { ref_id: 'M3-Q2', module: 'M3', max_weight: 5 },
        { ref_id: 'M3-Q3', module: 'M3', max_weight: 5 },
        { ref_id: 'M3-Q4', module: 'M3', max_weight: 5 },
        { ref_id: 'M4-Q1', module: 'M4', max_weight: 5 },
        { ref_id: 'M4-Q2', module: 'M4', max_weight: 5 },
        { ref_id: 'M4-Q3', module: 'M4', max_weight: 5 },
        { ref_id: 'M4-Q4', module: 'M4', max_weight: 5 },
        { ref_id: 'M5-Q1', module: 'M5', max_weight: 2.5 },
        { ref_id: 'M5-Q2', module: 'M5', max_weight: 2.5 },
        { ref_id: 'M5-Q3', module: 'M5', max_weight: 2.5 },
        { ref_id: 'M5-Q4', module: 'M5', max_weight: 2.5 },
        { ref_id: 'M6-Q1', module: 'M6', max_weight: 2.5 },
        { ref_id: 'M6-Q2', module: 'M6', max_weight: 2.5 },
        { ref_id: 'M6-Q3', module: 'M6', max_weight: 2.5 },
        { ref_id: 'M6-Q4', module: 'M6', max_weight: 2.5 },
      ].map((c) => ({
        ...c,
        raw_score: 5,
        weighted_score: c.max_weight,
        match_status: 'VERIFIED_MATCH',
        confidence: 'HIGH',
        evidence_quote: null,
        quote_verified: true,
        reasoning: '',
        is_contradiction: false,
        override: {
          overridden_score: 5,
          overridden_by: 'admin@procucev.com',
          override_reason: 'Executive approval',
          overridden_at: '2026-12-29T10:00:00Z',
        },
      }));
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            run_id: 'run_grid_high',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'mock',
            threshold_config_version: 'v1.0',
            identity_status: 'MATCHED',
            verified_overall_score: 85,
            indicator_score_found_only: 100,
            evidence_coverage_pct: 83.33,
            status: 'PREFERRED ENTERPRISE SUPPLIER',
            contradiction_count: 0,
            conflict_count: 0,
            security_flags: [],
            manual_review_required: false,
            criteria_results: highOverrideCriteria,
            uploaded_documents: [],
          },
        }),
      });
      fireEvent.click(screen.getByRole('button', { name: /Scan & Match Documents/i }));
      await waitFor(() => {
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('85%');
      });
    } finally {
      global.fetch = origFetch;
    }
  });

  it('auto-scans immediately on row Attach with target_ref_id, drops stale rapid replacement responses, and preserves multi-row run_ids on submit', async () => {
    const origFetch = global.fetch;
    let resolveFirst!: (val: unknown) => void;
    let callCount = 0;
    const submittedPayloads: Array<Record<string, unknown>> = [];
    const seenTargetRefs: string[] = [];

    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/evaluations/analyze-documents')) {
        callCount += 1;
        const fd = init?.body as FormData;
        const ref = String(fd?.get?.('target_ref_id') || '');
        seenTargetRefs.push(ref);
        if (callCount === 1) {
          // Slow first scan on M1-Q1 (will be superseded by rapid replacement)
          return new Promise((resolve) => {
            resolveFirst = resolve;
          }) as unknown as Promise<Response>;
        }
        if (ref === 'M1-Q1') {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_m1q1_new',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                verified_overall_score: 5,
                indicator_score_found_only: 80,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 1,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: true,
                criteria_results: [
                  {
                    ref_id: 'M1-Q1',
                    module: 'M1',
                    raw_score: 4,
                    weighted_score: 5,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    evidence_quote: 'Net 30 Days',
                    quote_verified: true,
                    reasoning: 'Matched Net 30',
                    is_contradiction: true,
                  },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_1_new', filename: '01_M1-Q1_Payment_Terms.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_m1q2',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: 'M1-Q2',
                  module: 'M1',
                  raw_score: null,
                  weighted_score: 0,
                  match_status: 'EMPTY_FILE',
                  confidence: 'LOW',
                  evidence_quote: null,
                  quote_verified: false,
                  reasoning: "File 'zero.pdf' is empty (0 bytes).",
                  is_contradiction: false,
                },
              ],
              uploaded_documents: [
                { doc_id: 'doc_2', filename: 'zero.pdf', mime_type: 'application/pdf', size_bytes: 0, storage_provider: 'unavailable', storage_available: false },
              ],
            },
          }),
        } as unknown as Response;
      }
      if (target === '/api/evaluations' && init?.method === 'POST') {
        submittedPayloads.push(JSON.parse(String(init.body || '{}')));
        return {
          ok: false,
          status: 409,
          json: async () => ({ success: false, error: 'Analysis run already linked to another evaluation.' }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const ToastProbe = () => {
        const { toastMessage } = useApp();
        return toastMessage ? <div data-testid="toast-probe">{toastMessage.title}: {toastMessage.description}</div> : null;
      };
      renderWithProvider(
        <>
          <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />
          <ToastProbe />
        </>
      );
      await waitForFormLoaded();

      // Select matching Net 30 (4) on M1-Q1 so verified raw 4 scores +5.00 / 6.25
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '4' } });
      const fileInputs = document.querySelectorAll('input[type="file"]');
      // Trigger first scan on M1-Q1 and wait until the request is actually in flight
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF'], 'blank.pdf', { type: 'application/pdf' })] } });
      expect(screen.getAllByText(/Scanning\.\.\./i).length).toBeGreaterThan(0);
      await waitFor(() => {
        expect(callCount).toBe(1);
      });

      // Immediately replace M1-Q1 file before first scan resolves
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF Net 30'], '01_M1-Q1_Payment_Terms.pdf', { type: 'application/pdf' })] } });
      // Also attach empty file on M1-Q2
      fireEvent.change(fileInputs[2], { target: { files: [new File([], 'zero.pdf', { type: 'application/pdf' })] } });

      // Now resolve stale first scan with EMPTY_FILE — must be ignored!
      resolveFirst({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            run_id: 'run_stale',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'mock',
            threshold_config_version: 'v1.0',
            identity_status: 'NOT_FOUND_IN_DOC',
            verified_overall_score: 0,
            indicator_score_found_only: null,
            evidence_coverage_pct: 0,
            status: 'DISQUALIFIED SUPPLIER',
            contradiction_count: 0,
            conflict_count: 0,
            security_flags: [],
            manual_review_required: true,
            criteria_results: [
              { ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'EMPTY_FILE', confidence: 'LOW', reasoning: 'Stale empty', is_contradiction: false },
            ],
            uploaded_documents: [],
          },
        }),
      });

      await waitFor(() => {
        expect(screen.getByText('+5.00 / 6.25')).toBeInTheDocument();
        expect(screen.getByText('Empty File')).toBeInTheDocument();
      });
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('5%');
      expect(seenTargetRefs).toContain('M1-Q1');
      expect(seenTargetRefs).toContain('M1-Q2');

      // Submit sends BOTH run_ids and surfaces readable backend error on 409
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(submittedPayloads.length).toBe(1);
        expect(screen.getByTestId('toast-probe')).toHaveTextContent(/Analysis run already linked to another evaluation/i);
      });
      expect(submittedPayloads[0].run_ids).toEqual(['run_m1q1_new', 'run_m1q2']);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('transitions failed row auto-scan to Error · Retry and recovers cleanly when Retry is clicked', async () => {
    const origFetch = global.fetch;
    let attempt = 0;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/evaluations/analyze-documents')) {
        attempt += 1;
        if (attempt === 1) {
          return {
            ok: false,
            status: 500,
            json: async () => ({ success: false, error: 'Temporary scan failure' }),
          } as unknown as Response;
        }
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_retry_ok',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: 'M1-Q1',
                  module: 'M1',
                  raw_score: null,
                  weighted_score: 0,
                  match_status: 'OCR_REQUIRED',
                  confidence: 'LOW',
                  reasoning: 'No readable text found in file.',
                  is_contradiction: false,
                },
              ],
              uploaded_documents: [],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();

      const fileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } });

      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /Error · Retry/i }).length).toBeGreaterThan(0);
      });
      expect(screen.getByText(/Temporary scan failure/i)).toBeInTheDocument();

      // Click Retry on Evidence cell button
      fireEvent.click(screen.getAllByRole('button', { name: /Error · Retry/i })[0]);
      await waitFor(() => {
        expect(screen.getByText('No Readable Text')).toBeInTheDocument();
      });

      // Trigger Error · Retry on M1-Q2 as well (Evidence cell ONLY; Score cell stays clean 0 / 6.25)
      attempt = 0;
      fireEvent.change(fileInputs[2], { target: { files: [new File(['%PDF'], 'scan2.pdf', { type: 'application/pdf' })] } });
      await waitFor(() => {
        expect(screen.getAllByRole('button', { name: /Error · Retry/i }).length).toBe(1);
      });
      fireEvent.click(screen.getAllByRole('button', { name: /Error · Retry/i })[0]);
      await waitFor(() => {
        expect(screen.queryByRole('button', { name: /Error · Retry/i })).not.toBeInTheDocument();
      });

      // Top Add Files auto-scan merges with previous row run (covers mergeAnalysisRuns non-targetRefId & document_id/filename keys)
      (global.fetch as jest.Mock).mockResolvedValueOnce({
        ok: true,
        json: async () => ({
          success: true,
          data: {
            run_id: 'run_top_merge',
            rubric_version: 'v1.0',
            prompt_version: 'v2.0',
            model_id: 'mock',
            threshold_config_version: 'v1.0',
            identity_status: 'MATCHED',
            verified_overall_score: 0,
            indicator_score_found_only: null,
            evidence_coverage_pct: 0,
            status: 'DISQUALIFIED SUPPLIER',
            contradiction_count: 0,
            conflict_count: 0,
            security_flags: ['flag-1'],
            manual_review_required: false,
            criteria_results: [
              { ref_id: 'M1-Q1', module: 'M1', raw_score: null, weighted_score: 0, match_status: 'NOT_FOUND', confidence: 'LOW', reasoning: '', is_contradiction: false },
              { ref_id: 'M1-Q3', module: 'M1', raw_score: 5, weighted_score: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', evidence_quote: 'DDP included', quote_verified: true, reasoning: 'ok', is_contradiction: false },
            ],
            uploaded_documents: [
              { document_id: 'doc_top_merge', filename: 'top.pdf', mime_type: 'application/pdf', size_bytes: 50, storage_provider: 'r2', storage_available: true },
              { filename: 'fallback_name_only.pdf', mime_type: 'application/pdf', size_bytes: 20, storage_provider: 'unavailable', storage_available: false },
            ],
          },
        }),
      });
      // Select matching option on M1-Q3 (5); unlinked top-merge criterion scores 0%
      fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: '5' } });
      const multiInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      fireEvent.change(multiInput, { target: { files: [new File(['%PDF'], 'top.pdf', { type: 'application/pdf' })] } });
      await waitFor(() => {
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      });
    } finally {
      global.fetch = origFetch;
    }
  });

  it('handles legacy evaluations with missing submissionDate, equal-timestamp tie-breaks, and Not Provided (Optional) docs', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'ev-tie-b',
                overallScore: 0,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '',
                questionBreakdown: [{ refId: 'M1-Q1', score: 2, weightedScore: 2.5, attachmentName: '', remarks: '' }],
                documents: [{ id: 'd-opt', type: 'Commercial Payment Terms', name: 'Not Provided (Optional)', uploadDate: '', verified: false, status: 'Missing' }],
              },
              {
                id: 'ev-tie-a',
                overallScore: 0,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '',
                questionBreakdown: [],
                documents: [],
              },
            ],
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const LegacySessionForm = () => {
        const { setCurrentUserSession } = useApp();
        React.useEffect(() => {
          setCurrentUserSession({
            id: 'u-legacy',
            name: 'Legacy Vendor',
            email: 'legacy@apex.test',
            role: 'vendor',
            orgId: 'org-legacy',
            orgName: 'Legacy Org',
          });
        }, [setCurrentUserSession]);
        return <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />;
      };
      renderWithProvider(<LegacySessionForm />);
      await waitFor(() => {
        expect(screen.queryByTestId('evaluation-loading-skeleton')).not.toBeInTheDocument();
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      });
      expect(screen.queryByText(/Previously Submitted Evaluation:/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId('banner-submission-timestamp')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('displays Rejected: Wrong Doc (0 / 6.25) for buyer RFQ and does not falsely mark prior-submission rows Rejected: No match', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'ev-prior',
                overallScore: 0,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-23T10:00:00Z',
                questionBreakdown: [
                  { refId: 'M1-Q1', score: 5, weightedScore: 6.25, attachmentName: '01_M1-Q1.pdf', remarks: '' },
                  { refId: 'M1-Q2', score: 5, weightedScore: 6.25, attachmentName: '02_M1-Q2.pdf', remarks: '' },
                ],
                documents: [],
              },
            ],
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations/analyze-documents')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_rfq_wrong_type',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 1,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: 'M1-Q1',
                  module: 'M1',
                  raw_score: null,
                  weighted_score: 0,
                  match_status: 'WRONG_DOCUMENT_TYPE',
                  confidence: 'LOW',
                  document_id: 'doc_rfq',
                  filename: 'rfq_04_8items_diff_cat.pdf',
                  reasoning: "Uploaded file 'rfq_04_8items_diff_cat.pdf' is a buyer RFQ/request document, not vendor qualification evidence.",
                  is_contradiction: true,
                },
                {
                  ref_id: 'M1-Q2',
                  module: 'M1',
                  raw_score: null,
                  weighted_score: 0,
                  match_status: 'NOT_FOUND',
                  confidence: 'LOW',
                  reasoning: '',
                  is_contradiction: false,
                },
              ],
              uploaded_documents: [
                { doc_id: 'doc_rfq', filename: 'rfq_04_8items_diff_cat.pdf', mime_type: 'application/pdf', size_bytes: 200, storage_provider: 'r2', storage_available: true },
              ],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const SessionForm = () => {
        const { setCurrentUserSession } = useApp();
        React.useEffect(() => {
          setCurrentUserSession({
            id: 'u-rfq',
            name: 'Veera Vendor',
            email: 'veera@apex.test',
            role: 'vendor',
            orgId: 'org-veera',
            orgName: 'Veera Solutions Pvt LTD',
          });
        }, [setCurrentUserSession]);
        return <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />;
      };
      renderWithProvider(<SessionForm />);
      await waitFor(() => {
        expect(screen.queryByTestId('evaluation-loading-skeleton')).not.toBeInTheDocument();
        expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
      });
      expect(screen.queryByText(/Previously Submitted Evaluation:/i)).not.toBeInTheDocument();
      // Stale previous-submission filename (not in active queue or evidenceRun) stays clean No file
      expect(screen.queryByTitle('02_M1-Q2.pdf')).not.toBeInTheDocument();

      const table = document.querySelector('table');
      expect(table).toHaveClass('table-fixed');
      expect(table?.parentElement).toHaveClass('overflow-hidden');

      const fileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(fileInputs[1], {
        target: { files: [new File(['%PDF RFQ'], 'rfq_04_8items_diff_cat.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Wrong File Type')).toBeInTheDocument();
      });
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      // No stale Waiting to Check and no false No Proof Found on Row 2
      expect(screen.queryByText('No Proof Found')).not.toBeInTheDocument();
      expect(screen.queryByText('Waiting to Check')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('recomputes Avg. on Matched Files (93.3%) across 3 merged verified rows, keeps Name Matched aggregate, preserves doc_types/identity_by_doc_id, and supports chip download', async () => {
    const origCreateObjectURL = URL.createObjectURL;
    const origRevokeObjectURL = URL.revokeObjectURL;
    Object.defineProperty(URL, 'createObjectURL', { value: jest.fn(() => 'blob:dl'), configurable: true, writable: true });
    Object.defineProperty(URL, 'revokeObjectURL', { value: jest.fn(), configurable: true, writable: true });
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    const origFetch = global.fetch;
    let scanIdx = 0;

    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes('/documents/doc_q1?download=1')) {
        return {
          ok: true,
          headers: { get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/pdf' : 'attachment; filename="01_M1-Q1_Payment.pdf"') },
          blob: async () => new Blob(['%PDF'], { type: 'application/pdf' }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations/analyze-documents')) {
        scanIdx += 1;
        if (scanIdx === 1) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_m1',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'PARTIAL_MATCH',
                doc_types: { doc_q1: 'VENDOR_POLICY' },
                identity_by_doc_id: { doc_q1: 'PARTIAL_MATCH' },
                verified_overall_score: 5,
                indicator_score_found_only: 80,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  { ref_id: 'M1-Q1', module: 'M1', raw_score: 4, weighted_score: 5, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', document_id: 'doc_q1', filename: '01_M1-Q1_Payment.pdf', is_contradiction: false, reasoning: 'ok' },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_q1', filename: '01_M1-Q1_Payment.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (scanIdx === 2) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_m2',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'PARTIAL_MATCH',
                doc_types: { doc_q2: 'SIGNED_MSA' },
                identity_by_doc_id: { doc_q2: 'PARTIAL_MATCH' },
                verified_overall_score: 6.25,
                indicator_score_found_only: 100,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  { ref_id: 'M1-Q2', module: 'M1', raw_score: 5, weighted_score: 6.25, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', document_id: 'doc_q2', filename: '02_M1-Q2_Fixed.pdf', is_contradiction: false, reasoning: 'ok' },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_q2', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (scanIdx === 3) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_m3',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'PARTIAL_MATCH',
                doc_types: { doc_q3: 'VENDOR_POLICY' },
                identity_by_doc_id: { doc_q3: 'PARTIAL_MATCH' },
                verified_overall_score: 6.25,
                indicator_score_found_only: 100,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  { ref_id: 'M1-Q3', module: 'M1', raw_score: 5, weighted_score: 6.25, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', document_id: 'doc_q3', filename: '03_M1-Q3_DDP.pdf', is_contradiction: false, reasoning: 'ok' },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_q3', filename: '03_M1-Q3_DDP.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        // 4th scan is a blank/unmatched PDF (NOT_FOUND_IN_DOC, indicator_score_found_only: null)
        // Must NOT wipe out 93.3% or overwrite aggregate Name Matched badge!
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_m4_blank',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              doc_types: { doc_q4: 'UNKNOWN' },
              identity_by_doc_id: { doc_q4: 'NOT_FOUND_IN_DOC' },
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                { ref_id: 'M1-Q4', module: 'M1', raw_score: null, weighted_score: 0, max_weight: 6.25, match_status: 'OCR_REQUIRED', confidence: 'LOW', document_id: 'doc_q4', filename: 'blank_q4.pdf', is_contradiction: false, reasoning: 'No readable text' },
              ],
              uploaded_documents: [
                { doc_id: 'doc_q4', filename: 'blank_q4.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
              ],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();

      // Select matching Compliance Options (4, 5, 5) on M1-Q1..M1-Q3 so proof scores 93.3% (17.5%)
      const m1Selects = screen.getAllByRole('combobox');
      fireEvent.change(m1Selects[0], { target: { value: '4' } });
      fireEvent.change(m1Selects[1], { target: { value: '5' } });
      fireEvent.change(m1Selects[2], { target: { value: '5' } });
      const fileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF 1'], '01_M1-Q1_Payment.pdf', { type: 'application/pdf' })] } });
      fireEvent.change(fileInputs[2], { target: { files: [new File(['%PDF 2'], '02_M1-Q2_Fixed.pdf', { type: 'application/pdf' })] } });
      fireEvent.change(fileInputs[3], { target: { files: [new File(['%PDF 3'], '03_M1-Q3_DDP.pdf', { type: 'application/pdf' })] } });
      fireEvent.change(fileInputs[4], { target: { files: [new File(['%PDF 4'], 'blank_q4.pdf', { type: 'application/pdf' })] } });

      await waitFor(() => {
        expect(screen.getByText('93.3%')).toBeInTheDocument();
        expect(screen.getByText('17.5%')).toBeInTheDocument();
        expect(screen.getByText('No Readable Text')).toBeInTheDocument();
      });
      // Compact summary strip hides identity pill and Rules v1.0 pill
      expect(screen.queryByText('Name Matched')).not.toBeInTheDocument();
      expect(screen.queryByText('Rules v1.0')).not.toBeInTheDocument();
      // Score column stays compact (no duplicated Rejected / Waiting to Check text)
      expect(screen.queryByText(/· Rejected/)).not.toBeInTheDocument();
      expect(screen.queryByText(/· Waiting to Check/)).not.toBeInTheDocument();

      // Top upload chip keeps compact "📄 M1-Q1", table Evidence column renders actual filename
      expect(screen.getByText('📄 M1-Q1')).toBeInTheDocument();
      expect(screen.getByText('01_M1-Q1_Payment.pdf')).toBeInTheDocument();
      expect(screen.getByText('02_M1-Q2_Fixed.pdf')).toBeInTheDocument();
      expect(screen.getByText('03_M1-Q3_DDP.pdf')).toBeInTheDocument();
      // Verified · <pct>% Match replaces Differs from Answer / plain Verified
      expect(screen.getByText('Verified · 80% Match')).toBeInTheDocument();
      expect(screen.getAllByText('Verified · 100% Match').length).toBeGreaterThanOrEqual(2);
      expect(screen.queryByText(/Differs from Answer/i)).not.toBeInTheDocument();

      // Download button inside top upload chip triggers download=1 fetch
      fireEvent.click(screen.getByRole('button', { name: 'Download 01_M1-Q1_Payment.pdf' }));
      await waitFor(() => {
        expect(global.fetch).toHaveBeenCalledWith(
          expect.stringContaining('/documents/doc_q1?download=1'),
          expect.anything()
        );
      });
      expect(clickSpy).toHaveBeenCalled();
      expect(screen.queryByText(/Uploaded Files/i)).not.toBeInTheDocument();
    } finally {
      clickSpy.mockRestore();
      Object.defineProperty(URL, 'createObjectURL', { value: origCreateObjectURL, configurable: true, writable: true });
      Object.defineProperty(URL, 'revokeObjectURL', { value: origRevokeObjectURL, configurable: true, writable: true });
      global.fetch = origFetch;
    }
  });

  it('shows 10-second floating note for single and multiple <95% matches, persists amber ring, and renders reviewer outcome', async () => {
    const origFetch = global.fetch;
    jest.useFakeTimers();

    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'eval_reviewed_1',
                overallScore: 6.25,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-27T08:00:00Z',
                documents: [],
                questionBreakdown: [
                  {
                    refId: 'M1-Q1',
                    pillarId: 'M1',
                    pillarName: 'Commercial Terms (25%)',
                    criteria: 'Commercial Payment Terms',
                    attachmentName: '',
                    attachmentVerified: false,
                    score: 5,
                    weightedScore: 6.25,
                    remarks: 'Signed CFO Net 60 addendum',
                    vendor_remarks: 'Signed CFO Net 60 addendum',
                    remark_status: 'APPROVED',
                    reviewer_note: 'Verified signed Net 60 PDF',
                  },
                ],
                criterionReviews: {
                  'M1-Q1': {
                    evaluation_id: 'eval_reviewed_1',
                    ref_id: 'M1-Q1',
                    vendor_remarks: 'Signed CFO Net 60 addendum',
                    remark_status: 'APPROVED',
                    reviewer_note: 'Verified signed Net 60 PDF',
                    original_ai_raw_score: 4,
                    original_ai_weighted_score: 5,
                    manual_override_raw_score: 5,
                    manual_override_weighted_score: 6.25,
                    reviewed_by_user_id: 'cm1',
                    reviewed_by_role: 'category_manager',
                    reviewed_by_name: 'Priya CM',
                    reviewed_at: '2026-12-27T09:00:00Z',
                  },
                },
              },
            ],
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations/analyze-documents')) {
        const body = init?.body as FormData;
        const targetRef = body?.get?.('target_ref_id');
        if (targetRef === 'M1-Q2') {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_low_single',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                verified_overall_score: 5,
                indicator_score_found_only: 80,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  { ref_id: 'M1-Q2', module: 'M1', raw_score: 4, weighted_score: 5, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', is_contradiction: false, reasoning: '80% match' },
                ],
                uploaded_documents: [],
              },
            }),
          } as unknown as Response;
        }
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_low_multi',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 8.75,
              indicator_score_found_only: 70,
              evidence_coverage_pct: 8.33,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: false,
              criteria_results: [
                { ref_id: 'M1-Q3', module: 'M1', raw_score: 3, weighted_score: 3.75, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', is_contradiction: false, reasoning: '60% match' },
                { ref_id: 'M1-Q4', module: 'M1', raw_score: 4, weighted_score: 5, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', is_contradiction: false, reasoning: '80% match' },
              ],
              uploaded_documents: [],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      await act(async () => {
        renderWithProvider(<QualificationFormWithSession />);
      });
      await waitForFormLoaded();

      // Admin/CM reviewer decision renders on M1-Q1 row & inside detailed report modal
      expect(screen.getByTestId('vendor-review-badge-M1-Q1')).toHaveTextContent('Approved');
      fireEvent.click(screen.getByRole('button', { name: /View Detailed Report/i }));
      expect(screen.getByTestId('detailed-report-reviews')).toHaveTextContent('Verified signed Net 60 PDF');
      fireEvent.click(screen.getByRole('button', { name: /Close Report/i }));

      // Select matching Compliance Options (5, 5, 5) on M1-Q2..M1-Q4 so verified proof isn't capped below 80%/60%
      const m1Opts = screen.getAllByRole('combobox');
      fireEvent.change(m1Opts[1], { target: { value: '5' } });
      fireEvent.change(m1Opts[2], { target: { value: '5' } });
      fireEvent.change(m1Opts[3], { target: { value: '5' } });
      // Single-row <95% match triggers 10-second floating note with exact copy
      const fileInputs = document.querySelectorAll('input[type="file"]');
      await act(async () => {
        fireEvent.change(fileInputs[2], { target: { files: [new File(['%PDF'], 'm1q2.pdf', { type: 'application/pdf' })] } });
      });
      await waitFor(() => {
        expect(screen.getByTestId('low-match-10s-note')).toBeInTheDocument();
      });
      expect(screen.getByTestId('low-match-10s-note')).toHaveTextContent('Want to reach a 100% score?');
      expect(screen.getByTestId('low-match-10s-note')).toHaveTextContent(
        'Your document for M1-Q2 was verified at 80% Match (below 95%). Provide supporting details and justification in the Remarks column — our review team will verify it and update your score accordingly.'
      );
      expect(screen.getByTestId('remark-input-M1-Q2')).toHaveAttribute(
        'placeholder',
        'Provide supporting details and justification for verification.'
      );
      expect(document.body.textContent || '').not.toMatch(/Admin\/CM|Admin \/ CM/i);
      expect(screen.getByTestId('low-match-progress-bar')).toBeInTheDocument();

      // Auto-dismisses cleanly after 10,000 ms
      await act(async () => {
        jest.advanceTimersByTime(10_000);
      });
      expect(screen.queryByTestId('low-match-10s-note')).not.toBeInTheDocument();

      // Multiple <95% matches in one top batch consolidate into ONE note
      await act(async () => {
        fireEvent.change(fileInputs[0], { target: { files: [new File(['%PDF'], 'multi.pdf', { type: 'application/pdf' })] } });
      });
      await waitFor(() => {
        expect(screen.getByTestId('low-match-10s-note')).toBeInTheDocument();
      });
      expect(screen.getByTestId('low-match-10s-note')).toHaveTextContent(
        'Your documents for M1-Q3, M1-Q4 matched below 95%. Provide supporting details and justification in the Remarks column so our review team can verify them and update your score accordingly.'
      );

      // Manual close button dismisses early
      fireEvent.click(screen.getByRole('button', { name: 'Close note' }));
      expect(screen.queryByTestId('low-match-10s-note')).not.toBeInTheDocument();
    } finally {
      jest.useRealTimers();
      global.fetch = origFetch;
    }
  });

  it('derives rejected reviewer decision from questionBreakdown when criterionReviews map is absent and replaces active 10s timer', async () => {
    const origFetch = global.fetch;
    jest.useFakeTimers();

    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      const target = String(url);
      if (target.includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'eval_rejected_fallback',
                overallScore: 0,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-27T08:00:00Z',
                documents: [],
                questionBreakdown: [
                  {
                    refId: 'M1-Q1',
                    pillarId: 'M1',
                    pillarName: 'Commercial Terms (25%)',
                    criteria: 'Commercial Payment Terms',
                    attachmentName: '',
                    attachmentVerified: false,
                    score: 0,
                    weightedScore: 0,
                    remarks: 'Verbal claim',
                    remark_status: 'REJECTED',
                    reviewer_note: 'Need signed PDF',
                  },
                ],
              },
            ],
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations/analyze-documents')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_replace_timer',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 5,
              indicator_score_found_only: 80,
              evidence_coverage_pct: 4.17,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: false,
              criteria_results: [
                { ref_id: 'M1-Q2', module: 'M1', raw_score: 4, weighted_score: 5, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', is_contradiction: false, reasoning: '80% match' },
                { ref_id: 'M1-Q3', module: 'M1', raw_score: 5, weighted_score: 6.25, max_weight: 6.25, match_status: 'VERIFIED_MATCH', confidence: 'HIGH', is_contradiction: false, reasoning: '100% match' },
                { ref_id: 'M1-Q4', module: 'M1', raw_score: null, weighted_score: 0, max_weight: 6.25, match_status: 'NOT_FOUND', confidence: 'LOW', is_contradiction: false, reasoning: 'No proof' },
              ],
              uploaded_documents: [],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const { unmount } = renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      expect(screen.getByTestId('vendor-review-badge-M1-Q1')).toHaveTextContent('Rejected');
      fireEvent.click(screen.getByRole('button', { name: /View Detailed Report/i }));
      expect(screen.getByTestId('detailed-report-reviews')).toHaveTextContent('Need signed PDF');
      fireEvent.click(screen.getByRole('button', { name: /Close Report/i }));

      const fileInputs = document.querySelectorAll('input[type="file"]');
      await act(async () => {
        fireEvent.change(fileInputs[0], { target: { files: [new File(['%PDF'], 'first.pdf', { type: 'application/pdf' })] } });
      });
      await waitFor(() => {
        expect(screen.getByTestId('low-match-10s-note')).toBeInTheDocument();
      });
      // Second scan replaces active timer cleanly
      await act(async () => {
        fireEvent.change(fileInputs[0], { target: { files: [new File(['%PDF'], 'second.pdf', { type: 'application/pdf' })] } });
      });
      await waitFor(() => {
        expect(screen.getByTestId('low-match-10s-note')).toBeInTheDocument();
      });
      // Unmount cleans up pending 10s timer safely
      unmount();
    } finally {
      jest.useRealTimers();
      global.fetch = origFetch;
    }
  });

  it('removes attached row file via row Evidence button, resets row/chip/summary, renders requiredDetails hints, and surfaces rejection reason tooltip', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/evaluations/analyze-documents')) {
        const fd = init?.body as FormData;
        const ref = String(fd?.get?.('target_ref_id') || '');
        if (ref === 'M1-Q1') {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_del_m1q1',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                doc_types: { doc_del_1: 'VENDOR_POLICY' },
                identity_by_doc_id: { doc_del_1: 'MATCHED' },
                verified_overall_score: 5,
                indicator_score_found_only: 80,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 1,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: true,
                criteria_results: [
                  {
                    ref_id: 'M1-Q1',
                    module: 'M1',
                    raw_score: 4,
                    weighted_score: 5,
                    max_weight: 6.25,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    document_id: 'doc_del_1',
                    filename: 'payment_terms.pdf',
                    is_contradiction: true,
                    reasoning: 'Matched Net 30',
                  },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_del_1', filename: 'payment_terms.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (ref === 'M1-Q2') {
          return {
            ok: false,
            status: 500,
            json: async () => ({ success: false, error: 'Scan boom' }),
          } as unknown as Response;
        }
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_del_m2q4',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              doc_types: { doc_del_4: 'UNKNOWN' },
              identity_by_doc_id: { doc_del_4: 'NOT_FOUND_IN_DOC' },
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: 'M2-Q4',
                  module: 'M2',
                  raw_score: null,
                  weighted_score: 0,
                  max_weight: 3.75,
                  match_status: 'IRRELEVANT_DOCUMENT',
                  confidence: 'LOW',
                  document_id: 'doc_del_4',
                  filename: 'Technical support.pdf',
                  is_contradiction: false,
                  reasoning: "Uploaded file 'Technical support.pdf' does not contain evidence for M2-Q4 (24/7 Technical Support).",
                },
              ],
              uploaded_documents: [
                { doc_id: 'doc_del_4', filename: 'Technical support.pdf', mime_type: 'application/pdf', size_bytes: 120, storage_provider: 'r2', storage_available: true },
              ],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();

      // Upload bar inline hint removed; neutral subtitle is one clean line; M1-Q1 Parameter cell tooltip has NO ? icon or · 6.25p suffix
      expect(screen.queryByTestId('upload-required-details-hint')).not.toBeInTheDocument();
      expect(screen.queryByText(/Required details:/i)).not.toBeInTheDocument();
      expect(
        screen.getByText('Upload PDF, Word, Excel, image, CSV, text, or email files (max 25 MB each).')
      ).toBeInTheDocument();
      expect(screen.queryByTestId('required-details-M1-Q1')).not.toBeInTheDocument();
      expect(screen.queryByText(/· 6\.25p/)).not.toBeInTheDocument();
      const m1q1Hint = screen.getByTestId('parameter-hint-M1-Q1');
      expect(m1q1Hint).toHaveAttribute('title', expect.stringContaining('related document data'));
      expect(m1q1Hint).toHaveAttribute('title', expect.stringContaining('payment credit days/terms'));
      expect(m1q1Hint.getAttribute('title')).not.toMatch(/\b(pan|gst|gstin)\b|required document|required details/i);

      // Rebalanced <colgroup> widths match 4% / 6% / 14% / 19% / 25% / 24% / 8%
      const colClasses = Array.from(document.querySelectorAll('table colgroup col')).map((el) => el.className);
      expect(colClasses).toEqual(['w-[4%]', 'w-[6%]', 'w-[14%]', 'w-[19%]', 'w-[25%]', 'w-[24%]', 'w-[8%]']);

      // Select Net 60+ (5) on M1-Q1 so proof raw 4 awards +5.00 / 6.25 (5%) AND triggers 1 Mismatch (5 vs 4)
      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '5' } });

      fireEvent.change(screen.getAllByRole('combobox')[0], { target: { value: '5' } });
      // Attach verified file on M1-Q1 (triggers <95% floating note too) and failing file on M1-Q2
      const fileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(fileInputs[1], { target: { files: [new File(['%PDF net30'], 'payment_terms.pdf', { type: 'application/pdf' })] } });
      await waitFor(() => {
        expect(screen.getByText('+5.00 / 6.25')).toBeInTheDocument();
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('5%');
        expect(screen.getByText('1 Mismatch')).toBeInTheDocument();
        expect(screen.getByText('📄 M1-Q1')).toBeInTheDocument();
        expect(screen.getByTestId('low-match-10s-note')).toBeInTheDocument();
      });

      // Click row-level Delete File button for M1-Q1 (exact title & aria-label)
      const removeM1Q1Btn = screen.getByRole('button', { name: 'Remove file for M1-Q1' });
      expect(removeM1Q1Btn).toHaveAttribute('title', 'Remove file');
      fireEvent.click(removeM1Q1Btn);

      // Clears row back to Attach / No file / 0 / 6.25, drops top bar chip, resets summary & low-match note (0 active files remain)
      expect(screen.queryByTitle('payment_terms.pdf')).not.toBeInTheDocument();
      expect(screen.queryByText('📄 M1-Q1')).not.toBeInTheDocument();
      expect(screen.queryByText('+5.00 / 6.25')).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();
      expect(screen.queryByTestId('low-match-10s-note')).not.toBeInTheDocument();

      // Attach errored file on M1-Q2, then remove it via top bar chip × (reuses same handler & clears error banner)
      fireEvent.change(fileInputs[2], { target: { files: [new File(['%PDF err'], 'err.pdf', { type: 'application/pdf' })] } });
      await waitFor(() => {
        expect(screen.getByText(/Scan boom/i)).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Error · Retry' })).toBeInTheDocument();
      });
      fireEvent.click(screen.getByRole('button', { name: 'Remove err.pdf' }));
      expect(screen.queryByRole('button', { name: 'Error · Retry' })).not.toBeInTheDocument();
      expect(screen.queryByText(/Scan boom/i)).not.toBeInTheDocument();

      // Switch to Module 2, check M2-Q4 requiredDetails hint & rejected Unrelated File badge tooltip
      fireEvent.click(screen.getAllByRole('button', { name: /Technical Capabilities/i })[0]);
      const m2q4Hint = screen.getByTestId('parameter-hint-M2-Q4');
      expect(m2q4Hint).toHaveAttribute('title', expect.stringContaining('related document data'));
      expect(m2q4Hint).toHaveAttribute('title', expect.stringContaining('support hours'));
      expect(m2q4Hint).toHaveAttribute('title', expect.stringContaining('SLA/response time'));
      expect(m2q4Hint).toHaveAttribute('title', expect.stringContaining('escalation contacts'));
      expect(m2q4Hint.getAttribute('title')).not.toMatch(/\b(pan|gst|gstin)\b|required document|required details/i);

      const m2FileInputs = document.querySelectorAll('input[type="file"]');
      fireEvent.change(m2FileInputs[4], { target: { files: [new File(['%PDF ts'], 'Technical support.pdf', { type: 'application/pdf' })] } });
      await waitFor(() => {
        expect(screen.getByText('Unrelated File')).toBeInTheDocument();
      });
      expect(screen.getByText('Unrelated File')).toHaveAttribute(
        'title',
        "Unrelated File: Uploaded file 'Technical support.pdf' does not contain evidence for M2-Q4 (24/7 Technical Support)."
      );

      // Removing M2-Q4 file resets it cleanly to Attach / No file / 0 / 3.75
      fireEvent.click(screen.getByRole('button', { name: 'Remove file for M2-Q4' }));
      expect(screen.queryByText('Unrelated File')).not.toBeInTheDocument();
      expect(screen.queryByTitle('Technical support.pdf')).not.toBeInTheDocument();

      // Attach shared filename across M2-Q1 & M2-Q2 (both verified <95%) — removing M2-Q1 preserves M2-Q2, top chip, and recomputes summary counts
      (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL, init?: RequestInit) => {
        if (String(url).includes('/api/evaluations/analyze-documents')) {
          const fd = init?.body as FormData;
          const ref = String(fd?.get?.('target_ref_id') || '');
          const docId = ref === 'M2-Q1' ? 'doc_shared_1' : 'doc_shared_2';
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: `run_shared_${ref}`,
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                doc_types: { [docId]: 'VENDOR_POLICY' },
                identity_by_doc_id: { [docId]: 'MATCHED' },
                verified_overall_score: 3,
                indicator_score_found_only: 80,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  {
                    ref_id: ref,
                    module: 'M2',
                    raw_score: 4,
                    weighted_score: 3,
                    max_weight: 3.75,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    document_id: docId,
                    filename: 'shared_m2.pdf',
                    is_contradiction: false,
                    reasoning: 'Matched 80%',
                  },
                ],
                uploaded_documents: [
                  { doc_id: docId, filename: 'shared_m2.pdf', mime_type: 'application/pdf', size_bytes: 150, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      });

      // Select matching Compliance Options on M2-Q1 (5) and M2-Q2 (5) so proof raw 4 awards +3.00 / 3.75
      const m2Selects = screen.getAllByRole('combobox');
      fireEvent.change(m2Selects[0], { target: { value: '5' } });
      fireEvent.change(m2Selects[1], { target: { value: '5' } });
      const sharedFile = new File(['%PDF shared'], 'shared_m2.pdf', { type: 'application/pdf' });
      fireEvent.change(m2FileInputs[1], { target: { files: [sharedFile] } });
      await waitFor(() => {
        expect(screen.getByText('+3.00 / 3.75')).toBeInTheDocument();
      });
      fireEvent.change(m2FileInputs[2], { target: { files: [sharedFile] } });
      await waitFor(() => {
        expect(screen.getAllByText('+3.00 / 3.75')).toHaveLength(2);
      });
      fireEvent.click(screen.getByRole('button', { name: 'Remove file for M2-Q1' }));
      expect(screen.getAllByText('+3.00 / 3.75')).toHaveLength(1);
      expect(screen.getAllByTitle('shared_m2.pdf')).toHaveLength(2);
      expect(screen.getByText('80%')).toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('3%');
      // Remove remaining M2-Q2 file via its row button
      fireEvent.click(screen.getByRole('button', { name: 'Remove file for M2-Q2' }));
      expect(screen.queryByTitle('shared_m2.pdf')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('displays true weighted points in M1, M2, M5, and M6 compliance dropdowns while preserving raw 0-5 option values and keeping M3/M4 unchanged', async () => {
    renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
    await waitForFormLoaded();

    const getOptions = (idx: number) =>
      Array.from((screen.getAllByRole('combobox')[idx] as HTMLSelectElement).options).map((o) => ({
        text: o.textContent,
        value: o.value,
      }));

    const naOpt = { text: 'Not Applicable (N/A)', value: 'NA' };
    // M1 (6.25p) — Q1..Q4
    expect(getOptions(0)).toEqual([
      { text: 'Net 60+ Days (6.25 pts - Optimal)', value: '5' },
      { text: 'Net 30 Days (5.00 pts - Standard)', value: '4' },
      { text: 'Net 15 Days (2.50 pts)', value: '2' },
      { text: 'Below 50% Advance Payment (1.25 pts)', value: '1' },
      { text: '50-100% Advance Payment (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(1)).toEqual([
      { text: 'Yes (Fixed 12 Months - 6.25 pts)', value: '5' },
      { text: 'No (Variable Pricing - 1.25 pts)', value: '1' },
      naOpt,
    ]);
    expect(getOptions(2)).toEqual([
      { text: 'Full DDP / Door Delivery Included (6.25 pts)', value: '5' },
      { text: 'FOR Destination Only (No Door Delivery) (3.75 pts)', value: '3' },
      { text: 'Ex-Works Only (Freight Extra - 1.25 pts)', value: '1' },
      naOpt,
    ]);
    expect(getOptions(3)).toEqual([
      { text: '> 5% Volume Discount (6.25 pts)', value: '5' },
      { text: '2% - 5% Volume Discount (3.75 pts)', value: '3' },
      { text: '0% / No Volume Discount (1.25 pts)', value: '1' },
      naOpt,
    ]);
    expect(screen.getAllByRole('combobox')[0]).toHaveAttribute('title', '50-100% Advance Payment (0 pts)');

    // M2 (3.75p) — Q1..Q4
    fireEvent.click(screen.getAllByRole('button', { name: /Technical Capabilities/i })[0]);
    expect(getOptions(0)).toEqual([
      { text: '100% Full Spec Compliance (3.75 pts)', value: '5' },
      { text: 'Partial Compliance / Deviations (1.50 pts)', value: '2' },
      { text: 'Non-Compliant (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(1)).toEqual([
      { text: 'Fully Automated / Robotic CNC Lines (3.75 pts)', value: '5' },
      { text: 'Semi-Automated Lines (2.25 pts)', value: '3' },
      { text: 'Manual Machining Lines (0.75 pts)', value: '1' },
      naOpt,
    ]);
    expect(getOptions(2)).toEqual([
      { text: 'Yes + Lab Accreditation Cert (3.75 pts)', value: '5' },
      { text: 'No In-House Lab (0.75 pts)', value: '1' },
      naOpt,
    ]);
    expect(getOptions(3)).toEqual([
      { text: '24/7 On-Site Engineering Support (3.75 pts)', value: '5' },
      { text: 'Remote Engineering Support Only (2.25 pts)', value: '3' },
      { text: 'No Post-Sales Support (0 pts)', value: '0' },
      naOpt,
    ]);

    // M3 (5.00p) & M4 (5.00p) — weighted pts via shared helper; ISO year removed & PPM converted to %
    fireEvent.click(screen.getAllByRole('button', { name: /Quality & Warranty/i })[0]);
    expect(screen.getByText('ISO Certification')).toBeInTheDocument();
    expect(screen.getByText('Defect Rate (%)')).toBeInTheDocument();
    expect(getOptions(0)[0]).toEqual({ text: 'ISO Certification Verified Upload (5.00 pts)', value: '5' });
    expect(getOptions(1)).toEqual([
      { text: '< 0.05% Defect Rate (5.00 pts - Six Sigma)', value: '5' },
      { text: '0.05% - 0.1% (3.00 pts)', value: '3' },
      { text: '> 0.1% (1.00 pt)', value: '1' },
      naOpt,
    ]);

    fireEvent.click(screen.getAllByRole('button', { name: /Operational Delivery/i })[0]);
    expect(getOptions(0)[2]).toEqual({ text: '< 90% OTIF (1.00 pt)', value: '1' });
    expect(getOptions(2)[0]).toEqual({ text: '60% - 85% capacity utilization (5.00 pts - Optimal)', value: '5' });

    // M5 (2.50p) — INR Cr turnover tiers
    fireEvent.click(screen.getAllByRole('button', { name: /Financial Stability/i })[0]);
    expect(getOptions(0)).toEqual([
      { text: 'More than ₹5 Cr (2.50 pts)', value: '5' },
      { text: '₹1 Cr to ₹5 Cr (1.50 pts)', value: '3' },
      { text: 'Less than ₹1 Cr (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(1)).toEqual([
      { text: 'Investment Grade (AAA/A/BBB) (2.50 pts)', value: '5' },
      { text: 'Non-Investment Grade (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(2)).toEqual([
      { text: 'Current ratio >= 1.5 (2.50 pts)', value: '5' },
      { text: 'Current ratio < 1.5 (1.00 pt)', value: '2' },
      naOpt,
    ]);
    expect(getOptions(3)).toEqual([
      { text: 'No active litigation claims (2.50 pts)', value: '5' },
      { text: 'Active litigation claims (0 pts)', value: '0' },
      naOpt,
    ]);

    // M6 (2.50p) — Q1..Q4
    fireEvent.click(screen.getAllByRole('button', { name: /Governance & ESG/i })[0]);
    expect(getOptions(0)).toEqual([
      { text: 'GSTIN, PAN & statutory compliance verified (2.50 pts)', value: '5' },
      { text: 'Pending verification (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(1)).toEqual([
      { text: 'ISO 14001 + 45001 certificates (2.50 pts)', value: '5' },
      { text: 'Single certificate only (1.50 pts)', value: '3' },
      { text: 'No certifications (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(2)).toEqual([
      { text: 'Signed Code of Conduct & Ethics (2.50 pts)', value: '5' },
      { text: 'Pending Code signing (0 pts)', value: '0' },
      naOpt,
    ]);
    expect(getOptions(3)).toEqual([
      { text: 'ISO 27001 / GDPR Privacy (2.50 pts)', value: '5' },
      { text: 'GDPR compliance only (1.50 pts)', value: '3' },
      { text: 'No active privacy framework (0 pts)', value: '0' },
      naOpt,
    ]);
  });

  it('clears security flags/banner on delete while preserving other files flags, and binds top-uploaded single/multi-criterion PDFs into row Evidence cells with two-way delete sync', async () => {
    const origFetch = global.fetch;

    try {
      // 1. Flagged QA/bug PDF -> red banner & 1 Security pill -> delete -> banner, pill, summary, and Add Files reset completely
      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('/api/evaluations/analyze-documents')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_qa_flag',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'NOT_FOUND_IN_DOC',
                verified_overall_score: 0,
                indicator_score_found_only: null,
                evidence_coverage_pct: 0,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 1,
                conflict_count: 0,
                security_flags: [
                  'Document contains internal QA instructions and references to rubric scoring, which were ignored as per security rules.',
                ],
                manual_review_required: true,
                criteria_results: [
                  {
                    ref_id: 'M1-Q1',
                    module: 'M1',
                    raw_score: null,
                    weighted_score: 0,
                    max_weight: 6.25,
                    match_status: 'WRONG_DOCUMENT_TYPE',
                    confidence: 'LOW',
                    document_id: 'doc_qa_1',
                    filename: 'qa_bugs.pdf',
                    is_contradiction: true,
                    reasoning: "Uploaded file 'qa_bugs.pdf' is a non-evidence document.",
                  },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_qa_1', filename: 'qa_bugs.pdf', mime_type: 'application/pdf', size_bytes: 200, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />);
      await waitForFormLoaded();

      const multiInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      fireEvent.change(multiInput, {
        target: { files: [new File(['%PDF QA'], 'qa_bugs.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText(/Security \/ Prompt-Injection Flags Detected/i)).toBeInTheDocument();
        expect(screen.getByText('1 Security')).toBeInTheDocument();
        expect(screen.getByText('1 Mismatch')).toBeInTheDocument();
      });
      // Unmatched/rejected top upload stays 📄 File 1 with rejection reason tooltip
      expect(screen.getByText('📄 File 1')).toBeInTheDocument();
      expect(screen.getByLabelText('qa_bugs.pdf')).toHaveAttribute(
        'title',
        expect.stringContaining('Wrong File Type')
      );

      // Delete flagged PDF -> banner, Security pill, Mismatch pill, summary, and Add Files reset cleanly
      fireEvent.click(screen.getByRole('button', { name: 'Remove qa_bugs.pdf' }));
      expect(screen.queryByText(/Security \/ Prompt-Injection Flags Detected/i)).not.toBeInTheDocument();
      expect(screen.queryByText('1 Security')).not.toBeInTheDocument();
      expect(screen.queryByText('1 Mismatch')).not.toBeInTheDocument();
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();
      expect(screen.getByText('Add Files (0)')).toBeInTheDocument();
      expect(screen.getAllByText('No file').length).toBeGreaterThanOrEqual(4);

      // 2. Two flagged files uploaded -> deleting ONLY the first preserves the second file's security flag
      let batchIdx = 0;
      (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL) => {
        if (String(url).includes('/api/evaluations/analyze-documents')) {
          batchIdx += 1;
          if (batchIdx === 1) {
            return {
              ok: true,
              json: async () => ({
                success: true,
                data: {
                  run_id: 'run_flag_a',
                  rubric_version: 'v1.0',
                  prompt_version: 'v2.0',
                  model_id: 'mock',
                  threshold_config_version: 'v1.0',
                  identity_status: 'NOT_FOUND_IN_DOC',
                  verified_overall_score: 0,
                  indicator_score_found_only: null,
                  evidence_coverage_pct: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  contradiction_count: 0,
                  conflict_count: 0,
                  security_flags: ['Flag in flag_a.pdf', 'General multi-doc warning'],
                  security_flag_details: [
                    { message: 'Flag in flag_a.pdf', document_id: 'doc_fa', filename: 'flag_a.pdf' },
                    { message: 'General multi-doc warning', document_id: null, filename: null },
                  ],
                  manual_review_required: true,
                  criteria_results: [],
                  uploaded_documents: [
                    { doc_id: 'doc_fa', filename: 'flag_a.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                  ],
                },
              }),
            } as unknown as Response;
          }
          if (batchIdx === 2) {
            return {
              ok: true,
              json: async () => ({
                success: true,
                data: {
                  run_id: 'run_flag_b',
                  rubric_version: 'v1.0',
                  prompt_version: 'v2.0',
                  model_id: 'mock',
                  threshold_config_version: 'v1.0',
                  identity_status: 'NOT_FOUND_IN_DOC',
                  verified_overall_score: 0,
                  indicator_score_found_only: null,
                  evidence_coverage_pct: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  contradiction_count: 0,
                  conflict_count: 0,
                  security_flags: ['Flag in flag_b.pdf', '   ', 'Mentioned flag_c.pdf', 'Unmatched multi-file flag'],
                  manual_review_required: true,
                  criteria_results: [],
                  uploaded_documents: [
                    { document_id: 'doc_fb', filename: 'flag_b.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                    { doc_id: 'doc_fc', filename: 'flag_c.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                  ],
                },
              }),
            } as unknown as Response;
          }
          if (batchIdx === 3) {
            // Single top PDF matching M1-Q1 (80% Match -> +5.00 / 6.25 -> M1 tab 20%, top VERIFIED SCORE 5%)
            return {
              ok: true,
              json: async () => ({
                success: true,
                data: {
                  run_id: 'run_top_single',
                  rubric_version: 'v1.0',
                  prompt_version: 'v2.0',
                  model_id: 'mock',
                  threshold_config_version: 'v1.0',
                  identity_status: 'MATCHED',
                  verified_overall_score: 5,
                  indicator_score_found_only: 80,
                  evidence_coverage_pct: 4.17,
                  status: 'DISQUALIFIED SUPPLIER',
                  contradiction_count: 0,
                  conflict_count: 0,
                  security_flags: [],
                  manual_review_required: false,
                  criteria_results: [
                    {
                      ref_id: 'M1-Q1',
                      module: 'M1',
                      raw_score: 4,
                      weighted_score: 5,
                      max_weight: 6.25,
                      match_status: 'VERIFIED_MATCH',
                      confidence: 'HIGH',
                      document_id: 'doc_top_pay',
                      filename: '01_Payment_Terms.pdf',
                      is_contradiction: false,
                      reasoning: 'Matched Net 30',
                    },
                  ],
                  uploaded_documents: [
                    { doc_id: 'doc_top_pay', filename: '01_Payment_Terms.pdf', mime_type: 'application/pdf', size_bytes: 120, storage_provider: 'r2', storage_available: true },
                  ],
                },
              }),
            } as unknown as Response;
          }
          // Multi-criterion top PDF matching BOTH M1-Q2 and M1-Q3
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_top_multi',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                verified_overall_score: 12.5,
                indicator_score_found_only: 100,
                evidence_coverage_pct: 8.33,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                criteria_results: [
                  {
                    ref_id: 'M1-Q2',
                    module: 'M1',
                    raw_score: 5,
                    weighted_score: 6.25,
                    max_weight: 6.25,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    document_id: 'doc_top_msa',
                    filename: 'Master_MSA.pdf',
                    is_contradiction: false,
                    reasoning: 'Fixed 12 months',
                  },
                  {
                    ref_id: 'M1-Q3',
                    module: 'M1',
                    raw_score: 5,
                    weighted_score: 6.25,
                    max_weight: 6.25,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    document_id: 'doc_top_msa',
                    filename: null,
                    is_contradiction: false,
                    reasoning: 'Full DDP included',
                  },
                ],
                uploaded_documents: [
                  { doc_id: 'doc_top_msa', filename: 'Master_MSA.pdf', mime_type: 'application/pdf', size_bytes: 240, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      });

      fireEvent.change(multiInput, {
        target: { files: [new File(['%PDF A'], 'flag_a.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => expect(screen.getByText(/Flag in flag_a\.pdf/)).toBeInTheDocument());
      fireEvent.change(multiInput, {
        target: { files: [new File(['%PDF B'], 'flag_b.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => expect(screen.getByText('5 Security')).toBeInTheDocument());

      // Deleting flag_a.pdf clears BOTH flags from single-doc run_flag_a while keeping all 3 flags from run_flag_b intact
      fireEvent.click(screen.getByRole('button', { name: 'Remove flag_a.pdf' }));
      expect(screen.queryByText(/Flag in flag_a\.pdf/)).not.toBeInTheDocument();
      expect(screen.queryByText(/General multi-doc warning/)).not.toBeInTheDocument();
      expect(screen.getByText(/Flag in flag_b\.pdf/)).toBeInTheDocument();
      expect(screen.getByText('3 Security')).toBeInTheDocument();

      // Deleting flag_b.pdf clears the red banner completely
      fireEvent.click(screen.getByRole('button', { name: 'Remove flag_b.pdf' }));
      expect(screen.queryByText(/Security \/ Prompt-Injection Flags Detected/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();

      // Select matching Compliance Options on M1-Q1 (4), M1-Q2 (5), and M1-Q3 (5)
      const topMatchSelects = screen.getAllByRole('combobox');
      fireEvent.change(topMatchSelects[0], { target: { value: '4' } });
      fireEvent.change(topMatchSelects[1], { target: { value: '5' } });
      fireEvent.change(topMatchSelects[2], { target: { value: '5' } });
      // 3. Single-criterion top upload binds directly into M1-Q1 row Evidence cell, tab %, and banner VERIFIED SCORE
      fireEvent.change(multiInput, {
        target: { files: [new File(['%PDF pay'], '01_Payment_Terms.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('📄 M1-Q1')).toBeInTheDocument();
        expect(screen.getByText('01_Payment_Terms.pdf')).toBeInTheDocument();
        expect(screen.getByText('Verified · 80% Match')).toBeInTheDocument();
        expect(screen.getByText('+5.00 / 6.25')).toBeInTheDocument();
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('5%');
      });
      expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('20%');
      expect(screen.getByRole('button', { name: 'Remove file for M1-Q1' })).toBeInTheDocument();

      // Deleting from row Delete button clears M1-Q1 AND removes unreferenced top chip
      fireEvent.click(screen.getByRole('button', { name: 'Remove file for M1-Q1' }));
      expect(screen.queryByText('📄 M1-Q1')).not.toBeInTheDocument();
      expect(screen.queryByText('01_Payment_Terms.pdf')).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');

      // 4. Multi-criterion top upload binds BOTH M1-Q2 & M1-Q3 (also resolving filename via document_id fallback)
      fireEvent.change(multiInput, {
        target: { files: [new File(['%PDF msa'], 'Master_MSA.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('📄 M1-Q2, M1-Q3')).toBeInTheDocument();
        expect(screen.getAllByText('Master_MSA.pdf')).toHaveLength(2);
        expect(screen.getAllByText('Verified · 100% Match')).toHaveLength(2);
        expect(screen.getAllByText('+6.25 / 6.25')).toHaveLength(2);
      });
      expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('50%');
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('13%');

      // Deleting from top chip × clears ALL linked rows (M1-Q2 and M1-Q3) and resets summary
      fireEvent.click(screen.getByRole('button', { name: 'Remove Master_MSA.pdf' }));
      expect(screen.queryByText('📄 M1-Q2, M1-Q3')).not.toBeInTheDocument();
      expect(screen.queryByText('Master_MSA.pdf')).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('hydrates saved verified evaluation after logout/login, re-caps scores when dropdown drops, scores Below 50% Advance only when verified, and Reset clears staged state safely', async () => {
    const origFetch = global.fetch;

    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'eval_relogin_1',
                  overallScore: 23.75,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-29T06:26:00.000Z',
                  documents: [],
                  questionBreakdown: [
                    { refId: 'M1-Q1', score: 5, weightedScore: 6.25, attachmentName: '01_M1-Q1_Payment.pdf', remarks: 'Net 60 terms' },
                    { refId: 'M1-Q2', score: 5, weightedScore: 6.25, attachmentName: '02_M1-Q2_Fixed.pdf', remarks: '' },
                    { refId: 'M1-Q3', score: 1, weightedScore: 1.25, attachmentName: '03_M1-Q3_Freight.pdf', remarks: '' },
                  ],
                  evidenceRun: {
                    run_id: 'run_relogin_1',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'gemini',
                    threshold_config_version: 'v1.0',
                    identity_status: 'MATCHED',
                    verified_overall_score: 12.5,
                    indicator_score_found_only: 66.7,
                    evidence_coverage_pct: 12.5,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 1,
                    conflict_count: 0,
                    security_flags: ['Suspicious note in qa_file.pdf'],
                    manual_review_required: true,
                    uploaded_documents: [
                      { doc_id: 'doc_r1', filename: '01_M1-Q1_Payment.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                      { doc_id: 'doc_r2', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                      { doc_id: 'doc_r3', filename: '03_M1-Q3_Freight.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                    ],
                    criteria_results: [
                      {
                        ref_id: 'M1-Q1',
                        module: 'M1',
                        parameter: 'Commercial Payment Terms',
                        max_weight: 6.25,
                        raw_score: 4,
                        evidence_raw_score: 4,
                        weighted_score: 5,
                        match_status: 'VERIFIED_MATCH',
                        confidence: 'HIGH',
                        document_id: 'doc_r1',
                        filename: '01_M1-Q1_Payment.pdf',
                        reasoning: 'Matched Net 30',
                        self_claimed_score: 5,
                        is_contradiction: true,
                      },
                      {
                        ref_id: 'M1-Q2',
                        module: 'M1',
                        parameter: 'Fixed Price Contract (12 Mo)',
                        max_weight: 6.25,
                        raw_score: 5,
                        evidence_raw_score: 5,
                        weighted_score: 6.25,
                        match_status: 'VERIFIED_MATCH',
                        confidence: 'HIGH',
                        document_id: 'doc_r2',
                        filename: '02_M1-Q2_Fixed.pdf',
                        reasoning: 'Fixed 12 months',
                        self_claimed_score: 5,
                        is_contradiction: false,
                      },
                      {
                        ref_id: 'M1-Q3',
                        module: 'M1',
                        parameter: 'Freight Inclusivity / DDP',
                        max_weight: 6.25,
                        raw_score: 1,
                        evidence_raw_score: 1,
                        weighted_score: 1.25,
                        match_status: 'VERIFIED_MATCH',
                        confidence: 'HIGH',
                        document_id: 'doc_r3',
                        filename: '03_M1-Q3_Freight.pdf',
                        reasoning: 'Ex-works verified',
                        self_claimed_score: 1,
                        is_contradiction: false,
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations/analyze-documents')) {
          return {
            ok: false,
            status: 400,
            json: async () => ({
              success: false,
              error: 'Too many files (11). Please scan up to 10 files per batch (recommended: 3–5 PDFs per batch).',
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      const firstRender = renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      await waitFor(() => {
        expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
        expect(screen.getByText('Verified · 80% Match')).toBeInTheDocument();
      });
      expect(screen.queryByText(/Previously Submitted Evaluation:/i)).not.toBeInTheDocument();
      expect(screen.queryByText('Waiting to Check')).not.toBeInTheDocument();
      expect(screen.getByText('+5.00 / 6.25')).toBeInTheDocument();
      expect(screen.getByText('+6.25 / 6.25')).toBeInTheDocument();
      expect(screen.getByText('+1.25 / 6.25')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /View All Checks \(3\)/i })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('50%');
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('13%');

      const m1q1Select = screen.getAllByRole('combobox')[0];
      fireEvent.change(m1q1Select, { target: { value: '2' } });
      expect(screen.getByText('+2.50 / 6.25')).toBeInTheDocument();
      expect(screen.getByText('Verified · 40% Match')).toBeInTheDocument();
      expect(screen.getByText('Verified · 40% Match')).toHaveAttribute(
        'title',
        'Capped at your selection: 2.50 / 6.25 pts (document supports 5.00 / 6.25 pts — update Compliance Option to claim higher).'
      );
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('10%');
      expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('40%');

      fireEvent.change(m1q1Select, { target: { value: '1' } });
      expect(screen.getAllByText('+1.25 / 6.25')).toHaveLength(2);
      expect(screen.getAllByText('Verified · 20% Match')).toHaveLength(2);
      expect(screen.getAllByText('Verified · 20% Match')[0]).toHaveAttribute(
        'title',
        'Capped at your selection: 1.25 / 6.25 pts (document supports 5.00 / 6.25 pts — update Compliance Option to claim higher).'
      );

      fireEvent.change(m1q1Select, { target: { value: '5' } });
      expect(screen.getByText('+5.00 / 6.25')).toBeInTheDocument();
      expect(screen.getByText('Verified · 80% Match')).toBeInTheDocument();

      const multiInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      const batch = Array.from({ length: 11 }, (_, i) => new File([`f${i}`], `batch_${i}.pdf`, { type: 'application/pdf' }));
      fireEvent.change(multiInput, { target: { files: batch } });
      await waitFor(() => {
        expect(screen.getByText(/Too many files \(11\)/i)).toBeInTheDocument();
      });

      fireEvent.click(screen.getByTestId('reset-staged-docs'));
      expect(screen.getByText('Clear staged?')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      expect(screen.getByText(/Too many files \(11\)/i)).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('reset-staged-docs'));
      fireEvent.click(screen.getByTestId('confirm-reset-docs'));
      expect(screen.queryByText(/Too many files/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/Security \/ Prompt-Injection Flags Detected/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();
      expect(screen.queryByTitle('01_M1-Q1_Payment.pdf')).not.toBeInTheDocument();
      expect(screen.getByText('Add Files (0)')).toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('0%');
      expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('0%');
      expect(screen.getAllByText('No file').length).toBeGreaterThanOrEqual(4);
      expect(screen.queryByText('Previously Submitted Evaluation:')).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
      expect(screen.getByTestId('reset-staged-docs')).toBeDisabled();
      firstRender.unmount();

      (global.fetch as jest.Mock).mockImplementation(async (url: RequestInfo | URL) => {
        if (String(url).includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'eval_reset_direct',
                  overallScore: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-29T07:00:00.000Z',
                  documents: [],
                  questionBreakdown: [],
                  evidenceRun: {
                    run_id: 'run_ev_only',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'gemini',
                    threshold_config_version: 'v1.0',
                    identity_status: 'NOT_FOUND_IN_DOC',
                    verified_overall_score: 0,
                    indicator_score_found_only: null,
                    evidence_coverage_pct: 0,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: false,
                    evidence: [
                      {
                        ref_id: 'CUSTOM-REF',
                        module: 'M1',
                        raw_score: null,
                        weighted_score: 0,
                        match_status: 'NOT_FOUND',
                        confidence: 'LOW',
                        document_id: null,
                        filename: null,
                        reasoning: '',
                        self_claimed_score: 2,
                        is_contradiction: true,
                      },
                    ],
                    uploaded_documents: [],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      });
      renderWithProvider(<QualificationFormWithSession />);
      await waitFor(() => {
        expect(screen.getByTestId('compact-summary-row')).toBeInTheDocument();
      });
      fireEvent.click(screen.getByTestId('reset-staged-docs'));
      expect(screen.queryByTestId('compact-summary-row')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('zeroes unlinked verified rows (no file), re-caps M2-Q3/Q4 strictly at selection, and maps legacy 100% Advance Payment safely on hydration', async () => {
    const origFetch = global.fetch;
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/api/evaluations?limit=')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: [
              {
                id: 'eval_suneel_bug',
                overallScore: 7.5,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-29T13:30:00Z',
                documents: [],
                questionBreakdown: [
                  { refId: 'M1-Q1', score: 1, weightedScore: 1.25, attachmentName: '', remarks: '' },
                  { refId: 'M2-Q3', score: 1, weightedScore: 0.75, attachmentName: 'lab.pdf', remarks: '' },
                  { refId: 'M2-Q4', score: 0, weightedScore: 0, attachmentName: '', remarks: '' },
                ],
                evidenceRun: {
                  run_id: 'run_suneel_1',
                  rubric_version: 'v1.0',
                  prompt_version: 'v2.0',
                  model_id: 'gemini',
                  threshold_config_version: 'v1.0',
                  identity_status: 'MATCHED',
                  verified_overall_score: 7.5,
                  indicator_score_found_only: 100,
                  evidence_coverage_pct: 8.33,
                  status: 'DISQUALIFIED SUPPLIER',
                  contradiction_count: 1,
                  conflict_count: 0,
                  security_flags: [],
                  manual_review_required: true,
                  uploaded_documents: [
                    { doc_id: 'doc_lab', filename: 'lab.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                  ],
                  criteria_results: [
                    {
                      ref_id: 'M1-Q1',
                      module: 'M1',
                      selected_option: '100% Advance Payment',
                      raw_score: 0,
                      weighted_score: 0,
                      match_status: 'NOT_FOUND',
                      confidence: 'LOW',
                      document_id: null,
                      filename: null,
                      reasoning: '',
                      self_claimed_score: 0,
                      is_contradiction: false,
                    },
                    {
                      ref_id: 'M2-Q3',
                      module: 'M2',
                      max_weight: 3.75,
                      raw_score: 5,
                      evidence_raw_score: 5,
                      weighted_score: 3.75,
                      match_status: 'VERIFIED_MATCH',
                      confidence: 'HIGH',
                      document_id: 'doc_lab',
                      filename: 'lab.pdf',
                      reasoning: 'Lab cert verified',
                      self_claimed_score: 1,
                      is_contradiction: true,
                    },
                    {
                      ref_id: 'M2-Q4',
                      module: 'M2',
                      max_weight: 3.75,
                      raw_score: 5,
                      evidence_raw_score: 5,
                      weighted_score: 3.75,
                      match_status: 'VERIFIED_MATCH',
                      confidence: 'HIGH',
                      document_id: null,
                      filename: null,
                      reasoning: 'Orphaned',
                      self_claimed_score: 0,
                      is_contradiction: true,
                    },
                  ],
                },
              },
            ],
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      await waitFor(() => {
        expect(screen.getAllByRole('combobox')[0]).toHaveValue('0');
      });

      fireEvent.click(screen.getAllByRole('button', { name: /Technical Capabilities/i })[0]);
      expect(screen.getByText('+0.75 / 3.75')).toBeInTheDocument();
      expect(screen.queryByText('+3.75 / 3.75')).not.toBeInTheDocument();
      expect(screen.getByText('Verified · 20% Match')).toBeInTheDocument();
      expect(screen.getByText('Verified · 20% Match')).toHaveAttribute(
        'title',
        'Capped at your selection: 0.75 / 3.75 pts (document supports 3.75 / 3.75 pts — update Compliance Option to claim higher).'
      );
      expect(screen.getByText('Verified: 0.75 / 15 pts • Your Selection: 1.5 / 15')).toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('1%');

      fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: '5' } });
      expect(screen.getByText('+3.75 / 3.75')).toBeInTheDocument();
      expect(screen.getByText('Verified · 100% Match')).toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('4%');

      fireEvent.change(screen.getAllByRole('combobox')[2], { target: { value: '1' } });
      expect(screen.getByText('+0.75 / 3.75')).toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('1%');
    } finally {
      global.fetch = origFetch;
    }
  });

  it('rejects unsupported extensions (.svg/.gif) and >25MB files client-side without calling analyze-documents', async () => {
    const origFetch = global.fetch;
    const fetchMock = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: [] }),
    })) as jest.Mock;
    global.fetch = fetchMock;

    try {
      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      const multiInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      expect(multiInput.getAttribute('accept')).toContain('.webp');
      expect(multiInput.getAttribute('accept')).not.toContain('.svg');

      fetchMock.mockClear();

      fireEvent.change(multiInput, {
        target: { files: [new File(['<svg/>'], 'evil.svg', { type: 'image/svg+xml' })] },
      });
      await waitFor(() => {
        expect(screen.getByText(/Unsupported file format "\.svg"/i)).toBeInTheDocument();
      });

      const hugeFile = new File(['x'], 'oversized.jpg', { type: 'image/jpeg' });
      Object.defineProperty(hugeFile, 'size', { value: 26 * 1024 * 1024 });
      fireEvent.change(multiInput, { target: { files: [hugeFile] } });
      await waitFor(() => {
        expect(screen.getByText(/exceeds the maximum allowed size of 25 MB/i)).toBeInTheDocument();
      });

      const analyzeCalls = fetchMock.mock.calls.filter(([url]) => String(url).includes('/analyze-documents'));
      expect(analyzeCalls).toHaveLength(0);
    } finally {
      global.fetch = origFetch;
    }
  });

  it('validates row-level Attach/Change picker with accept list, pre-flight rejection, and image-only >10MB warning', async () => {
    const origFetch = global.fetch;
    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).includes('/analyze-documents')) {
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: 'run_row_preflight',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: false,
              criteria_results: [],
              uploaded_documents: [],
            },
          }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;
    global.fetch = fetchMock;

    try {
      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      const multiInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      const rowInputs = Array.from(document.querySelectorAll('input[type="file"]:not([multiple])')) as HTMLInputElement[];
      expect(rowInputs.length).toBeGreaterThan(0);
      const rowInput = rowInputs[0];
      expect(rowInput.getAttribute('accept')).toBe(multiInput.getAttribute('accept'));

      fetchMock.mockClear();

      // Reject .svg on row picker without calling analyze-documents
      fireEvent.change(rowInput, {
        target: { files: [new File(['<svg/>'], 'bad.svg', { type: 'image/svg+xml' })] },
      });
      await waitFor(() => {
        expect(screen.getByText(/Unsupported file format "\.svg"/i)).toBeInTheDocument();
      });

      // Reject .gif on row picker without calling analyze-documents
      fireEvent.change(rowInput, {
        target: { files: [new File(['GIF89a'], 'anim.gif', { type: 'image/gif' })] },
      });
      await waitFor(() => {
        expect(screen.getByText(/Unsupported file format "\.gif"/i)).toBeInTheDocument();
      });

      // Reject >25MB file on row picker without calling analyze-documents
      const hugeRowFile = new File(['x'], 'too_big.jpg', { type: 'image/jpeg' });
      Object.defineProperty(hugeRowFile, 'size', { value: 26 * 1024 * 1024 });
      fireEvent.change(rowInput, { target: { files: [hugeRowFile] } });
      await waitFor(() => {
        expect(screen.getByText(/exceeds the maximum allowed size of 25 MB/i)).toBeInTheDocument();
      });
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/analyze-documents'))).toHaveLength(0);

      // 10-25MB image is rejected pre-flight and does NOT call analyze-documents
      const bigImg = new File(['x'], 'phone_cert.jpg', { type: 'image/jpeg' });
      Object.defineProperty(bigImg, 'size', { value: 12 * 1024 * 1024 });
      fireEvent.change(rowInput, { target: { files: [bigImg] } });
      await waitFor(() => {
        expect(screen.getByText(/exceeds 10 MB — automated scan requires images under 10 MB/i)).toBeInTheDocument();
      });
      expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/analyze-documents'))).toHaveLength(0);

      // 10-25MB PDF proceeds cleanly and does NOT show the 10MB image error
      const bigPdf = new File(['%PDF-1.4'], 'contract.pdf', { type: 'application/pdf' });
      Object.defineProperty(bigPdf, 'size', { value: 12 * 1024 * 1024 });
      fireEvent.change(rowInput, { target: { files: [bigPdf] } });
      await waitFor(() => {
        expect(fetchMock.mock.calls.filter(([url]) => String(url).includes('/analyze-documents'))).toHaveLength(1);
      });
      expect(screen.queryByText(/exceeds 10 MB — automated scan requires images under 10 MB/i)).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
    }
  });

  it('tracks 3 NEEDS_MANUAL_REVIEW attempts across replace/delete, resets on VERIFIED_MATCH, and flips to Category Manager handoff on submit', async () => {
    window.localStorage.clear();
    const origFetch = global.fetch;
    let scanMode: 'manual' | 'verified' = 'manual';
    let scanCounter = 0;

    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/analyze-documents')) {
        scanCounter += 1;
        const isManual = scanMode === 'manual';
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: `run_att_${scanCounter}`,
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: isManual ? 'NOT_FOUND_IN_DOC' : 'MATCHED',
              verified_overall_score: isManual ? 0 : 6.25,
              indicator_score_found_only: isManual ? null : 100,
              evidence_coverage_pct: isManual ? 0 : 4.17,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: isManual,
              criteria_results: [
                {
                  ref_id: 'M1-Q1',
                  module: 'M1',
                  parameter: 'Commercial Payment Terms',
                  max_weight: 6.25,
                  raw_score: isManual ? null : 5,
                  weighted_score: isManual ? 0 : 6.25,
                  match_status: isManual ? 'NEEDS_MANUAL_REVIEW' : 'VERIFIED_MATCH',
                  confidence: isManual ? 'LOW' : 'HIGH',
                  document_id: `doc_att_${scanCounter}`,
                  filename: `terms_${scanCounter}.pdf`,
                  reasoning: isManual ? 'Unclear scan quality.' : 'Verified Net 60.',
                  is_contradiction: false,
                },
              ],
              uploaded_documents: [
                {
                  document_id: `doc_att_${scanCounter}`,
                  filename: `terms_${scanCounter}.pdf`,
                  mime_type: 'application/pdf',
                  size_bytes: 100,
                  storage_provider: 'r2',
                  storage_available: true,
                },
              ],
            },
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations') && init?.method === 'POST') {
        return {
          ok: true,
          json: async () => ({ success: true, data: { id: 'ev_submitted_1', overallScore: 0, status: 'DISQUALIFIED SUPPLIER' } }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const { unmount } = renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      const rowInput = document.querySelectorAll('input[type="file"]:not([multiple])')[0] as HTMLInputElement;

      // Attempt 1
      fireEvent.change(rowInput, {
        target: { files: [new File(['%PDF-1.4'], 'terms_1.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Please check your document and upload it again.')).toBeInTheDocument();
      });
      expect(screen.getByText('Please check your document and upload it again.')).toHaveAttribute(
        'title',
        'Unclear scan quality. (Attempt 1 of 3.)'
      );
      expect(screen.queryByText('This file will be reviewed by a Category Manager.')).not.toBeInTheDocument();

      // Replace file (Change) -> Attempt 2 (count must NOT reset on delete/change)
      fireEvent.change(rowInput, {
        target: { files: [new File(['%PDF-1.4'], 'terms_2.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Please check your document and upload it again.')).toHaveAttribute(
          'title',
          'Unclear scan quality. (Attempt 2 of 3.)'
        );
      });
      expect(screen.queryByText('This file will be reviewed by a Category Manager.')).not.toBeInTheDocument();

      // Attempt 3 -> automatically switches to Category Manager handoff
      fireEvent.change(rowInput, {
        target: { files: [new File(['%PDF-1.4'], 'terms_3.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('This file will be reviewed by a Category Manager.')).toBeInTheDocument();
      });
      expect(screen.queryByText('Please check your document and upload it again.')).not.toBeInTheDocument();

      // Verified match resets attempt count back to 0
      scanMode = 'verified';
      fireEvent.change(rowInput, {
        target: { files: [new File(['%PDF-1.4'], 'terms_4.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.queryByText('This file will be reviewed by a Category Manager.')).not.toBeInTheDocument();
      });

      // Next manual review after reset starts fresh at Attempt 1
      scanMode = 'manual';
      fireEvent.change(rowInput, {
        target: { files: [new File(['%PDF-1.4'], 'terms_5.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Please check your document and upload it again.')).toHaveAttribute(
          'title',
          'Unclear scan quality. (Attempt 1 of 3.)'
        );
      });

      // Unmount and re-mount simulating reload with submitted evaluation -> must show CM handoff (never retry copy)
      unmount();
      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        if (String(url).includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'ev_submitted_1',
                  overallScore: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-30 10:00:00 UTC',
                  questionBreakdown: [
                    { refId: 'M1-Q1', score: 0, weightedScore: 0, attachmentName: 'terms_5.pdf', remarks: '' },
                  ],
                  documents: [{ id: 'doc_sub', type: 'Commercial Payment Terms', name: 'terms_5.pdf', uploadDate: '2026-12-30', verified: false, status: 'Pending' }],
                  evidenceRun: {
                    run_id: 'run_sub_1',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'mock',
                    threshold_config_version: 'v1.0',
                    identity_status: 'NOT_FOUND_IN_DOC',
                    verified_overall_score: 0,
                    indicator_score_found_only: null,
                    evidence_coverage_pct: 0,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: true,
                    criteria_results: [
                      {
                        ref_id: 'M1-Q1',
                        module: 'M1',
                        parameter: 'Commercial Payment Terms',
                        max_weight: 6.25,
                        raw_score: null,
                        weighted_score: 0,
                        match_status: 'NEEDS_MANUAL_REVIEW',
                        confidence: 'LOW',
                        filename: 'terms_5.pdf',
                        reasoning: 'Unclear scan quality.',
                        is_contradiction: false,
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();
      await waitFor(() => {
        expect(screen.getByText('This file will be reviewed by a Category Manager.')).toBeInTheDocument();
      });
      expect(screen.queryByText('Please check your document and upload it again.')).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('covers all 7 edge cases: key stability, failed submit, submitted re-scan/resubmit, delete, cross-row isolation, hard error, and expanded panel parity', async () => {
    window.localStorage.clear();
    const origFetch = global.fetch;

    // Part A: race window (myVendorRecord delayed), delete between Attempt 1 & 2,
    // cross-row isolation (M1-Q2), hard error (INVALID_IMAGE) not incrementing counter,
    // failed POST /api/evaluations keeping retry copy, and expanded panel parity.
    let resolveVendorFetch: ((res: Response) => void) | null = null;
    let nextScanStatus: 'NEEDS_MANUAL_REVIEW' | 'INVALID_IMAGE' = 'NEEDS_MANUAL_REVIEW';
    let scanSeq = 0;

    global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
      const target = String(url);
      if (target.includes('/api/vendors')) {
        return new Promise<Response>((resolve) => {
          resolveVendorFetch = resolve;
        });
      }
      if (target.includes('/analyze-documents')) {
        scanSeq += 1;
        const formData = init?.body as FormData | undefined;
        const refId = (formData?.get('target_ref_id') as string) || 'M1-Q1';
        const isManual = nextScanStatus === 'NEEDS_MANUAL_REVIEW';
        return {
          ok: true,
          json: async () => ({
            success: true,
            data: {
              run_id: `run_edge_${scanSeq}`,
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'NOT_FOUND_IN_DOC',
              verified_overall_score: 0,
              indicator_score_found_only: null,
              evidence_coverage_pct: 0,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: true,
              criteria_results: [
                {
                  ref_id: refId,
                  module: 'M1',
                  parameter: refId === 'M1-Q1' ? 'Commercial Payment Terms' : 'Fixed Price Contract (12 Mo)',
                  max_weight: 6.25,
                  raw_score: null,
                  weighted_score: 0,
                  match_status: nextScanStatus,
                  confidence: 'LOW',
                  document_id: `doc_edge_${scanSeq}`,
                  filename: `edge_${scanSeq}.pdf`,
                  reasoning: isManual ? 'Unclear scan.' : 'File is not a valid JPG, PNG, or WebP image.',
                  is_contradiction: false,
                },
              ],
              uploaded_documents: [
                {
                  document_id: `doc_edge_${scanSeq}`,
                  filename: `edge_${scanSeq}.pdf`,
                  mime_type: 'application/pdf',
                  size_bytes: 100,
                  storage_provider: 'r2',
                  storage_available: true,
                },
              ],
            },
          }),
        } as unknown as Response;
      }
      if (target.includes('/api/evaluations') && init?.method === 'POST') {
        return {
          ok: false,
          status: 500,
          json: async () => ({ success: false, error: 'Server temporarily unavailable' }),
        } as unknown as Response;
      }
      return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
    }) as jest.Mock;

    try {
      const { unmount } = renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      const rowInputs = Array.from(document.querySelectorAll('input[type="file"]:not([multiple])')) as HTMLInputElement[];
      const q1Input = rowInputs[0];
      const q2Input = rowInputs[1];

      // 1. Attempt 1 while myVendorRecord is still unresolved
      fireEvent.change(q1Input, {
        target: { files: [new File(['%PDF-1.4'], 'edge_1.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Please check your document and upload it again.')).toHaveAttribute(
          'title',
          'Unclear scan. (Attempt 1 of 3.)'
        );
      });

      // Resolve myVendorRecord.id now — key must NOT change or reset Attempt 1
      if (resolveVendorFetch) {
        (resolveVendorFetch as (res: Response) => void)({
          ok: true,
          json: async () => ({ success: true, data: [{ id: 'vendor-resolved-999', name: 'Test Vendor Co', email: 'vendor@example.com' }] }),
        } as unknown as Response);
      }

      // 2. Expanded Document Check Summary panel parity on Attempt 1
      fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));
      await waitFor(() => {
        expect(screen.getAllByText('Please check your document and upload it again.')).toHaveLength(2);
      });

      // 3. Failed POST /api/evaluations keeps retry copy (must NOT flip to CM handoff)
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(screen.queryByText('This file will be reviewed by a Category Manager.')).not.toBeInTheDocument();
        expect(screen.getAllByText('Please check your document and upload it again.')).toHaveLength(2);
      });

      // 4. Hard error (INVALID_IMAGE) after Attempt 1 shows specific error and does NOT increment counter
      nextScanStatus = 'INVALID_IMAGE';
      fireEvent.change(q1Input, {
        target: { files: [new File(['%PDF-1.4'], 'edge_2.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getAllByText('Invalid Image').length).toBeGreaterThan(0);
      });
      expect(screen.queryByText('Please check your document and upload it again.')).not.toBeInTheDocument();

      // 5. Explicit Delete (×) on M1-Q1 does NOT reset counter -> next NEEDS_MANUAL_REVIEW is Attempt 2
      nextScanStatus = 'NEEDS_MANUAL_REVIEW';
      fireEvent.click(screen.getByRole('button', { name: /Remove edge_2\.pdf/i }));
      fireEvent.change(q1Input, {
        target: { files: [new File(['%PDF-1.4'], 'edge_3.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        const retryNodes = screen.getAllByText('Please check your document and upload it again.');
        expect(retryNodes).toHaveLength(2);
        retryNodes.forEach((node) => {
          expect(node).toHaveAttribute('title', 'Unclear scan. (Attempt 2 of 3.)');
        });
      });

      // 6. Cross-row isolation: scanning M1-Q2 becomes Attempt 1, M1-Q1 stays Attempt 2
      fireEvent.change(q2Input, {
        target: { files: [new File(['%PDF-1.4'], 'edge_4.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        const titles = screen
          .getAllByText('Please check your document and upload it again.')
          .map((n) => n.getAttribute('title'));
        expect(titles).toContain('Unclear scan. (Attempt 2 of 3.)');
        expect(titles).toContain('Unclear scan. (Attempt 1 of 3.)');
      });

      // 7. Attempt 3 on M1-Q1 flips both row and expanded panel to CM handoff
      fireEvent.change(q1Input, {
        target: { files: [new File(['%PDF-1.4'], 'edge_5.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getAllByText('This file will be reviewed by a Category Manager.')).toHaveLength(2);
      });

      unmount();

      // Part B: Already-submitted evaluation with M1-Q1 & M1-Q2 in NEEDS_MANUAL_REVIEW:
      // re-scan ONLY M1-Q1 -> M1-Q1 shows retry copy, M1-Q2 stays on CM handoff;
      // resubmit succeeds -> M1-Q1 flips back to CM handoff (both row & expanded panel).
      window.localStorage.clear();
      let resubmitted = false;
      global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          const q1File = resubmitted ? 'q1_new.pdf' : 'q1.pdf';
          const q1Reason = resubmitted ? 'Still unclear.' : 'Unclear q1.';
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'ev_resub_1',
                  overallScore: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-30 10:00:00 UTC',
                  questionBreakdown: [
                    { refId: 'M1-Q1', score: 0, weightedScore: 0, attachmentName: q1File, remarks: '' },
                    { refId: 'M1-Q2', score: 0, weightedScore: 0, attachmentName: 'q2.pdf', remarks: '' },
                  ],
                  documents: [
                    { id: 'd1', type: 'Commercial Payment Terms', name: q1File, uploadDate: '2026-12-30', verified: false, status: 'Pending' },
                    { id: 'd2', type: 'Fixed Price Contract (12 Mo)', name: 'q2.pdf', uploadDate: '2026-12-30', verified: false, status: 'Pending' },
                  ],
                  evidenceRun: {
                    run_id: resubmitted ? 'run_resub_q1' : 'run_resub_0',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'mock',
                    threshold_config_version: 'v1.0',
                    identity_status: 'NOT_FOUND_IN_DOC',
                    verified_overall_score: 0,
                    indicator_score_found_only: null,
                    evidence_coverage_pct: 0,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: true,
                    criteria_results: [
                      {
                        ref_id: 'M1-Q1',
                        module: 'M1',
                        parameter: 'Commercial Payment Terms',
                        max_weight: 6.25,
                        raw_score: null,
                        weighted_score: 0,
                        match_status: 'NEEDS_MANUAL_REVIEW',
                        confidence: 'LOW',
                        filename: q1File,
                        reasoning: q1Reason,
                        is_contradiction: false,
                      },
                      {
                        ref_id: 'M1-Q2',
                        module: 'M1',
                        parameter: 'Fixed Price Contract (12 Mo)',
                        max_weight: 6.25,
                        raw_score: null,
                        weighted_score: 0,
                        match_status: 'NEEDS_MANUAL_REVIEW',
                        confidence: 'LOW',
                        filename: 'q2.pdf',
                        reasoning: 'Unclear q2.',
                        is_contradiction: false,
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        if (target.includes('/analyze-documents')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_resub_q1',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'NOT_FOUND_IN_DOC',
                verified_overall_score: 0,
                indicator_score_found_only: null,
                evidence_coverage_pct: 0,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: true,
                criteria_results: [
                  {
                    ref_id: 'M1-Q1',
                    module: 'M1',
                    parameter: 'Commercial Payment Terms',
                    max_weight: 6.25,
                    raw_score: null,
                    weighted_score: 0,
                    match_status: 'NEEDS_MANUAL_REVIEW',
                    confidence: 'LOW',
                    document_id: 'doc_q1_new',
                    filename: 'q1_new.pdf',
                    reasoning: 'Still unclear.',
                    is_contradiction: false,
                  },
                ],
                uploaded_documents: [
                  { document_id: 'doc_q1_new', filename: 'q1_new.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations') && init?.method === 'POST') {
          resubmitted = true;
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                id: 'ev_resub_2',
                overallScore: 0,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-30 10:05:00 UTC',
                evidenceRun: {
                  run_id: 'run_resub_q1',
                  rubric_version: 'v1.0',
                  prompt_version: 'v2.0',
                  model_id: 'mock',
                  threshold_config_version: 'v1.0',
                  identity_status: 'NOT_FOUND_IN_DOC',
                  verified_overall_score: 0,
                  indicator_score_found_only: null,
                  evidence_coverage_pct: 0,
                  status: 'DISQUALIFIED SUPPLIER',
                  contradiction_count: 0,
                  conflict_count: 0,
                  security_flags: [],
                  manual_review_required: true,
                  criteria_results: [
                    {
                      ref_id: 'M1-Q1',
                      module: 'M1',
                      parameter: 'Commercial Payment Terms',
                      max_weight: 6.25,
                      raw_score: null,
                      weighted_score: 0,
                      match_status: 'NEEDS_MANUAL_REVIEW',
                      confidence: 'LOW',
                      filename: 'q1_new.pdf',
                      reasoning: 'Still unclear.',
                      is_contradiction: false,
                    },
                    {
                      ref_id: 'M1-Q2',
                      module: 'M1',
                      parameter: 'Fixed Price Contract (12 Mo)',
                      max_weight: 6.25,
                      raw_score: null,
                      weighted_score: 0,
                      match_status: 'NEEDS_MANUAL_REVIEW',
                      confidence: 'LOW',
                      filename: 'q2.pdf',
                      reasoning: 'Unclear q2.',
                      is_contradiction: false,
                    },
                  ],
                },
                criterionReviews: {},
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      // Both submitted rows start on CM handoff
      await waitFor(() => {
        expect(screen.getAllByText('This file will be reviewed by a Category Manager.')).toHaveLength(2);
      });

      // Re-scan ONLY M1-Q1
      const resubRowInputs = Array.from(document.querySelectorAll('input[type="file"]:not([multiple])')) as HTMLInputElement[];
      fireEvent.change(resubRowInputs[0], {
        target: { files: [new File(['%PDF-1.4'], 'q1_new.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getByText('Please check your document and upload it again.')).toHaveAttribute(
          'title',
          'Still unclear. (Attempt 1 of 3.)'
        );
        expect(screen.getByText('This file will be reviewed by a Category Manager.')).toBeInTheDocument();
      });

      // Expand panel to confirm parity in submitted re-scan state
      fireEvent.click(screen.getByRole('button', { name: /View All Checks/i }));
      await waitFor(() => {
        expect(screen.getAllByText('Please check your document and upload it again.')).toHaveLength(2);
        expect(screen.getAllByText('This file will be reviewed by a Category Manager.')).toHaveLength(2);
      });

      // Resubmit succeeds -> M1-Q1 immediately flips back to CM handoff everywhere and opens Detailed Report
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(screen.queryByText('Please check your document and upload it again.')).not.toBeInTheDocument();
        expect(screen.getAllByText('This file will be reviewed by a Category Manager.')).toHaveLength(4);
        expect(screen.getByText('360° AI Evaluation Comprehensive Report')).toBeInTheDocument();
      });
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('Issues #1-#6 regression: removes deleted files on submit, stays on page & opens report with remarks, hides DISQUALIFIED SUPPLIER, shows header timestamp & propagates approved override, replaces old submission cleanly', async () => {
    const origFetch = global.fetch;
    let submittedPayload: Record<string, any> = {};
    let latestServerEval: Record<string, any> = {
      id: 'eval_old_1',
      overallScore: 11.25,
      status: 'DISQUALIFIED SUPPLIER',
      submissionDate: '2026-12-30T12:48:00.000Z',
      questionBreakdown: [
        { refId: 'M1-Q1', score: 0, weightedScore: 0, attachmentName: '01_M1-Q1_Unrelated.pdf', remarks: 'old remark Q1', remark_status: 'APPROVED' },
        { refId: 'M1-Q2', score: 5, weightedScore: 6.25, attachmentName: '02_M1-Q2_Fixed.pdf', remarks: 'old remark Q2', remark_status: 'REJECTED', reviewer_note: 'old reject note' },
      ],
      documents: [
        { id: 'd1', type: 'Commercial Payment Terms', name: '01_M1-Q1_Unrelated.pdf', uploadDate: '2026-12-30', verified: false, status: 'Pending' },
        { id: 'd2', type: 'Fixed Price Contract (12 Mo)', name: '02_M1-Q2_Fixed.pdf', uploadDate: '2026-12-30', verified: false, status: 'Pending' },
      ],
      criterionReviews: {
        'M1-Q1': {
          evaluation_id: 'eval_old_1',
          ref_id: 'M1-Q1',
          vendor_remarks: 'old remark Q1',
          remark_status: 'APPROVED',
          reviewer_note: 'Approved with 5/5 override',
          original_ai_raw_score: null,
          original_ai_weighted_score: null,
          manual_override_raw_score: 5,
          manual_override_weighted_score: 6.25,
          reviewed_by_user_id: 'cm-1',
          reviewed_by_role: 'category_manager',
          reviewed_by_name: 'CM Reviewer',
          reviewed_at: '2026-12-30T12:55:00.000Z',
        },
        'M1-Q2': {
          evaluation_id: 'eval_old_1',
          ref_id: 'M1-Q2',
          vendor_remarks: 'old remark Q2',
          remark_status: 'REJECTED',
          reviewer_note: 'old reject note',
          original_ai_raw_score: 5,
          original_ai_weighted_score: 6.25,
          manual_override_raw_score: null,
          manual_override_weighted_score: null,
          reviewed_by_user_id: 'cm-1',
          reviewed_by_role: 'category_manager',
          reviewed_by_name: 'CM Reviewer',
          reviewed_at: '2026-12-30T12:55:00.000Z',
        },
      },
      evidenceRun: {
        run_id: 'run_old_1',
        rubric_version: 'v1.0',
        prompt_version: 'v2.0',
        model_id: 'mock',
        threshold_config_version: 'v1.0',
        identity_status: 'MATCHED',
        verified_overall_score: 6.25,
        indicator_score_found_only: 100,
        evidence_coverage_pct: 4.17,
        status: 'DISQUALIFIED SUPPLIER',
        contradiction_count: 0,
        conflict_count: 0,
        security_flags: ['Old security flag'],
        manual_review_required: false,
        uploaded_documents: [
          { doc_id: 'doc_1', filename: '01_M1-Q1_Unrelated.pdf', mime_type: 'application/pdf', size_bytes: 120, storage_provider: 'r2', storage_available: true },
          { doc_id: 'doc_2', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 120, storage_provider: 'r2', storage_available: true },
        ],
        criteria_results: [
          {
            ref_id: 'M1-Q1',
            module: 'M1',
            parameter: 'Commercial Payment Terms',
            max_weight: 6.25,
            raw_score: null,
            weighted_score: 0,
            match_status: 'IRRELEVANT_DOCUMENT',
            confidence: 'LOW',
            document_id: 'doc_1',
            filename: '01_M1-Q1_Unrelated.pdf',
            reasoning: 'Unrelated File',
            is_contradiction: false,
          },
          {
            ref_id: 'M1-Q2',
            module: 'M1',
            parameter: 'Fixed Price Contract (12 Mo)',
            max_weight: 6.25,
            raw_score: 5,
            weighted_score: 6.25,
            match_status: 'VERIFIED_MATCH',
            confidence: 'HIGH',
            document_id: 'doc_2',
            filename: '02_M1-Q2_Fixed.pdf',
            reasoning: 'Fixed 12 months verified.',
            is_contradiction: false,
          },
        ],
      },
    };

    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({ success: true, data: [latestServerEval] }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations') && init?.method === 'POST') {
          submittedPayload = JSON.parse(String(init.body || '{}'));
          latestServerEval = {
            id: submittedPayload?.id || 'eval_new_2',
            overallScore: 6.25,
            status: 'DISQUALIFIED SUPPLIER',
            submissionDate: '2026-12-30T13:30:00.000Z',
            retained_ref_ids: submittedPayload?.retained_ref_ids,
            removed_ref_ids: submittedPayload?.removed_ref_ids,
            questionBreakdown: submittedPayload?.questionBreakdown || [],
            documents: submittedPayload?.documents || [],
            criterionReviews: {},
            evidenceRun: {
              run_id: 'run_new_2',
              rubric_version: 'v1.0',
              prompt_version: 'v2.0',
              model_id: 'mock',
              threshold_config_version: 'v1.0',
              identity_status: 'MATCHED',
              verified_overall_score: 6.25,
              indicator_score_found_only: 100,
              evidence_coverage_pct: 4.17,
              status: 'DISQUALIFIED SUPPLIER',
              contradiction_count: 0,
              conflict_count: 0,
              security_flags: [],
              manual_review_required: false,
              uploaded_documents: [
                { doc_id: 'doc_2_new', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 120, storage_provider: 'r2', storage_available: true },
              ],
              criteria_results: [
                {
                  ref_id: 'M1-Q2',
                  module: 'M1',
                  parameter: 'Fixed Price Contract (12 Mo)',
                  max_weight: 6.25,
                  raw_score: 5,
                  weighted_score: 6.25,
                  match_status: 'VERIFIED_MATCH',
                  confidence: 'HIGH',
                  document_id: 'doc_2_new',
                  filename: '02_M1-Q2_Fixed.pdf',
                  reasoning: 'Fixed 12 months verified.',
                  is_contradiction: false,
                },
              ],
            },
          };
          return {
            ok: true,
            json: async () => ({ success: true, data: latestServerEval }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      const onBack = jest.fn();
      const firstMount = renderWithProvider(<QualificationFormWithSession onBack={onBack} />);
      await waitForFormLoaded();

      // Issue #5a: Reviewer override on M1-Q1 (6.25) + M1-Q2 (6.25) = 12.5 -> 13% header, 50% M1 tab!
      await waitFor(() => {
        expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('13%');
        expect(screen.getByRole('button', { name: '1 Commercial Terms' })).toHaveTextContent('50%');
        expect(screen.getAllByText('+6.25 / 6.25').length).toBeGreaterThanOrEqual(2);
      });

      // Issue #5b & #4: No green banner, no DISQUALIFIED SUPPLIER text, IST timestamp shown beside VERIFIED SCORE
      expect(screen.queryByText(/Previously Submitted Evaluation/i)).not.toBeInTheDocument();
      expect(screen.queryByText(/DISQUALIFIED SUPPLIER/i)).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-submission-timestamp')).toHaveTextContent(/30 Dec 2026.*IST/i);

      // Issue #1: Delete M1-Q1 via row × button before submit
      fireEvent.click(screen.getByRole('button', { name: 'Remove file for M1-Q1' }));
      expect(screen.queryByTitle('01_M1-Q1_Unrelated.pdf')).not.toBeInTheDocument();
      expect(screen.getByTitle('02_M1-Q2_Fixed.pdf')).toBeInTheDocument();

      // Issue #2, #3, #4, #6: Submit -> stay on page, open Comprehensive Report, show verification notice & remarks, NO DISQUALIFIED SUPPLIER, NO old Approved/Rejected badges or old files/flags
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(screen.getByText('360° AI Evaluation Comprehensive Report')).toBeInTheDocument();
      });
      expect(onBack).not.toHaveBeenCalled();
      expect(submittedPayload.id).not.toBe('eval_old_1');
      expect(submittedPayload.previous_evaluation_id).toBe('eval_old_1');
      expect(submittedPayload.removed_ref_ids).toContain('M1-Q1');
      expect(submittedPayload.retained_ref_ids).toContain('M1-Q2');
      expect(submittedPayload.documents.some((d: any) => d.name === '01_M1-Q1_Unrelated.pdf')).toBe(false);

      expect(screen.getByTestId('detailed-report-verification-notice')).toHaveTextContent(
        'Once your data has been verified, your score will be updated.'
      );
      expect(screen.getByTestId('detailed-report-reviews')).toHaveTextContent('old remark Q1');
      expect(screen.queryByText(/DISQUALIFIED SUPPLIER/i)).not.toBeInTheDocument();
      expect(screen.queryByText('Approved')).not.toBeInTheDocument();
      expect(screen.queryByText('Rejected')).not.toBeInTheDocument();
      expect(screen.queryByText('Old security flag')).not.toBeInTheDocument();
      expect(screen.queryByTitle('01_M1-Q1_Unrelated.pdf')).not.toBeInTheDocument();

      // Reload/remount keeps ONLY the new submission (no resurrection of deleted M1-Q1)
      firstMount.unmount();
      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();
      await waitFor(() => {
        expect(screen.getByTestId('banner-submission-timestamp')).toBeInTheDocument();
      });
      expect(screen.queryByTitle('01_M1-Q1_Unrelated.pdf')).not.toBeInTheDocument();
      expect(screen.getByTitle('02_M1-Q2_Fixed.pdf')).toBeInTheDocument();
      expect(screen.queryByText(/DISQUALIFIED SUPPLIER/i)).not.toBeInTheDocument();
      expect(screen.queryByTestId('vendor-review-badge-M1-Q1')).not.toBeInTheDocument();
      expect(screen.getByTestId('banner-verified-score')).toHaveTextContent('6%');
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('Issue #3 empty remarks & Issue #2 failed submit does not open report modal', async () => {
    const origFetch = global.fetch;
    let postAttempted = false;
    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
        }
        if (target.includes('/api/evaluations') && init?.method === 'POST') {
          postAttempted = true;
          return { ok: false, status: 500, json: async () => ({ success: false, error: 'Server error' }) } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      const onBack = jest.fn();
      renderWithProvider(<QualificationFormWithSession onBack={onBack} />);
      await waitForFormLoaded();

      // Failed submit does NOT redirect or open report modal
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(postAttempted).toBe(true);
        expect(screen.getByRole('button', { name: /Submit Final Qualification/i })).not.toBeDisabled();
      });
      expect(onBack).not.toHaveBeenCalled();
      expect(screen.queryByText('360° AI Evaluation Comprehensive Report')).not.toBeInTheDocument();

      // Opening Detailed Report manually shows empty remarks state + verification copy + no DISQUALIFIED SUPPLIER
      fireEvent.click(screen.getByRole('button', { name: /View Detailed Report/i }));
      expect(screen.getByText('No remarks added for this submission.')).toBeInTheDocument();
      expect(screen.getByTestId('detailed-report-verification-notice')).toHaveTextContent(
        'Once your data has been verified, your score will be updated.'
      );
      expect(screen.queryByText(/DISQUALIFIED SUPPLIER/i)).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('Issue #5 score consistency: includes hydrated run_id BEFORE newly scanned row run_ids on submit (prevents 11.25% vs 17.5% drop)', async () => {
    const origFetch = global.fetch;
    let submittedPayload: Record<string, any> = {};
    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'eval_hydrated_m1',
                  overallScore: 6.25,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-30T16:34:00.000Z',
                  questionBreakdown: [
                    { refId: 'M1-Q2', score: 5, weightedScore: 6.25, attachmentName: '02_M1-Q2_Fixed.pdf', remarks: '' },
                  ],
                  documents: [
                    { id: 'd1', type: 'Fixed Price Contract (12 Mo)', name: '02_M1-Q2_Fixed.pdf', uploadDate: '2026-12-30', verified: false, status: 'Pending' },
                  ],
                  evidenceRun: {
                    run_id: 'run_hydrated_m1',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'mock',
                    threshold_config_version: 'v1.0',
                    identity_status: 'MATCHED',
                    verified_overall_score: 6.25,
                    indicator_score_found_only: 100,
                    evidence_coverage_pct: 4.17,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: false,
                    uploaded_documents: [
                      { doc_id: 'doc_m1_q2', filename: '02_M1-Q2_Fixed.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                    ],
                    criteria_results: [
                      {
                        ref_id: 'M1-Q2',
                        module: 'M1',
                        parameter: 'Fixed Price Contract (12 Mo)',
                        max_weight: 6.25,
                        raw_score: 5,
                        weighted_score: 6.25,
                        match_status: 'VERIFIED_MATCH',
                        confidence: 'HIGH',
                        document_id: 'doc_m1_q2',
                        filename: '02_M1-Q2_Fixed.pdf',
                        reasoning: 'Fixed price verified.',
                        is_contradiction: false,
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations/analyze-documents')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                run_id: 'run_new_m2',
                rubric_version: 'v1.0',
                prompt_version: 'v2.0',
                model_id: 'mock',
                threshold_config_version: 'v1.0',
                identity_status: 'MATCHED',
                verified_overall_score: 3.75,
                indicator_score_found_only: 100,
                evidence_coverage_pct: 4.17,
                status: 'DISQUALIFIED SUPPLIER',
                contradiction_count: 0,
                conflict_count: 0,
                security_flags: [],
                manual_review_required: false,
                uploaded_documents: [
                  { doc_id: 'doc_m2_q2', filename: '06_M2-Q2_Eq.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                ],
                criteria_results: [
                  {
                    ref_id: 'M2-Q2',
                    module: 'M2',
                    parameter: 'Equipment Automation',
                    max_weight: 3.75,
                    raw_score: 5,
                    weighted_score: 3.75,
                    match_status: 'VERIFIED_MATCH',
                    confidence: 'HIGH',
                    document_id: 'doc_m2_q2',
                    filename: '06_M2-Q2_Eq.pdf',
                    reasoning: 'CNC verified.',
                    is_contradiction: false,
                  },
                ],
              },
            }),
          } as unknown as Response;
        }
        if (target.includes('/api/evaluations') && init?.method === 'POST') {
          submittedPayload = JSON.parse(String(init.body || '{}'));
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                id: 'eval_merged_2',
                overallScore: 10,
                status: 'DISQUALIFIED SUPPLIER',
                submissionDate: '2026-12-30T16:40:00.000Z',
                criterionReviews: {},
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      await waitFor(() => {
        expect(screen.getByTitle('02_M1-Q2_Fixed.pdf')).toBeInTheDocument();
      });

      // Switch to Module 2 and attach M2-Q2 (new run_new_m2) while M1-Q2 stays from hydrated run_hydrated_m1
      fireEvent.click(screen.getByRole('button', { name: '2 Technical Capabilities' }));
      const rowInputs = Array.from(document.querySelectorAll('input[type="file"]:not([multiple])')) as HTMLInputElement[];
      fireEvent.change(rowInputs[1], {
        target: { files: [new File(['%PDF-1.4'], '06_M2-Q2_Eq.pdf', { type: 'application/pdf' })] },
      });
      await waitFor(() => {
        expect(screen.getAllByTitle('06_M2-Q2_Eq.pdf').length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText('Verified · 20% Match')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(submittedPayload.run_ids).toEqual(['run_hydrated_m1', 'run_new_m2']);
        expect(submittedPayload.run_id).toBe('run_new_m2');
      });
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('dynamically hydrates custom max_weight and N/A denominator without hardcoded weights or NaN%', async () => {
    const origFetch = global.fetch;
    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL) => {
        const target = String(url);
        if (target.includes('/api/evaluations?limit=')) {
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: [
                {
                  id: 'eval_dyn_1',
                  overallScore: 25,
                  status: 'DISQUALIFIED SUPPLIER',
                  submissionDate: '2026-12-31T05:00:00.000Z',
                  questionBreakdown: [
                    { refId: 'M1-Q1', score: 5, weightedScore: 8, attachmentName: '01_M1-Q1.pdf', remarks: '' },
                    { refId: 'M1-Q2', score: 0, weightedScore: 0, attachmentName: '', remarks: 'Not applicable for service' },
                  ],
                  documents: [{ id: 'd1', type: 'Commercial Payment Terms', name: '01_M1-Q1.pdf', uploadDate: '2026-12-31', verified: true, status: 'Verified' }],
                  evidenceRun: {
                    run_id: 'run_dyn_1',
                    rubric_version: 'v1.0',
                    prompt_version: 'v2.0',
                    model_id: 'mock',
                    threshold_config_version: 'v1.0',
                    identity_status: 'MATCHED',
                    verified_overall_score: 40,
                    indicator_score_found_only: 100,
                    evidence_coverage_pct: 50,
                    applicable_count: 1,
                    total_count: 2,
                    status: 'DISQUALIFIED SUPPLIER',
                    contradiction_count: 0,
                    conflict_count: 0,
                    security_flags: [],
                    manual_review_required: false,
                    uploaded_documents: [
                      { doc_id: 'doc_d1', filename: '01_M1-Q1.pdf', mime_type: 'application/pdf', size_bytes: 100, storage_provider: 'r2', storage_available: true },
                    ],
                    criteria_results: [
                      {
                        ref_id: 'M1-Q1',
                        module: 'M1',
                        parameter: 'Commercial Payment Terms',
                        max_weight: 8,
                        raw_max: 5,
                        raw_score: 5,
                        weighted_score: 8,
                        match_status: 'VERIFIED_MATCH',
                        confidence: 'HIGH',
                        document_id: 'doc_d1',
                        filename: '01_M1-Q1.pdf',
                        reasoning: 'Verified Net 60',
                        is_contradiction: false,
                      },
                      {
                        ref_id: 'M1-Q2',
                        module: 'M1',
                        parameter: 'Fixed Price Contract (12 Mo)',
                        max_weight: 8,
                        raw_max: 5,
                        is_not_applicable: true,
                        raw_score: null,
                        weighted_score: 0,
                        match_status: 'NOT_FOUND',
                        confidence: 'LOW',
                        document_id: null,
                        filename: null,
                        reasoning: 'Excluded as N/A',
                        is_contradiction: false,
                      },
                    ],
                  },
                },
              ],
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      await waitFor(() => {
        expect(screen.getByText('+8.00 / 8.00')).toBeInTheDocument();
        expect(screen.getByText('0 (N/A)')).toBeInTheDocument();
      });
      // Fixed per-question weights with denominator reduction: 8 (Q1) + 6.25 (Q3) + 6.25 (Q4) = 20.5 (Q2 excluded as N/A)
      expect(screen.getByText(/Verified: 8 \/ 20\.5 pts/i)).toBeInTheDocument();
      expect(screen.queryByText(/NaN%/)).not.toBeInTheDocument();
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });

  it('wires Not Applicable (N/A) into all 24 dropdowns with fixed weights + denominator reduction, mandatory remarks, submit blocking, and report badge', async () => {
    const origFetch = global.fetch;
    let submittedBody: Record<string, unknown> | null = null;
    try {
      global.fetch = jest.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
        const target = String(url);
        if (init?.method === 'POST' && target.includes('/api/evaluations')) {
          submittedBody = JSON.parse(String(init.body || '{}'));
          return {
            ok: true,
            json: async () => ({
              success: true,
              data: {
                ...submittedBody,
                id: 'eval_na_saved',
                overallScore: 0,
                submissionDate: '2026-12-31T06:00:00.000Z',
                criterionReviews: {},
              },
            }),
          } as unknown as Response;
        }
        return { ok: true, json: async () => ({ success: true, data: [] }) } as unknown as Response;
      }) as jest.Mock;

      renderWithProvider(<QualificationFormWithSession />);
      await waitForFormLoaded();

      // Verify ALL 24 dropdowns (M1-M6, Q1-Q4) render "Not Applicable (N/A)" with value="NA" as the last option
      const tabs = [
        { name: '1 Commercial Terms', prefix: 'M1' },
        { name: '2 Technical Capabilities', prefix: 'M2' },
        { name: '3 Quality & Warranty', prefix: 'M3' },
        { name: '4 Operational Delivery', prefix: 'M4' },
        { name: '5 Financial Stability', prefix: 'M5' },
        { name: '6 Governance & ESG', prefix: 'M6' },
      ];
      for (const tab of tabs) {
        fireEvent.click(screen.getByRole('button', { name: tab.name }));
        for (let qIdx = 1; qIdx <= 4; qIdx += 1) {
          const select = screen.getByTestId(`compliance-select-${tab.prefix}-Q${qIdx}`) as HTMLSelectElement;
          const lastOpt = select.options[select.options.length - 1];
          expect(lastOpt.value).toBe('NA');
          expect(lastOpt.textContent).toBe('Not Applicable (N/A)');
        }
      }

      // Switch to M1, mark M1-Q1 as N/A -> remaining M1-Q2..Q4 STAY 6.25 (NO 8.33!), module total reduces 25 -> 18.75
      fireEvent.click(screen.getByRole('button', { name: '1 Commercial Terms' }));
      fireEvent.change(screen.getByTestId('compliance-select-M1-Q1'), { target: { value: 'NA' } });
      expect(screen.getByTestId('evidence-na-M1-Q1')).toHaveTextContent('Not Required');
      expect(screen.getByTestId('score-na-M1-Q1')).toHaveTextContent('0 (N/A)');
      expect(screen.getByTestId('score-na-M1-Q1')).toHaveAttribute('title', 'Excluded from section & overall total (0 pts).');
      expect(screen.getByTestId('na-required-hint-M1-Q1')).toHaveTextContent('Required');
      expect(screen.getAllByText('0 / 6.25').length).toBeGreaterThanOrEqual(3);
      expect(screen.queryByText(/8\.33/)).not.toBeInTheDocument();
      expect(screen.getByText(/Verified: 0 \/ 18\.75 pts/i)).toBeInTheDocument();

      // Switch to M2, mark M2-Q1 N/A -> remaining rows STAY 3.75 (NO 5.00!), module total reduces 15 -> 11.25
      fireEvent.click(screen.getByRole('button', { name: '2 Technical Capabilities' }));
      fireEvent.change(screen.getByTestId('compliance-select-M2-Q1'), { target: { value: 'NA' } });
      expect(screen.getAllByText('0 / 3.75').length).toBeGreaterThanOrEqual(3);
      expect(screen.queryByText('0 / 5.00')).not.toBeInTheDocument();
      expect(screen.getByText(/Verified: 0 \/ 11\.25 pts/i)).toBeInTheDocument();
      // Add valid justification for M2-Q1, leave M1-Q1 blank -> submit must jump to M1 and block
      fireEvent.change(screen.getByTestId('remark-input-M2-Q1'), { target: { value: 'Software vendor — no plant' } });
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(submittedBody).toBeNull();
        expect(screen.getByTestId('compliance-select-M1-Q1')).toBeInTheDocument();
        expect(screen.getByTestId('remark-input-M1-Q1')).toHaveAttribute('aria-invalid', 'true');
      });

      // Add whitespace-only remark -> still blocked
      fireEvent.change(screen.getByTestId('remark-input-M1-Q1'), { target: { value: '   ' } });
      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(submittedBody).toBeNull();
      });

      // Mark M1-Q2 as N/A too -> module total reduces 18.75 -> 12.5
      fireEvent.change(screen.getByTestId('remark-input-M1-Q1'), { target: { value: 'Standard contract only' } });
      fireEvent.change(screen.getByTestId('compliance-select-M1-Q2'), { target: { value: 'NA' } });
      fireEvent.change(screen.getByTestId('remark-input-M1-Q2'), { target: { value: 'Variable rate contract' } });
      expect(screen.getByText(/Verified: 0 \/ 12\.5 pts/i)).toBeInTheDocument();

      // Mark remaining M1 rows N/A -> module shows N/A (never NaN%)
      for (const id of ['M1-Q3', 'M1-Q4']) {
        fireEvent.change(screen.getByTestId(`compliance-select-${id}`), { target: { value: 'NA' } });
        fireEvent.change(screen.getByTestId(`remark-input-${id}`), { target: { value: 'Not applicable' } });
      }
      expect(screen.getByText('N/A (No applicable criteria)')).toBeInTheDocument();
      expect(screen.queryByText(/NaN%/)).not.toBeInTheDocument();

      // Switch M1-Q2 back to normal (5/5 = 6.25) -> module total restores to 6.25, then submit succeeds without attachments
      fireEvent.change(screen.getByTestId('compliance-select-M1-Q2'), { target: { value: '5' } });
      expect(screen.getByText(/Your Selection: 6\.25 \/ 6\.25/i)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Submit Final Qualification/i }));
      await waitFor(() => {
        expect(submittedBody).not.toBeNull();
        expect(submittedBody?.not_applicable_ref_ids).toEqual(expect.arrayContaining(['M1-Q1', 'M1-Q3', 'M1-Q4', 'M2-Q1']));
      });
      // Report modal opens showing Not Applicable (N/A) pill, remark, and reduced denominator (6.25 pts)
      await waitFor(() => {
        expect(screen.getByText(/360° AI Evaluation Comprehensive Report/i)).toBeInTheDocument();
        expect(screen.getAllByText(/Standard contract only/i).length).toBeGreaterThanOrEqual(1);
        expect(screen.getByText(/Verified: 0\/6\.25 pts/i)).toBeInTheDocument();
      });
      expect(screen.getAllByText('Not Applicable (N/A)').length).toBeGreaterThanOrEqual(1);
    } finally {
      global.fetch = origFetch;
      window.localStorage.clear();
    }
  });
});
