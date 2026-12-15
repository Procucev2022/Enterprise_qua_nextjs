const auditLogQueries = require('../src/db/auditLogQueries');
const pool = require('../src/db/pool');
const { sealAuditEntry } = require('../src/services/auditService');

const pendingEntry1 = {
  id: 'audit-entry-1',
  timestamp: '2026-11-05 00:00:00 UTC',
  userEmail: 'buyer@example.test',
  action: 'Created an RFQ',
  rfqNumber: 'RFQ-AUDIT-1',
  status: 'TAMPER_CHECK_OK',
  ipAddress: '127.0.0.1',
};

const pendingEntry2 = {
  id: 'audit-entry-2',
  timestamp: '2026-11-05 01:00:00 UTC',
  userEmail: 'vendor@example.test',
  action: 'Submitted Quote',
  rfqNumber: 'RFQ-AUDIT-1',
  status: 'TAMPER_CHECK_OK',
  ipAddress: '127.0.0.1',
};

describe('in-memory decoupled audit-chain logging', () => {
  beforeEach(() => {
    auditLogQueries.resetInMemoryAuditChainForTesting();
    jest.restoreAllMocks();
  });

  test('returns null when no database is configured', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    await expect(auditLogQueries.appendAuditLogInDB(pendingEntry1)).resolves.toBeNull();
    await expect(auditLogQueries.readAuditChainStateInDB()).resolves.toBeNull();
    await expect(auditLogQueries.readAuditLogPageInDB()).resolves.toEqual([]);
    await expect(auditLogQueries.verifyAuditChainInDB()).resolves.toBeNull();
  });

  test('appends audit log entries and links their SHA-256 hash signatures', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    const first = await auditLogQueries.appendAuditLogInDB(pendingEntry1);
    expect(first).toBeDefined();
    expect(first.id).toBe(pendingEntry1.id);
    expect(first.previousHash).toBe('');
    expect(first.shaSignature).toBeDefined();

    const second = await auditLogQueries.appendAuditLogInDB(pendingEntry2);
    expect(second).toBeDefined();
    expect(second.id).toBe(pendingEntry2.id);
    expect(second.previousHash).toBe(first.shaSignature);

    const state = await auditLogQueries.readAuditChainStateInDB();
    expect(state).toEqual({
      head_hash: second.shaSignature,
      root_hash: first.shaSignature,
      entry_count: 2,
      revision: 2,
    });
  });

  test('returns existing entry on idempotent append without moving chain head', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    const first = await auditLogQueries.appendAuditLogInDB(pendingEntry1);
    const retry = await auditLogQueries.appendAuditLogInDB(pendingEntry1);

    expect(retry).toEqual(first);
    const state = await auditLogQueries.readAuditChainStateInDB();
    expect(state.entry_count).toBe(1);
    expect(state.revision).toBe(1);
  });

  test('reads paginated audit log entries with sequences', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    await auditLogQueries.appendAuditLogInDB(pendingEntry1);
    await auditLogQueries.appendAuditLogInDB(pendingEntry2);

    const allPages = await auditLogQueries.readAuditLogPageInDB();
    expect(allPages).toHaveLength(2);
    expect(allPages[0].sequence).toBe(2);
    expect(allPages[1].sequence).toBe(1);

    const filtered = await auditLogQueries.readAuditLogPageInDB(2);
    expect(filtered).toHaveLength(1);
    expect(filtered[0].sequence).toBe(1);
  });

  test('verifies an in-memory audit trail successfully', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);

    await auditLogQueries.appendAuditLogInDB(pendingEntry1);
    await auditLogQueries.appendAuditLogInDB(pendingEntry2);

    const report = await auditLogQueries.verifyAuditChainInDB();
    expect(report).toMatchObject({
      valid: true,
      complete: true,
      source: 'in_memory',
      expectedCount: 2,
      verifiedCount: 2,
      compromisedEntries: [],
    });
  });

  test('parses object and JSON raw values and rejects malformed JSON', () => {
    expect(auditLogQueries.parseRaw({ id: 'test' })).toEqual({ id: 'test' });
    expect(auditLogQueries.parseRaw('{"id":"json-test"}')).toEqual({ id: 'json-test' });
    expect(auditLogQueries.parseRaw('[]')).toEqual({});
    expect(auditLogQueries.parseRaw(null)).toEqual({});
    expect(auditLogQueries.parseRaw(123)).toEqual({});
    expect(() => auditLogQueries.parseRaw('{ invalid')).toThrow('invalid JSON');
  });

  test('exports error helper generators', () => {
    const missingErr = auditLogQueries.missingChainStateError();
    expect(missingErr.code).toBe('AUDIT_CHAIN_STATE_MISSING');
    expect(missingErr.statusCode).toBe(503);

    const nonAtomicErr = auditLogQueries.nonAtomicAdapterError();
    expect(nonAtomicErr.code).toBe('ATOMIC_D1_BATCH_REQUIRED');
    expect(nonAtomicErr.statusCode).toBe(503);
  });

  test('persists, filters by date/actor, verifies hash chain, and enforces non-deletable BEFORE DELETE trigger in SQLite D1', async () => {
    const { createD1SqliteDatabase, installD1Binding } = require('./fixtures/d1SqliteDatabase');
    const db = createD1SqliteDatabase();
    installD1Binding(db);
    try {
      const entryA = {
        id: 'd1-audit-1',
        timestamp: '2026-12-01 10:00:00 UTC',
        user: 'Admin Alice',
        userEmail: 'alice@enterprise.org',
        userRole: 'admin',
        action: 'Created account A',
        rfqNumber: 'RFQ-101',
        ipAddress: '10.0.0.1',
      };
      const entryB = {
        id: 'd1-audit-2',
        timestamp: '2026-12-05 15:30:00 UTC',
        user: 'Admin Bob',
        userEmail: 'bob@enterprise.org',
        userRole: 'admin',
        action: 'Switched role B',
        rfqNumber: null,
        ipAddress: '10.0.0.2',
      };

      const savedA = await auditLogQueries.appendAuditLogInDB(entryA);
      expect(savedA.previousHash).toBe('');
      const savedADup = await auditLogQueries.appendAuditLogInDB(entryA);
      expect(savedADup.shaSignature).toBe(savedA.shaSignature);

      const savedB = await auditLogQueries.appendAuditLogInDB(entryB);
      expect(savedB.previousHash).toBe(savedA.shaSignature);

      const state = await auditLogQueries.readAuditChainStateInDB();
      expect(state).toEqual({
        head_hash: savedB.shaSignature,
        root_hash: savedA.shaSignature,
        entry_count: 2,
        revision: 2,
      });

      const page1 = await auditLogQueries.readAuditLogPageInDB(null, 1);
      expect(page1).toHaveLength(1);
      expect(page1[0].entry.id).toBe('d1-audit-2');
      const page2 = await auditLogQueries.readAuditLogPageInDB(page1[0].sequence, 1);
      expect(page2).toHaveLength(1);
      expect(page2[0].entry.id).toBe('d1-audit-1');

      const actorFiltered = await auditLogQueries.listAuditLogsInDB({
        actor: 'alice@enterprise.org',
        startDate: '2026-12-01',
        endDate: '2026-12-02',
      });
      expect(actorFiltered).toHaveLength(1);
      expect(actorFiltered[0].id).toBe('d1-audit-1');

      const searchFiltered = await auditLogQueries.listAuditLogsInDB({ search: 'Switched role' });
      expect(searchFiltered).toHaveLength(1);

      const plan = db.prepare(
        'EXPLAIN QUERY PLAN SELECT raw FROM audit_logs WHERE user_email = ? COLLATE NOCASE AND created_at >= ? AND created_at <= ? ORDER BY created_at DESC LIMIT 50'
      ).all('alice@enterprise.org', '2026-12-01T00:00:00.000Z', '2026-12-02T23:59:59.999Z').map((r) => r.detail).join(' | ');
      expect(plan).toContain('idx_audit_logs_actor_created_at');
      expect(plan).not.toContain('SCAN audit_logs');

      const verifyReport = await auditLogQueries.verifyAuditChainInDB();
      expect(verifyReport).toMatchObject({
        valid: true,
        complete: true,
        source: 'persisted',
        expectedCount: 2,
        verifiedCount: 2,
        chainRevision: 2,
      });

      // Verify missing chain state guard
      db.exec('DELETE FROM audit_chain_state');
      await expect(auditLogQueries.verifyAuditChainInDB()).rejects.toMatchObject({ code: 'AUDIT_CHAIN_STATE_MISSING' });
      await expect(auditLogQueries.appendAuditLogInDB({
        id: 'd1-missing-state',
        timestamp: 'not-a-date',
        userEmail: 'alice@enterprise.org',
        action: 'Should fail cleanly',
      })).rejects.toMatchObject({ code: 'AUDIT_CHAIN_STATE_MISSING' });

      expect(() => db.prepare('DELETE FROM audit_logs WHERE id = ?').run('d1-audit-1')).toThrow(
        'Audit logs are immutable and cannot be deleted'
      );
    } finally {
      delete globalThis.__CF_ENV__;
    }
  });

  test('supports PG transaction persistence branch and in-memory date/actor filtering', async () => {
    jest.spyOn(pool, 'hasStorage').mockReturnValue(true);
    await auditLogQueries.appendAuditLogInDB(pendingEntry1);
    await auditLogQueries.appendAuditLogInDB(pendingEntry2);

    const memFiltered = await auditLogQueries.listAuditLogsInDB({
      actor: 'buyer@example.test',
      startDate: '2026-11-05',
      endDate: '2026-11-05',
      search: 'RFQ-AUDIT-1',
    });
    expect(memFiltered).toHaveLength(1);
    expect(memFiltered[0].id).toBe('audit-entry-1');
    expect(await auditLogQueries.listAuditLogsInDB({ actor: 'nobody@test', startDate: 'bad', endDate: 'bad' })).toHaveLength(0);
    expect(await auditLogQueries.listAuditLogsInDB({ startDate: '2099-01-01T00:00:00Z' })).toHaveLength(0);
    expect(await auditLogQueries.listAuditLogsInDB({ endDate: '2020-01-01T00:00:00Z' })).toHaveLength(0);
    expect(await auditLogQueries.listAuditLogsInDB({ search: 'nonexistent-search-term' })).toHaveLength(0);

    const origPoolProp = pool.pool;
    pool.pool = {};
    try {
      const queries = [];
      jest.spyOn(pool, 'withTransaction').mockImplementation(async (fn) => fn({
        query: async (sql, params) => {
          queries.push({ sql, params });
          if (sql.includes('FROM audit_logs WHERE id')) return { rows: [] };
          if (sql.includes('FROM audit_chain_state')) {
            return { rows: [{ head_hash: '', root_hash: '', entry_count: 0, revision: 0 }] };
          }
          return { rows: [] };
        },
      }));
      const pgSaved = await auditLogQueries.appendAuditLogInDB({
        id: 'pg-audit-1',
        timestamp: '2026-12-06T00:00:00Z',
        userEmail: 'pgadmin@enterprise.org',
        action: 'PG Audit Test',
        ipAddress: '127.0.0.1',
      });
      expect(pgSaved.shaSignature).toMatch(/^[a-f0-9]{64}$/);
      expect(queries.some((q) => q.sql.includes('INSERT INTO audit_logs'))).toBe(true);

      // Idempotent duplicate in PG transaction returns existing row
      jest.spyOn(pool, 'withTransaction').mockImplementationOnce(async (fn) => fn({
        query: async () => ({ rows: [{ raw: pgSaved }] }),
      }));
      const pgDup = await auditLogQueries.appendAuditLogInDB({ id: 'pg-audit-1', action: 'dup' });
      expect(pgDup.shaSignature).toBe(pgSaved.shaSignature);

      // Missing chain state in PG throws AUDIT_CHAIN_STATE_MISSING
      jest.spyOn(pool, 'withTransaction').mockImplementationOnce(async (fn) => fn({
        query: async () => ({ rows: [] }),
      }));
      await expect(auditLogQueries.appendAuditLogInDB({ id: 'pg-audit-missing', action: 'miss' })).rejects.toMatchObject({
        code: 'AUDIT_CHAIN_STATE_MISSING',
      });

      // PG readAuditChainStateInDB, readAuditLogPageInDB, listAuditLogsInDB, and verifyAuditChainInDB
      jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('FROM audit_chain_state')) return { rows: [{ head_hash: pgSaved.shaSignature, root_hash: pgSaved.shaSignature, entry_count: 1, revision: 1 }] };
        if (sql.includes('SELECT sequence, raw FROM audit_logs')) return { rows: [{ sequence: 1, raw: pgSaved }] };
        return { rows: [{ raw: pgSaved }] };
      });
      expect((await auditLogQueries.listAuditLogsInDB({ search: 'PG Audit' }))).toHaveLength(1);
      expect((await auditLogQueries.listAuditLogsInDB())).toHaveLength(1);
      expect((await auditLogQueries.verifyAuditChainInDB()).source).toBe('persisted');

      // Null rows / empty state + multi-page verification pagination branch
      jest.spyOn(pool, 'query')
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({});
      expect(await auditLogQueries.readAuditChainStateInDB()).toBeNull();
      expect(await auditLogQueries.readAuditLogPageInDB(null, 0)).toEqual([]);
      expect(await auditLogQueries.listAuditLogsInDB({ fresh: true })).toEqual([]);

      const fullPage = Array.from({ length: 500 }, (_, i) => ({
        sequence: 500 - i,
        raw: pgSaved,
      }));
      let seqPageCall = 0;
      jest.spyOn(pool, 'query').mockImplementation(async (sql) => {
        if (sql.includes('FROM audit_chain_state')) return { rows: [{ head_hash: pgSaved.shaSignature, root_hash: pgSaved.shaSignature, entry_count: 500, revision: 500 }] };
        if (sql.includes('SELECT sequence, raw FROM audit_logs')) {
          seqPageCall += 1;
          return { rows: seqPageCall === 1 ? fullPage : [] };
        }
        return { rows: [] };
      });
      await auditLogQueries.verifyAuditChainInDB();
      expect(seqPageCall).toBe(2);
    } finally {
      pool.pool = origPoolProp;
    }

    // No-storage returns empty list from listAuditLogsInDB
    jest.spyOn(pool, 'hasStorage').mockReturnValue(false);
    expect(await auditLogQueries.listAuditLogsInDB()).toEqual([]);
  });
});
