import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import ScorecardDashboard from '@/app/category-manager/components/ScorecardDashboard';
import * as scorecardClient from '@/lib/scorecardClient';
import type { ScorecardResult } from '@/lib/scorecardClient';
import type { ScorecardData, TeamScorecardRow } from '@/lib/types';
import { LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import { UI_STRINGS, formatString } from '@/lib/uiStrings';

jest.mock('@/lib/scorecardClient', () => ({
  fetchScorecardData: jest.fn(),
}));

jest.mock('@/lib/userPreferencesClient', () => ({
  getUserPreference: jest.fn().mockResolvedValue(null),
  saveUserPreference: jest.fn().mockResolvedValue(true),
  deleteUserPreference: jest.fn().mockResolvedValue(true),
}));

const mockFetchScorecard = scorecardClient.fetchScorecardData as jest.MockedFunction<
  typeof scorecardClient.fetchScorecardData
>;

const strings = UI_STRINGS.actionCenter.scorecard;
// The component hard-codes the refresh button name and the date-range button fallback label.
const REFRESH_LABEL = 'Refresh scorecard';
const DATE_RANGE_FALLBACK_LABEL = 'Select Date Range';
const LOAD_ERROR = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
  resource: UI_STRINGS.dataLoad.resources.scorecard,
  status: 500,
});
// The date-range button label and the "Showing Data" range each stand in with a spinner on the first load.
const DATE_RANGE_SPINNERS = 2;

const ROW: TeamScorecardRow = {
  rank: 1,
  id: 'exec-11',
  name: 'Ishaan Kapoor',
  role: 'CRM Executive',
  email: 'ishaan@example.test',
  project: 'Project Falcon',
  operations: {
    tasksCompleted: 3,
    tasksAssigned: 4,
    taskCompletionRate: 75,
    ticketsResolved: 2,
    ticketsAssigned: 2,
    ticketResolutionRate: 100,
    registrationsCompleted: 1,
    registrationsTarget: 2,
    registrationAchievementRate: 50,
    siteVisitsCompleted: 1,
    siteVisitsPlanned: 1,
    siteVisitAchievementRate: 100,
  },
  revenue: {
    totalDues: 100000,
    duesCollected: 50000,
    pendingDues: 50000,
    collectionPercentage: 50,
    loansDisbursed: 1,
    loansTarget: 1,
    loanDisbursementRate: 100,
    loanAmountRealized: 75000,
    loanRealizedTarget: 75000,
    loanRealizationRate: 100,
  },
  sales: {
    leadsContacted: 5,
    leadsTarget: 6,
    leadContactRate: 83,
    leadToVisitRate: 40,
    visitToDealRate: 50,
    dealsClosed: 1,
    dealsTarget: 2,
    dealAchievementRate: 50,
  },
  score: 77,
  performanceStatus: 'On Track',
};

const SCORECARD: ScorecardData = {
  period: 'this_month',
  project: 'all',
  pillar: 'all',
  dateRange: { startDate: '2026-10-01', endDate: '2026-10-31', label: '01 Oct 2026 - 31 Oct 2026' },
  pillarSummary: {
    operations: {
      tasksCompleted: 41,
      tasksAssigned: 52,
      taskCompletionRate: 79,
      ticketsCompleted: 17,
      ticketsAssigned: 23,
      ticketResolutionRate: 74,
      registrations: 9,
      registrationsTarget: 12,
      registrationRate: 75,
      siteVisits: 6,
      siteVisitsPlanned: 8,
      siteVisitRate: 75,
    },
    revenue: {
      duesCollected: 600000,
      totalDues: 900000,
      pendingDues: 300000,
      collectionPercentage: 67,
      loansDisbursed: 5,
      loansTarget: 7,
      loanDisbursementRate: 71,
      loanRealized: 2500000,
      loanRealizedTarget: 3000000,
      loanRealizationRate: 83,
    },
    sales: {
      leadsContacted: 31,
      leadsTarget: 40,
      leadContactRate: 78,
      leadToVisitRate: 61,
      visitToDealRate: 38,
      dealsClosed: 11,
      dealsTarget: 14,
      dealAchievementRate: 79,
    },
  },
  teamScores: [ROW],
};
const TASKS_FIGURE = '41 / 52';
const LEAD_VISIT_RATE = '61%';

function createDeferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

