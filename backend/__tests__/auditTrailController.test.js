jest.mock('../src/services/storeService', () => ({
  getAuditLogs: jest.fn(),
  addAuditLogDurably: jest.fn(),
  verifyAuditIntegrityDurably: jest.fn(),
  isHydratedFromDB: false,
}));

const auditController = require('../src/controllers/auditController');
const storeService = require('../src/services/storeService');
const { AUDIT_IMMUTABILITY_CONFIG } = require('../src/config/constants');

function response() {
  const res = {
    status: jest.fn(),
    json: jest.fn(),
  };
  res.status.mockReturnValue(res);
  res.json.mockReturnValue(res);
  return res;
}

describe('audit controller identity, persistence, and verification contract', () => {
  beforeEach(() => jest.clearAllMocks());

  test('serves audit rows with an explicit source and a bounded requested limit', () => {
    storeService.getAuditLogs.mockReturnValue([{ id: 'audit-1' }]);
    const res = response();

    auditController.getAuditLogs({ query: { limit: '900' } }, res, jest.fn());

    expect(storeService.getAuditLogs).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      source: 'in_memory',
      data: [{ id: 'audit-1' }],
    });
  });

  test('forwards read failures to the error handler', () => {
    const failure = new Error('audit read failed');
    storeService.getAuditLogs.mockImplementation(() => { throw failure; });
    const next = jest.fn();

    auditController.getAuditLogs({ query: {} }, response(), next);

    expect(next).toHaveBeenCalledWith(failure);
  });

  test('returns persisted verification reports and forwards verification errors', async () => {
    const report = { valid: true, complete: true, source: 'persisted', expectedCount: 1, verifiedCount: 1, compromisedEntries: [] };
    storeService.verifyAuditIntegrityDurably.mockResolvedValueOnce(report);
    const res = response();

    await auditController.verifyIntegrity({}, res, jest.fn());

    expect(res.json).toHaveBeenCalledWith({ success: true, report });

    const failure = new Error('verification unavailable');
    storeService.verifyAuditIntegrityDurably.mockRejectedValueOnce(failure);
    const next = jest.fn();
    await auditController.verifyIntegrity({}, response(), next);
    expect(next).toHaveBeenCalledWith(failure);
  });

  test('supports filtered persisted audit log reads, rejects invalid queries, and blocks deletion with 405', async () => {
    storeService.getAuditLogsDurably = jest.fn().mockResolvedValueOnce({
      source: 'persisted',
      data: [{ id: 'audit-filtered-1', action: 'Admin login' }],
    });
    const res = response();
    await auditController.getAuditLogs(
      { query: { limit: '50', startDate: '2026-12-01', endDate: '2026-12-10', actor: 'adm@corp.org' } },
      res,
      jest.fn()
    );
    expect(storeService.getAuditLogsDurably).toHaveBeenCalledWith({
      limit: 50,
      startDate: '2026-12-01',
      endDate: '2026-12-10',
      actor: 'adm@corp.org',
      search: null,
    });
    expect(res.json).toHaveBeenCalledWith({
      success: true,
      source: 'persisted',
      data: [{ id: 'audit-filtered-1', action: 'Admin login' }],
    });

    const badRes = response();
    await auditController.getAuditLogs(
      { query: { startDate: 'x'.repeat(80) } },
      badRes,
      jest.fn()
    );
    expect(badRes.status).toHaveBeenCalledWith(400);

    storeService.getAuditLogsDurably = jest.fn().mockRejectedValueOnce(new Error('durable read failed'));
    const nextErr = jest.fn();
    await auditController.getAuditLogs({ query: { actor: 'adm@corp.org' } }, response(), nextErr);
    expect(nextErr).toHaveBeenCalledWith(expect.any(Error));
    storeService.getAuditLogsDurably = undefined;

    const delRes = response();
    auditController.rejectDelete({ user: { email: 'adm@corp.org' }, params: { id: 'audit-1' } }, delRes);
    expect(delRes.status).toHaveBeenCalledWith(405);
    expect(delRes.json).toHaveBeenCalledWith({
      success: false,
      code: AUDIT_IMMUTABILITY_CONFIG.DELETE_FORBIDDEN_CODE,
      error: AUDIT_IMMUTABILITY_CONFIG.DELETE_FORBIDDEN_MESSAGE,
    });

    // Cover fallback / persisted branch without query filters
    storeService.isHydratedFromDB = true;
    storeService.getAuditLogs.mockReturnValue([]);
    const syncRes = response();
    auditController.getAuditLogs(undefined, syncRes, jest.fn());
    expect(storeService.getAuditLogs).toHaveBeenCalledWith(100);
    expect(syncRes.json).toHaveBeenCalledWith({ success: true, source: 'persisted', data: [] });
    storeService.isHydratedFromDB = false;

    const minDelRes = response();
    auditController.rejectDelete({}, minDelRes);
    expect(minDelRes.status).toHaveBeenCalledWith(405);
  });
});
