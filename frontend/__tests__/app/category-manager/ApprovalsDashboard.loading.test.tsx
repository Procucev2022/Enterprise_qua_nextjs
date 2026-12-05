import React from 'react';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import ApprovalsDashboard from '@/app/category-manager/components/ApprovalsDashboard';
import * as approvalClient from '@/lib/approvalClient';
import type { ApprovalSummaryResult } from '@/lib/approvalClient';
import { authClient } from '@/lib/authClient';
import type { ApprovalRequest, ApprovalSummary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/approvalClient', () => {
  const actual = jest.requireActual('@/lib/approvalClient');
  return {
    ...actual,
    fetchApprovalSummary: jest.fn(),
    fetchApprovals: jest.fn(),
    processApprovalAction: jest.fn(),
    sendApprovalOtp: jest.fn(),
  };
});

type ApprovalsListResult = Awaited<ReturnType<typeof approvalClient.fetchApprovals>>;

const mockFetchSummary = approvalClient.fetchApprovalSummary as jest.MockedFunction<
  typeof approvalClient.fetchApprovalSummary
>;
const mockFetchApprovals = approvalClient.fetchApprovals as jest.MockedFunction<typeof approvalClient.fetchApprovals>;

const strings = UI_STRINGS.actionCenter.approvals;
const CARD_IDS = ['card-total-requests', 'card-pending-approvals', 'card-approved', 'card-rejected'];

const SUMMARY: ApprovalSummary = { total: 47, pending: 13, approved: 29, rejected: 5 };
const ZERO_SUMMARY: ApprovalSummary = { total: 0, pending: 0, approved: 0, rejected: 0 };

const APPROVALS: ApprovalRequest[] = [
  {
    id: 'appr-201',
    request_number: 'REQ-CR-2001',
    module: 'Buyer Credit Addition',
    request_type: 'Buyer Credit Addition',
    project: 'Plant Maintenance',
    applicant_name: 'Acme Steel Procurement',
    applicant_email: 'buyer@acme.test',
    value_impact: '100 RFQ Credits',
    maker_name: 'Govardhan',
    maker_role: 'Category Manager',
    assigned_approver: 'Srinu Sir',
    status: 'Pending',
    history: [],
    attachments: [],
    created_at: '2026-10-29T11:00:00Z',
    updated_at: '2026-10-29T11:00:00Z',
  },
];

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const paginationText = (from: number, to: number, total: number) =>
  formatString(strings.paginationShowing, { from, to, total });

describe('ApprovalsDashboard loading states', () => {
  beforeEach(() => {
    mockFetchSummary.mockReset();
    mockFetchApprovals.mockReset();
    jest.spyOn(authClient, 'getSessionUser').mockReturnValue({
      id: 'u-1',
      name: 'Srinu Sir',
      email: 'srinu@procucev.com',
      role: 'admin',
      orgId: 'org-1',
      orgName: 'Procucev',
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('shows spinners in the summary cards and the row count until the first load finishes', async () => {
    const summaryLoad = createDeferred<ApprovalSummaryResult>();
    const listLoad = createDeferred<ApprovalsListResult>();
    mockFetchSummary.mockReturnValueOnce(summaryLoad.promise);
    mockFetchApprovals.mockReturnValueOnce(listLoad.promise);

    render(<ApprovalsDashboard />);

    for (const id of CARD_IDS) {
      const card = screen.getByTestId(id);
      expect(within(card).getByTestId(LOADING_INDICATOR_TEST_IDS.value)).toBeInTheDocument();
      expect(card).not.toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
      expect(card).not.toHaveTextContent('0');
    }
    // Four cards plus the pagination count; no "Showing 0-0 of 0" and no empty-table message.
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(5);
    expect(screen.queryByText(paginationText(0, 0, 0))).not.toBeInTheDocument();
    expect(screen.getByText(strings.loading)).toBeInTheDocument();
    expect(screen.queryByText(strings.noApprovalsFound)).not.toBeInTheDocument();

    await act(async () => {
      summaryLoad.resolve({ summary: SUMMARY });
    });

    expect(within(screen.getByTestId('card-total-requests')).getByText('47')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-pending-approvals')).getByText('13')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-approved')).getByText('29')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-rejected')).getByText('5')).toBeInTheDocument();
    // The list is still on its first load, so only its count keeps a spinner.
    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(1);

    await act(async () => {
      listLoad.resolve({ data: APPROVALS, total: 1 });
    });

    expect(screen.getByText('REQ-CR-2001')).toBeInTheDocument();
    expect(screen.getByText(paginationText(1, 1, 1))).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows real zero counts and the empty-table message once loaded with no requests', async () => {
    mockFetchSummary.mockResolvedValueOnce({ summary: ZERO_SUMMARY });
    mockFetchApprovals.mockResolvedValueOnce({ data: [], total: 0 });

    render(<ApprovalsDashboard />);

    expect(await screen.findByText(strings.noApprovalsFound)).toBeInTheDocument();
    for (const id of CARD_IDS) {
      expect(within(screen.getByTestId(id)).getByText('0')).toBeInTheDocument();
    }
    expect(screen.getByText(paginationText(0, 0, 0))).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows a dash rather than a spinner once the summary request has failed', async () => {
    mockFetchSummary.mockRejectedValueOnce(new Error('Network drop'));
    mockFetchApprovals.mockResolvedValueOnce({ data: APPROVALS, total: 1 });

    render(<ApprovalsDashboard />);

    expect(
      await screen.findByText(
        formatString(UI_STRINGS.dataLoad.networkFailed, { resource: UI_STRINGS.dataLoad.resources.approvalSummary })
      )
    ).toBeInTheDocument();
    for (const id of CARD_IDS) {
      expect(screen.getByTestId(id)).toHaveTextContent(UI_STRINGS.dataLoad.emptyCell);
    }
    expect(await screen.findByText('REQ-CR-2001')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the counts on screen while the refresh button reloads the summary and the list', async () => {
    mockFetchSummary.mockResolvedValueOnce({ summary: SUMMARY });
    mockFetchApprovals.mockResolvedValueOnce({ data: APPROVALS, total: 1 });
    render(<ApprovalsDashboard />);
    expect(await screen.findByText('REQ-CR-2001')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-total-requests')).getByText('47')).toBeInTheDocument();

    const summaryRefresh = createDeferred<ApprovalSummaryResult>();
    const listRefresh = createDeferred<ApprovalsListResult>();
    mockFetchSummary.mockReturnValueOnce(summaryRefresh.promise);
    mockFetchApprovals.mockReturnValueOnce(listRefresh.promise);
    fireEvent.click(screen.getByTestId('toolbar-refresh-btn'));

    expect(mockFetchSummary).toHaveBeenCalledTimes(2);
    expect(within(screen.getByTestId('card-total-requests')).getByText('47')).toBeInTheDocument();
    expect(screen.getByText(paginationText(1, 1, 1))).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    await act(async () => {
      summaryRefresh.resolve({ summary: { ...SUMMARY, total: 48, pending: 14 } });
      listRefresh.resolve({ data: APPROVALS, total: 1 });
    });

    expect(within(screen.getByTestId('card-total-requests')).getByText('48')).toBeInTheDocument();
    expect(within(screen.getByTestId('card-pending-approvals')).getByText('14')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });
});
