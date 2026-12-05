jest.mock('@/lib/rfqClient', () => ({
  fetchRFQById: jest.fn(),
  uploadRFQAttachment: jest.fn(),
}));

import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import * as storeModule from '@/lib/store';
import { fetchRFQById } from '@/lib/rfqClient';
import { UI_STRINGS } from '@/lib/uiStrings';
import type { RFQItem } from '@/lib/types';

jest.mock('@/lib/store');

const mockPush = jest.fn();
const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockSearchParams = new URLSearchParams();
let mockPathname = '/admin/dashboard';

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace, back: mockBack }),
  usePathname: () => mockPathname,
  useSearchParams: () => mockSearchParams,
}));

function stub(testId: string, callbackNames: string[] = [], callbackArg?: unknown) {
  return {
    __esModule: true,
    default: (props: Record<string, unknown>) => (
      <div data-testid={testId}>
        {callbackNames.map((name) => (
          <React.Fragment key={name}>
            <button type="button" onClick={() => (props[name] as (arg?: unknown) => void)?.(callbackArg)}>
              {`${testId}:${name}`}
            </button>
            <button
              type="button"
              onClick={() =>
                (props[name] as (arg?: unknown) => void)?.(
                  callbackArg ? { id: 'empty-rfq' } : { id: 'rfq-1', rfqNumber: 'RFQ-1' }
                )
              }
            >
              {`${testId}:${name}:alt`}
            </button>
          </React.Fragment>
        ))}
      </div>
    ),
  };
}

jest.mock('@/app/category-manager/dashboard/DashboardView', () => stub('admin-dashboard-view'));
jest.mock('@/app/category-manager/whatsapp-analytics/WhatsAppAnalyticsView', () => stub('admin-whatsapp-view'));
jest.mock('@/app/category-manager/internal-tasks', () => stub('admin-internal-tasks-view'));
jest.mock('@/app/category-manager/category-summary-dashboard', () => stub('admin-category-summary-view'));
jest.mock('@/app/category-manager/enterprise-inquiries', () => stub('admin-enterprise-inquiries-view'));
jest.mock('@/app/category-manager/daily-reports', () => stub('admin-daily-reports-view'));
jest.mock('@/app/category-manager/components/DocumentVaultDashboard', () => stub('admin-document-vault-view'));
jest.mock('@/app/category-manager/components/LoginLogsDashboard', () => stub('admin-login-logs-view'));
jest.mock('@/app/buyer/vendor-evaluation-summary', () => ({
  __esModule: true,
  default: (props: Record<string, unknown>) => (
    <div
      data-testid="evaluation-summary"
      data-portal-mode={String(props.portalMode ?? 'buyer')}
      data-has-onback={String(typeof props.onBack === 'function')}
    />
  ),
}));
jest.mock('@/app/components/SharedBidComparisonMatrix', () =>
  stub('shared-bid-comparison-matrix', ['onBackToDashboard'])
);
jest.mock('@/app/buyer/rfq-details', () => stub('rfq-details', ['onBack', 'onEdit', 'onDelete', 'onUpdate']));
jest.mock('@/app/buyer/RFQEditModal', () => ({
  __esModule: true,
  RFQEditModal: ({
    rfq,
    onSave,
    onClose,
  }: {
    rfq: { rfqNumber: string } | null;
    onSave: (id: string, changes: Record<string, unknown>) => Promise<unknown>;
    onClose: () => void;
  }) =>
    rfq ? (
      <div data-testid="edit-modal-open">
        <button type="button" onClick={() => void onSave(rfq.rfqNumber, { title: 'Updated' })}>
          edit-modal:save
        </button>
        <button type="button" onClick={onClose}>
          edit-modal:close
        </button>
      </div>
    ) : null,
  RFQDeleteDialog: ({
    rfq,
    onConfirm,
    onClose,
  }: {
    rfq: { rfqNumber: string } | null;
    onConfirm: (id: string) => Promise<void>;
    onClose: () => void;
  }) =>
    rfq ? (
      <div data-testid="delete-dialog-open">
        <button type="button" onClick={() => void onConfirm(rfq.rfqNumber)}>
          delete-dialog:confirm
        </button>
        <button type="button" onClick={onClose}>
          delete-dialog:close
        </button>
      </div>
    ) : null,
}));
jest.mock('@/app/category-manager/kanban-board', () =>
  stub('kanban-board', ['onNavigateToMatrix', 'onNavigateToSpend', 'onNavigateToAllRfqs', 'onNavigateToVendorConsole'])
);
jest.mock('@/app/category-manager/spend-dashboard', () =>
  stub('spend-dashboard', ['onBackToKanban', 'onNavigateToAllRfqs', 'onNavigateToVendorConsole', 'onNavigateToKanban'])
);
jest.mock('@/app/category-manager/buyer-console', () =>
  stub('buyer-console', ['onNavigateToMatrix', 'onNavigateToEvaluation'])
);
jest.mock('@/app/category-manager/vendor-console', () => stub('vendor-console', ['onNavigateToMatrix']));
jest.mock('@/app/category-manager/buyers-directory', () =>
  stub('buyers-directory', ['onSelectRFQ'], { id: 'rfq-1', rfqNumber: 'RFQ-1' })
);
jest.mock('@/app/category-manager/sellers-directory', () =>
  stub('sellers-directory', ['onSelectRFQ'], { id: 'rfq-1', rfqNumber: 'RFQ-1' })
);
jest.mock('@/app/category-manager/all-rfqs', () =>
  stub('all-rfqs', ['onNavigateToMatrix', 'onViewDetails'], { id: 'rfq-1', rfqNumber: 'RFQ-1' })
);

