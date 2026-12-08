import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import InternalTasksDashboard from '@/app/category-manager/internal-tasks';
import * as internalTaskClient from '@/lib/internalTaskClient';
import type { TaskSummary, TaskSummaryResult } from '@/lib/internalTaskClient';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

// The other Action Center tabs are not rendered on the tasks tab; stub them to keep the suite light.
jest.mock('@/app/category-manager/components/TicketsDashboard', () => ({
  TicketsDashboard: () => <div data-testid="tickets-dashboard" />,
}));
jest.mock('@/app/category-manager/components/ApprovalsDashboard', () => {
  const Mock = () => <div data-testid="approvals-dashboard" />;
  return { __esModule: true, default: Mock, ApprovalsDashboard: Mock };
});
jest.mock('@/app/category-manager/components/ScorecardDashboard', () => ({
  ScorecardDashboard: () => <div data-testid="scorecard-dashboard" />,
}));
jest.mock('@/app/category-manager/buyers-directory', () => function BuyersDirectoryMock() {
  return <div data-testid="buyers-directory" />;
});
jest.mock('@/app/category-manager/sellers-directory', () => function SellersDirectoryMock() {
  return <div data-testid="sellers-directory" />;
});
jest.mock('@/app/category-manager/components/RegistrationsDashboard', () => function RegistrationsDashboardMock() {
  return <div data-testid="registrations-dashboard" />;
});
jest.mock('@/app/category-manager/components/PaymentDuesDashboard', () => ({
  PaymentDuesDashboard: () => <div data-testid="payment-dues-dashboard" />,
}));
jest.mock('@/app/category-manager/components/VendorEvaluation360Dashboard', () => function VendorEvaluation360DashboardMock() {
  return <div data-testid="vendor-evaluation-360-dashboard" />;
});
jest.mock('@/app/category-manager/components/LoginLogsDashboard', () => function LoginLogsDashboardMock() {
  return <div data-testid="login-logs-dashboard" />;
});
jest.mock('@/lib/ticketClient', () => ({
  fetchTicketSummary: jest.fn().mockResolvedValue({
    summary: { total: 5, pending: 2, inProgress: 1, escalated: 1, completed: 1, criticalCount: 1 },
  }),
}));
jest.mock('@/lib/approvalClient', () => ({
  fetchApprovalSummary: jest.fn().mockResolvedValue({
    summary: { total: 4, pending: 1, approved: 2, rejected: 1 },
  }),
}));
jest.mock('@/lib/paymentDuesClient', () => ({
  ...jest.requireActual('@/lib/paymentDuesClient'),
  fetchPaymentDuesSummary: jest.fn().mockResolvedValue({ summary: null }),
}));

jest.mock('@/lib/internalTaskClient', () => {
  const actual = jest.requireActual('@/lib/internalTaskClient');
  return {
    ...actual,
    fetchInternalTasks: jest.fn(),
    fetchTaskTypes: jest.fn(),
    fetchTaskSummary: jest.fn(),
    fetchTaskById: jest.fn().mockResolvedValue(null),
    fetchInternalAssignees: jest.fn(),
    getExportTasksUrl: jest.fn().mockReturnValue('/api/internal-tasks/export'),
  };
});

jest.mock('@/lib/authClient', () => ({
  authClient: {
    getToken: jest.fn().mockReturnValue('mock-token'),
    getSessionUser: jest.fn().mockReturnValue({
      id: 'user-1',
      name: 'Navin Chaudhary',
      email: 'navin@procucev.com',
      role: 'category_manager',
    }),
  },
}));

const mockFetchTaskSummary = internalTaskClient.fetchTaskSummary as jest.MockedFunction<
  typeof internalTaskClient.fetchTaskSummary
>;
const mockFetchInternalTasks = internalTaskClient.fetchInternalTasks as jest.MockedFunction<
  typeof internalTaskClient.fetchInternalTasks
>;
const mockFetchTaskTypes = internalTaskClient.fetchTaskTypes as jest.MockedFunction<
  typeof internalTaskClient.fetchTaskTypes
>;
const mockFetchAssignees = internalTaskClient.fetchInternalAssignees as jest.MockedFunction<
  typeof internalTaskClient.fetchInternalAssignees
>;

const CARD_IDS = [
  'card-total-tasks',
  'card-new-tasks',
  'card-in-progress',
  'card-pending-approval',
  'card-completed',
  'card-overdue',
];

