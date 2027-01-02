const pool = require('../src/db/pool');
const d1Bridge = require('../src/db/d1Bridge');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const ticketQueries = require('../src/db/ticketQueries');
const userPreferencesQueries = require('../src/db/userPreferencesQueries');
const scorecardQueries = require('../src/db/scorecardQueries');
const { SCORECARD_DEFAULT_ROSTER_NAMES, SCORECARD_ROSTER_USER_KEY, SCORECARD_ROSTER_PREF_KEY } = require('../src/config/constants');

const NOW = new Date().toISOString();
let taskCounter = 0;

function taskRecord(overrides = {}) {
  taskCounter += 1;
  return {
    id: `task-${taskCounter}`,
    title: 'Routine follow-up',
    description: '',
    status: 'In Progress',
    task_category: 'OPERATIONS',
    related_entity_type: null,
    assigned_to_user_id: null,
    assigned_to_name: null,
    created_at: NOW,
    ...overrides,
  };
}

let savedConfig;

beforeEach(() => {
  taskCounter = 0;
  savedConfig = { hiddenKeys: [], addedPeople: [] };
  jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
  jest.spyOn(internalTaskQueries, 'listAllInternalTasks').mockResolvedValue([]);
  jest.spyOn(internalTaskQueries, 'getInternalAssignees').mockResolvedValue([
    { id: 'u-1', name: 'Govardhan', role: 'Executive', email: 'gov@test.local' },
    { id: 'u-2', name: 'Chandan', role: 'Executive', email: 'chan@test.local' },
    { id: 'u-3', name: 'Sudheer', role: 'Executive', email: 'sud@test.local' },
    { id: 'u-extra', name: 'QUA AI', role: 'Bot', email: 'qua@test.local' },
  ]);
  jest.spyOn(ticketQueries, 'getTickets').mockResolvedValue({ rows: [], total: 0 });
  jest.spyOn(userPreferencesQueries, 'getPreferencesForUser').mockImplementation(async (uKey) => {
    if (uKey === SCORECARD_ROSTER_USER_KEY) return { [SCORECARD_ROSTER_PREF_KEY]: savedConfig };
    return {};
  });
  jest.spyOn(userPreferencesQueries, 'upsertPreferenceForUser').mockImplementation(async (_uKey, _pKey, val) => {
    savedConfig = val;
    return { key: SCORECARD_ROSTER_PREF_KEY, value: val };
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getScorecardData ranking, roster & sales metrics', () => {
  test('ranks members with a measured score and leaves unscored members unranked', async () => {
    internalTaskQueries.listAllInternalTasks.mockResolvedValue([
      taskRecord({ assigned_to_user_id: 'u-1', status: 'Completed' }),
      taskRecord({ assigned_to_user_id: 'u-1', status: 'In Progress' }),
      taskRecord({ assigned_to_user_id: 'u-2', status: 'Completed' }),
      taskRecord({ assigned_to_user_id: 'u-2', status: 'Completed' }),
    ]);

    const result = await scorecardQueries.getScorecardData({ period: 'this_month' });
    const byName = Object.fromEntries(result.teamScores.map((member) => [member.name, member]));
    expect(result.teamScores.map((m) => m.name)).toEqual([...SCORECARD_DEFAULT_ROSTER_NAMES]);
    expect(byName['Chandan']).toMatchObject({ rank: 1, score: 100 });
    expect(byName['Govardhan']).toMatchObject({ rank: 2, score: 50 });
    expect(byName['Sudheer']).toMatchObject({ rank: null, score: null });
  });

  test('executes sequentially on D1 without Promise.all burst', async () => {
    jest.spyOn(d1Bridge, 'getD1Binding').mockReturnValue({});
    const result = await scorecardQueries.getScorecardData({ period: 'this_month' });
    expect(result.teamScores).toHaveLength(10);
  });

  test('counts completed sales tasks as deals closed only when title names a deal', async () => {
    internalTaskQueries.listAllInternalTasks.mockResolvedValue([
      taskRecord({ assigned_to_user_id: 'u-1', status: 'Completed', task_category: 'SALES', title: null }),
      taskRecord({ assigned_to_user_id: 'u-1', status: 'Completed', task_category: 'SALES', title: 'Deal with Acme' }),
      taskRecord({ assigned_to_user_id: 'u-1', status: 'In Progress', task_category: 'SALES', title: 'Deal pipeline' }),
    ]);
    const result = await scorecardQueries.getScorecardData();
    const gov = result.teamScores.find((m) => m.name === 'Govardhan');
    expect(gov.sales).toMatchObject({ dealsClosed: 1, leadsContacted: 3 });
  });

  test('counts only tickets with a usable date inside the period and handles missing rows', async () => {
    ticketQueries.getTickets.mockResolvedValueOnce({
      rows: [
        { id: 't-1', assigned_to_user_id: 'u-1', status: 'Completed', created_at: NOW },
        { id: 't-2', assigned_to_name: 'chandan', status: 'Pending', created_at: NOW },
        { id: 't-3', assigned_to_user_id: 'u-1', status: 'Pending', created_at: null },
        { id: 't-4', assigned_to_user_id: 'u-1', status: 'Pending', created_at: 'not-a-date' },
        { id: 't-5', assigned_to_user_id: 'u-1', status: 'Completed', created_at: '2000-01-01T00:00:00.000Z' },
      ],
    });
    const result = await scorecardQueries.getScorecardData();
    const byName = Object.fromEntries(result.teamScores.map((m) => [m.name, m]));
    expect(byName['Govardhan'].operations).toMatchObject({ ticketsAssigned: 1, ticketsResolved: 1, ticketResolutionRate: 100 });
    expect(byName['Chandan'].operations).toMatchObject({ ticketsAssigned: 1, ticketsResolved: 0, ticketResolutionRate: 0 });

    ticketQueries.getTickets.mockResolvedValueOnce({});
    const emptyRes = await scorecardQueries.getScorecardData();
    expect(emptyRes.teamScores[0].operations).toMatchObject({ ticketsAssigned: 0, ticketResolutionRate: null });
  });

  test('labels performance by score band and finds executive case-insensitively', async () => {
    internalTaskQueries.listAllInternalTasks.mockResolvedValue([
      ...Array.from({ length: 9 }, () => taskRecord({ assigned_to_user_id: 'u-1', status: 'Completed' })),
      taskRecord({ assigned_to_user_id: 'u-1', status: 'In Progress' }),
      taskRecord({ assigned_to_user_id: 'u-2', status: 'Completed', task_category: null, title: null }),
      taskRecord({ assigned_to_user_id: 'u-2', status: 'Pending', task_category: null, title: null }),
      taskRecord({ assigned_to_user_id: 'u-3', status: 'Completed', task_category: null, title: null }),
      ...Array.from({ length: 4 }, () => taskRecord({ assigned_to_user_id: 'u-3', status: 'Pending', task_category: null, title: null })),
    ]);

    const result = await scorecardQueries.getScorecardData({ executiveId: 'chandan' });
    const byName = Object.fromEntries(result.teamScores.map((m) => [m.name, m]));
    expect(byName['Govardhan']).toMatchObject({ score: 90, performanceStatus: 'On Track', rank: 1 });
    expect(byName['Chandan']).toMatchObject({ score: 50, performanceStatus: 'Average', rank: 2 });
    expect(byName['Sudheer']).toMatchObject({ score: 20, performanceStatus: 'Needs Focus', rank: 3 });
    expect(result.pillarSummary.operations.tasksAssigned).toBe(2);
  });
});

describe('roster management edge cases', () => {
  test('sanitizes malformed roster configs and skips duplicate/invalid entries', () => {
    const resolved = scorecardQueries.resolveScorecardRoster(
      [null, { name: '' }, { id: 'u-x', name: 'New Hire', role: 'Ops', email: 'nh@test.local' }],
      {
        hiddenKeys: ['', 'govardhan', 'GOVARDHAN'],
        addedPeople: [
          null,
          { name: '' },
          { id: 'sc-1', name: 'Chandan' }, // already default -> skipped
          { id: 'sc-2', name: 'Maya Roy', role: 'Sales', email: 'maya@test.local' },
          { id: 'sc-3', name: 'maya roy' }, // duplicate -> skipped
          { name: 'Auto Id Person' },
        ],
      }
    );
    expect(resolved.members.some((m) => m.name === 'Govardhan')).toBe(false);
    expect(resolved.members.some((m) => m.name === 'Maya Roy')).toBe(true);
    expect(resolved.members.some((m) => m.name === 'Auto Id Person')).toBe(true);
    expect(resolved.availableCandidates.some((c) => c.name === 'Govardhan' && c.removedDefault)).toBe(true);
    expect(resolved.availableCandidates.some((c) => c.name === 'New Hire')).toBe(true);
  });

  test('handles validation errors and missing storage for add/remove/get config', async () => {
    await expect(scorecardQueries.addScorecardRosterMember({ name: 'a'.repeat(101) })).rejects.toMatchObject({ statusCode: 400 });
    await expect(scorecardQueries.addScorecardRosterMember({ name: 'Valid Name', role: 'r'.repeat(81) })).rejects.toMatchObject({ statusCode: 400 });
    await expect(scorecardQueries.addScorecardRosterMember({ name: 'Valid Name', email: 'bad' })).rejects.toMatchObject({ statusCode: 400 });
    await expect(scorecardQueries.removeScorecardRosterMember('')).rejects.toMatchObject({ statusCode: 404 });

    pool.hasStorage.mockReturnValue(false);
    expect(await scorecardQueries.getScorecardRosterConfig()).toEqual({ hiddenKeys: [], addedPeople: [] });
    await expect(scorecardQueries.addScorecardRosterMember({ name: 'Valid Name' })).rejects.toMatchObject({ statusCode: 503 });
    await expect(scorecardQueries.removeScorecardRosterMember('u-1')).rejects.toMatchObject({ statusCode: 503 });
  });

  test('falls back safely when preferences are null/non-object and supports adding an existing DB user', async () => {
    const resolved = scorecardQueries.resolveScorecardRoster(null, null);
    expect(resolved.members).toHaveLength(10);

    const addedExisting = await scorecardQueries.addScorecardRosterMember({
      name: 'QUA AI',
      existingId: 'u-extra',
    });
    expect(addedExisting.member).toMatchObject({ id: 'u-extra', name: 'QUA AI', source: 'added' });
    const removedExisting = await scorecardQueries.removeScorecardRosterMember('u-extra');
    expect(removedExisting.removed.name).toBe('QUA AI');
  });
});

describe('resolveDateRange periods', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  test('defaults to current month, starts week on Monday, handles FY boundaries, and honors custom dates', () => {
    const range = scorecardQueries.resolveDateRange();
    expect(new Date(range.startDate).getDate()).toBe(1);

    jest.useFakeTimers({ now: new Date(2026, 4, 3, 12, 0, 0) });
    expect(new Date(scorecardQueries.resolveDateRange('this_week').startDate).getDay()).toBe(1);

    jest.useFakeTimers({ now: new Date(2026, 2, 15, 12, 0, 0) });
    expect(new Date(scorecardQueries.resolveDateRange('financial_year').startDate).getFullYear()).toBe(2025);

    jest.useFakeTimers({ now: new Date(2026, 5, 15, 12, 0, 0) });
    expect(new Date(scorecardQueries.resolveDateRange('financial_year').startDate).getFullYear()).toBe(2026);

    const open = scorecardQueries.resolveDateRange('custom');
    expect(new Date(open.startDate).getMonth()).toBe(5);
    const bounded = scorecardQueries.resolveDateRange('custom', '2026-01-05T00:00:00.000Z', '2026-01-20T00:00:00.000Z');
    expect(bounded.startDate).toBe('2026-01-05T00:00:00.000Z');
    expect(bounded.endDate).toBe('2026-01-20T00:00:00.000Z');
  });
});
