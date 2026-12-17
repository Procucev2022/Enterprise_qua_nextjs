import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import Header from '@/app/components/Header';
import { ApprovalsDashboard } from '@/app/category-manager/components/ApprovalsDashboard';
import {
  resolveOfflineTargetMode,
  resolveBuyerPlanFromSubscriptionMode,
} from '@/lib/validationSchemas';
import { useApp, useOptionalApp } from '@/lib/store';
import { processApprovalAction, fetchApprovalSummary, fetchApprovals } from '@/lib/approvalClient';
import { authClient } from '@/lib/authClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { BuyerAccount, UserSession } from '@/lib/types';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => '/buyer/dashboard',
}));

jest.mock('@/lib/store', () => {
  const actual = jest.requireActual('@/lib/store');
  return {
    ...actual,
    useApp: jest.fn(),
    useOptionalApp: jest.fn(),
  };
});

jest.mock('@/app/components/NotificationBell', () => ({
  __esModule: true,
  default: () => <div data-testid="notification-bell-mock" />,
}));

jest.mock('@/lib/approvalClient', () => ({
  fetchApprovalSummary: jest.fn(),
  fetchApprovals: jest.fn(),
  processApprovalAction: jest.fn(),
  sendApprovalOtp: jest.fn(),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
  clearUserPreferencesCache: jest.fn(),
}));

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getSessionUser: jest.fn(),
    getSession: jest.fn(),
    getToken: jest.fn().mockReturnValue('test-token'),
    logout: jest.fn().mockResolvedValue(true),
  },
}));

const baseSession: UserSession = {
  id: 'user-1',
  email: 'veera@example.com',
  name: 'Veera',
  role: 'buyer',
  orgId: 'org-1',
  orgName: 'Veera solutions pvt ltd',
  mode: 'Mode 1',
  subscriptionMode: 'mode_1',
};

const makeBuyerAccount = (overrides: Partial<BuyerAccount> = {}): BuyerAccount => ({
  id: 'buyer-1',
  userId: 'user-1',
  organizationId: 'org-1',
  organizationName: 'Veera solutions pvt ltd',
  corporateEmail: 'veera@example.com',
  contactPerson: 'Veera',
  mobileNumber: '+919381877013',
  gstin: '',
  industrySector: '',
  primaryPlantLocation: 'Hyderabad, Telangana',
  supportedMajorCategories: [],
  sourcingMode: 'mode_1',
  subscriptionPlan: 'version_1',
  mode: 'Mode 1',
  subscriptionMode: 'mode_1',
  remainingFreeRFQs: 5,
  accountSource: 'web_registration',
  status: 'ACTIVE',
  totalRFQsCreated: 0,
  totalSpend: '₹0',
  createdDate: '2026-12-03',
  syncTimestamp: '2026-12-16T10:00:00Z',
  ...overrides,
});

