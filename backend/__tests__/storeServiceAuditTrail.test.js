const pool = require('../src/db/pool');
const auditLogQueries = require('../src/db/auditLogQueries');
const domainQueries = require('../src/db/domainQueries');
const { logger } = require('../src/services/loggerService');
const storeService = require('../src/services/storeService');

describe('store service durable audit trail', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
    storeService.reset();
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
  });

  test('waits for the database seal before returning and updating the process cache', async () => {
    const auditSpy = jest.spyOn(logger, 'audit');
    let releaseWrite;
    const writeGate = new Promise((resolve) => { releaseWrite = resolve; });
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB').mockImplementation(async (entry) => {
      await writeGate;
      return { ...entry, previousHash: '', shaSignature: 'database-sealed-signature' };
    });
    const pending = storeService.addAuditLogDurably({ action: 'Durable audit action' });

    await Promise.resolve();
    expect(auditLogQueries.appendAuditLogInDB).toHaveBeenCalledTimes(1);
    expect(storeService.getAuditLogs()).toHaveLength(0);
    releaseWrite();

    const saved = await pending;
    expect(saved.shaSignature).toBe('database-sealed-signature');
    expect(storeService.getAuditLogs()).toEqual([saved]);
    expect(auditSpy).toHaveBeenCalledWith('Durable audit action', 'system@procucev.ai', expect.any(Object), null);
  });

  test('serializes writes and refreshes the cache when the database head differs from process state', async () => {
    const persistedFirst = { id: 'first', shaSignature: 'first-hash', previousHash: '' };
    const persistedSecond = { id: 'second', shaSignature: 'second-hash', previousHash: 'first-hash' };
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB')
      .mockResolvedValueOnce(persistedFirst)
      .mockResolvedValueOnce({ ...persistedSecond, previousHash: 'database-canonical-link' });
    jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValue([persistedSecond, persistedFirst]);

    const first = storeService.addAuditLogDurably({ action: 'First' });
    const second = storeService.addAuditLogDurably({ action: 'Second' });
    await Promise.all([first, second]);

    expect(auditLogQueries.appendAuditLogInDB).toHaveBeenCalledTimes(2);
    expect(domainQueries.getAuditLogsFromDB).toHaveBeenCalledWith(500, { fresh: true });
    expect(storeService.getAuditLogs()).toEqual([persistedSecond, persistedFirst]);
  });

  test('logs cache refresh failures while preserving the durably saved event', async () => {
    const errorSpy = jest.spyOn(logger, 'error');
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB').mockResolvedValue({ id: 'saved', previousHash: 'db-head', shaSignature: 'saved-hash' });
    jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockRejectedValue(new Error('read failed'));

    const saved = await storeService.addAuditLogDurably({ action: 'Saved despite cache refresh failure' });

    expect(saved.shaSignature).toBe('saved-hash');
    expect(errorSpy).toHaveBeenCalledWith(
      'Audit log was saved but the local chain cache could not be refreshed',
      expect.objectContaining({ entryId: 'saved', error: expect.any(Error) }),
      'STORE_SERVICE'
    );
  });

  test('reports durable append failures and never caches an unsaved row', async () => {
    const errorSpy = jest.spyOn(logger, 'error');
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB').mockRejectedValue(new Error('database unavailable'));

    await expect(storeService.addAuditLogDurably({ action: 'Unsaved' })).rejects.toMatchObject({
      statusCode: 503,
      code: 'PERSISTENCE_UNAVAILABLE',
    });
    expect(storeService.getAuditLogs()).toHaveLength(0);
    expect(errorSpy).toHaveBeenCalledWith('Failed to durably append audit log entry', expect.any(Error), 'STORE_SERVICE');
  });

  test('keeps in-memory writes explicit when persistence is not configured', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB').mockResolvedValue(null);

    const saved = await storeService.addAuditLogDurably({ action: 'Local only' });
    const report = await storeService.verifyAuditIntegrityDurably();

    expect(saved.action).toBe('Local only');
    expect(report).toMatchObject({ valid: null, complete: false, source: 'in_memory', expectedCount: null });
  });

  test('returns the persisted verifier result and reports verifier failures to callers', async () => {
    const report = { valid: true, complete: true, source: 'persisted', expectedCount: 0, verifiedCount: 0, compromisedEntries: [] };
    jest.spyOn(auditLogQueries, 'verifyAuditChainInDB').mockResolvedValueOnce(report);
    await expect(storeService.verifyAuditIntegrityDurably()).resolves.toEqual(report);

    const failure = new Error('verification read failed');
    jest.spyOn(auditLogQueries, 'verifyAuditChainInDB').mockRejectedValueOnce(failure);
    await expect(storeService.verifyAuditIntegrityDurably()).rejects.toBe(failure);
  });

  test('getBootstrapData preserves audit chain entries when getAuditLogsFromDB returns empty', async () => {
    const chainEntry = { id: 'chain-1', action: 'User logged in', shaSignature: 'sig-1' };
    jest.spyOn(domainQueries, 'getVendorsPageFromDB').mockResolvedValue({ rows: [], total: 0 });
    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB').mockResolvedValue({ accounts: [], activeId: null });
    jest.spyOn(domainQueries, 'getEvaluationsFromDB').mockResolvedValue([]);
    jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValue([]);

    jest.spyOn(auditLogQueries, 'readAuditLogPageInDB').mockResolvedValueOnce([{ sequence: 1, entry: chainEntry }]);
    const fromChain = await storeService.getBootstrapData(null, null, { includeManagementCollections: true });
    expect(fromChain.auditLogs).toEqual([chainEntry]);

    // When both DB and chain are empty, falls back cleanly and preserves existing in-memory auditLogs
    const inMemEntry = { id: 'mem-1', action: 'Cached entry', shaSignature: 'sig-2' };
    storeService.auditLogs = [inMemEntry];
    jest.spyOn(auditLogQueries, 'readAuditLogPageInDB').mockResolvedValueOnce([]);
    const preserved = await storeService.getBootstrapData(null, null, { includeManagementCollections: true });
    expect(preserved.auditLogs).toEqual([inMemEntry]);

    // When this.auditLogs is non-array and chain returns non-array, coerces to []
    storeService.auditLogs = null;
    jest.spyOn(auditLogQueries, 'readAuditLogPageInDB').mockResolvedValueOnce(null);
    const coerced = await storeService.getBootstrapData(null, null, { includeManagementCollections: true });
    expect(coerced.auditLogs).toEqual([]);

    // When getAuditLogsFromDB returns non-empty rows, uses DB rows directly
    const dbRow = { id: 'db-1', action: 'DB entry', shaSignature: 'sig-3' };
    jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValueOnce([dbRow]);
    const fromDb = await storeService.getBootstrapData(null, null, { includeManagementCollections: true });
    expect(fromDb.auditLogs).toEqual([dbRow]);
  });

  test('getAuditLogsDurably covers DB reads, chain fallback, filtered empty DB return, and in-memory filtering', async () => {
    const persistedRow = {
      id: 'audit-db-1',
      userEmail: 'admin@example.test',
      action: 'Logged in',
      timestamp: '2026-12-10 10:00:00 UTC',
      shaSignature: 'hash-1',
    };
    const dbSpy = jest.spyOn(domainQueries, 'getAuditLogsFromDB')
      .mockResolvedValueOnce([persistedRow])
      .mockResolvedValueOnce([persistedRow])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const chainSpy = jest.spyOn(auditLogQueries, 'readAuditLogPageInDB')
      .mockResolvedValueOnce([{ entry: { id: 'chain-fallback-1' } }])
      .mockResolvedValueOnce([]);

    // Unfiltered persisted read updates local cache
    const unfiltered = await storeService.getAuditLogsDurably();
    expect(unfiltered).toEqual({ source: 'persisted', data: [persistedRow] });
    expect(storeService.auditLogs).toEqual([persistedRow]);

    // Filtered persisted read does not overwrite local cache and limits to valid cap
    const filteredDb = await storeService.getAuditLogsDurably({
      limit: 50,
      startDate: '2026-12-01',
      endDate: '2026-12-11',
      actor: 'admin@example.test',
      search: 'Logged',
    });
    expect(filteredDb).toEqual({ source: 'persisted', data: [persistedRow] });
    expect(dbSpy).toHaveBeenLastCalledWith(50, expect.objectContaining({ fresh: true }));

    // Empty audit_logs + non-empty chain table falls back to chain rows
    const fromChain = await storeService.getAuditLogsDurably(null);
    expect(fromChain).toEqual({ source: 'persisted', data: [{ id: 'chain-fallback-1' }] });
    expect(chainSpy).toHaveBeenCalledTimes(1);

    // Filtered query with empty DB result returns [] immediately
    const emptyFiltered = await storeService.getAuditLogsDurably({ actor: 'missing@example.test' });
    expect(emptyFiltered).toEqual({ source: 'persisted', data: [] });

    // Chain non-array + unfiltered DB empty falls through to in-memory fallback
    jest.spyOn(domainQueries, 'getAuditLogsFromDB').mockResolvedValueOnce([]).mockResolvedValueOnce([]);
    jest.spyOn(auditLogQueries, 'readAuditLogPageInDB')
      .mockResolvedValueOnce([{ entry: null }, null])
      .mockResolvedValueOnce(null);
    storeService.auditLogs = [{ id: 'fallback-mem-1', action: 'Fallback' }];
    await expect(storeService.getAuditLogsDurably({})).resolves.toEqual({ source: 'in_memory', data: [{ id: 'fallback-mem-1', action: 'Fallback' }] });
    const memFallback = await storeService.getAuditLogsDurably({});
    expect(memFallback).toEqual({ source: 'in_memory', data: [{ id: 'fallback-mem-1', action: 'Fallback' }] });

    // Chain empty -> falls back to in-memory filter without storage
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.isHydratedFromDB = true;
    storeService.auditLogs = [
      null,
      { id: 'm-1', userEmail: 'a@example.test', action: 'Other', timestamp: '2026-12-05 00:00:00 UTC', rfqNumber: 'RFQ-1' },
      { id: 'm-2', userEmail: 'b@example.test', action: 'Earlier', timestamp: '2026-12-01 00:00:00 UTC' },
      { id: 'm-3', userEmail: 'b@example.test', action: 'Later', timestamp: '2026-12-20 00:00:00 UTC' },
      { id: 'm-4', userEmail: 'b@example.test', action: 'Approve RFQ', user: 'Ops Admin', timestamp: '2026-12-10 12:00:00 UTC', shaSignature: 'sig-match' },
      { id: 'm-5', userEmail: 'b@example.test', action: 'UnmatchedText', timestamp: '2026-12-10 12:00:00 UTC' },
      { id: 'm-6', action: 'MissingEmailAndTs' },
    ];
    const memFiltered = await storeService.getAuditLogsDurably({
      limit: -1,
      actor: 'B@EXAMPLE.TEST',
      startDate: '2026-12-08',
      endDate: '2026-12-12',
      search: 'sig-match',
    });
    expect(memFiltered).toEqual({
      source: 'persisted',
      data: [expect.objectContaining({ id: 'm-4' })],
    });

    // Cover in-memory fallback with only startDate, only endDate, non-array auditLogs, addAuditLog & getAuditLogs(limit)
    expect(await storeService.getAuditLogsDurably({ startDate: '2026-12-09' })).toMatchObject({ source: 'persisted' });
    expect(await storeService.getAuditLogsDurably({ endDate: '2026-12-31' })).toMatchObject({ source: 'persisted' });
    expect(storeService.getAuditLogs(2)).toHaveLength(2);
    storeService.isHydratedFromDB = false;
    storeService.auditLogs = null;
    expect(await storeService.getAuditLogsDurably({ actor: 'x@example.test' })).toEqual({ source: 'in_memory', data: [] });

    storeService.auditLogs = [];
    const firstMem = storeService.addAuditLog({ userEmail: 'a@example.test', action: 'Sync first', rfqNumber: 'RFQ-1', ipAddress: '127.0.0.1' });
    const secondMem = storeService.addAuditLog({ user: 'Admin', userEmail: 'a@example.test', userRole: 'admin', action: 'Sync second', rfqNumber: 'RFQ-2', category: 'ADMIN', ipAddress: '127.0.0.1' });
    expect(secondMem.previousHash).toBe(firstMem.shaSignature);

    // Cover previousHash linkage when auditLogs already has an entry before addAuditLogDurably
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.auditLogs = [{ id: 'prev', shaSignature: 'prev-sig' }];
    const chained = await storeService.addAuditLogDurably({
      user: 'Admin Name',
      userEmail: 'admin@example.test',
      userRole: 'admin',
      action: 'Role switch',
      category: 'ADMIN',
      ipAddress: '127.0.0.1',
    });
    expect(chained.previousHash).toBe('prev-sig');
  });

  test('covers scoped getBuyerAccountByEmail lookups and minorSearchTerms guard', async () => {
    const byIdAccount = { id: 'acc-uuid-1', organizationId: 'org-1', mobileNumber: '9773750485', corporateEmail: 'scoped@example.test' };
    jest.spyOn(domainQueries, 'getBuyerAccountByIdFromDB').mockResolvedValueOnce(byIdAccount).mockResolvedValueOnce(null).mockResolvedValueOnce(null);
    await expect(storeService.getBuyerAccountByEmail('scoped@example.test', {
      fresh: true,
      user: { id: 'acc-uuid-1', orgId: 'org-1', mobile: '9773750485' },
    })).resolves.toEqual(byIdAccount);

    const otherAcc = { id: '11111111-1111-1111-1111-111111111111', organizationId: 'org-1', mobileNumber: '+919773750485', corporateEmail: 'scoped@example.test' };
    jest.spyOn(domainQueries, 'getBuyerAccountsByEmailFromDB')
      .mockResolvedValueOnce([otherAcc])
      .mockResolvedValueOnce([{
        id: '22222222-2222-2222-2222-222222222222', organizationId: 'org-other', mobileNumber: '9000000000', corporateEmail: 'scoped@example.test',
      }]);
    await expect(storeService.getBuyerAccountByEmail('scoped@example.test', {
      user: { id: '33333333-3333-3333-3333-333333333333', orgId: 'org-1', mobile: '9773750485' },
    })).resolves.toEqual(otherAcc);
    await expect(storeService.getBuyerAccountByEmail('scoped@example.test', {
      user: { id: '33333333-3333-3333-3333-333333333333', orgId: 'org-none', mobile: '9111111111' },
    })).resolves.toBeNull();

    // Cover in-memory user-scoped lookup as well
    const memSpy = jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    storeService.buyerAccounts = [byIdAccount];
    await expect(storeService.getBuyerAccountByEmail('scoped@example.test', {
      user: { id: 'acc-uuid-1' },
    })).resolves.toEqual(byIdAccount);
    memSpy.mockReturnValue(true);

    // Update existing cached buyerAccount + activeBuyerAccount when unscoped DB returns a fresher row
    storeService.buyerAccounts = [{ ...byIdAccount, organizationName: 'Old' }];
    storeService.activeBuyerAccount = { ...byIdAccount, organizationName: 'Old' };
    const updatedAcc = { ...byIdAccount, organizationName: 'Fresh' };
    jest.spyOn(domainQueries, 'getBuyerAccountByEmailFromDB').mockResolvedValueOnce(updatedAcc);
    await expect(storeService.getBuyerAccountByEmail('scoped@example.test', { fresh: true })).resolves.toEqual(updatedAcc);
    expect(storeService.activeBuyerAccount.organizationName).toBe('Fresh');

    expect(storeService.minorSearchTerms(['Valves'])).toEqual(expect.any(Array));
    expect(storeService.minorSearchTerms(null)).toEqual([]);

    // Cover _persistAuditLog rollback on async write rejection and syncBuyerAccountsFromDB fallbacks
    jest.spyOn(auditLogQueries, 'appendAuditLogInDB').mockRejectedValueOnce(new Error('bg fail'));
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    const queuedEntry = storeService.addAuditLog({ userEmail: 'bg@example.test', action: 'Bg fail', rfqNumber: 'R1', ipAddress: '::1' });
    await new Promise((r) => setTimeout(r, 25));
    expect(storeService.auditLogs.find((c) => c.id === queuedEntry.id)).toBeUndefined();

    jest.spyOn(domainQueries, 'getBuyerAccountsFromDB')
      .mockResolvedValueOnce({ accounts: [{ id: 'b-fallback' }], activeId: 'missing-id' })
      .mockResolvedValueOnce({ accounts: [{ id: 'b-first' }], activeId: null })
      .mockRejectedValueOnce(new Error('buyer sync down'));
    storeService.activeBuyerAccount = null;
    await storeService.syncBuyerAccountsFromDB(10);
    expect(storeService.activeBuyerAccount).toEqual({ id: 'b-fallback' });
    storeService.activeBuyerAccount = null;
    await storeService.syncBuyerAccountsFromDB(10);
    expect(storeService.activeBuyerAccount).toEqual({ id: 'b-first' });
    await expect(storeService.syncBuyerAccountsFromDB(10)).resolves.toEqual([{ id: 'b-first' }]);
  });
});
