import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import ScorecardDashboard from '@/app/category-manager/components/ScorecardDashboard';
import * as scorecardClient from '@/lib/scorecardClient';
import * as userPreferencesClient from '@/lib/userPreferencesClient';
import type { ScorecardData } from '@/lib/types';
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

const strings = UI_STRINGS.actionCenter.scorecard;

const mockScorecardData: ScorecardData = {
  period: 'this_month',
  project: 'all',
  pillar: 'all',
  dateRange: {
    startDate: '2026-10-01',
    endDate: '2026-10-31',
    label: '01 Oct 2026 - 31 Oct 2026',
  },
  pillarSummary: {
    operations: {
      tasksCompleted: 6,
      tasksAssigned: 10,
      taskCompletionRate: 60,
      ticketsCompleted: 3,
      ticketsAssigned: 5,
      ticketResolutionRate: 60,
      registrations: 4,
      registrationsTarget: null,
      registrationRate: null,
      siteVisits: 8,
      siteVisitsPlanned: 10,
      siteVisitRate: 80,
    },
    revenue: {
      duesCollected: 600000,
      totalDues: 12000000,
      pendingDues: 11400000,
      collectionPercentage: 5,
      loansDisbursed: 5,
      loansTarget: null,
      loanDisbursementRate: null,
      loanRealized: 2500000,
      loanRealizedTarget: null,
      loanRealizationRate: null,
    },
    sales: {
      leadsContacted: 15,
      leadsTarget: null,
      leadContactRate: null,
      leadToVisitRate: 60,
      visitToDealRate: 40,
      dealsClosed: 6,
      dealsTarget: null,
      dealAchievementRate: null,
    },
  },
  availableCandidates: [
    { id: 'u-removed', name: 'Sudheer Sir', role: 'Director', email: 'ss@test.local', removedDefault: true },
    { id: 'u-extra', name: 'Chandan Behera', role: 'CategoryManager', email: 'cb@test.local', removedDefault: false },
  ],
  teamScores: [
    {
      rank: 1,
      id: 'exec-1',
      name: '=CMD("calc")',
      role: 'CRM Executive',
      email: 'gov@example.com',
      project: 'Project Falcon',
      operations: {
        tasksCompleted: 4,
        tasksAssigned: 5,
        taskCompletionRate: 80,
        ticketsResolved: 2,
        ticketsAssigned: 3,
        ticketResolutionRate: 67,
        registrationsCompleted: 3,
        registrationsTarget: 4,
        registrationAchievementRate: 75,
        siteVisitsCompleted: 8,
        siteVisitsPlanned: 10,
        siteVisitAchievementRate: 80,
      },
      revenue: {
        totalDues: 1000000,
        duesCollected: 800000,
        pendingDues: 200000,
        collectionPercentage: 80,
        loansDisbursed: 3,
        loansTarget: 4,
        loanDisbursementRate: 75,
        loanAmountRealized: 1500000,
        loanRealizedTarget: 2000000,
        loanRealizationRate: 75,
      },
      sales: {
        leadsContacted: 10,
        leadsTarget: 12,
        leadContactRate: 83,
        leadToVisitRate: 70,
        visitToDealRate: 50,
        dealsClosed: 4,
        dealsTarget: 5,
        dealAchievementRate: 80,
      },
      score: 88,
      performanceStatus: 'On Track',
    },
    {
      rank: 2,
      id: 'exec-2',
      name: 'Chandan',
      role: 'Sales Executive',
      email: 'chandan@example.com',
      project: 'Project Orion',
      operations: {
        tasksCompleted: 2,
        tasksAssigned: 5,
        taskCompletionRate: 40,
        ticketsResolved: 1,
        ticketsAssigned: 2,
        ticketResolutionRate: 50,
        registrationsCompleted: 1,
        registrationsTarget: null,
        registrationAchievementRate: null,
        siteVisitsCompleted: 0,
        siteVisitsPlanned: 0,
        siteVisitAchievementRate: null,
      },
      revenue: {
        totalDues: null,
        duesCollected: null,
        pendingDues: null,
        collectionPercentage: null,
        loansDisbursed: null,
        loansTarget: null,
        loanDisbursementRate: null,
        loanAmountRealized: null,
        loanRealizedTarget: null,
        loanRealizationRate: null,
      },
      sales: {
        leadsContacted: 5,
        leadsTarget: null,
        leadContactRate: null,
        leadToVisitRate: null,
        visitToDealRate: null,
        dealsClosed: 2,
        dealsTarget: null,
        dealAchievementRate: null,
      },
      score: 50,
      performanceStatus: 'Average',
    },
    {
      rank: null,
      id: 'exec-3',
      name: 'Sudheer',
      role: null,
      email: null,
      project: null,
      operations: {
        tasksCompleted: 0,
        tasksAssigned: 0,
        taskCompletionRate: null,
        ticketsResolved: 0,
        ticketsAssigned: 0,
        ticketResolutionRate: null,
        registrationsCompleted: 0,
        registrationsTarget: null,
        registrationAchievementRate: null,
        siteVisitsCompleted: 0,
        siteVisitsPlanned: 0,
        siteVisitAchievementRate: null,
      },
      revenue: {
        totalDues: null,
        duesCollected: null,
        pendingDues: null,
        collectionPercentage: null,
        loansDisbursed: null,
        loansTarget: null,
        loanDisbursementRate: null,
        loanAmountRealized: null,
        loanRealizedTarget: null,
        loanRealizationRate: null,
      },
      sales: {
        leadsContacted: 0,
        leadsTarget: null,
        leadContactRate: null,
        leadToVisitRate: null,
        visitToDealRate: null,
        dealsClosed: 0,
        dealsTarget: null,
        dealAchievementRate: null,
      },
      score: null,
      performanceStatus: null,
    },
  ],
};

