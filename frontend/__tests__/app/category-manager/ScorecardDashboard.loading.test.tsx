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
  addScorecardRosterMember: jest.fn(),
  removeScorecardRosterMember: jest.fn(),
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
const REFRESH_LABEL = 'Refresh scorecard';
const LOAD_ERROR = formatString(UI_STRINGS.dataLoad.failedWithStatus, {
  resource: UI_STRINGS.dataLoad.resources.scorecard,
  status: 500,
});

const ROW: TeamScorecardRow = {
  rank: 1,
  id: 'exec-11',
  name: 'Govardhan',
  role: 'CRM Executive',
  email: 'govardhan@example.test',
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
      tasksCompleted: 3,
      tasksAssigned: 4,
      taskCompletionRate: 75,
      ticketsCompleted: 2,
      ticketsAssigned: 2,
      ticketResolutionRate: 100,
      registrations: 1,
      registrationsTarget: 2,
      registrationRate: 50,
      siteVisits: 1,
      siteVisitsPlanned: 1,
      siteVisitRate: 100,
    },
    revenue: {
      duesCollected: 50000,
      totalDues: 100000,
      pendingDues: 50000,
      collectionPercentage: 50,
      loansDisbursed: 1,
      loansTarget: 1,
      loanDisbursementRate: 100,
      loanRealized: 75000,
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
  },
  teamScores: [ROW],
};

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

  it('shows the loading panel and 4 KPI spinners, not zeros or empty states, until loaded', async () => {
    const firstLoad = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(firstLoad.promise);

    render(<ScorecardDashboard />);

    expect(loadingPanel()).toHaveTextContent(UI_STRINGS.loadingStates.messages.scorecard);
    expect(valueSpinners()).toHaveLength(4);
    expect(screen.queryByText(strings.noDataFound)).not.toBeInTheDocument();
    expect(screen.queryByText(UI_STRINGS.dataLoad.emptyCell)).not.toBeInTheDocument();
    expect(syncingBadge()).not.toBeInTheDocument();

    await act(async () => {
      firstLoad.resolve({ data: SCORECARD });
    });

    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
    expect(screen.getAllByText('3 / 4').length).toBeGreaterThanOrEqual(1);
    expect(screen.getByText(ROW.name)).toBeInTheDocument();
  });

  it('shows empty table once loaded with no team rows', async () => {
    mockFetchScorecard.mockResolvedValueOnce({ data: { ...SCORECARD, teamScores: [] } });
    render(<ScorecardDashboard />);
    expect(await screen.findByText(strings.noDataFound)).toBeInTheDocument();
    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
  });

  it('shows error alert when first load fails', async () => {
    mockFetchScorecard.mockResolvedValueOnce({ data: null, error: LOAD_ERROR });
    render(<ScorecardDashboard />);
    expect(await screen.findByRole('alert')).toHaveTextContent(LOAD_ERROR);
    expect(loadingPanel()).not.toBeInTheDocument();
    expect(valueSpinners()).toHaveLength(0);
  });

  it('keeps rows visible behind SyncingIndicator during refresh and period change', async () => {
    await renderLoaded();

    const refresh = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByLabelText(REFRESH_LABEL));
    expect(syncingBadge()).toBeInTheDocument();
    expect(screen.getByText(ROW.name)).toBeInTheDocument();

    await act(async () => {
      refresh.resolve({ data: SCORECARD });
    });
    expect(syncingBadge()).not.toBeInTheDocument();

    const periodLoad = createDeferred<ScorecardResult>();
    mockFetchScorecard.mockReturnValueOnce(periodLoad.promise);
    fireEvent.change(screen.getByTestId('scorecard-period-select'), { target: { value: 'today' } });
    expect(mockFetchScorecard).toHaveBeenLastCalledWith(expect.objectContaining({ period: 'today' }));
    expect(syncingBadge()).toBeInTheDocument();

    await act(async () => {
      periodLoad.resolve({
        data: { ...SCORECARD, period: 'today', dateRange: { ...SCORECARD.dateRange, label: '15 Oct 2026' } },
      });
    });
    expect(screen.getByText(/15 Oct 2026/)).toBeInTheDocument();
    expect(syncingBadge()).not.toBeInTheDocument();
  });
});
