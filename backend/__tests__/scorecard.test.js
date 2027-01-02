const supertest = require('supertest');
const request = (app) => {
  const agent = supertest(app);
  return {
    get: (path) => agent.get(path).set('Authorization', 'Bearer scorecard-test-token'),
    post: (path) => agent.post(path).set('Authorization', 'Bearer scorecard-test-token'),
    del: (path) => agent.delete(path).set('Authorization', 'Bearer scorecard-test-token'),
  };
};
const app = require('../src/app');
const pool = require('../src/db/pool');
const scorecardQueries = require('../src/db/scorecardQueries');
const internalTaskQueries = require('../src/db/internalTaskQueries');
const ticketQueries = require('../src/db/ticketQueries');
const userPreferencesQueries = require('../src/db/userPreferencesQueries');
const authService = require('../src/services/authService');
const { SCORECARD_DEFAULT_ROSTER_NAMES, SCORECARD_ROSTER_USER_KEY, SCORECARD_ROSTER_PREF_KEY } = require('../src/config/constants');

const STAFF = [
  { id: 'u-gov', name: 'Govardhan', role: 'Executive', email: 'gov@test.local', project: null },
  { id: 'u-sud', name: 'Sudheer', role: 'Executive', email: 'sud@test.local', project: null },
  { id: 'u-sk', name: 'Sudheer Kangala', role: 'Manager', email: 'sk@test.local', project: null },
  { id: 'u-ss', name: 'Sudheer Sir', role: 'Director', email: 'ss@test.local', project: null },
  { id: 'u-qua', name: 'QUA AI', role: 'System', email: 'qua@test.local', project: null },
  { id: 'u-cb', name: 'Chandan Behera', role: 'CategoryManager', email: 'cb@test.local', project: null },
  { id: 'u-gk', name: 'Govardhan Kilari', role: 'CategoryManager', email: 'gk@test.local', project: null },
];

const daysAgo = (days) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

function taskRow(overrides) {
  return {
    id: 'task-x',
    task_category: 'INTERNAL_OPERATIONS',
    title: 'Operational follow-up',
    description: '',
    status: 'Pending',
    assigned_to_name: 'Govardhan',
    assigned_to_user_id: 'u-gov',
    related_entity_type: 'GENERAL',
    created_at: daysAgo(1),
    ...overrides,
  };
}