import AdminDashboardPage, { metadata as dashboardMetadata } from '@/app/admin/dashboard/page';
import AdminWhatsAppAnalyticsPage, { metadata as whatsappMetadata } from '@/app/admin/whatsapp-analytics/page';
import AdminInternalTasksPage from '@/app/admin/internal-tasks/page';
import AdminSpendPage from '@/app/admin/spend-dashboard/page';
import AdminBuyerConsolePage from '@/app/admin/buyer-console/page';
import AdminEvaluationSummaryPage from '@/app/admin/vendor-evaluation-summary/page';
import AdminVendorConsolePage from '@/app/admin/vendor-console/page';
import AdminCategorySummaryPage from '@/app/admin/category-summary/page';
import AdminAllRFQsPage from '@/app/admin/all-rfqs/page';
import AdminEnterpriseInquiriesPage from '@/app/admin/enterprise-inquiries/page';
import AdminDailyReportsPage from '@/app/admin/daily-reports/page';
import AdminKanbanPage from '@/app/admin/kanban-board/page';
import AdminQuoteMatrixPage from '@/app/admin/quote-matrix/page';
import AdminRFQDetailsPage from '@/app/admin/rfq-details/page';
import AdminBuyersDirectoryPage from '@/app/admin/buyers-directory/page';
import AdminSellersDirectoryPage from '@/app/admin/sellers-directory/page';
import AdminDocumentVaultPage from '@/app/admin/document-vault/page';
import AdminLoginLogsPage from '@/app/admin/login-logs/page';

const mockFetchRFQById = fetchRFQById as jest.MockedFunction<typeof fetchRFQById>;

const RFQ_FIXTURE: RFQItem = {
  id: 'rfq-1',
  rfqNumber: 'RFQ-1',
  title: 'Valves',
  category: 'Mechanical',
  sourcingMode: 'mode_1',
  status: 'Quotes Pending',
  quotesCount: 0,
  targetDeliveryDate: '2026-12-01',
  budget: 10000,
  createdAt: '2026-09-01T00:00:00Z',
  extractedEntities: [],
  quotes: [],
  chasingActive: false,
};

function clickCallback(label: string) {
  fireEvent.click(screen.getByRole('button', { name: label }));
}

