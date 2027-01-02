const scorecardController = require('../src/controllers/scorecardController');
const scorecardQueries = require('../src/db/scorecardQueries');
const { logger } = require('../src/services/loggerService');
const { PERSISTENCE_MESSAGES } = require('../src/config/constants');

function mockRes() {
  const res = {};
  res.status = jest.fn().mockReturnValue(res);
  res.json = jest.fn().mockReturnValue(res);
  return res;
}

describe('scorecardController branches', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  test('applies the default period and filters when the query is empty', async () => {
    const queryDataSpy = jest.spyOn(scorecardQueries, 'getScorecardData').mockResolvedValue({ period: 'this_month' });
    const res = mockRes();
    await scorecardController.getScorecard({ query: {} }, res);
    expect(queryDataSpy).toHaveBeenCalledWith({
      period: 'this_month',
      startDate: undefined,
      endDate: undefined,
      project: 'all',
      pillar: 'all',
      executiveId: undefined,
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { period: 'this_month' } });
  });

  test('passes explicit query filters through to the query layer', async () => {
    const queryDataSpy = jest.spyOn(scorecardQueries, 'getScorecardData').mockResolvedValue({ executiveId: 'exec-9' });
    const res = mockRes();
    await scorecardController.getScorecard({
      query: { period: 'custom', startDate: '2026-10-01', endDate: '2026-10-31', project: 'project-a', pillar: 'operations', executiveId: 'exec-9' },
    }, res);
    expect(queryDataSpy).toHaveBeenCalledWith({
      period: 'custom',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      project: 'project-a',
      pillar: 'operations',
      executiveId: 'exec-9',
    });
    expect(res.json).toHaveBeenCalledWith({ success: true, data: { executiveId: 'exec-9' } });
  });

  test('maps 503, 400, and 500 on getScorecard', async () => {
    jest.spyOn(scorecardQueries, 'getScorecardData').mockRejectedValueOnce(Object.assign(new Error('down'), { code: 'PERSISTENCE_UNAVAILABLE' }));
    let res = mockRes();
    await scorecardController.getScorecard({ query: { period: 'this_month' } }, res);
    expect(res.status).toHaveBeenCalledWith(503);
    expect(res.json).toHaveBeenCalledWith({ success: false, error: PERSISTENCE_MESSAGES.DATABASE_UNAVAILABLE, retryable: true });

    jest.spyOn(scorecardQueries, 'getScorecardData').mockRejectedValueOnce(Object.assign(new Error('bad date'), { code: 'VALIDATION_FAILED' }));
    res = mockRes();
    await scorecardController.getScorecard({ query: { period: 'custom' } }, res);
    expect(res.status).toHaveBeenCalledWith(400);

    const errorSpy = jest.spyOn(logger, 'error');
    jest.spyOn(scorecardQueries, 'getScorecardData').mockRejectedValueOnce(new Error('boom'));
    res = mockRes();
    await scorecardController.getScorecard({ query: {} }, res);
    expect(errorSpy).toHaveBeenCalledWith('Failed to retrieve scorecard performance data', expect.any(Error), 'SCORECARD_CONTROLLER');
    expect(res.status).toHaveBeenCalledWith(500);
  });

  test('addRosterMember returns 201 on create, 200 on restore, and maps 400/409/503/500', async () => {
    jest.spyOn(scorecardQueries, 'addScorecardRosterMember').mockResolvedValueOnce({ member: { id: 'sc-1', name: 'A' }, restored: false });
    let res = mockRes();
    await scorecardController.addRosterMember({ body: { name: 'A' }, user: { email: 'admin@test.local' } }, res);
    expect(res.status).toHaveBeenCalledWith(201);

    jest.spyOn(scorecardQueries, 'addScorecardRosterMember').mockResolvedValueOnce({ member: { id: 'u-1', name: 'Govardhan' }, restored: true });
    res = mockRes();
    await scorecardController.addRosterMember({ body: { name: 'Govardhan' }, user: { email: 'admin@test.local' } }, res);
    expect(res.status).toHaveBeenCalledWith(200);

    for (const [code, status] of [['VALIDATION_FAILED', 400], ['CONFLICT', 409], ['PERSISTENCE_UNAVAILABLE', 503], ['OTHER', 500]]) {
      jest.spyOn(scorecardQueries, 'addScorecardRosterMember').mockRejectedValueOnce(Object.assign(new Error('err'), { code }));
      res = mockRes();
      await scorecardController.addRosterMember({ body: { name: 'A' } }, res);
      expect(res.status).toHaveBeenCalledWith(status);
    }
  });

  test('removeRosterMember returns 200 on success and maps 404/503/500', async () => {
    jest.spyOn(scorecardQueries, 'removeScorecardRosterMember').mockResolvedValueOnce({ removed: { id: 'u-1', name: 'Govardhan' } });
    let res = mockRes();
    await scorecardController.removeRosterMember({ params: { memberId: 'u-1' }, user: { email: 'admin@test.local' } }, res);
    expect(res.status).toHaveBeenCalledWith(200);

    for (const [code, status] of [['NOT_FOUND', 404], ['PERSISTENCE_UNAVAILABLE', 503], ['OTHER', 500]]) {
      jest.spyOn(scorecardQueries, 'removeScorecardRosterMember').mockRejectedValueOnce(Object.assign(new Error('err'), { code }));
      res = mockRes();
      await scorecardController.removeRosterMember({ params: { memberId: 'u-x' } }, res);
      expect(res.status).toHaveBeenCalledWith(status);
    }
  });
});