describe('Offline Payment Target Mode Validation, Cache Refresh & Header Active Plan UI', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  test('resolveOfflineTargetMode validates Mode 1/2/3 & Connect/Select Model and rejects missing/invalid mode', () => {
    expect(resolveOfflineTargetMode('Mode 1')).toEqual({ targetMode: 'Mode 1', subscriptionMode: 'mode_1' });
    expect(resolveOfflineTargetMode('Mode 2')).toEqual({ targetMode: 'Mode 2', subscriptionMode: 'mode_2' });
    expect(resolveOfflineTargetMode('Mode 3')).toEqual({ targetMode: 'Mode 3', subscriptionMode: 'mode_3' });
    expect(resolveOfflineTargetMode('Connect Model')).toEqual({ targetMode: 'Connect Model', subscriptionMode: 'connect' });
    expect(resolveOfflineTargetMode('Select Model')).toEqual({ targetMode: 'Select Model', subscriptionMode: 'select' });
    expect(resolveOfflineTargetMode('')).toBeNull();
    expect(resolveOfflineTargetMode('Invalid Mode 99')).toBeNull();
    expect(resolveOfflineTargetMode(null)).toBeNull();

    expect(resolveBuyerPlanFromSubscriptionMode('mode_0')).toBe('free_trial');
    expect(resolveBuyerPlanFromSubscriptionMode('Mode 1')).toBe('version_1');
    expect(resolveBuyerPlanFromSubscriptionMode('mode_2')).toBe('version_2');
    expect(resolveBuyerPlanFromSubscriptionMode('mode_3')).toBe('version_3');
    expect(resolveBuyerPlanFromSubscriptionMode('version_3')).toBe('version_3');
    expect(resolveBuyerPlanFromSubscriptionMode('unknown')).toBeNull();
    expect(resolveBuyerPlanFromSubscriptionMode(null)).toBeNull();
  });

  test.each([
    {
      label: 'Buyer Parent sequential Mode 1 -> Mode 2 -> Mode 3',
      role: 'buyer' as const,
      session: { ...baseSession, mode: 'Mode 3', subscriptionMode: 'mode_3' },
      activeBuyerAccount: makeBuyerAccount({
        sourcingMode: 'mode_3',
        subscriptionPlan: 'version_3',
        mode: 'Mode 3',
        subscriptionMode: 'mode_3',
      }),
      activeSubscription: 'version_3' as const,
      expectedBadge: 'Mode 3',
    },
    {
      label: 'Buyer Sub-account with stale activeSubscription picks up live session subscriptionMode=mode_3',
      role: 'buyer' as const,
      session: {
        ...baseSession,
        id: 'user-sub-1',
        email: 'subbuyer@example.com',
        mode: 'Mode 3',
        subscriptionMode: 'mode_3',
      },
      activeBuyerAccount: makeBuyerAccount({
        sourcingMode: 'mode_1',
        subscriptionPlan: 'version_1',
        mode: null,
        subscriptionMode: null,
      }),
      activeSubscription: 'version_1' as const,
      expectedBadge: 'Mode 3',
    },
    {
      label: 'Buyer account carrying subscriptionMode=mode_2 overrides legacy subscriptionPlan=version_1',
      role: 'buyer' as const,
      session: { ...baseSession, mode: 'Mode 2', subscriptionMode: 'mode_2' },
      activeBuyerAccount: makeBuyerAccount({
        sourcingMode: 'mode_2',
        subscriptionPlan: 'version_1',
        mode: 'Mode 2',
        subscriptionMode: 'mode_2',
      }),
      activeSubscription: 'version_1' as const,
      expectedBadge: 'Mode 2',
    },
  ])('Header renders Active Plan pill accurately: $label', ({ role, session, activeBuyerAccount, activeSubscription, expectedBadge }) => {
    (useApp as jest.Mock).mockReturnValue({
      currentRole: role,
      setCurrentRole: jest.fn(),
      isLoggedIn: true,
      setIsLoggedIn: jest.fn(),
      theme: 'light',
      toggleTheme: jest.fn(),
      showToast: jest.fn(),
      addAuditLog: jest.fn(),
      activeBuyerAccount,
      currentUserSession: session,
      setCurrentUserSession: jest.fn(),
      remainingFreeRFQs: 5,
      activeSubscription,
      vendorFreeCreditsRemaining: 10,
      vendorSubscription: 'connect',
      isLoadingActiveBuyerAccount: false,
      isLoadingVendorCredits: false,
    });

    render(<Header />);
    expect(screen.getByText('Active Plan:')).toBeInTheDocument();
    expect(screen.getByText(expectedBadge)).toBeInTheDocument();
  });

  test('ApprovalsDashboard invalidates cached account/profile state and refreshes Buyer, Vendor & Session after approval', async () => {
    const refreshActiveBuyerAccount = jest.fn().mockResolvedValue(undefined);
    const refreshVendorCredits = jest.fn().mockResolvedValue(undefined);
    const refreshFromDB = jest.fn().mockResolvedValue(undefined);
    const setCurrentUserSession = jest.fn();

    (useOptionalApp as jest.Mock).mockReturnValue({
      refreshActiveBuyerAccount,
      refreshVendorCredits,
      refreshFromDB,
      setCurrentUserSession,
    });
    (authClient.getSessionUser as jest.Mock).mockReturnValue({
      id: 'cm-1',
      email: 'cm@procucev.com',
      name: 'CM Internal',
      role: 'category_manager',
    });
    (authClient.getSession as jest.Mock).mockResolvedValue({
      ...baseSession,
      mode: 'Mode 3',
      subscriptionMode: 'mode_3',
    });
    (fetchApprovalSummary as jest.Mock).mockResolvedValue({
      summary: { pending: 1, approved: 0, rejected: 0, total: 1 },
    });
    (fetchApprovals as jest.Mock).mockResolvedValue({
      data: [
        {
          id: 'appr-off-3',
          request_number: 'REQ-OFF-MODE3',
          module: 'Offline Payments',
          project: 'Veera solutions pvt ltd',
          applicant_name: 'Veera solutions pvt ltd',
          applicant_email: 'veera@example.com',
          value_impact: '₹49,999.99 (Ref: 9381877013)',
          maker_name: 'Category Manager',
          maker_role: 'category_manager',
          assigned_approver: 'Sudheer Sir',
          status: 'Pending',
          details: '[Mode 3 • NEFT / RTGS • Txn ID: 9381877013]',
          created_at: '2026-12-16T16:14:00Z',
          raw: { target_mode: 'Mode 3', subscription_mode: 'mode_3' },
        },
      ],
      total: 1,
    });
    (processApprovalAction as jest.Mock).mockResolvedValue({ success: true });

    render(<ApprovalsDashboard />);

    const approveStrings = UI_STRINGS.actionCenter.approvals;
    const approveBtn = await screen.findByTitle(approveStrings.approveBtn);
    fireEvent.click(approveBtn);

    const passwordInput = await screen.findByPlaceholderText(approveStrings.passwordPlaceholder);
    fireEvent.change(passwordInput, { target: { value: 'SecretPass#1' } });
    fireEvent.click(screen.getByRole('button', { name: approveStrings.confirmApproveBtn }));

    await waitFor(() => {
      expect(processApprovalAction).toHaveBeenCalled();
    });
    await waitFor(() => {
      expect(refreshActiveBuyerAccount).toHaveBeenCalledTimes(1);
      expect(refreshVendorCredits).toHaveBeenCalledTimes(1);
      expect(refreshFromDB).toHaveBeenCalledTimes(1);
      expect(authClient.getSession).toHaveBeenCalledTimes(1);
      expect(setCurrentUserSession).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'Mode 3', subscriptionMode: 'mode_3' })
      );
    });
  });
});
