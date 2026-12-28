import React from 'react';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import SubscriptionCenter from '@/app/buyer/subscription-center';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';
import { UI_STRINGS } from '@/lib/uiStrings';

jest.mock('@/lib/store', () => ({
  useApp: jest.fn(),
}));

jest.mock('@/lib/subscriptionPaymentClient', () => ({
  fetchSubscriptionPricing: jest.fn(),
}));

jest.mock('@/lib/logger', () => ({
  logger: { error: jest.fn() },
}));

const mockPricingConfig = {
  gstPercent: 18,
  gstRate: 0.18,
  buyer: {
    version_1: {
      '6_months': { price: 5499, baseDurationPrice: 32994, gstAmount: 5938.92, totalWithGst: 38932.92 },
      '12_months': { price: 4999, baseDurationPrice: 59988, gstAmount: 10797.84, totalWithGst: 70785.84 },
    },
    version_2: {
      '6_months': { price: 7999, baseDurationPrice: 47994, gstAmount: 8638.92, totalWithGst: 56632.92 },
      '12_months': { price: 7499, baseDurationPrice: 89988, gstAmount: 16197.84, totalWithGst: 106185.84 },
    },
    version_3: {
      '6_months': { price: 10499, baseDurationPrice: 62994, gstAmount: 11338.92, totalWithGst: 74332.92 },
      '12_months': { price: 9999, baseDurationPrice: 119988, gstAmount: 21597.84, totalWithGst: 141585.84 },
    },
  },
  seller: {},
};

