import React from 'react';
import { render, screen } from '@testing-library/react';
import EmailGatewayPanel from '@/app/buyer/EmailGatewayPanel';
import { useApp } from '@/lib/store';
import { fetchEmailGatewayStatus } from '@/lib/emailGatewayClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import { resolveBuyerSourcingMode, rfqVersionLabel } from '@/lib/constants';
import type { BuyerAccount } from '@/lib/types';

jest.mock('@/lib/store', () => ({ useApp: jest.fn() }));
jest.mock('@/lib/rfqClient', () => ({
  createRFQ: jest.fn(),
  extractLineItemsFromDocument: jest.fn(),
}));
jest.mock('@/lib/emailGatewayClient', () => ({
  fetchEmailGatewayStatus: jest.fn(),
}));

const LOADING = UI_STRINGS.loadingStates;
const BUYER_EMAIL = 'gateway.buyer@example.com';
/** The screen hard-codes the sender placeholder it shows once the account is known. */
const SENDER_PLACEHOLDER = 'name@company.com';
const ACCOUNT = {
  corporateEmail: BUYER_EMAIL,
  sourcingMode: 'mode_2',
  subscriptionPlan: 'version_2',
} as unknown as BuyerAccount;

describe('EmailGatewayPanel loading states', () => {
  const mockStore = (overrides: Record<string, unknown> = {}) => {
    (useApp as jest.Mock).mockReturnValue({
      showToast: jest.fn(),
      activeBuyerAccount: ACCOUNT,
      adoptCreatedRFQ: jest.fn(),
      isLoadingActiveBuyerAccount: false,
      ...overrides,
    });
  };

  beforeEach(() => {
    jest.clearAllMocks();
    (fetchEmailGatewayStatus as jest.Mock).mockReturnValue(new Promise(() => undefined));
  });

  it('shows a spinner for the target version and locks the sender field while the buyer account loads', () => {
    mockStore({ activeBuyerAccount: null, isLoadingActiveBuyerAccount: true });
    render(<EmailGatewayPanel />);

    const badge = screen.getByTestId('assigned-version-badge');
    expect(badge).toContainElement(screen.getByRole('img', { name: LOADING.messages.buyerAccount }));
    expect(badge).toHaveTextContent('');

    const sender = screen.getByPlaceholderText(LOADING.messages.buyerAccount);
    expect(sender).toBeDisabled();
    expect(sender).toHaveValue('');
  });

  it('shows the target version and the account sender once the buyer account has loaded', () => {
    mockStore();
    render(<EmailGatewayPanel />);

    expect(screen.queryByRole('img', { name: LOADING.messages.buyerAccount })).not.toBeInTheDocument();
    expect(screen.getByTestId('assigned-version-badge').textContent).toBe(
      rfqVersionLabel(resolveBuyerSourcingMode(ACCOUNT))
    );
    const sender = screen.getByDisplayValue(BUYER_EMAIL);
    expect(sender).toBeEnabled();
    expect(sender).toHaveAttribute('placeholder', SENDER_PLACEHOLDER);
  });
});
