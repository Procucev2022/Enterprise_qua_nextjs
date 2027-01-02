import {
  addScorecardRosterMember,
  fetchScorecardData,
  removeScorecardRosterMember,
} from '@/lib/scorecardClient';
import { authClient } from '@/lib/authClient';

describe('scorecardClient', () => {
  const originalFetch = global.fetch;

  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(authClient, 'getToken').mockReturnValue('scorecard-jwt');
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('fetches scorecard data with full filter parameters', async () => {
    const mockData = {
      period: 'this_month',
      dateRange: { startDate: '2026-10-01', endDate: '2026-10-31', label: '01 Oct - 31 Oct' },
      pillarSummary: {
        operations: { tasksCompleted: 5, tasksAssigned: 10 },
        revenue: { duesCollected: 100000 },
        sales: { leadsContacted: 20 },
      },
      teamScores: [],
    };

    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: mockData }),
    });

    const result = await fetchScorecardData({
      period: 'this_month',
      startDate: '2026-10-01',
      endDate: '2026-10-31',
      project: 'Project Titan',
      pillar: 'operations',
      executiveId: 'exec-101',
    });

    expect(result).toEqual({ data: mockData });
    expect(global.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/scorecard?period=this_month&startDate=2026-10-01&endDate=2026-10-31&project=Project+Titan&pillar=operations&executiveId=exec-101'),
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer scorecard-jwt' }) })
    );
  });

  it('omits all filter parameters when set to "all" and handles missing token/data/errors', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ data: { period: 'today' } }) });
    await fetchScorecardData({ period: 'today', project: 'all', pillar: 'all', executiveId: 'all' });
    expect(global.fetch).toHaveBeenCalledWith('/api/scorecard?period=today', expect.any(Object));

    jest.spyOn(authClient, 'getToken').mockReturnValue(null as unknown as string);
    global.fetch = jest.fn().mockResolvedValueOnce({ ok: true, json: async () => ({}) });
    const badShape = await fetchScorecardData();
    expect(badShape.data).toBeNull();
    expect(badShape.error).toBeTruthy();

    global.fetch = jest.fn().mockResolvedValueOnce({ ok: false, status: 500 });
    expect((await fetchScorecardData()).data).toBeNull();

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('Network error'));
    expect((await fetchScorecardData()).data).toBeNull();
  });

  it('adds a scorecard roster member and handles conflict/network errors', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ success: true, data: { restored: false } }),
    });
    expect(await addScorecardRosterMember({ name: 'Riya Shah', role: 'Sales' })).toEqual({
      success: true,
      restored: false,
      status: 201,
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { restored: true } }),
    });
    expect(await addScorecardRosterMember({ name: 'Govardhan' })).toEqual({
      success: true,
      restored: true,
      status: 200,
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 409,
      json: async () => ({ success: false, error: 'Already on roster' }),
    });
    expect(await addScorecardRosterMember({ name: 'Govardhan' })).toEqual({
      success: false,
      status: 409,
      error: 'Already on roster',
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: async () => { throw new Error('invalid json'); },
    });
    expect((await addScorecardRosterMember({ name: 'Govardhan' })).success).toBe(false);

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('offline'));
    expect((await addScorecardRosterMember({ name: 'Govardhan' })).success).toBe(false);
  });

  it('removes a scorecard roster member and handles error/network failures', async () => {
    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ success: true }),
    });
    expect(await removeScorecardRosterMember('u/1')).toEqual({ success: true, status: 200 });
    expect(global.fetch).toHaveBeenCalledWith(
      '/api/scorecard/roster/u%2F1',
      expect.objectContaining({ method: 'DELETE' })
    );

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ success: false, error: 'Not found' }),
    });
    expect(await removeScorecardRosterMember('missing')).toEqual({
      success: false,
      status: 404,
      error: 'Not found',
    });

    global.fetch = jest.fn().mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => { throw new Error('bad'); },
    });
    expect((await removeScorecardRosterMember('missing')).success).toBe(false);

    global.fetch = jest.fn().mockRejectedValueOnce(new Error('offline'));
    expect((await removeScorecardRosterMember('missing')).success).toBe(false);
  });
});
