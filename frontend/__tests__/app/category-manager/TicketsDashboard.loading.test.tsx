import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import TicketsDashboard from '@/app/category-manager/components/TicketsDashboard';
import * as ticketClient from '@/lib/ticketClient';
import type { TicketSummaryResult } from '@/lib/ticketClient';
import { fetchInternalAssignees } from '@/lib/internalTaskClient';
import type { Ticket, TicketSummary } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

jest.mock('@/lib/internalTaskClient', () => ({
  fetchInternalAssignees: jest.fn(),
}));

jest.mock('@/lib/ticketClient', () => {
  const actual = jest.requireActual('@/lib/ticketClient');
  return {
    ...actual,
    fetchTicketSummary: jest.fn(),
    fetchTickets: jest.fn(),
    fetchTicketById: jest.fn(),
    createTicket: jest.fn(),
    updateTicket: jest.fn(),
    escalateTicket: jest.fn(),
    addTicketComment: jest.fn(),
    deleteTicket: jest.fn(),
    getExportTicketsUrl: jest.fn().mockReturnValue('/api/tickets/export?test=1'),
  };
});

type TicketsListResult = Awaited<ReturnType<typeof ticketClient.fetchTickets>>;

const mockFetchSummary = ticketClient.fetchTicketSummary as jest.MockedFunction<typeof ticketClient.fetchTicketSummary>;
const mockFetchTickets = ticketClient.fetchTickets as jest.MockedFunction<typeof ticketClient.fetchTickets>;
const mockFetchAssignees = fetchInternalAssignees as jest.MockedFunction<typeof fetchInternalAssignees>;

const strings = UI_STRINGS.actionCenter.tickets;

// Distinct figures, so each KPI card can be found by its value.
const SUMMARY: TicketSummary = {
  total: 41,
  pending: 17,
  inProgress: 8,
  escalated: 9,
  completed: 15,
  criticalCount: 6,
};
const SUMMARY_FIGURES = ['41', '17', '9', '15', '6'];

const ZERO_SUMMARY: TicketSummary = {
  total: 0,
  pending: 0,
  inProgress: 0,
  escalated: 0,
  completed: 0,
  criticalCount: 0,
};

const TICKETS: Ticket[] = [
  {
    id: 't-501',
    ticket_number: 'TCK-5001',
    subject: 'Defective flange dimensional variance',
    category: 'Quality Issue',
    priority: 'High',
    status: 'Pending',
    assigned_to_name: 'Naveen Kumar',
    customer_name: 'Tata Steel Solutions',
    project: 'Project Falcon',
    created_at: '2026-10-29T10:00:00Z',
    updated_at: '2026-10-29T10:00:00Z',
  },
];

const listResult = (data: Ticket[], error?: string): TicketsListResult => ({
  data,
  total: data.length,
  limit: 20,
  offset: 0,
  ...(error ? { error } : {}),
});

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('TicketsDashboard loading states', () => {
  beforeEach(() => {
    mockFetchSummary.mockReset();
    mockFetchTickets.mockReset();
    mockFetchAssignees.mockReset();
    mockFetchAssignees.mockResolvedValue({ assignees: [] });
  });

  it('shows a spinner in each KPI card, and the table loading row, until the first load finishes', async () => {
    const summaryLoad = createDeferred<TicketSummaryResult>();
    const listLoad = createDeferred<TicketsListResult>();
    mockFetchSummary.mockReturnValueOnce(summaryLoad.promise);
    mockFetchTickets.mockReturnValueOnce(listLoad.promise);

    render(<TicketsDashboard />);

    expect(screen.getAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(5);
    expect(screen.queryByText(UI_STRINGS.dataLoad.emptyCell)).not.toBeInTheDocument();
    expect(screen.queryByText('0')).not.toBeInTheDocument();
    expect(screen.queryByText(strings.noTicketsFound)).not.toBeInTheDocument();

    await act(async () => {
      summaryLoad.resolve({ summary: SUMMARY });
    });

    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
    SUMMARY_FIGURES.forEach((figure) => expect(screen.getByText(figure)).toBeInTheDocument());
    // The list is still loading, so the table has not fallen back to its empty state.
    expect(screen.queryByText(strings.noTicketsFound)).not.toBeInTheDocument();

    await act(async () => {
      listLoad.resolve(listResult(TICKETS));
    });

    expect(screen.getByText('TCK-5001')).toBeInTheDocument();
  });

  it('shows real zero figures and the empty-table message once loaded with no tickets', async () => {
    mockFetchSummary.mockResolvedValueOnce({ summary: ZERO_SUMMARY });
    mockFetchTickets.mockResolvedValueOnce(listResult([]));

    render(<TicketsDashboard />);

    expect(await screen.findByText(strings.noTicketsFound)).toBeInTheDocument();
    expect(screen.getAllByText('0')).toHaveLength(5);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('shows dashes rather than spinners once the summary request has failed', async () => {
    const summaryError = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
      resource: UI_STRINGS.dataLoad.resources.ticketSummary,
      status: 503,
    });
    mockFetchSummary.mockResolvedValueOnce({ summary: null, error: summaryError });
    mockFetchTickets.mockResolvedValueOnce(listResult(TICKETS));

    render(<TicketsDashboard />);

    expect(await screen.findByText(summaryError)).toBeInTheDocument();
    expect(screen.getByText('TCK-5001')).toBeInTheDocument();
    expect(screen.getAllByText(UI_STRINGS.dataLoad.emptyCell).length).toBeGreaterThanOrEqual(5);
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });

  it('keeps the KPI figures on screen while a search re-query reloads the summary and the list', async () => {
    mockFetchSummary.mockResolvedValueOnce({ summary: SUMMARY });
    mockFetchTickets.mockResolvedValueOnce(listResult(TICKETS));
    render(<TicketsDashboard />);
    expect(await screen.findByText('TCK-5001')).toBeInTheDocument();

    const summaryRefresh = createDeferred<TicketSummaryResult>();
    const listRefresh = createDeferred<TicketsListResult>();
    mockFetchSummary.mockReturnValueOnce(summaryRefresh.promise);
    mockFetchTickets.mockReturnValueOnce(listRefresh.promise);
    fireEvent.change(screen.getByPlaceholderText(strings.searchPlaceholder), { target: { value: 'flange' } });

    expect(mockFetchSummary).toHaveBeenCalledTimes(2);
    expect(mockFetchTickets).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'flange' }));
    SUMMARY_FIGURES.forEach((figure) => expect(screen.getByText(figure)).toBeInTheDocument());
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);

    await act(async () => {
      summaryRefresh.resolve({ summary: { ...SUMMARY, total: 42 } });
      listRefresh.resolve(listResult(TICKETS));
    });

    expect(screen.getByText('42')).toBeInTheDocument();
    expect(screen.getByText('TCK-5001')).toBeInTheDocument();
    expect(screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value)).toHaveLength(0);
  });
});
