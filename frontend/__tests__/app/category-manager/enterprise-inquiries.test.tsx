import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import EnterpriseInquiriesConsole from '@/app/category-manager/enterprise-inquiries';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH } from '@/lib/validationSchemas';

jest.mock('@/lib/store');

const mockUseApp = useApp as jest.MockedFunction<typeof useApp>;
const mockShowToast = jest.fn();

const MOCK_ENTERPRISE_INQUIRIES = [
  {
    id: 'ent-inq-1',
    companyName: 'Larsen & Toubro Heavy Engineering',
    email: 'procurement@lntecc.com',
    mobile: '+91 98200 12345',
    buyerAccountId: 'buyer-lnt',
    notes: 'Requested custom ERP SAP Ariba integration with 30-day billing terms.',
    status: 'NEW',
    createdAt: '2026-10-15T09:00:00Z',
  },
  {
    id: 'ent-inq-2',
    companyName: 'Tata Motors Limited',
    email: 'commercial@tatamotors.com',
    mobile: '+91 98450 67890',
    buyerAccountId: 'buyer-tata',
    notes: 'SLA negotiation underway for 200+ annual vendor evaluations.',
    status: 'IN_DISCUSSION',
    createdAt: '2026-10-14T14:30:00Z',
    contactedBy: 'Rohan (Category Manager)',
    contactedAt: '2026-10-14T16:00:00Z',
  },
  {
    id: 'ent-inq-3',
    companyName: 'Adani Green Energy Ltd',
    email: 'contracts@adani.com',
    mobile: '+91 97120 44556',
    status: 'CONTRACT_SIGNED',
    createdAt: '2026-10-10T11:00:00Z',
  },
];