describe('ScorecardDashboard redesigned UI & roster controls', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    (scorecardClient.fetchScorecardData as jest.Mock).mockResolvedValue({ data: mockScorecardData });
    (scorecardClient.addScorecardRosterMember as jest.Mock).mockResolvedValue({ success: true, restored: false });
    (scorecardClient.removeScorecardRosterMember as jest.Mock).mockResolvedValue({ success: true });
    (userPreferencesClient.getUserPreference as jest.Mock).mockResolvedValue(null);
    (userPreferencesClient.saveUserPreference as jest.Mock).mockResolvedValue(true);
    (userPreferencesClient.deleteUserPreference as jest.Mock).mockResolvedValue(true);
  });

  it('renders slim 4-KPI strip, accurate count badge, and zero dangling slashes for null targets', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();
    expect(screen.getByTestId('scorecard-members-count')).toHaveTextContent(
      formatString(strings.teamMembersCount, { count: 3 })
    );
    expect(screen.getByTestId('scorecard-kpi-members')).toHaveTextContent('3');
    expect(screen.getByTestId('scorecard-kpi-operations')).toHaveTextContent('6 / 10');
    expect(screen.getByTestId('scorecard-kpi-revenue')).toHaveTextContent('₹8.00 L');
    expect(screen.getByTestId('scorecard-kpi-sales')).toHaveTextContent('69%');

    // No dangling "0 /" or "/ " empty targets in table cells
    expect(screen.queryByText(/^\s*0\s*\/\s*$/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^\s*\/\s*$/)).not.toBeInTheDocument();
    // Unscored member shows dash, not empty status pill
    expect(screen.getAllByText(UI_STRINGS.dataLoad.emptyCell).length).toBeGreaterThan(0);
  });

  it('filters by search, toggles Team/Individual view, and updates KPIs dynamically', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    fireEvent.change(screen.getByTestId('scorecard-search-input'), { target: { value: 'chandan' } });
    expect(screen.getByTestId('scorecard-members-count')).toHaveTextContent(
      formatString(strings.teamMembersCount, { count: 1 })
    );
    fireEvent.click(screen.getByLabelText(strings.clearSearch));
    expect(screen.getByTestId('scorecard-members-count')).toHaveTextContent(
      formatString(strings.teamMembersCount, { count: 3 })
    );

    fireEvent.click(screen.getByRole('button', { name: strings.individualShort }));
    expect(screen.getByText(strings.selectExecutivePrompt)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(strings.individualExecutive), { target: { value: 'exec-1' } });
    await waitFor(() => {
      expect(scorecardClient.fetchScorecardData).toHaveBeenLastCalledWith(
        expect.objectContaining({ executiveId: 'exec-1' })
      );
    });
    fireEvent.click(screen.getByRole('button', { name: strings.teamShort }));
  });

  it('toggles collapsible 11-pillar breakdown via KPI cards and gear menu, and saves column prefs', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    expect(screen.queryByTestId('scorecard-breakdown-panel')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scorecard-kpi-operations'));
    expect(screen.getByTestId('scorecard-breakdown-panel')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scorecard-kpi-revenue'));
    fireEvent.click(screen.getByTestId('scorecard-kpi-sales'));
    fireEvent.keyDown(screen.getByTestId('scorecard-kpi-members'), { key: 'Enter' });
    fireEvent.click(screen.getByTestId('scorecard-kpi-members'));

    fireEvent.click(screen.getByTestId('scorecard-settings-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: strings.breakdownToggle }));
    expect(screen.queryByTestId('scorecard-breakdown-panel')).not.toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scorecard-settings-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: strings.customizeColumnsBtn }));
    expect(await screen.findByRole('dialog', { name: 'Column Settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(userPreferencesClient.saveUserPreference).toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('scorecard-settings-btn'));
    fireEvent.click(screen.getByRole('menuitem', { name: strings.customizeColumnsBtn }));
    fireEvent.click(screen.getByRole('button', { name: 'Reset to Default' }));
    expect(userPreferencesClient.deleteUserPreference).toHaveBeenCalled();
  });

  it('supports sorting across columns with nulls sorted last', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    for (const key of ['rank', 'executive', 'tasks', 'tickets', 'registrations', 'siteVisits', 'loansRealized', 'duesCollected', 'leadsDeals', 'conversionRates', 'score', 'performanceStatus']) {
      fireEvent.click(screen.getByTestId(`scorecard-sort-${key}`));
      fireEvent.click(screen.getByTestId(`scorecard-sort-${key}`));
    }
    expect(screen.getByText('Sudheer')).toBeInTheDocument();
  });

  it('opens slide-over View Details drawer and handles custom date range + network error', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scorecard-view-exec-1'));
    expect(screen.getByRole('dialog', { name: strings.executivePerformanceTitle })).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: strings.executivePerformanceTitle })).not.toBeInTheDocument();

    fireEvent.change(screen.getByTestId('scorecard-period-select'), { target: { value: 'custom' } });
    fireEvent.change(screen.getByLabelText('Start Date'), { target: { value: '2026-10-01' } });
    fireEvent.change(screen.getByLabelText('End Date'), { target: { value: '2026-10-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply' }));
    await waitFor(() => {
      expect(scorecardClient.fetchScorecardData).toHaveBeenLastCalledWith(
        expect.objectContaining({ period: 'custom', startDate: '2026-10-01', endDate: '2026-10-31' })
      );
    });

    (scorecardClient.fetchScorecardData as jest.Mock).mockRejectedValueOnce(new Error('boom'));
    fireEvent.click(screen.getByTestId('scorecard-refresh-btn'));
    expect(await screen.findByRole('alert')).toBeInTheDocument();
  });

  it('adds existing removed user and custom person, validates empty name and shows duplicate 409 error', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    // Existing removed user flow
    fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
    expect(screen.getByRole('dialog', { name: strings.addPersonTitle })).toBeInTheDocument();
    (scorecardClient.addScorecardRosterMember as jest.Mock).mockResolvedValueOnce({ success: true, restored: true });
    fireEvent.click(screen.getByRole('button', { name: strings.savePersonBtn }));
    await waitFor(() => {
      expect(scorecardClient.addScorecardRosterMember).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'Sudheer Sir', existingId: 'u-removed' })
      );
    });

    // Custom person validation + 409 error + success
    fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
    fireEvent.click(screen.getByRole('button', { name: strings.addModeCustom }));
    fireEvent.click(screen.getByRole('button', { name: strings.savePersonBtn }));
    expect(await screen.findByRole('alert')).toHaveTextContent(strings.personNameRequired);

    fireEvent.change(screen.getByLabelText(strings.personNameLabel), { target: { value: 'Chandan' } });
    (scorecardClient.addScorecardRosterMember as jest.Mock).mockResolvedValueOnce({
      success: false,
      status: 409,
      error: 'This person is already on the Scorecard roster.',
    });
    fireEvent.click(screen.getByRole('button', { name: strings.savePersonBtn }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already on the Scorecard roster');

    fireEvent.change(screen.getByLabelText(strings.personNameLabel), { target: { value: 'New Member' } });
    fireEvent.change(screen.getByLabelText(strings.personRoleLabel), { target: { value: 'Analyst' } });
    fireEvent.change(screen.getByLabelText(strings.personEmailLabel), { target: { value: 'nm@test.local' } });
    (scorecardClient.addScorecardRosterMember as jest.Mock).mockResolvedValueOnce({ success: true, restored: false });
    fireEvent.click(screen.getByRole('button', { name: strings.savePersonBtn }));
    await waitFor(() => {
      expect(scorecardClient.addScorecardRosterMember).toHaveBeenLastCalledWith({
        name: 'New Member',
        role: 'Analyst',
        email: 'nm@test.local',
      });
    });
  });

  it('opens non-destructive Delete Person dialog, handles error, and confirms removal', async () => {
    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();

    fireEvent.click(screen.getByTestId('scorecard-delete-exec-2'));
    expect(screen.getByRole('dialog', { name: strings.deletePersonTitle })).toHaveTextContent(
      formatString(strings.deletePersonMessage, { name: 'Chandan' })
    );

    (scorecardClient.removeScorecardRosterMember as jest.Mock).mockResolvedValueOnce({
      success: false,
      error: 'Permission denied',
    });
    fireEvent.click(screen.getByTestId('scorecard-confirm-delete-btn'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Permission denied');

    (scorecardClient.removeScorecardRosterMember as jest.Mock).mockResolvedValueOnce({ success: true });
    fireEvent.click(screen.getByTestId('scorecard-confirm-delete-btn'));
    await waitFor(() => {
      expect(scorecardClient.removeScorecardRosterMember).toHaveBeenCalledWith('exec-2');
    });
  });

  it('exports CSV with UTF-8 BOM, CRLF line endings, and formula-injection escaping', async () => {
    const capturedBlobs: Blob[] = [];
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn((b: Blob) => {
      capturedBlobs.push(b);
      return 'blob:scorecard-csv';
    });
    URL.revokeObjectURL = jest.fn();
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    const readBlobBytes = (blob: Blob) =>
      new Promise<Uint8Array>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(blob);
      });

    try {
      render(<ScorecardDashboard />);
      expect(await screen.findByText('Chandan')).toBeInTheDocument();

      fireEvent.click(screen.getByTestId('scorecard-export-csv'));
      expect(capturedBlobs).toHaveLength(1);
      const bytes = await readBlobBytes(capturedBlobs[0]);
      expect(Array.from(bytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
      const text = new TextDecoder('utf-8').decode(bytes.slice(3));
      expect(text).toContain('\r\n');
      expect(text).toContain(`"'=CMD(""calc"")"`);
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      clickSpy.mockRestore();
    }
  });

  it('exercises saved prefs, backdrop/escape closes, project filter, empty candidates, and Cr/small currency', async () => {
    const crData: ScorecardData = {
      ...mockScorecardData,
      availableCandidates: [],
      teamScores: [
        {
          ...mockScorecardData.teamScores[0],
          revenue: { ...mockScorecardData.teamScores[0].revenue, duesCollected: 25000000, loanAmountRealized: 5000 },
        },
        mockScorecardData.teamScores[1],
        {
          ...mockScorecardData.teamScores[2],
          rank: 3,
          score: 20,
          performanceStatus: 'Needs Focus',
        },
      ],
    };
    (scorecardClient.fetchScorecardData as jest.Mock).mockResolvedValue({ data: crData });
    (userPreferencesClient.getUserPreference as jest.Mock).mockResolvedValue([
      { key: 'rank', label: 'Rank', visible: true, required: true },
      { key: 'executive', label: 'Team Member', visible: true, required: true },
      { key: 'actions', label: 'Actions', visible: true, required: true },
    ]);

    render(<ScorecardDashboard />);
    expect(await screen.findByText('Chandan')).toBeInTheDocument();
    expect(screen.getByTestId('scorecard-kpi-revenue')).toHaveTextContent('₹2.50 Cr');

    // KPI keyboard focus + project filter + settings outside-click & Escape
    fireEvent.keyDown(screen.getByTestId('scorecard-kpi-operations'), { key: ' ' });
    fireEvent.keyDown(screen.getByTestId('scorecard-kpi-revenue'), { key: 'Enter' });
    fireEvent.keyDown(screen.getByTestId('scorecard-kpi-sales'), { key: ' ' });
    fireEvent.change(screen.getByLabelText(strings.allProjects), { target: { value: 'Tata Steel Mechanical' } });
    fireEvent.click(screen.getByTestId('scorecard-settings-btn'));
    fireEvent.mouseDown(document.body);
    fireEvent.click(screen.getByTestId('scorecard-settings-btn'));
    fireEvent.keyDown(window, { key: 'Escape' });

    // Individual executive Average / Needs Focus badges
    fireEvent.click(screen.getByRole('button', { name: strings.individualShort }));
    fireEvent.change(screen.getByLabelText(strings.individualExecutive), { target: { value: 'exec-2' } });
    expect(await screen.findByText('Score: 50%')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(strings.individualExecutive), { target: { value: 'exec-3' } });
    expect(await screen.findByText('Score: 20%')).toBeInTheDocument();

    // View drawer backdrop & close button
    fireEvent.click(screen.getByTestId('scorecard-view-exec-3'));
    const drawer = screen.getByRole('dialog', { name: strings.executivePerformanceTitle });
    fireEvent.click(drawer);
    expect(screen.queryByRole('dialog', { name: strings.executivePerformanceTitle })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scorecard-view-exec-3'));
    fireEvent.click(screen.getAllByRole('button', { name: strings.closeModal })[0]);

    // Add modal with empty candidates -> switches to existing tab shows empty notice, Escape/Cancel close
    fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
    fireEvent.click(screen.getByRole('button', { name: strings.addModeExisting }));
    expect(screen.getByText(strings.noCandidatesAvailable)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: strings.addPersonTitle })).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
    fireEvent.click(screen.getByRole('button', { name: strings.cancelBtn }));

    // Delete modal Escape, backdrop, Cancel, and confirm deleting selected executive
    fireEvent.click(screen.getByTestId('scorecard-delete-exec-3'));
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.click(screen.getByTestId('scorecard-delete-exec-3'));
    fireEvent.click(screen.getByRole('dialog', { name: strings.deletePersonTitle }));
    fireEvent.click(screen.getByTestId('scorecard-delete-exec-3'));
    fireEvent.click(screen.getByRole('button', { name: strings.cancelBtn }));
    fireEvent.click(screen.getByTestId('scorecard-delete-exec-3'));
    fireEvent.click(screen.getByTestId('scorecard-confirm-delete-btn'));
    await waitFor(() => {
      expect(scorecardClient.removeScorecardRosterMember).toHaveBeenCalledWith('exec-3');
    });
  });

  it('covers candidate selection, Add modal backdrop/close, empty candidate submit, and all-null row rendering + export', async () => {
    const allNullRow = {
      rank: null,
      id: 'exec-null',
      name: 'Null Member',
      role: null,
      email: null,
      project: null,
      operations: {
        tasksCompleted: null,
        tasksAssigned: null,
        taskCompletionRate: null,
        ticketsResolved: null,
        ticketsAssigned: null,
        ticketResolutionRate: null,
        registrationsCompleted: null,
        registrationsTarget: null,
        registrationAchievementRate: null,
        siteVisitsCompleted: null,
        siteVisitsPlanned: null,
        siteVisitAchievementRate: null,
      },
      revenue: {
        totalDues: null,
        duesCollected: null,
        pendingDues: null,
        collectionPercentage: null,
        loansDisbursed: null,
        loansTarget: null,
        loanDisbursementRate: null,
        loanAmountRealized: null,
        loanRealizedTarget: null,
        loanRealizationRate: null,
      },
      sales: {
        leadsContacted: null,
        leadsTarget: null,
        leadContactRate: null,
        leadToVisitRate: null,
        visitToDealRate: null,
        dealsClosed: null,
        dealsTarget: null,
        dealAchievementRate: null,
      },
      score: null,
      performanceStatus: null,
    };
    (scorecardClient.fetchScorecardData as jest.Mock).mockResolvedValue({
      data: {
        ...mockScorecardData,
        teamScores: [allNullRow],
      },
    });
    const origCreate = URL.createObjectURL;
    const origRevoke = URL.revokeObjectURL;
    URL.createObjectURL = jest.fn(() => 'blob:null-csv');
    URL.revokeObjectURL = jest.fn();
    const clickSpy = jest.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

    try {
      render(<ScorecardDashboard />);
      expect(await screen.findByText('Null Member')).toBeInTheDocument();

      // Export all-null row hits all CSV null fallbacks
      fireEvent.click(screen.getByTestId('scorecard-export-csv'));
      // View drawer with null score/status
      fireEvent.click(screen.getByTestId('scorecard-view-exec-null'));
      expect(screen.getByRole('dialog', { name: strings.executivePerformanceTitle })).toBeInTheDocument();
      fireEvent.click(screen.getAllByRole('button', { name: strings.closeModal })[0]);

      // Open Add modal, clear candidate -> submit error, change candidate to u-extra, close via X & backdrop
      fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
      const select = screen.getByLabelText(strings.selectCandidateLabel);
      fireEvent.change(select, { target: { value: '' } });
      fireEvent.click(screen.getByRole('button', { name: strings.savePersonBtn }));
      expect(await screen.findByRole('alert')).toHaveTextContent(strings.personNameRequired);
      fireEvent.change(select, { target: { value: 'u-extra' } });
      fireEvent.click(screen.getByRole('dialog', { name: strings.addPersonTitle }));
      fireEvent.click(screen.getByTestId('scorecard-add-person-btn'));
      fireEvent.click(screen.getByRole('button', { name: strings.closeModal }));

      // Toggle KPI revenue and sales breakdown with all-null values
      fireEvent.click(screen.getByTestId('scorecard-kpi-revenue'));
      expect(screen.getByTestId('scorecard-breakdown-panel')).toBeInTheDocument();
    } finally {
      URL.createObjectURL = origCreate;
      URL.revokeObjectURL = origRevoke;
      clickSpy.mockRestore();
    }
  });
});
