import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import '@testing-library/jest-dom';
import VendorSubscriptionCenter from '@/app/vendor/vendor-subscription';
import { useApp } from '@/lib/store';
import { fetchSubscriptionPricing } from '@/lib/subscriptionPaymentClient';

const mockModalSpy = jest.fn();

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/subscriptionPaymentClient', () => ({ fetchSubscriptionPricing: jest.fn() }));
jest.mock('@/app/components/Modals', () => ({
  SubscriptionPaymentModal: (props: Record<string, unknown>) => {
    mockModalSpy(props);
    if (!props.isOpen) return null;
    const breakdown = props.breakdown as { basePrice?: string; gstAmount?: string } | undefined;
    return (
      <div data-testid="subscription-payment-modal">
        <span data-testid="modal-price">{String(props.price)}</span>
        <span data-testid="modal-base-price">{String(breakdown?.basePrice ?? '')}</span>
        <span data-testid="modal-gst-amount">{String(breakdown?.gstAmount ?? '')}</span>
      </div>
    );
  },
}));

const PRICING = {
  gstPercent: 18,
  gstRate: 0.18,
  buyer: {},
  seller: {
    connect: {
      '6_months': { price: 4499, totalWithGst: 5309, baseDurationPrice: 4499, gstAmount: 810 },
      '12_months': { price: 7499, totalWithGst: 8849, baseDurationPrice: 7499, gstAmount: 1350 },
    },
    select: {
      '6_months': { price: 8999, totalWithGst: 10619, baseDurationPrice: 8999, gstAmount: 1620 },
      '12_months': { price: 14999, totalWithGst: 17699, baseDurationPrice: 14999, gstAmount: 2700 },
    },
  },
} as unknown as Awaited<ReturnType<typeof fetchSubscriptionPricing>>;

describe('VendorSubscriptionCenter Connect to Select pricing display', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    window.history.replaceState(null, '', '/vendor/vendor-subscription');
    jest.mocked(useApp).mockReturnValue({
      vendorSubscription: 'connect',
      updateVendorSubscription: jest.fn(),
      vendorFreeCreditsAllocated: 50,
      vendorFreeCreditsUsed: 10,
      vendorFreeCreditsRemaining: 40,
      showToast: jest.fn(),
      addAuditLog: jest.fn(),
      vendorCatalogue: [],
      currentUserSession: null,
      refreshFromDB: jest.fn(),
      createVendorPaymentLink: jest.fn(),
      checkVendorPaymentLinkStatus: jest.fn(),
      buyerVendors: [],
      isLoadingDB: false,
      isLoadingVendorCredits: false,
    } as unknown as ReturnType<typeof useApp>);
    jest.mocked(fetchSubscriptionPricing).mockResolvedValue(PRICING);
  });

  test('shows full Select price on the main page and discounted upgrade price in the modal', async () => {
    await act(async () => {
      render(<VendorSubscriptionCenter />);
    });

    // Main page Select Model card shows the full amount (₹14,999), not the ₹7,500 upgrade difference
    expect(screen.getByText('₹14,999')).toBeInTheDocument();
    expect(screen.queryByText('₹7,500')).not.toBeInTheDocument();

    // Clicking Switch to Select Model opens the modal with the discounted upgrade amount
    fireEvent.click(screen.getByRole('button', { name: /Switch to Select Model/i }));

    expect(screen.getByTestId('subscription-payment-modal')).toBeInTheDocument();
    expect(screen.getByTestId('modal-base-price')).toHaveTextContent('₹7,500');
    expect(screen.getByTestId('modal-gst-amount')).toHaveTextContent('₹1,350');
    expect(screen.getByTestId('modal-price')).toHaveTextContent('₹8,850');
    expect(mockModalSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        breakdown: expect.objectContaining({
          basePrice: '₹7,500',
          gstAmount: '₹1,350',
          gstPercent: 18,
          isUpgradeDiscount: true,
          originalBasePrice: '₹14,999',
          originalTotalWithGst: '₹17,699',
          discountAmount: '₹7,499',
          discountLabel: 'Connect Plan Upgrade Credit',
          availableCredits: 40,
        }),
      })
    );
  });

  test('switches between 6 Months and 12 Months billing durations and updates prices and payment link duration', async () => {
    await act(async () => {
      render(<VendorSubscriptionCenter />);
    });

    // 12 Months is selected by default and shows monthly savings vs 6 months
    expect(screen.getByText('₹14,999')).toBeInTheDocument();
    expect(screen.getAllByText(/Save 17% per month vs 6 months/i).length).toBeGreaterThan(0);

    // Switch to 6 Months
    fireEvent.click(screen.getByRole('button', { name: /6 Months/i }));

    expect(screen.getByText('₹8,999')).toBeInTheDocument();
    expect(screen.getByText('₹4,499')).toBeInTheDocument();
    expect(screen.queryByText(/per month vs 6 months/i)).not.toBeInTheDocument();

    // Opening checkout while 6 Months is selected passes 6 Months duration
    fireEvent.click(screen.getByRole('button', { name: /Switch to Select Model/i }));
    expect(mockModalSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        billingDurationLabel: '6 Months',
        breakdown: expect.objectContaining({
          basePrice: '₹4,500',
          gstAmount: '₹810',
          originalBasePrice: '₹8,999',
          discountAmount: '₹4,499',
        }),
      })
    );
  });
});
