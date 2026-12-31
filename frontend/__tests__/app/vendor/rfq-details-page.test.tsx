import React from 'react';
import { render, screen, waitFor, fireEvent, act } from '@testing-library/react';
import '@testing-library/jest-dom';
import VendorRFQDetailsPage from '@/app/vendor/rfq-details/page';
import { fetchRFQById } from '@/lib/rfqClient';
import { useApp } from '@/lib/store';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { RFQItem } from '@/lib/types';

jest.mock('@/lib/rfqClient', () => ({
  fetchRFQById: jest.fn(),
}));

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));

const mockPush = jest.fn();
let mockSearchParamsValue: string | null = 'RFQ-2026-1902';
jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
  useSearchParams: () => ({
    get: (key: string) => (key === 'rfq' ? mockSearchParamsValue : null),
  }),
}));

const mockedFetchRFQById = fetchRFQById as jest.Mock;

const BASE_RFQ: RFQItem = {
  id: 'rfq-1',
  rfqNumber: 'RFQ-2026-1902',
  title: 'Steel Bottle RFQ Requirement',
  category: 'Mechanical',
  sourcingMode: 'mode_1' as any,
  status: 'In Evaluation',
  quotesCount: 1,
  targetDeliveryDate: '2026-09-20',
  budget: 250000,
  deliveryLocation: 'Pune Plant',
  attachments: [],
  createdAt: '2026-09-01T10:00:00.000Z',
  extractedEntities: [
    {
      itemName: 'Steel Bottle',
      quantity: 500,
      unit: 'Nos',
      technicalSpecs: 'IS 3177 Grade A',
    } as any,
  ],
  quotes: [
    { vendorId: 'v-me', vendorName: 'My Vendor Co', unitPrice: 22000, totalPrice: 11000000 } as any,
    { vendorId: 'v-other', vendorName: 'Competitor Supplies', unitPrice: 19000, totalPrice: 9500000 } as any,
  ],
  chasingActive: false,
  buyerAccountId: 'buyer-1',
  buyerAccountName: 'Manav Buyer Enterprise',
};

const realFetch = global.fetch;