const SUMMARY: TaskSummary = {
  total: 14,
  newTasks: 3,
  inProgress: 2,
  pendingApproval: 1,
  completed: 5,
  overdueCount: 4,
  criticalCount: 0,
};
// Card figures in CARD_IDS order.
const CARD_FIGURES = ['14', '3', '2', '1', '5', '4'];

const TASKS: internalTaskClient.InternalTask[] = [
  {
    id: 'tsk_201',
    task_number: 'TASK-2001',
    title: 'Audit Mechanical Spares RFQ Quotes',
    description: 'Check technical quotes submitted by vendors',
    task_type_id: 'itt_quotation_review',
    task_type_name: 'Quotation Review',
    priority: 'High',
    status: 'In Progress',
    assigned_to_name: 'Priya Sharma',
    due_date: '',
    related_entity_type: 'RFQ',
    related_entity_id: 'rfq-1',
    related_entity_label: 'RFQ262910743626',
    created_at: '2026-10-29T10:00:00Z',
    updated_at: '2026-10-29T10:00:00Z',
  },
];

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const cardSpinners = () =>
  CARD_IDS.flatMap((id) => within(screen.getByTestId(id)).queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value));

const expectCardFigures = (figures: string[]) => {
  CARD_IDS.forEach((id, index) => {
    expect(within(screen.getByTestId(id)).getByText(figures[index])).toBeInTheDocument();
  });
};

describe('InternalTasksDashboard summary loading states', () => {
  beforeEach(() => {
    window.history.pushState({}, '', '/category-manager/internal-tasks');
    mockFetchTaskSummary.mockReset();
    mockFetchInternalTasks.mockReset();
    mockFetchInternalTasks.mockResolvedValue({ tasks: TASKS, total: TASKS.length });
    mockFetchTaskTypes.mockResolvedValue({ taskTypes: [] });
    mockFetchAssignees.mockResolvedValue({ assignees: [] });
  });

  it('shows a spinner in each summary card, not a dash, until the first task summary arrives', async () => {
    const summaryLoad = createDeferred<TaskSummaryResult>();
    mockFetchTaskSummary.mockReturnValueOnce(summaryLoad.promise);

    render(<InternalTasksDashboard />);

    for (const id of CARD_IDS) {
      const card = screen.getByTestId(id);
      expect(within(card).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(card).not.toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
      expect(card).not.toHaveTextContent('0');
    }

    await act(async () => {
      summaryLoad.resolve({ summary: SUMMARY });
    });

    expect(cardSpinners()).toHaveLength(0);
    expectCardFigures(CARD_FIGURES);
    expect(screen.getByText('Audit Mechanical Spares RFQ Quotes')).toBeInTheDocument();
  });

  it('keeps the summary figures on screen while the refresh button reloads them', async () => {
    mockFetchTaskSummary.mockResolvedValueOnce({ summary: SUMMARY });
    render(<InternalTasksDashboard />);
    expect(await within(screen.getByTestId('card-total-tasks')).findByText('14')).toBeInTheDocument();

    const summaryRefresh = createDeferred<TaskSummaryResult>();
    mockFetchTaskSummary.mockReturnValueOnce(summaryRefresh.promise);
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));

    expect(mockFetchTaskSummary).toHaveBeenCalledTimes(2);
    expect(cardSpinners()).toHaveLength(0);
    expectCardFigures(CARD_FIGURES);

    await act(async () => {
      summaryRefresh.resolve({ summary: { ...SUMMARY, total: 15 } });
    });

    expect(within(screen.getByTestId('card-total-tasks')).getByText('15')).toBeInTheDocument();
    expect(cardSpinners()).toHaveLength(0);
  });

  it('shows the dash rather than a spinner once the summary request has failed', async () => {
    const summaryError = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
      resource: UI_STRINGS.dataLoad.resources.taskSummary,
      status: 500,
    });
    mockFetchTaskSummary.mockResolvedValueOnce({ summary: null, error: summaryError });

    render(<InternalTasksDashboard />);

    expect(await screen.findByText(summaryError, { exact: false })).toBeInTheDocument();
    for (const id of CARD_IDS) {
      expect(screen.getByTestId(id)).toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
    }
    expect(cardSpinners()).toHaveLength(0);
  });
});