describe('Scorecard API & Controller', () => {
  let savedConfig;

  beforeEach(() => {
    jest.restoreAllMocks();
    savedConfig = { hiddenKeys: [], addedPeople: [] };
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
      valid: true,
      user: { sub: 'scorecard-staff-id', email: 'staff@test.local', role: 'category_manager' },
    });
    jest.spyOn(internalTaskQueries, 'listAllInternalTasks').mockResolvedValue([]);
    jest.spyOn(internalTaskQueries, 'getInternalAssignees').mockResolvedValue(STAFF);
    jest.spyOn(ticketQueries, 'getTickets').mockResolvedValue({ rows: [], total: 0 });
    jest.spyOn(userPreferencesQueries, 'getPreferencesForUser').mockImplementation(async (key) => {
      if (key === SCORECARD_ROSTER_USER_KEY) return { [SCORECARD_ROSTER_PREF_KEY]: savedConfig };
      return {};
    });
    jest.spyOn(userPreferencesQueries, 'upsertPreferenceForUser').mockImplementation(async (uKey, pKey, val) => {
      if (uKey === SCORECARD_ROSTER_USER_KEY && pKey === SCORECARD_ROSTER_PREF_KEY) savedConfig = val;
      return { key: pKey, value: val };
    });
  });

  test('rejects anonymous and non-staff callers on GET, POST /roster, and DELETE /roster/:id', async () => {
    expect((await supertest(app).get('/api/scorecard')).status).toBe(401);
    expect((await supertest(app).post('/api/scorecard/roster').send({ name: 'New Person' })).status).toBe(401);
    expect((await supertest(app).delete('/api/scorecard/roster/u-gov')).status).toBe(401);

    jest.spyOn(authService, 'assertSessionActive').mockResolvedValue({
      valid: true,
      user: { sub: 'buyer-test-id', email: 'buyer@test.local', role: 'buyer' },
    });
    expect((await supertest(app).get('/api/scorecard').set('Authorization', 'Bearer buyer-token')).status).toBe(403);
    expect((await supertest(app).post('/api/scorecard/roster').set('Authorization', 'Bearer buyer-token').send({ name: 'New Person' })).status).toBe(403);
    expect((await supertest(app).delete('/api/scorecard/roster/u-gov').set('Authorization', 'Bearer buyer-token')).status).toBe(403);
  });

  test('default scorecard returns strictly the 10 All Users names (excludes QUA AI and extras)', async () => {
    const res = await request(app).get('/api/scorecard?period=this_month');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const names = res.body.data.teamScores.map((m) => m.name);
    expect(names).toEqual([...SCORECARD_DEFAULT_ROSTER_NAMES]);
    expect(names).toHaveLength(10);
    expect(names).not.toContain('QUA AI');
    expect(names).not.toContain('Chandan Behera');
    expect(names).not.toContain('Govardhan Kilari');
    // Sudheer variants stay distinct
    expect(names.filter((n) => n.toLowerCase().includes('sudheer'))).toEqual([
      'Sudheer',
      'Sudheer Kangala',
      'Sudheer Sir',
    ]);
    const candidateNames = res.body.data.availableCandidates.map((c) => c.name);
    expect(candidateNames).toEqual(expect.arrayContaining(['QUA AI', 'Chandan Behera', 'Govardhan Kilari']));
  });

  test('GET /api/scorecard returns the pillar structure for every period', async () => {
    const periods = ['today', 'this_week', 'this_month', 'last_month', 'this_quarter', 'financial_year', 'custom'];
    for (const p of periods) {
      const res = await request(app).get(`/api/scorecard?period=${p}&startDate=2026-10-01&endDate=2026-10-31`);
      expect(res.status).toBe(200);
      expect(res.body.data.pillarSummary.operations).toBeDefined();
      expect(res.body.data.pillarSummary.revenue).toBeDefined();
      expect(res.body.data.pillarSummary.sales).toBeDefined();
    }
  });

  test('POST /api/scorecard/roster adds custom person, rejects duplicates/invalid input, and DELETE removes non-destructively', async () => {
    const bad = await request(app).post('/api/scorecard/roster').send({ name: '   ' });
    expect(bad.status).toBe(400);

    const dup = await request(app).post('/api/scorecard/roster').send({ name: 'govardhan' });
    expect(dup.status).toBe(409);

    const badEmail = await request(app).post('/api/scorecard/roster').send({ name: 'Riya Shah', email: 'not-an-email' });
    expect(badEmail.status).toBe(400);

    const added = await request(app).post('/api/scorecard/roster').send({
      name: 'Riya Shah',
      role: 'Sales Executive',
      email: 'riya@test.local',
    });
    expect(added.status).toBe(201);
    expect(added.body.data.restored).toBe(false);
    const addedId = added.body.data.member.id;

    let res = await request(app).get('/api/scorecard?period=this_month');
    expect(res.body.data.teamScores).toHaveLength(11);
    expect(res.body.data.teamScores.some((m) => m.name === 'Riya Shah')).toBe(true);

    // Delete added member
    const delAdded = await request(app).del(`/api/scorecard/roster/${encodeURIComponent(addedId)}`);
    expect(delAdded.status).toBe(200);
    res = await request(app).get('/api/scorecard?period=this_month');
    expect(res.body.data.teamScores).toHaveLength(10);

    // Delete default member (persists in hiddenKeys, re-addable)
    const delDefault = await request(app).del('/api/scorecard/roster/u-gov');
    expect(delDefault.status).toBe(200);
    expect(savedConfig.hiddenKeys).toContain('govardhan');

    res = await request(app).get('/api/scorecard?period=this_month');
    expect(res.body.data.teamScores).toHaveLength(9);
    expect(res.body.data.availableCandidates.find((c) => c.name === 'Govardhan')).toMatchObject({ removedDefault: true });

    // Re-add removed default member
    const restored = await request(app).post('/api/scorecard/roster').send({ name: 'Govardhan' });
    expect(restored.status).toBe(200);
    expect(restored.body.data.restored).toBe(true);
    expect(savedConfig.hiddenKeys).not.toContain('govardhan');

    const missing = await request(app).del('/api/scorecard/roster/no-such-person');
    expect(missing.status).toBe(404);
  });

  test('GET /api/scorecard filters by executive id and by name', async () => {
    const res = await request(app).get('/api/scorecard?period=this_month&executiveId=u-gov');
    expect(res.status).toBe(200);
    expect(res.body.data.pillarSummary.operations.tasksAssigned).toBe(0);

    const resName = await request(app).get('/api/scorecard?period=this_month&executiveId=govardhan');
    expect(resName.status).toBe(200);

    const resUnknown = await request(app).get('/api/scorecard?period=this_month&executiveId=unknown-exec');
    expect(resUnknown.status).toBe(200);
    expect(resUnknown.body.data.pillarSummary.operations.tasksAssigned).toBeNull();
  });

  test('GET /api/scorecard returns 400 for a custom range with invalid dates and 503 when storage fails', async () => {
    expect((await request(app).get('/api/scorecard?period=custom&startDate=not-a-date&endDate=2026-10-31')).status).toBe(400);

    const storageError = Object.assign(new Error('storage down'), { code: 'PERSISTENCE_UNAVAILABLE' });
    jest.spyOn(internalTaskQueries, 'listAllInternalTasks').mockRejectedValue(storageError);
    const res = await request(app).get('/api/scorecard?period=this_month');
    expect(res.status).toBe(503);
    expect(res.body.retryable).toBe(true);
  });

  test('metrics are counted per distinct member (including distinct Sudheer entries) and null where unmeasurable', async () => {
    jest.spyOn(internalTaskQueries, 'listAllInternalTasks').mockResolvedValue([
      taskRow({ id: 't1', assigned_to_name: 'Govardhan', assigned_to_user_id: 'u-gov', status: 'Completed' }),
      taskRow({ id: 't2', assigned_to_name: 'Govardhan', assigned_to_user_id: 'u-gov', status: 'Completed' }),
      taskRow({ id: 't3', assigned_to_name: 'Govardhan', assigned_to_user_id: 'u-gov', status: 'Pending' }),
      taskRow({ id: 't4', assigned_to_name: 'Sudheer Sir', assigned_to_user_id: 'u-ss', status: 'Completed' }),
      taskRow({ id: 't-old', status: 'Completed', created_at: daysAgo(400) }),
    ]);

    const data = await scorecardQueries.getScorecardData({
      period: 'custom',
      startDate: daysAgo(10),
      endDate: new Date(Date.now() + 86400000).toISOString(),
    });
    const gov = data.teamScores.find((m) => m.name === 'Govardhan');
    const sud = data.teamScores.find((m) => m.name === 'Sudheer');
    const sudSir = data.teamScores.find((m) => m.name === 'Sudheer Sir');

    expect(gov.operations.tasksAssigned).toBe(3);
    expect(gov.operations.tasksCompleted).toBe(2);
    expect(gov.operations.taskCompletionRate).toBe(67);
    expect(gov.revenue.totalDues).toBeNull();
    expect(gov.rank).toBe(2);

    // Sudheer is NOT merged with Sudheer Sir
    expect(sud.operations.tasksAssigned).toBe(0);
    expect(sud.score).toBeNull();
    expect(sud.rank).toBeNull();
    expect(sudSir.operations.tasksAssigned).toBe(1);
    expect(sudSir.score).toBe(100);
    expect(sudSir.rank).toBe(1);
  });

  test('resolveDateRange and safePercentage handle every period and missing denominators', () => {
    expect(scorecardQueries.safePercentage(1, 0)).toBeNull();
    expect(scorecardQueries.safePercentage(5, 2)).toBe(100);
    ['today', 'this_week', 'last_month', 'this_quarter', 'financial_year', 'unknown'].forEach((p) => {
      const range = scorecardQueries.resolveDateRange(p);
      expect(new Date(range.startDate).getTime()).toBeLessThanOrEqual(new Date(range.endDate).getTime());
    });
  });
});