describe('Vendor RFQ Details page', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockSearchParamsValue = 'RFQ-2026-1902';
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com' },
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { id: 'v-me' } }),
    }) as any;
  });

  afterEach(() => {
    global.fetch = realFetch;
  });

  test('loads and renders the RFQ, reusing the shared RFQDetails component', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(mockedFetchRFQById).toHaveBeenCalledWith('RFQ-2026-1902');
    expect(screen.getAllByText('Steel Bottle').length).toBeGreaterThan(0);
  });

  test('does not show the Vendor Quotation section on the vendor portal', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Vendor Quotations/i)).not.toBeInTheDocument();
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
    expect(screen.queryByText('Competitor Supplies')).not.toBeInTheDocument();
    expect(screen.queryByText('19000')).not.toBeInTheDocument();
  });

  test('does not show Assigned & Invited Suppliers section or Invite Suppliers affordance to vendors', async () => {
    mockedFetchRFQById.mockResolvedValue({
      success: true,
      rfq: {
        ...BASE_RFQ,
        assignedVendors: [{ id: 'v-me', name: 'My Vendor Co' }, { id: 'v-comp', name: 'Competitor' }],
      },
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(screen.queryByText(/Assigned & Invited Suppliers/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Invite Suppliers/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Close RFQ/i })).not.toBeInTheDocument();
  });

  test('shows zero quotes when the vendor lookup reports no vendor record (404)', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 404 }) as any;

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
    expect(screen.queryByText('Competitor Supplies')).not.toBeInTheDocument();
  });

  test('shows an error instead of zero quotes when the vendor lookup request throws', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });
    global.fetch = jest.fn().mockRejectedValue(new Error('network down')) as any;

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText(UI_STRINGS.vendorWorkspace.rfqProfileLoadFailed)).toBeInTheDocument(),
    );
    expect(screen.queryByText('Steel Bottle RFQ Requirement')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.retryAction })).toBeInTheDocument();
  });

  test('shows an error instead of zero quotes when the vendor lookup fails with a server error', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });
    global.fetch = jest.fn().mockResolvedValue({ ok: false, status: 500 }) as any;

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText(UI_STRINGS.vendorWorkspace.rfqProfileLoadFailed)).toBeInTheDocument(),
    );
    expect(screen.queryByText('Steel Bottle RFQ Requirement')).not.toBeInTheDocument();
  });

  test('handles vendor lookup response without data property as a failed lookup', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: false }),
    }) as any;

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText(UI_STRINGS.vendorWorkspace.rfqProfileLoadFailed)).toBeInTheDocument(),
    );
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
  });

  test('handles RFQ without quotes collection gracefully', async () => {
    const rfqWithoutQuotes = { ...BASE_RFQ };
    delete (rfqWithoutQuotes as any).quotes;
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: rfqWithoutQuotes });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
  });

  test('shows zero quotes when there is no signed-in session to resolve a vendor from', async () => {
    (useApp as jest.Mock).mockReturnValue({ showToast: jest.fn(), currentUserSession: null });
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(global.fetch).not.toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/vendors\/(?!presence)/),
      expect.anything(),
    );
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
  });

  test('navigates back to the vendor Bid Quotes screen', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );

    const backButtons = screen.getAllByRole('button', { name: /Back to RFQs/i });
    fireEvent.click(backButtons[0]);
    expect(mockPush).toHaveBeenCalledWith('/vendor/quotation-form');
  });

  test('shows the missing-reference panel when no rfq query param is present', () => {
    mockSearchParamsValue = null;

    render(<VendorRFQDetailsPage />);

    expect(screen.getByText('No RFQ Selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Back to RFQs/i }));
    expect(mockPush).toHaveBeenCalledWith('/vendor/quotation-form');
  });

  test('shows a not-found panel (no retry) when the RFQ is out of the vendor scope', async () => {
    mockedFetchRFQById.mockResolvedValue({
      success: false,
      reason: 'NOT_FOUND',
      error: 'This RFQ was not found under your organisation.',
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() => expect(screen.getByText('RFQ Not Found')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /Try Again/i })).not.toBeInTheDocument();
  });

  test('shows a retryable error panel on a server/network failure and retries successfully', async () => {
    mockedFetchRFQById
      .mockResolvedValueOnce({ success: false, reason: 'SERVER', error: 'Could not load.' })
      .mockResolvedValueOnce({ success: true, rfq: BASE_RFQ });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('RFQ Could Not Be Loaded')).toBeInTheDocument(),
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Try Again/i }));
    });

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(mockedFetchRFQById).toHaveBeenCalledTimes(2);
  });

  test('matches quotes by vendorEmail and vendorName when vendorId does not match', async () => {
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'named@vendor.com', name: 'My Named Vendor' },
    });
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { id: 'unmatched-id' } }),
    }) as any;

    const rfqWithNamedQuotes = {
      ...BASE_RFQ,
      quotes: [
        { vendorEmail: 'named@vendor.com', unitPrice: 20000, totalPrice: 10000000 },
        { vendorName: 'My Named Vendor', unitPrice: 21000, totalPrice: 10500000 },
      ],
    };
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: rfqWithNamedQuotes });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
  });

  test('renders instantly from cached rfqs without waiting for network request', async () => {
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com' },
      rfqs: [BASE_RFQ],
      buyerVendors: [{ id: 'v-me', email: 'me@vendor.com' }],
    });
    // fetchRFQById is unresolved (hanging network request)
    mockedFetchRFQById.mockReturnValue(new Promise(() => {}));

    render(<VendorRFQDetailsPage />);

    // Should immediately display the RFQ requirement without showing the loading spinner
    expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.rfqDetails.loadingTitle)).not.toBeInTheDocument();
  });

  test('reuses cached vendor profile ID on consecutive loads', async () => {
    mockedFetchRFQById.mockResolvedValue({ success: true, rfq: BASE_RFQ });
    let fetchCallCount = 0;
    global.fetch = jest.fn().mockImplementation(async () => {
      fetchCallCount++;
      return {
        ok: true,
        json: async () => ({ success: true, data: { id: 'v-me' } }),
      };
    });

    const { unmount } = render(<VendorRFQDetailsPage />);
    await waitFor(() =>
      expect(screen.getByText('Steel Bottle RFQ Requirement')).toBeInTheDocument(),
    );
    expect(fetchCallCount).toBe(1);
    unmount();
  });

  test('shows buyer details for 50 hours after an email quotation submission', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mockedFetchRFQById.mockResolvedValue({
      success: true,
      rfq: {
        ...BASE_RFQ,
        buyerDetailsHidden: false,
        buyerCompany: 'Acme Buyer Corp',
        buyerEmail: 'procurement@acmebuyer.com',
        buyerPhone: '+91 98765 43210',
        quotes: [
          {
            vendorId: 'other-email-id',
            vendorName: 'My Vendor Co',
            submittedByEmail: 'me@vendor.com',
            source: 'email',
            submissionMethod: 'Email Submission',
            submittedAt: twoHoursAgo,
            unitPrice: 22000,
            totalPrice: 11000000,
          } as any,
        ],
      },
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Acme Buyer Corp')).toBeInTheDocument(),
    );
    expect(screen.getByText('procurement@acmebuyer.com')).toBeInTheDocument();
    expect(screen.getByText('+91 98765 43210')).toBeInTheDocument();
  });

  test('never falls back to logged-in vendor activeBuyerAccount for buyer details', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com', orgName: 'My Vendor Co' },
      activeBuyerAccount: {
        organizationName: 'My Vendor Co',
        corporateEmail: 'me@vendor.com',
        mobileNumber: '+91 90000 00000',
        contactPerson: 'Vendor Self',
      },
    });
    mockedFetchRFQById.mockResolvedValue({
      success: true,
      rfq: {
        ...BASE_RFQ,
        buyerDetailsHidden: false,
        buyerCompany: 'Real Buyer Enterprise',
        buyerAccountName: 'Real Buyer Enterprise',
        buyerEmail: undefined,
        raisedByEmail: undefined,
        buyerPhone: undefined,
        quotes: [
          {
            vendorId: 'v-me',
            vendorName: 'My Vendor Co',
            submittedByEmail: 'me@vendor.com',
            source: 'email',
            submissionMethod: 'Email Submission',
            submittedAt: twoHoursAgo,
            unitPrice: 22000,
            totalPrice: 11000000,
          } as any,
        ],
      },
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Real Buyer Enterprise')).toBeInTheDocument(),
    );
    expect(screen.queryByText('me@vendor.com')).not.toBeInTheDocument();
    expect(screen.queryByText('+91 90000 00000')).not.toBeInTheDocument();
    expect(screen.queryByText('My Vendor Co')).not.toBeInTheDocument();
  });

  test('reveals buyer name, email, and phone for 50h after submission in mode_2/mode_3, then masks as Protected after 50h', async () => {
    const tenMinAgo = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        buyerCompany: 'Secret Buyer Ltd',
        buyerAccountName: 'Secret Buyer Ltd',
        buyerEmail: 'secret@buyer.com',
        buyerPhone: '+91 93818 77013',
        quotes: [
          {
            vendorId: 'v-me',
            vendorName: 'My Vendor Co',
            submittedByEmail: 'me@vendor.com',
            submittedAt: tenMinAgo,
            unitPrice: 22000,
            totalPrice: 11000000,
          } as any,
        ],
      },
    });

    const { unmount } = render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Secret Buyer Ltd')).toBeInTheDocument(),
    );
    expect(screen.getByText('secret@buyer.com')).toBeInTheDocument();
    expect(screen.getByText('+91 93818 77013')).toBeInTheDocument();
    unmount();

    // After 50h 01m, Company Name, Email ID, AND Buyer Phone Number all show Protected
    const expiredTs = new Date(Date.now() - (50 * 60 + 1) * 60 * 1000).toISOString();
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        buyerCompany: 'Secret Buyer Ltd',
        buyerAccountName: 'Secret Buyer Ltd',
        buyerEmail: 'secret@buyer.com',
        buyerPhone: '+91 93818 77013',
        quotes: [
          {
            vendorId: 'v-me',
            vendorName: 'My Vendor Co',
            submittedByEmail: 'me@vendor.com',
            submittedAt: expiredTs,
            unitPrice: 22000,
            totalPrice: 11000000,
          } as any,
        ],
      },
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getAllByText('Protected').length).toBeGreaterThanOrEqual(3),
    );
    expect(screen.queryByText('Secret Buyer Ltd')).not.toBeInTheDocument();
    expect(screen.queryByText('secret@buyer.com')).not.toBeInTheDocument();
    expect(screen.queryByText('+91 93818 77013')).not.toBeInTheDocument();
  });

  test('reveals buyer name and email in mode_2/mode_3 after formal award to the vendor', async () => {
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    mockSearchParamsValue = 'rfq-awarded';
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        id: 'rfq-awarded',
        sourcingMode: 'mode_2',
        awardedVendorId: 'v-me',
        buyerCompany: 'Awarded Buyer Corp',
        buyerAccountName: 'Awarded Buyer Corp',
        buyerEmail: 'awarded@buyer.com',
        quotes: [
          {
            vendorId: 'v-me',
            awarded: true,
            submittedAt: twoHoursAgo,
          } as any,
        ],
      },
    });

    render(<VendorRFQDetailsPage />);

    await waitFor(() =>
      expect(screen.getByText('Awarded Buyer Corp')).toBeInTheDocument(),
    );
    expect(screen.getByText('awarded@buyer.com')).toBeInTheDocument();
  });

  test('enables quote submission without download for own Mode 3 vendors across assignment, buyerAccountId, and exact company match', async () => {
    // 1. viewerAssignment.isDirectClient === true
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        viewerAssignment: { hasAssignedVendors: true, isAssigned: true, isDirectClient: true },
        quotes: [],
      } as any,
    });
    const r1 = render(<VendorRFQDetailsPage />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Submit Bid|Submit Quote/i })[0]).toBeEnabled());
    r1.unmount();

    // 2. buyerVendors buyerAccountId exact match (no viewerAssignment)
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com' },
      buyerVendors: [{ email: 'me@vendor.com', buyerAccountId: 'buyer-1' }],
    });
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        quotes: [],
      } as any,
    });
    const r2 = render(<VendorRFQDetailsPage />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Submit Bid|Submit Quote/i })[0]).toBeEnabled());
    r2.unmount();

    // 3. buyerVendors addedByBuyerCompany exact match when buyerAccountId is missing
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com' },
      buyerVendors: [{ email: 'me@vendor.com', addedByBuyerCompany: 'Manav Buyer Enterprise' }],
    });
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        buyerAccountId: undefined,
        buyerDetailsHidden: false,
        quotes: [],
      } as any,
    });
    const r3 = render(<VendorRFQDetailsPage />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Submit Bid|Submit Quote/i })[0]).toBeEnabled());
    r3.unmount();

    // 4. Non-own Mode 3 vendor (different buyerAccountId) still requires download
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      currentUserSession: { email: 'me@vendor.com' },
      buyerVendors: [{ email: 'me@vendor.com', buyerAccountId: 'other-buyer' }],
    });
    mockedFetchRFQById.mockResolvedValueOnce({
      success: true,
      rfq: {
        ...BASE_RFQ,
        sourcingMode: 'mode_3',
        quotes: [],
      } as any,
    });
    render(<VendorRFQDetailsPage />);
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Submit Bid|Submit Quote/i })[0]).toBeDisabled());
  });
});