const valueSpinners = (): HTMLElement[] => screen.queryAllByTestId(LOADING_INDICATOR_TEST_IDS.value);
const loadingPanel = (): HTMLElement | null => screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.state);
const syncingBadge = (): HTMLElement | null => screen.queryByTestId(LOADING_INDICATOR_TEST_IDS.syncing);

async function renderLoaded(): Promise<void> {
  mockFetchScorecard.mockResolvedValueOnce({ data: SCORECARD });
  render(<ScorecardDashboard />);
  expect(await screen.findByText(ROW.name)).toBeInTheDocument();
}

describe('ScorecardDashboard loading states', () => {
  beforeEach(() => {
    mockFetchScorecard.mockReset();
  });

  it('shows the loading panel and spinners, not zero rates or an empty table, until the scorecard arrives', async () => {
    const firstLoad = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(firstLoad.promise);

    render(<ScorecardDashboard />);

    expect(loadingPanel()).toHaveTextContent(UI_STRINGS.loadingStates.messages.scorecard);
    expect(valueSpinners()).toHaveLength(DATE_RANGE_SPINNERS);
    expect(screen.queryByText(DATE_RANGE_FALLBACK_LABEL)).not.toBeInTheDocument();
    expect(screen.queryByText(strings.noDataFound)).not.toBeInTheDocument();
    expect(screen.queryByText('0%')).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.dataLoad.emptyCell)).not.toBeInTheDocument();
    expect(syncingBadge()).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve({ data: SCORECARD });
    });

    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getByText(TASKS_FIGURE)).toBeInTheDocument();
    expect(screen.getByText(LEAD_VISIT_RATE)).toBeInTheDocument();
    expect(screen.getByText(SCORECARD.dateRange.label)).toBeInTheDocument();
    expect(screen.getByText(ROW.name)).toBeInTheDocument();
  });

  it('shows the real empty table once a scorecard without team rows has loaded', async () => {
    mockFetchScorecard.mockResolvedValueOnce({ data: { ...SCORECARD, teamScores: [] } });

    render(<ScorecardDashboard />);

    expect(await screen.findByText(strings.noDataFound)).toBeInTheDocument();
    expect(screen.getByText(TASKS_FIGURE)).toBeInTheDocument();
    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
  });

  it('shows the error, not a spinner, once the first load has failed', async () => {
    mockFetchScorecard.mockResolvedValueOnce({ data: null, error: LOAD_ERROR });

    render(<ScorecardDashboard />);

    expect(await screen.findByText(LOAD_ERROR)).toBeInTheDocument();
    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(syncingBadge()).not.toBeInTheDocument();
    expect(screen.getByText(DATE_RANGE_FALLBACK_LABEL)).toBeInTheDocument();
    expect(screen.queryByText(TASKS_FIGURE)).not.toBeInTheDocument();
  });

  it('keeps the scorecard on screen with a syncing badge while the refresh button re-queries it', async () => {
    await renderLoaded();

    const refresh = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByLabelText(REFRESH_LABEL));

    expect(syncingBadge()).toBeInTheDocument();
    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getByText(TASKS_FIGURE)).toBeInTheDocument();
    expect(screen.getByText(ROW.name)).toBeInTheDocument();

    const updated: ScorecardData = {
      ...SCORECARD,
      pillarSummary: {
        ...SCORECARD.pillarSummary,
        operations: { ...SCORECARD.pillarSummary.operations, tasksCompleted: 42 },
      },
    };
    await act(async () => {
      refresh.resolve({ data: updated });
    });

    expect(syncingBadge()).not.toBeInTheDocument();
    expect(screen.getByText('42 / 52')).toBeInTheDocument();
  });

  it('keeps the current figures while a different period loads', async () => {
    await renderLoaded();

    const periodLoad = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(periodLoad.promise);
    fireEvent.click(screen.getByRole('button', { name: strings.today }));

    expect(mockFetchScorecard).toHaveBeenLastCalledWith(expect.objectContaining({ period: 'today' }));
    expect(syncingBadge()).toBeInTheDocument();
    expect(screen.getByText(LEAD_VISIT_RATE)).toBeInTheDocument();
    expect(loadingPanel()).not.toBeInTheDocument();

    await act(async () => {
      periodLoad.resolve({
        data: { ...SCORECARD, period: 'today', dateRange: { ...SCORECARD.dateRange, label: '15 Oct 2026' } },
      });
    });

    expect(screen.getByText('15 Oct 2026')).toBeInTheDocument();
    expect(syncingBadge()).not.toBeInTheDocument();
  });
});
