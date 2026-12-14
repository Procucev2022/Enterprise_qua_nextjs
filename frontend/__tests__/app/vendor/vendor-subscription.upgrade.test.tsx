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
    connect: { '12_months': { price: 7499, totalWithGst: 8849, baseDurationPrice: 7499, gstAmount: 1350 } },
    select: { '12_months': { price: 14999, totalWithGst: 17699, baseDurationPrice: 14999, gstAmount: 2700 } },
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

  test('auto-opens the Secure Payment modal for Select Model when ?upgrade=select is in the URL', async () => {
    window.history.replaceState(null, '', '/vendor/vendor-subscription?upgrade=select');
    await act(async () => {
      render(<VendorSubscriptionCenter />);
    });

    expect(screen.getByTestId('subscription-payment-modal')).toBeInTheDocument();
    expect(mockModalSpy).toHaveBeenLastCalledWith(
      expect.objectContaining({
        isOpen: true,
        planId: 'select',
      })
    );
    expect(window.location.search).toBe('');
  });

  test('marks Freemium as Active Plan instead of Switch to Freemium Model when RFQ credits are zero', async () => {
    const { useApp } = require('@/lib/store');
    (useApp as jest.Mock).mockReturnValue({
      ...(useApp as jest.Mock)(),
      vendorSubscription: 'connect',
      vendorFreeCreditsAllocated: 50,
      vendorFreeCreditsUsed: 50,
      vendorFreeCreditsRemaining: 0,
    });

    await act(async () => {
      render(<VendorSubscriptionCenter />);
    });

    expect(screen.queryByRole('button', { name: /Switch to Freemium Model/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Active Plan/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /Switch to Connect Model/i })).toBeEnabled();
  });
});