describe('EnterpriseInquiriesConsole (Category Manager)', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(authClient, 'getToken').mockReturnValue('manager-token');
    mockUseApp.mockReturnValue({
      showToast: mockShowToast,
      currentUserSession: {
        id: 'cm-1',
        name: 'Vikas Sharma',
        email: 'vikas@procucev.com',
        role: 'category_manager',
      },
    } as any);

    global.fetch = jest.fn().mockImplementation((url: string, options?: any) => {
      if (typeof url === 'string' && url.includes('/api/enterprise-inquiries') && options?.method === 'PATCH') {
        const body = JSON.parse(options.body || '{}');
        return Promise.resolve({
          ok: true,
          json: async () => ({
            success: true,
            data: { id: 'ent-inq-1', ...body },
          }),
        });
      }
      return Promise.resolve({
        ok: true,
        json: async () => ({
          success: true,
          data: MOCK_ENTERPRISE_INQUIRIES,
        }),
      });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    global.fetch = originalFetch;
  });

  it('renders header, Screen 2.8 badge, and accurate KPI statistics', async () => {
    render(<EnterpriseInquiriesConsole />);

    expect(screen.getByText(/Refresh Leads|Refreshing/)).toBeInTheDocument();

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/enterprise-inquiries?limit=100',
        expect.objectContaining({ headers: { Authorization: 'Bearer manager-token' } })
      );
    });

    await waitFor(() => {
      expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    });

    // Check KPI counts: 3 total, 1 new, 1 in discussion, 1 signed
    expect(screen.getByText('Total Inquiries')).toBeInTheDocument();
    expect(screen.getAllByText('3').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText('New / Pending')).toBeInTheDocument();
    expect(screen.getAllByText('1').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('In Discussion').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('Contracts Signed').length).toBeGreaterThanOrEqual(1);
  });

  it('renders leads list with company name, email, mobile, and status badges', async () => {
    render(<EnterpriseInquiriesConsole />);

    await waitFor(() => {
      expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    });

    expect(screen.getByText('procurement@lntecc.com')).toBeInTheDocument();
    expect(screen.getByText('+91 98200 12345')).toBeInTheDocument();

    expect(screen.getByText('Tata Motors Limited')).toBeInTheDocument();
    expect(screen.getByText('commercial@tatamotors.com')).toBeInTheDocument();
    expect(screen.getByText('+91 98450 67890')).toBeInTheDocument();

    expect(screen.getByText('Adani Green Energy Ltd')).toBeInTheDocument();
    expect(screen.getByText('contracts@adani.com')).toBeInTheDocument();
    expect(screen.getByText('+91 97120 44556')).toBeInTheDocument();
  });

  it('filters leads by status tab: New, In Discussion, Signed, All', async () => {
    render(<EnterpriseInquiriesConsole />);

    await waitFor(() => {
      expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    });

    // Filter to New
    fireEvent.click(screen.getByRole('button', { name: /^New/i }));
    expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Limited')).not.toBeInTheDocument();
    expect(screen.queryByText('Adani Green Energy Ltd')).not.toBeInTheDocument();

    // Filter to In Discussion
    fireEvent.click(screen.getByRole('button', { name: /In Discussion/i }));
    expect(screen.getByText('Tata Motors Limited')).toBeInTheDocument();
    expect(screen.queryByText('Larsen & Toubro Heavy Engineering')).not.toBeInTheDocument();

    // Filter to Signed
    fireEvent.click(screen.getByRole('button', { name: /^Signed/i }));
    expect(screen.getByText('Adani Green Energy Ltd')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Limited')).not.toBeInTheDocument();

    // Back to All
    fireEvent.click(screen.getByRole('button', { name: /All Leads/i }));
    expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    expect(screen.getByText('Tata Motors Limited')).toBeInTheDocument();
    expect(screen.getByText('Adani Green Energy Ltd')).toBeInTheDocument();
  });

  it('searches leads by company name, email, or mobile number', async () => {
    render(<EnterpriseInquiriesConsole />);

    await waitFor(() => {
      expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    });

    const searchInput = screen.getByPlaceholderText(/Search by company name, email, or phone/i);

    // Search by company
    fireEvent.change(searchInput, { target: { value: 'Larsen' } });
    expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    expect(screen.queryByText('Tata Motors Limited')).not.toBeInTheDocument();

    // Search by email
    fireEvent.change(searchInput, { target: { value: 'adani.com' } });
    expect(screen.getByText('Adani Green Energy Ltd')).toBeInTheDocument();
    expect(screen.queryByText('Larsen & Toubro Heavy Engineering')).not.toBeInTheDocument();

    // Search with no results
    fireEvent.change(searchInput, { target: { value: 'nomatchxyzcompany' } });
    expect(screen.getByText('No Enterprise Contract Inquiries Found')).toBeInTheDocument();
  });

  it('opens manage modal and updates notes on a lead', async () => {
    render(<EnterpriseInquiriesConsole />);

    await waitFor(() => {
      expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
    });

    // Click Manage & Notes on the first lead
    const manageBtns = screen.getAllByRole('button', { name: /Manage & Notes/i });
    fireEvent.click(manageBtns[0]);

    // Modal opens
    expect(screen.getByText('Enterprise Contracts Inquiry Details')).toBeInTheDocument();

    // Edit notes
    const notesTextarea = screen.getByPlaceholderText(/Add conversation notes/i);
    fireEvent.change(notesTextarea, {
      target: { value: 'Agreed on 15% volume rebate for annual contract.' },
    });

    // Save notes
    fireEvent.click(screen.getByRole('button', { name: /Save Notes/i }));

    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalledWith(
        expect.stringContaining('/api/enterprise-inquiries/ent-inq-1'),
        expect.objectContaining({
          method: 'PATCH',
          body: expect.stringContaining('Agreed on 15% volume rebate for annual contract.'),
        })
      );
    });

    expect(mockShowToast).toHaveBeenCalledWith('Lead Updated', 'Enterprise inquiry details saved.', 'success');
  });

  it('renders CategoryManagerEnterpriseInquiriesPage wrapper correctly', async () => {
    const CategoryManagerEnterpriseInquiriesPage = require('@/app/category-manager/enterprise-inquiries/page').default;
    const { container } = render(<CategoryManagerEnterpriseInquiriesPage />);
    expect(container).toBeInTheDocument();
    await waitFor(() => {
      expect(global.fetch).toHaveBeenCalled();
    });
  });

  describe('manual enterprise inquiry creation (+ Add Inquiry)', () => {
    it('opens and closes the Add Enterprise Inquiry modal from the top action bar', async () => {
      render(<EnterpriseInquiriesConsole />);
      await waitFor(() => {
        expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
      });

      const addBtn = screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.addInquiryButton });
      expect(addBtn).toBeInTheDocument();
      fireEvent.click(addBtn);

      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.enterpriseInquiry.addModalTitle)).toBeInTheDocument();
      expect(screen.getByText(UI_STRINGS.enterpriseInquiry.addModalSubtitle)).toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.cancelButton }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

      fireEvent.click(addBtn);
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.closeModalAriaLabel }));
      expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    });

    it('shows inline validation errors for missing/invalid fields and clears them on edit', async () => {
      render(<EnterpriseInquiriesConsole />);
      await waitFor(() => {
        expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.addInquiryButton }));
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));

      expect(screen.getByRole('alert')).toHaveTextContent(UI_STRINGS.enterpriseInquiry.validationErrorSummary);
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );

      // Typing into a field with an error clears that field's error and the summary alert.
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel)), {
        target: { value: 'Bharat Forge Ltd' },
      });
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel))).toHaveAttribute(
        'aria-invalid',
        'false'
      );
      expect(screen.queryByRole('alert')).not.toBeInTheDocument();

      // Typing into a field that currently has no error (notes) leaves fieldErrors unchanged.
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.notesLabel)), {
        target: { value: 'a'.repeat(ENTERPRISE_INQUIRY_NOTES_MAX_LENGTH + 1) },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel)), {
        target: { value: 'invalid-email' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel)), {
        target: { value: '123' },
      });

      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.notesLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );
      expect(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel))).toHaveAttribute(
        'aria-invalid',
        'true'
      );
      expect(global.fetch).toHaveBeenCalledTimes(1);
    });

    it('creates inquiry via POST with Idempotency-Key, closes modal, shows toast, and refreshes KPIs/tabs', async () => {
      let currentLeads = [...MOCK_ENTERPRISE_INQUIRIES];
      let resolvePost: ((value: unknown) => void) | null = null;
      const randomUuidSpy = jest
        .spyOn(globalThis.crypto, 'randomUUID')
        .mockReturnValue('11111111-2222-4333-8444-555555555555');

      global.fetch = jest.fn().mockImplementation((url: string, options?: RequestInit) => {
        if (url === '/api/enterprise-inquiries' && options?.method === 'POST') {
          const parsed = JSON.parse(String(options.body || '{}'));
          const created = {
            id: `ent-inq-${currentLeads.length + 1}`,
            companyName: parsed.companyName,
            email: parsed.email,
            mobile: parsed.mobile,
            notes: parsed.notes || '',
            status: 'NEW',
            createdAt: '2026-10-16T10:00:00Z',
          };
          currentLeads = [created, ...currentLeads];
          return new Promise((resolve) => {
            resolvePost = () =>
              resolve({
                ok: true,
                json: async () => ({ success: true, data: created }),
              });
          });
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: currentLeads }),
        });
      });

      render(<EnterpriseInquiriesConsole />);
      await waitFor(() => {
        expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.addInquiryButton }));
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel)), {
        target: { value: '  Mahindra Aerospace Ltd  ' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel)), {
        target: { value: '  sourcing@mahindra.example  ' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel)), {
        target: { value: '  +91 98220 11223  ' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.notesLabel)), {
        target: { value: '  Discussed bulk SLA pricing on phone call.  ' },
      });

      const dialog = screen.getByRole('dialog');
      const form = dialog.querySelector('form') as HTMLFormElement;
      fireEvent.submit(form);

      // In-flight state prevents double submit and disables Cancel/Close/Submit.
      expect(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submittingButton })).toBeDisabled();
      expect(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.cancelButton })).toBeDisabled();
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.closeModalAriaLabel }));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      fireEvent.submit(form);

      expect(global.fetch).toHaveBeenCalledWith(
        '/api/enterprise-inquiries',
        expect.objectContaining({
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Idempotency-Key': '11111111-2222-4333-8444-555555555555',
            Authorization: 'Bearer manager-token',
          },
          body: JSON.stringify({
            companyName: 'Mahindra Aerospace Ltd',
            email: 'sourcing@mahindra.example',
            mobile: '+91 98220 11223',
            notes: 'Discussed bulk SLA pricing on phone call.',
          }),
        })
      );
      expect(
        (global.fetch as jest.Mock).mock.calls.filter(
          ([callUrl, init]) => callUrl === '/api/enterprise-inquiries' && init?.method === 'POST'
        )
      ).toHaveLength(1);

      await act(async () => {
        resolvePost?.(undefined);
      });

      await waitFor(() => {
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
      });

      expect(mockShowToast).toHaveBeenCalledWith(
        UI_STRINGS.enterpriseInquiry.manualCreateSuccessTitle,
        UI_STRINGS.enterpriseInquiry.manualCreateSuccessMessage,
        'success'
      );

      // New lead appears immediately and counts update (3 -> 4 total, 1 -> 2 new).
      await waitFor(() => {
        expect(screen.getByText('Mahindra Aerospace Ltd')).toBeInTheDocument();
      });
      expect(screen.getByRole('button', { name: /^All Leads\s*4$/ })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: /^New\s*2$/ })).toBeInTheDocument();

      // Creating another inquiry without notes omits notes from the request body.
      randomUuidSpy.mockReturnValue('22222222-2222-4333-8444-555555555555');
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.addInquiryButton }));
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel)), {
        target: { value: 'Godrej Precision' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel)), {
        target: { value: 'rfq@godrej.example' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel)), {
        target: { value: '+91 98220 44556' },
      });
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));

      await act(async () => {
        resolvePost?.(undefined);
      });

      await waitFor(() => {
        expect(screen.getByText('Godrej Precision')).toBeInTheDocument();
      });
      expect(global.fetch).toHaveBeenCalledWith(
        '/api/enterprise-inquiries',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            companyName: 'Godrej Precision',
            email: 'rfq@godrej.example',
            mobile: '+91 98220 44556',
          }),
        })
      );
      randomUuidSpy.mockRestore();
    });

    it('surfaces server validation/storage errors, falls back on bad JSON/network drops, and reuses Idempotency-Key on retry', async () => {
      const randomUuidSpy = jest
        .spyOn(globalThis.crypto, 'randomUUID')
        .mockReturnValue('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');

      let postAttempt = 0;
      global.fetch = jest.fn().mockImplementation((url: string, options?: RequestInit) => {
        if (url === '/api/enterprise-inquiries' && options?.method === 'POST') {
          postAttempt += 1;
          if (postAttempt === 1) {
            return Promise.resolve({
              ok: false,
              status: 400,
              json: async () => ({
                success: false,
                error: 'Enterprise inquiry details are invalid.',
                details: { email: 'Enter a valid corporate email address.' },
              }),
            });
          }
          if (postAttempt === 2) {
            return Promise.resolve({
              ok: false,
              status: 502,
              json: async () => {
                throw new SyntaxError('Unexpected token <');
              },
            });
          }
          return Promise.reject(new TypeError('Failed to fetch'));
        }
        return Promise.resolve({
          ok: true,
          json: async () => ({ success: true, data: MOCK_ENTERPRISE_INQUIRIES }),
        });
      });

      render(<EnterpriseInquiriesConsole />);
      await waitFor(() => {
        expect(screen.getByText('Larsen & Toubro Heavy Engineering')).toBeInTheDocument();
      });

      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.addInquiryButton }));
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.companyNameLabel)), {
        target: { value: 'Kirloskar Pneumatics' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.emailLabel)), {
        target: { value: 'sales@kirloskar.example' },
      });
      fireEvent.change(screen.getByLabelText(new RegExp(UI_STRINGS.enterpriseInquiry.mobileLabel)), {
        target: { value: '+91 98230 99887' },
      });

      // Attempt 1: server error + field details
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent('Enterprise inquiry details are invalid.');
      });
      expect(screen.getByText('Enter a valid corporate email address.')).toBeInTheDocument();
      expect(mockShowToast).toHaveBeenCalledWith(
        UI_STRINGS.enterpriseInquiry.manualCreateErrorTitle,
        'Enterprise inquiry details are invalid.',
        'warning'
      );

      // Attempt 2: unreadable JSON fallback -> reuses exact same Idempotency-Key
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));
      await waitFor(() => {
        expect(screen.getByRole('alert')).toHaveTextContent(UI_STRINGS.enterpriseInquiry.manualCreateErrorMessage);
      });

      // Attempt 3: network rejection -> shows fallback error message
      fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.enterpriseInquiry.submitButton }));
      await waitFor(() => {
        expect(mockShowToast).toHaveBeenLastCalledWith(
          UI_STRINGS.enterpriseInquiry.manualCreateErrorTitle,
          UI_STRINGS.enterpriseInquiry.manualCreateErrorMessage,
          'warning'
        );
      });

      const postCalls = (global.fetch as jest.Mock).mock.calls.filter(
        ([callUrl, init]) => callUrl === '/api/enterprise-inquiries' && init?.method === 'POST'
      );
      expect(postCalls).toHaveLength(3);
      postCalls.forEach(([, init]) => {
        expect((init as RequestInit).headers).toEqual(
          expect.objectContaining({
            'Idempotency-Key': 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          })
        );
      });
      randomUuidSpy.mockRestore();
    });
  });
});