describe('app/buyer/subscription-center.tsx', () => {
  const mockShowToast = jest.fn();
  const mockRefreshActiveBuyerAccount = jest.fn();
  const mockCreateBuyerPaymentLink = jest.fn();
  const mockCheckBuyerPaymentLinkStatus = jest.fn();
  const originalFetch = global.fetch;

  function mockStore(overrides: Record<string, unknown> = {}) {
    const fallbackPlan = typeof overrides.activeSubscription === 'string' ? overrides.activeSubscription : 'free_trial';
    (useApp as jest.Mock).mockReturnValue({
      activeSubscription: 'free_trial',
      remainingFreeRFQs: 4,
      showToast: mockShowToast,
      activeBuyerAccount: { id: 'buyer-1', subscriptionPlan: fallbackPlan, remainingFreeRFQs: 4 },
      refreshActiveBuyerAccount: mockRefreshActiveBuyerAccount,
      createBuyerPaymentLink: mockCreateBuyerPaymentLink,
      checkBuyerPaymentLinkStatus: mockCheckBuyerPaymentLinkStatus,
      ...overrides,
    });
  }

  beforeEach(() => {
    jest.clearAllMocks();
    (fetchSubscriptionPricing as jest.Mock).mockResolvedValue(mockPricingConfig);
    mockStore();
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { id: 'ent-123' } }),
    });
  });

  afterEach(() => {
    global.fetch = originalFetch;
    localStorage.clear();
  });

  it('renders the free starter header, the remaining balance, and all 3 plans priced from the server', async () => {
    render(<SubscriptionCenter />);
    expect(await screen.findByText('₹4,999')).toBeInTheDocument();

    expect(screen.getByText(/Free Starter Account/i)).toBeInTheDocument();
    expect(screen.getByText('Remaining: 4 free RFQs')).toBeInTheDocument();
    expect(screen.queryByText(/Used:/i)).not.toBeInTheDocument();
    expect(screen.getByText('Silver')).toBeInTheDocument();
    expect(screen.getByText('Gold')).toBeInTheDocument();
    expect(screen.getByText('Diamond')).toBeInTheDocument();
    expect(screen.getByText('₹7,499')).toBeInTheDocument();
    expect(screen.getByText('₹9,999')).toBeInTheDocument();
  });

  it('shows no strike-through or invented original price anywhere on the page', async () => {
    render(<SubscriptionCenter />);
    await screen.findByText('₹4,999');

    expect(screen.queryByText('₹50,000')).not.toBeInTheDocument();
    expect(screen.queryByText('₹75,000')).not.toBeInTheDocument();
    expect(screen.queryByText('₹1,00,000')).not.toBeInTheDocument();
    expect(document.querySelector('.line-through')).toBeNull();
  });

  it('shows an explicit error and no price when pricing cannot be loaded', async () => {
    (fetchSubscriptionPricing as jest.Mock).mockResolvedValue(null);
    render(<SubscriptionCenter />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Plan prices could not be loaded from the server');
    expect(screen.getAllByText('Price unavailable').length).toBeGreaterThan(0);
    expect(screen.queryByText('₹4,999')).not.toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_2')).toBeDisabled();
    expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Price unavailable');
  });

  it('keeps every plan unpriced and disabled while the pricing request is still pending', () => {
    (fetchSubscriptionPricing as jest.Mock).mockReturnValue(new Promise(() => undefined));
    const { unmount } = render(<SubscriptionCenter />);

    expect(screen.getByTestId('subscribe-btn-version_1')).toBeDisabled();
    expect(screen.getByTestId('subscribe-btn-version_1')).toHaveTextContent('Loading price…');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    unmount();
  });

  it('renders the Free Starter Account banner with the remaining balance and no fixed allowance', () => {
    mockStore({ activeSubscription: 'free_trial', remainingFreeRFQs: 4 });
    render(<SubscriptionCenter />);

    expect(screen.getByText(/Free Starter Account/i)).toBeInTheDocument();
    expect(screen.getByText('Remaining: 4 free RFQs')).toBeInTheDocument();
    expect(screen.queryByText(/Used:/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/5 Free RFQs/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Version 0 \(V0: Free Starter\)/i)).toBeInTheDocument();
  });

  it('renders active plan status badge instead of free quota alert when on a paid plan', () => {
    mockStore({ activeSubscription: 'version_1' });
    render(<SubscriptionCenter />);

    expect(screen.queryByText(/Free Starter Account/i)).not.toBeInTheDocument();
    expect(screen.getByText(/Active Premium Plan: Silver Plan/i)).toBeInTheDocument();
  });

  it('clicking a paid plan opens the real Zoho checkout modal and can be closed', async () => {
    render(<SubscriptionCenter />);
    await screen.findByText('₹7,499');

    fireEvent.click(screen.getByTestId('subscribe-btn-version_2'));
    await waitFor(() => expect(screen.getByText('Secure Payment')).toBeInTheDocument());
    expect(mockCreateBuyerPaymentLink).not.toHaveBeenCalled();

    fireEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText('Secure Payment')).not.toBeInTheDocument());

    fireEvent.click(screen.getByTestId('subscribe-btn-version_3'));
    await waitFor(() => expect(screen.getByText('Secure Payment')).toBeInTheDocument());
    fireEvent.click(screen.getByText('Cancel'));
  });

  it('renders the active-plan banner and disables the button for the currently active paid plan', () => {
    mockStore({ activeSubscription: 'version_1', remainingFreeRFQs: 0, activeBuyerAccount: { id: 'buyer-1', subscriptionPlan: 'version_1', remainingFreeRFQs: 0 } });
    render(<SubscriptionCenter />);

    expect(screen.getByText(/Active Premium Plan: Silver Plan/i)).toBeInTheDocument();
    expect(screen.getByText('Active Subscription')).toBeInTheDocument();
  });

  it('shows a toast and re-syncs when the real payment link status comes back PAID, then strips the query param', async () => {
    const originalLocation = window.location.href;
    mockCheckBuyerPaymentLinkStatus.mockResolvedValue('PAID');
    window.history.pushState({}, '', '/buyer/subscription-center?linkId=pl-1');

    try {
      render(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockCheckBuyerPaymentLinkStatus).toHaveBeenCalledWith('pl-1');
      expect(mockShowToast).toHaveBeenCalledWith('Payment Received', expect.any(String), 'success');
      expect(mockRefreshActiveBuyerAccount).toHaveBeenCalled();
      expect(window.location.search).toBe('');
    } finally {
      window.history.pushState({}, '', originalLocation);
    }
  });

  it('shows a cancelled toast when the real payment link status comes back CANCELED, preserving any other query params', async () => {
    const originalLocation = window.location.href;
    mockCheckBuyerPaymentLinkStatus.mockResolvedValue('CANCELED');
    window.history.pushState({}, '', '/buyer/subscription-center?ref=email&linkId=pl-1');

    try {
      render(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockShowToast).toHaveBeenCalledWith('Payment Cancelled', expect.any(String), 'info');
      expect(mockRefreshActiveBuyerAccount).not.toHaveBeenCalled();
      expect(window.location.search).toBe('?ref=email');
    } finally {
      window.history.pushState({}, '', originalLocation);
    }
  });

  it('shows an expired toast when the real payment link status comes back EXPIRED', async () => {
    const originalLocation = window.location.href;
    mockCheckBuyerPaymentLinkStatus.mockResolvedValue('EXPIRED');
    window.history.pushState({}, '', '/buyer/subscription-center?linkId=pl-1');

    try {
      render(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockShowToast).toHaveBeenCalledWith('Payment Link Expired', expect.any(String), 'warning');
    } finally {
      window.history.pushState({}, '', originalLocation);
    }
  });

  it('shows a processing toast when the status is still unresolved (CREATED, or the lookup failed)', async () => {
    const originalLocation = window.location.href;
    mockCheckBuyerPaymentLinkStatus.mockResolvedValue(null);
    window.history.pushState({}, '', '/buyer/subscription-center?linkId=pl-1');

    try {
      render(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(mockShowToast).toHaveBeenCalledWith('Payment Processing', expect.any(String), 'info');
      expect(mockRefreshActiveBuyerAccount).toHaveBeenCalled();
    } finally {
      window.history.pushState({}, '', originalLocation);
    }
  });

  it('does nothing on mount when there is no linkId query param', async () => {
    render(<SubscriptionCenter />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockShowToast).not.toHaveBeenCalled();
    expect(mockRefreshActiveBuyerAccount).not.toHaveBeenCalled();
    expect(mockCheckBuyerPaymentLinkStatus).not.toHaveBeenCalled();
  });

  it('waits for activeBuyerAccount to load before resolving the payment link status', async () => {
    const originalLocation = window.location.href;
    mockCheckBuyerPaymentLinkStatus.mockResolvedValue('PAID');
    mockStore({ activeBuyerAccount: null });
    window.history.pushState({}, '', '/buyer/subscription-center?linkId=pl-1');

    try {
      const { rerender } = render(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
      });
      expect(mockCheckBuyerPaymentLinkStatus).not.toHaveBeenCalled();

      mockStore({ activeBuyerAccount: { id: 'buyer-1', subscriptionPlan: 'free_trial', remainingFreeRFQs: 4 } });
      rerender(<SubscriptionCenter />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(mockCheckBuyerPaymentLinkStatus).toHaveBeenCalledWith('pl-1');
    } finally {
      window.history.pushState({}, '', originalLocation);
    }
  });

  it('renders active premium plan banners for version_1, version_2, and version_3', () => {
    mockStore({ activeSubscription: 'version_1' });
    const { rerender } = render(<SubscriptionCenter />);
    expect(screen.getByText(/Active Premium Plan: Silver Plan/i)).toBeInTheDocument();

    mockStore({ activeSubscription: 'version_2' });
    rerender(<SubscriptionCenter />);
    expect(screen.getByText(/Active Premium Plan: Gold Plan/i)).toBeInTheDocument();

    mockStore({ activeSubscription: 'version_3' });
    rerender(<SubscriptionCenter />);
    expect(screen.getByText(/Active Premium Plan: Diamond Plan/i)).toBeInTheDocument();

    mockStore({ activeSubscription: 'unlimited' });
    rerender(<SubscriptionCenter />);
    expect(screen.getByText(/Active Premium Plan: Unlimited Plan/i)).toBeInTheDocument();
  });

  it('switches between 12-month and 6-month durations and updates prices dynamically', async () => {
    render(<SubscriptionCenter />);

    expect(await screen.findByText('₹4,999')).toBeInTheDocument();
    expect(screen.getByText('₹7,499')).toBeInTheDocument();
    expect(screen.getByText('₹9,999')).toBeInTheDocument();
    expect(screen.queryByText('₹50,000')).not.toBeInTheDocument();
    expect(screen.getAllByText('per month').length).toBe(3);
    expect(screen.getAllByText('+ 18% GST').length).toBe(3);

    fireEvent.click(screen.getByRole('button', { name: '6 Months' }));

    expect(screen.getByText('₹5,499')).toBeInTheDocument();
    expect(screen.getByText('₹7,999')).toBeInTheDocument();
    expect(screen.getByText('₹10,499')).toBeInTheDocument();
    expect(screen.getAllByText('per month').length).toBe(3);
    expect(screen.getAllByText('+ 18% GST').length).toBe(3);

    fireEvent.click(screen.getByRole('button', { name: /12 Months/i }));
    expect(screen.getByText('₹4,999')).toBeInTheDocument();
    expect(screen.getByText('₹7,499')).toBeInTheDocument();
    expect(screen.getByText('₹9,999')).toBeInTheDocument();
  });

  it('opens checkout modal with 6-month price multiplied by 6 months plus 18% GST', async () => {
    mockCreateBuyerPaymentLink.mockResolvedValueOnce('https://payments.zoho.in/mock-buyer-6m');
    render(<SubscriptionCenter />);
    await screen.findByText('₹4,999');

    fireEvent.click(screen.getByRole('button', { name: '6 Months' }));
    await screen.findByText('₹5,499');
    fireEvent.click(screen.getByTestId('subscribe-btn-version_1'));

    await waitFor(() => expect(screen.getByText('Secure Payment')).toBeInTheDocument());
    expect(screen.getByText('₹32,994 (₹5,499 × 6 months)')).toBeInTheDocument();
    expect(screen.getByText('₹5,938.92')).toBeInTheDocument();
    expect(screen.getAllByText('₹38,932.92').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText('6 Months').length).toBeGreaterThanOrEqual(1);

    fireEvent.click(screen.getByText(/Pay ₹38,932\.92/i));

    await waitFor(() => {
      expect(mockCreateBuyerPaymentLink).toHaveBeenCalledWith('version_1', '6_months');
    });
  });

  it('handles enterprise modal open, field changes, close X button, cancel button, and validation', async () => {
    mockStore({
      activeBuyerAccount: {
        id: 'buyer-ent-2',
        brandName: 'Brand Corp',
        corporateEmail: 'corp@brand.com',
        mobileNumber: '+91 99988 77665',
      },
      currentUserSession: null,
    });

    render(<SubscriptionCenter />);

    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    expect(screen.getByText('For Customizations and Bulk Contracts')).toBeInTheDocument();

    const companyInput = screen.getByDisplayValue('Brand Corp');
    const emailInput = screen.getByDisplayValue('corp@brand.com');
    const mobileInput = screen.getByDisplayValue('+91 99988 77665');

    fireEvent.change(companyInput, { target: { value: 'Updated Brand Corp' } });
    fireEvent.change(emailInput, { target: { value: 'updated@brand.com' } });
    fireEvent.change(mobileInput, { target: { value: '+91 99900 11223' } });

    expect(companyInput).toHaveValue('Updated Brand Corp');
    expect(emailInput).toHaveValue('updated@brand.com');
    expect(mobileInput).toHaveValue('+91 99900 11223');

    // Close via Cancel
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('For Customizations and Bulk Contracts')).not.toBeInTheDocument();

    // Reopen and Close via X
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    expect(screen.getByText('For Customizations and Bulk Contracts')).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText('Close'));
    expect(screen.queryByText('For Customizations and Bulk Contracts')).not.toBeInTheDocument();

    // Reopen and test validation with empty fields
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    const companyInput2 = screen.getByDisplayValue('Updated Brand Corp');
    const form = companyInput2.closest('form')!;
    fireEvent.change(companyInput2, { target: { value: '' } });
    fireEvent.submit(form);
    expect(mockShowToast).toHaveBeenCalledWith('Missing Details', expect.any(String), 'warning');

    // Fill company, leave email empty
    fireEvent.change(companyInput2, { target: { value: 'Valid Co' } });
    const emailInput2 = screen.getByDisplayValue('updated@brand.com');
    fireEvent.change(emailInput2, { target: { value: '' } });
    fireEvent.submit(form);
    expect(mockShowToast).toHaveBeenCalledWith('Missing Details', expect.any(String), 'warning');

    // Fill email, leave mobile empty
    fireEvent.change(emailInput2, { target: { value: 'valid@co.com' } });
    const mobileInput2 = screen.getByDisplayValue('+91 99900 11223');
    fireEvent.change(mobileInput2, { target: { value: '' } });
    fireEvent.submit(form);
    expect(mockShowToast).toHaveBeenCalledWith('Missing Details', expect.any(String), 'warning');
  });

  it('shows success only after the database confirms the inquiry and leaves browser storage untouched', async () => {
    localStorage.setItem('procucev_enterprise_inquiries', JSON.stringify([{ id: 'existing-inq' }]));
    mockStore({
      activeBuyerAccount: {
        id: 'buyer-ent-1',
        organizationName: 'Tata Power Ltd',
        corporateEmail: 'procurement@tatapower.com',
        mobileNumber: '+91 98765 43210',
      },
      currentUserSession: {
        id: 'user-1',
        name: 'Rohan Sharma',
        email: 'procurement@tatapower.com',
        role: 'buyer',
        orgId: 'buyer-ent-1',
        orgName: 'Tata Power Ltd',
        mobile: '+91 98765 43210',
      },
    });

    render(<SubscriptionCenter />);
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    fireEvent.click(screen.getByRole('button', { name: /Submit Enquiry/i }));

    await waitFor(() => {
      expect(screen.getByText('Enquiry Received!')).toBeInTheDocument();
    });

    expect(JSON.parse(localStorage.getItem('procucev_enterprise_inquiries') || '[]')).toEqual([{ id: 'existing-inq' }]);
    expect(global.fetch).toHaveBeenCalledWith('/api/enterprise-inquiries', expect.objectContaining({
      method: 'POST',
      headers: expect.objectContaining({
        'Content-Type': 'application/json',
        'Idempotency-Key': expect.stringMatching(/^[0-9a-f-]{36}$/i),
      }),
      body: JSON.stringify({
        companyName: 'Tata Power Ltd',
        email: 'procurement@tatapower.com',
        mobile: '+91 98765 43210',
      }),
    }));

    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('Enquiry Received!')).not.toBeInTheDocument();
  });

  it('keeps the form open and reports failure when the server does not return a persisted record', async () => {
    localStorage.setItem('procucev_enterprise_inquiries', '{"invalid": "shape"}');
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true }), // json.data is undefined
    });
    mockStore({
      activeBuyerAccount: null,
      currentUserSession: null,
    });

    render(<SubscriptionCenter />);
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));

    const companyInput = screen.getByLabelText(/Company Name/i);
    const emailInput = screen.getByLabelText(/Email ID/i);
    const mobileInput = screen.getByLabelText(/Mobile Number/i);

    fireEvent.change(companyInput, { target: { value: 'Fallback Corp' } });
    fireEvent.change(emailInput, { target: { value: 'fall@back.com' } });
    fireEvent.change(mobileInput, { target: { value: '+91 98765 00000' } });

    fireEvent.click(screen.getByRole('button', { name: /Submit Enquiry/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(UI_STRINGS.enterpriseInquiry.submitErrorMessage);
    expect(screen.queryByText('Enquiry Received!')).not.toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.enterpriseInquiry.submitErrorTitle,
      UI_STRINGS.enterpriseInquiry.submitErrorMessage,
      'warning'
    );
    expect(localStorage.getItem('procucev_enterprise_inquiries')).toBe('{"invalid": "shape"}');
  });

  it('reuses one idempotency key when the buyer retries an uncertain submission', async () => {
    const fetchMock = jest.fn()
      .mockRejectedValueOnce(new Error('Response was lost after submission'))
      .mockResolvedValueOnce({ ok: true, json: async () => ({ success: true, data: { id: 'ent-inq-retried' } }) });
    global.fetch = fetchMock;
    mockStore({
      activeBuyerAccount: {
        id: 'buyer-retry',
        organizationName: 'Retry Buyer Ltd',
        corporateEmail: 'retry@buyer.test',
        mobileNumber: '+91 98765 43210',
      },
    });

    render(<SubscriptionCenter />);
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    fireEvent.click(screen.getByRole('button', { name: /Submit Enquiry/i }));
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('button', { name: /Submit Enquiry/i }));
    await screen.findByText('Enquiry Received!');

    const submissions = fetchMock.mock.calls.filter(([url]) => url === '/api/enterprise-inquiries');
    const firstKey = submissions[0][1].headers['Idempotency-Key'];
    const retryKey = submissions[1][1].headers['Idempotency-Key'];
    expect(retryKey).toBe(firstKey);
  });

  it('handles pricing config missing individual plan entries', async () => {
    (fetchSubscriptionPricing as jest.Mock).mockResolvedValue({
      buyer: {
        version_1: {}, // empty durations
      },
    });
    render(<SubscriptionCenter />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.getByText('Silver')).toBeInTheDocument();
  });

  it('does not claim to submit an inquiry when the network request fails', async () => {
    localStorage.setItem('procucev_enterprise_inquiries', '{"corrupt": true}');
    global.fetch = jest.fn().mockRejectedValue(new Error('Network offline'));
    mockStore({
      activeBuyerAccount: null,
      currentUserSession: {
        id: 'user-solo',
        orgName: 'Solo Org',
        email: 'solo@org.com',
        mobile: '+91 99112 23344',
      },
    });

    render(<SubscriptionCenter />);
    fireEvent.click(screen.getByTestId('enterprise-contact-btn'));
    fireEvent.click(screen.getByRole('button', { name: /Submit Enquiry/i }));

    expect(await screen.findByRole('alert')).toHaveTextContent(UI_STRINGS.enterpriseInquiry.submitErrorMessage);
    expect(screen.queryByText('Enquiry Received!')).not.toBeInTheDocument();
    expect(mockShowToast).toHaveBeenCalledWith(
      UI_STRINGS.enterpriseInquiry.submitErrorTitle,
      UI_STRINGS.enterpriseInquiry.submitErrorMessage,
      'warning'
    );
    expect(localStorage.getItem('procucev_enterprise_inquiries')).toBe('{"corrupt": true}');
  });

  it('shows Recommended Tier on Gold when on free_trial or Silver, and hides it when Gold, Diamond, or Unlimited is active', async () => {
    for (const plan of ['free_trial', 'version_1'] as const) {
      mockStore({ activeSubscription: plan });
      const { unmount } = render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');
      expect(screen.getByText('Recommended Tier')).toBeInTheDocument();
      unmount();
    }

    for (const plan of ['version_2', 'version_3', 'unlimited'] as const) {
      mockStore({ activeSubscription: plan });
      const { unmount } = render(<SubscriptionCenter />);
      await screen.findByText('₹4,999');
      expect(screen.queryByText('Recommended Tier')).not.toBeInTheDocument();
      unmount();
    }
  });

  it('marks only the purchased billing cycle as Active and shows duration + validity in Thank You message', async () => {
    mockStore({
      activeSubscription: 'version_3',
      activeBuyerAccount: {
        id: 'buyer-6m',
        subscriptionPlan: 'version_3',
        billingDuration: '6_months',
        remainingFreeRFQs: 0,
      },
    });
    const { unmount } = render(<SubscriptionCenter />);
    await screen.findByText('₹10,499');

    expect(screen.getByText(/Your 6-month subscription is now active/i)).toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Active Subscription');

    fireEvent.click(screen.getByRole('button', { name: /12 Months/i }));
    expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Subscribe Now');
    unmount();

    mockStore({
      activeSubscription: 'version_3',
      activeBuyerAccount: {
        id: 'buyer-12m',
        subscriptionPlan: 'version_3',
        billingDuration: '12_months',
        remainingFreeRFQs: 0,
      },
    });
    render(<SubscriptionCenter />);
    await screen.findByText('₹9,999');

    expect(screen.getByText(/Your 12-month subscription is now active/i)).toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Active Subscription');

    fireEvent.click(screen.getByRole('button', { name: /6 Months/i }));
    expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Subscribe Now');
  });

  it('never shows Active Premium Plan or ACTIVE badge for free_trial with legacy mode_2, remainingFreeRFQs=0, or expired paid plans', async () => {
    mockStore({
      activeSubscription: 'version_2',
      remainingFreeRFQs: 5,
      activeBuyerAccount: {
        id: 'buyer-legacy-free',
        subscriptionPlan: 'free_trial',
        sourcingMode: 'mode_2',
        subscriptionMode: 'mode_2',
        remainingFreeRFQs: 5,
      },
    });
    const { unmount } = render(<SubscriptionCenter />);
    await screen.findByText('₹7,499');
    expect(screen.queryByText(/Active Premium Plan:/i)).not.toBeInTheDocument();
    expect(screen.getByText('Remaining: 5 free RFQs')).toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_1')).toHaveTextContent('Subscribe Now');
    expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Subscribe Now');
    expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Subscribe Now');
    unmount();

    mockStore({
      activeSubscription: 'free_trial',
      remainingFreeRFQs: 0,
      activeBuyerAccount: {
        id: 'buyer-zero-free',
        subscriptionPlan: 'free_trial',
        sourcingMode: 'mode_0',
        remainingFreeRFQs: 0,
      },
    });
    const { unmount: unmountZero } = render(<SubscriptionCenter />);
    await screen.findByText('₹7,499');
    expect(screen.getByText('Remaining: 0 free RFQs')).toBeInTheDocument();
    expect(screen.queryByText(/Active Premium Plan:/i)).not.toBeInTheDocument();
    unmountZero();

    mockStore({
      activeSubscription: 'version_2',
      remainingFreeRFQs: 2,
      activeBuyerAccount: {
        id: 'buyer-expired-gold',
        subscriptionPlan: 'version_2',
        subscriptionStatus: 'expired',
        subscriptionExpiry: '2020-01-01T00:00:00.000Z',
        sourcingMode: 'mode_2',
        remainingFreeRFQs: 2,
      },
    });
    render(<SubscriptionCenter />);
    await screen.findByText('₹7,499');
    expect(screen.queryByText(/Active Premium Plan:/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Subscribe Now');
  });

  it('shows temporary IST trial banner for active unpaid trials and preserves stored billing cycle and Mode 1->Mode 3 upgrades for active paid buyers', async () => {
    const futureEnd = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    mockStore({
      activeSubscription: 'free_trial',
      remainingFreeRFQs: 5,
      activeBuyerAccount: {
        id: 'buyer-trial-only',
        subscriptionPlan: 'free_trial',
        sourcingMode: 'mode_2',
        trialActive: true,
        trialStartDate: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        trialEndDate: futureEnd,
        trialMode: 'mode_2',
        remainingFreeRFQs: 5,
      },
    });
    const { unmount } = render(<SubscriptionCenter />);
    await screen.findByText('₹7,499');
    expect(screen.getByTestId('subscription-trial-banner')).toHaveTextContent('Trial Period: Mode 2 · 1 day left');
    expect(screen.getByTestId('subscription-trial-banner')).toHaveAttribute('title', expect.stringContaining('IST'));
    expect(screen.queryByText(/Active Premium Plan:/i)).not.toBeInTheDocument();
    expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Subscribe Now');
    unmount();

    mockStore({
      activeSubscription: 'version_2',
      remainingFreeRFQs: 0,
      activeBuyerAccount: {
        id: 'buyer-paid-gold-6m',
        subscriptionPlan: 'version_2',
        subscriptionStatus: 'active',
        subscriptionExpiry: futureEnd,
        billingCycle: '6 Months',
        remainingFreeRFQs: 0,
      },
    });
    const { unmount: unmountGold } = render(<SubscriptionCenter />);
    await screen.findByText('₹7,999');
    expect(screen.getByText(/Active Premium Plan: Gold Plan \(6 Months\)/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /12 Months/i }));
    expect(screen.getByText(/Active Premium Plan: Gold Plan \(6 Months\)/i)).toBeInTheDocument();
    unmountGold();

    mockStore({
      activeSubscription: 'version_1',
      remainingFreeRFQs: 0,
      activeBuyerAccount: {
        id: 'buyer-upgraded-m3',
        subscriptionPlan: 'version_1',
        subscriptionStatus: 'active',
        subscriptionExpiry: futureEnd,
        subscriptionMode: 'mode_3',
        billingDuration: '12_months',
        remainingFreeRFQs: 0,
      },
    });
    render(<SubscriptionCenter />);
    await screen.findByText('₹9,999');
    expect(screen.getByText(/Active Premium Plan: Diamond Plan \(12 Months\)/i)).toBeInTheDocument();
  });

  it('keeps exact production D1 free_trial row shapes (5 and 4 credits) on Free Starter Account with Subscribe Now', async () => {
    for (const sample of [
      { id: '7489e900-1ff3-4064-91cf-d08618a89846', sourcingMode: 'mode_2', remainingFreeRFQs: 5 },
      { id: '06a13d14-0950-4609-aca7-607c075d2c55', sourcingMode: 'mode_1', remainingFreeRFQs: 4 },
    ]) {
      mockStore({
        activeSubscription: 'free_trial',
        remainingFreeRFQs: sample.remainingFreeRFQs,
        activeBuyerAccount: {
          id: sample.id,
          subscriptionPlan: 'free_trial',
          sourcingMode: sample.sourcingMode,
          subscriptionMode: null,
          mode: null,
          subscriptionStatus: null,
          subscriptionExpiry: null,
          billingCycle: null,
          trialActive: null,
          remainingFreeRFQs: sample.remainingFreeRFQs,
        },
      });
      const { unmount } = render(<SubscriptionCenter />);
      await screen.findByText('₹7,499');
      expect(screen.getByText(`Remaining: ${sample.remainingFreeRFQs} free RFQs`)).toBeInTheDocument();
      expect(screen.queryByText(/Active Premium Plan:/i)).not.toBeInTheDocument();
      expect(screen.getByTestId('subscribe-btn-version_1')).toHaveTextContent('Subscribe Now');
      expect(screen.getByTestId('subscribe-btn-version_2')).toHaveTextContent('Subscribe Now');
      expect(screen.getByTestId('subscribe-btn-version_3')).toHaveTextContent('Subscribe Now');
      unmount();
    }
  });
});
