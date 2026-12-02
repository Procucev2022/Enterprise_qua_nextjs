import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import AdminInternalTasksPage from '@/app/admin/internal-tasks/page';
import { UI_STRINGS } from '@/lib/uiStrings';
import * as vendorEvaluation360Client from '@/lib/vendorEvaluation360Client';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getToken: jest.fn().mockReturnValue('admin-token'),
    getSessionUser: jest.fn().mockReturnValue({
      id: 'admin-1',
      name: 'Platform Admin',
      email: 'admin@procucev.com',
      role: 'admin',
    }),
  },
}));

jest.mock('@/lib/internalTaskClient', () => {
  const actual = jest.requireActual('@/lib/internalTaskClient');
  return {
    ...actual,
    fetchInternalTasks: jest.fn().mockResolvedValue({ tasks: [], total: 0 }),
    fetchTaskTypes: jest.fn().mockResolvedValue({ taskTypes: [] }),
    fetchTaskSummary: jest.fn().mockResolvedValue({
      summary: { total: 0, newCount: 0, inProgress: 0, pendingApproval: 0, completed: 0, overdue: 0 },
    }),
    fetchInternalAssignees: jest.fn().mockResolvedValue({ assignees: [] }),
  };
});

jest.mock('@/lib/ticketClient', () => ({
  fetchTicketSummary: jest.fn().mockResolvedValue({ summary: null }),
}));

jest.mock('@/lib/approvalClient', () => ({
  fetchApprovalSummary: jest.fn().mockResolvedValue({ summary: null }),
}));

jest.mock('@/lib/paymentDuesClient', () => ({
  fetchPaymentDuesSummary: jest.fn().mockResolvedValue({ summary: null }),
}));

jest.mock('@/lib/vendorEvaluation360Client', () => ({
  fetchVendorEvaluation360Requests: jest.fn(),
  exportVendorEvaluation360Csv: jest.fn(),
  exportBatchDocumentCsv: jest.fn(),
}));

jest.mock('@/app/category-manager/components/TicketsDashboard', () => ({
  TicketsDashboard: () => <div data-testid="tickets-dashboard" />,
}));
jest.mock('@/app/category-manager/components/ApprovalsDashboard', () => ({
  __esModule: true,
  default: () => <div data-testid="approvals-dashboard" />,
  ApprovalsDashboard: () => <div data-testid="approvals-dashboard" />,
}));
jest.mock('@/app/category-manager/components/ScorecardDashboard', () => ({
  ScorecardDashboard: () => <div data-testid="scorecard-dashboard" />,
}));
jest.mock('@/app/category-manager/buyers-directory', () => function BuyersDirMock() {
  return <div data-testid="buyers-directory" />;
});
jest.mock('@/app/category-manager/sellers-directory', () => function SellersDirMock() {
  return <div data-testid="sellers-directory" />;
});
jest.mock('@/app/category-manager/components/RegistrationsDashboard', () => function RegMock() {
  return <div data-testid="registrations-dashboard" />;
});
jest.mock('@/app/category-manager/components/PaymentDuesDashboard', () => ({
  PaymentDuesDashboard: () => <div data-testid="payment-dues-dashboard" />,
}));
jest.mock('@/app/category-manager/components/DocumentVaultDashboard', () => function VaultMock() {
  return <div data-testid="document-vault-dashboard" />;
});
jest.mock('@/app/category-manager/components/LoginLogsDashboard', () => function LogsMock() {
  return <div data-testid="login-logs-dashboard" />;
});

const mockFetch360 = vendorEvaluation360Client.fetchVendorEvaluation360Requests as jest.Mock;

describe('Admin Portal Action Center 360 Vendor Evaluation integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetch360.mockResolvedValue({
      records: [
        {
          id: 'eval-360-admin-1',
          vendorId: 'vnd-1',
          vendorCode: 'VND-1',
          vendorName: 'Premier Steels Ltd',
          vendorEmail: 'sales@premier.test',
          vendorPhone: '+919988776655',
          contactPerson: 'Sonia Patel',
          majorCategory: 'Raw Material',
          minorCategories: ['Steel'],
          gstin: '27AABCP1234A1Z5',
          city: 'Pune',
          state: 'Maharashtra',
          location: 'Pune, Maharashtra',
          source: 'buyer_uploaded',
          vendorStatus: 'PREFERRED ENTERPRISE SUPPLIER',
          rating: 4.8,
          buyerId: 'buyer-1',
          buyerName: 'Karan Johar',
          buyerCompanyName: 'Global Industrial Buyers',
          buyerEmail: 'karan@globalindustrial.test',
          buyerPhone: '+919111222333',
          evaluationRequested: true,
          evaluationRequestNotes: 'Annual strategic review',
          hasEvaluation: true,
          evaluationStatus: 'PREFERRED ENTERPRISE SUPPLIER',
          evaluationId: 'ev-1',
          overallScore: 91,
          systemAction: 'Auto-Approved',
          moduleScores: {},
          questionBreakdown: [],
          documents: [],
          documentsCount: 0,
          requestedAt: '2026-12-01T09:00:00.000Z',
          evaluatedAt: '2026-12-01T12:00:00.000Z',
          vendorCreatedAt: '2026-11-01T08:00:00.000Z',
          latestActivityAt: '2026-12-01T12:00:00.000Z',
        },
      ],
      summary: { total: 1, completed: 1, pending: 0, withDocuments: 0, avgScore: 91 },
    });
  });

  it('positions 360 Vendor Evaluation strictly between Document Vault and Login Logs in Admin Action Center and renders its dashboard', async () => {
    render(<AdminInternalTasksPage />);

    const tabButtons = await screen.findAllByRole('tab');
    const tabLabels = tabButtons.map((btn) => btn.textContent || '');
    const docVaultIdx = tabLabels.findIndex((text) => text.includes(UI_STRINGS.actionCenter.tabs.documentVault));
    const eval360Idx = tabLabels.findIndex((text) => text.includes(UI_STRINGS.actionCenter.tabs.vendorEvaluation360));
    const loginLogsIdx = tabLabels.findIndex((text) => text.includes(UI_STRINGS.actionCenter.tabs.loginLogs));

    expect(docVaultIdx).toBeGreaterThan(-1);
    expect(eval360Idx).toBe(docVaultIdx + 1);
    expect(loginLogsIdx).toBe(eval360Idx + 1);

    fireEvent.click(tabButtons[eval360Idx]);

    await waitFor(() => {
      expect(mockFetch360).toHaveBeenCalled();
      expect(screen.getByText('Premier Steels Ltd')).toBeInTheDocument();
      expect(screen.getByText('Global Industrial Buyers')).toBeInTheDocument();
    }, { timeout: 5000 });
  });
});