describe('Admin mirrored Category Manager routes', () => {
  const setSelectedRFQForMatrix = jest.fn();
  const updateRFQ = jest.fn();
  const deleteRFQ = jest.fn();

  beforeEach(() => {
    jest.clearAllMocks();
    mockPathname = '/admin/dashboard';
    mockSearchParams.delete('rfq');
    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'admin',
      setSelectedRFQForMatrix,
      updateRFQ,
      deleteRFQ,
    });
  });

  it.each<[string, React.ComponentType, string]>([
    ['dashboard', AdminDashboardPage, 'admin-dashboard-view'],
    ['whatsapp analytics', AdminWhatsAppAnalyticsPage, 'admin-whatsapp-view'],
    ['internal tasks', AdminInternalTasksPage, 'admin-internal-tasks-view'],
    ['category summary', AdminCategorySummaryPage, 'admin-category-summary-view'],
    ['enterprise inquiries', AdminEnterpriseInquiriesPage, 'admin-enterprise-inquiries-view'],
    ['daily reports', AdminDailyReportsPage, 'admin-daily-reports-view'],
    ['document vault', AdminDocumentVaultPage, 'admin-document-vault-view'],
    ['login logs', AdminLoginLogsPage, 'admin-login-logs-view'],
  ])('renders the admin %s wrapper', (_label, Page, testId) => {
    render(<Page />);
    expect(screen.getByTestId(testId)).toBeInTheDocument();
  });

  it('exports Admin metadata for dashboard and whatsapp-analytics pages', () => {
    expect(dashboardMetadata.title).toContain('Admin');
    expect(whatsappMetadata.title).toContain('Admin');
  });

  it('routes spend dashboard callbacks inside /admin', () => {
    render(<AdminSpendPage />);
    clickCallback('spend-dashboard:onBackToKanban');
    expect(mockPush).toHaveBeenCalledWith('/admin/kanban-board');

    clickCallback('spend-dashboard:onNavigateToAllRfqs');
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');

    clickCallback('spend-dashboard:onNavigateToVendorConsole');
    expect(mockPush).toHaveBeenCalledWith('/admin/vendor-console');

    clickCallback('spend-dashboard:onNavigateToKanban');
    expect(mockPush).toHaveBeenCalledWith('/admin/kanban-board');
  });

  it('routes buyer console callbacks inside /admin', () => {
    render(<AdminBuyerConsolePage />);
    clickCallback('buyer-console:onNavigateToMatrix');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix');

    mockPush.mockClear();
    clickCallback('buyer-console:onNavigateToMatrix:alt');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');

    clickCallback('buyer-console:onNavigateToEvaluation');
    expect(mockPush).toHaveBeenCalledWith('/admin/vendor-evaluation-summary');
  });

  it('renders vendor evaluation summary in management mode without a back button', () => {
    render(<AdminEvaluationSummaryPage />);
    const el = screen.getByTestId('evaluation-summary');
    expect(el).toHaveAttribute('data-portal-mode', 'management');
    expect(el).toHaveAttribute('data-has-onback', 'false');
  });

  it('routes vendor console matrix navigation inside /admin', () => {
    render(<AdminVendorConsolePage />);
    clickCallback('vendor-console:onNavigateToMatrix');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix');

    mockPush.mockClear();
    clickCallback('vendor-console:onNavigateToMatrix:alt');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');
  });

  it('routes all RFQs console callbacks inside /admin', () => {
    render(<AdminAllRFQsPage />);
    clickCallback('all-rfqs:onNavigateToMatrix');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');

    clickCallback('all-rfqs:onViewDetails');
    expect(mockPush).toHaveBeenCalledWith('/admin/rfq-details?rfq=RFQ-1');
  });

  it('routes kanban board callbacks inside /admin', () => {
    render(<AdminKanbanPage />);
    clickCallback('kanban-board:onNavigateToMatrix');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix');

    mockPush.mockClear();
    clickCallback('kanban-board:onNavigateToMatrix:alt');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');

    clickCallback('kanban-board:onNavigateToSpend');
    expect(mockPush).toHaveBeenCalledWith('/admin/spend-dashboard');

    mockPush.mockClear();
    clickCallback('kanban-board:onNavigateToSpend:alt');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/spend-dashboard');

    clickCallback('kanban-board:onNavigateToAllRfqs');
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');

    clickCallback('kanban-board:onNavigateToVendorConsole');
    expect(mockPush).toHaveBeenCalledWith('/admin/vendor-console');
  });

  it('routes buyers and sellers directories inside /admin', () => {
    const { unmount } = render(<AdminBuyersDirectoryPage />);
    clickCallback('buyers-directory:onSelectRFQ');
    expect(setSelectedRFQForMatrix).toHaveBeenCalledWith({ id: 'rfq-1', rfqNumber: 'RFQ-1' });
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');

    mockPush.mockClear();
    clickCallback('buyers-directory:onSelectRFQ:alt');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix');
    unmount();

    render(<AdminSellersDirectoryPage />);
    clickCallback('sellers-directory:onSelectRFQ');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix?rfq=RFQ-1');

    mockPush.mockClear();
    clickCallback('sellers-directory:onSelectRFQ:alt');
    expect(mockPush).toHaveBeenCalledWith('/admin/quote-matrix');
  });

  it('routes quote matrix back to history or /admin/all-rfqs', () => {
    Object.defineProperty(window.history, 'length', { value: 2, configurable: true, writable: true });
    render(<AdminQuoteMatrixPage />);
    clickCallback('shared-bid-comparison-matrix:onBackToDashboard');
    expect(mockBack).toHaveBeenCalled();

    mockPush.mockClear();
    Object.defineProperty(window.history, 'length', { value: 1, configurable: true, writable: true });
    clickCallback('shared-bid-comparison-matrix:onBackToDashboard');
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');
  });

  it('handles Admin RFQ details missing ref, retryable error, loaded edit and delete', async () => {
    Object.defineProperty(window.history, 'length', { value: 1, configurable: true, writable: true });
    const { unmount } = render(<AdminRFQDetailsPage />);
    expect(screen.getByText(UI_STRINGS.rfqDetails.missingReferenceTitle)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.backAction }));
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');
    unmount();

    mockSearchParams.set('rfq', 'RFQ-1');
    mockFetchRFQById.mockResolvedValueOnce({ success: false, reason: 'NETWORK', error: 'timeout' });
    const { unmount: unmountError } = render(<AdminRFQDetailsPage />);
    await waitFor(() => expect(screen.getByText(UI_STRINGS.rfqDetails.loadFailedTitle)).toBeInTheDocument());
    mockFetchRFQById.mockResolvedValueOnce({ success: true, rfq: RFQ_FIXTURE });
    fireEvent.click(screen.getByRole('button', { name: new RegExp(UI_STRINGS.rfqDetails.retryAction, 'i') }));
    await waitFor(() => expect(screen.getByTestId('rfq-details')).toBeInTheDocument());

    updateRFQ.mockResolvedValueOnce({ ...RFQ_FIXTURE, title: 'Updated' });
    clickCallback('rfq-details:onEdit');
    clickCallback('edit-modal:save');
    await waitFor(() => expect(updateRFQ).toHaveBeenCalledWith('RFQ-1', { title: 'Updated' }));
    clickCallback('edit-modal:close');

    deleteRFQ.mockResolvedValueOnce(undefined);
    clickCallback('rfq-details:onDelete');
    clickCallback('delete-dialog:confirm');
    await waitFor(() => expect(deleteRFQ).toHaveBeenCalledWith('RFQ-1'));
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');
    unmountError();

    mockFetchRFQById.mockResolvedValueOnce({ success: false, reason: 'NOT_FOUND', error: 'missing' });
    const { unmount: unmountNotFound } = render(<AdminRFQDetailsPage />);
    await waitFor(() => expect(screen.getByText(UI_STRINGS.rfqDetails.notFoundTitle)).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: UI_STRINGS.rfqDetails.backAction }));
    expect(mockPush).toHaveBeenCalledWith('/admin/all-rfqs');
    unmountNotFound();

    // Seed directly from store cache when RFQ already exists in context (match by rfqNumber and by id)
    (storeModule.useApp as jest.Mock).mockReturnValue({
      currentRole: 'admin',
      rfqs: [RFQ_FIXTURE],
      setSelectedRFQForMatrix,
      updateRFQ,
      deleteRFQ,
    });
    mockFetchRFQById.mockResolvedValue({ success: true, rfq: RFQ_FIXTURE });
    const { unmount: unmountCachedNum } = render(<AdminRFQDetailsPage />);
    await waitFor(() => expect(screen.getByTestId('rfq-details')).toBeInTheDocument());
    clickCallback('rfq-details:onUpdate');
    unmountCachedNum();

    mockSearchParams.set('rfq', 'rfq-1');
    const { unmount: unmountCachedId } = render(<AdminRFQDetailsPage />);
    await waitFor(() => expect(screen.getByTestId('rfq-details')).toBeInTheDocument());
    unmountCachedId();
  });
});
