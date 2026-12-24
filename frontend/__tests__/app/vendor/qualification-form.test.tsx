import React from 'react';
import { render, screen, fireEvent, act, waitFor } from '@testing-library/react';
import VendorQualificationForm from '@/app/vendor/qualification-form';
import { AppProvider, useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';

function QualificationFormWithSession() {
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
  return <VendorQualificationForm onBack={jest.fn()} onSuccess={jest.fn()} />;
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

// Submission is now blocked until every one of the 24 questions has a real
// evidence file attached (BUGS.md #50) — walk every tab and attach one.
function attachEvidenceToAllTabs() {
  MODULE_TAB_NAMES.forEach((tabName, idx) => {
    const tabBtn = screen.getAllByRole('button', { name: new RegExp(tabName, 'i') })[0];
    fireEvent.click(tabBtn);
    const fileInputs = document.querySelectorAll('input[type="file"]');
    fileInputs.forEach((input, fileIdx) => {
      const file = new File(['dummy'], `evidence-${idx}-${fileIdx}.pdf`, { type: 'application/pdf' });
      fireEvent.change(input, { target: { files: [file] } });
    });
  });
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

    // Change question remarks
    const remarksInputs = screen.getAllByPlaceholderText(/Write compliance remarks/i);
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

    attachEvidenceToAllTabs();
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

    attachEvidenceToAllTabs();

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

    attachEvidenceToAllTabs();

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

    attachEvidenceToAllTabs();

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

    attachEvidenceToAllTabs();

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
    expect(screen.getByText(/Test Vendor Co — Live AI Capability Rating/i)).toBeInTheDocument();

    attachEvidenceToAllTabs();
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
    expect(screen.getByText(/Vendor — Live AI Capability Rating/i)).toBeInTheDocument();

    attachEvidenceToAllTabs();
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

    expect(screen.getAllByText('No File Attached').length).toBeGreaterThan(0);

    const fileInputs = document.querySelectorAll('input[type="file"]');
    const fileInput = fileInputs[1] as HTMLInputElement;
    const file = new File(['dummy'], 'evidence.pdf', { type: 'application/pdf' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    // The file name is recorded, but its contents are never checked, so the attachment is never labelled verified.
    expect(screen.getAllByText('evidence.pdf').length).toBeGreaterThan(0);
    expect(screen.getByText('📎 File Attached (Not OCR-Verified)')).toBeInTheDocument();
    expect(screen.getByText('Change File')).toBeInTheDocument();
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
        expect(screen.getByText(/Previously Submitted Evaluation:/i)).toBeInTheDocument();
      });
      expect(screen.getByText(/saved-iso\.pdf/i)).toBeInTheDocument();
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

      const multiInput = document.querySelectorAll('input[type="file"]')[0] as HTMLInputElement;
      const pdfFile = new File(['ISO 9001'], 'iso_cert.pdf', { type: 'application/pdf' });
      const txtFile = new File(['Net 60'], 'terms.txt', { type: 'text/plain' });

      // Add files including duplicate
      fireEvent.change(multiInput, { target: { files: [pdfFile, txtFile, pdfFile] } });
      expect(screen.getAllByText('iso_cert.pdf').length).toBeGreaterThan(0);
      expect(screen.getAllByText('terms.txt').length).toBeGreaterThan(0);

      // Remove one file
      fireEvent.click(screen.getByLabelText('Remove terms.txt'));
      expect(screen.queryByText('terms.txt')).not.toBeInTheDocument();

      // Trigger Scan & Match
      fireEvent.click(screen.getByRole('button', { name: /Scan & Match Documents/i }));
      await waitFor(() => {
        expect(screen.getByText(/Evidence Verification Summary/i)).toBeInTheDocument();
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
        expect(screen.getByText(/Identity:\s*MISMATCH/i)).toBeInTheDocument();
      });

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
        expect(screen.getByText('stored.pdf')).toBeInTheDocument();
      });

      // Scan a separate file so analysisRun.uploaded_documents populates with stored.pdf
      const fileInput = document.querySelector('input[type="file"][multiple]') as HTMLInputElement;
      fireEvent.change(fileInput, { target: { files: [new File(['%PDF'], 'scan.pdf', { type: 'application/pdf' })] } });
      fireEvent.click(screen.getByRole('button', { name: /Scan & Match Documents/i }));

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
      expect(screen.queryByText(/LATEST COMPLETION SCORE/i)).not.toBeInTheDocument();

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
        expect(screen.getByText(/Previously Submitted Evaluation:/i)).toBeInTheDocument();
      });
      expect(screen.getAllByText(/0 \/ 5\.0 verified/i).length).toBeGreaterThan(0);
    } finally {
      global.fetch = origFetch;
    }
  });
});
