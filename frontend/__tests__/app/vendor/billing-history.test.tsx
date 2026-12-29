import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import VendorBillingHistory from '@/app/vendor/billing-history';
import { useApp } from '@/lib/store';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

const MY_VENDOR = { id: 'v-billing-1', email: 'vendor@procucev.com', name: 'Billing Test Vendor' };

const LINKS = [
  { id: 'pl-1', planId: 'connect', amount: 2.36, status: 'active', activated: false, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' },
  { id: 'pl-2', planId: 'select', amount: 5.9, status: 'paid', activated: true, createdAt: '2026-02-01T00:00:00Z', updatedAt: '2026-02-01T00:00:00Z' },
  // Edge-case row: unrecognized plan id, no status, no amount, no updatedAt —
  // exercises every display fallback (PLAN_LABEL miss, 'Pending', ₹0.00, '—').
  { id: 'pl-3', planId: 'unknown_plan', amount: undefined, status: undefined, activated: false, createdAt: '2026-03-01T00:00:00Z', updatedAt: undefined },
  { id: 'pl-4', planId: 'growth', amount: undefined, status: undefined, activated: false, createdAt: undefined, updatedAt: undefined },
];

describe('app/vendor/billing-history.tsx', () => {
  const mockShowToast = jest.fn();
  const originalFetch = global.fetch;

  function mockStore(overrides: Record<string, unknown> = {}) {
    (useApp as jest.Mock).mockReturnValue({
      buyerVendors: [MY_VENDOR],
      showToast: mockShowToast,
      ...overrides,
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockStore();
    authClient.setSession(
      { id: 'usr-vendor-1', email: 'vendor@procucev.com', name: 'Billing Test Vendor', role: 'vendor', orgId: 'o', orgName: 'O' },
      'jwt-token'
    );
    global.fetch = jest.fn((url: string) => {
      if (/\/payment-links$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: LINKS }) });
      }
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      if (/\/payment-links\/pl-1\/invoice$/.test(url)) {
        return Promise.resolve({ ok: true, blob: async () => new Blob(['%PDF-fake'], { type: 'application/pdf' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    }) as any;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    authClient.setSession(null, null);
  });

  it('shows a loading message when the vendor profile cannot be resolved', () => {
    mockStore({ buyerVendors: [] });
    render(<VendorBillingHistory />);
    expect(screen.getByText(/Loading your billing and credit history/i)).toBeInTheDocument();
  });

  it('loads and lists the vendor\'s payment links', async () => {
    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());
    expect(screen.getByText('Select Model')).toBeInTheDocument();
    expect(screen.getByText('₹2.36')).toBeInTheDocument();
    expect(screen.getByText('₹5.90')).toBeInTheDocument();
    // For status 'paid' + activated: true, the badge shows 'Paid' (payment status, not subscription status)
    const statusBadges = screen.getAllByText('Paid');
    expect(statusBadges.length).toBeGreaterThan(0);
  });

  it('computes 18% GST on pre-tax base amount without double-taxing ₹8,848.82 Connect invoices', async () => {
    const connectInvoice = [
      {
        id: 'pl-connect-real',
        planId: 'connect',
        amount: 8848.82,
        status: 'paid',
        activated: true,
        createdAt: '2026-12-28T06:42:00Z',
        updatedAt: '2026-12-28T06:45:00Z',
      },
    ];
    global.fetch = jest.fn((url: string) => {
      if (/\/payment-links$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: connectInvoice }) });
      }
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: {} }) });
    }) as any;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());
    expect(screen.getByText('₹7,499.00')).toBeInTheDocument();
    expect(screen.getByText('₹1,349.82')).toBeInTheDocument();
    expect(screen.getByText('₹8,848.82')).toBeInTheDocument();
    expect(screen.getByText('Paid')).toBeInTheDocument();
    expect(screen.queryByText('₹1,592.79')).not.toBeInTheDocument();
  });

  it('shows an empty state when there are no payments', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
    }) as any;
    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText(/No payments yet/i)).toBeInTheDocument());
  });

  it('shows an error message when the list fetch fails', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      return Promise.resolve({ ok: false, json: async () => ({ success: false, error: 'Nope' }) });
    }) as any;
    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Nope')).toBeInTheDocument());
  });

  it('downloads a receipt when clicking Download', async () => {
    const createObjectURL = jest.fn().mockReturnValue('blob:mock-url');
    const revokeObjectURL = jest.fn();
    (global as any).URL.createObjectURL = createObjectURL;
    (global as any).URL.revokeObjectURL = revokeObjectURL;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());

    const downloadButtons = screen.getAllByRole('button', { name: /Download/i });
    fireEvent.click(downloadButtons[0]);

    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());
  });

  it('works without a session token in the headers, and later cleans up the object URL', async () => {
    jest.useFakeTimers();
    jest.spyOn(authClient, 'getToken').mockReturnValue(null);
    const createObjectURL = jest.fn().mockReturnValue('blob:mock-url');
    const revokeObjectURL = jest.fn();
    (global as any).URL.createObjectURL = createObjectURL;
    (global as any).URL.revokeObjectURL = revokeObjectURL;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());

    fireEvent.click(screen.getAllByRole('button', { name: /Download/i })[0]);
    await waitFor(() => expect(createObjectURL).toHaveBeenCalled());

    jest.advanceTimersByTime(30000);
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:mock-url');
    jest.useRealTimers();
  });

  it('treats an unparsable JSON response as a load failure', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      return Promise.resolve({
        ok: true,
        json: async () => {
          throw new Error('bad json');
        },
      });
    }) as any;
    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText(/Could not load your billing history/i)).toBeInTheDocument());
  });

  it('treats an ok response with success:false as an error, using the fallback message', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: false }) });
    }) as any;
    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText(/Could not load your billing history/i)).toBeInTheDocument());
  });

  it('does not update state after unmounting mid-fetch', async () => {
    let resolveFetch: (value: unknown) => void = () => {};
    global.fetch = jest.fn(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        })
    ) as any;

    const { unmount } = render(<VendorBillingHistory />);
    unmount();
    resolveFetch({ ok: true, json: async () => ({ success: true, data: LINKS }) });
    await Promise.resolve();
    await Promise.resolve();
    // No assertion needed beyond "this doesn't throw" — the cancelled guard is
    // what prevents a React state update on an unmounted component here.
  });

  it('shows a toast when the receipt download fails', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/payment-links$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: LINKS }) });
      }
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      if (url.includes('invoice')) {
        return Promise.resolve({ ok: false, json: async () => ({ success: false, error: 'Custom receipt failure message' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: false }) });
    }) as any;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());

    fireEvent.click(screen.getAllByRole('button', { name: /Download/i })[0]);

    await waitFor(() => expect(mockShowToast).toHaveBeenCalledWith('Download Failed', 'Custom receipt failure message', 'warning'));
  });

  it('uses link.vendorId when present and handles non-Error rejection in download', async () => {
    const linksWithVendorId = [
      { id: 'pl-custom', vendorId: 'v-explicit-99', planId: 'connect', amount: 10, status: 'paid', activated: true, createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' }
    ];
    let downloadUrlCalled = '';
    global.fetch = jest.fn((url: string) => {
      if (/\/payment-links$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: linksWithVendorId }) });
      }
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      if (url.includes('invoice')) {
        downloadUrlCalled = url;
        return Promise.reject('Plain string rejection');
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
    }) as any;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: /Download/i }));

    await waitFor(() => expect(downloadUrlCalled).toContain('/api/vendors/v-explicit-99/payment-links/pl-custom/invoice'));
    expect(mockShowToast).toHaveBeenCalledWith('Download Failed', 'Could not generate the receipt.', 'warning');
  });

  it('falls back to the generic download-failure message when the rejection carries none', async () => {
    global.fetch = jest.fn((url: string) => {
      if (/\/payment-links$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: LINKS }) });
      }
      if (/\/credit-history$/.test(url)) {
        return Promise.resolve({ ok: true, json: async () => ({ success: true, summary: null, transactions: [] }) });
      }
      if (url.includes('invoice')) {
        return Promise.reject(new Error(''));
      }
      return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
    }) as any;

    render(<VendorBillingHistory />);
    await waitFor(() => expect(screen.getByText('Connect Model')).toBeInTheDocument());

    fireEvent.click(screen.getAllByRole('button', { name: /Download/i })[0]);

    await waitFor(() =>
      expect(mockShowToast).toHaveBeenCalledWith('Download Failed', 'Could not generate the receipt.', 'warning')
    );
  });

  describe('RFQ Credit Usage History Tab', () => {
    const MOCK_CREDIT_SUMMARY = {
      totalCreditsAllocated: 5,
      totalCreditsConsumed: 1,
      remainingFreeCredits: 4,
      purchasedCredits: 0,
      adjustedCredits: 0,
      currentCreditBalance: 4,
      isSubscribed: false,
      subscriptionPlan: 'free',
    };

    const MOCK_CREDIT_TRANSACTIONS = [
      {
        id: 'vtx-1',
        transactionId: 'vtx-init-1234',
        transactionDate: '2026-11-20T10:00:00Z',
        transactionType: 'INITIAL_ALLOCATION',
        creditSource: 'Free Tier Allocation',
        creditsAdded: 5,
        creditsConsumed: 0,
        previousBalance: 0,
        updatedBalance: 5,
        status: 'COMPLETED',
        description: 'Initial Free Allowance Grant (+5 Credits)',
      },
      {
        id: 'vtx-2',
        transactionId: 'vtx-rfq-5678',
        transactionDate: '2026-11-21T14:30:00Z',
        transactionType: 'RFQ_UNLOCK',
        creditSource: 'Qua Quotation Engine',
        creditsAdded: 0,
        creditsConsumed: 1,
        previousBalance: 5,
        updatedBalance: 4,
        relatedRfqId: 'RFQ262411685229',
        status: 'COMPLETED',
        description: 'RFQ Unlock & BOQ Download',
      },
      {
        id: 'vtx-3',
        transactionId: 'vtx-bulk-9999',
        transactionDate: undefined,
        transactionType: 'CREDIT_DEDUCTION',
        creditsAdded: 0,
        creditsConsumed: 2,
        updatedBalance: undefined,
        status: undefined,
        description: 'Bulk RFQ Access',
      },
      {
        id: 'vtx-4',
        transactionId: 'vtx-adj-1111',
        transactionDate: '2026-11-22T08:00:00Z',
        transactionType: 'PROMOTIONAL_CREDIT',
        creditsAdded: 1,
        creditsConsumed: 0,
        updatedBalance: 3,
        status: 'COMPLETED',
        description: 'Promotional Top-Up (+1 Credit)',
      },
      {
        id: 'vtx-5',
        transactionId: undefined,
        transactionDate: undefined,
        transactionType: 'OTHER_TYPE',
        creditsAdded: 0,
        creditsConsumed: 0,
        updatedBalance: undefined,
        status: undefined,
        description: undefined,
        relatedRfqId: undefined,
      },
    ];

    it('loads and renders credit summary cards and transaction ledger when switching to credits tab', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        if (/\/payment-links$/.test(url)) {
          return Promise.resolve({ ok: true, json: async () => ({ success: true, data: LINKS }) });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true }) });
      }) as any;

      render(<VendorBillingHistory />);
      const creditTabBtn = screen.getByRole('button', { name: /RFQ Credit Usage History/i });
      fireEvent.click(creditTabBtn);

      await waitFor(() => expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument());
      expect(screen.getByText('RFQ262411685229')).toBeInTheDocument();
      expect(screen.getByText('Available RFQ Credits')).toBeInTheDocument();
      expect(screen.getByText('Total Credits Allocated')).toBeInTheDocument();
      expect(screen.getByText('Credits Consumed')).toBeInTheDocument();
      expect(screen.getByText('Active Plan Tier')).toBeInTheDocument();
      expect(screen.getByText('-1 Credit')).toBeInTheDocument();
      expect(screen.getByText('+5 Credits')).toBeInTheDocument();
    });

    it('filters transactions by search keyword and type dropdown', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument());

      // Search filter
      const searchInput = screen.getByPlaceholderText(/Search by RFQ/i);
      fireEvent.change(searchInput, { target: { value: 'RFQ262411685229' } });
      expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument();
      expect(screen.queryByText('Initial Free Allowance Grant (+5 Credits)')).not.toBeInTheDocument();

      // Clear search and test type filter
      fireEvent.change(searchInput, { target: { value: '' } });
      const select = screen.getByRole('combobox');
      fireEvent.change(select, { target: { value: 'deductions' } });
      expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument();
      expect(screen.queryByText('Initial Free Allowance Grant (+5 Credits)')).not.toBeInTheDocument();
    });

    it('exports credit transactions to CSV when clicking Export CSV', async () => {
      const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});

      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));
      await waitFor(() => expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument());

      const exportBtn = screen.getByRole('button', { name: /Export CSV/i });
      fireEvent.click(exportBtn);

      expect(clickSpy).toHaveBeenCalled();
      clickSpy.mockRestore();
    });

    it('shows a warning toast when trying to export an empty list of transactions', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: [],
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));
      await waitFor(() => expect(screen.getByText('No credit transactions found')).toBeInTheDocument());

      const exportBtn = screen.getByRole('button', { name: /Export CSV/i });
      fireEvent.click(exportBtn);

      expect(mockShowToast).toHaveBeenCalledWith('Export Error', 'No credit transactions to export.', 'warning');
    });

    it('initializes tab from window.location search params', async () => {
      window.history.pushState({}, '', '/vendor/billing-history?tab=credits');

      const mockRefresh = jest.fn();
      mockStore({
        buyerVendors: [{ ...MY_VENDOR, buyerId: 'b-buyer-1', subscriptionPlan: 'connect' }],
        refreshVendorCredits: mockRefresh,
      });

      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: [
                {
                  id: 'vtx-quote',
                  transactionId: 'vtx-quote-1',
                  transactionType: 'RFQ_QUOTE',
                  description: 'Quotation Submission',
                  creditsConsumed: 1,
                  status: 'COMPLETED',
                },
                {
                  id: 'vtx-upgrade',
                  transactionId: 'vtx-upgrade-1',
                  transactionType: 'SUBSCRIPTION_UPGRADE',
                  description: 'Subscription Plan Quota Top-Up',
                  creditsAdded: 50,
                  status: 'COMPLETED',
                },
              ],
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);

      await waitFor(() => expect(screen.getByText('Quotation Submission')).toBeInTheDocument());
      expect(screen.getByText('Subscription Plan Quota Top-Up')).toBeInTheDocument();
      expect(screen.getByText('Client Roster Vendor')).toBeInTheDocument();
      expect(mockRefresh).toHaveBeenCalled();

      // Switch back to invoices
      const invoiceTabBtn = screen.getByRole('button', { name: /Subscription Invoices/i });
      fireEvent.click(invoiceTabBtn);
      expect(screen.getByRole('button', { name: /Subscription Invoices/i })).toHaveClass('bg-emerald-600');

      // Test refresh button
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));
      const refreshBtn = screen.getByRole('button', { name: /Refresh/i });
      fireEvent.click(refreshBtn);

      window.history.pushState({}, '', '/vendor/billing-history');
    });

    it('filters transactions by additions and handles query matching', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));
      await waitFor(() => expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument());

      const select = screen.getByRole('combobox');
      fireEvent.change(select, { target: { value: 'additions' } });
      expect(screen.getByText('Initial Free Allowance Grant (+5 Credits)')).toBeInTheDocument();
      expect(screen.queryByText('RFQ Unlock & BOQ Download')).not.toBeInTheDocument();

      const searchInput = screen.getByPlaceholderText(/Search by RFQ/i);
      fireEvent.change(searchInput, { target: { value: 'Free Allowance' } });
      expect(screen.getByText('Initial Free Allowance Grant (+5 Credits)')).toBeInTheDocument();

      // Search for something that yields 0 results to cover empty filter state branch
      fireEvent.change(searchInput, { target: { value: 'NON_EXISTENT_QUERY_XYZ' } });
      expect(screen.getByText('No transactions matched your search filters.')).toBeInTheDocument();
    });

    it('handles unexpected exceptions in loadCreditHistory', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: false,
            json: async () => ({ success: false, error: 'Network outage' }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('Network outage')).toBeInTheDocument());
    });

    it('shows empty state when no credit transactions are recorded', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: { ...MOCK_CREDIT_SUMMARY, remainingFreeCredits: 0, currentCreditBalance: 0 },
              transactions: [],
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('No credit transactions found')).toBeInTheDocument());
      expect(screen.getByText(/RFQ Credits Balance: 0 remaining/i)).toBeInTheDocument();
    });

    it('shows error notice when credit history request fails', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: false,
            json: async () => ({ success: false, error: 'Ledger server error' }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('Ledger server error')).toBeInTheDocument());
    });

    it('displays correct credit metrics from API summary fields', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => {
        expect(screen.getByText('Available RFQ Credits')).toBeInTheDocument();
        expect(screen.getByText('Active balance')).toBeInTheDocument();
        expect(screen.getByText('Total Credits Allocated')).toBeInTheDocument();
        expect(screen.getByText('Credits Consumed')).toBeInTheDocument();
      });

      const creditBadge = screen.getByText(/Left/);
      expect(creditBadge).toHaveTextContent('4 Left');
    });

    it('shows spinners, not "—" or "Loading…", while the credit summary is still loading', async () => {
      let resolveFetch: (value: any) => void = () => {};
      global.fetch = jest.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      ) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => {
        const availableCard = screen.getByText('Available RFQ Credits').closest('div') as HTMLElement;
        // The balance and its status line each show a spinner until the summary arrives.
        expect(within(availableCard).getAllByRole('img', { name: UI_STRINGS.loadingStates.messages.credits })).toHaveLength(2);
        expect(availableCard.textContent).not.toContain('—');
        expect(availableCard.textContent).not.toContain('Loading…');
      });

      resolveFetch({
        ok: true,
        json: async () => ({
          success: true,
          summary: MOCK_CREDIT_SUMMARY,
          transactions: MOCK_CREDIT_TRANSACTIONS,
        }),
      });

      await waitFor(() => {
        expect(screen.queryByText('Loading…')).not.toBeInTheDocument();
        expect(screen.getByText('Active balance')).toBeInTheDocument();
      });
    });

    it('auto-refreshes credit history on window focus event', async () => {
      let callCount = 0;
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          callCount++;
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(callCount).toBe(1));

      fireEvent.focus(window);

      await waitFor(() => expect(callCount).toBe(2));
    });

    it('auto-refreshes credit history on visibility change', async () => {
      let callCount = 0;
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          callCount++;
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(callCount).toBe(1));

      // Simulate document visibility change (page becoming visible)
      const originalHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
      Object.defineProperty(document, 'hidden', { value: false, writable: true });
      const event = new Event('visibilitychange', { bubbles: true });
      document.dispatchEvent(event);
      if (originalHidden) {
        Object.defineProperty(document, 'hidden', originalHidden);
      }

      await waitFor(() => expect(callCount).toBe(2));
    });

    it('listens for custom rfq-downloaded event and refreshes', async () => {
      let callCount = 0;
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          callCount++;
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(callCount).toBe(1));

      const event = new CustomEvent('rfq-downloaded', { detail: { rfqNumber: 'RFQ123456' } });
      window.dispatchEvent(event);

      await waitFor(() => expect(callCount).toBe(2));
    });

    it('handles missing credit summary fields gracefully', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: { totalCreditsConsumed: 0 },
              transactions: [],
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => {
        const availableCard = screen.getByText('Available RFQ Credits').closest('div');
        expect(availableCard?.textContent).toContain('—');
      });
    });

    it('displays correct values in metric cards using currentCreditBalance from API', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: MOCK_CREDIT_SUMMARY,
              transactions: MOCK_CREDIT_TRANSACTIONS,
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('RFQ Unlock & BOQ Download')).toBeInTheDocument());

      // Verify metric values based on MOCK_CREDIT_SUMMARY
      // Available RFQ Credits should show currentCreditBalance (4)
      const availableCard = screen.getByText('Available RFQ Credits').closest('div');
      expect(availableCard?.textContent).toContain('4');
      expect(availableCard?.textContent).toContain('Active balance');

      // Total Credits Allocated should show totalCreditsAllocated (5)
      const allocatedCard = screen.getByText('Total Credits Allocated').closest('div');
      expect(allocatedCard?.textContent).toContain('5');
      expect(allocatedCard?.textContent).toContain('Initial free / plan quota');

      // Credits Consumed should show totalCreditsConsumed (1)
      const consumedCard = screen.getByText('Credits Consumed').closest('div');
      expect(consumedCard?.textContent).toContain('1');
      expect(consumedCard?.textContent).toContain('Downloads & quotations');
    });

    it('shows correct values when credits are exhausted (currentCreditBalance = 0)', async () => {
      global.fetch = jest.fn((url: string) => {
        if (/\/credit-history$/.test(url)) {
          return Promise.resolve({
            ok: true,
            json: async () => ({
              success: true,
              summary: { ...MOCK_CREDIT_SUMMARY, currentCreditBalance: 0, remainingFreeCredits: 0 },
              transactions: [],
            }),
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ success: true, data: [] }) });
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => expect(screen.getByText('Credits exhausted')).toBeInTheDocument());
      
      const availableCard = screen.getByText('Available RFQ Credits').closest('div');
      expect(availableCard?.textContent).toContain('0');
      expect(availableCard?.textContent).toContain('exhausted');
      
      expect(screen.getByText(/RFQ Credits Balance: 0 remaining/i)).toBeInTheDocument();
    });

    it('shows loading spinners while creditSummary is null and the request is pending', async () => {
      let resolveFetch: (value: unknown) => void = () => {};
      global.fetch = jest.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          })
      ) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      // Before fetch resolves, should see loading indicators
      await waitFor(() => {
        // The tab badge, the balance, its status line, credits allocated and credits consumed.
        expect(screen.getAllByRole('img', { name: UI_STRINGS.loadingStates.messages.credits })).toHaveLength(5);
      });

      // Resolve fetch to complete loading
      resolveFetch({ ok: true, json: async () => ({ success: true, summary: MOCK_CREDIT_SUMMARY, transactions: [] }) });

      // After fetch resolves, should see actual values
      await waitFor(() => {
        const availableCard = screen.getByText('Available RFQ Credits').closest('div');
        expect(availableCard?.textContent).toContain('4');
        expect(availableCard?.textContent).toContain('Active balance');
      });
    });

    it('does not show exhausted warning on UNLIMITED plan tier and syncs navbar on Refresh', async () => {
      const refreshVendorCredits = jest.fn().mockResolvedValue(undefined);
      mockStore({
        buyerVendors: [{ ...MY_VENDOR, subscriptionPlan: 'UNLIMITED' }],
        vendorFreeCreditsRemaining: 0,
        refreshVendorCredits,
      });
      global.fetch = jest.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          success: true,
          summary: {
            ...MOCK_CREDIT_SUMMARY,
            currentCreditBalance: 0,
            remainingFreeCredits: 0,
            subscriptionPlan: 'UNLIMITED',
            isUnlimited: true,
          },
          transactions: [],
        }),
      }) as any;

      render(<VendorBillingHistory />);
      fireEvent.click(screen.getByRole('button', { name: /RFQ Credit Usage History/i }));

      await waitFor(() => {
        expect(screen.getByText('UNLIMITED')).toBeInTheDocument();
      });
      expect(screen.queryByText(/RFQ Credits Balance: 0 remaining/i)).not.toBeInTheDocument();

      fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
      await waitFor(() => {
        expect(refreshVendorCredits).toHaveBeenCalledTimes(2);
      });

      window.dispatchEvent(new Event('rfq-downloaded'));
      await waitFor(() => {
        expect(refreshVendorCredits).toHaveBeenCalledTimes(3);
      });
    });
  });
});

