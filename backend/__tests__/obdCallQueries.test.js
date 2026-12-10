jest.mock('../src/db/pool', () => ({
  hasStorage: jest.fn(),
  query: jest.fn(),
}));

const pool = require('../src/db/pool');
const obdCallQueries = require('../src/db/obdCallQueries');

const missingTable = () => Object.assign(new Error('no such table: obd_call_campaigns'), {});

describe('obdCallQueries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    pool.hasStorage.mockReturnValue(true);
    pool.query.mockResolvedValue({ rows: [] });
  });

  test('every function is a no-op without storage', async () => {
    pool.hasStorage.mockReturnValue(false);
    expect(await obdCallQueries.insertCallCampaign({})).toBe(false);
    expect(await obdCallQueries.getCallCampaign('c')).toBeNull();
    expect(await obdCallQueries.getOpenCallCampaignsForPhone('9876543210', 'x')).toEqual([]);
    expect(await obdCallQueries.completeCallCampaign('c', {})).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('reads the newest campaign for one vendor on one RFQ', async () => {
    pool.query.mockResolvedValue({ rows: [{ campaign_id: 'C2', status: 'no_answer' }] });
    expect(await obdCallQueries.getLatestCallCampaignForVendor('RFQ1', 'v1')).toEqual({ campaign_id: 'C2', status: 'no_answer' });
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/ORDER BY created_at DESC LIMIT 1/);
    expect(params).toEqual(['RFQ1', 'v1']);

    pool.query.mockResolvedValue({ rows: [] });
    expect(await obdCallQueries.getLatestCallCampaignForVendor('RFQ1', 'v1')).toBeNull();
    pool.query.mockResolvedValue(undefined);
    expect(await obdCallQueries.getLatestCallCampaignForVendor('RFQ1', 'v1')).toBeNull();
    expect(await obdCallQueries.getLatestCallCampaignForVendor('', 'v1')).toBeNull();
    pool.hasStorage.mockReturnValue(false);
    expect(await obdCallQueries.getLatestCallCampaignForVendor('RFQ1', 'v1')).toBeNull();
  });

  test('ignores missing identifiers', async () => {
    expect(await obdCallQueries.getCallCampaign('')).toBeNull();
    expect(await obdCallQueries.getOpenCallCampaignsForPhone('', 'x')).toEqual([]);
    expect(await obdCallQueries.completeCallCampaign('', {})).toBe(false);
    expect(pool.query).not.toHaveBeenCalled();
  });

  test('inserts a campaign with defaults for optional fields', async () => {
    expect(await obdCallQueries.insertCallCampaign({ campaignId: 1, rfqId: 'r', phone: 9876543210 })).toBe(true);
    const [sql, params, options] = pool.query.mock.calls[0];
    expect(sql).toMatch(/INSERT INTO obd_call_campaigns/);
    expect(sql).toMatch(/ON CONFLICT \(campaign_id\) DO NOTHING/);
    expect(params.slice(0, 8)).toEqual(['1', 'r', null, null, null, '9876543210', null, 'manual']);
    expect(options).toEqual({ d1: true });
  });

  test('inserts every provided field', async () => {
    await obdCallQueries.insertCallCampaign({
      campaignId: 'C', rfqId: 'r', rfqNumber: 'RFQ', vendorId: 'v', vendorName: 'V', phone: '1', buyerAccountId: 'b', source: 'batch',
    });
    expect(pool.query.mock.calls[0][1].slice(0, 8)).toEqual(['C', 'r', 'RFQ', 'v', 'V', '1', 'b', 'batch']);
  });

  test('creates the table and retries once when it does not exist yet', async () => {
    pool.query
      .mockRejectedValueOnce(missingTable())
      .mockResolvedValue({ rows: [{ campaign_id: 'C' }] });
    expect(await obdCallQueries.getCallCampaign('C')).toEqual({ campaign_id: 'C' });
    const sqls = pool.query.mock.calls.map(([sql]) => sql);
    expect(sqls[1]).toMatch(/CREATE TABLE IF NOT EXISTS obd_call_campaigns/);
    expect(pool.query.mock.calls[1][2].d1Text).toMatch(/campaign_id TEXT PRIMARY KEY/);
    expect(sqls[2]).toMatch(/CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_phone_created/);
    expect(sqls[3]).toMatch(/CREATE INDEX IF NOT EXISTS idx_obd_call_campaigns_rfq_vendor_created/);
    expect(sqls[4]).toMatch(/SELECT/);
  });

  test('rethrows errors other than a missing table', async () => {
    pool.query.mockRejectedValueOnce(new Error('disk full'));
    await expect(obdCallQueries.getCallCampaign('C')).rejects.toThrow('disk full');
  });

  test('recognises missing-table errors from Postgres and D1', () => {
    expect(obdCallQueries.isMissingTableError({ code: '42P01' })).toBe(true);
    expect(obdCallQueries.isMissingTableError(new Error('relation "x" does not exist'))).toBe(true);
    expect(obdCallQueries.isMissingTableError(new Error('other'))).toBe(false);
    expect(obdCallQueries.isMissingTableError(null)).toBe(false);
  });

  test('getCallCampaign returns null when no row matches or rows are absent', async () => {
    expect(await obdCallQueries.getCallCampaign('C')).toBeNull();
    pool.query.mockResolvedValueOnce(undefined);
    expect(await obdCallQueries.getCallCampaign('C')).toBeNull();
  });

  test('lists open campaigns for a phone since a time', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ campaign_id: 'A' }] });
    expect(await obdCallQueries.getOpenCallCampaignsForPhone(9876543210, '2026-01-01')).toEqual([{ campaign_id: 'A' }]);
    expect(pool.query.mock.calls[0][1]).toEqual(['9876543210', '2026-01-01']);
    pool.query.mockResolvedValueOnce(null);
    expect(await obdCallQueries.getOpenCallCampaignsForPhone('9876543210', 'x')).toEqual([]);
  });

  test('lists every call of one ICS campaign, old and per-phone keys', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ campaign_id: 'C9:9876543210' }, { campaign_id: 'C9:9876543211' }] });
    expect(await obdCallQueries.getCallsForCampaign('C9')).toHaveLength(2);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/campaign_id = \$1 OR campaign_id LIKE \$2/);
    expect(params).toEqual(['C9', 'C9:%']);
    pool.query.mockResolvedValueOnce(undefined);
    expect(await obdCallQueries.getCallsForCampaign('C9')).toEqual([]);
    expect(await obdCallQueries.getCallsForCampaign('')).toEqual([]);
    pool.hasStorage.mockReturnValue(false);
    expect(await obdCallQueries.getCallsForCampaign('C9')).toEqual([]);
  });

  test('lists every call to a phone since a time', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ campaign_id: 'A' }] });
    expect(await obdCallQueries.getCallsForPhoneSince(9100000001, '2026-12-08T18:30:00.000Z')).toEqual([{ campaign_id: 'A' }]);
    const [sql, params] = pool.query.mock.calls[0];
    expect(sql).toMatch(/WHERE phone = \$1 AND created_at >= \$2/);
    expect(sql).not.toMatch(/status =/i);
    expect(params).toEqual(['9100000001', '2026-12-08T18:30:00.000Z']);
    pool.query.mockResolvedValueOnce(undefined);
    expect(await obdCallQueries.getCallsForPhoneSince('9100000001', 'x')).toEqual([]);
    expect(await obdCallQueries.getCallsForPhoneSince('', 'x')).toEqual([]);
    expect(await obdCallQueries.getCallsForPhoneSince('9100000001', '')).toEqual([]);
    pool.hasStorage.mockReturnValue(false);
    expect(await obdCallQueries.getCallsForPhoneSince('9100000001', 'x')).toEqual([]);
  });

  test('lists the calls created since a time', async () => {
    pool.query.mockResolvedValueOnce({ rows: [{ campaign_id: 'A' }] });
    expect(await obdCallQueries.getCallsCreatedSince('2026-12-09T07:00:00.000Z')).toEqual([{ campaign_id: 'A' }]);
    expect(pool.query.mock.calls[0][0]).toMatch(/WHERE created_at >= /);
    expect(pool.query.mock.calls[0][1]).toEqual(['2026-12-09T07:00:00.000Z']);
    pool.query.mockResolvedValueOnce(undefined);
    expect(await obdCallQueries.getCallsCreatedSince('x')).toEqual([]);
    expect(await obdCallQueries.getCallsCreatedSince('')).toEqual([]);
    pool.hasStorage.mockReturnValue(false);
    expect(await obdCallQueries.getCallsCreatedSince('x')).toEqual([]);
  });

  test('completes a campaign, rounding duration and trimming fields', async () => {
    expect(await obdCallQueries.completeCallCampaign('C', { status: 'answered', duration: '12.6', dtmf: 1 })).toBe(true);
    expect(pool.query.mock.calls[0][1].slice(0, 4)).toEqual(['C', 'answered', 13, '1']);
    await obdCallQueries.completeCallCampaign('C', { duration: 'abc' });
    expect(pool.query.mock.calls[1][1].slice(0, 4)).toEqual(['C', 'completed', null, null]);
    await obdCallQueries.completeCallCampaign('C');
    expect(pool.query.mock.calls[2][1][1]).toBe('completed');
  });

  test('ensureTable runs the create statements', async () => {
    await obdCallQueries.ensureTable();
    expect(pool.query).toHaveBeenCalledTimes(3);
  });
});
